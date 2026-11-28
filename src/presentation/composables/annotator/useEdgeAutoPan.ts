import { onUnmounted } from 'vue';

// Edge auto-pan while a polygon is being drawn: once the cursor rests near an edge of
// the viewer, the image scrolls that way, faster the closer the cursor gets to the
// edge. The pathologist can keep tracing a structure off-screen without holding Space.

export interface EdgeAutoPanTuning {
  /** Width in px of the band along each edge that triggers panning. */
  margin: number;
  /** Speed in px/s with the cursor right on the edge. */
  maxSpeed: number;
  /** How long in ms the cursor has to stay in the band before panning starts, so
   *  that crossing the edge on the way to the sidebar doesn't nudge the image. */
  dwellMs: number;
}

export const DEFAULT_EDGE_AUTO_PAN: EdgeAutoPanTuning = {
  margin: 56,
  maxSpeed: 1100,
  dwellMs: 120,
};

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Screen-space speed (px/s) the image should move for a cursor at (x, y) inside rect.
 * Positive vx means the cursor is at the right edge, so the view moves right to show
 * more of the image there. Zero outside the edge bands or outside the rect.
 */
export function edgeVelocity(
  x: number,
  y: number,
  rect: RectLike,
  tuning: EdgeAutoPanTuning = DEFAULT_EDGE_AUTO_PAN
): { vx: number; vy: number } {
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return { vx: 0, vy: 0 };
  // On a small viewer, keep the bands from eating the whole drawing area.
  const margin = Math.min(tuning.margin, rect.width / 4, rect.height / 4);
  if (margin <= 0) return { vx: 0, vy: 0 };

  // 0 at the inner edge of the band, 1 at the viewer edge; squared so the slow
  // part of the band is wide and the fast part only kicks in right at the edge.
  const ramp = (dist: number) => {
    if (dist >= margin) return 0;
    const t = 1 - Math.max(dist, 0) / margin;
    return t * t;
  };

  const vx = (ramp(rect.right - x) - ramp(x - rect.left)) * tuning.maxSpeed;
  const vy = (ramp(rect.bottom - y) - ramp(y - rect.top)) * tuning.maxSpeed;
  return { vx, vy };
}

interface EdgeAutoPanOptions {
  getElement: () => HTMLElement | null;
  /** Checked every frame: drawing mode on, no modal, no Space-pan, polygon started. */
  isActive: () => boolean;
  /** Elements in the band that shouldn't trigger panning, e.g. OSD's zoom buttons. */
  isBlockedTarget?: (target: EventTarget | null) => boolean;
  /** Same semantics as a drag: (dx, dy) moves the image content by that many px. */
  panByPixels: (dx: number, dy: number) => void;
  /** Called after each pan step with the cursor position, to keep the preview line on it. */
  onPanned?: (clientX: number, clientY: number) => void;
  tuning?: EdgeAutoPanTuning;
}

export function useEdgeAutoPan(options: EdgeAutoPanOptions) {
  const tuning = options.tuning ?? DEFAULT_EDGE_AUTO_PAN;

  let pointerX = 0;
  let pointerY = 0;
  let pointerTarget: EventTarget | null = null;
  let hasPointer = false;
  let frame: number | null = null;
  let lastFrameTime = 0;
  let zoneEnteredAt: number | null = null;

  function currentVelocity() {
    if (!hasPointer || !options.isActive()) return null;
    if (options.isBlockedTarget?.(pointerTarget)) return null;
    const el = options.getElement();
    if (!el) return null;
    const v = edgeVelocity(pointerX, pointerY, el.getBoundingClientRect(), tuning);
    return v.vx === 0 && v.vy === 0 ? null : v;
  }

  function tick(now: number) {
    frame = null;
    const v = currentVelocity();
    if (!v) {
      zoneEnteredAt = null;
      return;
    }
    if (zoneEnteredAt === null) zoneEnteredAt = now;

    // Cap dt so a backgrounded tab or a long frame doesn't fling the view.
    const dt = Math.min((now - lastFrameTime) / 1000, 0.05);
    lastFrameTime = now;

    if (now - zoneEnteredAt >= tuning.dwellMs && dt > 0) {
      // Showing more on the right means moving the content left, hence the minus.
      options.panByPixels(-v.vx * dt, -v.vy * dt);
      options.onPanned?.(pointerX, pointerY);
    }
    frame = requestAnimationFrame(tick);
  }

  function ensureRunning() {
    if (frame !== null) return;
    if (!currentVelocity()) {
      zoneEnteredAt = null;
      return;
    }
    lastFrameTime = performance.now();
    frame = requestAnimationFrame(tick);
  }

  function stop() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    zoneEnteredAt = null;
  }

  function handlePointerMove(e: PointerEvent) {
    // Touch has no hover: the finger is down only while placing a vertex.
    if (e.pointerType === 'touch') return;
    pointerX = e.clientX;
    pointerY = e.clientY;
    pointerTarget = e.target;
    hasPointer = true;
    ensureRunning();
  }

  function handleLeave() {
    hasPointer = false;
    stop();
  }

  function handleDocumentMouseOut(e: MouseEvent) {
    // relatedTarget null means the pointer left the window altogether.
    if (!e.relatedTarget) handleLeave();
  }

  function start() {
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('blur', handleLeave);
    document.addEventListener('mouseout', handleDocumentMouseOut);
  }

  function dispose() {
    stop();
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('blur', handleLeave);
    document.removeEventListener('mouseout', handleDocumentMouseOut);
  }

  onUnmounted(dispose);

  return { start, stop, dispose };
}
