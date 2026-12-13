import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import * as THREE from 'three';
import { clearHistory } from '@/history/historyStore';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { getSnapshot, resetStore } from '@/supports/state';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import {
  clearIslandAnalysisSnapshot,
  publishIslandAnalysisSnapshot,
} from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { registerPainterHostBridges } from '../../builder';
import { useSupportPainterStore } from '../../state/store';
import { registerSupportPainterHistoryHandlers } from '../../state/useSupportPainterHistoryHandlers';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import { closeRoiManagerModal, openRoiManagerModal } from '../../viewport/viewportHoverState';
import { SupportPainterPanel } from '../SupportPainterPanel';

function createBvhBoxMesh(modelId: string): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(20, 20, 4, 2, 2, 1);
  geom.translate(0, 0, 14);
  geom.computeVertexNormals();
  accelerateGeometry(geom);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData = { modelId };
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeIsland(
  id: string,
  source: 'voxel' | 'minima',
  cls: 'intersection' | 'minimaOnly' | 'voxelOnly',
  x: number,
  y: number,
  z: number,
): DetectedIsland {
  return { id, source, class: cls, contact: new THREE.Vector3(x, y, z), baseZ: z };
}

test('V4.3-C4: Analysis rollup, Coincident top row, Support Islands modal defaults/lock guard, and virtual Islands ROI rendering', async () => {
  const modelId = 'dom-islands-v43';
  clearHistory();
  resetStore();
  clearAllSDFCaches();
  closeRoiManagerModal();
  clearIslandAnalysisSnapshot(modelId);
  const defaults = createDefaultSettings();
  defaults.grid.enabled = false;
  setSettings(defaults);

  const teardownBridges = registerPainterHostBridges();
  const unregisterHistory = registerSupportPainterHistoryHandlers();

  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId(modelId);

  const mesh = createBvhBoxMesh(modelId);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(0, -30, 20);
  const unregisterVp = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  let showIntersection = true;
  const coincident = [makeIsland('v-coinc-1', 'voxel', 'intersection', -3, 0, 12)];
  const minimaOnly = [makeIsland('m-only-1', 'minima', 'minimaOnly', 3, 0, 12)];
  const voxelOnly = [makeIsland('v-only-1', 'voxel', 'voxelOnly', 0, 4, 12)];

  const publishSnap = () => publishIslandAnalysisSnapshot({
    modelId,
    hasScanned: true,
    scanning: false,
    minimaIslands: minimaOnly,
    voxelIslands: [...coincident, ...voxelOnly],
    overhangIslands: [],
    orderedIslands: [...coincident, ...minimaOnly, ...voxelOnly],
    coincidentIslands: coincident,
    minimaOnlyIslands: minimaOnly,
    voxelOnlyIslands: voxelOnly,
    coincidentUnsupportedIslands: coincident,
    minimaUnsupportedIslands: minimaOnly,
    voxelUnsupportedIslands: voxelOnly,
    tableStats: {
      coincidentTotal: 3, coincidentUnsupported: 1,
      geomTotal: 4, geomUnsupported: 2,
      voxelTotal: 5, voxelUnsupported: 1,
      allTotal: 12, allUnsupported: 4,
      overhangTotal: 0, overhangUnsupported: 0,
    },
    showVoxelOnly: true,
    showMinimaOnly: true,
    showIntersection,
    showOverhangs: false,
    setShowVoxelOnly: () => {},
    setShowMinimaOnly: () => {},
    setShowIntersection: (v) => { showIntersection = v; publishSnap(); },
    setShowOverhangs: () => {},
    onRunScan: () => {},
    selectNext: () => {},
    selectPrev: () => {},
    setSelectedMarkerId: () => {},
  });
  publishSnap();

  const tree = await renderWithProviders(<SupportPainterPanel />);
  try {
    // 1. Coincident Islands is FIRST row in Analysis Layers with unsupported/total count and Eye toggle
    const section = tree.container.querySelector('[data-testid="analysis-layers-section"]') as HTMLElement;
    assert.ok(section);
    const rows = Array.from(section.querySelectorAll('[data-testid^="analysis-row-"]')).map((el) => el.getAttribute('data-testid'));
    assert.deepEqual(rows, [
      'analysis-row-coincident',
      'analysis-row-minima',
      'analysis-row-voxel',
      'analysis-row-overhangs',
    ]);
    assert.equal(section.querySelector('[data-testid="analysis-coincident-count"]')?.textContent, '1/3');

    const coincVisBtn = section.querySelector('[data-testid="analysis-coincident-visible-btn"]') as HTMLButtonElement;
    assert.equal(coincVisBtn.getAttribute('aria-pressed'), 'true');
    await act(async () => { coincVisBtn.click(); });
    assert.equal(showIntersection, false);
    assert.equal(coincVisBtn.getAttribute('aria-pressed'), 'false');

    // 2. Collapsible Analysis Layers rollup toggles body visibility
    const rollupBtn = section.querySelector('[data-testid="analysis-layers-rollup-btn"]') as HTMLButtonElement;
    assert.equal(rollupBtn.getAttribute('aria-expanded'), 'true');
    await act(async () => { rollupBtn.click(); });
    assert.equal(rollupBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(section.querySelector('[data-testid="analysis-row-coincident"]'), null);
    await act(async () => { rollupBtn.click(); });
    assert.equal(rollupBtn.getAttribute('aria-expanded'), 'true');
    assert.ok(section.querySelector('[data-testid="analysis-row-coincident"]'));

    // 3. Support Islands button opens modal with exact defaults; Cancel closes without building
    const openModalBtn = section.querySelector('[data-testid="analysis-support-islands-btn"]') as HTMLButtonElement;
    await act(async () => { openModalBtn.click(); });

    const coincToggle = document.body.querySelector('[data-testid="support-islands-toggle-coincident"]') as HTMLButtonElement;
    const minimaToggle = document.body.querySelector('[data-testid="support-islands-toggle-minima"]') as HTMLButtonElement;
    const voxelToggle = document.body.querySelector('[data-testid="support-islands-toggle-voxel"]') as HTMLButtonElement;
    const sizeSelect = document.body.querySelector('[data-testid="support-islands-size-select"]') as HTMLSelectElement;
    const cancelBtn = document.body.querySelector('[data-testid="support-islands-cancel-btn"]') as HTMLButtonElement;
    const okBtn = document.body.querySelector('[data-testid="support-islands-ok-btn"]') as HTMLButtonElement;

    assert.equal(coincToggle.getAttribute('aria-pressed'), 'true', 'Coincident defaults ON');
    assert.equal(minimaToggle.getAttribute('aria-pressed'), 'true', 'Minima defaults ON');
    assert.equal(voxelToggle.getAttribute('aria-pressed'), 'false', 'Voxel defaults OFF');
    assert.equal(sizeSelect.value, 'detail', 'Support Size defaults to detail');
    assert.equal(okBtn.disabled, false);

    await act(async () => { cancelBtn.click(); });
    assert.equal(document.body.querySelector('[data-testid="support-islands-modal-body"]'), null);
    assert.equal(useSupportPainterStore.getState().regions.length, 0);
    assert.equal(Object.keys(getSnapshot().trunks).length, 0);

    // 4. Reopen and confirm OK -> builds supports & creates virtual Islands ROI
    await act(async () => { openModalBtn.click(); });
    const okBtn2 = document.body.querySelector('[data-testid="support-islands-ok-btn"]') as HTMLButtonElement;
    await act(async () => { okBtn2.click(); });
    assert.equal(document.body.querySelector('[data-testid="support-islands-modal-body"]'), null);

    const islandsRoi = useSupportPainterStore.getState().regions.find((r) => r.kind === 'islands');
    assert.ok(islandsRoi, 'virtual Islands ROI must exist after OK');
    assert.equal(Object.values(getSnapshot().trunks).filter((t) => t.roiId === islandsRoi.id).length, 2);

    // 5. RoiListItem renders #ff0000 pip, "<N> sup", static Islands badge (no stack <select>), and disables Solo & Rebuild
    const pip = tree.container.querySelector(`[data-testid="roi-pip-${islandsRoi.id}"]`) as HTMLElement;
    assert.ok(pip);
    assert.ok(
      pip.style.backgroundColor.toLowerCase() === '#ff0000' || pip.style.backgroundColor === 'rgb(255, 0, 0)',
      `Expected red pip (#ff0000), got ${pip.style.backgroundColor}`,
    );
    assert.equal(tree.container.querySelector(`[data-testid="roi-stack-select-${islandsRoi.id}"]`), null);
    const badge = tree.container.querySelector(`[data-testid="roi-islands-badge-${islandsRoi.id}"]`);
    assert.ok(badge);
    assert.match(badge.textContent ?? '', /Islands/);
    assert.match(tree.container.querySelector(`[data-testid="roi-metrics-${islandsRoi.id}"]`)?.textContent ?? '', /2 sup/);

    const soloBtn = tree.container.querySelector('[data-testid="roi-toolbar-solo-btn"]') as HTMLButtonElement;
    const rebuildBtn = tree.container.querySelector('[data-testid="roi-toolbar-rebuild-btn"]') as HTMLButtonElement;
    assert.equal(soloBtn.disabled, true, 'Solo must be disabled for virtual Islands ROI');
    assert.equal(rebuildBtn.disabled, true, 'Rebuild must be disabled for virtual Islands ROI');

    // 6. RoiManagerModal also renders static Islands badge instead of stack <select>
    await act(async () => { openRoiManagerModal(); });
    const roiModal = document.body.querySelector('[data-testid="roi-manager-modal"]') as HTMLElement;
    assert.ok(roiModal);
    assert.equal(roiModal.querySelector(`[data-testid="roi-modal-stack-select-${islandsRoi.id}"]`), null);
    assert.ok(roiModal.querySelector(`[data-testid="roi-islands-badge-${islandsRoi.id}"]`));
    await act(async () => { closeRoiManagerModal(); });

    // 7. Locking virtual Islands ROI triggers D4 lock guard in SupportIslandsModal
    await act(async () => { useSupportPainterStore.getState().setRegionsLocked([islandsRoi.id], true); });
    await act(async () => { openModalBtn.click(); });
    assert.ok(document.body.querySelector('[data-testid="support-islands-locked-notice"]'));
    const okBtnLocked = document.body.querySelector('[data-testid="support-islands-ok-btn"]') as HTMLButtonElement;
    assert.equal(okBtnLocked.disabled, true, 'OK must be disabled when Islands ROI is locked');
  } finally {
    await tree.unmount();
    unregisterVp();
    unregisterHistory();
    teardownBridges();
    closeRoiManagerModal();
    clearIslandAnalysisSnapshot(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
    resetStore();
    clearAllSDFCaches();
    setSettings(createDefaultSettings());
  }
});
