import * as THREE from 'three';
import type { WorldBrushClassifier } from '../core/overlayTreeSubdivision';
import type { BrushSettings } from '../core/types';
import {
  convexPolyTriangleSAT2D,
  pointInConvexPoly2D,
  pointToSegment3DSq,
  pointToTriangle2DSq,
  segmentToSegment3DSq,
  segmentToTriangle2DSq,
  type TangentFrame,
} from './brushGeometryMath';

export {
  collectSurfacePatchCandidates,
  collectWorldAabbFaces,
  computeStamp2DAabb,
  computeWorldBrushAabb,
  computeWorldCapsuleAabb,
  type SurfacePatchCandidateOptions,
  type TangentFrame,
} from './brushGeometryMath';

const _camRight = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _camForward = new THREE.Vector3();

/** Extracts world-space camera Right and Up unit axes (falls back to +X / +Y when undefined). */
export function getCameraBasisWorld(camera: THREE.Camera | undefined): { right: THREE.Vector3; up: THREE.Vector3 } {
  if (!camera) return { right: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, 1, 0) };
  camera.updateMatrixWorld();
  camera.matrixWorld.extractBasis(_camRight, _camUp, _camForward);
  return { right: _camRight.clone().normalize(), up: _camUp.clone().normalize() };
}

/**
 * Builds a twist-free orthonormal tangent frame `(T, B, N)` on `hitNormalWorld`
 * aligned to the camera screen-right axis and rotated in-plane by `rotationDeg`.
 */
export function buildCameraTangentFrame(
  hitNormalWorld: THREE.Vector3,
  cameraRightWorld: THREE.Vector3,
  cameraUpWorld: THREE.Vector3,
  rotationDeg = 0,
): TangentFrame {
  const n = hitNormalWorld.clone();
  if (n.lengthSq() < 1e-12 || !Number.isFinite(n.x + n.y + n.z)) n.set(0, 0, 1);
  else n.normalize();

  const tryProject = (axis: THREE.Vector3, out: THREE.Vector3): boolean => {
    out.copy(axis).addScaledVector(n, -axis.dot(n));
    return out.lengthSq() >= 1e-8;
  };
  const t0 = new THREE.Vector3();
  if (!tryProject(cameraRightWorld, t0) && !tryProject(cameraUpWorld, t0)) {
    if (!tryProject(new THREE.Vector3(1, 0, 0), t0)) tryProject(new THREE.Vector3(0, 1, 0), t0);
  }
  t0.normalize();
  const b0 = new THREE.Vector3().crossVectors(n, t0).normalize();

  const rad = (Number.isFinite(rotationDeg) ? rotationDeg : 0) * THREE.MathUtils.DEG2RAD;
  const c = Math.cos(rad), s = Math.sin(rad);
  const tangent = new THREE.Vector3().addScaledVector(t0, c).addScaledVector(b0, s).normalize();
  const bitangent = new THREE.Vector3().addScaledVector(t0, -s).addScaledVector(b0, c).normalize();
  return { tangent, bitangent, normal: n };
}

/** True 2D tangent-projected circular brush classifier with finite axial slab. */
export function create2DCircleClassifier(
  centerWorld: THREE.Vector3, frame: TangentFrame, radiusMm: number,
): WorldBrushClassifier {
  const r = Math.max(0.05, radiusMm), rSq = r * r, slab = Math.max(1.5 * r, 1.0);
  const cx = centerWorld.x, cy = centerWorld.y, cz = centerWorld.z;
  const tx = frame.tangent.x, ty = frame.tangent.y, tz = frame.tangent.z;
  const bx = frame.bitangent.x, by = frame.bitangent.y, bz = frame.bitangent.z;
  const nx = frame.normal.x, ny = frame.normal.y, nz = frame.normal.z;

  return {
    effectiveRadiusMm: r,
    containsPoint(x, y, z) {
      const dx = x - cx, dy = y - cy, dz = z - cz;
      if (Math.abs(dx * nx + dy * ny + dz * nz) > slab) return false;
      const u = dx * tx + dy * ty + dz * tz, v = dx * bx + dy * by + dz * bz;
      return u * u + v * v <= rSq;
    },
    classifyTriangle(ax, ay, az, b0x, b0y, b0z, c0x, c0y, c0z) {
      const dax = ax - cx, day = ay - cy, daz = az - cz;
      const dbx = b0x - cx, dby = b0y - cy, dbz = b0z - cz;
      const dcx = c0x - cx, dcy = c0y - cy, dcz = c0z - cz;
      const wa = dax * nx + day * ny + daz * nz, wb = dbx * nx + dby * ny + dbz * nz, wc = dcx * nx + dcy * ny + dcz * nz;
      if (Math.min(wa, wb, wc) > slab || Math.max(wa, wb, wc) < -slab) return 'outside';
      const ua = dax * tx + day * ty + daz * tz, va = dax * bx + day * by + daz * bz;
      const ub = dbx * tx + dby * ty + dbz * tz, vb = dbx * bx + dby * by + dbz * bz;
      const uc = dcx * tx + dcy * ty + dcz * tz, vc = dcx * bx + dcy * by + dcz * bz;
      if (
        Math.abs(wa) <= slab && Math.abs(wb) <= slab && Math.abs(wc) <= slab &&
        ua * ua + va * va <= rSq && ub * ub + vb * vb <= rSq && uc * uc + vc * vc <= rSq
      ) return 'inside';
      return pointToTriangle2DSq(0, 0, ua, va, ub, vb, uc, vc) <= rSq ? 'intersect' : 'outside';
    },
  };
}

/** Swept 2D tangent-projected capsule classifier for gap-free fast `circle` drag strokes. */
export function createSwept2DCapsuleClassifier(
  p0World: THREE.Vector3, p1World: THREE.Vector3, frame: TangentFrame, radiusMm: number,
): WorldBrushClassifier {
  const r = Math.max(0.05, radiusMm), rSq = r * r, slab = Math.max(1.5 * r, 1.0);
  const cx = p0World.x, cy = p0World.y, cz = p0World.z;
  const tx = frame.tangent.x, ty = frame.tangent.y, tz = frame.tangent.z;
  const bx = frame.bitangent.x, by = frame.bitangent.y, bz = frame.bitangent.z;
  const nx = frame.normal.x, ny = frame.normal.y, nz = frame.normal.z;
  const sdx = p1World.x - cx, sdy = p1World.y - cy, sdz = p1World.z - cz;
  const s1u = sdx * tx + sdy * ty + sdz * tz, s1v = sdx * bx + sdy * by + sdz * bz, s1w = sdx * nx + sdy * ny + sdz * nz;
  const segLen2DSq = s1u * s1u + s1v * s1v;
  const wMin = Math.min(0, s1w) - slab, wMax = Math.max(0, s1w) + slab;

  const insidePt = (u: number, v: number, w: number): boolean => {
    const t = segLen2DSq > 1e-12 ? Math.max(0, Math.min(1, (u * s1u + v * s1v) / segLen2DSq)) : 0;
    if (Math.abs(w - t * s1w) > slab) return false;
    const du = u - t * s1u, dv = v - t * s1v;
    return du * du + dv * dv <= rSq;
  };
  return {
    effectiveRadiusMm: r,
    containsPoint(x, y, z) {
      const dx = x - cx, dy = y - cy, dz = z - cz;
      return insidePt(dx * tx + dy * ty + dz * tz, dx * bx + dy * by + dz * bz, dx * nx + dy * ny + dz * nz);
    },
    classifyTriangle(ax, ay, az, b0x, b0y, b0z, c0x, c0y, c0z) {
      const dax = ax - cx, day = ay - cy, daz = az - cz;
      const dbx = b0x - cx, dby = b0y - cy, dbz = b0z - cz;
      const dcx = c0x - cx, dcy = c0y - cy, dcz = c0z - cz;
      const wa = dax * nx + day * ny + daz * nz, wb = dbx * nx + dby * ny + dbz * nz, wc = dcx * nx + dcy * ny + dcz * nz;
      if (Math.min(wa, wb, wc) > wMax || Math.max(wa, wb, wc) < wMin) return 'outside';
      const ua = dax * tx + day * ty + daz * tz, va = dax * bx + day * by + daz * bz;
      const ub = dbx * tx + dby * ty + dbz * tz, vb = dbx * bx + dby * by + dbz * bz;
      const uc = dcx * tx + dcy * ty + dcz * tz, vc = dcx * bx + dcy * by + dcz * bz;
      if (insidePt(ua, va, wa) && insidePt(ub, vb, wb) && insidePt(uc, vc, wc)) return 'inside';
      return segmentToTriangle2DSq(0, 0, s1u, s1v, ua, va, ub, vb, uc, vc) <= rSq ? 'intersect' : 'outside';
    },
  };
}

/** Swept 3D volumetric capsule classifier for continuous `sphere` drag strokes. */
export function createSwept3DCapsuleClassifier(
  p0World: THREE.Vector3, p1World: THREE.Vector3, radiusMm: number,
): WorldBrushClassifier {
  const r = Math.max(0.05, radiusMm), rSq = r * r;
  const p0x = p0World.x, p0y = p0World.y, p0z = p0World.z;
  const p1x = p1World.x, p1y = p1World.y, p1z = p1World.z;
  const tri = new THREE.Triangle(), closest = new THREE.Vector3();
  const s0 = new THREE.Vector3(p0x, p0y, p0z), s1 = new THREE.Vector3(p1x, p1y, p1z);
  const ray = new THREE.Ray(), dir = new THREE.Vector3().subVectors(s1, s0), segLen = dir.length();
  const rayHit = new THREE.Vector3();
  if (segLen > 1e-12) ray.set(s0, dir.clone().divideScalar(segLen));

  return {
    effectiveRadiusMm: r,
    containsPoint: (x, y, z) => pointToSegment3DSq(x, y, z, p0x, p0y, p0z, p1x, p1y, p1z) <= rSq,
    classifyTriangle(ax, ay, az, bx, by, bz, cx, cy, cz) {
      if (
        pointToSegment3DSq(ax, ay, az, p0x, p0y, p0z, p1x, p1y, p1z) <= rSq &&
        pointToSegment3DSq(bx, by, bz, p0x, p0y, p0z, p1x, p1y, p1z) <= rSq &&
        pointToSegment3DSq(cx, cy, cz, p0x, p0y, p0z, p1x, p1y, p1z) <= rSq
      ) return 'inside';
      tri.a.set(ax, ay, az); tri.b.set(bx, by, bz); tri.c.set(cx, cy, cz);
      if (segLen > 1e-12 && ray.intersectTriangle(tri.a, tri.b, tri.c, false, rayHit) && rayHit.distanceToSquared(s0) <= segLen * segLen) {
        return 'intersect';
      }
      tri.closestPointToPoint(s0, closest);
      if (closest.distanceToSquared(s0) <= rSq) return 'intersect';
      tri.closestPointToPoint(s1, closest);
      if (closest.distanceToSquared(s1) <= rSq) return 'intersect';
      const minEdge = Math.min(
        segmentToSegment3DSq(p0x, p0y, p0z, p1x, p1y, p1z, ax, ay, az, bx, by, bz),
        segmentToSegment3DSq(p0x, p0y, p0z, p1x, p1y, p1z, bx, by, bz, cx, cy, cz),
        segmentToSegment3DSq(p0x, p0y, p0z, p1x, p1y, p1z, cx, cy, cz, ax, ay, az),
      );
      return minEdge <= rSq ? 'intersect' : 'outside';
    },
  };
}

/** Builds exact 2D Stamp classifier (`rectangle`, `oval`, `ngon`, non-convex `star` arm quads). */
export function createStamp2DClassifier(
  centerWorld: THREE.Vector3,
  frame: TangentFrame,
  settings: Pick<BrushSettings, 'stampKind' | 'stampLengthMm' | 'stampWidthMm' | 'stampSides' | 'stampPoints' | 'stampInnerRatio'>,
): WorldBrushClassifier {
  const halfL = Math.max(0.1, settings.stampLengthMm * 0.5), halfW = Math.max(0.1, settings.stampWidthMm * 0.5);
  const invHalfL = 1 / halfL, invHalfW = 1 / halfW;
  const slab = Math.max(1.5 * Math.max(halfL, halfW), 1.0);
  const cx = centerWorld.x, cy = centerWorld.y, cz = centerWorld.z;
  const tx = frame.tangent.x, ty = frame.tangent.y, tz = frame.tangent.z;
  const bx = frame.bitangent.x, by = frame.bitangent.y, bz = frame.bitangent.z;
  const nx = frame.normal.x, ny = frame.normal.y, nz = frame.normal.z;

  const kind = settings.stampKind;
  const polys: Array<{ x: Float64Array; y: Float64Array; n: number }> = [];
  if (kind === 'rectangle') {
    polys.push({ x: new Float64Array([-1, 1, 1, -1]), y: new Float64Array([-1, -1, 1, 1]), n: 4 });
  } else if (kind === 'ngon') {
    const sides = Math.max(3, Math.min(24, Math.round(settings.stampSides || 6)));
    const vx = new Float64Array(sides), vy = new Float64Array(sides);
    for (let i = 0; i < sides; i++) { const a = (2 * Math.PI * i) / sides; vx[i] = Math.cos(a); vy[i] = Math.sin(a); }
    polys.push({ x: vx, y: vy, n: sides });
  } else if (kind === 'star') {
    const pts = Math.max(3, Math.min(16, Math.round(settings.stampPoints || 5)));
    const ir = Math.max(0.15, Math.min(0.9, settings.stampInnerRatio || 0.45));
    for (let k = 0; k < pts; k++) {
      const aPrev = (2 * Math.PI * (k - 0.5)) / pts, aOut = (2 * Math.PI * k) / pts, aNext = (2 * Math.PI * (k + 0.5)) / pts;
      polys.push({
        x: new Float64Array([0, ir * Math.cos(aPrev), Math.cos(aOut), ir * Math.cos(aNext)]),
        y: new Float64Array([0, ir * Math.sin(aPrev), Math.sin(aOut), ir * Math.sin(aNext)]),
        n: 4,
      });
    }
  }

  return {
    effectiveRadiusMm: Math.min(halfL, halfW),
    containsPoint(x, y, z) {
      const dx = x - cx, dy = y - cy, dz = z - cz;
      if (Math.abs(dx * nx + dy * ny + dz * nz) > slab) return false;
      const u = (dx * tx + dy * ty + dz * tz) * invHalfL, v = (dx * bx + dy * by + dz * bz) * invHalfW;
      if (kind === 'oval') return u * u + v * v <= 1;
      if (kind === 'rectangle') return Math.abs(u) <= 1 && Math.abs(v) <= 1;
      for (let i = 0; i < polys.length; i++) if (pointInConvexPoly2D(u, v, polys[i].x, polys[i].y, polys[i].n)) return true;
      return false;
    },
    classifyTriangle(ax, ay, az, b0x, b0y, b0z, c0x, c0y, c0z) {
      const dax = ax - cx, day = ay - cy, daz = az - cz;
      const dbx = b0x - cx, dby = b0y - cy, dbz = b0z - cz;
      const dcx = c0x - cx, dcy = c0y - cy, dcz = c0z - cz;
      const wa = dax * nx + day * ny + daz * nz, wb = dbx * nx + dby * ny + dbz * nz, wc = dcx * nx + dcy * ny + dcz * nz;
      if (Math.min(wa, wb, wc) > slab || Math.max(wa, wb, wc) < -slab) return 'outside';
      const ua = (dax * tx + day * ty + daz * tz) * invHalfL, va = (dax * bx + day * by + daz * bz) * invHalfW;
      const ub = (dbx * tx + dby * ty + dbz * tz) * invHalfL, vb = (dbx * bx + dby * by + dbz * bz) * invHalfW;
      const uc = (dcx * tx + dcy * ty + dcz * tz) * invHalfL, vc = (dcx * bx + dcy * by + dcz * bz) * invHalfW;
      const allSlab = Math.abs(wa) <= slab && Math.abs(wb) <= slab && Math.abs(wc) <= slab;
      if (kind === 'oval') {
        if (allSlab && ua * ua + va * va <= 1 && ub * ub + vb * vb <= 1 && uc * uc + vc * vc <= 1) return 'inside';
        return pointToTriangle2DSq(0, 0, ua, va, ub, vb, uc, vc) <= 1 ? 'intersect' : 'outside';
      }
      if (allSlab) {
        for (let i = 0; i < polys.length; i++) {
          const p = polys[i];
          if (pointInConvexPoly2D(ua, va, p.x, p.y, p.n) && pointInConvexPoly2D(ub, vb, p.x, p.y, p.n) && pointInConvexPoly2D(uc, vc, p.x, p.y, p.n)) {
            return 'inside';
          }
        }
      }
      for (let i = 0; i < polys.length; i++) {
        if (convexPolyTriangleSAT2D(polys[i].x, polys[i].y, polys[i].n, ua, va, ub, vb, uc, vc)) return 'intersect';
      }
      return 'outside';
    },
  };
}
