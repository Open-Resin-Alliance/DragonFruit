import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import * as THREE from 'three';
import { clearHistory } from '@/history/historyStore';
import { clearAllSDFCaches } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { setSettings } from '@/supports/Settings/state';
import { createDefaultSettings } from '@/supports/Settings/types';
import { resetStore } from '@/supports/state';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import {
  clearIslandAnalysisSnapshot,
  publishIslandAnalysisSnapshot,
} from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { registerPainterHostBridges } from '../../builder';
import type { PaintRegion } from '../../core/types';
import { useSupportPainterStore } from '../../state/store';
import { registerSupportPainterHistoryHandlers } from '../../state/useSupportPainterHistoryHandlers';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import { closeRoiManagerModal, openRoiManagerModal } from '../../viewport/viewportHoverState';
import { SupportPainterPanel } from '../SupportPainterPanel';

function createBoxMesh(modelId: string): THREE.Mesh {
  initializeBVH();
  const geom = new THREE.BoxGeometry(24, 24, 4, 2, 2, 1);
  geom.translate(0, 0, 14);
  geom.computeVertexNormals();
  accelerateGeometry(geom);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData = { modelId };
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeRegion(modelId: string, id: string, name: string, slotId: 1 | 2): PaintRegion {
  return {
    id,
    modelId,
    name,
    slotId,
    visible: true,
    locked: false,
    faceIds: new Set([0, 1]),
    subTriangleCount: 2,
    surfaceAreaMm2: 12.5,
    minZ: 12,
    createdAt: 1000,
  };
}

test('V4.4-C2 DOM: SupportIslandsModal D1/D2 toggles & hydration, RoiListTab consolidation toolbar, and RoiManagerModal Lock All + consolidation bar', async () => {
  const modelId = 'dom-v44-cons';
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
  store.addRegion(makeRegion(modelId, 'r-1', 'Alpha', 1));
  store.addRegion(makeRegion(modelId, 'r-2', 'Beta', 2));
  store.setActiveRegionId('r-1');

  const mesh = createBoxMesh(modelId);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(0, -30, 20);
  const unregisterVp = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  const coincident: DetectedIsland[] = [
    { id: 'c-1', source: 'voxel', class: 'intersection', contact: new THREE.Vector3(-4, 0, 12), baseZ: 12 },
    { id: 'c-2', source: 'voxel', class: 'intersection', contact: new THREE.Vector3(4, 0, 12), baseZ: 12 },
  ];
  publishIslandAnalysisSnapshot({
    modelId,
    hasScanned: true,
    scanning: false,
    minimaIslands: [],
    voxelIslands: coincident,
    overhangIslands: [],
    orderedIslands: coincident,
    coincidentIslands: coincident,
    minimaOnlyIslands: [],
    voxelOnlyIslands: [],
    coincidentUnsupportedIslands: coincident,
    minimaUnsupportedIslands: [],
    voxelUnsupportedIslands: [],
    tableStats: {
      coincidentTotal: 2, coincidentUnsupported: 2,
      geomTotal: 0, geomUnsupported: 0,
      voxelTotal: 0, voxelUnsupported: 0,
      allTotal: 2, allUnsupported: 2,
      overhangTotal: 0, overhangUnsupported: 0,
    },
    showVoxelOnly: true,
    showMinimaOnly: true,
    showIntersection: true,
    showOverhangs: false,
    setShowVoxelOnly: () => {},
    setShowMinimaOnly: () => {},
    setShowIntersection: () => {},
    setShowOverhangs: () => {},
    onRunScan: () => {},
    selectNext: () => {},
    selectPrev: () => {},
    setSelectedMarkerId: () => {},
  });

  const tree = await renderWithProviders(<SupportPainterPanel />);
  try {
    // 1. SupportIslandsModal defaults ON for consolidate & autoBrace (D2), shows locked-host note (D1), hydrates on reopen
    const openIslandsBtn = tree.container.querySelector('[data-testid="analysis-support-islands-btn"]') as HTMLButtonElement;
    await act(async () => { openIslandsBtn.click(); });

    const consToggle = document.body.querySelector('[data-testid="support-islands-toggle-consolidate"]') as HTMLButtonElement;
    const braceToggle = document.body.querySelector('[data-testid="support-islands-toggle-autobrace"]') as HTMLButtonElement;
    assert.equal(consToggle.getAttribute('aria-pressed'), 'true', 'Consolidation defaults ON (D2)');
    assert.equal(braceToggle.getAttribute('aria-pressed'), 'true', 'AutoBrace defaults ON (D2)');
    assert.ok(document.body.querySelector('[data-testid="support-islands-locked-host-note"]'), 'Locked-host note shown when ON (D1)');

    // Toggling consolidation OFF hides the note, then turning autoBrace OFF and clicking OK persists into virtualIslandMeta
    await act(async () => { consToggle.click(); });
    assert.equal(consToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(document.body.querySelector('[data-testid="support-islands-locked-host-note"]'), null);
    await act(async () => { braceToggle.click(); });
    assert.equal(braceToggle.getAttribute('aria-pressed'), 'false');

    const okBtn = document.body.querySelector('[data-testid="support-islands-ok-btn"]') as HTMLButtonElement;
    await act(async () => { okBtn.click(); });
    const islandsRoi = useSupportPainterStore.getState().regions.find((r) => r.kind === 'islands');
    assert.equal(islandsRoi?.virtualIslandMeta?.consolidateLeafBranch, false);
    assert.equal(islandsRoi?.virtualIslandMeta?.autoBrace, false);

    // Reopen modal -> hydrates saved virtualIslandMeta (both OFF)
    await act(async () => { openIslandsBtn.click(); });
    const consToggle2 = document.body.querySelector('[data-testid="support-islands-toggle-consolidate"]') as HTMLButtonElement;
    const braceToggle2 = document.body.querySelector('[data-testid="support-islands-toggle-autobrace"]') as HTMLButtonElement;
    assert.equal(consToggle2.getAttribute('aria-pressed'), 'false', 'Hydrates consolidateLeafBranch=false on reopen');
    assert.equal(braceToggle2.getAttribute('aria-pressed'), 'false', 'Hydrates autoBrace=false on reopen');
    const cancelBtn = document.body.querySelector('[data-testid="support-islands-cancel-btn"]') as HTMLButtonElement;
    await act(async () => { cancelBtn.click(); });

    // 2. RoiListTab sidebar consolidation button toggles region.consolidateLeafBranch and shows badge
    await act(async () => { useSupportPainterStore.getState().setActiveRegionId('r-1'); });
    const sidebarConsBtn = tree.container.querySelector('[data-testid="roi-toolbar-consolidate-btn"]') as HTMLButtonElement;
    assert.ok(sidebarConsBtn);
    assert.equal(sidebarConsBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(tree.container.querySelector('[data-testid="roi-consolidated-badge-r-1"]'), null);

    await act(async () => { sidebarConsBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'r-1')?.consolidateLeafBranch, true);
    assert.equal(sidebarConsBtn.getAttribute('aria-pressed'), 'true');
    assert.ok(tree.container.querySelector('[data-testid="roi-consolidated-badge-r-1"]'), 'Sidebar row renders consolidated badge');

    // 3. RoiManagerModal renders Lock All, Selected consolidate, Onto Locked ROIs, Global Consolidation, and locked-host note
    await act(async () => { openRoiManagerModal(); });
    const modal = document.body.querySelector('[data-testid="roi-manager-modal"]') as HTMLElement;
    assert.ok(modal);

    const lockAllBtn = modal.querySelector('[data-testid="roi-modal-lock-all-btn"]') as HTMLButtonElement;
    assert.ok(lockAllBtn);
    assert.equal(lockAllBtn.getAttribute('aria-pressed'), 'false');
    await act(async () => { lockAllBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.every((r) => r.locked), true, 'Lock All locks every region');
    assert.equal(lockAllBtn.getAttribute('aria-pressed'), 'true');
    await act(async () => { lockAllBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.every((r) => !r.locked), true, 'Unlock All unlocks every region');

    const selConsBtn = modal.querySelector('[data-testid="roi-modal-consolidate-selected-btn"]') as HTMLButtonElement;
    const lockedToggle = modal.querySelector('[data-testid="roi-modal-consolidate-locked-toggle"]') as HTMLButtonElement;
    const globalToggle = modal.querySelector('[data-testid="roi-modal-consolidate-global-toggle"]') as HTMLButtonElement;
    assert.ok(selConsBtn && lockedToggle && globalToggle);
    assert.equal(modal.querySelector('[data-testid="roi-modal-locked-host-note"]'), null);

    await act(async () => { lockedToggle.click(); });
    assert.equal(useSupportPainterStore.getState().consolidateOntoLockedRois, true);
    assert.ok(modal.querySelector('[data-testid="roi-modal-locked-host-note"]'), 'Locked-host note shown when Onto Locked ROIs ON');

    await act(async () => { globalToggle.click(); });
    assert.equal(useSupportPainterStore.getState().globalLeafBranchConsolidation, true);

    await act(async () => { selConsBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'r-1')?.consolidateLeafBranch, false);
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
