import { describe, it, expect } from 'vitest';
import { edgeVelocity, DEFAULT_EDGE_AUTO_PAN } from '../useEdgeAutoPan';

const rect = { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
const { margin, maxSpeed } = DEFAULT_EDGE_AUTO_PAN;

describe('edgeVelocity', () => {
  it('is zero in the middle of the viewer', () => {
    expect(edgeVelocity(400, 300, rect)).toEqual({ vx: 0, vy: 0 });
  });

  it('is zero outside the viewer', () => {
    expect(edgeVelocity(-5, 300, rect)).toEqual({ vx: 0, vy: 0 });
    expect(edgeVelocity(400, 650, rect)).toEqual({ vx: 0, vy: 0 });
  });

  it('points toward the edge the cursor is near', () => {
    expect(edgeVelocity(799, 300, rect).vx).toBeGreaterThan(0);
    expect(edgeVelocity(1, 300, rect).vx).toBeLessThan(0);
    expect(edgeVelocity(400, 599, rect).vy).toBeGreaterThan(0);
    expect(edgeVelocity(400, 1, rect).vy).toBeLessThan(0);
  });

  it('speeds up toward the edge and peaks at maxSpeed', () => {
    const inner = edgeVelocity(800 - margin * 0.75, 300, rect).vx;
    const outer = edgeVelocity(800 - margin * 0.25, 300, rect).vx;
    expect(outer).toBeGreaterThan(inner);
    expect(edgeVelocity(800, 300, rect).vx).toBeCloseTo(maxSpeed);
    expect(edgeVelocity(800 - margin, 300, rect).vx).toBe(0);
  });

  it('pans diagonally in a corner', () => {
    const v = edgeVelocity(799, 599, rect);
    expect(v.vx).toBeGreaterThan(0);
    expect(v.vy).toBeGreaterThan(0);
  });

  it('shrinks the band on a small viewer', () => {
    const small = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    expect(edgeVelocity(50, 50, small)).toEqual({ vx: 0, vy: 0 });
    expect(edgeVelocity(70, 50, small).vx).toBe(0);
    expect(edgeVelocity(90, 50, small).vx).toBeGreaterThan(0);
  });
});
