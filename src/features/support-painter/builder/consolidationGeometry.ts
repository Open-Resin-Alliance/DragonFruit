import { resolveSegmentEndpoints } from '@/supports/SupportPrimitives/Knot/segmentEndpoints';
import {
  distance3D,
  memberDepartureAngleFromVerticalDeg,
} from '@/supports/PlacementLogic/smartPlacementSearchUtils';
import type { Branch, Segment, SupportState, Trunk, Vec3 } from '@/supports/types';

export interface ResolvedSeg {
  segment: Segment;
  start: Vec3;
  end: Vec3;
}

export interface DraftSegmentEntry {
  ownerId: string;
  ownerType: 'trunk' | 'branch';
  segId: string;
  start: Vec3;
  end: Vec3;
  radius: number;
}

export interface HostAttachmentSample {
  segment: Segment;
  t: number;
  pos: Vec3;
  span3D: number;
  angleFromVerticalDeg: number;
}

/** Exact 3D shortest distance between closed segments `[p1, q1]` and `[p2, q2]`. */
export function segmentToSegmentDistance3D(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3): number {
  const d1x = q1.x - p1.x;
  const d1y = q1.y - p1.y;
  const d1z = q1.z - p1.z;
  const d2x = q2.x - p2.x;
  const d2y = q2.y - p2.y;
  const d2z = q2.z - p2.z;
  const rx = p1.x - p2.x;
  const ry = p1.y - p2.y;
  const rz = p1.z - p2.z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;
  const eps = 1e-10;
  if (a <= eps && e <= eps) {
    return Math.hypot(rx, ry, rz);
  }
  if (a <= eps) {
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= eps) {
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      s = denom > eps ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  const dx = p1.x + d1x * s - (p2.x + d2x * t);
  const dy = p1.y + d1y * s - (p2.y + d2y * t);
  const dz = p1.z + d1z * s - (p2.z + d2z * t);
  return Math.hypot(dx, dy, dz);
}

/** Projects `point` onto closed segment `[start, end]`, returning `t` in `[0, 1]`, position, and squared distance. */
export function projectPointOntoSegment(
  point: Vec3,
  start: Vec3,
  end: Vec3,
): { t: number; pos: Vec3; distSq: number } {
  const vx = end.x - start.x;
  const vy = end.y - start.y;
  const vz = end.z - start.z;
  const lenSq = vx * vx + vy * vy + vz * vz;
  const t = lenSq > 1e-10
    ? Math.max(0, Math.min(1, ((point.x - start.x) * vx + (point.y - start.y) * vy + (point.z - start.z) * vz) / lenSq))
    : 0;
  const pos: Vec3 = { x: start.x + vx * t, y: start.y + vy * t, z: start.z + vz * t };
  const dx = point.x - pos.x;
  const dy = point.y - pos.y;
  const dz = point.z - pos.z;
  return { t, pos, distSq: dx * dx + dy * dy + dz * dz };
}

export function collectTrunkEndpoints(draft: SupportState, trunk: Trunk): ResolvedSeg[] {
  const root = draft.roots[trunk.rootId] ?? null;
  const out: ResolvedSeg[] = [];
  for (let i = 0; i < trunk.segments.length; i++) {
    const segment = trunk.segments[i];
    const ep = resolveSegmentEndpoints(trunk, segment, i, { root })
      ?? (segment.bottomJoint?.pos && segment.topJoint?.pos
        ? { start: segment.bottomJoint.pos, end: segment.topJoint.pos }
        : null);
    if (ep) out.push({ segment, start: ep.start, end: ep.end });
  }
  return out;
}

export function collectBranchEndpoints(
  draft: SupportState,
  branch: Branch,
  hostKnotOverride?: SupportState['knots'][string],
): ResolvedSeg[] {
  const hostKnot = hostKnotOverride ?? draft.knots[branch.parentKnotId] ?? null;
  const out: ResolvedSeg[] = [];
  for (let i = 0; i < branch.segments.length; i++) {
    const segment = branch.segments[i];
    const ep = resolveSegmentEndpoints(branch, segment, i, { hostKnot })
      ?? (segment.bottomJoint?.pos && segment.topJoint?.pos
        ? { start: segment.bottomJoint.pos, end: segment.topJoint.pos }
        : null);
    if (ep) out.push({ segment, start: ep.start, end: ep.end });
  }
  return out;
}

export function collectDraftSegments(draft: SupportState, modelId: string): DraftSegmentEntry[] {
  const entries: DraftSegmentEntry[] = [];
  for (const trunk of Object.values(draft.trunks)) {
    if (trunk.modelId !== modelId) continue;
    const segs = collectTrunkEndpoints(draft, trunk);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      entries.push({
        ownerId: trunk.id,
        ownerType: 'trunk',
        segId: s.segment.id,
        start: s.start,
        end: s.end,
        radius: Math.max(0.15, (s.segment.diameter || 0.8) * 0.5),
      });
    }
  }
  for (const branch of Object.values(draft.branches)) {
    if (branch.modelId !== modelId) continue;
    const segs = collectBranchEndpoints(draft, branch);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      entries.push({
        ownerId: branch.id,
        ownerType: 'branch',
        segId: s.segment.id,
        start: s.start,
        end: s.end,
        radius: Math.max(0.15, (s.segment.diameter || 0.7) * 0.5),
      });
    }
  }
  return entries;
}

export function isClearOfOtherSegments(
  start: Vec3,
  end: Vec3,
  radius: number,
  segments: readonly DraftSegmentEntry[],
  excludedOwners: ReadonlySet<string>,
  removedOwners: ReadonlySet<string>,
  marginMm = 0.1,
): boolean {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (excludedOwners.has(s.ownerId) || removedOwners.has(s.ownerId)) continue;
    const minDist = radius + s.radius + marginMm;
    if (segmentToSegmentDistance3D(start, end, s.start, s.end) < minDist) return false;
  }
  return true;
}

export function minProjectionDistanceSq(tip: Vec3, segments: readonly ResolvedSeg[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < segments.length; i++) {
    const dSq = projectPointOntoSegment(tip, segments[i].start, segments[i].end).distSq;
    if (dSq < best) best = dSq;
  }
  return best;
}

/**
 * Samples valid attachment points along a host's segments top-down (highest Z
 * first) that satisfy `pos.z <= tip.z - minDeltaZ`, `span3D <= maxSpanMm`, and
 * the length-aware angle cap from vertical.
 */
export function sampleHostAttachmentPoints(
  tip: Vec3,
  segments: readonly ResolvedSeg[],
  minDeltaZ: number,
  maxSpanMm: number,
  maxAngleFn: (spanMm: number) => number,
  stepMm = 0.35,
): HostAttachmentSample[] {
  const maxZ = tip.z - minDeltaZ;
  const samples: HostAttachmentSample[] = [];
  for (let segIdx = segments.length - 1; segIdx >= 0; segIdx--) {
    const { segment, start, end } = segments[segIdx];
    if (Math.min(start.z, end.z) > maxZ + 1e-6) continue;
    const segLen = Math.max(1e-4, distance3D(start, end));
    const dzSeg = end.z - start.z;
    let tHi = 1;
    let tLo = 0;
    if (dzSeg > 1e-6 && end.z > maxZ) {
      tHi = Math.max(0, Math.min(1, (maxZ - start.z) / dzSeg));
    } else if (dzSeg < -1e-6 && start.z > maxZ) {
      tLo = Math.max(0, Math.min(1, (maxZ - start.z) / dzSeg));
    }
    const dt = Math.max(0.02, stepMm / segLen);
    const ts: number[] = [];
    if (dzSeg >= -1e-6) {
      for (let t = tHi; t >= tLo + 1e-6; t -= dt) ts.push(t);
      ts.push(tLo);
    } else {
      for (let t = tLo; t <= tHi - 1e-6; t += dt) ts.push(t);
      ts.push(tHi);
    }
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      const pos: Vec3 = {
        x: start.x + (end.x - start.x) * t,
        y: start.y + (end.y - start.y) * t,
        z: start.z + (end.z - start.z) * t,
      };
      if (pos.z > maxZ + 1e-5) continue;
      const span3D = distance3D(pos, tip);
      if (span3D < 0.25 || span3D > maxSpanMm) continue;
      const angleFromVerticalDeg = memberDepartureAngleFromVerticalDeg(pos, tip);
      if (angleFromVerticalDeg > maxAngleFn(span3D)) continue;
      samples.push({ segment, t, pos, span3D, angleFromVerticalDeg });
    }
  }
  return samples;
}
