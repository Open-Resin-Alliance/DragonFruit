import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as THREE from 'three';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { subscribe as subscribeSupportState } from '@/supports/state';
import { getSettingsSnapshot, subscribeToSettings } from '@/supports/Settings/state';
import { effectiveOverhangSelfSupportAngleDeg } from '@/supports/autoSupport/settings';
import { withCleanupAsync } from '@/utils/compilerControlFlow';
import {
  buildIslandInstances,
  createVisualIdentityCache,
  EMPTY_ISLAND_INSTANCES,
  stabilizeIslandVisuals,
  VOXEL_DISC_RADIUS_FACTOR,
  type IslandVisual,
} from './islandInstances';
import { markerIdFor } from './islandPuckMarkers';
import {
  collectModelSupportTips,
  readCachedModelIslandScan,
  scanModelRawIslands,
  type MappedModelIslandScan,
} from './modelIslandScan';
import {
  aggregateMultiModelIslands,
  computeSlenderPaintTrianglesForModel,
  EMPTY_MULTI_MODEL_TABLE_STATS,
  evaluatePreparedModelLayer,
  prepareModelIslandLayer,
  type ModelIslandDisplaySettings,
  type ModelOverhangOverlayData,
  type PreparedModelIslandLayer,
} from './multiModelIslands';
import { islandScanCacheKey, subscribeIslandScan } from './scanCache';
import type { DetectedIsland, TipInfo } from './types';
import type { UseIslandsReturn } from './useIslands';

export type MultiModelIslandTarget = {
  id: string;
  name: string;
  sourcePath?: string | null;
  geometry: GeometryWithBounds;
  transform: { position: THREE.Vector3; rotation: THREE.Euler; scale: THREE.Vector3 };
  hasRaft: boolean;
};

export type MultiModelBatchScanStatus = {
  currentIndex: number;
  totalCount: number;
  modelName: string;
};

export interface UseMultiModelIslandsInput {
  enabled: boolean;
  targetModels: readonly MultiModelIslandTarget[];
  baseIslands: UseIslandsReturn;
  activeModelId: string | null;
  onActivateModelForIsland: (modelId: string) => void;
  plateZ?: number;
}

export interface UseMultiModelIslandsReturn {
  islands: UseIslandsReturn;
  overhangOverlayByModelId: ReadonlyMap<string, ModelOverhangOverlayData> | undefined;
  targetModelCount: number;
  scannedModelCount: number;
  selectedIslandModelName: string | null;
  batchScanStatus: MultiModelBatchScanStatus | null;
  cancelScan: (() => void) | undefined;
}

type StoredScanEntry = {
  cacheKey: string;
  scan: MappedModelIslandScan;
};

function tipListsEqual(a: readonly TipInfo[] | undefined, b: readonly TipInfo[]): boolean {
  if (!a) return b.length === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].diameterMm !== b[i].diameterMm
      || !a[i].pos.equals(b[i].pos)
    ) {
      return false;
    }
  }
  return true;
}

export function useMultiModelIslands({
  enabled,
  targetModels,
  baseIslands,
  activeModelId,
  onActivateModelForIsland,
  plateZ = 0,
}: UseMultiModelIslandsInput): UseMultiModelIslandsReturn {
  const autoSupportSettings = useSyncExternalStore(
    subscribeToSettings,
    () => getSettingsSnapshot().autoSupport,
    () => getSettingsSnapshot().autoSupport,
  );
  const overhangSelfSupportAngleDeg = effectiveOverhangSelfSupportAngleDeg(autoSupportSettings);

  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{
    done: number;
    total: number;
    phase?: string;
    phaseNumber?: number;
    phaseCount?: number;
  } | null>(null);
  const [batchScanStatus, setBatchScanStatus] = useState<MultiModelBatchScanStatus | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [cacheVersion, setCacheVersion] = useState(0);
  const [scansByModelId, setScansByModelId] = useState<Record<string, StoredScanEntry>>({});
  const [supportTipsByModelId, setSupportTipsByModelId] = useState<Record<string, TipInfo[]>>({});
  const [selectedMarkerId, setSelectedMarkerId] = useState<number | null>(null);

  const scanEpochRef = useRef(0);
  const cancelledRef = useRef(false);

  const {
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    minAreaMm2,
    areaPerSupport,
    consolidateVoxel,
    consolidationDistance,
    enableContourRegions,
    maxContourRegions,
    removeSupportedAreaClusters,
    scaleMarkersWithArea,
    showOverhangs,
    showVoxelOnly,
    showMinimaOnly,
    showIntersection,
    filterToggles,
  } = baseIslands;

  const targetModelKeys = useMemo(() => {
    if (!enabled) return [] as Array<{ model: MultiModelIslandTarget; cacheKey: string | null }>;
    return targetModels.map((model) => ({
      model,
      cacheKey: islandScanCacheKey({
        modelId: model.id,
        sourcePath: model.sourcePath,
        geometryUuid: model.geometry.geometry.uuid,
        transform: model.transform,
        settings: {
          layerHeightMm,
          pxMm,
          supportBufMm,
          connectivity,
          minimaK,
          minAreaMm2,
          hasRaft: model.hasRaft,
          overhangSelfSupportAngleDeg,
        },
      }),
    }));
  }, [
    enabled,
    targetModels,
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    minAreaMm2,
    overhangSelfSupportAngleDeg,
  ]);

  const targetIdsSignature = useMemo(
    () => (enabled ? targetModels.map((m) => m.id).join('|') : ''),
    [enabled, targetModels],
  );

  const cacheKeysSignature = useMemo(
    () => (enabled ? targetModelKeys.map((entry) => `${entry.model.id}:${entry.cacheKey ?? ''}`).join('|') : ''),
    [enabled, targetModelKeys],
  );

  useEffect(() => {
    if (!scanning) {
      setElapsedSec(0);
      return undefined;
    }
    const startedAt = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 250);
    return () => window.clearInterval(id);
  }, [scanning]);

  const elapsedLabel = useMemo(() => {
    const total = Math.max(0, elapsedSec);
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }, [elapsedSec]);

  useEffect(() => {
    if (!enabled) return undefined;
    const unsubs = targetModelKeys
      .map((entry) => entry.cacheKey)
      .filter((key): key is string => Boolean(key))
      .map((key) => subscribeIslandScan(key, () => setCacheVersion((v) => v + 1)));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [enabled, targetModelKeys]);

  useEffect(() => {
    if (!enabled) {
      setScansByModelId((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    setScansByModelId((prev) => {
      let changed = false;
      const next: Record<string, StoredScanEntry> = {};
      for (const { model, cacheKey } of targetModelKeys) {
        if (!cacheKey) continue;
        const existing = prev[model.id];
        if (existing && existing.cacheKey === cacheKey) {
          next[model.id] = existing;
          continue;
        }
        const hydrated = readCachedModelIslandScan({
          model,
          layerHeightMm,
          pxMm,
          supportBufMm,
          connectivity,
          minimaK,
          minAreaMm2,
          hasRaft: model.hasRaft,
          overhangSelfSupportAngleDeg,
        });
        if (hydrated.scan) {
          next[model.id] = { cacheKey, scan: hydrated.scan };
          changed = true;
        }
      }
      if (!changed) {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (prevKeys.length === nextKeys.length && prevKeys.every((k) => prev[k] === next[k])) {
          return prev;
        }
      }
      return next;
    });
  }, [
    enabled,
    targetModelKeys,
    cacheKeysSignature,
    cacheVersion,
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    minAreaMm2,
    overhangSelfSupportAngleDeg,
  ]);

  useEffect(() => {
    if (!enabled) {
      setSupportTipsByModelId((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return undefined;
    }
    const updateTips = () => {
      setSupportTipsByModelId((prev) => {
        let changed = false;
        const next: Record<string, TipInfo[]> = {};
        for (const model of targetModels) {
          const tips = collectModelSupportTips(model.id);
          if (tipListsEqual(prev[model.id], tips)) {
            next[model.id] = prev[model.id] ?? tips;
          } else {
            next[model.id] = tips;
            changed = true;
          }
        }
        if (!changed && Object.keys(prev).length === targetModels.length) {
          return prev;
        }
        return next;
      });
    };
    updateTips();
    return subscribeSupportState(updateTips);
  }, [enabled, targetModels, targetIdsSignature]);

  useEffect(() => {
    setSelectedMarkerId(null);
  }, [enabled, targetIdsSignature]);

  useEffect(() => {
    if (enabled) return;
    scanEpochRef.current += 1;
    cancelledRef.current = true;
    setScanning(false);
    setBatchScanStatus(null);
    setScanProgress(null);
  }, [enabled]);

  const preparedLayers = useMemo<PreparedModelIslandLayer[]>(() => {
    if (!enabled) return [];
    const layers: PreparedModelIslandLayer[] = [];
    let nextMarkerId = 1;
    for (const { model, cacheKey } of targetModelKeys) {
      const entry = scansByModelId[model.id];
      if (!entry || !cacheKey || entry.cacheKey !== cacheKey) continue;
      const prepared = prepareModelIslandLayer(
        model.id,
        entry.scan,
        {
          layerHeightMm,
          pxMm,
          minAreaMm2,
          consolidateVoxel,
          consolidationDistance,
          enableContourRegions,
          maxContourRegions,
          showOverhangs,
        },
        nextMarkerId,
      );
      nextMarkerId = prepared.nextMarkerId;
      layers.push(prepared);
    }
    return layers;
  }, [
    enabled,
    targetModelKeys,
    scansByModelId,
    layerHeightMm,
    pxMm,
    minAreaMm2,
    consolidateVoxel,
    consolidationDistance,
    enableContourRegions,
    maxContourRegions,
    showOverhangs,
  ]);

  const showSlenderOverlay = Boolean(autoSupportSettings.debugSlenderProtrusionOverlay);
  const slenderByModelId = useMemo<ReadonlyMap<string, Uint32Array>>(() => {
    const map = new Map<string, Uint32Array>();
    if (!enabled || !showSlenderOverlay) return map;
    const modelById = new Map(targetModels.map((m) => [m.id, m] as const));
    for (const layer of preparedLayers) {
      const model = modelById.get(layer.modelId);
      if (!model) continue;
      const tris = computeSlenderPaintTrianglesForModel(
        model.geometry.geometry,
        model.transform,
        layer.subVolumeBranches,
        overhangSelfSupportAngleDeg,
      );
      if (tris.length > 0) {
        map.set(layer.modelId, tris);
      }
    }
    return map;
  }, [enabled, showSlenderOverlay, targetModels, preparedLayers, overhangSelfSupportAngleDeg]);

  const displaySettings = useMemo<ModelIslandDisplaySettings>(() => ({
    layerHeightMm,
    pxMm,
    minAreaMm2,
    areaPerSupport,
    plateZ,
    consolidateVoxel,
    consolidationDistance,
    enableContourRegions,
    maxContourRegions,
    removeSupportedAreaClusters,
    scaleMarkersWithArea,
    showOverhangs,
    showVoxelOnly,
    showMinimaOnly,
    showIntersection,
    filterToggles,
    autoSupportSettings,
  }), [
    layerHeightMm,
    pxMm,
    minAreaMm2,
    areaPerSupport,
    plateZ,
    consolidateVoxel,
    consolidationDistance,
    enableContourRegions,
    maxContourRegions,
    removeSupportedAreaClusters,
    scaleMarkersWithArea,
    showOverhangs,
    showVoxelOnly,
    showMinimaOnly,
    showIntersection,
    filterToggles,
    autoSupportSettings,
  ]);

  const aggregated = useMemo(() => {
    if (!enabled || preparedLayers.length === 0) {
      return {
        orderedIslands: [] as DetectedIsland[],
        filteredIslands: [] as DetectedIsland[],
        structuralIslands: [] as DetectedIsland[],
        islandVisuals: [] as IslandVisual[],
        islandMarkers: [],
        byMarkerId: new Map<number, DetectedIsland>(),
        modelIdByMarkerId: new Map<number, string>(),
        tableStats: EMPTY_MULTI_MODEL_TABLE_STATS,
        overhangOverlayByModelId: new Map<string, ModelOverhangOverlayData>(),
      };
    }
    const evaluated = preparedLayers.map((layer) =>
      evaluatePreparedModelLayer(layer, supportTipsByModelId[layer.modelId] ?? [], displaySettings),
    );
    return aggregateMultiModelIslands(evaluated, slenderByModelId);
  }, [enabled, preparedLayers, supportTipsByModelId, displaySettings, slenderByModelId]);

  const [visualIdentityCache] = useState(createVisualIdentityCache);
  const stableIslandVisuals = useMemo<readonly IslandVisual[]>(
    () => stabilizeIslandVisuals(visualIdentityCache, aggregated.islandVisuals),
    [visualIdentityCache, aggregated.islandVisuals],
  );

  const islandInstances = useMemo(
    () => (enabled
      ? (stableIslandVisuals.length > 0
        ? buildIslandInstances(stableIslandVisuals, pxMm * VOXEL_DISC_RADIUS_FACTOR, layerHeightMm)
        : EMPTY_ISLAND_INSTANCES)
      : baseIslands.islandInstances),
    [enabled, stableIslandVisuals, pxMm, layerHeightMm, baseIslands.islandInstances],
  );

  const cancelScan = useCallback(() => {
    cancelledRef.current = true;
    scanEpochRef.current += 1;
    setScanning(false);
    setBatchScanStatus(null);
    setScanProgress(null);
  }, []);

  const onRunScan = useCallback(async () => {
    if (!enabled || targetModelKeys.length === 0) return;

    const unscanned = targetModelKeys.filter(({ model, cacheKey }) => {
      if (!cacheKey) return false;
      const entry = scansByModelId[model.id];
      if (entry && entry.cacheKey === cacheKey) return false;
      const cached = readCachedModelIslandScan({
        model,
        layerHeightMm,
        pxMm,
        supportBufMm,
        connectivity,
        minimaK,
        minAreaMm2,
        hasRaft: model.hasRaft,
        overhangSelfSupportAngleDeg,
      });
      return !cached.scan;
    });

    const forceRescan = unscanned.length === 0;
    const queue = forceRescan ? targetModelKeys : unscanned;
    if (queue.length === 0) return;

    const epoch = ++scanEpochRef.current;
    cancelledRef.current = false;
    setScanning(true);
    setScanProgress(null);
    setBatchScanStatus({
      currentIndex: 1,
      totalCount: queue.length,
      modelName: queue[0].model.name,
    });

    await withCleanupAsync(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (scanEpochRef.current !== epoch || cancelledRef.current) return;

      for (let i = 0; i < queue.length; i++) {
        if (scanEpochRef.current !== epoch || cancelledRef.current) return;
        const { model, cacheKey } = queue[i];
        setBatchScanStatus({
          currentIndex: i + 1,
          totalCount: queue.length,
          modelName: model.name,
        });
        setScanProgress(null);

        const scan = await scanModelRawIslands({
          model,
          layerHeightMm,
          pxMm,
          supportBufMm,
          connectivity,
          minimaK,
          minAreaMm2,
          hasRaft: model.hasRaft,
          overhangSelfSupportAngleDeg,
          forceRescan,
          onProgress: (progress) => {
            if (scanEpochRef.current !== epoch || cancelledRef.current) return;
            setScanProgress(progress);
          },
          isCancelled: () => scanEpochRef.current !== epoch || cancelledRef.current,
        });

        if (scanEpochRef.current !== epoch || cancelledRef.current) return;
        if (scan && cacheKey) {
          setScansByModelId((prev) => ({
            ...prev,
            [model.id]: { cacheKey, scan },
          }));
        }
      }
    }, () => {
      if (scanEpochRef.current === epoch) {
        setScanning(false);
        setBatchScanStatus(null);
        setScanProgress(null);
      }
    });
  }, [
    enabled,
    targetModelKeys,
    scansByModelId,
    layerHeightMm,
    pxMm,
    supportBufMm,
    connectivity,
    minimaK,
    minAreaMm2,
    overhangSelfSupportAngleDeg,
  ]);

  const selectMarker = useCallback((value: number | null | ((prev: number | null) => number | null)) => {
    const resolved = typeof value === 'function' ? value(selectedMarkerId) : value;
    setSelectedMarkerId(resolved);
    if (resolved === null) return;
    const ownerModelId = aggregated.modelIdByMarkerId.get(resolved);
    if (ownerModelId && ownerModelId !== activeModelId) {
      onActivateModelForIsland(ownerModelId);
    }
  }, [selectedMarkerId, aggregated.modelIdByMarkerId, activeModelId, onActivateModelForIsland]);

  const selectNext = useCallback(() => {
    const ordered = aggregated.orderedIslands;
    if (ordered.length === 0) return;
    const currentIndex = ordered.findIndex((i) => markerIdFor(i) === selectedMarkerId);
    if (currentIndex === -1) {
      selectMarker(markerIdFor(ordered[0]));
    } else {
      const nextIndex = (currentIndex + 1) % ordered.length;
      selectMarker(markerIdFor(ordered[nextIndex]));
    }
  }, [aggregated.orderedIslands, selectedMarkerId, selectMarker]);

  const selectPrev = useCallback(() => {
    const ordered = aggregated.orderedIslands;
    if (ordered.length === 0) return;
    const currentIndex = ordered.findIndex((i) => markerIdFor(i) === selectedMarkerId);
    if (currentIndex === -1) {
      selectMarker(markerIdFor(ordered[ordered.length - 1]));
    } else {
      const prevIndex = (currentIndex - 1 + ordered.length) % ordered.length;
      selectMarker(markerIdFor(ordered[prevIndex]));
    }
  }, [aggregated.orderedIslands, selectedMarkerId, selectMarker]);

  useEffect(() => {
    if (!enabled) return undefined;
    const handleKeyDown = (e: CustomEvent) => {
      const activeElement = document.activeElement;
      if (activeElement) {
        const tagName = activeElement.tagName.toLowerCase();
        if (
          tagName === 'input'
          || tagName === 'textarea'
          || activeElement.hasAttribute('contenteditable')
          || activeElement.getAttribute('contenteditable') === 'true'
        ) {
          return;
        }
      }

      const key = e.detail.key;
      if (key === 'n' || key === 'N') {
        selectNext();
      } else if (key === 'b' || key === 'B') {
        selectPrev();
      }
    };

    window.addEventListener('app-hotkey-keydown', handleKeyDown as EventListener);
    return () => {
      window.removeEventListener('app-hotkey-keydown', handleKeyDown as EventListener);
    };
  }, [enabled, selectNext, selectPrev]);

  const clear = useCallback(() => {
    setScansByModelId({});
    setSelectedMarkerId(null);
  }, []);

  const scannedModelCount = useMemo(() => {
    if (!enabled) return baseIslands.hasScanned ? 1 : 0;
    let count = 0;
    for (const { model, cacheKey } of targetModelKeys) {
      const entry = scansByModelId[model.id];
      if (entry && cacheKey && entry.cacheKey === cacheKey) count++;
    }
    return count;
  }, [enabled, baseIslands.hasScanned, targetModelKeys, scansByModelId]);

  const selectedIslandModelName = useMemo(() => {
    if (!enabled || selectedMarkerId === null) return null;
    const ownerModelId = aggregated.modelIdByMarkerId.get(selectedMarkerId);
    if (!ownerModelId) return null;
    return targetModels.find((m) => m.id === ownerModelId)?.name ?? null;
  }, [enabled, selectedMarkerId, aggregated.modelIdByMarkerId, targetModels]);

  const mergedIslands = useMemo<UseIslandsReturn>(() => {
    if (!enabled) return baseIslands;
    return {
      ...baseIslands,
      scanning,
      scanKind: scanning ? 'manual' : null,
      hasScanned: scannedModelCount > 0,
      scanProgress,
      elapsedLabel,
      filteredIslands: aggregated.filteredIslands,
      orderedIslands: aggregated.orderedIslands,
      structuralIslands: aggregated.structuralIslands,
      islandMarkers: aggregated.islandMarkers,
      islandInstances,
      byMarkerId: aggregated.byMarkerId,
      tableStats: aggregated.tableStats,
      selectedMarkerId,
      setSelectedMarkerId: selectMarker,
      selectNext,
      selectPrev,
      onRunScan,
      clear,
    };
  }, [
    enabled,
    baseIslands,
    scanning,
    scannedModelCount,
    scanProgress,
    elapsedLabel,
    aggregated,
    islandInstances,
    selectedMarkerId,
    selectMarker,
    selectNext,
    selectPrev,
    onRunScan,
    clear,
  ]);

  return {
    islands: mergedIslands,
    overhangOverlayByModelId: enabled ? aggregated.overhangOverlayByModelId : undefined,
    targetModelCount: enabled ? targetModels.length : (activeModelId ? 1 : 0),
    scannedModelCount,
    selectedIslandModelName,
    batchScanStatus: enabled ? batchScanStatus : null,
    cancelScan: enabled && scanning ? cancelScan : undefined,
  };
}
