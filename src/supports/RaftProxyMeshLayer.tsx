import React from 'react';
import * as THREE from 'three';
import { getSceneClipPlanes } from '@/features/slicing/sceneClipStore';
import { useSyncExternalStore } from 'react';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { usePicking } from '@/components/picking';
import { subscribe, getSnapshot } from './state';
import {
  getAllPerModelRaftSettings,
  getRaftSettings,
  getRaftSettingsForModel,
  getRaftStoreRevision,
  subscribeToRaftStore,
} from './Rafts/Crenelated/RaftState';
import type { RaftSettings } from './Rafts/Crenelated/RaftTypes';
import type { SupportState } from './types';
import { buildSolidRaftPreviewMeshes } from './Settings/AnatomyPreview/PreviewTypes/Raft/buildSolidRaftPreviewMeshes';
import { buildLineRaftPreviewMeshes } from './Settings/AnatomyPreview/PreviewTypes/Raft/buildLineRaftPreviewMeshes';
import { MARQUEE_CANDIDATE_TINT_FACTOR } from '@/utils/marqueeCandidateTint';
import { supportAnswersPointer, SCENERY_DIM } from '@/features/scene/plates/plateInteractivity';
import {
  collectRaftBaseCirclesByModel,
  fromRaftModelKey,
  RAFT_UNASSIGNED_MODEL_KEY,
  raftFootprintSourceRefs,
  sameRaftFootprintSource,
  toRaftModelKey,
} from './Rafts/Crenelated/raftFootprintCircles';
import { collectModelPlateFootprint, type PlateFootprintSource } from './Rafts/Crenelated/geometry/modelPlateFootprint';
import { raftBandTopMm } from './Rafts/Crenelated/geometry/computeRaftFootprint';
import type { PolygonWithHoles } from './Rafts/Crenelated/geometry/polygonSet2d';
import { recomputeOn } from '@/utils/compilerControlFlow';

interface RaftProxyMeshLayerProps {
  activeModelId?: string | null;
  selectedModelIds?: string[];
  hoverModelId?: string | null;
  /** Models the marquee would take if the drag ended now. */
  marqueeCandidateModelIds?: readonly string[];
  modelFilterId?: string | null;
  excludeModelId?: string | null;
  excludeModelIds?: string[];
  ghostOpacity?: number;
  ghostRenderOrder?: number;
  onModelPointerSelect?: (modelId: string) => void;
  /** In Select mode, a pointer-down on a raft reports a potential model XY-drag
   *  start (model + screen coords). The scene owns the drag. */
  onModelPointerDragStart?: (modelId: string, clientX: number, clientY: number) => void;
  enablePointerSelection?: boolean;
  /**
   * Models on another bed. Their raft is drawn dimmed and answers no pointer — the same
   * rule the model and its supports follow, so a bed nobody is working on is one piece of
   * scenery rather than a dim model on a bright raft.
   */
  pointerSceneryModelIds?: ReadonlySet<string>;
  colorized?: boolean;
  hoverized?: boolean;
  navigationLodActive?: boolean;
  passive?: boolean;
  /** Models whose plate footprint the raft has to clear. */
  plateClearanceTargets?: readonly PlateFootprintSource[];
  /** False while the raft is visually culled (below-plate, hollowing, line view):
   *  hidden rafts must not answer the picker or the placement raycast either. */
  interactionEnabled?: boolean;
}

const EMPTY_PLATE_CLEARANCE_TARGETS: readonly PlateFootprintSource[] = Object.freeze([]);

/**
 * Give a raft proxy geometry a bounds tree.
 *
 * The accelerated raycast is installed globally (`src/utils/bvh.ts`), and a mesh
 * whose geometry has no bounds tree falls back to the plain per-triangle test —
 * which every pointer move pays once per visible raft: measured at ~7 ms per
 * move for 20 raft meshes of 5k triangles, and ~50 ms at 20k triangles, against
 * ~0.12 ms with a tree.
 */
function withBoundsTree<T extends THREE.BufferGeometry>(geometry: T): T {
  if (typeof geometry.computeBoundsTree === 'function') geometry.computeBoundsTree();
  return geometry;
}

type CachedRaftGeometry = {
  kind: 'solid' | 'line';
  bottomGeometry: THREE.BufferGeometry | null;
  wallGeometry: THREE.BufferGeometry | null;
};

type VisibleRaftEntry = {
  modelKey: string;
  modelId?: string;
  kind: 'solid' | 'line';
  bottomGeometry: THREE.BufferGeometry | null;
  wallGeometry: THREE.BufferGeometry | null;
  bottomColor: string;
  wallColor: string;
};

type ClearanceSourceRef = { geometry: unknown; transform: unknown };

function sameClearanceSources(
  a: readonly ClearanceSourceRef[],
  b: readonly ClearanceSourceRef[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (source, i) => source.geometry === b[i].geometry && source.transform === b[i].transform,
  );
}

type RaftProxyCacheEntry = {
  /** The collections the footprint read, so the cache invalidates on exactly those. */
  footprintSourceRefs: readonly unknown[];
  raftSignature: string;
  /** The model clearance sources the meshes were cut with, by element identity. */
  clearanceSources: readonly ClearanceSourceRef[];
  geometriesByModel: Map<string, CachedRaftGeometry>;
};

let raftProxyCache: RaftProxyCacheEntry | null = null;

/**
 * The raft proxy geometry of every model, rebuilt only when the footprint's collections,
 * the raft settings or the clearance sources change. The last build is shared across mounts.
 */
function raftProxyGeometries(
  supportState: SupportState,
  plateClearanceTargets: readonly PlateFootprintSource[],
  raftSignature: string,
  footprintSourceRefs: readonly unknown[],
): Map<string, CachedRaftGeometry> {
  if (
    raftProxyCache
    && sameRaftFootprintSource(raftProxyCache.footprintSourceRefs, footprintSourceRefs)
    && raftProxyCache.raftSignature === raftSignature
    && sameClearanceSources(raftProxyCache.clearanceSources, plateClearanceTargets)
  ) {
    return raftProxyCache.geometriesByModel;
  }

  const rootCirclesByModel = collectRaftBaseCirclesByModel(supportState, {
    fallbackModelKey: RAFT_UNASSIGNED_MODEL_KEY,
  });
  const next = new Map<string, CachedRaftGeometry>();

  for (const [modelKey, circles] of rootCirclesByModel.entries()) {
    if (circles.length === 0) continue;
    const modelRaft = getRaftSettingsForModel(fromModelKey(modelKey));
    if (modelRaft.bottomMode === 'off') continue;

    const modelClearance = clearanceFor(plateClearanceTargets, raftBandTopMm(modelRaft));

    if (modelRaft.bottomMode === 'solid') {
      const solid = buildSolidRaftPreviewMeshes({
        circles,
        raftSettings: modelRaft,
        baseColor: RAFT_BASE_COLOR,
        wallColor: RAFT_BASE_COLOR,
        clearance: modelClearance,
      });
      if (!solid) continue;

      next.set(modelKey, {
        kind: 'solid',
        bottomGeometry: withBoundsTree((solid.baseMesh.geometry as THREE.BufferGeometry).clone()),
        wallGeometry: solid.wallMesh
          ? withBoundsTree((solid.wallMesh.geometry as THREE.BufferGeometry).clone())
          : null,
      });

      disposeGeneratedMeshes([
        solid.baseMesh,
        ...(solid.wallMesh ? [solid.wallMesh] : []),
      ]);
    } else if (modelRaft.bottomMode === 'line') {
      const line = buildLineRaftPreviewMeshes({
        circles,
        raftSettings: modelRaft,
        beamColor: RAFT_BASE_COLOR,
        wallColor: RAFT_BASE_COLOR,
        clearance: modelClearance,
      });
      if (!line) continue;

      const mergedBottomGeometry = mergeGeometryParts([
        ...line.beamMeshes.map((mesh) => mesh.geometry as THREE.BufferGeometry),
        line.borderMesh ? (line.borderMesh.geometry as THREE.BufferGeometry) : null,
      ]);
      const bottomGeometry = mergedBottomGeometry ? withBoundsTree(mergedBottomGeometry) : null;

      const wallGeometry = line.wallMesh
        ? withBoundsTree((line.wallMesh.geometry as THREE.BufferGeometry).clone())
        : null;

      next.set(modelKey, {
        kind: 'line',
        bottomGeometry,
        wallGeometry,
      });

      disposeGeneratedMeshes([
        ...line.beamMeshes,
        line.borderMesh,
        line.wallMesh,
      ]);
    }
  }

  raftProxyCache = {
    footprintSourceRefs,
    raftSignature,
    clearanceSources: plateClearanceTargets.map((source) => ({
      geometry: source.geometry,
      transform: source.transform,
    })),
    geometriesByModel: next,
  };

  return next;
}

/**
 * The last clearances by bandTop, and the model footprints they were built from.
 *
 * Module-level, and keyed on the *elements* rather than the array, because a
 * re-render of a parent hands this component a fresh array of the same models.
 * Keyed on the array's identity the clearance was rebuilt on every model
 * selection, and with it every raft mesh, re-running the plate footprint's
 * Clipper offsets - ~130 ms of blocking work on a click, measured in a
 * production build. The elements are the models' own geometry and transform
 * objects, so they survive a new array.
 */
let clearanceCache: {
  sources: readonly ClearanceSourceRef[];
  byBandTop: Map<number, PolygonWithHoles[]>;
} | null = null;

function clearanceFor(
  sources: readonly ClearanceSourceRef[],
  bandTop: number,
): PolygonWithHoles[] {
  if (!clearanceCache || !sameClearanceSources(clearanceCache.sources, sources)) {
    clearanceCache = {
      sources: sources.map((source) => ({ geometry: source.geometry, transform: source.transform })),
      byBandTop: new Map(),
    };
  }
  const cached = clearanceCache.byBandTop.get(bandTop);
  if (cached) return cached;
  const value = collectModelPlateFootprint(sources as never, bandTop);
  clearanceCache.byBandTop.set(bandTop, value);
  return value;
}
const EMPTY_RAFT_MARQUEE_CANDIDATES: readonly string[] = Object.freeze([]);
const RAFT_BASE_COLOR = '#a3a3a3';
const SOLID_BOTTOM_TINT_COLOR = '#3b82f6';
const LINE_BOTTOM_TINT_COLOR = '#f97316';
const WALL_TINT_COLOR = '#22c55e';

function toModelKey(modelId?: string): string {
  return toRaftModelKey(modelId, RAFT_UNASSIGNED_MODEL_KEY);
}

function fromModelKey(modelKey: string): string | undefined {
  return fromRaftModelKey(modelKey, RAFT_UNASSIGNED_MODEL_KEY) ?? undefined;
}

function buildRaftSignature(raft: RaftSettings): string {
  return [
    raft.bottomMode,
    raft.wallEnabled ? 1 : 0,
    raft.thickness,
    raft.chamferAngle,
    raft.wallHeight,
    raft.wallThickness,
    raft.crenulationGapWidth,
    raft.crenulationSpacing,
    raft.lineWidthMm,
    raft.lineHeightMm,
  ].join('|');
}

function blendColor(baseHex: string, tintHex: string, strength: number): string {
  return new THREE.Color(baseHex).lerp(new THREE.Color(tintHex), strength).getStyle();
}

function mergeGeometryParts(parts: Array<THREE.BufferGeometry | null | undefined>): THREE.BufferGeometry | null {
  const valid = parts.filter((geometry): geometry is THREE.BufferGeometry => !!geometry);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0].clone();

  const clones = valid.map((geometry) => {
    const cloned = geometry.clone();
    const nonIndexed = cloned.index ? (cloned.toNonIndexed() ?? cloned) : cloned;
    if (nonIndexed !== cloned) cloned.dispose();

    if (!nonIndexed.getAttribute('normal')) {
      nonIndexed.computeVertexNormals();
    }

    // Keep only the attributes shared by every geometry so mergeGeometries
    // does not fail on mixed attribute layouts (e.g., uv present on some parts only).
    return nonIndexed;
  });

  const sharedAttributeNames = new Set<string>(Object.keys(clones[0].attributes));
  for (let i = 1; i < clones.length; i += 1) {
    const names = new Set<string>(Object.keys(clones[i].attributes));
    for (const name of Array.from(sharedAttributeNames)) {
      if (!names.has(name)) sharedAttributeNames.delete(name);
    }
  }

  if (!sharedAttributeNames.has('position')) {
    const fallback = clones[0];
    for (let i = 1; i < clones.length; i += 1) clones[i].dispose();
    return fallback;
  }

  for (const clone of clones) {
    const names = Object.keys(clone.attributes);
    for (const name of names) {
      if (!sharedAttributeNames.has(name)) {
        clone.deleteAttribute(name);
      }
    }
  }

  const merged = mergeGeometries(clones, false);

  if (merged) {
    for (const clone of clones) clone.dispose();
    return merged;
  }

  const fallback = clones[0];
  for (let i = 1; i < clones.length; i += 1) clones[i].dispose();
  return fallback;
}

function disposeGeneratedMeshes(meshes: Array<THREE.Mesh | null | undefined>) {
  const seenMaterials = new Set<THREE.Material>();

  for (const mesh of meshes) {
    if (!mesh) continue;
    mesh.geometry?.dispose?.();

    const material = mesh.material;
    if (Array.isArray(material)) {
      for (const item of material) {
        if (seenMaterials.has(item)) continue;
        seenMaterials.add(item);
        item.dispose();
      }
      continue;
    }

    if (!material || seenMaterials.has(material)) continue;
    seenMaterials.add(material);
    material.dispose();
  }
}

/** A raft colour taken down to scenery: the model, its supports and its raft dim together. */
function dimForScenery(color: string, scenery: boolean): string {
  return scenery ? new THREE.Color(color).multiplyScalar(SCENERY_DIM).getStyle() : color;
}

export function RaftProxyMeshLayer({
  activeModelId = null,
  selectedModelIds = [],
  hoverModelId = null,
  marqueeCandidateModelIds = EMPTY_RAFT_MARQUEE_CANDIDATES,
  modelFilterId = null,
  excludeModelId = null,
  excludeModelIds = [],
  ghostOpacity = 1,
  ghostRenderOrder = 0,
  onModelPointerSelect,
  onModelPointerDragStart,
  enablePointerSelection = true,
  pointerSceneryModelIds,
  colorized = true,
  hoverized = false,
  navigationLodActive = false,
  passive = false,
  plateClearanceTargets = EMPTY_PLATE_CLEARANCE_TARGETS,
  interactionEnabled = true,
}: RaftProxyMeshLayerProps) {
  const { hit } = usePicking();
  const supportState = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // The collections the footprint reads: the shared roots plus whichever types
  // carry their own inline root. The cache identity, so editing a type that puts
  // nothing on the raft does not rebuild the meshes.
  const footprintSourceRefs = React.useMemo(
    () => raftFootprintSourceRefs(supportState),
    [supportState],
  );
  const raftRevision = useSyncExternalStore(subscribeToRaftStore, getRaftStoreRevision, getRaftStoreRevision);

  const selectedModelIdSet = React.useMemo(() => new Set(selectedModelIds), [selectedModelIds]);
  const excludedModelIdSet = React.useMemo(
    () => new Set(excludeModelIds.filter((id): id is string => Boolean(id))),
    [excludeModelIds],
  );

  // The scene's two shared planes: stable identity and length, so a scrub moves
  // their constants without recompiling a material.
  const clippingPlanes = getSceneClipPlanes();

  const effectiveHoverModelId = passive ? null : hoverModelId;
  const marqueeCandidateModelIdSet = React.useMemo(
    () => new Set(passive ? [] : marqueeCandidateModelIds),
    [marqueeCandidateModelIds, passive],
  );

  const hasSelectedModels = selectedModelIdSet.size > 0;
  const raftSignature = React.useMemo(() => recomputeOn(raftRevision, () => {
    const globalSig = buildRaftSignature(getRaftSettings());
    const perModelSigs = Array.from(getAllPerModelRaftSettings().entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([modelId, settings]) => [modelId, buildRaftSignature(settings)] as const);
    return perModelSigs.length === 0
      ? globalSig
      : `${globalSig}::${JSON.stringify(perModelSigs)}`;
  }), [raftRevision]);

  const geometriesByModel = React.useMemo(
    () => recomputeOn(
      raftRevision,
      () => raftProxyGeometries(supportState, plateClearanceTargets, raftSignature, footprintSourceRefs),
    ),
    [plateClearanceTargets, raftRevision, raftSignature, supportState, footprintSourceRefs],
  );

  const visibleEntries = React.useMemo<VisibleRaftEntry[]>(() => {
    const entries: VisibleRaftEntry[] = [];

    const resolveTintStrength = (modelId: string | null) => {
      if (!modelId) return colorized ? (hoverized ? 0.5 : 1) : 0;
      if (!colorized) return 0;
      if (selectedModelIdSet.has(modelId)) return 1;
      // A model the marquee is about to take tints like a hovered one, but
      // lighter: model, supports and raft all light up together.
      if (marqueeCandidateModelIdSet.has(modelId)) return 0.5 * MARQUEE_CANDIDATE_TINT_FACTOR;
      if (effectiveHoverModelId) return modelId === effectiveHoverModelId ? 0.5 : 0;
      if (hasSelectedModels) return 0;
      return hoverized ? 0.5 : 1;
    };

    const pushIfVisible = (modelKey: string, geometry: CachedRaftGeometry | undefined) => {
      if (!geometry) return;
      const modelId = fromModelKey(modelKey);
      if (excludeModelId && modelId === excludeModelId) return;
      if (modelId && excludedModelIdSet.has(modelId)) return;

      const tintStrength = resolveTintStrength(modelId ?? null);
      const scenery = !supportAnswersPointer(modelId, pointerSceneryModelIds);
      const bottomTintColor = geometry.kind === 'line' ? LINE_BOTTOM_TINT_COLOR : SOLID_BOTTOM_TINT_COLOR;

      entries.push({
        modelKey,
        modelId,
        kind: geometry.kind,
        bottomGeometry: geometry.bottomGeometry,
        wallGeometry: geometry.wallGeometry,
        bottomColor: dimForScenery(blendColor(RAFT_BASE_COLOR, bottomTintColor, tintStrength), scenery),
        wallColor: dimForScenery(blendColor(RAFT_BASE_COLOR, WALL_TINT_COLOR, tintStrength), scenery),
      });
    };

    if (modelFilterId) {
      const modelKey = toModelKey(modelFilterId);
      pushIfVisible(modelKey, geometriesByModel.get(modelKey));
      return entries;
    }

    for (const [modelKey, geometry] of geometriesByModel.entries()) {
      pushIfVisible(modelKey, geometry);
    }

    return entries;
  }, [
    colorized,
    effectiveHoverModelId,
    excludeModelId,
    excludedModelIdSet,
    geometriesByModel,
    hasSelectedModels,
    hoverized,
    marqueeCandidateModelIdSet,
    modelFilterId,
    selectedModelIdSet,
    pointerSceneryModelIds,
  ]);

  const raftOpacity = Math.max(0.05, Math.min(1, ghostOpacity));
  const raftTransparent = raftOpacity < 0.999;
  const pointerEnabled = enablePointerSelection && interactionEnabled && !passive && !navigationLodActive;
  const raftRaycast = interactionEnabled ? undefined : () => null;

  const lastHoverModelRef = React.useRef<string | null>(null);
  const hoverClearRafRef = React.useRef<number | null>(null);

  const dispatchRaftHover = React.useCallback((modelId: string | null) => {
    if (typeof window === 'undefined') return;
    if (lastHoverModelRef.current === modelId) return;
    lastHoverModelRef.current = modelId;
    window.dispatchEvent(new CustomEvent('support-raft-model-pointer-hover', {
      detail: {
        modelId,
        category: 'raft',
      },
    }));
  }, []);

  const scheduleHoverClear = React.useCallback(() => {
    if (hoverClearRafRef.current !== null) return;

    hoverClearRafRef.current = requestAnimationFrame(() => {
      hoverClearRafRef.current = null;
      dispatchRaftHover(null);
    });
  }, [dispatchRaftHover]);

  React.useEffect(() => {
    return () => {
      if (hoverClearRafRef.current !== null) {
        cancelAnimationFrame(hoverClearRafRef.current);
        hoverClearRafRef.current = null;
      }
      if (lastHoverModelRef.current !== null) {
        lastHoverModelRef.current = null;
        dispatchRaftHover(null);
      }
    };
  }, [dispatchRaftHover]);

  React.useEffect(() => {
    if (pointerEnabled) return;
    if (hoverClearRafRef.current !== null) {
      cancelAnimationFrame(hoverClearRafRef.current);
      hoverClearRafRef.current = null;
    }
    if (lastHoverModelRef.current !== null) {
      lastHoverModelRef.current = null;
      dispatchRaftHover(null);
    }
  }, [dispatchRaftHover, pointerEnabled]);

  const handleClick = React.useCallback((event: any, modelId?: string) => {
    if (!pointerEnabled) return;
    if (!modelId || !onModelPointerSelect) return;

    // Don't select model if a gizmo handle is being interacted with
    if (hit.category === 'gizmo') return;

    event.stopPropagation();
    if (event.nativeEvent) {
      event.nativeEvent.stopPropagation();
      event.nativeEvent.stopImmediatePropagation?.();
    }

    onModelPointerSelect(modelId);
  }, [hit.category, onModelPointerSelect, pointerEnabled]);

  const handlePointerDown = React.useCallback((event: any, modelId?: string) => {
    if (!pointerEnabled || !onModelPointerDragStart) return;
    if (!modelId) return;
    if (hit.category === 'gizmo') return;
    const native = event.nativeEvent as PointerEvent | undefined;
    if (native?.ctrlKey || native?.metaKey || native?.shiftKey) return;
    if (event.button !== 0) return;
    onModelPointerDragStart(modelId, event.clientX, event.clientY);
  }, [hit.category, onModelPointerDragStart, pointerEnabled]);

  const handlePointerMove = React.useCallback((event: any, modelId?: string) => {
    if (!pointerEnabled) return;
    event.stopPropagation();

    if (hoverClearRafRef.current !== null) {
      cancelAnimationFrame(hoverClearRafRef.current);
      hoverClearRafRef.current = null;
    }
    dispatchRaftHover(modelId ?? null);
  }, [dispatchRaftHover, pointerEnabled]);

  const handlePointerOut = React.useCallback((event: any) => {
    if (!pointerEnabled) return;
    event.stopPropagation();
    scheduleHoverClear();
  }, [pointerEnabled, scheduleHoverClear]);

  if (visibleEntries.length === 0) {
    return null;
  }

  return (
    <group userData={{ dfPerfGroup: 'rafts' }}>
      {visibleEntries.map((entry) => {
        const entryPointerEnabled = pointerEnabled
          && supportAnswersPointer(entry.modelId, pointerSceneryModelIds);
        return (
        <group key={`raft-proxy:${entry.modelKey}`}>
          {entry.bottomGeometry && (
            <mesh
              geometry={entry.bottomGeometry}
              renderOrder={ghostRenderOrder}
              raycast={raftRaycast}
              onClick={entryPointerEnabled ? (event) => handleClick(event, entry.modelId) : undefined}
              onPointerDown={entryPointerEnabled && onModelPointerDragStart ? (event) => handlePointerDown(event, entry.modelId) : undefined}
              onPointerMove={entryPointerEnabled ? (event) => handlePointerMove(event, entry.modelId) : undefined}
              onPointerOut={entryPointerEnabled ? handlePointerOut : undefined}
            >
              <meshStandardMaterial
                color={entry.bottomColor}
                roughness={0.9}
                metalness={0.0}
                side={entry.kind === 'line' ? THREE.DoubleSide : THREE.FrontSide}
                transparent={raftTransparent}
                opacity={raftOpacity}
                depthWrite
                depthTest
                clippingPlanes={clippingPlanes ?? undefined}
              />
            </mesh>
          )}

          {entry.wallGeometry && (
            <mesh
              geometry={entry.wallGeometry}
              renderOrder={ghostRenderOrder}
              raycast={raftRaycast}
              onClick={entryPointerEnabled ? (event) => handleClick(event, entry.modelId) : undefined}
              onPointerDown={entryPointerEnabled && onModelPointerDragStart ? (event) => handlePointerDown(event, entry.modelId) : undefined}
              onPointerMove={entryPointerEnabled ? (event) => handlePointerMove(event, entry.modelId) : undefined}
              onPointerOut={entryPointerEnabled ? handlePointerOut : undefined}
            >
              <meshStandardMaterial
                color={entry.wallColor}
                roughness={0.9}
                metalness={0.0}
                transparent={raftTransparent}
                opacity={raftOpacity}
                depthWrite
                depthTest
                clippingPlanes={clippingPlanes ?? undefined}
              />
            </mesh>
          )}
        </group>
        );
      })}
    </group>
  );
}
