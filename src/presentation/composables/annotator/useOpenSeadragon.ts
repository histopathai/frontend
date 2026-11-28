import { ref, computed, onMounted, onUnmounted, shallowRef, watch, nextTick } from 'vue';
import { useAnnotationStore } from '@/stores/annotation';
import { useAnnotationTypeStore } from '@/stores/annotation_type';
import type { Image } from '@/core/entities/Image';
import OpenSeadragon from 'openseadragon';
import Annotorious from '@recogito/annotorious-openseadragon';
import '@recogito/annotorious-openseadragon/dist/annotorious.min.css';
import { useAuthStore } from '@/stores/auth';
import { useToast } from 'vue-toastification';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL;

export function useOpenSeadragon(viewerId: string) {
  const annotationStore = useAnnotationStore();
  const annotationTypeStore = useAnnotationTypeStore();
  const authStore = useAuthStore();
  const toast = useToast();

  const viewer = shallowRef<OpenSeadragon.Viewer | null>(null);
  const anno = shallowRef<any>(null);
  const currentImageId = ref<string | null>(null);
  const currentWorkspaceId = ref<string | null>(null);
  const loading = ref(false);
  const isDrawingActive = ref(false);

  // Groups without labeling.write (data scientists) see every polygon and its
  // label but get no way to draw, edit, delete or review one.
  const readOnly = computed(() => !authStore.can('labeling.write'));

  // "3. taraf anotasyonlarını gizle" aktifse yalnızca mevcut kullanıcının kendi
  // anotasyonları görüntüleyicide gösterilir; diğerleri (başka kullanıcı/model/import)
  // gizlenir. Store verisi değişmez — sadece canvas gösterimi filtrelenir.
  function getVisibleAnnotations(imageId: string) {
    const all = annotationStore.getAnnotationsByImageId(imageId);
    if (!annotationStore.isOthersHidden(imageId, currentWorkspaceId.value)) return all;
    const uid = String(authStore.user?.userId || '');
    return all.filter((a: any) => String(a.creatorId) === uid);
  }

  const onSelectionCreated = ref<((selection: any) => void) | null>(null);
  const onAnnotationSelected = ref<((annotation: any) => void) | null>(null);
  const onAnnotationCreated = ref<((annotation: any) => void) | null>(null);
  const onAnnotationDeselected = ref<(() => void) | null>(null);
  const onDeleteAnnotationRequest = ref<((annotationId: string) => void) | null>(null);
  const onEditAnnotationRequest = ref<((annotationId: string) => void) | null>(null);
  const onRejectAnnotationRequest = ref<((ids: string[], imageId: string) => void) | null>(null);

  const labelOverlays = ref<Map<string, HTMLElement>>(new Map());
  const activeContextId = ref<string | null>(null);
  let setupTimeout: any = null;

  // Composable seviyesinde tutulur — performUpdateLabelOverlays her render'da günceller,
  // handleUpdate da en güncel grup bilgisini okur.
  let polyGroups = new Map<string, any>();

  function clearLabelOverlays() {
    if (!viewer.value) return;
    labelOverlays.value.forEach((el) => {
      try { viewer.value?.removeOverlay(el); } catch (e) {}
    });
    labelOverlays.value.clear();
  }

  let debounceTimeout: any = null;
  function updateLabelOverlays() {
    if (debounceTimeout) clearTimeout(debounceTimeout);
    debounceTimeout = setTimeout(() => {
      performUpdateLabelOverlays();
    }, 50);
  }

  function performUpdateLabelOverlays() {
    if (!viewer.value || !currentImageId.value) return;
    clearLabelOverlays();

    const processed = new Set<string>();
    const drawLabel = (id: string, polygon: any[], text: string, color: string, resource: string, creatorId: string, creatorName: string, isReviewFlag: boolean) => {
      try {
        if (!polygon || polygon.length === 0) return;
        const polyKey = polygon.map((p) => Math.round(p.x || p.X || 0) + ',' + Math.round(p.y || p.Y || 0)).join('|');
        if (processed.has(polyKey)) return;
        processed.add(polyKey);

        const labelDiv = document.createElement('div');
        labelDiv.className = 'a9s-label-overlay';
        labelDiv.style.pointerEvents = 'none';
        labelDiv.style.zIndex = '9999';

        const isManual = resource === 'manual';
        const currentUserId = authStore.user?.userId || '';
        const isReviewMode = isReviewFlag || resource === 'model' || resource === 'imported' || (isManual && creatorId && currentUserId && String(creatorId) !== String(currentUserId));


        const badgeSource = resource.toUpperCase();
        const displayName = (creatorName && creatorName !== creatorId) ? creatorName : (creatorId || '');
        const showBadge = (displayName && String(creatorId) !== String(currentUserId)) || (resource !== 'manual');

        const minY = Math.min(...polygon.map((p) => p.y || p.Y || 0));
        const topPoints = polygon.filter(p => (p.y || p.Y || 0) === minY);
        const anchorX = topPoints.reduce((sum, p) => sum + (p.x || p.X || 0), 0) / topPoints.length;

        const contentSize = (viewer.value as any).world.getItemAt(0)?.getContentSize();
        const imgWidth = contentSize?.x || 0;

        const isNearTop = minY < 60;
        const isNearLeft = anchorX < 100;
        const isNearRight = anchorX > (imgWidth - 200);

        const translateX = isNearLeft ? '0%' : (isNearRight ? '-100%' : '-50%');
        const translateY = isNearTop ? '10px' : '-130%';

        const isDirty = annotationStore.dirtyAnnotations.has(id);
        const isMe = String(creatorId) === String(currentUserId);
        const effectiveReviewMode = isReviewFlag && !isMe;

        labelDiv.innerHTML = `
          <div class="a9s-label-bubble" data-id="${id}" style="display: inline-flex; flex-direction: column; align-items: ${isNearLeft ? 'flex-start' : isNearRight ? 'flex-end' : 'center'}; gap: 2px; transform: translate(${translateX}, ${translateY}); pointer-events: auto; transition: all 0.2s ease;">

            <!-- Details Badge (Revealed on hover) -->
            <div class="hover-only" style="opacity: 0; transition: opacity 0.2s ease; pointer-events: none;">
              ${showBadge ? `
                <div style="display: flex; align-items: center; gap: 4px; padding: 1px 6px; border-radius: 8px; background: rgba(15, 23, 42, 0.9); color: #94a3b8; font-size: 7px; font-weight: 800; border: 1px solid ${color}44; margin-bottom: -2px; z-index: 10;">
                  <span style="color: ${resource === 'model' ? '#818cf8' : resource === 'imported' ? '#fbbf24' : '#94a3b8'};">${badgeSource}</span>
                  ${displayName ? `<span style="width: 1px; height: 5px; background: rgba(255,255,255,0.2);"></span><span style="color: white;">${displayName}</span>` : ''}
                </div>
              ` : ''}
            </div>

            <div class="main-pill" style="display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 12px; background: rgba(15, 23, 42, 0.2); color: white; font-size: 9px; font-weight: 700; border: 1.5px solid ${color}; white-space: nowrap; box-shadow: 0 4px 10px ${color}11; position: relative; transition: all 0.2s ease;">
              <span>${text || 'Anotasyon'}</span>

              ${readOnly.value ? '' : `
              <div style="width: 1px; height: 10px; background: rgba(255,255,255,0.2); margin: 0 6px;"></div>

              <div style="display: flex; align-items: center; gap: 4px;">
                ${effectiveReviewMode ? `
                  <button id="edit-pts-${id}" style="background: none; border: none; color: #94a3b8; cursor: pointer; padding: 1px; display: flex; align-items: center; justify-content: center;">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                  </button>
                  <button id="approve-${id}" title="${isDirty ? 'Önce kaydedin' : 'Onayla'}" ${isDirty ? 'disabled' : ''} style="background: none; border: none; color: #10b981; ${isDirty ? 'opacity: 0.3;' : 'cursor: pointer;'} padding: 1px; display: flex; align-items: center; justify-content: center;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5"><polyline points="20 6 9 17 4 12"/></svg>
                  </button>
                  <button id="reject-${id}" title="${isDirty ? 'Önce kaydedin' : 'Reddet'}" ${isDirty ? 'disabled' : ''} style="background: none; border: none; color: #f43f5e; ${isDirty ? 'opacity: 0.3;' : 'cursor: pointer;'} padding: 1px; display: flex; align-items: center; justify-content: center;">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                  </button>
                  ${authStore.isAdmin ? `
                  <!-- Admins may also delete someone else's polygon; review stays as it is. -->
                  <button id="del-${id}" title="Sil (admin)" style="background: none; border: none; color: #94a3b8; cursor: pointer; padding: 1px; display: flex; align-items: center; justify-content: center;">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                  </button>
                  ` : ''}
                ` : `
                  <button id="edit-pts-${id}" style="background: none; border: none; color: #94a3b8; cursor: pointer; padding: 1px;">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                  </button>
                  <button id="del-${id}" style="background: none; border: none; color: #f43f5e; cursor: pointer; padding: 1px;">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                  </button>
                `}
              </div>
              `}
              
              <!-- Pin Line Indicator -->
              <div class="pin-line" style="position: absolute; ${isNearTop ? 'top: -30px; height: 30px;' : 'bottom: -30px; height: 30px;'} left: 50%; transform: translateX(-50%); width: 1.2px; background: ${color}; opacity: 0.3; transition: all 0.2s ease;"></div>
            </div>
          </div>
        `;

        const bubble = labelDiv.querySelector('.a9s-label-bubble') as HTMLElement;
        const mainPill = labelDiv.querySelector('.main-pill') as HTMLElement;
        const hoverItems = labelDiv.querySelectorAll('.hover-only');

        if (bubble) {
          bubble.addEventListener('mouseenter', () => {
            if (viewer.value) (viewer.value as any).setMouseNavEnabled(false);
            bubble.style.transform = `translate(${translateX}, ${translateY}) scale(1.05)`;
            bubble.style.zIndex = '10000';
            if (mainPill) {
              mainPill.style.background = 'rgba(15, 23, 42, 0.95)';
              mainPill.style.padding = '4px 10px';
            }
            hoverItems.forEach(el => (el as HTMLElement).style.opacity = '1');
            document.querySelectorAll('.a9s-label-bubble').forEach(b => {
              if (b !== bubble) (b as HTMLElement).style.opacity = '0.2';
            });
            document.querySelectorAll('.a9s-annotation').forEach(s => {
              const sid = s.getAttribute('data-id');
              if (sid !== id) (s as HTMLElement).style.opacity = '0.1';
              else { (s as HTMLElement).style.strokeWidth = '8px'; (s as HTMLElement).style.filter = `drop-shadow(0 0 10px ${color})`; }
            });
          });

          bubble.addEventListener('mouseleave', () => {
            if (viewer.value) (viewer.value as any).setMouseNavEnabled(true);
            bubble.style.transform = `translate(${translateX}, ${translateY}) scale(1)`;
            bubble.style.opacity = '1';
            bubble.style.zIndex = '';
            if (mainPill) {
              mainPill.style.background = 'rgba(15, 23, 42, 0.2)';
              mainPill.style.padding = '2px 8px';
            }
            hoverItems.forEach(el => (el as HTMLElement).style.opacity = '0');
            document.querySelectorAll('.a9s-label-bubble').forEach(b => {
              (b as HTMLElement).style.opacity = '1';
            });
            document.querySelectorAll('.a9s-annotation').forEach(s => {
              (s as HTMLElement).style.opacity = '1';
              (s as HTMLElement).style.strokeWidth = '';
              (s as HTMLElement).style.filter = '';
            });
          });

          bubble.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;
            // Don't select if they clicked one of the action buttons inside the bubble
            if (target.closest('button')) return;

            e.stopPropagation();
            e.preventDefault();
            if (anno.value && !isDrawingActive.value) {
              anno.value.selectAnnotation(id);
            }
          });
        }

        const editBtn = labelDiv.querySelector(`#edit-pts-${id}`);
        if (editBtn) editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          e.preventDefault();
          if (onEditAnnotationRequest.value) {
            onEditAnnotationRequest.value(id);
          } else if (anno.value) {
            (window as any)._skipAnnotationModal = true;
            anno.value.selectAnnotation(id);
          }
        });

        const delBtn = labelDiv.querySelector(`#del-${id}`);
        if (delBtn) delBtn.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); if (onDeleteAnnotationRequest.value) onDeleteAnnotationRequest.value(id); });

        const approveBtn = labelDiv.querySelector(`#approve-${id}`);
        if (approveBtn) approveBtn.addEventListener('click', (e) => { 
          e.stopPropagation(); e.preventDefault(); 
          const group = Array.from(polyGroups.values()).find(g => g.ids.includes(id));
          if (group) {
            group.ids.forEach((gid: string) => annotationStore.approveAnnotation(gid));
          } else {
            annotationStore.approveAnnotation(id); 
          }
        });

        const rejectBtn = labelDiv.querySelector(`#reject-${id}`);
        if (rejectBtn) rejectBtn.addEventListener('click', (e) => {
          e.stopPropagation(); e.preventDefault();
          const group = Array.from(polyGroups.values()).find(g => g.ids.includes(id));
          const idsToReject = group ? group.ids : [id];
          if (onRejectAnnotationRequest.value) {
            onRejectAnnotationRequest.value(idsToReject, currentImageId.value || '');
          }
        });

        const imagePoint = new OpenSeadragon.Point(anchorX, minY);
        const viewportPoint = viewer.value?.viewport.imageToViewportCoordinates(imagePoint);
        
        if (viewportPoint) {
          viewer.value?.addOverlay({
            element: labelDiv,
            location: viewportPoint,
            placement: OpenSeadragon.Placement.TOP_LEFT
          });
          labelOverlays.value.set(id, labelDiv);
        }
      } catch (err) {
        console.error('drawLabel failed', err);
      }
    };

    // --- Phase 1: Group annotations by polygon geometry ---
    interface PolyGroup {
      ids: string[]; // ALL annotation IDs in this group
      polygon: any[];
      labels: Array<{ text: string; color: string }>;
      resource: string;
      creatorId: string;
      creatorName: string;
      isReview: boolean;
    }

    polyGroups = new Map<string, any>();

    const getPolyKey = (polygon: any[]) =>
      polygon.map((p) => Math.round(p.x || p.X || 0) + ',' + Math.round(p.y || p.Y || 0)).join('|');

    // Persisted annotations (3. taraf gizleme filtresi uygulanmış)
    getVisibleAnnotations(currentImageId.value)
      .forEach((ann) => {
        if (!ann.polygon || ann.polygon.length === 0) return;
        const dirty = annotationStore.dirtyAnnotations.get(String(ann.id));
        const poly = dirty?.polygon || ann.polygon;
        const polyKey = getPolyKey(poly);
        const baseText = String(dirty?.value || (ann as any).tag?.value || ann.value).trim();
        const color = ann.color || '#ef4444';
        const creatorName = annotationStore.userNames[ann.creatorId] || ann.creatorName || '';

        if (polyGroups.has(polyKey)) {
          const group = polyGroups.get(polyKey)!;
          group.ids.push(String(ann.id));
          group.labels.push({ text: baseText, color });
        } else {
          polyGroups.set(polyKey, {
            ids: [String(ann.id)],
            polygon: poly,
            labels: [{ text: baseText, color }],
            resource: ann.resource,
            creatorId: ann.creatorId,
            creatorName,
            isReview: !!(ann as any).isReview,
          });
        }
      });

    // Pending annotations
    annotationStore.pendingAnnotations.filter(p => String(p.imageId) === String(currentImageId.value))
      .forEach(p => {
        if (!p.polygon || p.polygon.length === 0) return;
        const polyKey = getPolyKey(p.polygon);
        const baseText = String(p.value).trim();
        const color = '#ef4444'; // Pending = RED

        if (polyGroups.has(polyKey)) {
          const group = polyGroups.get(polyKey)!;
          group.labels.push({ text: baseText, color });
        } else {
          polyGroups.set(polyKey, {
            ids: [p.tempId],
            polygon: p.polygon,
            labels: [{ text: baseText, color }],
            resource: 'manual',
            creatorId: authStore.user?.userId || '',
            creatorName: authStore.user?.displayName || '',
            isReview: false,
          });
        }
      });

    // --- Phase 2: Draw one label per polygon group ---
    polyGroups.forEach((group) => {
      const combinedText = group.labels.map((l: {text: string; color: string}) => l.text).join(' · ');
      const primaryColor = group.labels[0]?.color || '#ef4444';
      const primaryId = group.ids?.[0] ?? '';

      drawLabel(primaryId, group.polygon, combinedText, primaryColor, group.resource, group.creatorId, group.creatorName, group.isReview);
    });
  }

  function startDrawing() {
    if (readOnly.value) return;
    if (anno.value && viewer.value) {
      isDrawingActive.value = true;
      (viewer.value as any).setMouseNavEnabled(false);
      anno.value.setDrawingTool('polygon');
      anno.value.setDrawingEnabled(true);
    }
  }
  function stopDrawing() {
    if (anno.value && viewer.value) {
      isDrawingActive.value = false;
      (viewer.value as any).setMouseNavEnabled(true);
      anno.value.setDrawingEnabled(false);
      anno.value.setDrawingTool(null);
    }
  }

  // Drawing mode fully disables OSD's own mouse nav (setMouseNavEnabled(false) above), so
  // Space-to-pan drives the viewport directly instead — same math (including the
  // constrainDuringPan edge clamp) OSD's own canvas-drag handler uses internally, so it
  // feels identical to native drag-to-pan instead of over-panning past the image bounds.
  function panByPixels(dxPixels: number, dyPixels: number, immediately = false) {
    if (!viewer.value) return;
    const v = viewer.value as any;
    const viewport = v.viewport;
    const pixelDelta = new OpenSeadragon.Point(dxPixels, dyPixels).negate();

    if (v.constrainDuringPan) {
      const delta = viewport.deltaPointsFromPixels(pixelDelta);
      viewport.centerSpringX.target.value += delta.x;
      viewport.centerSpringY.target.value += delta.y;
      const constrainedBounds = viewport.getConstrainedBounds();
      viewport.centerSpringX.target.value -= delta.x;
      viewport.centerSpringY.target.value -= delta.y;
      if (constrainedBounds.xConstrained) pixelDelta.x = 0;
      if (constrainedBounds.yConstrained) pixelDelta.y = 0;
    }

    viewport.panBy(viewport.deltaPointsFromPixels(pixelDelta), immediately);
  }

  // Annotorious's active drawing tool. Not public API, but the property names survive
  // the minified bundle (OSDAnnotationLayer reads tools.current.* itself). Returns null
  // if a future Annotorious version moves them, and callers then just skip the extras.
  function getActiveDrawingTool(): any | null {
    return (anno.value as any)?._app?.current?.annotationLayer?.tools?.current ?? null;
  }

  // True between a polygon's first vertex and its closing double-click.
  function isPolygonInProgress(): boolean {
    return isDrawingActive.value && !!getActiveDrawingTool()?.isDrawing;
  }

  // Panning moves the image under a cursor that hasn't moved, and no mousemove fires,
  // so the polygon's trailing edge would stay pinned to the old image spot. This
  // re-aims it at what's under the cursor now. The annotation layer draws in image
  // pixel coordinates, the same space OSD's viewerElementToImageCoordinates gives.
  function syncRubberbandToClientPoint(clientX: number, clientY: number) {
    const tool = getActiveDrawingTool();
    const v = viewer.value as any;
    if (!tool?.isDrawing || typeof tool.onMouseMove !== 'function' || !v) return;
    const item = v.world?.getItemAt(0);
    if (!item) return;
    const rect = v.element.getBoundingClientRect();
    const pt = item.viewerElementToImageCoordinates(
      new OpenSeadragon.Point(clientX - rect.left, clientY - rect.top)
    );
    try {
      tool.onMouseMove(pt.x, pt.y);
    } catch {
      /* rubberband not ready yet — the next real mousemove will catch up */
    }
  }

  // Scroll-to-zoom during drawing: also disabled by setMouseNavEnabled(false) in
  // startDrawing(), so this replicates OSD's own onCanvasScroll (same zoomPerScroll
  // factor, cursor-anchored zoom) directly. Unlike panning, wheel input never
  // competes with Annotorious's own vertex placement, so this doesn't need to be
  // gated behind Space — it can just work whenever drawing is active.
  function zoomAtClientPoint(deltaY: number, clientX: number, clientY: number) {
    if (!viewer.value) return;
    const v = viewer.value as any;
    const viewport = v.viewport;
    const rect = v.canvas.getBoundingClientRect();
    const pixel = new OpenSeadragon.Point(clientX - rect.left, clientY - rect.top);
    const factor = Math.pow(v.zoomPerScroll, deltaY < 0 ? 1 : -1);
    viewport.zoomBy(factor, viewport.pointFromPixel(pixel, true));
    viewport.applyConstraints();
  }

  function initViewer() {
    if (viewer.value) viewer.value.destroy();
    const container = document.getElementById(viewerId);
    if (!container) return;
    viewer.value = OpenSeadragon({
      id: viewerId,
      prefixUrl: 'https://cdn.jsdelivr.net/npm/openseadragon@4.1/build/openseadragon/images/',
      tileSources: [],
      animationTime: 0.3,
      blendTime: 0.1,
      constrainDuringPan: true,
      maxZoomPixelRatio: 2,
      visibilityRatio: 1,
      zoomPerScroll: 1.2,
      showNavigationControl: true,
      loadTilesWithAjax: true,
      ajaxWithCredentials: true,
    });
    viewer.value.addHandler('open', () => {
      setupAnnotorious();
    });
  }

  const setupAnnotorious = () => {
    if (!viewer.value) return;
    document.querySelectorAll('.a9s-annotationlayer').forEach(el => el.remove());

    if (setupTimeout) clearTimeout(setupTimeout);
    setupTimeout = setTimeout(() => {
      try {
        if (anno.value) {
          try { 
            anno.value.destroy(); 
            anno.value = null;
          } catch (e) { /* ignore */ }
        }

        anno.value = new (Annotorious as any)(viewer.value, {
          locale: 'en',
          allowEmpty: true,
          // Shapes stay selectable but get no edit handles.
          readOnly: readOnly.value,
          disableEditor: true,
          keyboardShortcuts: false,
          formatter: (annotation: any) => {
            const id = String(annotation.id).replace('#', '');
            const ann = annotationStore.annotations.find(a => String(a.id) === id) || 
                        annotationStore.pendingAnnotations.find(p => p.tempId === id);
            
            const color = ann?.color || '#ef4444';
            return { style: `stroke: ${color}; stroke-width: 2.5; fill: ${color}; fill-opacity: 0.25;` };
          }
        });

        anno.value.setDrawingTool('polygon');
        anno.value.setDrawingEnabled(false);
        
        anno.value.on('createSelection', (selection: any) => onSelectionCreated.value?.(selection));
        anno.value.on('updateAnnotation', handleUpdate);
        anno.value.on('deleteAnnotation', (ann: any) => { 
          if (currentImageId.value) annotationStore.deleteAnnotation(ann.id, currentImageId.value); 
          updateLabelOverlays(); 
        });
        anno.value.on('selectAnnotation', () => onAnnotationSelected.value?.(anno.value.getSelected()));
        anno.value.on('cancelSelected', () => onAnnotationDeselected.value?.());
        anno.value.on('createAnnotation', (annotation: any) => {
          onAnnotationCreated.value?.(annotation);
          setTimeout(() => { updateLabelOverlays(); attachSvgListeners(); }, 50);
        });

        attachSvgListeners();
        
        // Finalize load if image was already pending
        if (currentImageId.value) loadAnnotations(currentImageId.value);
      } catch (err) {
        console.warn("Annotorious init failed safely", err);
      }
    }, 50);
  };

  const attachSvgListeners = () => {
    const svgLayer = document.querySelector('.a9s-annotationlayer') as any;
    if (!svgLayer || svgLayer._listenersAttached) return;
    svgLayer._listenersAttached = true;

    svgLayer.addEventListener('mouseover', (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const shape = target.closest('.a9s-annotation');
      if (shape) {
        const id = shape.getAttribute('data-id')?.replace('#', '');
        if (id) {
          const bubble = document.querySelector(`.a9s-label-bubble[data-id="${id}"]`) as HTMLElement;
          if (bubble) {
            const transform = bubble.style.transform.split(' scale')[0];
            bubble.style.transform = `${transform} scale(1.1)`;
            bubble.style.zIndex = '10000';
            bubble.style.opacity = '1';
            const mainPill = bubble.querySelector('.main-pill') as HTMLElement;
            if (mainPill) {
              mainPill.style.background = 'rgba(15, 23, 42, 0.95)';
              mainPill.style.padding = '4px 10px';
              mainPill.style.boxShadow = `0 0 15px white, 0 4px 12px ${mainPill.style.borderColor}`;
            }
            bubble.querySelectorAll('.hover-only').forEach(el => (el as HTMLElement).style.opacity = '1');
            document.querySelectorAll('.a9s-label-bubble').forEach(b => { if (b !== bubble) (b as HTMLElement).style.opacity = '0.2'; });
            document.querySelectorAll('.a9s-annotation').forEach(s => {
              const sid = s.getAttribute('data-id');
              if (sid !== id) (s as HTMLElement).style.opacity = '0.1';
              else { (s as HTMLElement).style.strokeWidth = '8px'; (s as HTMLElement).style.filter = `drop-shadow(0 0 12px white) drop-shadow(0 0 8px ${s.getAttribute('stroke') || 'white'})`; }
            });
          }
        }
      }
    });

    svgLayer.addEventListener('mouseout', (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const shape = target.closest('.a9s-annotation');
      if (shape) {
        const id = shape.getAttribute('data-id')?.replace('#', '');
        if (id) {
          const bubble = document.querySelector(`.a9s-label-bubble[data-id="${id}"]`) as HTMLElement;
          if (bubble) {
            const transform = bubble.style.transform.split(' scale')[0];
            bubble.style.transform = `${transform} scale(1)`;
            bubble.style.opacity = '1';
            bubble.style.zIndex = '';
            const mainPill = bubble.querySelector('.main-pill') as HTMLElement;
            if (mainPill) { mainPill.style.background = 'rgba(15, 23, 42, 0.2)'; mainPill.style.padding = '2px 8px'; mainPill.style.boxShadow = ''; }
            bubble.querySelectorAll('.hover-only').forEach(el => (el as HTMLElement).style.opacity = '0');
            document.querySelectorAll('.a9s-label-bubble').forEach(b => { (b as HTMLElement).style.opacity = '1'; });
            document.querySelectorAll('.a9s-annotation').forEach(s => { (s as HTMLElement).style.opacity = '1'; (s as HTMLElement).style.strokeWidth = ''; (s as HTMLElement).style.filter = ''; });
          }
        }
      }
    });

    svgLayer.addEventListener('click', (e: MouseEvent) => {
      if (isDrawingActive.value) return;
      const target = e.target as HTMLElement;
      const shape = target.closest('.a9s-annotation');
      if (shape) {
        const id = shape.getAttribute('data-id')?.replace('#', '');
        if (id) {
          e.stopPropagation();
          e.preventDefault();
          if (anno.value) {
            anno.value.selectAnnotation(id);
          }
        }
      }
    });
  };

  const handleUpdate = (annotation: any) => {
      const rawId = annotation.id || anno.value?.getSelected()?.id;
      if (!rawId) return;
      
      const selector = (annotation as any).target?.selector?.value || (annotation as any).selector?.value || '';
      if (!selector) return;
      let pointsStr = '';
      if (selector.includes('points=')) {
        const match = selector.match(/points=["']([^"']+)["']/);
        if (match) pointsStr = match[1];
      } else { pointsStr = selector; }
      if (!pointsStr) return;
      const coords = pointsStr.trim().split(/[\s,]+/).filter((v: string) => v !== '');
      const polygonData: {x: number; y: number}[] = [];
      for (let i = 0; i < coords.length; i += 2) {
        const x = parseFloat(coords[i] ?? '');
        const y = parseFloat(coords[i + 1] ?? '');
        if (!isNaN(x) && !isNaN(y)) polygonData.push({ x, y });
      }
      if (polygonData.length < 3) return;

      // Find the primary annotation to check for group
      const targetId = String(rawId).replace('#', '');
      const group = Array.from(polyGroups.values()).find(g => g.ids.includes(targetId));
      const idsToUpdate: string[] = group ? group.ids : [targetId];

      idsToUpdate.forEach((id: string) => {
        const ann = annotationStore.annotations.find(a => String(a.id) === id);
        if (ann) {
          // Polygon'u direkt mutate et — updateAnnotationInState ÇAĞIRMA.
          // Çağırırsan needsRefresh++ → loadAnnotations → clearAnnotations → editing iptal + ghost polygon.
          ann.polygon = polygonData as any;

          // Her durumda dirty işaretle → navbar "Kaydet" aktif olur.
          // Kaydetme sırasında creatorId kontrolü yapılır: kendi anotasyonu ise PUT, değilse review olarak gönderilir.
          annotationStore.addDirtyAnnotation(id, {});
        } else {
          annotationStore.updatePendingAnnotation(id, { polygon: polygonData });
        }
      });
      updateLabelOverlays();
    };

  async function loadAnnotations(imageId: string, skipFetch: boolean = false) {
    if (!anno.value || activeContextId.value !== imageId) return;
    anno.value.clearAnnotations();
    clearLabelOverlays();
    try {
      if (!skipFetch) await annotationStore.fetchAnnotationsByImage(imageId, { limit: 100 }, { showToast: false });
      if (activeContextId.value !== imageId) return;
      const imageAnnotations = getVisibleAnnotations(imageId);

      // Aynı polygon koordinatlarına sahip birden fazla anotasyon (birden fazla lokal etiket)
      // tek bir OSD poligonu olarak eklenmeli; sadece grubun birincil (primary) ID'si OSD'ye gönderilir.
      const getPolyKey = (poly: any[]) =>
        poly.map((p) => Math.round(p.x || p.X || 0) + ',' + Math.round(p.y || p.Y || 0)).join('|');

      const seenPolyKeys = new Set<string>();
      const w3c = imageAnnotations.map((ann) => {
          if (!ann.polygon || ann.polygon.length === 0) return null;
          const polyKey = getPolyKey(ann.polygon);
          if (seenPolyKeys.has(polyKey)) return null; // Bu polygon zaten eklendi
          seenPolyKeys.add(polyKey);

          const polygonStr = ann.polygon.map((p) => p.x + ',' + p.y).join(' ');
          const annType = annotationTypeStore.annotationTypes.find(t => t.id === ann.annotationTypeId);
          const tagValue = ann.value || annType?.name || 'Tag';
          const tagIndex = annotationStore.getTagIndex(ann.annotationTypeId, tagValue);

          return {
            '@context': 'http://www.w3.org/ns/anno.jsonld',
            type: 'Annotation', id: String(ann.id),
            body: [
              { type: 'TextualBody', value: String(tagValue), purpose: 'tagging' },
              { type: 'TextualBody', value: ann.annotationTypeId, purpose: 'metadata' },
              { type: 'TextualBody', value: String(tagIndex), purpose: 'index' },
            ],
            target: { selector: { type: 'SvgSelector', value: '<svg><polygon points="' + polygonStr + '" /></svg>' } },
          };
      }).filter(Boolean);
      anno.value.setAnnotations(w3c);
      updateLabelOverlays();
      // Re-attach SVG hover listeners since the SVG DOM was recreated
      setTimeout(() => attachSvgListeners(), 100);
    } catch (e) {}
  }

  async function loadImage(image: Image | null) {
    if (!viewer.value) return;
    activeContextId.value = image?.id || null;
    currentWorkspaceId.value = image ? ((image as any).wsId || image.parent?.id || null) : null;
    currentImageId.value = null;
    if (anno.value) anno.value.clearAnnotations();
    clearLabelOverlays();
    loading.value = false;
    viewer.value.removeAllHandlers('open');
    viewer.value.close();
    if (!image) return;
    if (!image.status.isProcessed()) { toast.warning('İşlenmemiş görüntü.'); return; }
    loading.value = true;
    const loadId = image.id;
    const onOpen = async () => {
      if (activeContextId.value !== loadId) { loading.value = false; return; }
      currentImageId.value = loadId;
      loading.value = false;
      setupAnnotorious();
      await loadAnnotations(loadId);
    };
    viewer.value.addHandler('open', onOpen);
    viewer.value.open(API_BASE_URL + '/api/v1/proxy/' + image.processedpath + '/image.dzi');
  }


  onMounted(() => nextTick(initViewer));
  watch(() => annotationStore.userNames, () => { performUpdateLabelOverlays(); }, { deep: true });

  // "3. taraf anotasyonlarını gizle" tercihi değişince görüntüleyiciyi yeniden çiz
  // (skipFetch=true → yeniden istek atmadan store verisinden filtreli render).
  watch(
    () => (currentImageId.value ? annotationStore.isOthersHidden(currentImageId.value, currentWorkspaceId.value) : false),
    () => { if (currentImageId.value) loadAnnotations(currentImageId.value, true); }
  );

  onUnmounted(() => { 
    clearTimeout(setupTimeout);
    if (anno.value) { try { anno.value.destroy(); } catch (e) {} }
    if (viewer.value) { viewer.value.destroy(); viewer.value = null; anno.value = null; }
  });

  function highlightAnnotation(annotationId: string) {
    if (!viewer.value || !currentImageId.value) return;

    // 1. Find the annotation to get its polygon
    const ann = annotationStore.annotations.find(a => String(a.id) === String(annotationId));
    if (!ann || !ann.polygon || ann.polygon.length === 0) return;

    // 2. Compute bounding box in image coordinates
    const xs = ann.polygon.map(p => p.x);
    const ys = ann.polygon.map(p => p.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const pad = Math.max(maxX - minX, maxY - minY) * 0.3;

    // 3. Convert to viewport coordinates and pan/zoom
    const topLeft = viewer.value.viewport.imageToViewportCoordinates(minX - pad, minY - pad);
    const bottomRight = viewer.value.viewport.imageToViewportCoordinates(maxX + pad, maxY + pad);
    const bounds = new OpenSeadragon.Rect(
      topLeft.x,
      topLeft.y,
      bottomRight.x - topLeft.x,
      bottomRight.y - topLeft.y
    );
    viewer.value.viewport.fitBounds(bounds, false);

    // 4. Flash the SVG polygon with a pulse animation
    setTimeout(() => {
      const shapes = document.querySelectorAll('.a9s-annotation');
      shapes.forEach(s => {
        const sid = s.getAttribute('data-id')?.replace('#', '');
        if (sid === annotationId) {
          const el = s as HTMLElement;
          // Dim all others
          shapes.forEach(other => {
            if (other !== s) (other as HTMLElement).style.opacity = '0.15';
          });
          document.querySelectorAll('.a9s-label-bubble').forEach(b => {
            if ((b as HTMLElement).dataset.id !== annotationId) (b as HTMLElement).style.opacity = '0.15';
          });

          // Pulse the target
          el.style.transition = 'all 0.3s ease';
          el.style.strokeWidth = '10px';
          el.style.filter = 'drop-shadow(0 0 20px white) drop-shadow(0 0 12px currentColor)';

          // Reset after 2 seconds
          setTimeout(() => {
            el.style.strokeWidth = '';
            el.style.filter = '';
            shapes.forEach(other => (other as HTMLElement).style.opacity = '1');
            document.querySelectorAll('.a9s-label-bubble').forEach(b => (b as HTMLElement).style.opacity = '1');
          }, 2000);
        }
      });
    }, 400);
  }

  return {
    loading, loadImage, loadAnnotations, startDrawing, stopDrawing, panByPixels, zoomAtClientPoint,
    isPolygonInProgress, syncRubberbandToClientPoint,
    anno, viewer, updateLabelOverlays, highlightAnnotation,
    onSelectionCreated, onAnnotationSelected, onAnnotationCreated, onAnnotationDeselected, onDeleteAnnotationRequest, onEditAnnotationRequest, onRejectAnnotationRequest
  };
}
