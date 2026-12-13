import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { useSupportPainterStore } from '../../state/store';
import {
  clearModelDirtySinceBuild,
  closePlacementStackModal,
  closeRoiManagerModal,
  openPlacementStackModal,
  openRoiManagerModal,
} from '../../viewport/viewportHoverState';
import { PlacementStackModal } from '../PlacementStackModal';
import { SupportPainterPanel } from '../SupportPainterPanel';

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

test('RoiListItem and RoiManagerModal use borderless ui-select-filled dropdowns with all presets, zero [#], and Support Blocker last', async () => {
  const modelId = 'dom-roi-stack-m1';
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId(modelId);
  store.saveSlotAsCustomPreset(1, 'Studio Custom');
  store.addRegion({
    id: 'roi-a',
    modelId,
    name: 'Front Edge #1',
    slotId: 1,
    visible: true,
    locked: false,
    faceIds: new Set([0, 1]),
    subTriangleCount: 2,
    surfaceAreaMm2: 12,
    createdAt: Date.now(),
  });

  const tree = await renderWithProviders(<SupportPainterPanel />);
  try {
    const rowSelect = tree.container.querySelector('[data-testid="roi-stack-select-roi-a"]') as HTMLSelectElement | null;
    assert.ok(rowSelect, 'RoiListItem stack select must render');
    assert.equal(rowSelect.classList.contains('ui-select-filled'), true, 'RoiListItem select must use ui-select-filled');

    const rowOptions = Array.from(rowSelect.options);
    assert.ok(rowOptions.length >= 12, 'Must include 10 built-in + 1 custom + Support Blocker');
    assert.equal(rowOptions[rowOptions.length - 1].value, 'blocker', 'Support Blocker must be last');
    for (const opt of rowOptions) {
      // i18n-ignore: test assertion
      assert.equal(/\[\d+\]/.test(opt.textContent ?? ''), false, `No [#] allowed in option: ${opt.textContent}`);
    }

    // Select Dense Infill (Detail) on ROI A
    await act(async () => { setSelectValue(rowSelect, 'preset:dense-infill'); });
    const updated = useSupportPainterStore.getState().regions.find((r) => r.id === 'roi-a');
    assert.equal(updated?.stackOverride?.presetId, 'dense-infill');

    // Verify RoiManagerModal row select also uses ui-select-filled and has Support Blocker last
    await act(async () => { openRoiManagerModal(); });
    const modal = document.body.querySelector('[data-testid="roi-manager-modal"]') as HTMLElement | null;
    assert.ok(modal);
    const modalRowSelect = modal.querySelector('[data-testid="roi-modal-stack-select-roi-a"]') as HTMLSelectElement | null;
    assert.ok(modalRowSelect);
    assert.equal(modalRowSelect.classList.contains('ui-select-filled'), true, 'RoiManagerModal row select must use ui-select-filled');
    assert.equal(modalRowSelect.options[modalRowSelect.options.length - 1].value, 'blocker');
  } finally {
    await tree.unmount();
    closeRoiManagerModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('PlacementStackModal shows Placement Stack Presets label, widened >=260px preset select, and SlotAssociatedBrushCard for any slot (0..9) with 0 role=switch', async () => {
  const modelId = 'dom-slot-brush-m2';
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId(modelId);

  const tree = await renderWithProviders(<PlacementStackModal />);
  try {
    await act(async () => { openPlacementStackModal(1, 'slots'); });
    const modal = document.body.querySelector('[data-testid="placement-stack-modal"]') as HTMLElement;
    assert.ok(modal);

    // Item #12: PlacementStackRail renders "Placement Stack Presets" rollup & locked Slot 1 badge
    const presetsRollup = modal.querySelector('[data-testid="modal-rail-presets-rollup"]') as HTMLElement;
    assert.ok(presetsRollup, 'Placement Stack Presets rollup must render');
    assert.match(presetsRollup.textContent ?? '', /Placement Stack Presets/);
    assert.ok(modal.querySelector('[data-testid="builtin-slot-locked-badge"]'), 'Built-in Slot 1 must show locked badge');
    assert.ok(modal.querySelector('[data-testid="modal-slot-sidebar-visible-1"]'), 'Built-in Slot 1 must show Show in Sidebar toggle');

    // Item #12a: editor-preset-select has minWidth >= 260 and w-64 sm:w-72
    // i18n-ignore: test selector
    const presetSelect = modal.querySelector('[aria-label="Slot placement preset"]') as HTMLElement | null;
    assert.ok(presetSelect, 'editor preset select must render');
    assert.ok(presetSelect.className.includes('w-64'), 'editor preset select must use w-64');
    assert.ok(parseInt(presetSelect.style.minWidth || '0', 10) >= 260, 'editor-preset-select minWidth must be >= 260');

    // Item #12b: SlotAssociatedBrushCard renders on Slot 1 with 0 role="switch"
    assert.ok(modal.querySelector('[data-testid="slot-associated-brush-card"]'));
    assert.equal(modal.querySelectorAll('[role="switch"]').length, 0);

    // Reveal Custom Slot 10 (Custom Slot 1), configure Sphere brush, Apply -> activates on Slot 10 selection
    const revealBtn = modal.querySelector('[data-testid="modal-reveal-custom-slot-btn"]') as HTMLButtonElement;
    assert.ok(revealBtn);
    await act(async () => { revealBtn.click(); });
    assert.ok(modal.querySelector('[data-testid="slot-associated-brush-card"]'), 'Custom Slot 10 must show SlotAssociatedBrushCard');

    const sphereChip = modal.querySelector('[data-testid="slot-brush-shape-sphere"]') as HTMLButtonElement;
    assert.ok(sphereChip);
    await act(async () => { sphereChip.click(); });
    assert.equal(sphereChip.getAttribute('aria-pressed'), 'true');

    const applyBtn = modal.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtn.click(); });

    const slot10 = useSupportPainterStore.getState().slots.find((s) => s.id === 10);
    assert.equal(slot10?.associatedBrush?.shape, 'sphere');

    // Selecting Slot 10 activates Sphere brush!
    await act(async () => { useSupportPainterStore.getState().setActiveSlotId(10); });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'sphere');
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});
