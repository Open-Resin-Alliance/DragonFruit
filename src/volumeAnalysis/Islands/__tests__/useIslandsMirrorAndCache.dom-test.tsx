import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { I18nClientProvider } from '@/components/I18nClientProvider';
import { HotkeyProvider } from '@/hotkeys/HotkeyContext';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { renderWithProviders, settle, type MountedTree } from '@/utils/__tests__/helpers/renderDom';
import { disposeEventLoopChannel } from '@/utils/yieldToEventLoop';
import { useIslands, type UseIslandsInput, type UseIslandsReturn } from '@/volumeAnalysis/Islands/useIslands';
import { updateAutoSupportSettings } from '@/supports/Settings/state';
import { dispatchScanlineWorkerMessage } from '@/volumeAnalysis/IslandScan/scanlineScan.worker';
import { decodeDfim, type IndexedMeshArrays } from '@/utils/dfim';

after(() => disposeEventLoopChannel());

function createOutwardTetrahedronGeometry(): GeometryWithBounds {
  // Asymmetric watertight tetrahedron with outward CCW winding
  const v0 = [0, 0, 0];
  const v1 = [4, 0, 0];
  const v2 = [0, 4, 0];
  const v3 = [0, 0, 4];
  const positions = new Float32Array([
    ...v0, ...v2, ...v1, // bottom (-Z)
    ...v0, ...v3, ...v2, // back (-X)
    ...v0, ...v1, ...v3, // back (-Y)
    ...v1, ...v2, ...v3, // diagonal (+1,+1,+1)
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!.clone();
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());
  return { geometry, bbox, center, size, flatteningPlanes: [] };
}

function signedVolume(mesh: IndexedMeshArrays): number {
  const { positions, index } = mesh;
  let sum = 0;
  for (let t = 0; t + 2 < index.length; t += 3) {
    const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
    const bx = positions[b], by = positions[b + 1], bz = positions[b + 2];
    const cx = positions[c], cy = positions[c + 1], cz = positions[c + 2];
    const cxProdX = by * cz - bz * cy;
    const cxProdY = bz * cx - bx * cz;
    const cxProdZ = bx * cy - by * cx;
    sum += ax * cxProdX + ay * cxProdY + az * cxProdZ;
  }
  return sum / 6;
}

function makeTransform(scaleX = 1) {
  return {
    position: new THREE.Vector3(0, 0, 0),
    rotation: new THREE.Euler(0, 0, 0, 'ZYX'),
    scale: new THREE.Vector3(scaleX, 1, 1),
  };
}

interface TauriCapture {
  commands: string[];
  stagedMeshes: IndexedMeshArrays[];
  scanStagedArgs: Array<{
    meshId?: string;
    world?: { center: number[]; matrix: number[]; mode: string };
    [key: string]: unknown;
  }>;
  overhangStagedArgs: Array<{
    meshId?: string;
    world?: { center: number[]; matrix: number[]; mode: string };
    [key: string]: unknown;
  }>;
  uninstall: () => void;
}

type MockScanResult = {
  voxelIslands: Array<{
    id: string;
    contact: { x: number; y: number; z: number };
    baseZ: number;
    rawBaseZ?: number;
    areaMm2: number;
    peakAreaMm2?: number;
    isDetached?: boolean;
    layerSpan: [number, number];
  }>;
  minimaIslands: Array<{ position: { x: number; y: number; z: number } }>;
  overhangIslands: unknown[];
  stability: {
    bearingAreaMm2: number;
    bearingEdges: number;
    centroidDepthMm: number;
    contactDepthMm: number;
    dragMomentMm3: number;
    marginMm: number;
    adhesionRatio: number;
    pushDirDeg: number;
    dragTopMm: number;
    bearingIsRaft: boolean;
  };
};

function installTauriMock(options?: {
  onScanStaged?: (args: Record<string, unknown>) => MockScanResult | Promise<MockScanResult>; /* i18n-ignore */
  onScanOverhangsStaged?: () => unknown;
}): TauriCapture {
  const commands: string[] = [];
  const stagedMeshes: IndexedMeshArrays[] = [];
  const scanStagedArgs: TauriCapture['scanStagedArgs'] = [];
  const overhangStagedArgs: TauriCapture['overhangStagedArgs'] = [];
  let nextCallbackId = 1;
  const win = window as unknown as Record<string, unknown>;
  const prevInternals = win.__TAURI_INTERNALS__;
  const prevEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;

  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: unknown) => {
      commands.push(cmd);
      if (cmd === 'plugin:event|listen') return nextCallbackId;
      if (cmd === 'plugin:event|unlisten') return null;
      if (cmd === 'mesh_store_open_client') return 0;
      if (cmd === 'mesh_store_drop') return 0;
      if (cmd === 'mesh_store_put') {
        const mesh = decodeDfim(args as Uint8Array);
        stagedMeshes.push(mesh);
        return `mesh-${stagedMeshes.length}`;
      }
      if (cmd === 'scan_overhangs_staged') {
        overhangStagedArgs.push((args ?? {}) as Record<string, unknown>);
        if (options?.onScanOverhangsStaged) {
          return options.onScanOverhangsStaged();
        }
        return { regions: [], stability: null };
      }
      if (cmd === 'scan_mesh_minima') return [];
      if (cmd === 'scan_islands_staged') {
        const argObj = (args ?? {}) as Record<string, unknown>;
        scanStagedArgs.push(argObj as TauriCapture['scanStagedArgs'][number]);
        if (options?.onScanStaged) {
          return options.onScanStaged(argObj);
        }
        return {
          voxelIslands: [
            { id: 'v0', contact: { x: 1, y: 1, z: 0.5 }, baseZ: 0.5, areaMm2: 1.5, layerSpan: [1, 3] },
          ],
          minimaIslands: [{ position: { x: 0, y: 0, z: -2 } }],
          overhangIslands: [],
          stability: {
            bearingAreaMm2: 10,
            bearingEdges: 4,
            centroidDepthMm: 2,
            contactDepthMm: 2,
            dragMomentMm3: 42.5,
            marginMm: 1,
            adhesionRatio: 1000,
            pushDirDeg: 0,
            dragTopMm: 5,
            bearingIsRaft: false,
          },
        };
      }
      throw new Error(`Unexpected Tauri command: ${cmd}`);
    },
    transformCallback: () => nextCallbackId++,
    unregisterCallback: () => {},
  };
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };

  return {
    commands,
    stagedMeshes,
    scanStagedArgs,
    overhangStagedArgs,
    uninstall: () => {
      if (prevInternals === undefined) delete win.__TAURI_INTERNALS__;
      else win.__TAURI_INTERNALS__ = prevInternals;
      if (prevEventInternals === undefined) delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
      else win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevEventInternals;
    },
  };
}

function IslandsHarness({
  input,
  onHook,
}: {
  input: UseIslandsInput;
  onHook: (value: UseIslandsReturn) => void;
}) {
  const value = useIslands(input);
  onHook(value);
  return null;
}

function meshBounds(mesh: IndexedMeshArrays): { min: [number, number, number]; max: [number, number, number] } {
  const positions = mesh.positions;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

test('MIR-01 & MIR-01b: sourcePath + geom uploads the resident indexed mesh and invokes scan_islands_staged with its world placement', async () => {
  const tauri = installTauriMock();
  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(-1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'model-1',
          sourcePath: 'C:\\models\\tet.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    await act(async () => {
      await latest!.onRunScan();
    });
    await settle(20);

    assert.ok(
      tauri.commands.includes('scan_islands_staged'),
      `expected scan_islands_staged to be invoked, got: ${tauri.commands.join(', ')}`,
    );
    assert.equal(tauri.stagedMeshes.length, 1);
    const staged = tauri.stagedMeshes[0];
    // The uploaded resident mesh is the untouched local geometry: [0, 4]^3, outward CCW winding.
    assert.equal(staged.positions.length, 4 * 9);
    assert.deepEqual(meshBounds(staged), { min: [0, 0, 0], max: [4, 4, 4] });
    assert.ok(
      signedVolume(staged) > 0,
      `expected positive local signed volume before Rust TRS flip, got ${signedVolume(staged)}`,
    );
    assert.equal(tauri.scanStagedArgs.length, 1);
    assert.equal(tauri.scanStagedArgs[0].meshId, 'mesh-1');
    assert.deepEqual(tauri.scanStagedArgs[0].world?.center, [2, 2, 2]);
    assert.deepEqual(
      tauri.scanStagedArgs[0].world?.matrix.map((v) => v + 0),
      [
        -1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1,
      ],
    );
    assert.equal(tauri.scanStagedArgs[0].world?.mode, 'oneRounding');
    assert.equal(latest!.scanning, false);
    assert.equal(latest!.voxelIslands.length, 1);
    assert.equal(latest!.toppleCoverage, false);
    assert.equal(latest!.dragTotalMm3, 42.5);
  } finally {
    await tree?.unmount();
    geom.geometry.dispose();
    tauri.uninstall();
  }
});

test('MIR-01b fallback: when scan_islands_staged rejects, the overhang pass reuses the same resident mesh and world placement', async () => {
  const origWorker = (globalThis as { Worker?: unknown }).Worker;
  const OrigURL = globalThis.URL;
  class InlineScanlineWorker {
    private listeners = new Set<(e: MessageEvent) => void>();
    addEventListener(_type: string, cb: (e: MessageEvent) => void) {
      this.listeners.add(cb);
    }
    removeEventListener(_type: string, cb: (e: MessageEvent) => void) {
      this.listeners.delete(cb);
    }
    postMessage(msg: unknown) {
      dispatchScanlineWorkerMessage(msg as Parameters<typeof dispatchScanlineWorkerMessage>[0], (payload) => {
        const evt = { data: payload } as MessageEvent;
        for (const cb of [...this.listeners]) cb(evt);
      });
    }
    terminate() {}
  }
  class FallbackURL extends OrigURL {
    constructor(url: string | URL, base?: string | URL) {
      super(url, base ?? 'http://localhost:3005/');
    }
  }
  (globalThis as { Worker?: unknown }).Worker = InlineScanlineWorker;
  globalThis.URL = FallbackURL as unknown as typeof URL;

  const tauri = installTauriMock({
    onScanStaged: () => {
      throw new Error('simulated native staged scan failure');
    },
  });
  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(-1),
          layerHeightMm: 0.25,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'fallback-model',
          sourcePath: 'C:\\models\\tet.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    await act(async () => {
      await latest!.onRunScan();
    });
    await settle(40);

    const firstStageIdx = tauri.commands.indexOf('mesh_store_put');
    const scanIslandsIdx = tauri.commands.indexOf('scan_islands_staged');
    const scanOverhangsIdx = tauri.commands.indexOf('scan_overhangs_staged');

    assert.ok(firstStageIdx >= 0 && scanIslandsIdx > firstStageIdx);
    assert.ok(scanOverhangsIdx > scanIslandsIdx, 'fallback overhang scan runs after the failed native scan');
    assert.equal(tauri.stagedMeshes.length, 1, 'the fallback reuses the resident mesh instead of staging a world copy');

    // The uploaded resident mesh is the local geometry [0..4]^3; the placement travels as `world`.
    assert.deepEqual(meshBounds(tauri.stagedMeshes[0]), { min: [0, 0, 0], max: [4, 4, 4] });
    assert.ok(signedVolume(tauri.stagedMeshes[0]) > 0, 'resident mesh keeps its local outward winding');
    assert.equal(tauri.scanStagedArgs.length, 1);
    assert.equal(tauri.overhangStagedArgs.length, 1);
    assert.equal(tauri.overhangStagedArgs[0].meshId, tauri.scanStagedArgs[0].meshId);
    assert.deepEqual(tauri.overhangStagedArgs[0].world, tauri.scanStagedArgs[0].world);
    assert.equal(tauri.overhangStagedArgs[0].selfSupportAngleDeg, 45);
    assert.equal(tauri.overhangStagedArgs[0].label, 'C:\\models\\tet.stl');
  } finally {
    await tree?.unmount();
    geom.geometry.dispose();
    disposeEventLoopChannel();
    tauri.uninstall();
    globalThis.URL = OrigURL;
    (globalThis as { Worker?: unknown }).Worker = origWorker;
  }
});

test('C2 native mapping: propagates rawBaseZ/peakAreaMm2/isDetached, keeps isDetached below minAreaMm2, and uses dynamic zBandMm', async () => {
  const tauri = installTauriMock({
    onScanStaged: () => ({
      voxelIslands: [
        {
          id: 'v-detached',
          contact: { x: 0, y: 0, z: 1.25 },
          baseZ: 1.25,
          rawBaseZ: 1.00,
          areaMm2: 0.005,
          peakAreaMm2: 0.005,
          isDetached: true,
          layerSpan: [20, 20],
        },
        {
          id: 'v-fringe-peak',
          contact: { x: 5, y: 5, z: 3.0 },
          baseZ: 3.0,
          rawBaseZ: 3.0,
          areaMm2: 0.005,
          peakAreaMm2: 0.05,
          isDetached: false,
          layerSpan: [60, 62],
        },
        {
          id: 'v-speck',
          contact: { x: 10, y: 10, z: 6.0 },
          baseZ: 6.0,
          rawBaseZ: 6.0,
          areaMm2: 0.005,
          peakAreaMm2: 0.01,
          isDetached: false,
          layerSpan: [120, 120],
        },
      ],
      // Minimum at z=1.08: |rawBaseZ 1.00 - 1.08| = 0.08 <= max(2*0.05, 0.10) = 0.10
      // (while old layerHeightMm=0.05 zBandMm or baseZ=1.25 missed it).
      minimaIslands: [{ position: { x: 0, y: 0, z: 1.08 } }],
      overhangIslands: [],
      stability: {
        bearingAreaMm2: 10,
        bearingEdges: 4,
        centroidDepthMm: 2,
        contactDepthMm: 2,
        dragMomentMm3: 10,
        marginMm: 1,
        adhesionRatio: 1000,
        pushDirDeg: 0,
        dragTopMm: 5,
        bearingIsRaft: false,
      },
    }),
  });
  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'c2-meta-model',
          sourcePath: 'C:\\models\\tet.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    await act(async () => {
      await latest!.onRunScan();
    });
    await settle(20);

    const filteredVoxels = latest!.filteredIslands.filter((i) => i.source === 'voxel');
    const ids = filteredVoxels.map((v) => v.id);
    assert.deepEqual(ids, ['v-detached', 'v-fringe-peak'], 'keeps detached tip and peakAreaMm2 >= minAreaMm2 while culling tiny fringe');
    assert.equal(filteredVoxels[0].isDetached, true);
    assert.equal(filteredVoxels[0].rawBaseZ, 1.00);
    assert.equal(filteredVoxels[1].peakAreaMm2, 0.05);
    assert.equal(latest!.stats.matched, 1, 'v-detached matches m0 via rawBaseZ + max(2h, 0.10) zBandMm');
    const matched = latest!.filteredIslands.find((i) => i.id === 'v-detached');
    assert.equal(matched?.class, 'intersection');
  } finally {
    await tree?.unmount();
    geom.geometry.dispose();
    tauri.uninstall();
  }
});

test('MIR-03: swapping geom.geometry (mirror bake) with identical sourcePath and transform misses cache; model switch A -> B -> A restores cache including toppleCoverage & dragTotalMm3', async () => {
  let scanCount = 0;
  const tauri = installTauriMock({
    onScanStaged: () => {
      scanCount += 1;
      return {
        voxelIslands: [
          { id: `v-scan-${scanCount}`, contact: { x: 1, y: 1, z: 0.5 }, baseZ: 0.5, areaMm2: 1.5, layerSpan: [1, 3] },
        ],
        minimaIslands: [{ position: { x: 0, y: 0, z: -2 } }],
        overhangIslands: [],
        stability: {
          bearingAreaMm2: 10,
          bearingEdges: 4,
          centroidDepthMm: 2,
          contactDepthMm: 2,
          dragMomentMm3: 77.25,
          marginMm: 1,
          adhesionRatio: 1000,
          pushDirDeg: 0,
          dragTopMm: 5,
          bearingIsRaft: false,
        },
      };
    },
  });

  const geomA = createOutwardTetrahedronGeometry();
  const geomBaked = createOutwardTetrahedronGeometry();
  const geomB = createOutwardTetrahedronGeometry();
  const identity = makeTransform(1);
  let latest: UseIslandsReturn | null = null;
  const container = document.createElement('div');
  document.body.appendChild(container);

  const root = createRoot(container);
  const renderInput = async (input: UseIslandsInput) => {
    await act(async () => {
      root.render(
        <StrictMode>
          <I18nClientProvider>
            <HotkeyProvider>
              <IslandsHarness input={input} onHook={(v) => { latest = v; }} />
            </HotkeyProvider>
          </I18nClientProvider>
        </StrictMode>,
      );
    });
  };

  try {
    // 1. Scan Model A
    await renderInput({
      geom: geomA,
      transform: identity,
      layerHeightMm: 0.05,
      supportTips: [],
      autoScan: false,
      plateZ: 0,
      modelId: 'model-A',
      sourcePath: 'C:\\models\\shared.stl',
    });

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.equal(latest!.voxelIslands[0]?.id, 'v-scan-1');
    assert.equal(latest!.toppleCoverage, false);
    assert.equal(latest!.dragTotalMm3, 77.25);

    // 2. Switch to Model B (even with same sourcePath!) -> clears, does not hit Model A cache
    await renderInput({
      geom: geomB,
      transform: identity,
      layerHeightMm: 0.05,
      supportTips: [],
      autoScan: false,
      plateZ: 0,
      modelId: 'model-B',
      sourcePath: 'C:\\models\\shared.stl',
    });
    assert.equal(latest!.voxelIslands.length, 0);
    assert.equal(latest!.toppleCoverage, true);
    assert.equal(latest!.dragTotalMm3, 0);

    // 3. Switch back to Model A (unchanged geomA.geometry.uuid + transform) -> restores cache!
    await renderInput({
      geom: geomA,
      transform: identity,
      layerHeightMm: 0.05,
      supportTips: [],
      autoScan: false,
      plateZ: 0,
      modelId: 'model-A',
      sourcePath: 'C:\\models\\shared.stl',
    });
    assert.equal(latest!.voxelIslands[0]?.id, 'v-scan-1', 'model A voxelIslands must restore on A -> B -> A');
    assert.equal(latest!.minimaIslands.length, 1);
    assert.equal(latest!.toppleCoverage, false, 'toppleCoverage must restore from cache');
    assert.equal(latest!.dragTotalMm3, 77.25, 'dragTotalMm3 must restore from cache');

    // 4. Simulate mirror bake on Model A: geomA replaced by geomBaked (different uuid) with identical modelId + sourcePath + transform
    await renderInput({
      geom: geomBaked,
      transform: identity,
      layerHeightMm: 0.05,
      supportTips: [],
      autoScan: false,
      plateZ: 0,
      modelId: 'model-A',
      sourcePath: 'C:\\models\\shared.stl',
    });
    assert.equal(latest!.voxelIslands.length, 0, 'mirror bake uuid change must invalidate scan');

    // Switch B -> baked A -> must STILL miss pre-mirror geomA cache!
    await renderInput({
      geom: geomB,
      transform: identity,
      layerHeightMm: 0.05,
      supportTips: [],
      autoScan: false,
      plateZ: 0,
      modelId: 'model-B',
      sourcePath: 'C:\\models\\shared.stl',
    });
    await renderInput({
      geom: geomBaked,
      transform: identity,
      layerHeightMm: 0.05,
      supportTips: [],
      autoScan: false,
      plateZ: 0,
      modelId: 'model-A',
      sourcePath: 'C:\\models\\shared.stl',
    });
    assert.equal(latest!.voxelIslands.length, 0, 'switching back to mirror-baked A must NOT restore stale pre-mirror geomA cache');
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    geomA.geometry.dispose();
    geomBaked.geometry.dispose();
    geomB.geometry.dispose();
    disposeEventLoopChannel();
    tauri.uninstall();
  }
});

function makeMockScanResult(id: string, dragMomentMm3: number, minimaZ = -2): MockScanResult {
  return {
    voxelIslands: [
      { id, contact: { x: 1, y: 1, z: 0.5 }, baseZ: 0.5, areaMm2: 1.5, layerSpan: [1, 3] },
    ],
    minimaIslands: [{ position: { x: 0, y: 0, z: minimaZ } }],
    overhangIslands: [],
    stability: {
      bearingAreaMm2: 10,
      bearingEdges: 4,
      centroidDepthMm: 2,
      contactDepthMm: 2,
      dragMomentMm3,
      marginMm: 1,
      adhesionRatio: 1000,
      pushDirDeg: 0,
      dragTopMm: 5,
      bearingIsRaft: false,
    },
  };
}

test('overlapping onRunScan() on the same cacheKey keeps scanning=true until latest settles and discards stale slower scan results', async () => {
  const resolvers: Array<(res: MockScanResult) => void> = [];
  const tauri = installTauriMock({
    onScanStaged: () => new Promise<MockScanResult>((resolve) => {
      resolvers.push(resolve);
    }),
  });

  const geom = createOutwardTetrahedronGeometry();
  const identity = makeTransform(1);
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: identity,
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'overlap-model',
          sourcePath: 'C:\\models\\overlap.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    // Case 1: first scan finishes earlier while second scan is still running -> scanning must stay true.
    let firstEarlyPromise!: Promise<void>;
    let secondLatePromise!: Promise<void>;
    act(() => {
      firstEarlyPromise = latest!.onRunScan();
    });
    await settle(20);
    assert.equal(resolvers.length, 1, 'first scan reached scan_islands_staged');
    assert.equal(latest!.scanning, true);

    act(() => {
      secondLatePromise = latest!.onRunScan();
    });
    await settle(20);
    assert.equal(resolvers.length, 2, 'second scan reached scan_islands_staged');
    assert.equal(latest!.scanning, true);

    // Resolve superseded first scan while second is still pending.
    await act(async () => {
      resolvers[0](makeMockScanResult('v-superseded-early', 10, -10));
      await firstEarlyPromise;
    });
    assert.equal(latest!.scanning, true, 'superseded first scan must not clear scanning while second scan is in flight');
    assert.equal(latest!.voxelIslands.length, 0, 'superseded first scan must not commit stale islands');
    assert.equal(latest!.minimaIslands.length, 0, 'superseded first scan must not commit stale minima');

    // Now resolve second scan.
    await act(async () => {
      resolvers[1](makeMockScanResult('v-second-winner', 20, -20));
      await secondLatePromise;
    });
    assert.equal(latest!.scanning, false, 'scanning resets once the latest scan settles');
    assert.equal(latest!.voxelIslands[0]?.id, 'v-second-winner');
    assert.equal(latest!.minimaIslands[0]?.baseZ, -20);
    assert.equal(latest!.dragTotalMm3, 20);

    // Case 2: second scan finishes first, slower first scan finishes second -> slower first must not overwrite newer result.
    resolvers.length = 0;
    let firstSlowPromise!: Promise<void>;
    let secondFastPromise!: Promise<void>;
    act(() => {
      firstSlowPromise = latest!.onRunScan();
    });
    await settle(20);
    assert.equal(latest!.scanning, true, 'scanning must be true while first scan is in flight');
    act(() => {
      secondFastPromise = latest!.onRunScan();
    });
    await settle(20);
    assert.equal(resolvers.length, 2, 'two overlapping scans in flight');
    assert.equal(latest!.scanning, true, 'scanning must stay true while overlapping second scan is in flight');

    await act(async () => {
      resolvers[1](makeMockScanResult('v-newer', 99, -99));
      await secondFastPromise;
    });
    assert.equal(latest!.scanning, false, 'scanning resets once second scan completes');
    assert.equal(latest!.voxelIslands[0]?.id, 'v-newer');
    assert.equal(latest!.minimaIslands[0]?.baseZ, -99);
    assert.equal(latest!.minimaIslands[0]?.contact.z, -99);
    assert.equal(latest!.dragTotalMm3, 99);

    await act(async () => {
      resolvers[0](makeMockScanResult('v-stale-slower', 11, -11));
      await firstSlowPromise;
    });
    assert.equal(latest!.scanning, false, 'scanning remains false after slower stale scan settles');
    assert.equal(latest!.voxelIslands[0]?.id, 'v-newer', 'slower first scan must not overwrite newer voxelIslands');
    assert.equal(latest!.minimaIslands[0]?.baseZ, -99, 'slower first scan must not overwrite newer minimaIslands');
    assert.equal(latest!.minimaIslands[0]?.contact.z, -99, 'slower first scan must not overwrite newer minimaIslands contact');
    assert.equal(latest!.dragTotalMm3, 99, 'slower first scan must not overwrite newer dragTotalMm3');
  } finally {
    await tree?.unmount();
    geom.geometry.dispose();
    tauri.uninstall();
  }
});

test('hasTauriRuntime treats window.__TAURI_INTERNALS__ = undefined as non-Tauri runtime', async () => {
  const win = window as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(win, '__TAURI_INTERNALS__');
  const prev = win.__TAURI_INTERNALS__;
  win.__TAURI_INTERNALS__ = undefined;

  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  const emptyGeom: GeometryWithBounds = {
    geometry: new THREE.BufferGeometry(),
    bbox: new THREE.Box3(),
    center: new THREE.Vector3(),
    size: new THREE.Vector3(),
    flatteningPlanes: [],
  };
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom: emptyGeom,
          transform: makeTransform(1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'undef-tauri',
          sourcePath: 'C:\\models\\empty.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.equal(
      warnings.some((args) => String(args[0]).includes('staged native scan failed')),
      false,
      'must not invoke Tauri APIs when window.__TAURI_INTERNALS__ is undefined',
    );
  } finally {
    console.warn = origWarn;
    await tree?.unmount();
    emptyGeom.geometry.dispose();
    if (hadOwn) win.__TAURI_INTERNALS__ = prev;
    else delete win.__TAURI_INTERNALS__;
  }
});

test('a superseded fallback scan does not overwrite the newer scan and filter prefers peakAreaMm2', async () => {
  let putCount = 0;
  let scanIslandsCount = 0;
  let overhangCount = 0;
  let resolveFallbackOverhang!: () => void;
  const win = window as unknown as Record<string, unknown>;
  const prevInternals = win.__TAURI_INTERNALS__;
  const prevEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;
  let nextCallbackId = 1;

  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string) => {
      if (cmd === 'plugin:event|listen') return nextCallbackId;
      if (cmd === 'plugin:event|unlisten') return null;
      if (cmd === 'mesh_store_open_client') return 0;
      if (cmd === 'mesh_store_drop') return 0;
      if (cmd === 'mesh_store_put') {
        putCount += 1;
        return `mesh-${putCount}`;
      }
      if (cmd === 'scan_overhangs_staged') {
        overhangCount += 1;
        if (overhangCount === 1) {
          return new Promise((resolve) => {
            resolveFallbackOverhang = () => resolve({ regions: [], stability: null });
          });
        }
        return { regions: [], stability: null };
      }
      if (cmd === 'scan_islands_staged') {
        scanIslandsCount += 1;
        if (scanIslandsCount === 1) {
          throw new Error('force fallback on first scan');
        }
        return {
          voxelIslands: [
            {
              id: 'v-zero-peak',
              contact: { x: 0, y: 0, z: 1 },
              baseZ: 1,
              areaMm2: 1,
              peakAreaMm2: 0,
              maxAreaMm2: 1,
              isDetached: true,
              layerSpan: [1, 1],
            },
            {
              id: 'v-valid-peak',
              contact: { x: 2, y: 0, z: 1 },
              baseZ: 1,
              areaMm2: 0.005,
              peakAreaMm2: 0.005,
              maxAreaMm2: 0,
              isDetached: true,
              layerSpan: [1, 1],
            },
          ],
          minimaIslands: [],
          overhangIslands: [],
          stability: null,
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
    transformCallback: () => nextCallbackId++,
    unregisterCallback: () => {},
  };
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };

  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'fallback-epoch-model',
          sourcePath: 'C:\\models\\tet.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    let firstScan!: Promise<void>;
    act(() => {
      firstScan = latest!.onRunScan();
    });
    await settle(25);
    assert.equal(overhangCount, 1, 'first scan suspended inside the fallback overhang scan');
    assert.equal(putCount, 1, 'the fallback overhang pass reuses the resident mesh');

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.deepEqual(
      latest!.filteredIslands.filter((i) => i.source === 'voxel').map((v) => v.id),
      ['v-valid-peak'],
      'isDetached filter must prefer peakAreaMm2 over maxAreaMm2',
    );

    await act(async () => {
      resolveFallbackOverhang();
      await firstScan;
    });
    assert.deepEqual(
      latest!.filteredIslands.filter((i) => i.source === 'voxel').map((v) => v.id),
      ['v-valid-peak'],
      'superseded fallback scan must not overwrite the newer scan result',
    );
  } finally {
    await tree?.unmount();
    geom.geometry.dispose();
    if (prevInternals === undefined) delete win.__TAURI_INTERNALS__;
    else win.__TAURI_INTERNALS__ = prevInternals;
    if (prevEventInternals === undefined) delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
    else win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevEventInternals;
  }
});

test('a fresh pose scans itself once it settles, as a background pass', async () => {
  const tauri = installTauriMock();
  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: Awaited<ReturnType<typeof renderWithProviders>> | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: true,
          plateZ: 0,
          modelId: 'auto-scan-model',
          sourcePath: 'C:\\models\\tet.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    // Nothing is pressed: the settle timer starts the scan on its own.
    const hook = () => latest!;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !(hook().hasScanned && !hook().scanning)) {
      await settle(50);
    }

    // The background pass scans the resident mesh, uploaded once for it.
    assert.ok(
      tauri.commands.includes('scan_islands_staged'),
      `the background pass scans the resident mesh, got: ${tauri.commands.join(', ')}`,
    );
    assert.equal(tauri.stagedMeshes.length, 1, 'the resident mesh is uploaded once');
    assert.equal(hook().scanKind, 'auto', 'and reports itself as the background kind, so no dialog claims it');
    assert.equal(hook().voxelIslands.length, 1, 'and commits the islands it found');
  } finally {
    await tree?.unmount();
    geom.geometry.dispose();
    tauri.uninstall();
  }
});

test('changing overhangSelfSupportAngleDeg invalidates the scan cache and rescans with the new angle', async () => {
  updateAutoSupportSettings({ overhangSelfSupportAngleDeg: 45 });
  let scanCount = 0;
  const angles: unknown[] = [];
  const tauri = installTauriMock({
    onScanStaged: (args) => {
      scanCount += 1;
      angles.push(args.overhangSelfSupportAngleDeg);
      return makeMockScanResult(`v-angle-${scanCount}`, 10);
    },
  });

  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: MountedTree | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'angle-model',
          sourcePath: 'C:\\models\\angle.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.equal(scanCount, 1);
    assert.deepEqual(angles, [45]);
    assert.equal(latest!.voxelIslands[0]?.id, 'v-angle-1');
    const keyAt45 = latest!.poseKey;
    assert.ok(keyAt45);

    await act(async () => {
      updateAutoSupportSettings({ overhangSelfSupportAngleDeg: 40 });
    });
    assert.notEqual(latest!.poseKey, keyAt45, 'the scan key must carry the overhang angle');

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.equal(scanCount, 2, 'a changed angle must rescan instead of reusing the cached 45 degree classification');
    assert.deepEqual(angles, [45, 40]);
    assert.equal(latest!.voxelIslands[0]?.id, 'v-angle-2');

    // Restoring the original angle restores the original cached scan.
    await act(async () => {
      updateAutoSupportSettings({ overhangSelfSupportAngleDeg: 45 });
    });
    assert.equal(latest!.poseKey, keyAt45);
    assert.equal(scanCount, 2, 'restoring a cached angle must not trigger another scan');
    assert.equal(latest!.voxelIslands[0]?.id, 'v-angle-1');
  } finally {
    await act(async () => {
      updateAutoSupportSettings({ overhangSelfSupportAngleDeg: 45 });
      await tree?.unmount();
    });
    geom.geometry.dispose();
    tauri.uninstall();
  }
});

test('categoryPresets.overhang.overhangSelfSupportAngleDeg drives overhang scan angle and invalidates scan cache', async () => {
  updateAutoSupportSettings({ overhangSelfSupportAngleDeg: 45, categoryPresets: {} });
  let scanCount = 0;
  const angles: unknown[] = [];
  const tauri = installTauriMock({
    onScanStaged: (args) => {
      scanCount += 1;
      angles.push(args.overhangSelfSupportAngleDeg);
      return makeMockScanResult(`v-cat-angle-${scanCount}`, 10);
    },
  });

  const geom = createOutwardTetrahedronGeometry();
  let latest: UseIslandsReturn | null = null;
  let tree: MountedTree | null = null;

  try {
    tree = await renderWithProviders(
      <IslandsHarness
        input={{
          geom,
          transform: makeTransform(1),
          layerHeightMm: 0.05,
          supportTips: [],
          autoScan: false,
          plateZ: 0,
          modelId: 'cat-angle-model',
          sourcePath: 'C:\\models\\cat-angle.stl',
        }}
        onHook={(v) => {
          latest = v;
        }}
      />,
    );

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.equal(scanCount, 1);
    assert.deepEqual(angles, [45]);
    const keyAt45 = latest!.poseKey;

    await act(async () => {
      updateAutoSupportSettings({
        categoryPresets: { overhang: { overhangSelfSupportAngleDeg: 30 } },
      });
    });
    assert.notEqual(latest!.poseKey, keyAt45, 'overhang category angle override must update scan cache key');

    await act(async () => {
      await latest!.onRunScan();
    });
    assert.equal(scanCount, 2);
    assert.deepEqual(angles, [45, 30], 'scan must pass overhang category angle override');
  } finally {
    await act(async () => {
      updateAutoSupportSettings({ overhangSelfSupportAngleDeg: 45, categoryPresets: {} });
      await tree?.unmount();
    });
    geom.geometry.dispose();
    tauri.uninstall();
  }
});
