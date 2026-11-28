<template>
  <div class="relative w-full h-full bg-gray-800">

    <div
      :id="viewerId"
      class="w-full h-full"
      :class="{ 'cursor-grab': isSpacePanning && !isDragPanning, 'cursor-grabbing': isDragPanning }"
    ></div>

    <LocalAnnotationModal
      :is-open="isModalOpen"
      :annotation-types="activeAnnotationTypes"
      :initial-values="editInitialValues"
      :is-review-mode="isReviewMode"
      @save="handleModalSave"
      @cancel="handleModalCancel"
    />

    <ConfirmModal
      :is-open="isConfirmModalOpen"
      title="Poligonu Sil"
      message="Bu poligonu kalıcı olarak silmek istediğinize emin misiniz?"
      @confirm="executeDelete"
      @cancel="cancelDelete"
    />

    <ConfirmModal
      :is-open="isRejectConfirmOpen"
      title="Poligonu Reddet"
      message="Bu poligonu reddetmek istediğinize emin misiniz? Poligon gizlenecektir."
      @confirm="executeReject"
      @cancel="cancelReject"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, type PropType, watch, computed, onMounted, onUnmounted, nextTick } from 'vue';
import type { Image } from '@/core/entities/Image';
import { useOpenSeadragon } from '@/presentation/composables/annotator/useOpenSeadragon';
import { useEdgeAutoPan } from '@/presentation/composables/annotator/useEdgeAutoPan';
import { useAnnotationTypeStore } from '@/stores/annotation_type';
import { useAnnotationStore } from '@/stores/annotation';
import LocalAnnotationModal from './LocalAnnotationModal.vue';
import ConfirmModal from '../common/ConfirmModal.vue';
import { useToast } from 'vue-toastification';
import { useWorkspaceStore } from '@/stores/workspace';
import { useAuthStore } from '@/stores/auth';

const authStore = useAuthStore();
const annotationTypeStore = useAnnotationTypeStore();
const annotationStore = useAnnotationStore();
const toast = useToast();

const props = defineProps({
  selectedImage: { type: Object as PropType<Image | null>, default: null },
  isDrawingMode: { type: Boolean, default: false },
});

const viewerId = 'osd-viewer-main';

const {
  loadAnnotations,
  loadImage,
  startDrawing,
  stopDrawing,
  panByPixels,
  zoomAtClientPoint,
  isPolygonInProgress,
  syncRubberbandToClientPoint,
  updateLabelOverlays,
  highlightAnnotation,
  anno,
  viewer,
  onSelectionCreated,
  onAnnotationSelected,
  onAnnotationCreated,
  onAnnotationDeselected,
  onDeleteAnnotationRequest,
  onEditAnnotationRequest,
  onRejectAnnotationRequest,
} = useOpenSeadragon(viewerId);

const isModalOpen = ref(false);
const isConfirmModalOpen = ref(false);
const itemToDelete = ref<string | null>(null);
const isRejectConfirmOpen = ref(false);
const itemsToReject = ref<{ ids: string[]; imageId: string } | null>(null);
const isProcessingModal = ref(false);
const currentDrawingData = ref<any>(null);
const selectedAnnotationData = ref<any>(null);
const editInitialValues = ref<Record<string, any>>({});

// Space-to-pan: draw mode fully disables OSD's native mouse nav (see startDrawing() in
// the composable), so this drives the viewport directly while Space is held instead of
// being stuck because the pathologist can't reach unrendered parts of a zoomed-in polygon.
// Capture phase, ahead of Annotorious's own (bubble-phase) listeners on its SVG layer:
// swallowing pointerdown/pointerup here stops it from starting or committing a vertex.
// pointermove is deliberately left alone so Annotorious still sees it and keeps the
// live polygon preview tracking the cursor — we just also pan the viewport ourselves.
const isSpacePanning = ref(false);
const isDragPanning = ref(false);
let panPointerId: number | null = null;
let panLastX = 0;
let panLastY = 0;

// Live check instead of an enter/leave-tracked ref: a ref would stay false (and
// silently block Space) whenever the cursor was already resting over the viewer
// before this listener attached or before draw mode was toggled on, since
// 'mouseenter' only fires when the pointer newly enters the element.
function isPointerOverViewer(): boolean {
  return document.getElementById(viewerId)?.matches(':hover') ?? false;
}

const isReviewMode = computed(() => {
  if (!selectedAnnotationData.value) return false;
  const currentUserId = authStore.user?.userId;
  const creatorId = selectedAnnotationData.value.creatorId;
  if (!creatorId) return false;
  return String(creatorId) !== String(currentUserId);
});


// --- UTILS ---

function isSamePolygon(poly1: any[], poly2: any[]) {
  if (!poly1 || !poly2 || poly1.length !== poly2.length) return false;
  
  // Robust order-independent matching: sort points by X then Y
  const sortPoints = (pts: any[]) => [...pts].sort((a, b) => (a.x - b.x) || (a.y - b.y));
  const sorted1 = sortPoints(poly1);
  const sorted2 = sortPoints(poly2);

  const tolerance = 2.0;
  return sorted1.every((p1, i) => {
    const p2 = sorted2[i];
    return p2 && Math.abs(p1.x - p2.x) < tolerance && Math.abs(p1.y - p2.y) < tolerance;
  });
}

function convertAnnotoriousToPoints(selection: any): Array<{ x: number; y: number }> {
  const selector = selection.target?.selector || selection.selector;
  if (!selector || !selector.value) return [];
  const pointsStr = selector.value.match(/points="([^"]+)"/)?.[1] || '';
  return pointsStr
    .split(/[\s,]+/)
    .reduce((acc: Array<{ x: number; y: number }>, val: string, i: number, arr: string[]) => {
      if (i % 2 === 0 && val && arr[i + 1]) {
        acc.push({ x: parseFloat(val), y: parseFloat(arr[i + 1]!) });
      }
      return acc;
    }, []);
}

// --- SPACE-TO-PAN ---

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function anyModalOpen(): boolean {
  return isModalOpen.value || isConfirmModalOpen.value || isRejectConfirmOpen.value;
}

function handleSpaceKeyDown(e: KeyboardEvent) {
  if (e.code !== 'Space' || e.repeat || isSpacePanning.value) return;
  if (!props.isDrawingMode || anyModalOpen()) return;
  if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
  if (!isPointerOverViewer()) return;

  e.preventDefault();
  isSpacePanning.value = true;
}

function handleSpaceKeyUp(e: KeyboardEvent) {
  if (e.code !== 'Space') return;
  resetSpacePanning();
}

function resetSpacePanning() {
  isSpacePanning.value = false;
  isDragPanning.value = false;
  panPointerId = null;
}

// OSD's own on-canvas zoom/home controls render as DOM children of the same
// viewer container we treat as "the viewer" — let clicks on those through
// undisturbed instead of swallowing them while Space happens to be held.
function isOnOsdControl(target: EventTarget | null): boolean {
  const controls = (viewer.value as any)?.controls;
  if (!controls || !(target instanceof Node)) return false;
  return (['topleft', 'topright', 'bottomleft', 'bottomright'] as const).some((corner) =>
    controls[corner]?.contains(target)
  );
}

function handleCapturedPointerDown(e: PointerEvent) {
  if (!isSpacePanning.value) return;
  if (e.button !== 0) return; // left/primary only — don't hijack right/middle click
  const viewerEl = document.getElementById(viewerId);
  if (!viewerEl || !(e.target instanceof Node) || !viewerEl.contains(e.target)) return;
  if (isOnOsdControl(e.target)) return;

  // stopPropagation() alone only stops this PointerEvent — the browser still fires a
  // compatibility mousedown afterwards, which Annotorious's polygon tool also listens
  // for (natively, not via Pointer Events) and would use to start/commit a vertex.
  // preventDefault() is what actually suppresses that compatibility mouse event.
  e.stopPropagation();
  e.preventDefault();
  isDragPanning.value = true;
  panPointerId = e.pointerId;
  panLastX = e.clientX;
  panLastY = e.clientY;
  // Keeps pointermove/pointerup targeting this element (and thus this listener)
  // even if the drag leaves the viewer bounds or the browser window mid-gesture,
  // instead of silently losing the release event and getting stuck panning.
  viewerEl.setPointerCapture(e.pointerId);
}

function handleCapturedPointerMove(e: PointerEvent) {
  if (!isDragPanning.value || e.pointerId !== panPointerId) return;
  const dx = e.clientX - panLastX;
  const dy = e.clientY - panLastY;
  panLastX = e.clientX;
  panLastY = e.clientY;
  panByPixels(dx, dy);
}

function handleCapturedPointerUp(e: PointerEvent) {
  if (!isDragPanning.value || e.pointerId !== panPointerId) return;
  e.stopPropagation();
  e.preventDefault();
  isDragPanning.value = false;
  panPointerId = null;
}

// Safety net for setPointerCapture: fires if the browser/OS revokes capture
// mid-gesture (e.g. an OS-level gesture interrupts it) without a normal pointerup.
function handleCapturedPointerCancel(e: PointerEvent) {
  if (e.pointerId !== panPointerId) return;
  resetSpacePanning();
}

// --- EDGE AUTO-PAN ---
// While a polygon is half-drawn, resting the cursor near a viewer edge scrolls the
// image that way, so tracing past the visible area doesn't need Space. Space-to-pan
// above still works for bigger jumps.
const edgeAutoPan = useEdgeAutoPan({
  getElement: () => document.getElementById(viewerId),
  isActive: () =>
    props.isDrawingMode && !anyModalOpen() && !isSpacePanning.value && isPolygonInProgress(),
  isBlockedTarget: isOnOsdControl,
  panByPixels: (dx, dy) => panByPixels(dx, dy, true),
  onPanned: syncRubberbandToClientPoint,
});

function handleWindowBlur() {
  resetSpacePanning();
}

function handleVisibilityChange() {
  if (document.hidden) resetSpacePanning();
}

// Independent of Space: wheel doesn't compete with vertex placement the way
// dragging does, so scroll-to-zoom just works whenever drawing is active.
function handleDrawingWheel(e: WheelEvent) {
  if (!props.isDrawingMode) return;
  e.preventDefault();
  zoomAtClientPoint(e.deltaY, e.clientX, e.clientY);
}

onMounted(() => {
  document.getElementById(viewerId)?.addEventListener('wheel', handleDrawingWheel, { passive: false });

  window.addEventListener('keydown', handleSpaceKeyDown);
  window.addEventListener('keyup', handleSpaceKeyUp);
  window.addEventListener('blur', handleWindowBlur);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pointerdown', handleCapturedPointerDown, { capture: true });
  window.addEventListener('pointermove', handleCapturedPointerMove, { capture: true });
  window.addEventListener('pointerup', handleCapturedPointerUp, { capture: true });
  window.addEventListener('pointercancel', handleCapturedPointerCancel, { capture: true });
  edgeAutoPan.start();
});

onUnmounted(() => {
  resetSpacePanning();
  document.getElementById(viewerId)?.removeEventListener('wheel', handleDrawingWheel);

  window.removeEventListener('keydown', handleSpaceKeyDown);
  window.removeEventListener('keyup', handleSpaceKeyUp);
  window.removeEventListener('blur', handleWindowBlur);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('pointerdown', handleCapturedPointerDown, { capture: true });
  window.removeEventListener('pointermove', handleCapturedPointerMove, { capture: true });
  window.removeEventListener('pointerup', handleCapturedPointerUp, { capture: true });
  window.removeEventListener('pointercancel', handleCapturedPointerCancel, { capture: true });
});

defineExpose({ startDrawing, stopDrawing, loadAnnotations, highlightAnnotation });

// --- WATCHERS ---

watch(
  [() => props.selectedImage, viewer],
  async ([newImg, newViewer]) => {
    if (newImg && newViewer) {
      await loadImage(newImg);
    }
  },
  { immediate: true }
);

watch(
  [() => props.isDrawingMode, anno],
  ([isDrawing, currentAnno]) => {
    if (!viewer.value || !currentAnno) return;
    if (isDrawing) startDrawing();
    else {
      resetSpacePanning();
      edgeAutoPan.stop();
      stopDrawing();
    }
  },
  { immediate: true }
);

watch([isModalOpen, isConfirmModalOpen, isRejectConfirmOpen], ([a, b, c]) => {
  if (a || b || c) resetSpacePanning();
});

watch(
  () => annotationStore.pendingCount,
  async (newCount, oldCount) => {
    if (oldCount > 0 && newCount === 0 && props.selectedImage) {
      selectedAnnotationData.value = null;
      updateLabelOverlays();
    }
  }
);

watch(
  () => annotationStore.dirtyCount,
  async (newCount, oldCount) => {
    if (oldCount > 0 && newCount === 0 && props.selectedImage) {
      selectedAnnotationData.value = null;
      updateLabelOverlays();
    }
  }
);

watch(
  () => annotationStore.needsRefresh,
  async (val) => {
    if (val > 0 && props.selectedImage) {
      await new Promise(resolve => setTimeout(resolve, 50));
      await loadAnnotations(props.selectedImage.id, true);
    }
  }
);

const activeAnnotationTypes = computed(() => {
  const workspaceStore = useWorkspaceStore();
  const currentWs = workspaceStore.currentWorkspace;
  if (!currentWs || !currentWs.annotationTypeIds) return [];
  return annotationTypeStore.annotationTypes.filter(
    (t) => !t.global && currentWs.annotationTypeIds.includes(t.id)
  );
});

// --- EVENTS ---

onMounted(() => {
  onSelectionCreated.value = (selection: any) => {
    currentDrawingData.value = selection;
    selectedAnnotationData.value = null;
    editInitialValues.value = {};
    isModalOpen.value = true;
  };

  onAnnotationCreated.value = (annotation: any) => {
    if (!isModalOpen.value) {
      currentDrawingData.value = annotation;
      isModalOpen.value = true;
    }
  };

  onAnnotationSelected.value = (annotation: any) => {
    // Selecting opens the tag editor. A read-only group has nothing to edit;
    // the label on the polygon already shows its tags and who drew it.
    if (!authStore.can('labeling.write')) return;

    // If we just clicked 'Edit Points', skip opening the modal once
    if ((window as any)._skipAnnotationModal) {
      (window as any)._skipAnnotationModal = false;
      return;
    }

    const rawId = String(annotation.id);
    const targetId = rawId.startsWith('#') ? rawId.slice(1) : rawId;

    // 1. Try to find in persisted annotations
    let found = annotationStore.annotations.find((a: any) => String(a.id) === targetId);
    
    // 2. Try to find in pending annotations
    if (!found) {
      found = annotationStore.pendingAnnotations.find(p => String(p.tempId) === targetId) as any;
    }

    // 3. Fallback: match by polygon geometry
    if (!found) {
      const pts = convertAnnotoriousToPoints(annotation);
      found = annotationStore.annotations.find(a => isSamePolygon(a.polygon, pts));
      if (found) {
      } else {
        found = annotationStore.pendingAnnotations.find(p => isSamePolygon(p.polygon || [], pts)) as any;
      }
    }

    if (found) {
      selectedAnnotationData.value = found;
      currentDrawingData.value = null;
      
      const initial: Record<string, any> = {};
      const polyToMatch = (found as any).polygon;
      
      // Batch initial values for all tags on this polygon from both persisted and pending stores
      // Persisted
      annotationStore.annotations
        .filter(a => isSamePolygon(a.polygon, polyToMatch))
        .forEach(a => {
          const type = activeAnnotationTypes.value.find(t => t.id === a.annotationTypeId);
          if (type) {
            const dirty = annotationStore.dirtyAnnotations.get(String(a.id));
            initial[type.id] = dirty ? dirty.value : a.value;
          }
        });

      // Pending
      annotationStore.pendingAnnotations
        .filter(p => isSamePolygon(p.polygon || [], polyToMatch))
        .forEach(p => {
          const type = activeAnnotationTypes.value.find(t => t.name === p.name);
          if (type) {
            initial[type.id] = p.value;
          }
        });
      
      editInitialValues.value = initial;
      nextTick(() => { isModalOpen.value = true; });
    } else {
      // 4. Case: Poligon is on the viewer but not in any store (e.g. modal was cancelled previously)
      currentDrawingData.value = annotation;
      selectedAnnotationData.value = null;
      editInitialValues.value = {};
      nextTick(() => { isModalOpen.value = true; });
    }
  };

  onAnnotationDeselected.value = () => {
    if (viewer.value) {
      (viewer.value as any).setMouseNavEnabled(true);
      (viewer.value as any).panHorizontal = true;
      (viewer.value as any).panVertical = true;
      (viewer.value as any).gestureSettingsMouse.clickToZoom = true;
      (viewer.value as any).gestureSettingsMouse.dblClickToZoom = true;
    }
    if (!isModalOpen.value) selectedAnnotationData.value = null;
  };

  onDeleteAnnotationRequest.value = async (id: string) => {
    itemToDelete.value = id;
    isConfirmModalOpen.value = true;
  };

  // Edit Points butonuna basıldığında: modal'ı kapat, Annotorious edit moduna al
  onEditAnnotationRequest.value = (id: string) => {
    isModalOpen.value = false;
    currentDrawingData.value = null;
    (window as any)._skipAnnotationModal = true;
    if (anno.value) anno.value.selectAnnotation(id);
  };

  // Reject butonuna basıldığında: confirmation modal'ı aç
  onRejectAnnotationRequest.value = (ids: string[], imageId: string) => {
    itemsToReject.value = { ids, imageId };
    isRejectConfirmOpen.value = true;
  };
});

// --- CONFIRM MODAL ACTIONS ---
async function executeDelete() {
  if (!itemToDelete.value) return;
  const id = itemToDelete.value;
  isConfirmModalOpen.value = false;
  itemToDelete.value = null;

  const rawId = String(id);
  const targetId = rawId.startsWith('#') ? rawId.slice(1) : rawId;
  let target = annotationStore.annotations.find((a) => String(a.id) === targetId);
  if (!target) {
    const pending = annotationStore.pendingAnnotations.find((p) => String(p.tempId) === targetId);
    if (pending)
      target = { polygon: pending.polygon, isPending: true, id: pending.tempId } as any;
  }

  if (target && target.polygon) {
    const poly = target.polygon;
    const toDelete = annotationStore.annotations.filter((a) => isSamePolygon(a.polygon, poly));
    const pendingToDelete = annotationStore.pendingAnnotations.filter(
      (p) => p.imageId === props.selectedImage?.id && isSamePolygon(p.polygon || [], poly)
    );

    for (const p of pendingToDelete) {
      annotationStore.removePendingAnnotation(p.tempId);
      if (anno.value) anno.value.removeAnnotation(p.tempId);
    }
    for (const a of toDelete) {
      try {
        if (props.selectedImage?.id) {
          await annotationStore.deleteAnnotation(String(a.id), props.selectedImage.id);
        }
        if (anno.value) anno.value.removeAnnotation(String(a.id));
      } catch (e) {
      }
    }
    updateLabelOverlays();
    toast.success('Silindi.');
  }
}

function cancelDelete() {
  isConfirmModalOpen.value = false;
  itemToDelete.value = null;
  if (anno.value) anno.value.cancelSelected();
}

async function executeReject() {
  if (!itemsToReject.value) return;
  isRejectConfirmOpen.value = false;
  const { ids, imageId } = itemsToReject.value;
  itemsToReject.value = null;

  for (const id of ids) {
    const success = await annotationStore.rejectAnnotation(id, imageId);
    if (success && anno.value) anno.value.removeAnnotation(id);
  }
  if (anno.value) anno.value.cancelSelected();
  updateLabelOverlays();
  toast.success('Reddedildi.');
}

function cancelReject() {
  isRejectConfirmOpen.value = false;
  itemsToReject.value = null;
}

// --- SAVE / CANCEL ---

async function handleModalSave(results: Array<{ type: any; value: any }>) {
  if (isProcessingModal.value) return;
  isProcessingModal.value = true;
  isModalOpen.value = false;

  try {
    const safeWsId = (props.selectedImage as any).wsId || props.selectedImage!.parent?.id;

    if (selectedAnnotationData.value) {
      const poly = (selectedAnnotationData.value as any).polygon;
      for (const res of results) {
        const existing = annotationStore.annotations.find(
          (a) => a.annotationTypeId === res.type.id && isSamePolygon(a.polygon, poly)
        );
        if (existing) {
          annotationStore.addDirtyAnnotation(existing.id, {
            value: res.value,
            name: res.type.name,
            tag_type: res.type.type,
            color: res.type.color,
          });
        } else {
          const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          annotationStore.addPendingAnnotation({
            tempId,
            imageId: props.selectedImage!.id,
            ws_id: safeWsId,
            name: res.type.name,
            tag_type: res.type.type,
            value: res.value,
            color: res.type.color || '#ec4899',
            is_global: false,
            polygon: poly,
          } as any);
        }
      }
    } else if (currentDrawingData.value) {
      const pts = convertAnnotoriousToPoints(currentDrawingData.value);
      
      // If this was a 'stray' annotation already in Annotorious (not just a selection),
      // remove it before adding the formal pending version(s).
      if (anno.value && currentDrawingData.value.id) {
        try { anno.value.removeAnnotation(currentDrawingData.value.id); } catch(e) {}
      }

      // 1. Add all results to the store (as separate pending annotations)
      const firstTempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      results.forEach((res, idx) => {
        // We only use the firstTempId for the first result; subsequent results get their own tempId
        // but since they share geometry, clicking the first one will still pull all of them.
        const tempId = idx === 0 ? firstTempId : `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        annotationStore.addPendingAnnotation({
          tempId, imageId: props.selectedImage!.id, ws_id: safeWsId, name: res.type.name, tag_type: res.type.type, value: res.value, color: res.type.color || '#ec4899', is_global: false, polygon: pts,
        } as any);
      });
      
      // 2. Add ONLY ONE polygon to Annotorious for visualization/selection
      // This prevents multiple overlapping polygons for the same area.
      if (anno.value && results.length > 0) {
        const ptsStr = pts.map(p => `${p.x},${p.y}`).join(' ');
        const mainRes = results[0];
        if (mainRes) {
          anno.value.addAnnotation({
            id: firstTempId, type: 'Annotation',
            body: [
              { type: 'TextualBody', value: `${mainRes.type.name}: ${mainRes.value}`, purpose: 'tagging' }, 
              { type: 'TextualBody', value: mainRes.type.color || '#ec4899', purpose: 'highlighting' }
            ],
            target: { selector: { type: 'SvgSelector', value: `<svg><polygon points="${ptsStr}"></polygon></svg>` } },
          });
        }
      }
    }

    if (anno.value) anno.value.cancelSelected();
    updateLabelOverlays();
    toast.info('Kaydedilmeyi bekliyor.');

    // Re-activate drawing mode if we are still in drawing state
    if (props.isDrawingMode) {
      setTimeout(() => startDrawing(), 100);
    }
  } finally {
    isProcessingModal.value = false;
    currentDrawingData.value = null;
    selectedAnnotationData.value = null;
  }
}

function handleModalCancel() {
  if (anno.value) anno.value.cancelSelected();
  isModalOpen.value = false;
  currentDrawingData.value = null;
  selectedAnnotationData.value = null;

  // Re-activate drawing mode if we are still in drawing state
  if (props.isDrawingMode) {
    setTimeout(() => startDrawing(), 100);
  }
}
</script>
