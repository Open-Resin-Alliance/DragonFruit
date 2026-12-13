import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import * as THREE from 'three';
import { clearHistory, undo } from '@/history/historyStore';
import { addRoot, addSupportEntity, getSnapshot, resetStore } from '@/supports/state';
import type { Roots, Trunk } from '@/supports/types';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import {
  clearIslandAnalysisSnapshot,
  publishIslandAnalysisSnapshot,
} from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { ColorSlotIndex, PaintRegion } from '../../core/types';
import { getOrCreateOverlayTreeManager, peekOverlayTreeManager, useSupportPainterStore } from '../../state/store';
import { registerSupportPainterHistoryHandlers } from '../../state/useSupportPainterHistoryHandlers';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import {
  clearModelDirtySinceBuild,
  clearViewportTransientState,
  closeRoiManagerModal,
  getOverhangHighlightPulse,
  resetTransientPainterModes,
  setOverhangHighlightPulse,
} from '../../viewport/viewportHoverState';
import { SupportPainterPanel } from '../SupportPainterPanel';

function seedTrunkSupport(id: string, modelId: string, roiId: string): void {
  const rootId = `root-${id}`;
  const root: Roots = {
    id: rootId, modelId, roiId,
    transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
    diameter: 2.0, diskHeight: 0.4, coneHeight: 0.6,
  };
  const trunk: Trunk = {
    id, modelId, roiId, typeId: 'trunk', rootId,
    segments: [{
      id: `seg-${id}`, diameter: 1.0,
      bottomJoint: { id: `j0-${id}`, pos: { x: 0, y: 0, z: 0 }, diameter: 1.0 },
      topJoint: { id: `j1-${id}`, pos: { x: 0, y: 0, z: 10 }, diameter: 1.0 },
    }],
  };
  addRoot(root);
  addSupportEntity('trunk', trunk);
}

function makeRegion(
  id: string, modelId: string, name: string, slotId: ColorSlotIndex,
  faces: number[], areaMm2: number, minZ?: number, worldCenter?: [number, number, number],
): PaintRegion {
  return {
    id, modelId, name, slotId, visible: true, locked: false,
    faceIds: new Set<number>(faces), subTriangleCount: faces.length, surfaceAreaMm2: areaMm2,
    ...(minZ !== undefined ? { minZ } : {}),
    ...(worldCenter !== undefined ? { worldCenter } : {}),
    createdAt: Date.now(),
  };
}

function createTestMesh(): THREE.Mesh {
  const geom = new THREE.BoxGeometry(10, 10, 10);
  geom.translate(0, 0, 12);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

test('ROI multi-select, Sort by Z, 1-step atomic Delete Selected & Delete Filtered, 2-line single-toolbar list, Stack hover tooltip, and portaled RoiManagerModal', async () => {
  const modelId = 'model-roi-manager-v41';
  resetStore();
  clearHistory();
  resetTransientPainterModes();
  clearViewportTransientState();
  clearIslandAnalysisSnapshot(modelId);
  const unregisterHistory = registerSupportPainterHistoryHandlers();

  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId(modelId);
  // Configure Slot 2 with Chunky Solid (mixed Anchor / Structure / Detail stages)
  store.applyPipelinePresetToSlot(2, 'chunky-solid');

  const mesh = createTestMesh();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  const unregisterVp = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  const overlayTree = getOrCreateOverlayTreeManager(modelId);
  overlayTree.paintMacroFacesBatch([0, 1], 'roi-high');
  overlayTree.paintMacroFacesBatch([2, 3, 4], 'roi-low');
  overlayTree.paintMacroFacesBatch([5, 6], 'roi-mid');

  store.addRegion(makeRegion('roi-high', modelId, 'Top Crest', 1, [0, 1], 24.5, 18.4, [0, 0, 20]));
  store.addRegion(makeRegion('roi-low', modelId, 'Chin Lip', 2, [2, 3, 4], 42.0, 2.1, [0, 0, 4]));
  // Legacy region without explicit minZ falls back to worldCenter[2] = 9.5
  store.addRegion(makeRegion('roi-mid', modelId, 'Belly Ridge', 1, [5, 6], 15.0, undefined, [0, 0, 9.5]));

  seedTrunkSupport('trunk-high', modelId, 'roi-high');
  seedTrunkSupport('trunk-low', modelId, 'roi-low');
  seedTrunkSupport('trunk-mid', modelId, 'roi-mid');

  const tree = await renderWithProviders(<SupportPainterPanel />);

  try {
    // 1. De-cluttered 2-line single-toolbar ROI list: ZERO per-row action buttons
    assert.ok(tree.container.querySelector('[data-testid="roi-list-toolbar"]'), 'Shared toolbar must render at list top');
    assert.ok(tree.container.querySelector('[data-testid="roi-toolbar-rename-btn"]'));
    assert.ok(tree.container.querySelector('[data-testid="roi-toolbar-focus-btn"]'));
    assert.ok(tree.container.querySelector('[data-testid="roi-toolbar-solo-btn"]'));
    assert.ok(tree.container.querySelector('[data-testid="roi-toolbar-rebuild-btn"]'));
    assert.ok(tree.container.querySelector('[data-testid="roi-toolbar-delete-btn"]'));
    assert.equal(tree.container.querySelectorAll('[role="switch"]').length, 0, 'Zero role="switch" toggles allowed');

    const rowLow = tree.container.querySelector('[data-testid="roi-item-roi-low"]') as HTMLElement;
    assert.ok(rowLow);
    assert.equal(rowLow.querySelector('[data-testid="roi-delete-roi-low"]'), null, 'No per-row Delete button');
    assert.equal(rowLow.querySelector('[data-testid="roi-focus-roi-low"]'), null, 'No per-row Focus button');
    assert.equal(rowLow.querySelector('[data-testid="roi-isolate-roi-low"]'), null, 'No per-row Solo button');
    assert.match(rowLow.textContent ?? '', /3 tris · 42\.0 mm²/, 'Line 1 shows Triangles · Area');

    // Stack selector on Line 2 has hover tooltip with stage types & mixed sizes for Chunky Solid
    const stackSelectLow = rowLow.querySelector('[data-testid="roi-stack-select-roi-low"]') as HTMLSelectElement;
    assert.ok(stackSelectLow, 'Line 2 must render compact Stack Name select');
    const lowTooltip = stackSelectLow.getAttribute('title') ?? '';
    assert.match(lowTooltip, /Perimeter/i);
    assert.match(lowTooltip, /Infill/i);
    assert.match(lowTooltip, /Minima/i);
    assert.match(lowTooltip, /Anchor/i);
    assert.match(lowTooltip, /Structure/i);
    assert.match(lowTooltip, /Detail/i);

    // 2. Sort by Z ascending/descending (using minZ and worldCenter[2] fallback)
    const sortZBtn = tree.container.querySelector('[data-testid="roi-sort-z-btn"]') as HTMLButtonElement;
    assert.ok(sortZBtn);
    await act(async () => { sortZBtn.click(); });
    const idsAsc = Array.from(tree.container.querySelectorAll('[data-testid^="roi-item-"]')).map((el) => el.getAttribute('data-testid'));
    assert.deepEqual(idsAsc, ['roi-item-roi-low', 'roi-item-roi-mid', 'roi-item-roi-high']);

    await act(async () => { sortZBtn.click(); });
    const idsDesc = Array.from(tree.container.querySelectorAll('[data-testid^="roi-item-"]')).map((el) => el.getAttribute('data-testid'));
    assert.deepEqual(idsDesc, ['roi-item-roi-high', 'roi-item-roi-mid', 'roi-item-roi-low']);

    // Switch back to Z ascending for Shift/Ctrl multi-select verification
    await act(async () => { sortZBtn.click(); }); // default
    await act(async () => { sortZBtn.click(); }); // z-asc: roi-low, roi-mid, roi-high

    // 3. Plain click, Ctrl-click, and Shift-click multi-select in sorted list order
    const getRow = (id: string) => tree.container.querySelector(`[data-testid="roi-item-${id}"]`) as HTMLElement;
    await act(async () => { getRow('roi-low').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    assert.deepEqual(useSupportPainterStore.getState().selectedRegionIds, ['roi-low']);

    await act(async () => { getRow('roi-high').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); });
    assert.deepEqual(useSupportPainterStore.getState().selectedRegionIds, ['roi-low', 'roi-high']);

    // Ctrl-click toggles off roi-high, then Shift-click selects contiguous range [roi-low..roi-high]
    await act(async () => { getRow('roi-high').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); });
    assert.deepEqual(useSupportPainterStore.getState().selectedRegionIds, ['roi-low']);

    await act(async () => { getRow('roi-high').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })); });
    assert.deepEqual(useSupportPainterStore.getState().selectedRegionIds, ['roi-low', 'roi-mid', 'roi-high']);

    // Select 2 of 3 (roi-low + roi-mid) and click shared toolbar Delete -> 1 atomic undo step
    await act(async () => { getRow('roi-low').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await act(async () => { getRow('roi-mid').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); });
    assert.deepEqual(useSupportPainterStore.getState().selectedRegionIds, ['roi-low', 'roi-mid']);

    const toolbarDeleteBtn = tree.container.querySelector('[data-testid="roi-toolbar-delete-btn"]') as HTMLButtonElement;
    await act(async () => { toolbarDeleteBtn.click(); });

    assert.deepEqual(useSupportPainterStore.getState().regions.map((r) => r.id), ['roi-high']);
    assert.equal(peekOverlayTreeManager(modelId)?.getFaceCount(), 2, 'Deleted ROI tree faces cleared');
    assert.equal(getSnapshot().trunks['trunk-low'], undefined);
    assert.equal(getSnapshot().trunks['trunk-mid'], undefined);
    assert.ok(getSnapshot().trunks['trunk-high'], 'Unselected ROI support preserved');

    // Single undo() restores BOTH deleted ROIs + their supports + tree faces!
    await act(async () => { undo(); });
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.equal(peekOverlayTreeManager(modelId)?.getFaceCount(), 7);
    assert.ok(getSnapshot().trunks['trunk-low']);
    assert.ok(getSnapshot().trunks['trunk-mid']);
    assert.ok(getSnapshot().trunks['trunk-high']);

    // 4. Portaled z-50 RoiManagerModal: search, slot filter, Sort by Z, Select All/Invert/Clear, Bulk Reassign, Delete Filtered, Escape close
    const openModalBtn = tree.container.querySelector('[data-testid="open-roi-manager-modal-btn"]') as HTMLButtonElement;
    assert.ok(openModalBtn);
    await act(async () => { openModalBtn.click(); });

    const modal = document.body.querySelector('[data-testid="roi-manager-modal"]') as HTMLElement;
    assert.ok(modal, 'RoiManagerModal must portal onto document.body');
    assert.equal(tree.container.contains(modal), false);
    assert.equal(modal.querySelectorAll('[role="switch"]').length, 0);

    // Sort by Z inside modal
    const modalSort = modal.querySelector('[data-testid="roi-manager-sort-select"]') as HTMLSelectElement;
    await act(async () => { setSelectValue(modalSort, 'z-asc'); });
    const modalRowIds = Array.from(modal.querySelectorAll('[data-testid^="roi-modal-row-"]')).map((el) => el.getAttribute('data-testid'));
    assert.deepEqual(modalRowIds, ['roi-modal-row-roi-low', 'roi-modal-row-roi-mid', 'roi-modal-row-roi-high']);

    // Select All / Clear / Invert
    const selectAllBtn = modal.querySelector('[data-testid="roi-select-all-btn"]') as HTMLButtonElement;
    const clearSelBtn = modal.querySelector('[data-testid="roi-select-clear-btn"]') as HTMLButtonElement;
    const invertSelBtn = modal.querySelector('[data-testid="roi-select-invert-btn"]') as HTMLButtonElement;
    await act(async () => { selectAllBtn.click(); });
    assert.equal(useSupportPainterStore.getState().selectedRegionIds.length, 3);
    await act(async () => { clearSelBtn.click(); });
    assert.equal(useSupportPainterStore.getState().selectedRegionIds.length, 0);
    await act(async () => {
      (modal.querySelector('[data-testid="roi-modal-row-roi-low"]') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => { invertSelBtn.click(); });
    assert.deepEqual(useSupportPainterStore.getState().selectedRegionIds, ['roi-mid', 'roi-high']);

    // Bulk reassign stack for selected (roi-mid + roi-high -> Detail preset -> routes to Slot 3)
    const bulkReassign = modal.querySelector('[data-testid="roi-bulk-reassign-select"]') as HTMLSelectElement;
    await act(async () => { setSelectValue(bulkReassign, 'preset:detail'); });
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-mid')?.slotId, 3);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-high')?.slotId, 3);
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-low')?.slotId, 2);

    // Filter by Slot 3 -> only roi-mid + roi-high visible -> Delete Filtered removes ONLY those 2 in 1 undo step
    const modalSlotFilter = modal.querySelector('[data-testid="roi-manager-slot-filter"]') as HTMLSelectElement;
    await act(async () => { setSelectValue(modalSlotFilter, '3'); });
    const deleteFilteredBtn = modal.querySelector('[data-testid="roi-delete-filtered-btn"]') as HTMLButtonElement;
    await act(async () => { deleteFilteredBtn.click(); });
    assert.deepEqual(useSupportPainterStore.getState().regions.map((r) => r.id), ['roi-low']);
    assert.equal(getSnapshot().trunks['trunk-mid'], undefined);
    assert.equal(getSnapshot().trunks['trunk-high'], undefined);
    assert.ok(getSnapshot().trunks['trunk-low'], 'Unfiltered ROI support preserved');

    // Single undo() restores both filtered ROIs + their supports
    await act(async () => { undo(); });
    assert.equal(useSupportPainterStore.getState().regions.length, 3);
    assert.ok(getSnapshot().trunks['trunk-mid']);
    assert.ok(getSnapshot().trunks['trunk-high']);

    // Escape closes RoiManagerModal via useEscapeToClose
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keydown', { detail: { key: 'Escape' } }));
    });
    assert.equal(document.body.querySelector('[data-testid="roi-manager-modal"]'), null, 'Escape must close RoiManagerModal');
  } finally {
    unregisterVp();
    unregisterHistory();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    closeRoiManagerModal();
    clearIslandAnalysisSnapshot(modelId);
    resetTransientPainterModes();
    clearViewportTransientState();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
    clearHistory();
    resetStore();
  }
});

test('Overhang rollup 200ms delayed hover (cancels on early leave) and immediate click pulse without clashing with Eye or Promote buttons', async () => {
  const modelId = 'model-overhang-pulse-v41';
  resetStore();
  resetTransientPainterModes();
  clearViewportTransientState();
  setOverhangHighlightPulse(null);
  clearIslandAnalysisSnapshot(modelId);

  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId(modelId);

  const mesh = createTestMesh();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  const unregisterVp = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  let showOverhangs = false;
  const publish = () => publishIslandAnalysisSnapshot({
    modelId, hasScanned: true, scanning: false,
    minimaIslands: [], voxelIslands: [],
    overhangIslands: [{ id: 'oh-1', source: 'overhang', contact: new THREE.Vector3(0, 0, 7), baseZ: 7, triangleIds: [6, 7], areaMm2: 100 }],
    orderedIslands: [],
    tableStats: { voxelTotal: 0, voxelUnsupported: 0, geomTotal: 0, geomUnsupported: 0, coincidentTotal: 0, coincidentUnsupported: 0, allTotal: 0, allUnsupported: 0, overhangTotal: 1, overhangUnsupported: 1 },
    showVoxelOnly: true, showMinimaOnly: true, showIntersection: true, showOverhangs,
    setShowVoxelOnly: () => {}, setShowMinimaOnly: () => {}, setShowIntersection: () => {},
    setShowOverhangs: (v) => { showOverhangs = v; publish(); },
    onRunScan: () => {}, selectNext: () => {}, selectPrev: () => {}, setSelectedMarkerId: () => {},
  });

  publish();
  const tree = await renderWithProviders(<SupportPainterPanel />);

  try {
    const overhangRow = tree.container.querySelector('[data-testid="analysis-row-overhangs"]') as HTMLElement;
    assert.ok(overhangRow);

    // 1. Hover < 150ms and leave at 100ms cancels delayed hover cleanly
    await act(async () => { overhangRow.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); });
    await wait(100);
    assert.equal(getOverhangHighlightPulse(modelId), null, 'Must not activate pulse before 200ms');
    await act(async () => { overhangRow.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })); });
    await wait(160);
    assert.equal(getOverhangHighlightPulse(modelId), null, 'Early pointerleave must cancel pending 200ms hover timer');

    // 2. Sustained hover >= 220ms activates hover highlight pulse; leave clears it
    await act(async () => { overhangRow.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); });
    await wait(240);
    const hoverPulse = getOverhangHighlightPulse(modelId);
    assert.ok(hoverPulse, 'Sustained >= 200ms hover must activate overhang pulse');
    assert.equal(hoverPulse.mode, 'hover');
    assert.deepEqual(Array.from(hoverPulse.faceIds).sort((a, b) => a - b), [6, 7]);

    await act(async () => { overhangRow.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })); });
    assert.equal(getOverhangHighlightPulse(modelId), null, 'pointerleave must clear hover mode pulse');

    // 3. Clicking Eye or Promote buttons must NOT trigger row pulse
    const eyeBtn = tree.container.querySelector('[data-testid="analysis-overhangs-visible-btn"]') as HTMLButtonElement;
    await act(async () => { eyeBtn.click(); });
    assert.equal(showOverhangs, true);
    assert.equal(getOverhangHighlightPulse(modelId), null, 'Eye button must not trigger click pulse');

    const promoteBtn = tree.container.querySelector('[data-testid="overhang-promote-mode-btn"]') as HTMLButtonElement;
    await act(async () => { promoteBtn.click(); });
    assert.equal(getOverhangHighlightPulse(modelId), null, 'Promote button must not trigger click pulse');

    // 4. Clicking the Overhang rollup row immediately triggers mode === 'pulse'
    await act(async () => { overhangRow.click(); });
    const clickPulse = getOverhangHighlightPulse(modelId);
    assert.ok(clickPulse, 'Clicking overhang rollup row must immediately activate pulse');
    assert.equal(clickPulse.mode, 'pulse');
    assert.deepEqual(Array.from(clickPulse.faceIds).sort((a, b) => a - b), [6, 7]);
  } finally {
    unregisterVp();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    clearIslandAnalysisSnapshot(modelId);
    resetTransientPainterModes();
    clearViewportTransientState();
    setOverhangHighlightPulse(null);
    useSupportPainterStore.getState().resetAllPainterState();
    resetStore();
  }
});
