import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';

import { IslandsPanel } from '@/components/controls/IslandsPanel';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { getSettingsSnapshot } from '@/supports/Settings/state';
import { effectiveOverhangSelfSupportAngleDeg } from '@/supports/autoSupport/settings';
import { settle, withProviders } from '@/utils/__tests__/helpers/renderDom';
import { disposeEventLoopChannel } from '@/utils/yieldToEventLoop';
import {
  ISLAND_SCAN_DEFAULTS,
  islandScanCacheKey,
  writeCachedIslandScan,
} from '@/volumeAnalysis/Islands/scanCache';
import { useIslands, type CombinedNativeScanResult } from '@/volumeAnalysis/Islands/useIslands';
import {
  useMultiModelIslands,
  type MultiModelIslandTarget,
  type UseMultiModelIslandsReturn,
} from '@/volumeAnalysis/Islands/useMultiModelIslands';

after(() => disposeEventLoopChannel());

function createTetGeom(): GeometryWithBounds {
  const positions = new Float32Array([
    0, 0, 0, 0, 4, 0, 4, 0, 0,
    0, 0, 0, 0, 0, 4, 0, 4, 0,
    0, 0, 0, 4, 0, 0, 0, 0, 4,
    4, 0, 0, 0, 4, 0, 0, 0, 4,
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!.clone();
  return {
    geometry,
    bbox,
    center: bbox.getCenter(new THREE.Vector3()),
    size: bbox.getSize(new THREE.Vector3()),
    flatteningPlanes: [],
  };
}

function makeTarget(id: string, name: string): MultiModelIslandTarget {
  return {
    id,
    name,
    sourcePath: `/tmp/${name}`,
    geometry: createTetGeom(),
    transform: {
      position: new THREE.Vector3(0, 0, 0),
      rotation: new THREE.Euler(0, 0, 0, 'ZYX'),
      scale: new THREE.Vector3(1, 1, 1),
    },
    hasRaft: false,
  };
}

function makeNativePayload(zValues: number[], xOffset: number): CombinedNativeScanResult {
  return {
    voxelIslands: zValues.map((z, idx) => ({
      id: `v${idx}`,
      contact: { x: xOffset + idx * 5, y: 0, z },
      baseZ: z,
      areaMm2: 0.5,
      peakAreaMm2: 0.5,
      layerSpan: [10, 12],
    })),
    minimaIslands: [],
    overhangIslands: [],
    stability: null,
  };
}

function seedModelCache(target: MultiModelIslandTarget, combined: CombinedNativeScanResult) {
  const key = islandScanCacheKey({
    modelId: target.id,
    sourcePath: target.sourcePath,
    geometryUuid: target.geometry.geometry.uuid,
    transform: target.transform,
    settings: {
      layerHeightMm: 0.05,
      pxMm: ISLAND_SCAN_DEFAULTS.pxMm,
      supportBufMm: ISLAND_SCAN_DEFAULTS.supportBufMm,
      connectivity: ISLAND_SCAN_DEFAULTS.connectivity,
      minimaK: ISLAND_SCAN_DEFAULTS.minimaK,
      minAreaMm2: ISLAND_SCAN_DEFAULTS.minAreaMm2,
      hasRaft: target.hasRaft,
      overhangSelfSupportAngleDeg: effectiveOverhangSelfSupportAngleDeg(getSettingsSnapshot().autoSupport),
    },
  });
  writeCachedIslandScan(key, { kind: 'native', combined });
}

function installNativeScanMock(payloads: CombinedNativeScanResult[]) {
  const win = window as unknown as Record<string, unknown>;
  const prevInternals = win.__TAURI_INTERNALS__;
  const prevEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;
  let nextCallbackId = 1;
  let scanCallCount = 0;

  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string) => {
      if (cmd === 'plugin:event|listen') return nextCallbackId;
      if (cmd === 'plugin:event|unlisten') return null;
      if (cmd === 'mesh_store_open_client') return 0;
      if (cmd === 'mesh_store_put') return `mesh-${scanCallCount}`;
      if (cmd === 'mesh_store_drop') return 0;
      if (cmd === 'scan_islands_staged') {
        const idx = Math.min(scanCallCount, payloads.length - 1);
        scanCallCount++;
        return payloads[idx];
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
    getScanCallCount: () => scanCallCount,
    restore: () => {
      if (prevInternals === undefined) delete win.__TAURI_INTERNALS__;
      else win.__TAURI_INTERNALS__ = prevInternals;
      if (prevEventInternals === undefined) delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
      else win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevEventInternals;
    },
  };
}

function MultiHarness({
  targets,
  initialActiveModelId,
  onActivateModel,
  onState,
}: {
  targets: MultiModelIslandTarget[];
  initialActiveModelId: string;
  onActivateModel: (id: string) => void;
  onState: (state: UseMultiModelIslandsReturn) => void;
}) {
  const [activeModelId, setActiveModelId] = React.useState(initialActiveModelId);
  const active = targets.find((t) => t.id === activeModelId) ?? targets[0];
  const baseIslands = useIslands({
    geom: active.geometry,
    transform: active.transform,
    layerHeightMm: 0.05,
    supportTips: [],
    plateZ: 0,
    modelId: active.id,
    sourcePath: active.sourcePath,
    hasRaft: active.hasRaft,
    autoScan: false,
    enableHotkeys: false,
  });
  const handleActivate = React.useCallback((id: string) => {
    onActivateModel(id);
    setActiveModelId(id);
  }, [onActivateModel]);
  const multi = useMultiModelIslands({
    enabled: true,
    targetModels: targets,
    baseIslands,
    activeModelId,
    onActivateModelForIsland: handleActivate,
    plateZ: 0,
  });
  onState(multi);
  return (
    <IslandsPanel
      islands={multi.islands}
      hasGeometry={true}
      modelName="selected-models"
      targetModelCount={multi.targetModelCount}
      scannedModelCount={multi.scannedModelCount}
      selectedIslandModelName={multi.selectedIslandModelName}
    />
  );
}

test('multi-model panel hydrates cached scans, steps grouped by model without double-step, activates owner model, and keeps selection across activeModelId change', async () => {
  const modelA = makeTarget('mm-hydrate-a', 'alpha.stl');
  const modelB = makeTarget('mm-hydrate-b', 'beta.stl');
  seedModelCache(modelA, makeNativePayload([9, 3], 10));
  seedModelCache(modelB, makeNativePayload([6, 1], 40));

  const activated: string[] = [];
  let latest: UseMultiModelIslandsReturn | null = null;
  const getState = (): UseMultiModelIslandsReturn => {
    assert.ok(latest);
    return latest;
  };

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      withProviders(
        <MultiHarness
          targets={[modelA, modelB]}
          initialActiveModelId={modelA.id}
          onActivateModel={(id) => activated.push(id)}
          onState={(state) => {
            latest = state;
          }}
        />,
      ),
    );
  });
  await settle(10);

  const s0 = getState();
  assert.equal(s0.scannedModelCount, 2);
  assert.equal(s0.islands.orderedIslands.length, 4);
  assert.deepEqual(
    s0.islands.orderedIslands.map((isl) => [isl.modelId, isl.baseZ]),
    [
      ['mm-hydrate-a', 3],
      ['mm-hydrate-a', 9],
      ['mm-hydrate-b', 1],
      ['mm-hydrate-b', 6],
    ],
  );
  assert.ok(container.textContent?.includes('Scan Islands (2)'));

  const nextBtn = container.querySelector('button[title="Next (N)"]') as HTMLButtonElement | null;
  const prevBtn = container.querySelector('button[title="Previous (B)"]') as HTMLButtonElement | null;
  assert.ok(nextBtn && prevBtn);

  // First Next selects alpha.stl @ z=3 (activeModelId stays alpha.stl).
  await act(async () => {
    nextBtn.click();
  });
  await settle(10);
  assert.equal(getState().selectedIslandModelName, 'alpha.stl');
  assert.deepEqual(activated, []);
  assert.ok(container.textContent?.includes('alpha.stl'));

  // Hotkey 'n' moves once (no double-step from base useIslands) to alpha.stl @ z=9.
  await act(async () => {
    window.dispatchEvent(new CustomEvent('app-hotkey-keydown', { detail: { key: 'n' } }));
  });
  await settle(10);
  const s2 = getState();
  const secondId = s2.islands.selectedMarkerId;
  assert.equal(s2.islands.orderedIslands[1].markerId, secondId);
  assert.equal(s2.selectedIslandModelName, 'alpha.stl');

  // Hotkey 'n' crosses into beta.stl @ z=1, activates beta.stl, and keeps selection intact.
  await act(async () => {
    window.dispatchEvent(new CustomEvent('app-hotkey-keydown', { detail: { key: 'n' } }));
  });
  await settle(10);
  const s3 = getState();
  const thirdId = s3.islands.selectedMarkerId;
  assert.equal(s3.islands.orderedIslands[2].markerId, thirdId);
  assert.equal(s3.selectedIslandModelName, 'beta.stl');
  assert.deepEqual(activated, ['mm-hydrate-b']);
  assert.ok(container.textContent?.includes('beta.stl'));

  // Previous (B) returns to alpha.stl @ z=9 and re-activates alpha.stl.
  await act(async () => {
    window.dispatchEvent(new CustomEvent('app-hotkey-keydown', { detail: { key: 'b' } }));
  });
  await settle(10);
  const s4 = getState();
  assert.equal(s4.islands.selectedMarkerId, secondId);
  assert.equal(s4.selectedIslandModelName, 'alpha.stl');
  assert.deepEqual(activated, ['mm-hydrate-b', 'mm-hydrate-a']);

  await act(async () => {
    root.unmount();
  });
  container.remove();
});

test('multi-model Scan Islands button scans unscanned models sequentially and force-rescans all when already cached', async () => {
  const modelA = makeTarget('mm-scan-a', 'one.stl');
  const modelB = makeTarget('mm-scan-b', 'two.stl');
  const mock = installNativeScanMock([
    makeNativePayload([4], 10),
    makeNativePayload([2, 7], 30),
    makeNativePayload([5], 10),
    makeNativePayload([8], 30),
  ]);

  let latest: UseMultiModelIslandsReturn | null = null;
  const getState = (): UseMultiModelIslandsReturn => {
    assert.ok(latest);
    return latest;
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      withProviders(
        <MultiHarness
          targets={[modelA, modelB]}
          initialActiveModelId={modelA.id}
          onActivateModel={() => {}}
          onState={(state) => {
            latest = state;
          }}
        />,
      ),
    );
  });
  await settle(10);

  const findScanButton = () => Array.from(container.querySelectorAll('button')).find(
    (btn) => btn.textContent?.includes('Scan Islands (2)'),
  ) as HTMLButtonElement | undefined;

  const scanBtn = findScanButton();
  assert.ok(scanBtn);

  await act(async () => {
    scanBtn.click();
  });
  await settle(25);

  assert.equal(mock.getScanCallCount(), 2);
  const afterFirst = getState();
  assert.equal(afterFirst.scannedModelCount, 2);
  assert.equal(afterFirst.islands.orderedIslands.length, 3);

  // Clicking again when all models are already cached force-rescans both models.
  const rescanBtn = findScanButton();
  assert.ok(rescanBtn);
  await act(async () => {
    rescanBtn.click();
  });
  await settle(25);

  assert.equal(mock.getScanCallCount(), 4);
  assert.equal(getState().islands.orderedIslands.length, 2);

  await act(async () => {
    root.unmount();
  });
  container.remove();
  mock.restore();
});
