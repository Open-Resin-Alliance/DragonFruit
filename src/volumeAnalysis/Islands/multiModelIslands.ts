import * as THREE from 'three';
import type { IslandMarker } from '@/volumeAnalysis/IslandScan/islandOverlayLogic';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { selectIslandsForPlacement, type AutoSupportSettings } from '@/supports/autoSupport/settings';
import { extractSlenderProtrusionPaintTriangles } from '@/supports/autoSupport/slenderStabilizer';
import { annotateAndCountSupports, buildIslandContactGrid, type IslandGridEntry } from './contactGrid';
import { applyFilter, DEFAULT_FILTER_TOGGLES, isIslandEffectivelySupported, type IslandFilterOptions, type IslandFilterToggles } from './filtering';
import { classifyIntersection } from './intersection';
import { encodeIslandVisualType, SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET, type IslandVisual } from './islandInstances';
import { buildIslandPucks } from './islandPuckMarkers';
import type { MappedModelIslandScan } from './modelIslandScan';
import type { SpatialHashGrid2D } from './spatialHashGrid2D';
import { OVERHANG_FOOTPRINT_PX_MM, type DetectedIsland, type SubVolumeBranch, type TipInfo } from './types';
import {
  consolidateVoxelIslands,
  determineContourThreshold,
  filterVoxelIslandsByMinArea,
  mergeOverhangResults,
  resolveVoxelVisualType,
  selectSpacedSubApexes,
  sortIslandsByBaseZ,
} from './useIslands';

export interface ModelIslandDisplaySettings {
  layerHeightMm: number;
  pxMm: number;
  minAreaMm2: number;
  areaPerSupport: number;
  plateZ: number;
  consolidateVoxel: boolean;
  consolidationDistance: number;
  enableContourRegions: boolean;
  maxContourRegions: number;
  removeSupportedAreaClusters: boolean;
  scaleMarkersWithArea: boolean;
  showOverhangs: boolean;
  showVoxelOnly: boolean;
  showMinimaOnly: boolean;
  showIntersection: boolean;
  filterToggles: IslandFilterToggles;
  autoSupportSettings: AutoSupportSettings;
}

export interface PreparedModelIslandLayer {
  modelId: string;
  allIslands: DetectedIsland[];
  overhangIslands: DetectedIsland[];
  islandContactGrid: SpatialHashGrid2D<IslandGridEntry>;
  overhangContactGrid: SpatialHashGrid2D<IslandGridEntry> | null;
  contouredIds: ReadonlySet<string>;
  structuralMergedIslands: DetectedIsland[] | null;
  structuralContactGrid: SpatialHashGrid2D<IslandGridEntry> | null;
  toppleCoverage: boolean;
  dragTotalMm3: number;
  subVolumeBranches: SubVolumeBranch[] | undefined;
  nextMarkerId: number;
}

export interface ModelOverhangOverlayData {
  regions: DetectedIsland[];
  toppleCoverage: boolean;
  dragTotalMm3: number;
  slenderPaintTriangleIds?: Uint32Array;
}

export interface MultiModelTableStats {
  voxelTotal: number;
  voxelUnsupported: number;
  geomTotal: number;
  geomUnsupported: number;
  coincidentTotal: number;
  coincidentUnsupported: number;
  allTotal: number;
  allUnsupported: number;
  overhangTotal: number;
  overhangUnsupported: number;
}

export interface EvaluatedModelIslandLayer {
  modelId: string;
  tableStats: MultiModelTableStats;
  filteredIslands: DetectedIsland[];
  orderedIslands: DetectedIsland[];
  structuralIslands: DetectedIsland[];
  footprintVisuals: IslandVisual[];
  pinVisuals: IslandVisual[];
  byMarkerId: Map<number, DetectedIsland>;
  overhangIslands: DetectedIsland[];
  toppleCoverage: boolean;
  dragTotalMm3: number;
}

export interface AggregatedMultiModelIslands {
  orderedIslands: DetectedIsland[];
  filteredIslands: DetectedIsland[];
  structuralIslands: DetectedIsland[];
  islandVisuals: IslandVisual[];
  islandMarkers: IslandMarker[];
  byMarkerId: Map<number, DetectedIsland>;
  modelIdByMarkerId: Map<number, string>;
  tableStats: MultiModelTableStats;
  overhangOverlayByModelId: Map<string, ModelOverhangOverlayData>;
}

export const EMPTY_MULTI_MODEL_TABLE_STATS: MultiModelTableStats = {
  voxelTotal: 0,
  voxelUnsupported: 0,
  geomTotal: 0,
  geomUnsupported: 0,
  coincidentTotal: 0,
  coincidentUnsupported: 0,
  allTotal: 0,
  allUnsupported: 0,
  overhangTotal: 0,
  overhangUnsupported: 0,
};

/** Exact upper limit for IEEE-754 float32 integer equality in `IslandInstancesOverlay`. */
const FLOAT32_MAX_EXACT_INT = 16_777_215;

export function prepareModelIslandLayer(
  modelId: string,
  scan: MappedModelIslandScan,
  settings: Pick<
    ModelIslandDisplaySettings,
    | 'layerHeightMm'
    | 'pxMm'
    | 'minAreaMm2'
    | 'consolidateVoxel'
    | 'consolidationDistance'
    | 'enableContourRegions'
    | 'maxContourRegions'
    | 'showOverhangs'
  >,
  markerIdStart: number,
): PreparedModelIslandLayer {
  const {
    layerHeightMm,
    pxMm,
    minAreaMm2,
    consolidateVoxel,
    consolidationDistance,
    enableContourRegions,
    maxContourRegions,
    showOverhangs,
  } = settings;

  const areaFilteredVoxelIslands = filterVoxelIslandsByMinArea(scan.voxel, minAreaMm2);
  const proposedConsolidated = consolidateVoxel
    ? consolidateVoxelIslands(areaFilteredVoxelIslands, consolidationDistance, pxMm, layerHeightMm)
    : areaFilteredVoxelIslands;

  const zBandMm = Math.max(2 * layerHeightMm, 0.10);
  const proposedClassified = classifyIntersection(proposedConsolidated, scan.minima, {
    xyToleranceMm: 0.5,
    zBandMm,
  });

  const contouredIds = enableContourRegions
    ? determineContourThreshold(proposedClassified.islands, pxMm, maxContourRegions)
    : new Set<string>();

  const finalVoxelIslands: DetectedIsland[] = [];
  for (const island of proposedConsolidated) {
    const isContoured = contouredIds.has(island.id);
    if (island.members && island.members.length > 1 && !isContoured) {
      finalVoxelIslands.push(...island.members);
    } else {
      finalVoxelIslands.push(island);
    }
  }

  const classifiedResult = classifyIntersection(finalVoxelIslands, scan.minima, {
    xyToleranceMm: 0.5,
    zBandMm,
  });

  const mergedResult = mergeOverhangResults(classifiedResult, scan.overhang, {
    voxelPxMm: pxMm,
    layerHeightMm,
    overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
  });

  const displayResult = showOverhangs ? mergedResult : classifiedResult;
  let nextId = Math.max(1, Math.floor(markerIdStart));
  const allIslands = displayResult.islands.map((island) => {
    const markerId = nextId <= FLOAT32_MAX_EXACT_INT ? nextId++ : nextId;
    return {
      ...island,
      modelId,
      markerId,
    };
  });

  const overhangIslands = scan.overhang.map((island) => ({
    ...island,
    modelId,
  }));

  const islandContactGrid = buildIslandContactGrid(allIslands);
  const overhangContactGrid = !showOverhangs && overhangIslands.length > 0
    ? buildIslandContactGrid(overhangIslands)
    : null;

  let structuralMergedIslands: DetectedIsland[] | null = null;
  let structuralContactGrid: SpatialHashGrid2D<IslandGridEntry> | null = null;
  if (consolidateVoxel || !showOverhangs) {
    const rawClassified = consolidateVoxel
      ? classifyIntersection(areaFilteredVoxelIslands, scan.minima, { xyToleranceMm: 0.5, zBandMm })
      : classifiedResult;
    structuralMergedIslands = mergeOverhangResults(rawClassified, overhangIslands, {
      voxelPxMm: pxMm,
      layerHeightMm,
      overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
    }).islands.map((island) => ({
      ...island,
      modelId,
    }));
    structuralContactGrid = buildIslandContactGrid(structuralMergedIslands);
  }

  return {
    modelId,
    allIslands,
    overhangIslands,
    islandContactGrid,
    overhangContactGrid,
    contouredIds,
    structuralMergedIslands,
    structuralContactGrid,
    toppleCoverage: scan.toppleCoverage,
    dragTotalMm3: scan.dragTotalMm3,
    subVolumeBranches: scan.subVolumeBranches,
    nextMarkerId: nextId,
  };
}

export function evaluatePreparedModelLayer(
  prepared: PreparedModelIslandLayer,
  supportTips: TipInfo[],
  settings: ModelIslandDisplaySettings,
): EvaluatedModelIslandLayer {
  const {
    layerHeightMm,
    areaPerSupport,
    plateZ,
    consolidateVoxel,
    removeSupportedAreaClusters,
    scaleMarkersWithArea,
    showOverhangs,
    showVoxelOnly,
    showMinimaOnly,
    showIntersection,
    filterToggles,
    autoSupportSettings,
  } = settings;

  const annotatedIslands = annotateAndCountSupports(
    prepared.allIslands,
    prepared.islandContactGrid,
    supportTips,
    plateZ,
    areaPerSupport,
    layerHeightMm,
  );

  const voxelItems = annotatedIslands.filter((i) => i.class === 'voxelOnly' && i.source === 'voxel');
  const voxelTotal = voxelItems.length;
  const voxelUnsupported = voxelItems.filter((i) => !i.grounded && !isIslandEffectivelySupported(i)).length;

  const geomItems = annotatedIslands.filter((i) => i.class === 'minimaOnly' && i.source === 'minima');
  const geomTotal = geomItems.length;
  const geomUnsupported = geomItems.filter((i) => !i.grounded && !isIslandEffectivelySupported(i)).length;

  const coincidentItems = annotatedIslands.filter((i) => i.class === 'intersection' && i.source === 'voxel');
  const coincidentTotal = coincidentItems.length;
  const coincidentUnsupported = coincidentItems.filter((i) => !i.grounded && !isIslandEffectivelySupported(i)).length;

  const overhangAnnotated = showOverhangs
    ? annotatedIslands.filter((i) => i.source === 'overhang')
    : prepared.overhangContactGrid
      ? annotateAndCountSupports(
          prepared.overhangIslands,
          prepared.overhangContactGrid,
          supportTips,
          plateZ,
          areaPerSupport,
          layerHeightMm,
        )
      : [];
  const overhangTotal = overhangAnnotated.length;
  const overhangUnsupported = overhangAnnotated.filter((i) => !i.grounded && !isIslandEffectivelySupported(i)).length;

  const tableStats: MultiModelTableStats = {
    voxelTotal,
    voxelUnsupported,
    geomTotal,
    geomUnsupported,
    coincidentTotal,
    coincidentUnsupported,
    allTotal: voxelTotal + geomTotal + coincidentTotal,
    allUnsupported: voxelUnsupported + geomUnsupported + coincidentUnsupported,
    overhangTotal,
    overhangUnsupported,
  };

  const filterOptions: IslandFilterOptions = {
    contouredIds: prepared.contouredIds,
    consolidateVoxel,
    removeSupportedAreaClusters,
  };

  const filteredIslands = applyFilter(
    annotatedIslands.map((i) => ({ ...i })),
    filterToggles,
    filterOptions,
  );

  const displayedIslands = filteredIslands.filter((island) => {
    if (island.source === 'overhang') return false;
    if (island.class === 'voxelOnly' && island.source === 'voxel') {
      return showVoxelOnly;
    }
    if (island.class === 'minimaOnly' && island.source === 'minima') {
      return showMinimaOnly;
    }
    if (island.class === 'intersection') {
      return showIntersection && island.source === 'voxel';
    }
    return false;
  });

  const orderedIslands = sortIslandsByBaseZ(displayedIslands);

  const voxelOnlyPucks = buildIslandPucks(
    showVoxelOnly
      ? filteredIslands.filter((i) => i.source === 'voxel' && i.class === 'voxelOnly')
      : [],
  );
  const minimaOnlyPucks = buildIslandPucks(
    showMinimaOnly
      ? filteredIslands.filter((i) => i.source === 'minima' && i.class === 'minimaOnly')
      : [],
  );
  const intersectionPucks = buildIslandPucks(
    showIntersection
      ? filteredIslands.filter((i) => i.source === 'voxel' && i.class === 'intersection')
      : [],
  );

  const byMarkerId = new Map<number, DetectedIsland>();
  for (const [id, island] of voxelOnlyPucks.byMarkerId) byMarkerId.set(id, island);
  for (const [id, island] of minimaOnlyPucks.byMarkerId) byMarkerId.set(id, island);
  for (const [id, island] of intersectionPucks.byMarkerId) byMarkerId.set(id, island);

  const { suppressed } = selectIslandsForPlacement(filteredIslands, autoSupportSettings);
  const stageBSuppressedIds = new Set<string>();
  for (const entry of suppressed) {
    const isl = entry.island;
    if (isl.isDetached || isl.startIsland || isIslandEffectivelySupported(isl)) continue;
    stageBSuppressedIds.add(isl.id);
  }

  const consolidatedTint = consolidateVoxel && Boolean(autoSupportSettings.debugConsolidatedIslandTint);
  const footprintVisuals: IslandVisual[] = [];
  const pinVisuals: IslandVisual[] = [];

  for (const m of voxelOnlyPucks.markers) {
    const island = voxelOnlyPucks.byMarkerId.get(m.id);
    const area = island?.areaMm2 ?? 0;
    const radius = scaleMarkersWithArea && area > 0 ? Math.max(0.1, Math.sqrt(area / Math.PI)) : 0.1;
    const isPolicySuppressed = Boolean(island && stageBSuppressedIds.has(island.id));

    footprintVisuals.push({
      markerId: m.id,
      modelId: prepared.modelId,
      type: encodeIslandVisualType(resolveVoxelVisualType(island, consolidatedTint, prepared.contouredIds), isPolicySuppressed),
      centerX: m.centerX,
      centerY: m.centerY,
      baseZ: m.baseZ,
      radius,
      footprint: island?.contactVoxels ?? null,
    });
  }

  for (const m of minimaOnlyPucks.markers) {
    const island = minimaOnlyPucks.byMarkerId.get(m.id);
    const isPolicySuppressed = Boolean(island && stageBSuppressedIds.has(island.id));

    pinVisuals.push({
      markerId: m.id,
      modelId: prepared.modelId,
      type: encodeIslandVisualType(1, isPolicySuppressed),
      centerX: m.centerX,
      centerY: m.centerY,
      baseZ: m.baseZ,
      radius: 0.1,
      footprint: null,
    });
  }

  for (const m of intersectionPucks.markers) {
    const island = intersectionPucks.byMarkerId.get(m.id);
    const area = island?.areaMm2 ?? 0;
    const radius = scaleMarkersWithArea && area > 0 ? Math.max(0.1, Math.sqrt(area / Math.PI)) : 0.1;
    const isPolicySuppressed = Boolean(island && stageBSuppressedIds.has(island.id));

    if (showVoxelOnly) {
      footprintVisuals.push({
        markerId: m.id,
        modelId: prepared.modelId,
        type: encodeIslandVisualType(resolveVoxelVisualType(island, consolidatedTint, prepared.contouredIds), isPolicySuppressed),
        centerX: m.centerX,
        centerY: m.centerY,
        baseZ: m.baseZ,
        radius,
        footprint: island?.contactVoxels ?? null,
      });
    }

    pinVisuals.push({
      markerId: m.id,
      modelId: prepared.modelId,
      type: encodeIslandVisualType(2, isPolicySuppressed),
      centerX: m.centerX,
      centerY: m.centerY,
      baseZ: m.baseZ,
      radius: 0.1,
      footprint: null,
    });

    if (island?.subApexes?.length && (consolidateVoxel || prepared.contouredIds.has(island.id) || area >= 0.06)) {
      const spacedSubApexes = selectSpacedSubApexes(
        { x: m.centerX, y: m.centerY, z: m.baseZ },
        island.subApexes,
        0.8,
      );
      for (const ap of spacedSubApexes) {
        pinVisuals.push({
          markerId: m.id,
          modelId: prepared.modelId,
          type: encodeIslandVisualType(2, isPolicySuppressed),
          centerX: ap.x,
          centerY: ap.y,
          baseZ: ap.z,
          radius: 0.1,
          footprint: null,
        });
      }
    }
  }

  const structuralAnnotated = prepared.structuralMergedIslands && prepared.structuralContactGrid
    ? annotateAndCountSupports(
        prepared.structuralMergedIslands,
        prepared.structuralContactGrid,
        supportTips,
        plateZ,
        areaPerSupport,
        layerHeightMm,
      )
    : annotatedIslands;
  const structuralIslands = applyFilter(
    structuralAnnotated.map((i) => ({ ...i })),
    DEFAULT_FILTER_TOGGLES,
  );

  return {
    modelId: prepared.modelId,
    tableStats,
    filteredIslands,
    orderedIslands,
    structuralIslands,
    footprintVisuals,
    pinVisuals,
    byMarkerId,
    overhangIslands: prepared.overhangIslands,
    toppleCoverage: prepared.toppleCoverage,
    dragTotalMm3: prepared.dragTotalMm3,
  };
}

export function aggregateMultiModelIslands(
  modelResults: readonly EvaluatedModelIslandLayer[],
  slenderByModelId?: ReadonlyMap<string, Uint32Array>,
): AggregatedMultiModelIslands {
  const orderedIslands: DetectedIsland[] = [];
  const filteredIslands: DetectedIsland[] = [];
  const structuralIslands: DetectedIsland[] = [];
  const allFootprints: IslandVisual[] = [];
  const allPins: IslandVisual[] = [];
  const byMarkerId = new Map<number, DetectedIsland>();
  const modelIdByMarkerId = new Map<number, string>();
  const overhangOverlayByModelId = new Map<string, ModelOverhangOverlayData>();
  const tableStats: MultiModelTableStats = { ...EMPTY_MULTI_MODEL_TABLE_STATS };

  for (const res of modelResults) {
    orderedIslands.push(...res.orderedIslands);
    filteredIslands.push(...res.filteredIslands);
    structuralIslands.push(...res.structuralIslands);
    allFootprints.push(...res.footprintVisuals);
    allPins.push(...res.pinVisuals);

    tableStats.voxelTotal += res.tableStats.voxelTotal;
    tableStats.voxelUnsupported += res.tableStats.voxelUnsupported;
    tableStats.geomTotal += res.tableStats.geomTotal;
    tableStats.geomUnsupported += res.tableStats.geomUnsupported;
    tableStats.coincidentTotal += res.tableStats.coincidentTotal;
    tableStats.coincidentUnsupported += res.tableStats.coincidentUnsupported;
    tableStats.allTotal += res.tableStats.allTotal;
    tableStats.allUnsupported += res.tableStats.allUnsupported;
    tableStats.overhangTotal += res.tableStats.overhangTotal;
    tableStats.overhangUnsupported += res.tableStats.overhangUnsupported;

    for (const [markerId, island] of res.byMarkerId) {
      byMarkerId.set(markerId, island);
      modelIdByMarkerId.set(markerId, res.modelId);
    }

    const slenderPaintTriangleIds = slenderByModelId?.get(res.modelId);
    if (res.overhangIslands.length > 0 || (slenderPaintTriangleIds && slenderPaintTriangleIds.length > 0)) {
      overhangOverlayByModelId.set(res.modelId, {
        regions: res.overhangIslands,
        toppleCoverage: res.toppleCoverage,
        dragTotalMm3: res.dragTotalMm3,
        ...(slenderPaintTriangleIds && slenderPaintTriangleIds.length > 0
          ? { slenderPaintTriangleIds }
          : {}),
      });
    }
  }

  const islandVisuals = [...allFootprints, ...allPins];
  const seen = new Set<number>();
  const islandMarkers: IslandMarker[] = [];
  for (const v of islandVisuals) {
    if (seen.has(v.markerId)) continue;
    seen.add(v.markerId);
    islandMarkers.push({
      id: v.markerId,
      islandId: v.markerId,
      modelId: v.modelId,
      type: v.type >= SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET
        ? v.type - SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET
        : v.type,
      centerX: v.centerX,
      centerY: v.centerY,
      baseZ: v.baseZ,
      pixelCount: 1,
      radius: v.radius,
    });
  }

  return {
    orderedIslands,
    filteredIslands,
    structuralIslands,
    islandVisuals,
    islandMarkers,
    byMarkerId,
    modelIdByMarkerId,
    tableStats,
    overhangOverlayByModelId,
  };
}

export function computeSlenderPaintTrianglesForModel(
  geometry: THREE.BufferGeometry,
  transform: { position: THREE.Vector3; rotation: THREE.Euler; scale: THREE.Vector3 },
  subVolumeBranches: SubVolumeBranch[] | undefined,
  selfSupportAngleDeg: number,
): Uint32Array {
  if (!subVolumeBranches || subVolumeBranches.length === 0) {
    return new Uint32Array(0);
  }
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!posAttr || posAttr.count < 3) return new Uint32Array(0);
  const bb = geometry.boundingBox ?? new THREE.Box3().setFromBufferAttribute(posAttr);
  const center = bb.getCenter(new THREE.Vector3());
  const posedMatrix = new THREE.Matrix4()
    .compose(
      transform.position.clone(),
      quaternionFromGlobalEuler(transform.rotation),
      transform.scale.clone(),
    )
    .multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z));
  const posedMesh = new THREE.Mesh(geometry);
  posedMesh.matrixAutoUpdate = false;
  posedMesh.matrix.copy(posedMatrix);
  posedMesh.matrixWorld.copy(posedMatrix);
  return extractSlenderProtrusionPaintTriangles(posedMesh, subVolumeBranches, {
    selfSupportAngleDeg,
  });
}
