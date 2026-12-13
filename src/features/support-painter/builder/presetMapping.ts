import * as THREE from 'three';
import { ANCHOR_PRESET, DETAIL_PRESET, STRUCTURE_PRESET, applyPresetToSettings, getActivePreset, getPresetById } from '@/supports/Settings/presets';
import { getSettings } from '@/supports/Settings/state';
import type { SupportPreset, SupportSettings } from '@/supports/Settings/types';
import type { TrunkBuildInput } from '@/supports/SupportTypes/Trunk/trunkBuilder';
import { applySizingOverridesToSettings } from '@/supports/autoSupport/parameterSizing';
import { notifyExternalSupportBlockersChanged, registerExternalSupportBlockerProvider } from '@/supports/autoSupport/supportBlockers';
import { registerSupportPlacementGuidanceProvider, type SupportPlacementGuidanceResult } from '@/supports/PlacementLogic/placementGuidanceProvider';
import { getTriangleCount, getTriangleVertexIndices, getTriangleVertices, mmPerMeshUnit, resolvePainterGeometry } from '../core/geometryUtils';
import { DEFAULT_COLOR_SLOTS, type ColorSlot, type ColorSlotIndex, type PaintRegion, type SlotPipelineConfig } from '../core/types';
import { resolveEffectiveRegionSlotConfig } from '../state/roiStackOptions';
import { peekOverlayTreeManager, useSupportPainterStore } from '../state/store';

export interface PainterGuidanceAtHit extends SupportPlacementGuidanceResult { blockerBufferMm: number; }
export interface ResolvedSlotStageSettings { presetId: string | null; overrides?: TrunkBuildInput['overrides']; effectiveSettings: SupportSettings; }

const DEFAULT_BARY: [number, number, number] = [1 / 3, 1 / 3, 1 / 3];
const _vA = new THREE.Vector3(), _vB = new THREE.Vector3(), _vC = new THREE.Vector3();
const _pA = new THREE.Vector3(), _pB = new THREE.Vector3(), _pC = new THREE.Vector3();
const _baryVec = new THREE.Vector3(), _closest = new THREE.Vector3(), _localPoint = new THREE.Vector3();
const _contactWorld = new THREE.Vector3(), _tri = new THREE.Triangle(), _invMatrix = new THREE.Matrix4();

function getModelRegionsAndSlots(modelId: string): {
  regions: readonly PaintRegion[] | undefined;
  slots: readonly ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
} {
  const s = useSupportPainterStore.getState();
  const isCurrent = s.currentModelId === modelId;
  return {
    regions: isCurrent ? s.regions : s.regionsByModel.get(modelId),
    slots: isCurrent ? s.slots : (s.slotsByModel.get(modelId) ?? DEFAULT_COLOR_SLOTS),
    slotConfigs: isCurrent ? s.slotConfigs : (s.slotConfigsByModel.get(modelId) ?? s.slotConfigs),
  };
}

function getSlot0Lookup(modelId: string) {
  const { regions, slots } = getModelRegionsAndSlots(modelId);
  const blockerSlotIds = new Set<number>();
  let blockerBufferMm = 0.1, primaryBlockerSlotId = 0, found = false;
  for (const slot of slots) {
    if (slot.isBlocker || slot.id === 0) {
      blockerSlotIds.add(slot.id);
      if (!found) { blockerBufferMm = slot.blockerBufferMm ?? 0.1; primaryBlockerSlotId = slot.id; found = true; }
    }
  }
  const regionIds = new Set<string>();
  if (regions && blockerSlotIds.size > 0) {
    for (let i = 0; i < regions.length; i++) if (blockerSlotIds.has(regions[i].slotId)) regionIds.add(regions[i].id);
  }
  return { regionIds, regions, blockerBufferMm, primaryBlockerSlotId };
}

function computeBarycentricForHit(
  faceIndex: number,
  localPoint?: THREE.Vector3 | null,
  geometry?: THREE.BufferGeometry | null,
  barycentric?: [number, number, number],
): [number, number, number] {
  if (barycentric) {
    const u = Math.max(0, barycentric[0]), v = Math.max(0, barycentric[1]), w = Math.max(0, barycentric[2]), sum = u + v + w;
    return sum > 1e-6 && Number.isFinite(sum) ? [u / sum, v / sum, w / sum] : DEFAULT_BARY;
  }
  if (!localPoint || !geometry) return DEFAULT_BARY;
  const pos = geometry.getAttribute('position');
  if (!pos || faceIndex < 0 || faceIndex >= getTriangleCount(geometry)) return DEFAULT_BARY;
  const [i0, i1, i2] = getTriangleVertexIndices(geometry, faceIndex);
  if (i0 < 0 || i0 >= pos.count || i1 < 0 || i1 >= pos.count || i2 < 0 || i2 >= pos.count) return DEFAULT_BARY;
  _vA.fromBufferAttribute(pos, i0); _vB.fromBufferAttribute(pos, i1); _vC.fromBufferAttribute(pos, i2);
  if (!THREE.Triangle.getBarycoord(localPoint, _vA, _vB, _vC, _baryVec)) return DEFAULT_BARY;
  if (!Number.isFinite(_baryVec.x) || !Number.isFinite(_baryVec.y) || !Number.isFinite(_baryVec.z)) return DEFAULT_BARY;
  const u = Math.max(0, Math.min(1, _baryVec.x)), v = Math.max(0, Math.min(1, _baryVec.y)), w = Math.max(0, Math.min(1, _baryVec.z)), sum = u + v + w;
  return sum > 1e-6 && Number.isFinite(sum) ? [u / sum, v / sum, w / sum] : DEFAULT_BARY;
}

function evalBary(vA: THREE.Vector3, vB: THREE.Vector3, vC: THREE.Vector3, uv: [number, number, number], out: THREE.Vector3): void {
  out.set(
    vA.x * uv[0] + vB.x * uv[1] + vC.x * uv[2],
    vA.y * uv[0] + vB.y * uv[1] + vC.y * uv[2],
    vA.z * uv[0] + vB.z * uv[1] + vC.z * uv[2],
  );
}

const FACTORY_PRESET_FALLBACK: Readonly<Record<string, SupportPreset>> = {
  anchor: ANCHOR_PRESET,
  structure: STRUCTURE_PRESET,
  detail: DETAIL_PRESET,
};

function mapLegacyPresetId(id: string): string {
  if (id === 'path-follow' || id === 'gradient-infill' || id === 'chunky-solid' || id === 'mixed-footing') return 'structure';
  return id === 'contour' || id === 'crevice' || id === 'micro' || id === 'dense-infill' || id === 'double-perimeter-demo' ? 'detail' : id;
}

/**
 * Resolves the effective Support Studio preset ID for a stage:
 * stage override > stack `supportPresetId` > legacy `slot.presetId` > `'studio'`.
 */
export function resolveEffectiveSupportPresetId(
  stagePresetId?: string | null,
  stackSupportPresetId?: string | null,
  legacySlotPresetId?: string | null,
): string {
  if (typeof stagePresetId === 'string' && stagePresetId.length > 0) {
    return stagePresetId === 'studio' ? 'studio' : mapLegacyPresetId(stagePresetId);
  }
  if (typeof stackSupportPresetId === 'string' && stackSupportPresetId.length > 0) {
    return stackSupportPresetId === 'studio' ? 'studio' : mapLegacyPresetId(stackSupportPresetId);
  }
  if (legacySlotPresetId === 'anchor' || legacySlotPresetId === 'structure' || legacySlotPresetId === 'path-follow' || legacySlotPresetId === 'gradient-infill' || legacySlotPresetId === 'chunky-solid' || legacySlotPresetId === 'mixed-footing') {
    return legacySlotPresetId === 'anchor' ? 'anchor' : 'structure';
  }
  if (legacySlotPresetId === 'detail' || legacySlotPresetId === 'contour' || legacySlotPresetId === 'crevice' || legacySlotPresetId === 'micro' || legacySlotPresetId === 'dense-infill' || legacySlotPresetId === 'double-perimeter-demo') return 'detail';
  return 'studio';
}

/**
 * Resolves effective `SupportSettings` and optional manual `TrunkBuildInput['overrides']`
 * for a candidate's slot and stage without mutating global `getSettings()`.
 */
export function resolveSlotAndStageSettings(
  modelId: string,
  slotId: number,
  stagePresetId?: string | null,
  slotConfig?: SlotPipelineConfig,
): ResolvedSlotStageSettings {
  const baseSettings = getSettings();
  const { slots, slotConfigs } = getModelRegionsAndSlots(modelId);
  const slot = slots.find((s) => s.id === slotId);
  const cfg = slotConfig ?? slotConfigs[slotId as ColorSlotIndex];
  const resolvedId = resolveEffectiveSupportPresetId(stagePresetId, cfg?.supportPresetId, slot?.presetId);

  let effectiveSettings = baseSettings;
  if (resolvedId === 'studio') {
    const activePreset = getActivePreset();
    if (
      activePreset &&
      baseSettings.roots.diameterMm === 3.0 &&
      baseSettings.roots.coneHeightMm === 1.5 &&
      baseSettings.tip.contactDiameterMm === 0.3
    ) {
      effectiveSettings = applyPresetToSettings(activePreset.settings, baseSettings);
    }
  } else {
    const preset = getPresetById(resolvedId) ?? FACTORY_PRESET_FALLBACK[resolvedId];
    if (preset) effectiveSettings = applyPresetToSettings(preset.settings, baseSettings);
  }

  let overrides: TrunkBuildInput['overrides'] | undefined;
  if (slot?.manualOverrides) {
    const defined = Object.entries(slot.manualOverrides).filter(([, value]) => value !== undefined);
    if (defined.length > 0) {
      const manual = Object.fromEntries(defined) as NonNullable<TrunkBuildInput['overrides']>;
      if (manual.shaftDiameterMm !== undefined && manual.tipBodyDiameterMm === undefined) {
        manual.tipBodyDiameterMm = manual.shaftDiameterMm;
      }
      overrides = manual;
      effectiveSettings = applySizingOverridesToSettings(effectiveSettings, overrides);
    }
  }

  return { presetId: resolvedId === 'studio' ? null : resolvedId, overrides, effectiveSettings };
}

/**
 * Returns every macro triangle index containing any Slot 0 blocker paint.
 * Pure read-only — uses `peekOverlayTreeManager` and never mutates store maps.
 */
export function getSlot0MacroTriangles(modelId: string): Set<number> {
  const result = new Set<number>();
  const { regionIds, regions } = getSlot0Lookup(modelId);
  if (regionIds.size === 0 || !regions) return result;

  const treeManager = peekOverlayTreeManager(modelId);
  if (treeManager) {
    treeManager.getTree().trees.forEach((_node, faceId) => {
      const faceRegions = treeManager.getRegionsForFace(faceId);
      for (let i = 0; i < faceRegions.length; i++) {
        if (regionIds.has(faceRegions[i])) {
          result.add(faceId);
          break;
        }
      }
    });
  }
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    if (!regionIds.has(region.id)) continue;
    for (const faceId of region.faceIds) {
      if (!treeManager?.getFaceNode(faceId)) result.add(faceId);
    }
  }
  return result;
}

function findBlockingSlot0NearLocalPoint(
  modelId: string,
  geometry: THREE.BufferGeometry,
  localPoint: THREE.Vector3,
  tolMm: number,
  mesh?: THREE.Mesh,
): { roiId: string; slotId: number; blockerBufferMm: number } | null {
  const { regionIds, regions, blockerBufferMm, primaryBlockerSlotId } = getSlot0Lookup(modelId);
  if (regionIds.size === 0 || !regions) return null;

  const slot0MacroTris = getSlot0MacroTriangles(modelId);
  if (slot0MacroTris.size === 0) return null;

  const tolLocal = Math.max(0, tolMm) / Math.max(1e-6, mesh ? mmPerMeshUnit(mesh) : 1);
  const tolLocalSq = tolLocal * tolLocal;
  const treeManager = peekOverlayTreeManager(modelId);

  for (const faceId of slot0MacroTris) {
    if (!getTriangleVertices(geometry, faceId, _vA, _vB, _vC)) continue;
    if (
      localPoint.x < Math.min(_vA.x, _vB.x, _vC.x) - tolLocal || localPoint.x > Math.max(_vA.x, _vB.x, _vC.x) + tolLocal ||
      localPoint.y < Math.min(_vA.y, _vB.y, _vC.y) - tolLocal || localPoint.y > Math.max(_vA.y, _vB.y, _vC.y) + tolLocal ||
      localPoint.z < Math.min(_vA.z, _vB.z, _vC.z) - tolLocal || localPoint.z > Math.max(_vA.z, _vB.z, _vC.z) + tolLocal
    ) continue;

    if (treeManager?.getFaceNode(faceId)) {
      const leaves = treeManager.getLeafTriangles(faceId);
      for (let i = 0; i < leaves.length; i++) {
        const leaf = leaves[i];
        if (!regionIds.has(leaf.regionId)) continue;
        evalBary(_vA, _vB, _vC, leaf.uvA, _pA);
        evalBary(_vA, _vB, _vC, leaf.uvB, _pB);
        evalBary(_vA, _vB, _vC, leaf.uvC, _pC);
        _tri.set(_pA, _pB, _pC);
        _tri.closestPointToPoint(localPoint, _closest);
        if (_closest.distanceToSquared(localPoint) <= tolLocalSq) {
          return { roiId: leaf.regionId, slotId: primaryBlockerSlotId, blockerBufferMm };
        }
      }
    } else {
      _tri.set(_vA, _vB, _vC);
      _tri.closestPointToPoint(localPoint, _closest);
      if (_closest.distanceToSquared(localPoint) <= tolLocalSq) {
        const match = regions.find((r) => regionIds.has(r.id) && r.faceIds.has(faceId));
        return { roiId: match?.id ?? Array.from(regionIds)[0], slotId: primaryBlockerSlotId, blockerBufferMm };
      }
    }
  }
  return null;
}

/**
 * Pure read-only lookup of Support Painter guidance at a surface hit.
 * Uses `peekOverlayTreeManager(modelId)`, checks sub-triangle leaves and macro faces,
 * and enforces Slot 0 + `blockerBufferMm`.
 */
export function resolvePainterGuidanceAtHit(
  modelId: string,
  geometry: THREE.BufferGeometry | null | undefined,
  faceIndex: number | null | undefined,
  localPoint: THREE.Vector3 | null | undefined,
  mesh?: THREE.Mesh,
  barycentric?: [number, number, number],
): PainterGuidanceAtHit | null {
  const effectiveGeometry =
    (geometry && mesh && geometry === mesh.geometry ? resolvePainterGeometry(mesh) : geometry) ??
    resolvePainterGeometry(mesh) ??
    null;
  const { regions, slots, slotConfigs } = getModelRegionsAndSlots(modelId);
  const treeManager = peekOverlayTreeManager(modelId);

  let roiId: string | null = null;
  if (faceIndex != null && faceIndex >= 0) {
    if (treeManager) {
      roiId = treeManager.pickLeafRegion(faceIndex, computeBarycentricForHit(faceIndex, localPoint, effectiveGeometry, barycentric));
    }
    if (!roiId && !treeManager?.getFaceNode(faceIndex) && regions) {
      for (let i = 0; i < regions.length; i++) {
        if (regions[i].faceIds.has(faceIndex)) { roiId = regions[i].id; break; }
      }
    }
  }

  if (roiId) {
    const region = regions?.find((r) => r.id === roiId);
    const slot = region ? slots.find((s) => s.id === region.slotId) : undefined;
    if (slot && (slot.isBlocker || slot.id === 0)) {
      return { roiId, slotId: slot.id, isBlocker: true, presetId: null, blockerBufferMm: slot.blockerBufferMm ?? 0.1 };
    }
  }

  if (localPoint && effectiveGeometry) {
    const { blockerBufferMm } = getSlot0Lookup(modelId);
    const tolMm = (faceIndex == null || faceIndex < 0)
      ? Math.max(Math.max(0, blockerBufferMm), 1e-4)
      : Math.max(0, blockerBufferMm);
    if (tolMm > 0) {
      const nearby = findBlockingSlot0NearLocalPoint(modelId, effectiveGeometry, localPoint, tolMm, mesh);
      if (nearby) {
        return { roiId: nearby.roiId, slotId: nearby.slotId, isBlocker: true, presetId: null, blockerBufferMm: nearby.blockerBufferMm };
      }
    }
  }

  if (!roiId) return null;
  const region = regions?.find((r) => r.id === roiId);
  if (!region) return { roiId, slotId: null, isBlocker: false, presetId: null, blockerBufferMm: 0 };
  const slot = slots.find((s) => s.id === region.slotId);
  if (!slot) return { roiId, slotId: region.slotId, isBlocker: false, presetId: null, blockerBufferMm: 0 };

  const effectiveCfg = region.stackOverride ? resolveEffectiveRegionSlotConfig(region, slotConfigs) : undefined;
  const resolved = resolveSlotAndStageSettings(modelId, slot.id, undefined, effectiveCfg);
  return {
    roiId,
    slotId: slot.id,
    isBlocker: false,
    presetId: resolved.presetId,
    overrides: resolved.overrides,
    effectiveSettings: resolved.effectiveSettings,
    blockerBufferMm: 0,
  };
}

/** Checks whether a world-space contact falls inside any Slot 0 blocker or its buffer zone. */
export function isPointInSlot0Blocker(
  modelId: string,
  mesh: THREE.Mesh,
  worldPoint: THREE.Vector3,
  knownFaceIndex?: number | null,
): boolean {
  const { regionIds } = getSlot0Lookup(modelId);
  const ownGeom = resolvePainterGeometry(mesh);
  if (regionIds.size === 0 || !ownGeom) return false;
  mesh.updateMatrixWorld();
  _invMatrix.copy(mesh.matrixWorld).invert();
  _localPoint.copy(worldPoint).applyMatrix4(_invMatrix);
  return Boolean(resolvePainterGuidanceAtHit(modelId, ownGeom, knownFaceIndex, _localPoint, mesh)?.isBlocker);
}

/**
 * Registers both decoupled host bridges (blocker + placement guidance providers)
 * and subscribes to painter store updates to fire blocker notifications.
 */
export function registerPainterHostBridges(): () => void {
  const unregisterBlocker = registerExternalSupportBlockerProvider({
    getBlockedMacroTriangles: (modelId) => getSlot0MacroTriangles(modelId),
    isContactBlocked: (modelId, mesh, x, y, z, knownFaceIndex) =>
      isPointInSlot0Blocker(modelId, mesh, _contactWorld.set(x, y, z), knownFaceIndex),
  });
  const unregisterGuidance = registerSupportPlacementGuidanceProvider({
    resolveGuidanceAtHit: (modelId, geometry, faceIndex, localPoint, mesh) =>
      resolvePainterGuidanceAtHit(modelId, geometry, faceIndex, localPoint, mesh),
  });
  const unsubscribeStore = useSupportPainterStore.subscribe((state, prev) => {
    if (
      state.overlayVersion !== prev.overlayVersion ||
      state.regions !== prev.regions ||
      state.regionsByModel !== prev.regionsByModel ||
      state.slots !== prev.slots ||
      state.slotsByModel !== prev.slotsByModel
    ) {
      notifyExternalSupportBlockersChanged();
    }
  });

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeStore();
    unregisterGuidance();
    unregisterBlocker();
  };
}
