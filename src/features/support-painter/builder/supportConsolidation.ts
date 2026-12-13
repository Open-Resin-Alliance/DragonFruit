import type * as THREE from 'three';
import { v4 as uuidv4 } from 'uuid';
import { memberShaftDiameterMm } from '@/supports/constants';
import type { SupportSettings } from '@/supports/Settings/types';
import { buildLeafData } from '@/supports/SupportTypes/Leaf/leafBuilder';
import { buildBranchData } from '@/supports/SupportTypes/Branch/branchBuilder';
import { computeAndApplySupportDiameterProfile } from '@/supports/SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { isShaftBlocked } from '@/supports/PlacementLogic/CollisionAvoidance';
import { isContactConeFrustumClearOnMesh } from '@/supports/PlacementLogic/contactConeInvariant';
import {
  distance3D,
  distanceXY,
  getLengthAwareMaxAngleFromVerticalDeg,
  memberDepartureAngleFromVerticalDeg,
} from '@/supports/PlacementLogic/smartPlacementSearchUtils';
import type { Knot, SupportState, Trunk, Vec3 } from '@/supports/types';
import {
  collectBranchEndpoints,
  collectDraftSegments,
  collectTrunkEndpoints,
  isClearOfOtherSegments,
  minProjectionDistanceSq,
  sampleHostAttachmentPoints,
  type DraftSegmentEntry,
  type HostAttachmentSample,
} from './consolidationGeometry';

export {
  autoBraceRoiSupportsInDraft,
  expandTargetRoisForCascadedDependents,
  purgeRoiSupportsAndRepairHostsInDraft,
  runPainterConsolidationStep,
} from './painterBuildHelpers';

const MIN_CONSOLIDATE_TIP_Z_MM = 5.0;
const MIN_BRANCH_TIP_Z_MM = 6.5;
const MAX_LEAF_SPAN_MM = 2.8;
const MAX_BRANCH_SPAN_MM = 7.5;
const MAX_PASS2_LEAF_SPAN_MM = 3.0;
const MAX_TIP_XY_MM = 5.5;
const MAX_BASE_XY_MM = 3.5;
const MAX_ATTACHMENTS_PER_HOST = 6;
const MAX_PASS2_LEAVES_PER_BRANCH = 4;

export interface ConsolidateSupportsArgs {
  draft: SupportState;
  modelId: string;
  mesh: THREE.Mesh;
  candidateTrunkIds: ReadonlySet<string>;
  eligibleHostTrunkIds: ReadonlySet<string>;
  lockedHostTrunkIds: ReadonlySet<string>;
  allowCrossRoiWithinCandidates: boolean;
  resolveSettingsForRoi: (roiId: string | undefined) => SupportSettings;
}

export interface ConsolidateSupportsResult {
  consolidatedToLeaf: number;
  consolidatedToBranch: number;
  removedTrunkIds: Set<string>;
  createdBranchIds: Map<string, string | undefined>;
  affectedHostTrunkIds: Set<string>;
}

function resolveTrunkBasePos(draft: SupportState, trunk: Trunk): Vec3 {
  const rootPos = draft.roots[trunk.rootId]?.transform.pos;
  if (rootPos) return rootPos;
  return trunk.segments[0]?.bottomJoint?.pos ?? trunk.contactCone?.pos ?? { x: 0, y: 0, z: 0 };
}

function makeAngleAllowance(settings: SupportSettings): (spanMm: number) => number {
  const base = Math.max(30, 90 - (settings.grid?.minBranchAngleDeg ?? 45));
  return (spanMm: number) => getLengthAwareMaxAngleFromVerticalDeg(spanMm, base, base);
}

function makeAttachmentKnot(sample: HostAttachmentSample, effSettings: SupportSettings): Knot {
  const hostDia = sample.segment.diameter || effSettings.shaft.diameterMm;
  return {
    id: uuidv4(),
    parentShaftId: sample.segment.id,
    t: sample.t,
    pos: sample.pos,
    diameter: Math.max(hostDia + 0.1, effSettings.tip.contactDiameterMm),
  };
}

function tryAttachLeafToHost(args: {
  draft: SupportState;
  modelId: string;
  mesh: THREE.Mesh;
  victimTrunk: Trunk;
  hostOwnerId: string;
  sample: HostAttachmentSample;
  effSettings: SupportSettings;
  segments: readonly DraftSegmentEntry[];
  removedTrunkIds: ReadonlySet<string>;
}): boolean {
  const { draft, modelId, mesh, victimTrunk, hostOwnerId, sample, effSettings, segments, removedTrunkIds } = args;
  const cone = victimTrunk.contactCone!;
  const tipPos = cone.pos;
  const surfaceNormal = cone.surfaceNormal ?? cone.normal ?? { x: 0, y: 0, z: -1 };
  const tipDia = cone.profile.contactDiameterMm;
  const excluded = new Set([hostOwnerId, victimTrunk.id]);
  const leafRadius = Math.max(0.15, tipDia * 0.5);

  if (!isClearOfOtherSegments(sample.pos, tipPos, leafRadius, segments, excluded, removedTrunkIds, 0.1)) {
    return false;
  }
  const knot = makeAttachmentKnot(sample, effSettings);
  const hostDiameterMm = sample.segment.diameter || effSettings.shaft.diameterMm;
  const { leaf } = buildLeafData({
    tipPos,
    surfaceNormal,
    modelId,
    parentKnot: knot,
    hostDiameterMm,
    tipContactDiameterMm: tipDia,
    mesh,
    settings: effSettings,
  });
  if (isContactConeFrustumClearOnMesh(leaf.contactCone, mesh) === false) return false;

  delete draft.trunks[victimTrunk.id];
  if (victimTrunk.rootId) delete draft.roots[victimTrunk.rootId];
  draft.knots[knot.id] = knot;
  draft.leaves[leaf.id] = victimTrunk.roiId ? { ...leaf, roiId: victimTrunk.roiId } : leaf;
  return true;
}

function tryAttachBranchToHost(args: {
  draft: SupportState;
  modelId: string;
  mesh: THREE.Mesh;
  victimTrunk: Trunk;
  hostTrunk: Trunk;
  sample: HostAttachmentSample;
  effSettings: SupportSettings;
  maxAngleFn: (spanMm: number) => number;
  segments: DraftSegmentEntry[];
  removedTrunkIds: ReadonlySet<string>;
}): string | null {
  const { draft, modelId, mesh, victimTrunk, hostTrunk, sample, effSettings, maxAngleFn, segments, removedTrunkIds } = args;
  const cone = victimTrunk.contactCone!;
  const tipPos = cone.pos;
  const tipNormal = cone.surfaceNormal ?? cone.normal ?? { x: 0, y: 0, z: -1 };
  const tipDia = cone.profile.contactDiameterMm;
  const excluded = new Set([hostTrunk.id, victimTrunk.id]);

  const tipLen = effSettings.tip.lengthMm;
  const socketApprox: Vec3 = {
    x: tipPos.x + tipNormal.x * tipLen,
    y: tipPos.y + tipNormal.y * tipLen,
    z: tipPos.z + tipNormal.z * tipLen,
  };
  const bandShaftMm = effSettings.shaft.diameterMm;
  if (isShaftBlocked(sample.pos, socketApprox, bandShaftMm * 0.5, mesh)) return null;

  const knot = makeAttachmentKnot(sample, effSettings);
  const hostDiameterMm = sample.segment.diameter || bandShaftMm;
  const hostRatio = effSettings.autoSupport?.memberHostShaftRatio ?? 0.7;
  const flooredShaftMm = memberShaftDiameterMm(bandShaftMm, hostDiameterMm, hostRatio);

  const attemptBuild = (shaftDiameterMm: number) => {
    const res = buildBranchData({
      tipPos,
      tipNormal,
      modelId,
      parentKnot: knot,
      mesh,
      shaftDiameterMm,
      tipContactDiameterMm: tipDia,
      settings: effSettings,
    });
    if (res.supportData.error) return null;
    const firstTop = res.branch.segments[0]?.topJoint?.pos;
    if (firstTop && memberDepartureAngleFromVerticalDeg(sample.pos, firstTop) > maxAngleFn(distance3D(sample.pos, firstTop))) {
      return null;
    }
    const eps = collectBranchEndpoints(draft, res.branch, knot);
    if (eps.length === 0) return null;
    for (let i = 0; i < eps.length; i++) {
      const r = Math.max(0.15, (eps[i].segment.diameter || shaftDiameterMm) * 0.5);
      if (isShaftBlocked(eps[i].start, eps[i].end, r, mesh)) return null;
      if (!isClearOfOtherSegments(eps[i].start, eps[i].end, r, segments, excluded, removedTrunkIds, 0.1)) return null;
    }
    return { branch: res.branch, eps };
  };

  const built = attemptBuild(flooredShaftMm) ?? (flooredShaftMm > bandShaftMm ? attemptBuild(bandShaftMm) : null);
  if (!built) return null;

  delete draft.trunks[victimTrunk.id];
  if (victimTrunk.rootId) delete draft.roots[victimTrunk.rootId];
  draft.knots[knot.id] = knot;
  const stamped = victimTrunk.roiId ? { ...built.branch, roiId: victimTrunk.roiId } : built.branch;
  draft.branches[stamped.id] = stamped;
  for (let i = 0; i < built.eps.length; i++) {
    const ep = built.eps[i];
    segments.push({
      ownerId: stamped.id,
      ownerType: 'branch',
      segId: ep.segment.id,
      start: ep.start,
      end: ep.end,
      radius: Math.max(0.15, (ep.segment.diameter || bandShaftMm) * 0.5),
    });
  }
  return stamped.id;
}

/**
 * Modernized Gen-2 painter consolidation pass: converts nearby lower trunks into
 * `Leaf` (`<= 2.8 mm`) and `Branch` (`2.8..7.5 mm`) on surviving hosts, fans
 * 2nd-level leaves (`<= 3.0 mm`) onto newly built branches, and recomputes
 * stepwise host trunk diameter profiles.
 */
export function consolidateSupportsInDraft(args: ConsolidateSupportsArgs): ConsolidateSupportsResult {
  const {
    draft, modelId, mesh, candidateTrunkIds, eligibleHostTrunkIds,
    lockedHostTrunkIds, allowCrossRoiWithinCandidates, resolveSettingsForRoi,
  } = args;

  const removedTrunkIds = new Set<string>();
  const createdBranchIds = new Map<string, string | undefined>();
  const affectedHostTrunkIds = new Set<string>();
  const attachmentCountByHost = new Map<string, number>();
  let consolidatedToLeaf = 0;
  let consolidatedToBranch = 0;

  const victims: Trunk[] = [];
  for (const id of candidateTrunkIds) {
    if (lockedHostTrunkIds.has(id)) continue;
    const trunk = draft.trunks[id];
    if (!trunk || trunk.modelId !== modelId) continue;
    if (!trunk.contactCone || trunk.contactCone.pos.z < MIN_CONSOLIDATE_TIP_Z_MM) continue;
    victims.push(trunk);
  }
  if (victims.length === 0) {
    return { consolidatedToLeaf, consolidatedToBranch, removedTrunkIds, createdBranchIds, affectedHostTrunkIds };
  }

  victims.sort((a, b) => (b.contactCone!.pos.z - a.contactCone!.pos.z) || a.id.localeCompare(b.id));
  const segments = collectDraftSegments(draft, modelId);

  // Pass 1: Trunk -> Leaf (<= 2.8 mm) & Trunk -> Branch (2.8..7.5 mm)
  for (let vIdx = 0; vIdx < victims.length; vIdx++) {
    const victim = victims[vIdx];
    if (!draft.trunks[victim.id] || (attachmentCountByHost.get(victim.id) ?? 0) > 0) continue;

    const victimTip = victim.contactCone!.pos;
    const victimBase = resolveTrunkBasePos(draft, victim);
    const candidateHosts: Array<{ trunk: Trunk; segs: ReturnType<typeof collectTrunkEndpoints>; distSq: number }> = [];

    for (const hostId of eligibleHostTrunkIds) {
      if (hostId === victim.id) continue;
      const host = draft.trunks[hostId];
      if (!host || host.modelId !== modelId) continue;
      if (!allowCrossRoiWithinCandidates && host.roiId !== victim.roiId && !lockedHostTrunkIds.has(hostId)) continue;
      if ((attachmentCountByHost.get(hostId) ?? 0) >= MAX_ATTACHMENTS_PER_HOST) continue;

      const hostTip = host.contactCone?.pos ?? resolveTrunkBasePos(draft, host);
      if (!lockedHostTrunkIds.has(hostId) && hostTip.z < victimTip.z - 0.05) continue;
      const hostBase = resolveTrunkBasePos(draft, host);
      if (distanceXY(victimTip, hostTip) > MAX_TIP_XY_MM && distanceXY(victimBase, hostBase) > MAX_BASE_XY_MM) continue;

      const hostSegs = collectTrunkEndpoints(draft, host);
      if (hostSegs.length === 0) continue;
      candidateHosts.push({ trunk: host, segs: hostSegs, distSq: minProjectionDistanceSq(victimTip, hostSegs) });
    }
    if (candidateHosts.length === 0) continue;
    candidateHosts.sort((a, b) => a.distSq - b.distSq || a.trunk.id.localeCompare(b.trunk.id));

    const effSettings = resolveSettingsForRoi(victim.roiId);
    const maxAngleFn = makeAngleAllowance(effSettings);

    for (let hIdx = 0; hIdx < candidateHosts.length; hIdx++) {
      const { trunk: host, segs: hostSegs } = candidateHosts[hIdx];
      const samples = sampleHostAttachmentPoints(victimTip, hostSegs, 0.4, MAX_BRANCH_SPAN_MM, maxAngleFn);
      let attached = false;

      for (let sIdx = 0; sIdx < samples.length; sIdx++) {
        const sample = samples[sIdx];
        if (sample.span3D <= MAX_LEAF_SPAN_MM) {
          if (tryAttachLeafToHost({
            draft, modelId, mesh, victimTrunk: victim, hostOwnerId: host.id, sample, effSettings, segments, removedTrunkIds,
          })) {
            consolidatedToLeaf++;
            removedTrunkIds.add(victim.id);
            affectedHostTrunkIds.add(host.id);
            attachmentCountByHost.set(host.id, (attachmentCountByHost.get(host.id) ?? 0) + 1);
            attached = true;
            break;
          }
        } else if (victimTip.z >= MIN_BRANCH_TIP_Z_MM) {
          const branchId = tryAttachBranchToHost({
            draft, modelId, mesh, victimTrunk: victim, hostTrunk: host, sample, effSettings, maxAngleFn, segments, removedTrunkIds,
          });
          if (branchId) {
            consolidatedToBranch++;
            removedTrunkIds.add(victim.id);
            createdBranchIds.set(branchId, victim.roiId);
            affectedHostTrunkIds.add(host.id);
            attachmentCountByHost.set(host.id, (attachmentCountByHost.get(host.id) ?? 0) + 1);
            attached = true;
            break;
          }
        }
      }
      if (attached) break;
    }
  }

  // Pass 2: 2nd-level Branch -> Leaf fanning (<= 3.0 mm)
  if (createdBranchIds.size > 0) {
    const branchAttachCount = new Map<string, number>();
    for (let vIdx = 0; vIdx < victims.length; vIdx++) {
      const victim = victims[vIdx];
      if (!draft.trunks[victim.id] || (attachmentCountByHost.get(victim.id) ?? 0) > 0) continue;

      const victimTip = victim.contactCone!.pos;
      const effSettings = resolveSettingsForRoi(victim.roiId);
      const maxAngleFn = makeAngleAllowance(effSettings);
      let attached = false;

      for (const [branchId] of createdBranchIds) {
        const branch = draft.branches[branchId];
        if (!branch || branch.modelId !== modelId) continue;
        if (!allowCrossRoiWithinCandidates && branch.roiId !== victim.roiId) continue;
        if ((branchAttachCount.get(branchId) ?? 0) >= MAX_PASS2_LEAVES_PER_BRANCH) continue;

        const branchSegs = collectBranchEndpoints(draft, branch);
        const samples = sampleHostAttachmentPoints(victimTip, branchSegs, 0.35, MAX_PASS2_LEAF_SPAN_MM, maxAngleFn);
        for (let sIdx = 0; sIdx < samples.length; sIdx++) {
          if (tryAttachLeafToHost({
            draft, modelId, mesh, victimTrunk: victim, hostOwnerId: branchId,
            sample: samples[sIdx], effSettings, segments, removedTrunkIds,
          })) {
            consolidatedToLeaf++;
            removedTrunkIds.add(victim.id);
            branchAttachCount.set(branchId, (branchAttachCount.get(branchId) ?? 0) + 1);
            attached = true;
            break;
          }
        }
        if (attached) break;
      }
    }
  }

  // Pass 3: Stepwise host trunk diameter profile
  for (const hostId of affectedHostTrunkIds) {
    if (!draft.trunks[hostId]) continue;
    const applied = computeAndApplySupportDiameterProfile(draft, hostId);
    if (!applied) continue;
    draft.trunks[applied.trunk.id] = applied.trunk;
    for (const u of applied.knotUpdates) draft.knots[u.after.id] = u.after;
  }

  return { consolidatedToLeaf, consolidatedToBranch, removedTrunkIds, createdBranchIds, affectedHostTrunkIds };
}
