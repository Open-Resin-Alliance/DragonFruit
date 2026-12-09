/**
 * Screen-space hit tests for the shift+drag marquee.
 *
 * Follows the CAD convention: dragging left-to-right selects only what the
 * rectangle encloses completely ("window"), dragging right-to-left selects
 * anything the rectangle touches ("crossing").
 *
 * Supports and rafts are tested on points already projected to container pixels. A
 * `null` point means the projection failed (behind the camera, outside clip
 * space): a window drag rejects the whole shape, a crossing drag ignores it.
 * Models are tested on their own mesh, projected box by box through its BVH.
 */

import type * as THREE from 'three';
import { CONTAINED, INTERSECTED, NOT_INTERSECTED, type MeshBVH } from 'three-mesh-bvh';

export type MarqueeMode = 'window' | 'crossing';

export type MarqueePoint = { x: number; y: number };

export type MarqueeRect = { minX: number; minY: number; maxX: number; maxY: number };

/** Endpoint index pairs into the shape's point list. */
export type MarqueeSegment = [number, number];

export function marqueeRectForDrag(
  start: MarqueePoint,
  current: MarqueePoint,
): MarqueeRect {
  return {
    minX: Math.min(start.x, current.x),
    maxX: Math.max(start.x, current.x),
    minY: Math.min(start.y, current.y),
    maxY: Math.max(start.y, current.y),
  };
}

export function marqueeModeForDrag(start: MarqueePoint, current: MarqueePoint): MarqueeMode {
  return current.x < start.x ? 'crossing' : 'window';
}

export function isPointInsideMarquee(rect: MarqueeRect, point: MarqueePoint): boolean {
  return point.x >= rect.minX
    && point.x <= rect.maxX
    && point.y >= rect.minY
    && point.y <= rect.maxY;
}

/** Liang-Barsky clip: true when any part of the segment lies inside the rect. */
function segmentIntersectsMarquee(
  rect: MarqueeRect,
  a: MarqueePoint,
  b: MarqueePoint,
): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const edgeDistances = [-dx, dx, -dy, dy];
  const edgeOffsets = [a.x - rect.minX, rect.maxX - a.x, a.y - rect.minY, rect.maxY - a.y];

  let enter = 0;
  let exit = 1;

  for (let i = 0; i < 4; i += 1) {
    if (edgeDistances[i] === 0) {
      // Parallel to this edge: outside it means the segment can never enter.
      if (edgeOffsets[i] < 0) return false;
      continue;
    }

    const crossing = edgeOffsets[i] / edgeDistances[i];

    if (edgeDistances[i] < 0) {
      if (crossing > exit) return false;
      if (crossing > enter) enter = crossing;
    } else {
      if (crossing < enter) return false;
      if (crossing < exit) exit = crossing;
    }
  }

  return true;
}

/**
 * Hit test for a shape described by its projected points, plus the segments
 * connecting them. Exact for supports, which are chains of thin struts.
 */
export function shapeHitsMarquee(
  rect: MarqueeRect,
  points: Array<MarqueePoint | null>,
  segments: MarqueeSegment[],
  mode: MarqueeMode,
): boolean {
  if (points.length === 0) return false;

  if (mode === 'window') {
    return points.every((point) => point !== null && isPointInsideMarquee(rect, point));
  }

  for (const point of points) {
    if (point && isPointInsideMarquee(rect, point)) return true;
  }

  for (const [from, to] of segments) {
    const a = points[from];
    const b = points[to];
    if (a && b && segmentIntersectsMarquee(rect, a, b)) return true;
  }

  return false;
}

/** Ray casting: whether a projected polygon encloses a point. */
function ringContainsPoint(ring: MarqueePoint[], point: MarqueePoint): boolean {
  let inside = false;

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];

    const straddles = (a.y > point.y) !== (b.y > point.y);
    if (!straddles) continue;

    const crossingX = a.x + (((point.y - a.y) / (b.y - a.y)) * (b.x - a.x));
    if (point.x < crossingX) inside = !inside;
  }

  return inside;
}

/**
 * Hit test for a closed outline, such as the profile of a raft. Unlike a run of
 * struts, an outline has an inside: a rectangle that fits entirely within it
 * touches no edge, and is still over the raft.
 */
export function ringHitsMarquee(
  rect: MarqueeRect,
  ring: Array<MarqueePoint | null>,
  mode: MarqueeMode,
): boolean {
  if (ring.length < 3) return false;

  if (mode === 'window') {
    return ring.every((point) => point !== null && isPointInsideMarquee(rect, point));
  }

  const projected = ring.filter((point): point is MarqueePoint => point !== null);
  if (projected.length < 3) return false;

  for (const point of projected) {
    if (isPointInsideMarquee(rect, point)) return true;
  }

  for (let i = 0, j = projected.length - 1; i < projected.length; j = i, i += 1) {
    if (segmentIntersectsMarquee(rect, projected[j], projected[i])) return true;
  }

  return ringContainsPoint(projected, { x: rect.minX, y: rect.minY });
}

/** A model's mesh as the camera sees it: `clip` maps mesh coordinates to clip space. */
export type MarqueeMeshView = {
  bvh: MeshBVH;
  clip: THREE.Matrix4;
  width: number;
  height: number;
};

const scratchPoint: MarqueePoint = { x: 0, y: 0 };

/** Container pixels of a mesh point into `out`; false when it is behind the camera. */
function projectMeshPoint(view: MarqueeMeshView, x: number, y: number, z: number, out: MarqueePoint): boolean {
  const m = view.clip.elements;
  const w = (m[3] * x) + (m[7] * y) + (m[11] * z) + m[15];
  if (w <= 0) return false;
  out.x = ((((m[0] * x) + (m[4] * y) + (m[8] * z) + m[12]) / w + 1) * 0.5) * view.width;
  out.y = ((1 - ((m[1] * x) + (m[5] * y) + (m[9] * z) + m[13]) / w) * 0.5) * view.height;
  return true;
}

function meshPointInside(rect: MarqueeRect, view: MarqueeMeshView, point: THREE.Vector3): boolean {
  return projectMeshPoint(view, point.x, point.y, point.z, scratchPoint) && isPointInsideMarquee(rect, scratchPoint);
}

type BoxPlacement = 'inside' | 'outside' | 'partial';

/**
 * Where a box lands against the rectangle. A box in front of the camera projects inside the
 * hull of its corners, so its corners decide; one reaching behind the camera is partial.
 */
function boxPlacement(rect: MarqueeRect, view: MarqueeMeshView, box: THREE.Box3): BoxPlacement {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let corner = 0; corner < 8; corner += 1) {
    const x = corner & 1 ? box.max.x : box.min.x;
    const y = corner & 2 ? box.max.y : box.min.y;
    const z = corner & 4 ? box.max.z : box.min.z;
    if (!projectMeshPoint(view, x, y, z, scratchPoint)) return 'partial';
    minX = Math.min(minX, scratchPoint.x);
    maxX = Math.max(maxX, scratchPoint.x);
    minY = Math.min(minY, scratchPoint.y);
    maxY = Math.max(maxY, scratchPoint.y);
  }
  if (maxX < rect.minX || minX > rect.maxX || maxY < rect.minY || minY > rect.maxY) return 'outside';
  if (minX >= rect.minX && maxX <= rect.maxX && minY >= rect.minY && maxY <= rect.maxY) return 'inside';
  return 'partial';
}

/**
 * Hit test for a model against its own mesh.
 *
 * A window drag encloses the mesh when every vertex is inside, which is exact.
 * A crossing drag looks for a vertex inside the rectangle: on a dense mesh that
 * is the surface, but a rectangle smaller than a single projected triangle can
 * slip between vertices and miss. A BVH box wholly inside or outside the
 * rectangle settles every vertex in it at once.
 */
export function meshHitsMarquee(
  rect: MarqueeRect,
  view: MarqueeMeshView,
  mode: MarqueeMode,
): boolean {
  if (mode === 'window') {
    const vertexOutside = view.bvh.shapecast({
      intersectsBounds: (box) => (boxPlacement(rect, view, box) === 'inside' ? NOT_INTERSECTED : INTERSECTED),
      intersectsTriangle: (triangle) => !meshPointInside(rect, view, triangle.a)
        || !meshPointInside(rect, view, triangle.b)
        || !meshPointInside(rect, view, triangle.c),
    });
    return !vertexOutside;
  }

  return view.bvh.shapecast({
    intersectsBounds: (box) => {
      const placement = boxPlacement(rect, view, box);
      if (placement === 'outside') return NOT_INTERSECTED;
      return placement === 'inside' ? CONTAINED : INTERSECTED;
    },
    intersectsTriangle: (triangle, _index, contained) => contained
      || meshPointInside(rect, view, triangle.a)
      || meshPointInside(rect, view, triangle.b)
      || meshPointInside(rect, view, triangle.c),
  });
}
