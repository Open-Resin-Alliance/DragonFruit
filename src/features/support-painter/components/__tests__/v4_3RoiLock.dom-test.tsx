import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { clearHistory } from '@/history/historyStore';
import { addRoot, addSupportEntity, getSnapshot, resetStore } from '@/supports/state';
import type { Roots, Trunk } from '@/supports/types';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import type { ColorSlotIndex, PaintRegion } from '../../core/types';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../../state/store';
import { registerSupportPainterHistoryHandlers } from '../../state/useSupportPainterHistoryHandlers';
import { closeRoiManagerModal, openRoiManagerModal } from '../../viewport/viewportHoverState';
import { SupportPainterPanel } from '../SupportPainterPanel';

function makeRegion(id: string, modelId: string, name: string, slotId: ColorSlotIndex, faces: number[]): PaintRegion {
  return {
    id,
    modelId,
    name,
    slotId,
    visible: true,
    locked: false,
    faceIds: new Set<number>(faces),
    subTriangleCount: faces.length,
    surfaceAreaMm2: faces.length * 10,
    createdAt: Date.now(),
  };
}

function seedTrunkSupport(id: string, modelId: string, roiId: string): void {
  const rootId = `root-${id}`;
  const root: Roots = {
    id: rootId,
    modelId,
    roiId,
    transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
    diameter: 2.0,
    diskHeight: 0.4,
    coneHeight: 0.6,
  };
  const trunk: Trunk = {
    id,
    modelId,
    roiId,
    typeId: 'trunk',
    rootId,
    segments: [{
      id: `seg-${id}`,
      diameter: 1.0,
      bottomJoint: { id: `j0-${id}`, pos: { x: 0, y: 0, z: 0 }, diameter: 1.0 },
      topJoint: { id: `j1-${id}`, pos: { x: 0, y: 0, z: 10 }, diameter: 1.0 },
    }],
  };
  addRoot(root);
  addSupportEntity('trunk', trunk);
}

test('V4.3-C3: RoiListTab & RoiManagerModal Lock button toggles lock, applies opacity 0.58 & lock badge, and blocks rename/reassign/delete', async () => {
  const modelId = 'm-dom-lock-v43';
  clearHistory();
  resetStore();
  closeRoiManagerModal();
  const unregisterHistory = registerSupportPainterHistoryHandlers();

  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId(modelId);
  const tree = getOrCreateOverlayTreeManager(modelId);

  store.addRegion(makeRegion('roi-a', modelId, 'Alpha ROI', 1, [0, 1]));
  store.addRegion(makeRegion('roi-b', modelId, 'Beta ROI', 2, [2, 3]));
  tree.paintMacroFacesBatch([0, 1], 'roi-a');
  tree.paintMacroFacesBatch([2, 3], 'roi-b');
  seedTrunkSupport('trunk-a', modelId, 'roi-a');
  seedTrunkSupport('trunk-b', modelId, 'roi-b');
  store.setActiveRegionId('roi-a');

  const rendered = await renderWithProviders(<SupportPainterPanel />);
  try {
    // 1. Sidebar RoiListTab Lock button locks selected roi-a
    const lockBtn = rendered.container.querySelector('[data-testid="roi-toolbar-lock-btn"]') as HTMLButtonElement;
    const renameBtn = rendered.container.querySelector('[data-testid="roi-toolbar-rename-btn"]') as HTMLButtonElement;
    const deleteBtn = rendered.container.querySelector('[data-testid="roi-toolbar-delete-btn"]') as HTMLButtonElement;
    assert.ok(lockBtn);
    assert.equal(lockBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(renameBtn.disabled, false);
    assert.equal(deleteBtn.disabled, false);

    await act(async () => { lockBtn.click(); });

    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-a')?.locked, true);
    assert.equal(lockBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(renameBtn.disabled, true, 'Rename must be disabled when single selected ROI is locked');
    assert.equal(deleteBtn.disabled, true, 'Delete must be disabled when all selected ROIs are locked');

    const rowA = rendered.container.querySelector('[data-testid="roi-item-roi-a"]') as HTMLElement;
    assert.equal(rowA.style.opacity, '0.58', 'Locked sidebar ROI row must have opacity 0.58');
    assert.ok(rendered.container.querySelector('[data-testid="roi-locked-badge-roi-a"]'), 'Locked badge must render');

    const selectA = rendered.container.querySelector('[data-testid="roi-stack-select-roi-a"]') as HTMLSelectElement;
    assert.equal(selectA.disabled, true, 'Locked ROI stack select must be disabled');

    // Double-click inline rename on locked ROI is blocked
    const nameSpan = rowA.querySelector('span.truncate') as HTMLElement;
    await act(async () => { nameSpan.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    assert.equal(rendered.container.querySelector('[data-testid="roi-rename-input-roi-a"]'), null);

    // 2. Open RoiManagerModal and verify lock state, styling, badge, disabled select, rename & delete
    await act(async () => { openRoiManagerModal(); });
    const modal = document.body.querySelector('[data-testid="roi-manager-modal"]') as HTMLElement;
    assert.ok(modal);

    const modalLockBtn = modal.querySelector('[data-testid="roi-modal-lock-btn"]') as HTMLButtonElement;
    const modalRenameBtn = modal.querySelector('[data-testid="roi-modal-rename-btn"]') as HTMLButtonElement;
    const modalDeleteSelBtn = modal.querySelector('[data-testid="roi-delete-selected-btn"]') as HTMLButtonElement;
    const modalRowA = modal.querySelector('[data-testid="roi-modal-row-roi-a"]') as HTMLElement;
    const modalSelectA = modal.querySelector('[data-testid="roi-modal-stack-select-roi-a"]') as HTMLSelectElement;

    assert.equal(modalLockBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(modalRenameBtn.disabled, true);
    assert.equal(modalDeleteSelBtn.disabled, true);
    assert.equal(modalRowA.style.opacity, '0.58', 'Locked modal ROI row must have opacity 0.58');
    assert.ok(modal.querySelector('[data-testid="roi-locked-badge-roi-a"]'));
    assert.equal(modalSelectA.disabled, true);

    // Select both roi-a (locked) and roi-b (unlocked) -> Delete Selected deletes ONLY roi-b
    const modalSelectAll = modal.querySelector('[data-testid="roi-select-all-btn"]') as HTMLButtonElement;
    await act(async () => { modalSelectAll.click(); });
    assert.equal(modalDeleteSelBtn.disabled, false);
    await act(async () => { modalDeleteSelBtn.click(); });

    assert.deepEqual(useSupportPainterStore.getState().regions.map((r) => r.id), ['roi-a']);
    assert.ok(getSnapshot().trunks['trunk-a'], 'Locked ROI support must survive Delete Selected');
    assert.equal(getSnapshot().trunks['trunk-b'], undefined, 'Unlocked ROI support must be removed');

    // Unlock roi-a via modal lock button
    await act(async () => { modalLockBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-a')?.locked, false);
    assert.equal(modalLockBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(modalRowA.style.opacity, '');
    assert.equal(modal.querySelector('[data-testid="roi-locked-badge-roi-a"]'), null);
    assert.equal(modalSelectA.disabled, false);
    assert.equal(modalRenameBtn.disabled, false);
    assert.equal(modalDeleteSelBtn.disabled, false);
  } finally {
    unregisterHistory();
    await rendered.unmount();
    closeRoiManagerModal();
    useSupportPainterStore.getState().resetAllPainterState();
    clearHistory();
    resetStore();
  }
});
