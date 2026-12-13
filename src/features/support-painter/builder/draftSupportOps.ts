import * as THREE from 'three';
import type { SupportSettings } from '@/supports/Settings/types';
import { buildTrunkData, type TrunkBuildInput, type TrunkBuildResult } from '@/supports/SupportTypes/Trunk/trunkBuilder';
import { computeAndApplySupportDiameterProfile } from '@/supports/SupportTypes/Trunk/TrunkReplacement';
import { decideGridPlacement, type GridPlacementDecision } from '@/supports/PlacementLogic/Grid';
import {
  buildCavityBridge,
  classifyLocalNarrowEscapeFeature,
  isRoutedTrunkUnstableForManualEscape,
  type CavityBridgeBuildResult,
} from '@/supports/PlacementLogic/cavityBridgePlacement';
import { roiCascadeSeeds } from '@/supports/PlacementLogic/SupportModelLinker';
import { collectCascade, groupByCollection } from '@/supports/supportCascade';
import {
  buildContactOverride,
  getSupportTypeDescriptor,
  resolveSupportTypeIdOf,
  selectTypeForPlacement,
  type PlacedSupport,
  type SupportCollectionKey,
} from '@/supports/supportTypeRegistry';
import type { Knot, Roots, SupportState, Vec3 } from '@/supports/types';
import type { ExistingTrunkRef } from '../engine';

export type PrimaryAttemptResult =
  | { placed: true; tipPos: Vec3; placedEntityIds: string[] }
  | {
      placed: false;
      trunkRes: TrunkBuildResult;
      gridDecision?: GridPlacementDecision;
      reason: string;
      code?: string;
    };

export function collectExistingTrunksFromSnapshot(
  snapshot: SupportState,
  modelId: string,
): ExistingTrunkRef[] {
  const refs: ExistingTrunkRef[] = [];
  for (const trunk of Object.values(snapshot.trunks)) {
    if (trunk.modelId !== modelId) continue;
    const points: THREE.Vector3[] = [];
    for (let i = 0; i < trunk.segments.length; i++) {
      const seg = trunk.segments[i];
      if (seg.bottomJoint?.pos) {
        points.push(new THREE.Vector3(seg.bottomJoint.pos.x, seg.bottomJoint.pos.y, seg.bottomJoint.pos.z));
      }
      if (seg.topJoint?.pos) {
        points.push(new THREE.Vector3(seg.topJoint.pos.x, seg.topJoint.pos.y, seg.topJoint.pos.z));
      }
    }
    const anchorPos = trunk.contactCone?.pos
      ? new THREE.Vector3(trunk.contactCone.pos.x, trunk.contactCone.pos.y, trunk.contactCone.pos.z)
      : points[0];
    if (!anchorPos) continue;
    refs.push({ id: trunk.id, position: anchorPos, points });
  }
  return refs;
}

/**
 * Pure draft cascade removal for ROI-linked supports (mutates `draft` in-place
 * without touching the global support store so regeneration stays 1 undo step).
 */
export function purgeRoiSupportsInDraft(draft: SupportState, roiIds: readonly string[]): number {
  const seeds = roiCascadeSeeds({ collections: draft, roiIds });
  if (seeds.length === 0) return 0;

  const doomed = collectCascade(draft, seeds);
  const byCollection = groupByCollection(doomed);
  for (const [collection, ids] of byCollection) {
    const record = draft[collection as SupportCollectionKey] as Record<string, unknown> | undefined;
    if (!record) continue;
    for (const id of ids) delete record[id];
  }
  return doomed.size;
}

export function applyTrunkBuildToDraft(
  draft: SupportState,
  trunkBuild: TrunkBuildResult,
  roiId?: string,
): string[] {
  const trunkTypeId = resolveSupportTypeIdOf(trunkBuild.trunk);
  if (!trunkTypeId) return [];
  const descriptor = getSupportTypeDescriptor(trunkTypeId);
  const root: Roots = roiId ? { ...trunkBuild.root, roiId } : trunkBuild.root;
  const trunk = roiId ? { ...trunkBuild.trunk, roiId } : trunkBuild.trunk;
  draft.roots[root.id] = root;
  (draft[descriptor.location.key] as Record<string, unknown>)[trunk.id] = trunk;
  return [trunk.id];
}

export function applyPlacedSupportToDraft(
  draft: SupportState,
  placed: PlacedSupport,
  roiId?: string,
): string {
  const { typeId, entity, supplied, hostedBy } = placed;
  const descriptor = getSupportTypeDescriptor(typeId);
  for (const edge of descriptor.edges) {
    const primitive = supplied[edge.field];
    if (!primitive) continue;
    if (edge.to === 'roots') {
      const root = primitive as Roots;
      draft.roots[root.id] = roiId ? { ...root, roiId } : root;
    } else if (edge.to === 'knots') {
      const knot = primitive as Knot;
      draft.knots[knot.id] = knot;
    }
  }

  const stamped = roiId ? { ...entity, roiId } : entity;
  (draft[descriptor.location.key] as Record<string, unknown>)[entity.id] = stamped;

  if (
    hostedBy &&
    getSupportTypeDescriptor(hostedBy.typeId).recomputesDiameterFromAttachments &&
    descriptor.repairsHostDiameterOnAdd
  ) {
    const applied = computeAndApplySupportDiameterProfile(draft, hostedBy.id);
    if (applied) {
      const hostDesc = getSupportTypeDescriptor(hostedBy.typeId);
      (draft[hostDesc.location.key] as Record<string, unknown>)[applied.trunk.id] = applied.trunk;
      for (const u of applied.knotUpdates) draft.knots[u.after.id] = u.after;
    }
  }
  return entity.id;
}

export function applyPlacedDecisionToDraft(
  draft: SupportState,
  decision: Extract<GridPlacementDecision, { kind: 'place' }>,
  roiId?: string,
): string[] {
  type OccupiedHostPromotion = {
    replacedHostTypeId: Parameters<typeof getSupportTypeDescriptor>[0];
    replacedHostId: string;
    rehostedLowerMember: PlacedSupport;
  };
  const promo = (decision as { promoteOccupiedHost?: OccupiedHostPromotion }).promoteOccupiedHost;
  if (promo) {
    const { replacedHostTypeId, replacedHostId, rehostedLowerMember } = promo;
    const hostDesc = getSupportTypeDescriptor(replacedHostTypeId);
    const oldHost = (draft[hostDesc.location.key] as Record<string, { rootId?: string }>)[replacedHostId];
    delete (draft[hostDesc.location.key] as Record<string, unknown>)[replacedHostId];
    if (oldHost?.rootId) delete draft.roots[oldHost.rootId];
    return [
      applyPlacedSupportToDraft(draft, decision.placed, roiId),
      applyPlacedSupportToDraft(draft, rehostedLowerMember, roiId),
    ];
  }
  return [applyPlacedSupportToDraft(draft, decision.placed, roiId)];
}

export function applyBridgeToDraft(
  draft: SupportState,
  bridge: CavityBridgeBuildResult,
  roiId?: string,
): string {
  const descriptor = getSupportTypeDescriptor(bridge.kind);
  const stamped = roiId ? { ...bridge.entity, roiId } : bridge.entity;
  (draft[descriptor.location.key] as Record<string, unknown>)[bridge.entity.id] = stamped;
  return bridge.entity.id;
}

export function tryPrimaryBuildAtContact(args: {
  draft: SupportState;
  tipPos: Vec3;
  tipNormal: Vec3;
  modelId: string;
  mesh: THREE.Mesh;
  effectiveSettings: SupportSettings;
  overrides?: TrunkBuildInput['overrides'];
  roiId?: string;
}): PrimaryAttemptResult {
  const { draft, tipPos, tipNormal, modelId, mesh, effectiveSettings, overrides, roiId } = args;
  const isGridMode = Boolean(effectiveSettings.grid?.enabled && effectiveSettings.grid.spacingMm > 0);
  const claimedType = selectTypeForPlacement('tipHeight', tipPos.z);
  const isOverriddenBand = Boolean(claimedType && buildContactOverride(claimedType));

  const trunkRes = buildTrunkData({
    tipPos,
    tipNormal,
    modelId,
    mesh,
    settings: effectiveSettings,
    overrides,
    isPreview: false,
  });

  if (trunkRes.error === 'OUT_OF_BOUNDS' && !isOverriddenBand) {
    return { placed: false, trunkRes, reason: 'Support contact is out of bounds', code: 'OUT_OF_BOUNDS' };
  }
  if (trunkRes.error === 'ANGLE_TOO_STEEP') {
    return { placed: false, trunkRes, reason: 'Surface angle too steep for direct support', code: 'ANGLE_TOO_STEEP' };
  }

  if (isGridMode || isOverriddenBand) {
    const decision = decideGridPlacement({
      settings: effectiveSettings,
      contactOverrideSettings: effectiveSettings,
      snapshot: draft,
      candidate: trunkRes,
      tipPos,
      tipNormal,
      modelId,
      mesh,
      overrides,
    });
    if (decision.kind === 'place' && !decision.supportData?.error) {
      if (decision.placed.typeId === 'trunk' && isRoutedTrunkUnstableForManualEscape(trunkRes, effectiveSettings)) {
        return {
          placed: false,
          trunkRes,
          gridDecision: decision,
          reason: 'Routed trunk unstable on narrow feature',
          code: 'UNSTABLE_TRUNK',
        };
      }
      const placedEntityIds = applyPlacedDecisionToDraft(draft, decision, roiId);
      return { placed: true, tipPos, placedEntityIds };
    }
    const rejectCode = decision.kind === 'reject'
      ? decision.reason
      : (decision.supportData?.error ?? trunkRes.error ?? 'PLACEMENT_REJECTED');
    return {
      placed: false,
      trunkRes,
      gridDecision: decision,
      reason: `Grid/band placement rejected (${rejectCode})`,
      code: rejectCode,
    };
  }

  if (trunkRes.error || trunkRes.stagnated || trunkRes.exhaustedBudget) {
    const code = trunkRes.error ?? (trunkRes.stagnated ? 'STAGNATED' : 'EXHAUSTED_BUDGET');
    return { placed: false, trunkRes, reason: `Trunk routing failed (${code})`, code };
  }
  if (isRoutedTrunkUnstableForManualEscape(trunkRes, effectiveSettings)) {
    return { placed: false, trunkRes, reason: 'Routed trunk unstable on narrow feature', code: 'UNSTABLE_TRUNK' };
  }

  const placedEntityIds = applyTrunkBuildToDraft(draft, trunkRes, roiId);
  return { placed: true, tipPos, placedEntityIds };
}

export function tryCavityBridgeFallback(args: {
  tipPos: Vec3;
  tipNormal: Vec3;
  modelId: string;
  mesh: THREE.Mesh;
  effectiveSettings: SupportSettings;
}): CavityBridgeBuildResult | null {
  const { tipPos, tipNormal, modelId, mesh, effectiveSettings } = args;
  const sizing = {
    tipContactDiameterMm: effectiveSettings.tip.contactDiameterMm,
    shaftDiameterMm: effectiveSettings.shaft.diameterMm,
  };
  const feature = classifyLocalNarrowEscapeFeature(mesh, tipPos, tipNormal, effectiveSettings, false);
  const manualBridge = buildCavityBridge(
    tipPos,
    tipNormal,
    modelId,
    mesh,
    sizing,
    feature.isNarrowFeature
      ? { mode: 'manualNarrowEscape', isPreview: false, probeNormal: feature.probeNormal, settings: effectiveSettings }
      : { mode: 'manualBroadCavity', isPreview: false, settings: effectiveSettings },
  );
  if (manualBridge) return manualBridge;

  return buildCavityBridge(tipPos, tipNormal, modelId, mesh, sizing, {
    mode: 'auto',
    isPreview: false,
    settings: effectiveSettings,
  });
}
