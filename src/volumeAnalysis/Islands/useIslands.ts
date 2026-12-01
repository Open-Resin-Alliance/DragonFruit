import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import * as THREE from 'three';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { CONSERVATIVE_P_SIGMA } from '@/supports/autoSupport/poseStability';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { detectVoxelIslands, type VoxelDetectParams } from './detect';
import { contactEndpointsFor, SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import {
  annotateFilterFlags,
  applyFilter,
  DEFAULT_FILTER_TOGGLES,
  type IslandFilterToggles,
} from './filtering';
import { clusterWalkOrder } from './ordering';
import { buildIslandPucks, markerIdFor } from './islandPuckMarkers';
import { buildIslandInstances, VOXEL_DISC_RADIUS_FACTOR, type IslandVisual } from './islandInstances';
import type { IslandMarker } from '@/volumeAnalysis/IslandScan/islandOverlayLogic';
import { scanMeshMinima } from './meshMinima';
import { type DetectedIsland, type TipInfo, type OverhangRegion, type OverhangScan, type PoseStabilityWire, type Vec3Loop, SUPPORTED_RADIUS_MM } from './types';
import { classifyIntersection } from './intersection';
import { getSnapshot } from '@/supports/state';
import { getSettings } from '@/supports/Settings/state';
import { SpatialHashGrid2D, cellKey } from './spatialHashGrid2D';
import { attemptAsync, withCleanup, withCleanupAsync } from '@/utils/compilerControlFlow';
import {
  type VoxelFootprint,
  VoxelFootprintBuilder,
  concatFootprints,
  footprintX,
  footprintY,
  isEmptyFootprint,
} from './voxelFootprint';
import { dropNativeMeshes, putNativeSoup, withNativeSoup } from '@/utils/nativeMeshStore';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';

/** Self-support angle for mesh-normal overhang detection (surfaces flatter
 *  than this from horizontal get supports). Tunable per resin later. */
const OVERHANG_SELF_SUPPORT_ANGLE_DEG = 45;
/** Resolution of the projected-footprint masks emitted by the classifier. */
const OVERHANG_FOOTPRINT_PX_MM = 0.25;

/**
 * Merge overhang regions into the classified island set. The slice-growth
 * detector and the mesh-normal classifier flag the same underside surface (a
 * floating model's whole bottom layer is "unsupported" per the growth rule),
 * so voxel islands substantially covered by an overhang region are dropped in
 * favor of the surface-accurate region. Overhang regions without a voxel
 * counterpart (e.g. lettering ledges below the growth buffer) are appended.
 */
/** Does this scan's pose need anti-topple contact? The same rule the placement
 *  asks (`needsToppleCoverage`), reduced to the wire shape the scan returns, so
 *  the overlay can show what will actually be covered rather than everything
 *  that was classified. */
export function scanNeedsCoverage(stability: PoseStabilityWire | null | undefined): boolean {
  if (!stability) return true;
  return stability.adhesionRatio < CONSERVATIVE_P_SIGMA;
}

export function mergeOverhangRegions(
  classified: DetectedIsland[],
  overhang: DetectedIsland[],
): DetectedIsland[] {
  if (overhang.length === 0) return classified;
  const covered = new Set<string>();
  for (const v of classified) {
    if (v.source !== 'voxel') continue;
    for (const o of overhang) {
      if (overhangCoversVoxel(o, v)) {
        covered.add(v.id);
        break;
      }
    }
  }
  const remaining = covered.size === 0
    ? classified
    : classified.filter((v) => !covered.has(v.id));
  return [...remaining, ...overhang];
}

/**
 * Map a Rust overhang region to a unified DetectedIsland (source 'overhang').
 * Contact = the footprint pixel with the lowest real surface Z, so the
 * coordinate lies ON the mesh even for sloped/concave regions (a bbox-centre
 * XY paired with region.minZ floats mid-air there). contactVoxels come from
 * the footprint mask so the density grid stage can do containment tests
 * against the exact region shape.
 */
export function overhangRegionToIsland(region: OverhangRegion, i: number): DetectedIsland {
  const { width, height, originX, originY, pxMm, data, surfaceZ } = region.footprint;
  const contactVoxels = new VoxelFootprintBuilder(Math.min(width * height, 4096), true);
  let bestIdx = -1;
  let bestZ = Infinity;
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const idx = row * width + col;
      if (data[idx]) {
        const x = originX + (col + 0.5) * pxMm;
        const y = originY + (row + 0.5) * pxMm;
        const z = surfaceZ[idx];
        contactVoxels.push(x, y, z);
        if (Number.isFinite(z) && z < bestZ) {
          bestZ = z;
          bestIdx = idx;
        }
      }
    }
  }
  // Lowest sampled surface pixel; falls back to the mask centre at
  // region.minZ if the mask or its surface samples are unusable.
  const contactX = bestIdx >= 0 ? originX + ((bestIdx % width) + 0.5) * pxMm : originX + (width * pxMm) / 2;
  const contactY = bestIdx >= 0 ? originY + (Math.floor(bestIdx / width) + 0.5) * pxMm : originY + (height * pxMm) / 2;
  const contactZ = bestIdx >= 0 ? bestZ : region.minZ;
  return {
    id: `o${i}`,
    source: 'overhang' as const,
    contact: new THREE.Vector3(contactX, contactY, contactZ),
    baseZ: contactZ,
    areaMm2: region.projectedAreaMm2,
    overhangAngleDeg: region.angleDeg,
    surfaceAreaMm2: region.areaMm2,
    maxZ: region.maxZ,
    dragMomentMm3: region.dragMomentMm3,
    dragDirDeg: region.dragDirDeg,
    steepFlat: region.steepFlat,
    triangleIds: region.triangleIds,
    surfaceNormal: { x: region.normal[0], y: region.normal[1], z: region.normal[2] },
    contactVoxels: contactVoxels.build(),
    perimeterLoops: region.perimeterLoops,
  };
}

/**
 * True when a voxel island's contact sits inside an overhang region's
 * projected footprint and their areas are comparable — the same physical
 * surface detected by both detectors.
 */
function overhangCoversVoxel(region: DetectedIsland, voxel: DetectedIsland): boolean {
  const vox = region.contactVoxels;
  if (isEmptyFootprint(vox) || !vox) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < vox.count; i++) {
    const px = footprintX(vox, i);
    const py = footprintY(vox, i);
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const cx = voxel.contact.x;
  const cy = voxel.contact.y;
  if (cx < minX || cx > maxX || cy < minY || cy > maxY) return false;
  const regionArea = region.areaMm2 ?? 0;
  const voxelArea = voxel.areaMm2 ?? 0;
  if (regionArea <= 0) return false;
  const ratio = voxelArea / regionArea;
  return ratio >= 0.5 && ratio <= 2.0;
}

/**
 * Page-scope state hook for the unified Islands panel (PoC). Tab-agnostic and
 * free of any `src/supports/*` coupling — support-tip positions are injected.
 *
 * SWITCH-BACK NOTE (Analysis-tab reintegration): this is a fresh, mm-space,
 * true-world replacement for `IslandScan/useIslandManager`. If the Analysis tab
 * returns and you reunify, the field map is:
 *   scanning / scanProgress  ↔ useIslandManager.scanning / scanProgress
 *   onRunVoxelScan()         ↔ useIslandManager.onRunIslandScan / onRunNativeIslandScan
 *   pxMm / supportBufMm      ↔ useIslandManager.pxMm / supportBufMm
 *   voxelIslands             ↔ useIslandManager.scanData.islands
 *                              (here: *contact-region* islands in world mm, not the flooded body)
 * KEY DIFFERENCE: the legacy hook scans in a centred frame and offsets the
 * visual via getScanVisualPosition(); THIS hook emits true world-space markers,
 * so its IslandOverlay layers are mounted with NO transform (identity group).
 */

export interface UseIslandsInput {
  geom: GeometryWithBounds | null;
  transform: { position: THREE.Vector3; rotation: THREE.Euler; scale: THREE.Vector3 };
  layerHeightMm: number;
  /** Injected existing support-tip world positions (no src/supports coupling here). */
  supportTips: THREE.Vector3[];
  /** Build-plate plane Z (world mm). */
  plateZ?: number;
  /** File path of the loaded model. */
  sourcePath?: string | null;
  /** True when the print gets a raft under it. The stability report then
   *  measures the contact as the model's XY shadow rather than its own contact
   *  band: the raft is what actually holds the part, and a band on a domed
   *  bottom is a cap whose centre wanders with the tilt. */
  hasRaft?: boolean;
  /** Active mode / tab. */
  activeTab?: string;
}

export type UseIslandsReturn = ReturnType<typeof useIslands>;

/**
 * Times a derived computation and reports the slow ones to the app log.
 *
 * The scan phases are instrumented in `detect.ts`, but the stretch *after* the
 * scan — the memo cascade that turns raw islands into markers — was invisible,
 * and measurement puts the peak memory and a good fifteen seconds of frozen UI
 * right there. Only slow computations are reported, so the log stays readable.
 */
function timed<T>(label: string, compute: () => T): T {
  const startedAt = performance.now();
  const result = compute();
  const elapsedMs = performance.now() - startedAt;
  if (elapsedMs >= SLOW_STEP_MS) {
    void reportSlowStep(label, elapsedMs);
  }
  return result;
}

/** Below this a step is not worth a log line. */
const SLOW_STEP_MS = 150;

async function reportSlowStep(label: string, elapsedMs: number): Promise<void> {
  const message = `[Islands] step=${label} ms=${Math.round(elapsedMs)}`;
  console.log(message);
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  try {
    const { info } = await import('@tauri-apps/plugin-log');
    await info(message);
  } catch {
    // Console line stands.
  }
}

export function useIslands({ geom, transform, layerHeightMm, supportTips, plateZ = 0, sourcePath, activeTab, hasRaft = false }: UseIslandsInput) {
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number; phase?: string; phaseNumber?: number; phaseCount?: number } | null>(null);
  const [voxelIslands, setVoxelIslands] = useState<DetectedIsland[]>([]);
  const [minimaIslands, setMinimaIslands] = useState<DetectedIsland[]>([]);
  const [overhangIslands, setOverhangIslands] = useState<DetectedIsland[]>([]);
  /** Whether this scan's pose needs anti-topple contact. The overlay uses it to
   *  show what will be covered, not everything that was classified. */
  const [toppleCoverage, setToppleCoverage] = useState(true);
  /** The pose's total drag moment, so the overlay can weigh a patch's share of
   *  it exactly as the placement does. */
  const [dragTotalMm3, setDragTotalMm3] = useState(0);
  
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!scanning) {
      setElapsedSec(0);
      return;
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

  // (Part C) intersection classification across voxel + minima.

  // Active settings states used in calculations
  const [pxMm, setPxMm] = useState(0.05);
  const [supportBufMm, setSupportBufMm] = useState(0.25);
  const [connectivity, setConnectivity] = useState<4 | 8>(4);
  const [consolidateVoxel, setConsolidateVoxel] = useState<boolean>(false);
  const [consolidationDistance, setConsolidationDistance] = useState<number>(0.2);
  const [reduceIntersection, setReduceIntersection] = useState<boolean>(false);
  const [intersectionThreshold, setIntersectionThreshold] = useState<number>(0.5);
  const [showOverhangs, setShowOverhangs] = useState<boolean>(true);
  const [scaleMarkersWithArea, setScaleMarkersWithArea] = useState<boolean>(true);
  const [enableContourRegions, setEnableContourRegions] = useState<boolean>(true);
  const [maxContourRegions, setMaxContourRegions] = useState<number>(20);
  const [removeSupportedAreaClusters, setRemoveSupportedAreaClusters] = useState<boolean>(false);
  const [areaPerSupport, setAreaPerSupport] = useState<number>(4.0);
  const [minAreaMm2, setMinAreaMm2] = useState<number>(0.02);
  const [minimaK, setMinimaK] = useState<number>(2);

  // Draft settings states bound to UI inputs
  const [draftPxMm, setDraftPxMm] = useState(0.05);
  const [draftSupportBufMm, setDraftSupportBufMm] = useState(0.25);
  const [draftConnectivity, setDraftConnectivity] = useState<4 | 8>(4);
  const [draftConsolidateVoxel, setDraftConsolidateVoxel] = useState<boolean>(false);
  const [draftConsolidationDistance, setDraftConsolidationDistance] = useState<number>(0.2);
  const [draftReduceIntersection, setDraftReduceIntersection] = useState<boolean>(false);
  const [draftIntersectionThreshold, setDraftIntersectionThreshold] = useState<number>(0.5);
  const [draftScaleMarkersWithArea, setDraftScaleMarkersWithArea] = useState<boolean>(true);
  const [draftEnableContourRegions, setDraftEnableContourRegions] = useState<boolean>(true);
  const [draftMaxContourRegions, setDraftMaxContourRegions] = useState<number>(20);
  const [draftRemoveSupportedAreaClusters, setDraftRemoveSupportedAreaClusters] = useState<boolean>(false);
  const [draftAreaPerSupport, setDraftAreaPerSupport] = useState<number>(4.0);
  const [draftMinAreaMm2, setDraftMinAreaMm2] = useState<number>(0.02);
  const [draftMinimaK, setDraftMinimaK] = useState<number>(2);

  const [applyingSettings, setApplyingSettings] = useState(false);

  // Filter toggles — default ON ⇒ supported/grounded islands hidden (and skipped by ←/→).
  const [filterToggles, setFilterToggles] = useState<IslandFilterToggles>(DEFAULT_FILTER_TOGGLES);

  // Overlay visibility (blue voxel + green minima; Part C adds red intersection / exclusions).
  const [showVoxelOnly, setShowVoxelOnly] = useState(true);
  const [showMinimaOnly, setShowMinimaOnly] = useState(true);
  const [showIntersection, setShowIntersection] = useState(true);
  // Display-only: gates the expert layer toggles in the panel. Immediate,
  // like the overlay visibility above — not a draft setting, nothing to apply.
  const [advancedMode, setAdvancedMode] = useState<boolean>(false);

  const [selectedMarkerId, setSelectedMarkerId] = useState<number | null>(null);

  // Bumped on every geom/transform change; an in-flight scan captures the
  // epoch and discards its results if the model changed while it ran — a
  // superseded scan must not commit the old model's islands.
  const scanEpochRef = useRef(0);

  /**
   * Build TRUE world-space (build-plate Z-up) triangle-soup positions + bbox.
   * Replicates StlMesh's placement — group(transform) ∘ translate(-bboxCenter) —
   * so islands land exactly where the model renders. Inlined (not imported from
   * useIslandManager) to keep this hook self-contained / portable.
   */
  const prepareWorldGeom = useCallback((): { positions: Float32Array; bbox: THREE.Box3 } | null => {
    if (!geom) return null;
    const g = geom.geometry.clone();
    return withCleanup(() => {
      const bb = g.boundingBox ?? new THREE.Box3().setFromBufferAttribute(g.getAttribute('position') as THREE.BufferAttribute);
      const center = bb.getCenter(new THREE.Vector3());
      g.translate(-center.x, -center.y, -center.z);
      const matrix = new THREE.Matrix4().compose(
        transform.position.clone(),
        quaternionFromGlobalEuler(transform.rotation),
        transform.scale.clone(),
      );
      g.applyMatrix4(matrix);
      const soup = g.index ? g.toNonIndexed() : g;
      return withCleanup(() => {
        soup.computeBoundingBox();
        const positions = (soup.getAttribute('position').array as Float32Array).slice();
        const bbox = soup.boundingBox!.clone();
        return { positions, bbox };
      }, () => {
        if (soup !== g) {
          soup.dispose();
        }
      });
    }, () => {
      g.dispose();
    });
  }, [geom, transform]);

  // World-space transform signature for the scan cache. Island coordinates are
  // world-space, so a cached scan is only valid for the transform it was made
  // under; rotating/repositioning the model must invalidate it.
  const transformKey = [
    transform.position.x, transform.position.y, transform.position.z,
    transform.rotation.x, transform.rotation.y, transform.rotation.z,
    transform.scale.x, transform.scale.y, transform.scale.z,
  ].map((v) => v.toFixed(3)).join(',');
  const cacheKey = sourcePath ? `${sourcePath}|${transformKey}` : null;



  /**
   * Run BOTH detectors on the same world-space positions (one shared transform →
   * one frame → directly comparable for Part C). Voxel uses the scanline worker
   * pool; minima is a single Rust IPC call. A minima failure (e.g. non-Tauri
   * context) is non-fatal — voxel results still stand.
   */
  const onRunScan = useCallback(async () => {
    setScanning(true);
    // Clear any progress left by a previous model's scan — the modal must
    // not show the old "layer X of Y" until this scan reports its own.
    setScanProgress(null);
    const epoch = scanEpochRef.current;
    // Yield immediately so React can flush the "scanning" state and show
    // the progress modal before we start expensive synchronous work.
    await new Promise((resolve) => setTimeout(resolve, 0));
    let usedSideload = false;
    let mappedOverhangs: DetectedIsland[] = [];

    // Overhang classification (mesh-normal) — independent of the slice path.
    // Catches shallow slopes the growth detector can't see (rotated-cube
    // undersides, 11°–45° surfaces). Non-fatal if the command is unavailable
    // (plain-browser context).
    if (sourcePath && geom) {
      let tauri: TauriCoreModule | null = null;
      let overhangMeshId: string | null = null;
      const sideload = await withCleanupAsync(() => attemptAsync(async (): Promise<'exit' | undefined> => {
        const core = await loadTauriCore();
        if (!core) throw new Error('the Tauri runtime is not available');
        tauri = core;
        const { invoke, listen } = core;

        if (!geom.geometry.boundingBox) {
          geom.geometry.computeBoundingBox();
        }
        const bb = geom.geometry.boundingBox!;
        const center = bb.getCenter(new THREE.Vector3());

        const matrix = new THREE.Matrix4().compose(
          transform.position.clone(),
          quaternionFromGlobalEuler(transform.rotation),
          transform.scale.clone(),
        );

        const matrixElements = Array.from(matrix.elements);
        const centerCoords = [center.x, center.y, center.z];

        // Overhang is classified on the exact soup the overlay draws, so its
        // triangle ids index `geom.geometry`. Storing it also keeps the mesh
        // off the JSON path: the command reads raw f32 bytes.
        let world: { positions: Float32Array; bbox: THREE.Box3 } | null = null;
        try {
          world = prepareWorldGeom();
        } catch (err) {
          console.warn('[Islands] world soup prep failed; overhang will use the file mesh', err);
        }
        if (world) {
          overhangMeshId = await putNativeSoup(core, world.positions);
        }

        // The combined Rust scan emits phase progress — wire it into the
        // progress modal so the bar moves immediately (the overhang pass runs
        // inside the same command; no TS geometry round trip up front).
        const unlisten = await listen<{ done: number; total: number }>(
          'island-scan-progress',
          (e) => {
            if (scanEpochRef.current !== epoch) return;
            setScanProgress({ done: e.payload.done, total: e.payload.total });
          },
        );

        if (scanEpochRef.current !== epoch) return 'exit';
        setScanProgress({ done: 0, total: 100 });

        console.log(`[Islands] Sideloading combined island scan from path: ${sourcePath}`);
        const combined = await invoke<{
          voxelIslands: Array<{
            id: string;
            contact: { x: number; y: number; z: number };
            baseZ: number;
            areaMm2?: number;
            layerSpan: [number, number];
            contactVoxels?: number[];
          }>;
          minimaIslands: Array<{
            position: { x: number; y: number; z: number };
            vertexIndex?: number;
            seedTriangleId?: number;
          }>;
          overhangIslands: OverhangRegion[];
          stability?: PoseStabilityWire | null;
        }>(
          'scan_islands_from_path',
          {
            filePath: sourcePath,
            matrix: matrixElements,
            center: centerCoords,
            layerHeightMm,
            pxMm,
            supportBufferMm: supportBufMm,
            connectivity,
            k: minimaK,
            // Overhang classification runs inside the combined command on the
            // already-loaded mesh (the self-support angle is a user knob).
            overhangSelfSupportAngleDeg: getSettings().autoSupport?.overhangSelfSupportAngleDeg
              ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG,
            overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
            overhangMeshId,
            hasRaft,
          },
        ).finally(() => unlisten());

        // The model may have been deleted/replaced while the command ran —
        // discard results that belong to a superseded scan.
        if (scanEpochRef.current !== epoch) return 'exit';

        const voxelMapped: DetectedIsland[] = combined.voxelIslands
          .filter((v) => (v.areaMm2 ?? 0) >= minAreaMm2)
          .map((v) => ({
            id: v.id,
            source: 'voxel',
            contact: new THREE.Vector3(v.contact.x, v.contact.y, v.contact.z),
            baseZ: v.baseZ,
            areaMm2: v.areaMm2,
            layerSpan: v.layerSpan,
            contactVoxels: v.contactVoxels && v.contactVoxels.length >= 2
              ? { xy: new Float32Array(v.contactVoxels), z: null, count: v.contactVoxels.length / 2 }
              : undefined,
          }));
        setVoxelIslands(voxelMapped);

        const minimaMapped: DetectedIsland[] = combined.minimaIslands.map((m, i) => ({
          id: `m${i}`,
          source: 'minima',
          contact: new THREE.Vector3(m.position.x, m.position.y, m.position.z),
          baseZ: m.position.z,
          vertexIndex: m.vertexIndex,
          seedTriangleId: m.seedTriangleId,
        }));
        setMinimaIslands(minimaMapped);

        // The command classified overhang on the stored soup, so the ids
        // index exactly what the overlay draws; the stability report came
        // back with the same pass. Nothing else to re-run here.
        setToppleCoverage(scanNeedsCoverage(combined.stability));
        setDragTotalMm3(combined.stability?.dragMomentMm3 ?? 0);
        mappedOverhangs = (combined.overhangIslands ?? []).map(overhangRegionToIsland);
        setOverhangIslands(mappedOverhangs);

        // Cache the scan results for this model + transform
        if (cacheKey) {
          scanCacheRef.current.set(cacheKey, { voxel: voxelMapped, minima: minimaMapped, overhang: mappedOverhangs });
        }

        usedSideload = true;
      }), () => {
        // The scan consumes its overhang soup; this only drops one it never reached.
        if (tauri && overhangMeshId) {
          void dropNativeMeshes(tauri, [overhangMeshId]).catch(() => undefined);
        }
      });
      if (!sideload.ok) {
        const err = sideload.error;
        console.warn('[Islands] Sideloaded Rust scan failed, falling back to client-side...', err);
      } else if (sideload.value === 'exit') {
        return;
      }
    }

    if (!usedSideload) {
      // Mesh prep can throw on a stale/disposed geometry (model deleted or
      // replaced mid-scan). It sits outside the scan's try/finally, so an
      // uncaught throw would strand `scanning` true and freeze the
      // auto-support busy chain. Guard it and cancel cleanly.
      let world: { positions: Float32Array; bbox: THREE.Box3 } | null = null;
      try {
        world = prepareWorldGeom();
      } catch (err) {
        console.warn('[Islands] mesh prep failed; cancelling scan', err);
      }
      if (!world) {
        setScanning(false);
        return;
      }

      // A pathless model (VOXL) has no file for the combined path, but the
      // rendered soup is exactly what that command needs. Run the whole native
      // scan here first: voxel islands, minima and overhang in one pass, with
      // no JSON geometry and no second mesh weld.
      const stagedScan = await attemptAsync(async (): Promise<'exit' | undefined> => {
        const tauri = await loadTauriCore();
        if (!tauri) throw new Error('the Tauri runtime is not available');
        const { invoke, listen } = tauri;
        const unlisten = await listen<{ done: number; total: number }>(
          'island-scan-progress',
          (e) => {
            if (scanEpochRef.current !== epoch) return;
            setScanProgress({ done: e.payload.done, total: e.payload.total });
          },
        );
        const combined = await withNativeSoup(tauri, world.positions, (meshId) => invoke<{
          voxelIslands: Array<{
            id: string;
            contact: { x: number; y: number; z: number };
            baseZ: number;
            areaMm2?: number;
            layerSpan: [number, number];
            contactVoxels?: number[];
          }>;
          minimaIslands: Array<{
            position: { x: number; y: number; z: number };
            vertexIndex?: number;
            seedTriangleId?: number;
          }>;
          overhangIslands: OverhangRegion[];
          stability?: PoseStabilityWire | null;
        }>('scan_islands_staged', {
          meshId,
          layerHeightMm,
          pxMm,
          supportBufferMm: supportBufMm,
          connectivity,
          k: minimaK,
          overhangSelfSupportAngleDeg: getSettings().autoSupport?.overhangSelfSupportAngleDeg
            ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG,
          overhangPxMm: OVERHANG_FOOTPRINT_PX_MM,
          hasRaft,
        })).finally(() => unlisten());
        if (scanEpochRef.current !== epoch) return 'exit';

        const voxelMapped: DetectedIsland[] = combined.voxelIslands
          .filter((v) => (v.areaMm2 ?? 0) >= minAreaMm2)
          .map((v) => ({
            id: v.id,
            source: 'voxel',
            contact: new THREE.Vector3(v.contact.x, v.contact.y, v.contact.z),
            baseZ: v.baseZ,
            areaMm2: v.areaMm2,
            layerSpan: v.layerSpan,
            contactVoxels: v.contactVoxels && v.contactVoxels.length >= 2
              ? { xy: new Float32Array(v.contactVoxels), z: null, count: v.contactVoxels.length / 2 }
              : undefined,
          }));
        const minimaMapped: DetectedIsland[] = combined.minimaIslands.map((m, i) => ({
          id: `m${i}`,
          source: 'minima',
          contact: new THREE.Vector3(m.position.x, m.position.y, m.position.z),
          baseZ: m.position.z,
          vertexIndex: m.vertexIndex,
          seedTriangleId: m.seedTriangleId,
        }));
        const overhangs = (combined.overhangIslands ?? []).map(overhangRegionToIsland);
        setVoxelIslands(voxelMapped);
        setMinimaIslands(minimaMapped);
        setToppleCoverage(scanNeedsCoverage(combined.stability));
        setDragTotalMm3(combined.stability?.dragMomentMm3 ?? 0);
        setOverhangIslands(overhangs);
        if (cacheKey) {
          scanCacheRef.current.set(cacheKey, { voxel: voxelMapped, minima: minimaMapped, overhang: overhangs });
        }
        setScanning(false);
        return 'exit';
      });
      if (!stagedScan.ok) {
        const err = stagedScan.error;
        console.warn('[Islands] staged native scan failed; using client-side detectors', err);
      } else if (stagedScan.value === 'exit') {
        return;
      }

      // Last resort: the client-side detectors. Overhang still goes through
      // the binary stored-soup command below; only voxel/minima are JS here.
      const overhangScan = await attemptAsync(async (): Promise<'exit' | undefined> => {
        const tauri = await loadTauriCore();
        if (!tauri) throw new Error('the Tauri runtime is not available');
        const scan = await withNativeSoup(tauri, world.positions, (meshId) => tauri.invoke<OverhangScan>('scan_overhangs_staged', {
          meshId,
          selfSupportAngleDeg: getSettings().autoSupport?.overhangSelfSupportAngleDeg
            ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG,
          pxMm: OVERHANG_FOOTPRINT_PX_MM,
          label: sourcePath ?? null,
          hasRaft,
        }));
        if (scanEpochRef.current !== epoch) return 'exit';
        setToppleCoverage(scanNeedsCoverage(scan.stability));
        setDragTotalMm3(scan.stability?.dragMomentMm3 ?? 0);
        mappedOverhangs = scan.regions.map(overhangRegionToIsland);
        setOverhangIslands(mappedOverhangs);
      });
      if (!overhangScan.ok) {
        const err = overhangScan.error;
        console.warn('[Islands] overhang scan failed (non-fatal)', err);
        setOverhangIslands([]);
      } else if (overhangScan.value === 'exit') {
        return;
      }

      if (scanEpochRef.current !== epoch) return;
      setScanProgress({
        done: 0,
        total: Math.max(1, Math.ceil((world.bbox.max.z - world.bbox.min.z) / layerHeightMm)),
      });
      await withCleanupAsync(async () => {
        const params: VoxelDetectParams = {
          pxMm,
          supportBufferMm: supportBufMm,
          connectivity,
          minAreaMm2,
        };
        const voxel = await detectVoxelIslands(
          world,
          layerHeightMm,
          params,
          (done, total, phase, phaseNumber, phaseCount) => {
            if (scanEpochRef.current !== epoch) return;
            setScanProgress({ done, total, phase, phaseNumber, phaseCount });
          },
        );
        if (scanEpochRef.current !== epoch) return;
        setVoxelIslands(voxel);

        const minimaOutcome = await attemptAsync(async () => {
          const minima = await scanMeshMinima(world.positions, minimaK);
          setMinimaIslands(minima);
          // Cache the scan results for this model + transform
          if (cacheKey) {
            scanCacheRef.current.set(cacheKey, { voxel, minima, overhang: mappedOverhangs });
          }
        });
        if (!minimaOutcome.ok) {
          console.error('[Islands] mesh-minima scan failed', minimaOutcome.error);
          setMinimaIslands([]);
          if (cacheKey) {
            scanCacheRef.current.set(cacheKey, { voxel, minima: [], overhang: mappedOverhangs });
          }
        }
      }, () => {
        setScanning(false);
      });
    } else {
      setScanning(false);
    }
  }, [geom, transform, sourcePath, prepareWorldGeom, layerHeightMm, pxMm, supportBufMm, connectivity, minAreaMm2, minimaK, hasRaft, cacheKey]);

  // Pass 1: Proposed consolidation & classification
  const proposedConsolidated = useMemo(() => timed('proposedConsolidated', () => {
    if (!consolidateVoxel) return voxelIslands;
    return consolidateVoxelIslands(voxelIslands, consolidationDistance, pxMm);
  }), [voxelIslands, consolidateVoxel, consolidationDistance, pxMm]);

  const proposedClassified = useMemo(() => {
    return classifyIntersection(proposedConsolidated, minimaIslands, {
      xyToleranceMm: 0.5,
      zBandMm: layerHeightMm,
    });
  }, [proposedConsolidated, minimaIslands, layerHeightMm]);

  // Determine contoured IDs based on proposed list
  const contouredIds = useMemo(() => timed('contouredIds', () => {
    return enableContourRegions
      ? determineContourThreshold(proposedClassified.islands, pxMm, maxContourRegions)
      : new Set<string>();
  }), [proposedClassified.islands, enableContourRegions, pxMm, maxContourRegions]);

  // Pass 2: Revert non-contoured consolidated islands back to single voxel islands
  const finalVoxelIslands = useMemo(() => {
    const list: DetectedIsland[] = [];
    for (const island of proposedConsolidated) {
      const isContoured = contouredIds.has(island.id);
      if (island.members && island.members.length > 1 && !isContoured) {
        list.push(...island.members);
      } else {
        list.push(island);
      }
    }
    return list;
  }, [proposedConsolidated, contouredIds]);

  const classifiedResult = useMemo(() => timed('classifiedResult', () => {
    return classifyIntersection(finalVoxelIslands, minimaIslands, {
      xyToleranceMm: 0.5,
      zBandMm: layerHeightMm,
    });
  }), [finalVoxelIslands, minimaIslands, layerHeightMm]);

  // Merge overhang regions into the classified set (dedupe + inclusion):
  // the mesh-normal classifier and the slice-growth detector flag the same
  // underside surface, so a voxel island substantially covered by an overhang
  // region is dropped in favor of the surface-accurate region. Overhang
  // islands then flow through annotation, filtering, the list, and
  // auto-support candidate generation.
  const mergedIslands = useMemo(
    () => mergeOverhangRegions(classifiedResult.islands, overhangIslands),
    [classifiedResult, overhangIslands],
  );

  const allIslands = mergedIslands;
  const stats = classifiedResult.stats;

  const mappedSupportTips = useMemo<TipInfo[]>(() => {
    const state = getSnapshot();
    const coordMap = new Map<string, number>();

    const processCone = (cone: any) => {
      if (cone?.pos) {
        const { x, y, z } = cone.pos;
        const dia = cone.profile?.contactDiameterMm ?? 0.4;
        coordMap.set(`${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`, dia);
      }
    };

    const processDisk = (disk: any) => {
      if (disk?.pos) {
        const { x, y, z } = disk.pos;
        const dia = disk.contactDiameterMm ?? 0.4;
        coordMap.set(`${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`, dia);
      }
    };

    // Every declared contact, by its kind: a cone reports its profile
    // diameter, a disk its own.
    for (const descriptor of SUPPORT_TYPES) {
      const collection = (state as unknown as Record<string, Record<string, unknown> | undefined>)[descriptor.location.key];
      if (!collection) continue;

      for (const entity of Object.values(collection)) {
        const fields = entity as Record<string, unknown>;
        for (const contact of contactEndpointsFor(descriptor.id)) {
          const primitive = fields[contact.field];
          if (contact.kind === 'disk') processDisk(primitive);
          else processCone(primitive);
        }
      }
    }

    return supportTips.map((tip) => {
      const key = `${tip.x.toFixed(3)},${tip.y.toFixed(3)},${tip.z.toFixed(3)}`;
      const diameterMm = coordMap.get(key) ?? 0.4;
      return { pos: tip, diameterMm };
    });
  }, [supportTips]);

  // Depends on the islands alone, so it survives every support placement.
  const islandContactGrid = useMemo(() => buildIslandContactGrid(allIslands), [allIslands]);

  const annotatedIslands = useMemo(() => timed('annotatedIslands', () => {
    return annotateAndCountSupports(allIslands, islandContactGrid, mappedSupportTips, plateZ, areaPerSupport, layerHeightMm);
  }), [allIslands, islandContactGrid, mappedSupportTips, plateZ, areaPerSupport, layerHeightMm]);

  const tableStats = useMemo(() => {
    const voxelTotal = annotatedIslands.filter(i => i.class === 'voxelOnly' && i.source === 'voxel').length;
    const voxelUnsupported = annotatedIslands.filter(i => i.class === 'voxelOnly' && i.source === 'voxel' && !i.supported && !i.grounded).length;
    
    const geomTotal = annotatedIslands.filter(i => i.class === 'minimaOnly' && i.source === 'minima').length;
    const geomUnsupported = annotatedIslands.filter(i => i.class === 'minimaOnly' && i.source === 'minima' && !i.supported && !i.grounded).length;
    
    const coincidentTotal = annotatedIslands.filter(i => i.class === 'intersection' && i.source === 'voxel').length;
    const coincidentUnsupported = annotatedIslands.filter(i => i.class === 'intersection' && i.source === 'voxel' && !i.supported && !i.grounded).length;
    
    const allTotal = voxelTotal + geomTotal + coincidentTotal;
    const allUnsupported = voxelUnsupported + geomUnsupported + coincidentUnsupported;
    
    return {
      voxelTotal,
      voxelUnsupported,
      geomTotal,
      geomUnsupported,
      coincidentTotal,
      coincidentUnsupported,
      allTotal,
      allUnsupported,
    };
  }, [annotatedIslands]);

  const filteredIslands = useMemo(() => {
    return applyFilter(annotatedIslands.map((i) => ({ ...i })), filterToggles);
  }, [annotatedIslands, filterToggles]);

  const displayedIslands = useMemo(() => {
    return filteredIslands.filter((island) => {
      if (island.class === 'voxelOnly' && island.source === 'voxel') {
        return showVoxelOnly;
      }
      if (island.class === 'minimaOnly' && island.source === 'minima') {
        return showMinimaOnly;
      }
      if (island.class === 'intersection') {
        // Only include the voxel version of the intersection to avoid duplicate navigation items
        return showIntersection && island.source === 'voxel';
      }
      return true;
    });
  }, [filteredIslands, showVoxelOnly, showMinimaOnly, showIntersection]);

  // Sort by numeric ID for predictable prev/next navigation.
  const baseOrderedIslands = useMemo(() => {
    return [...allIslands].sort((a, b) => {
      const aNum = parseInt(a.id.replace(/^\D+/, ''), 10) || 0;
      const bNum = parseInt(b.id.replace(/^\D+/, ''), 10) || 0;
      return aNum - bNum;
    });
  }, [allIslands]);

  const orderedIslands = useMemo(() => {
    const displayedSet = new Set(displayedIslands.map((i) => i.id));
    return baseOrderedIslands.filter((i) => displayedSet.has(i.id));
  }, [baseOrderedIslands, displayedIslands]);

  // Per-source pucks for the IslandOverlay layers (blue voxel-only / green minima-only / red intersection).
  // Retain supported voxel area blobs: keep them in the puck list so they remain visible in 3D,
  // but still hide grounded ones if filterToggles.showPlateContact is false.
  const voxelOnlyPucks = useMemo(
    () => buildIslandPucks(
      showVoxelOnly 
        ? annotatedIslands.filter((i) => {
            // Overhang regions render as voxel-style pucks (class stays
            // undefined; only genuine voxel islands must be voxelOnly).
            if (i.source === 'overhang') {
              if (i.grounded && !filterToggles.showPlateContact) return false;
              return !i.supported;
            }
            if (i.source !== 'voxel' || i.class !== 'voxelOnly') return false;
            if (i.grounded && !filterToggles.showPlateContact) return false;
            
            const isContoured = contouredIds.has(i.id);
            if (isContoured) {
              return !removeSupportedAreaClusters || !i.fullySupported;
            } else {
              return !i.supported;
            }
          })
        : []
    ),
    [annotatedIslands, showVoxelOnly, filterToggles.showPlateContact, contouredIds, removeSupportedAreaClusters],
  );
  const minimaOnlyPucks = useMemo(
    () => buildIslandPucks(showMinimaOnly ? filteredIslands.filter((i) => i.source === 'minima' && i.class === 'minimaOnly') : []),
    [filteredIslands, showMinimaOnly],
  );
  const intersectionPucks = useMemo(
    () => buildIslandPucks(
      annotatedIslands.filter((i) => {
        if (i.class !== 'intersection' || i.source !== 'voxel') return false;
        if (i.grounded && !filterToggles.showPlateContact) return false;
        
        const isContoured = contouredIds.has(i.id);
        if (isContoured) {
          return !removeSupportedAreaClusters || !i.fullySupported;
        } else {
          return !i.supported;
        }
      })
    ),
    [annotatedIslands, filterToggles.showPlateContact, contouredIds, removeSupportedAreaClusters],
  );

  const byMarkerId = useMemo(() => {
    const merged = new Map<number, DetectedIsland>();
    for (const [id, island] of voxelOnlyPucks.byMarkerId) {
      merged.set(id, island);
    }
    for (const [id, island] of minimaOnlyPucks.byMarkerId) {
      merged.set(id, island);
    }
    if (showIntersection || showVoxelOnly) {
      for (const [id, island] of intersectionPucks.byMarkerId) {
        merged.set(id, island);
      }
    }
    return merged;
  }, [voxelOnlyPucks, minimaOnlyPucks, intersectionPucks, showIntersection, showVoxelOnly]);

  // One entry per visible island, shared by the marker list (selection, camera
  // focus) and the instance buffer (rendering) so the two cannot drift apart.
  const islandVisuals = useMemo(() => timed('islandVisuals', () => {
    const visuals: IslandVisual[] = [];

    voxelOnlyPucks.markers.forEach(m => {
      const island = voxelOnlyPucks.byMarkerId.get(m.id);
      const area = island?.areaMm2 ?? 0;
      const isOverhang = island?.source === 'overhang';
      // Overhang regions are highlighted as surface meshes (see
      // IslandOverhangOverlay); here they get a small centroid dot so
      // selection/fly-to still works without a huge flat disc.
      const radius = isOverhang
        ? 0.1
        : (scaleMarkersWithArea && area > 0 ? Math.max(0.1, Math.sqrt(area / Math.PI)) : 0.1);

      visuals.push({
        markerId: m.id,
        type: consolidateVoxel ? 3 : 0,
        centerX: m.centerX,
        centerY: m.centerY,
        baseZ: m.baseZ,
        radius,
        // A footprint plate under an overhang would double-render the region
        // the surface overlay already draws.
        footprint: isOverhang ? null : island?.contactVoxels ?? null,
      });
    });

    minimaOnlyPucks.markers.forEach(m => {
      visuals.push({
        markerId: m.id,
        type: 1,
        centerX: m.centerX,
        centerY: m.centerY,
        baseZ: m.baseZ,
        radius: 0.1,
        footprint: null,
      });
    });

    intersectionPucks.markers.forEach(m => {
      const island = intersectionPucks.byMarkerId.get(m.id);
      const area = island?.areaMm2 ?? 0;
      const radius = scaleMarkersWithArea && area > 0 ? Math.max(0.1, Math.sqrt(area / Math.PI)) : 0.1;

      // 1. Blue voxel blob (type 3) when voxel-only display is enabled
      if (showVoxelOnly) {
        visuals.push({
          markerId: m.id,
          type: 3,
          centerX: m.centerX,
          centerY: m.centerY,
          baseZ: m.baseZ,
          radius,
          footprint: island?.contactVoxels ?? null,
        });
      }

      // 2. Coincident red dot — only when showIntersection is enabled
      if (showIntersection && island && (!island.supported || filterToggles.showAlreadySupported)) {
        visuals.push({
          markerId: m.id,
          type: 2,
          centerX: m.centerX,
          centerY: m.centerY,
          baseZ: m.baseZ,
          radius: 0.1,
          footprint: null,
        });
      }
    });

    return visuals;
  }), [
    voxelOnlyPucks,
    minimaOnlyPucks,
    intersectionPucks,
    consolidateVoxel,
    scaleMarkersWithArea,
    filterToggles,
    showVoxelOnly,
    showIntersection,
  ]);

  const islandMarkers = useMemo<IslandMarker[]>(() => timed('islandMarkers', () => (
    islandVisuals.map(v => ({
      id: v.markerId,
      islandId: v.markerId,
      type: v.type,
      centerX: v.centerX,
      centerY: v.centerY,
      baseZ: v.baseZ,
      pixelCount: 1,
      radius: v.radius,
    }))
  )), [islandVisuals]);

  const islandInstances = useMemo(
    () => timed('islandInstances', () => buildIslandInstances(islandVisuals, pxMm * VOXEL_DISC_RADIUS_FACTOR)),
    [islandVisuals, pxMm],
  );

  const clear = useCallback(() => {
    setVoxelIslands([]);
    setMinimaIslands([]);
    setOverhangIslands([]);
    setSelectedMarkerId(null);
  }, []);

  // Per-model scan cache: (sourcePath + transform signature) → { voxel, minima, overhang }.
  const scanCacheRef = useRef<Map<string, { voxel: DetectedIsland[]; minima: DetectedIsland[]; overhang: DetectedIsland[] }>>(new Map());
  const prevSourcePathRef = useRef<string | null | undefined>(undefined);

  // On sourcePath change: restore from cache instead of clearing
  useEffect(() => {
    const prev = prevSourcePathRef.current;
    prevSourcePathRef.current = sourcePath;
    if (!sourcePath || prev === sourcePath) return;

    const cached = cacheKey ? scanCacheRef.current.get(cacheKey) : undefined;
    if (cached) {
      setVoxelIslands(cached.voxel);
      setMinimaIslands(cached.minima);
      setOverhangIslands(cached.overhang ?? []);
      setSelectedMarkerId(null);
      return;
    }

    // No cache entry — clear for new model
    clear();
  }, [sourcePath, cacheKey, clear]);

  // On transform/geom change: always clear (scan is invalidated) and release
  // the scanning flag — an in-flight scan belongs to the old model. If the
  // old scan's async work throws on the stale geometry, its own cleanup never
  // runs, and a stuck `scanning` freezes the auto-support busy chain (the
  // deferred effect waits forever, `autoSupportDrivingScan` stays set, and
  // the Generating/scanning modals stop appearing for the new model).
  useEffect(() => {
    scanEpochRef.current += 1;
    clear();
    setScanning(false);
    setScanProgress(null);
  }, [
    clear,
    geom,
    transform.position.x,
    transform.position.y,
    transform.position.z,
    transform.rotation.x,
    transform.rotation.y,
    transform.rotation.z,
    transform.scale.x,
    transform.scale.y,
    transform.scale.z,
  ]);

  const selectNext = useCallback(() => {
    if (orderedIslands.length === 0) return;
    const currentIndex = orderedIslands.findIndex((i) => markerIdFor(i) === selectedMarkerId);
    if (currentIndex === -1) {
      setSelectedMarkerId(markerIdFor(orderedIslands[0]));
    } else {
      const nextIndex = (currentIndex + 1) % orderedIslands.length;
      setSelectedMarkerId(markerIdFor(orderedIslands[nextIndex]));
    }
  }, [orderedIslands, selectedMarkerId]);

  const selectPrev = useCallback(() => {
    if (orderedIslands.length === 0) return;
    const currentIndex = orderedIslands.findIndex((i) => markerIdFor(i) === selectedMarkerId);
    if (currentIndex === -1) {
      setSelectedMarkerId(markerIdFor(orderedIslands[orderedIslands.length - 1]));
    } else {
      const prevIndex = (currentIndex - 1 + orderedIslands.length) % orderedIslands.length;
      setSelectedMarkerId(markerIdFor(orderedIslands[prevIndex]));
    }
  }, [orderedIslands, selectedMarkerId]);

  useEffect(() => {
    const handleKeyDown = (e: CustomEvent) => {
      const activeElement = document.activeElement;
      if (activeElement) {
        const tagName = activeElement.tagName.toLowerCase();
        if (
          tagName === 'input' ||
          tagName === 'textarea' ||
          activeElement.hasAttribute('contenteditable') ||
          activeElement.getAttribute('contenteditable') === 'true'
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
  }, [selectNext, selectPrev]);

  const applySettings = useCallback(() => {
    setApplyingSettings(true);
    setTimeout(() => {
      setPxMm(draftPxMm);
      setSupportBufMm(draftSupportBufMm);
      setConnectivity(draftConnectivity);
      setConsolidateVoxel(draftConsolidateVoxel);
      setConsolidationDistance(draftConsolidationDistance);
      setReduceIntersection(draftReduceIntersection);
      setIntersectionThreshold(draftIntersectionThreshold);
      setScaleMarkersWithArea(draftScaleMarkersWithArea);
      setEnableContourRegions(draftEnableContourRegions);
      setMaxContourRegions(draftMaxContourRegions);
      setRemoveSupportedAreaClusters(draftRemoveSupportedAreaClusters);
      setAreaPerSupport(draftAreaPerSupport);
      setMinAreaMm2(draftMinAreaMm2);
      setMinimaK(draftMinimaK);
      setApplyingSettings(false);
    }, 50);
  }, [
    draftPxMm,
    draftSupportBufMm,
    draftConnectivity,
    draftConsolidateVoxel,
    draftConsolidationDistance,
    draftReduceIntersection,
    draftIntersectionThreshold,
    draftScaleMarkersWithArea,
    draftEnableContourRegions,
    draftMaxContourRegions,
    draftRemoveSupportedAreaClusters,
    draftAreaPerSupport,
    draftMinAreaMm2,
    draftMinimaK,
  ]);

  const resetSettings = useCallback(() => {
    setDraftPxMm(0.05);
    setDraftSupportBufMm(0.25);
    setDraftConnectivity(4);
    setDraftConsolidateVoxel(false);
    setDraftConsolidationDistance(0.2);
    setDraftReduceIntersection(false);
    setDraftIntersectionThreshold(0.5);
    setDraftScaleMarkersWithArea(true);
    setDraftEnableContourRegions(true);
    setDraftMaxContourRegions(20);
    setDraftRemoveSupportedAreaClusters(false);
    setDraftAreaPerSupport(4.0);
    setDraftMinAreaMm2(0.02);
    setDraftMinimaK(2);
  }, []);

  return {
    scanning,
    scanProgress,
    elapsedLabel,
    voxelIslands,
    minimaIslands,
    overhangIslands,
    toppleCoverage,
    dragTotalMm3,
    filteredIslands,
    orderedIslands,
    voxelOnlyPucks,
    minimaOnlyPucks,
    intersectionPucks,
    islandMarkers,
    islandInstances,
    byMarkerId,
    stats,
    pxMm,
    setPxMm,
    supportBufMm,
    setSupportBufMm,
    connectivity,
    setConnectivity,
    filterToggles,
    setFilterToggles,
    showVoxelOnly,
    setShowVoxelOnly,
    showMinimaOnly,
    setShowMinimaOnly,
    showIntersection,
    setShowIntersection,
    advancedMode,
    setAdvancedMode,
    selectedMarkerId,
    setSelectedMarkerId,
    onRunScan,
    clear,
    layerHeightMm,
    selectNext,
    selectPrev,
    consolidateVoxel,
    setConsolidateVoxel,
    consolidationDistance,
    setConsolidationDistance,
    reduceIntersection,
    setReduceIntersection,
    intersectionThreshold,
    setIntersectionThreshold,
    showOverhangs,
    setShowOverhangs,
    scaleMarkersWithArea,
    setScaleMarkersWithArea,
    enableContourRegions,
    setEnableContourRegions,
    maxContourRegions,
    setMaxContourRegions,
    removeSupportedAreaClusters,
    setRemoveSupportedAreaClusters,
    areaPerSupport,
    setAreaPerSupport,
    minAreaMm2,
    setMinAreaMm2,
    minimaK,
    setMinimaK,
    tableStats,

    // Draft states
    draftPxMm,
    setDraftPxMm,
    draftSupportBufMm,
    setDraftSupportBufMm,
    draftConnectivity,
    setDraftConnectivity,
    draftConsolidateVoxel,
    setDraftConsolidateVoxel,
    draftConsolidationDistance,
    setDraftConsolidationDistance,
    draftReduceIntersection,
    setDraftReduceIntersection,
    draftIntersectionThreshold,
    setDraftIntersectionThreshold,
    draftScaleMarkersWithArea,
    setDraftScaleMarkersWithArea,
    draftEnableContourRegions,
    setDraftEnableContourRegions,
    draftMaxContourRegions,
    setDraftMaxContourRegions,
    draftRemoveSupportedAreaClusters,
    setDraftRemoveSupportedAreaClusters,
    draftAreaPerSupport,
    setDraftAreaPerSupport,
    draftMinAreaMm2,
    setDraftMinAreaMm2,
    draftMinimaK,
    setDraftMinimaK,
    applySettings,
    resetSettings,
    applyingSettings,
  };
}

function dilateVoxelGrid(voxels: VoxelFootprint, pxMm: number, consolidationDistance: number): VoxelFootprint {
  if (voxels.count === 0) return voxels;

  const gridSet = new Set<number>();
  const originalCoords: { ix: number; iy: number }[] = [];

  for (let i = 0; i < voxels.count; i++) {
    const ix = Math.round(footprintX(voxels, i) / pxMm);
    const iy = Math.round(footprintY(voxels, i) / pxMm);
    const key = cellKey(ix, iy);
    if (!gridSet.has(key)) {
      gridSet.add(key);
      originalCoords.push({ ix, iy });
    }
  }

  const rPix = Math.max(1, Math.round(consolidationDistance / (2 * pxMm)));
  const dilatedSet = new Set<number>();
  const dilatedVoxels = new VoxelFootprintBuilder(originalCoords.length);

  const offsets: { dx: number; dy: number }[] = [];
  for (let dx = -rPix; dx <= rPix; dx++) {
    for (let dy = -rPix; dy <= rPix; dy++) {
      if (dx * dx + dy * dy <= rPix * rPix) {
        offsets.push({ dx, dy });
      }
    }
  }

  for (const coord of originalCoords) {
    for (const offset of offsets) {
      const nix = coord.ix + offset.dx;
      const niy = coord.iy + offset.dy;
      const nkey = cellKey(nix, niy);
      if (!dilatedSet.has(nkey)) {
        dilatedSet.add(nkey);
        dilatedVoxels.push(nix * pxMm, niy * pxMm);
      }
    }
  }

  return dilatedVoxels.build();
}

export function consolidateVoxelIslands(islands: DetectedIsland[], epsilonMm: number, pxMm: number): DetectedIsland[] {
  const n = islands.length;
  if (n === 0) return [];
  
  const minAreaForContour = 0.06; // mm² (resolution-invariant)

  if (n === 1) {
    const single = { ...islands[0] };
    if ((single.areaMm2 ?? 0) >= minAreaForContour && !isEmptyFootprint(single.contactVoxels)) {
      const dilated = dilateVoxelGrid(single.contactVoxels!, pxMm, epsilonMm);
      single.contactVoxels = dilated;
      single.areaMm2 = dilated.count * pxMm * pxMm;
    }
    single.members = [{ ...islands[0] }];
    return [single];
  }

  const eps2 = epsilonMm * epsilonMm;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const next = parent[x];
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (islands[i].contact.distanceToSquared(islands[j].contact) <= eps2) {
        union(i, j);
      }
    }
  }

  const byRoot = new Map<number, DetectedIsland[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let bucket = byRoot.get(root);
    if (!bucket) {
      bucket = [];
      byRoot.set(root, bucket);
    }
    bucket.push(islands[i]);
  }

  const consolidated: DetectedIsland[] = [];
  for (const members of byRoot.values()) {
    const hasCluster = members.some((m) => (m.areaMm2 ?? 0) >= minAreaForContour);

    if (hasCluster) {
      members.sort((a, b) => a.baseZ - b.baseZ);
      const lowest = members[0];

      let sumX = 0, sumY = 0, totalArea = 0;
      let minFirstLayer = Infinity, maxLastLayer = -Infinity;
      const memberFootprints: VoxelFootprint[] = [];
      for (const m of members) {
        sumX += m.contact.x;
        sumY += m.contact.y;
        totalArea += m.areaMm2 ?? 0;
        if (m.layerSpan) {
          minFirstLayer = Math.min(minFirstLayer, m.layerSpan[0]);
          maxLastLayer = Math.max(maxLastLayer, m.layerSpan[1]);
        }
        if (m.contactVoxels) {
          memberFootprints.push(m.contactVoxels);
        }
      }

      const mergedFootprint = concatFootprints(memberFootprints);
      const dilatedVoxels = mergedFootprint.count > 0
        ? dilateVoxelGrid(mergedFootprint, pxMm, epsilonMm)
        : undefined;

      const finalArea = (dilatedVoxels && dilatedVoxels.count > 0)
        ? dilatedVoxels.count * pxMm * pxMm
        : totalArea;

      const contact = lowest.contact.clone();

      consolidated.push({
        ...lowest,
        contact,
        baseZ: lowest.baseZ,
        areaMm2: finalArea,
        layerSpan: minFirstLayer !== Infinity ? [minFirstLayer, maxLastLayer] : undefined,
        contactVoxels: dilatedVoxels,
        members: members.map((m) => ({ ...m })),
      });
    } else {
      // Keep them separate
      for (const m of members) {
        consolidated.push({ ...m, members: [{ ...m }] });
      }
    }
  }

  return consolidated;
}

export function determineContourThreshold(
  islands: DetectedIsland[],
  pxMm: number,
  maxContourRegions: number
): Set<string> {
  const contouredIds = new Set<string>();

  // Candidates for contouring must have voxel data (contactVoxels) and be voxelOnly or intersection class
  const candidates = islands.filter(
    (i) =>
      (i.class === 'voxelOnly' || i.class === 'intersection') &&
      !isEmptyFootprint(i.contactVoxels)
  );

  if (candidates.length === 0) return contouredIds;

  // Minimum area to qualify for contouring (0.06 mm², resolution-invariant)
  const minAreaForContour = 0.06;
  const qualified = candidates.filter((i) => (i.areaMm2 ?? 0) >= minAreaForContour);

  // Sort qualified candidates descending by area
  const sorted = [...qualified].sort((a, b) => (b.areaMm2 ?? 0) - (a.areaMm2 ?? 0));

  if (sorted.length === 0) return contouredIds;

  // If we have fewer than or equal to maxContourRegions, we can contour all qualified ones
  if (sorted.length <= maxContourRegions) {
    for (const i of sorted) {
      contouredIds.add(i.id);
    }
    return contouredIds;
  }

  // Otherwise, we perform a statistical breakdown to find breakpoints
  const areas = sorted.map((i) => i.areaMm2 ?? 0);
  const totalArea = areas.reduce((sum, a) => sum + a, 0);

  // Find the index K where cumulative area hits 90%
  let cumulative = 0;
  let cumIndex = 0;
  for (let i = 0; i < areas.length; i++) {
    cumulative += areas[i];
    if (cumulative >= totalArea * 0.90) {
      cumIndex = i;
      break;
    }
  }

  // Scan candidate K limits: we want K to be between 5 and maxContourRegions
  const minK = Math.min(5, sorted.length);
  const maxK = Math.min(maxContourRegions, sorted.length);

  // Find the index K in [minK, maxK] that maximizes relative drop-off (breakpoint)
  // dropOff_i = (areas[i-1] - areas[i]) / areas[i-1]
  let bestK = Math.min(maxK, Math.max(minK, cumIndex + 1));
  let maxDrop = -1;

  for (let k = minK; k <= maxK; k++) {
    if (k < areas.length) {
      const prevArea = areas[k - 1];
      const currArea = areas[k];
      if (prevArea > 0) {
        const drop = (prevArea - currArea) / prevArea;
        if (drop > maxDrop) {
          maxDrop = drop;
          bestK = k;
        }
      }
    }
  }

  // Contour the top bestK islands
  for (let i = 0; i < bestK; i++) {
    contouredIds.add(sorted[i].id);
  }

  return contouredIds;
}

interface IslandGridEntry {
  islandIndex: number;
  x: number;
  y: number;
  z: number;
}

/**
 * Indexes every contact voxel of every island for tip proximity queries.
 *
 * Kept separate from {@link annotateAndCountSupports} because it depends only on
 * the islands: placing a single support changes the tips, not the geometry, and
 * rebuilding this grid over hundreds of thousands of voxels on every placement
 * was the bulk of the freeze after each click. Entry indices refer to positions
 * in `islands`, which `annotateAndCountSupports` preserves.
 */
function buildIslandContactGrid(islands: DetectedIsland[]): SpatialHashGrid2D<IslandGridEntry> {
  const grid = new SpatialHashGrid2D<IslandGridEntry>(1.0);
  islands.forEach((island, islandIndex) => {
    const z = island.contact.z;
    const footprint = island.contactVoxels;
    if (footprint && footprint.count > 0) {
      for (let i = 0; i < footprint.count; i++) {
        const vx = footprintX(footprint, i);
        const vy = footprintY(footprint, i);
        grid.insert(vx, vy, { islandIndex, x: vx, y: vy, z });
      }
    } else {
      grid.insert(island.contact.x, island.contact.y, { islandIndex, x: island.contact.x, y: island.contact.y, z });
    }
  });
  return grid;
}

function annotateAndCountSupports(
  islands: DetectedIsland[],
  grid: SpatialHashGrid2D<IslandGridEntry>,
  supportTips: TipInfo[],
  plateZ: number,
  areaPerSupport: number,
  layerHeightMm?: number,
): DetectedIsland[] {
  const annotated = annotateFilterFlags(islands.map((i) => ({ ...i })), { supportTips, plateZ, layerHeightMm });

  for (const island of annotated) {
    island.supportCount = 0;
  }

  const supportedIslandsThisTip = new Set<number>();
  const zTolerance = layerHeightMm ? 2 * layerHeightMm : 0.5;

  for (const tip of supportTips) {
    supportedIslandsThisTip.clear();
    const actualRadius = tip.diameterMm / 2 + 0.15;
    const actualRadiusSq = actualRadius * actualRadius;

    const candidates = grid.query(tip.pos.x, tip.pos.y, actualRadius);

    for (const cand of candidates) {
      if (supportedIslandsThisTip.has(cand.islandIndex)) continue;

      const dz = Math.abs(tip.pos.z - cand.z);
      if (dz > zTolerance) continue;

      const dx = tip.pos.x - cand.x;
      const dy = tip.pos.y - cand.y;
      const distSq = dx * dx + dy * dy;
      if (distSq <= actualRadiusSq) {
        supportedIslandsThisTip.add(cand.islandIndex);
      }
    }

    for (const idx of supportedIslandsThisTip) {
      annotated[idx].supportCount = (annotated[idx].supportCount ?? 0) + 1;
    }
  }

  for (const island of annotated) {
    const area = island.areaMm2 ?? 0;
    island.supported = (island.supportCount ?? 0) > 0;
    const requiredSupports = Math.max(1, Math.ceil(area / areaPerSupport));
    island.fullySupported = (island.supportCount ?? 0) >= requiredSupports;
  }

  return annotated;
}

