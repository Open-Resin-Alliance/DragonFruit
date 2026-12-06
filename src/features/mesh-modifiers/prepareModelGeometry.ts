import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import type { ModelHolePunchPlacement, ModelHollowingModifier } from './types';
import { resolveModelMeshModifiers } from './meshModifierStore';
import { hasHollowingToBake } from './unappliedModifiers';
import {
  buildRotationSignature,
  computeVoxelResolution,
  getRotationQuatTuple,
  getUniformScaleFactorForThickness,
  hashBlockedVoxelIndices,
  resolveBlockedVoxelValidity,
  worldMmToLocalMm,
} from './hollowingGrid';
import { hollowStoredMesh, type HollowOptions } from '@/utils/meshHollowing';
import { punchStoredMesh, type PunchOptions } from '@/utils/meshPunching';
import {
  extractResidentSections,
  splitPartPosition,
} from '@/features/scene/splitClassifiedSupports';
import {
  dropNativeMeshes,
  NativeMeshStoreError,
  openNativeMeshClient,
} from '@/utils/nativeMeshStore';
import { ensureResidentMesh, forgetResidentMesh } from '@/utils/residentMesh';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';

/**
 * A model ready for the slice assembly: the resident mesh it slices and that mesh's triangle
 * count. For a classified split's part, `model.geometry` carries the part's bounds while
 * `model.geometry.geometry` is still the source model's.
 */
export type ResidentOutputPart = {
  model: LoadedModel;
  meshId: string;
  triangleCount: number;
};

export type PreparedResidentModelsForOutput = {
  parts: ResidentOutputPart[];
  modifiedModelCount: number;
  /** Drops the ids made for this output alone (the classified split's sections). */
  dispose: () => void;
};

type BakedMesh = { meshId: string; triangleCount: number };

type ModifiersToBake = {
  hollowing: ModelHollowingModifier | null;
  punches: ModelHolePunchPlacement[];
};

const PREPARED_MESH_CACHE_LIMIT = 8;
/** `${modelId}:${inputMeshId}:${modifiers}` → the resident result of baking them; owns the id. */
const preparedMeshCache = new Map<string, BakedMesh>();

function dropCachedMeshes(meshIds: string[]): void {
  if (meshIds.length === 0) return;
  void loadTauriCore()
    .then((core) => (core ? dropNativeMeshes(core, meshIds) : undefined))
    .catch(() => undefined);
}

export function clearPreparedGeometryCacheForModel(modelId: string): void {
  const prefix = `${modelId}:`;
  const dropped: string[] = [];
  for (const [key, baked] of preparedMeshCache) {
    if (!key.startsWith(prefix)) continue;
    preparedMeshCache.delete(key);
    dropped.push(baked.meshId);
  }
  dropCachedMeshes(dropped);
}

// The blocked voxels forwarded to slice-time hollowing (and folded into the
// cache signature) must be the same list. Item #7's invalidation effect clears
// stale blockers in the UI; if a stale set still reaches slice time (rotation
// changed in the same frame, or the effect never ran), dropping them beats
// hollowing against a mismatched grid. Callers pass the store-resolved
// `hollowing`, never `model.meshModifiers?.hollowing` directly.
function getEffectiveBlockedVoxelIndices(
  model: LoadedModel,
  hollowing: ModelHollowingModifier,
): number[] {
  const blocked = hollowing.blockedVoxelIndices ?? [];
  if (blocked.length === 0) return blocked;
  const currentQuat = getRotationQuatTuple(model.transform.rotation);
  if (resolveBlockedVoxelValidity(hollowing, currentQuat) === 'stale') {
    return [];
  }
  return blocked;
}

function buildModifierSignature(model: LoadedModel): string | null {
  const modifiers = resolveModelMeshModifiers(model);
  const hollowing = hasHollowingToBake(modifiers) ? modifiers?.hollowing : null;
  const shouldApplyPunches = !modifiers?.holePunchesBakedIntoGeometry;
  const punches = shouldApplyPunches
    ? (modifiers?.holePunches ?? []).filter((placement) => placement.radiusMm > 0 && placement.depthMm > 0)
    : [];

  if (!hollowing?.enabled && punches.length === 0) {
    return null;
  }

  const normalized = {
    hollowing: hollowing?.enabled ? {
      mode: hollowing.mode,
      voxelSizeMm: hollowing.voxelSizeMm,
      shellThicknessMm: hollowing.shellThicknessMm,
      infillMode: hollowing.infillMode ?? 'lattice',
      infillCellMm: hollowing.infillCellMm ?? 4.2426,
      infillBeamRadiusMm: hollowing.infillBeamRadiusMm ?? 0.35,
      openFace: hollowing.openFace,
      // Rotation and scale change the Rust voxel grid; the blocker hash changes
      // the keep mask. Geometry version does not change on transform (rotation
      // is a transform, geometry is local-space), so without these the cache
      // would serve a cavity computed at a stale rotation/scale/blocker set.
      // Hash (not the raw array) keeps the key O(1)-sized for large lasso
      // selections (audit #23); it covers the *effective* (validity-filtered)
      // list so the signature matches what is actually forwarded.
      rotation: buildRotationSignature(model.transform.rotation),
      scaleFactor: Number(
        getUniformScaleFactorForThickness(model.transform.scale).toFixed(6),
      ),
      blockedVoxelIndicesHash: hashBlockedVoxelIndices(
        getEffectiveBlockedVoxelIndices(model, hollowing),
      ),
    } : null,
    holePunches: punches.map((placement) => ({
      centerNorm: placement.centerNorm,
      radiusMm: placement.radiusMm,
      depthMm: placement.depthMm,
      direction: placement.direction,
    })),
  };

  return JSON.stringify(normalized);
}

function getCachedBakedMesh(cacheKey: string): BakedMesh | null {
  const hit = preparedMeshCache.get(cacheKey);
  if (!hit) return null;
  // Refresh LRU order.
  preparedMeshCache.delete(cacheKey);
  preparedMeshCache.set(cacheKey, hit);
  return hit;
}

function setCachedBakedMesh(cacheKey: string, baked: BakedMesh): void {
  const previous = preparedMeshCache.get(cacheKey);
  preparedMeshCache.delete(cacheKey);
  preparedMeshCache.set(cacheKey, baked);
  const dropped = previous && previous.meshId !== baked.meshId ? [previous.meshId] : [];
  while (preparedMeshCache.size > PREPARED_MESH_CACHE_LIMIT) {
    const oldestKey = preparedMeshCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    dropped.push(preparedMeshCache.get(oldestKey)!.meshId);
    preparedMeshCache.delete(oldestKey);
  }
  dropCachedMeshes(dropped);
}

function classifiedPartModels(
  model: LoadedModel,
  modelBounds: GeometryWithBounds,
  supportBounds: GeometryWithBounds,
  modelTriangleCount: number,
  supportTriangleCount: number,
): [LoadedModel, LoadedModel] {
  const report = model.geometry.meshDefects?.nativeRepairReport;
  const sourceDefects = model.geometry.meshDefects;
  const modelDefects = sourceDefects ? {
    ...sourceDefects,
    nativeRepairReport: undefined,
    supportSectionGeometry: undefined,
    modelSectionGeometry: undefined,
  } : undefined;
  const supportDefects = sourceDefects ? {
    ...sourceDefects,
    supportSectionGeometry: undefined,
    modelSectionGeometry: undefined,
    nativeRepairReport: report ? {
      ...report,
      model_triangle_count: null,
      likely_support_geometry: true,
    } : undefined,
  } : undefined;

  const modelPart: LoadedModel = {
    ...model,
    isSupportGeometry: false,
    geometry: { ...modelBounds, meshDefects: modelDefects },
    polygonCount: modelTriangleCount,
    transform: {
      position: splitPartPosition(model, modelBounds.center),
      rotation: model.transform.rotation.clone(),
      scale: model.transform.scale.clone(),
    },
  };
  const supportPart: LoadedModel = {
    ...model,
    id: `${model.id}:slice-supports`,
    name: `${model.name} (Supports)`,
    isSupportGeometry: true,
    geometry: { ...supportBounds, meshDefects: supportDefects },
    polygonCount: supportTriangleCount,
    meshModifiers: undefined,
    transform: {
      position: splitPartPosition(model, supportBounds.center),
      rotation: model.transform.rotation.clone(),
      scale: model.transform.scale.clone(),
    },
  };
  return [modelPart, supportPart];
}

/** The model-section triangle count a classified model splits at, or 0 when it does not split. */
function classifiedSplitAt(model: LoadedModel, totalTriangleCount: number): number {
  const modelTriangleCount = Math.floor(model.geometry.meshDefects?.nativeRepairReport?.model_triangle_count ?? 0);
  return modelTriangleCount > 0 && modelTriangleCount < totalTriangleCount ? modelTriangleCount : 0;
}

function geometryTriangleCount(geometry: THREE.BufferGeometry): number {
  return Math.floor((geometry.getIndex()?.count ?? geometry.getAttribute('position')?.count ?? 0) / 3);
}

function buildPunchOptionsFromPlacements(
  sourceBounds: { bbox: THREE.Box3; size: THREE.Vector3 },
  placements: ModelHolePunchPlacement[],
): PunchOptions {
  const bbox = sourceBounds.bbox;
  const size = sourceBounds.size;
  const toMm = (norm: number, min: number, span: number) => min + (norm * (Math.abs(span) <= 1e-9 ? 0 : span));

  return {
    punches: placements.map((placement) => {
      const mmCenterX = toMm(placement.centerNorm[0], bbox.min.x, size.x);
      const mmCenterY = toMm(placement.centerNorm[1], bbox.min.y, size.y);
      const mmCenterZ = toMm(placement.centerNorm[2], bbox.min.z, size.z);
      const centerNorm: [number, number, number] = [
        size.x <= 1e-9 ? 0.5 : (mmCenterX - bbox.min.x) / size.x,
        size.y <= 1e-9 ? 0.5 : (mmCenterY - bbox.min.y) / size.y,
        size.z <= 1e-9 ? 0.5 : (mmCenterZ - bbox.min.z) / size.z,
      ];

      return {
        centerNorm,
        radiusMm: placement.radiusMm,
        radiusYMm: placement.radiusYMm,
        direction: placement.direction,
        lengthMm: placement.depthMm,
      };
    }),
  };
}

function buildSliceHollowOptions(model: LoadedModel, hollowing: ModelHollowingModifier): HollowOptions {
  const size = model.geometry.size;
  const maxExtent = Math.max(size.x, size.y, size.z);
  // The voxel grid lives in the model's local space, so world-space mm params
  // (voxel size, shell thickness, infill dims) must be converted to local mm
  // before hollowing — the same conversion the preview (buildHollowingOptions)
  // and Apply paths already apply. For unscaled models this is an exact no-op
  // (worldMmToLocalMm(v, 1) === max(1e-4, v)); scaled models now slice against
  // the same grid the preview showed, so forwarded blockers land on the right
  // voxels.
  const scaleFactor = getUniformScaleFactorForThickness(model.transform.scale);
  const voxelResolution = computeVoxelResolution(
    worldMmToLocalMm(hollowing.voxelSizeMm, scaleFactor),
    maxExtent,
  );
  const quat = new THREE.Quaternion().setFromEuler(model.transform.rotation);
  return {
    mode: hollowing.mode,
    voxelResolution,
    shellThicknessMm: worldMmToLocalMm(hollowing.shellThicknessMm, scaleFactor),
    blockedVoxelIndices: getEffectiveBlockedVoxelIndices(model, hollowing),
    infillMode: hollowing.infillMode ?? 'lattice',
    infillCellMm: worldMmToLocalMm(hollowing.infillCellMm ?? 4.2426, scaleFactor),
    infillBeamRadiusMm: worldMmToLocalMm(hollowing.infillBeamRadiusMm ?? 0.35, scaleFactor),
    openFace: hollowing.openFace,
    drainHoles: [],
    previewCavityOnly: false,
    smoothInternalSurfaces: true,
    internalChamferPasses: 2,
    rotationQuat: [quat.x, quat.y, quat.z, quat.w],
  };
}

function modifiersToBake(model: LoadedModel): ModifiersToBake | null {
  // Model objects in React state deliberately carry meshModifiers: undefined
  // (externalized store) — resolve through the store or unbaked hollowing is
  // silently skipped at slice/export time.
  const modifiers = resolveModelMeshModifiers(model);
  const hollowing = hasHollowingToBake(modifiers) ? modifiers?.hollowing ?? null : null;
  // Hole punches are never auto-applied during slice/export — the user must
  // explicitly bake them first (via the hole-punch panel's Apply button or a
  // pre-slice confirmation dialog). This prevents unapplied LYS-imported holes
  // from silently corrupting the sliced output, so this list stays empty.
  const punches: ModelHolePunchPlacement[] = [];
  return hollowing || punches.length > 0 ? { hollowing, punches } : null;
}

/**
 * The resident result of baking `bake` into the stored mesh `inputId`, cached per model, input
 * and modifiers. `fresh` skips the cache, for an entry the store no longer has.
 */
async function bakeModifiers(
  core: TauriCoreModule,
  model: LoadedModel,
  inputId: string,
  bake: ModifiersToBake,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<BakedMesh> {
  const signature = buildModifierSignature(model);
  const cacheKey = signature ? `${model.id}:${inputId}:${signature}` : null;
  const cached = cacheKey && !fresh ? getCachedBakedMesh(cacheKey) : null;
  if (cached) return cached;

  let baked: BakedMesh | null = null;
  if (bake.hollowing) {
    const hollowed = await hollowStoredMesh(core, inputId, buildSliceHollowOptions(model, bake.hollowing), { cavity: false });
    baked = { meshId: hollowed.meshId, triangleCount: hollowed.report.outputTriangleCount };
  }
  if (bake.punches.length > 0) {
    const punchOptions = buildPunchOptionsFromPlacements(model.geometry, bake.punches);
    const hollowedId = baked?.meshId;
    try {
      const punched = await punchStoredMesh(core, hollowedId ?? inputId, punchOptions);
      baked = { meshId: punched.meshId, triangleCount: punched.report.outputTriangleCount };
    } finally {
      if (hollowedId) await dropNativeMeshes(core, [hollowedId]).catch(() => undefined);
    }
  }
  if (!baked) throw new Error(`Nothing to bake for "${model.name}".`);
  if (cacheKey) setCachedBakedMesh(cacheKey, baked);
  return baked;
}

async function residentBounds(
  core: TauriCoreModule,
  model: LoadedModel,
  meshId: string,
): Promise<GeometryWithBounds> {
  const { min, max } = await core.invoke<{ min: [number, number, number]; max: [number, number, number] }>(
    'mesh_store_bbox',
    { meshId },
  );
  const bbox = new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
  return {
    ...model.geometry,
    bbox,
    center: bbox.getCenter(new THREE.Vector3()),
    size: bbox.getSize(new THREE.Vector3()),
  };
}

/**
 * The visible models as the slice assembly takes them: each one's resident mesh, a classified
 * model split into its model and support sections, and unbaked hollowing baked in. Every id
 * returned is leased under `leaseId` before this resolves; the caller releases the lease.
 */
export async function prepareResidentModelsForOutput(
  core: TauriCoreModule,
  models: LoadedModel[],
  leaseId: string,
): Promise<PreparedResidentModelsForOutput> {
  const clientId = await openNativeMeshClient(core);
  const lease = async (meshIds: string[]) => (
    await core.invoke<{ missing: string[] }>('mesh_store_lease', { leaseId, meshIds, clientId })
  ).missing;
  const leaseOrThrow = async (meshIds: string[]) => {
    const missing = await lease(meshIds);
    if (missing.length > 0) {
      throw new NativeMeshStoreError('missing', `mesh-store/missing: ${missing.join(',')}`);
    }
  };
  const temporary: string[] = [];
  const dispose = () => {
    void dropNativeMeshes(core, temporary).catch(() => undefined);
  };

  const leasedModelMesh = async (geometry: THREE.BufferGeometry): Promise<string> => {
    const meshId = await ensureResidentMesh(core, geometry);
    if ((await lease([meshId])).length === 0) return meshId;
    forgetResidentMesh(geometry);
    const uploaded = await ensureResidentMesh(core, geometry);
    await leaseOrThrow([uploaded]);
    return uploaded;
  };

  const bakedPart = async (part: ResidentOutputPart): Promise<ResidentOutputPart | null> => {
    const bake = modifiersToBake(part.model);
    if (!bake) return null;
    let baked = await bakeModifiers(core, part.model, part.meshId, bake);
    if ((await lease([baked.meshId])).length > 0) {
      baked = await bakeModifiers(core, part.model, part.meshId, bake, { fresh: true });
      await leaseOrThrow([baked.meshId]);
    }
    return { ...part, ...baked };
  };

  const parts: ResidentOutputPart[] = [];
  let modifiedModelCount = 0;
  try {
    for (const model of models) {
      const geometry = model.geometry.geometry;
      const triangleCount = geometryTriangleCount(geometry);
      const meshId = await leasedModelMesh(geometry);
      const splitAt = classifiedSplitAt(model, triangleCount);
      let pieces: ResidentOutputPart[] = [{ model, meshId, triangleCount }];
      if (splitAt > 0) {
        const sections = await extractResidentSections(core, meshId, splitAt, triangleCount);
        temporary.push(...sections);
        await leaseOrThrow(sections);
        const [modelBounds, supportBounds] = await Promise.all(
          sections.map((sectionId) => residentBounds(core, model, sectionId)),
        );
        const [modelPart, supportPart] = classifiedPartModels(
          model,
          modelBounds,
          supportBounds,
          splitAt,
          triangleCount - splitAt,
        );
        pieces = [
          { model: modelPart, meshId: sections[0], triangleCount: splitAt },
          { model: supportPart, meshId: sections[1], triangleCount: triangleCount - splitAt },
        ];
      }
      for (const piece of pieces) {
        const baked = await bakedPart(piece);
        if (baked) modifiedModelCount += 1;
        parts.push(baked ?? piece);
      }
    }
  } catch (error) {
    dispose();
    throw error;
  }

  return { parts, modifiedModelCount, dispose };
}
