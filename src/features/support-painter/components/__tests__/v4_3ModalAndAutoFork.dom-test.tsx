import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { BUILT_IN_PRESET_IDS } from '../../state/presetLibrary';
import { useSupportPainterStore } from '../../state/store';
import {
  clearModelDirtySinceBuild,
  closePlacementStackModal,
  openPlacementStackModal,
} from '../../viewport/viewportHoverState';
import { PlacementStackModal } from '../PlacementStackModal';
import { SupportPainterPanel } from '../SupportPainterPanel';

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

test('V4.3-C2: Placement Stack Presets rollup lists 12 built-ins + customs, built-in presets are locked stack-only with Duplicate, custom presets draft-commit on Apply / discard on Cancel', async () => {
  const modelId = 'v43-modal-presets-m1';
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId(modelId);

  const tree = await renderWithProviders(<PlacementStackModal />);
  try {
    await act(async () => { openPlacementStackModal(7, 'slots'); });
    const modal = document.body.querySelector('[data-testid="placement-stack-modal"]') as HTMLElement;
    assert.ok(modal);

    // 1. Placement Stack Presets rollup is expanded by default & toggles open/closed
    const rollupBtn = modal.querySelector('[data-testid="modal-rail-presets-rollup"]') as HTMLButtonElement;
    assert.ok(rollupBtn);
    assert.equal(rollupBtn.getAttribute('aria-expanded'), 'true');
    assert.ok(modal.querySelector('[data-testid="modal-rail-presets-list"]'));

    for (const id of BUILT_IN_PRESET_IDS) {
      assert.ok(modal.querySelector(`[data-testid="modal-rail-preset-${id}"]`), `built-in preset ${id} must appear in rollup`);
    }
    assert.equal(BUILT_IN_PRESET_IDS.length, 12);

    await act(async () => { rollupBtn.click(); });
    assert.equal(rollupBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(modal.querySelector('[data-testid="modal-rail-presets-list"]'), null);
    await act(async () => { rollupBtn.click(); });
    assert.equal(rollupBtn.getAttribute('aria-expanded'), 'true');

    // 2. Built-in Stack Preset renders stack-only editor (NO brush card), locked controls, and Duplicate to Custom Preset
    const mixedFootingBtn = modal.querySelector('[data-testid="modal-rail-preset-mixed-footing"]') as HTMLButtonElement;
    await act(async () => { mixedFootingBtn.click(); });

    assert.ok(modal.querySelector('[data-testid="placement-stack-preset-editor-pane"]'));
    assert.equal(modal.querySelector('[data-testid="slot-associated-brush-card"]'), null, 'Preset editor must NOT render Associated Brush card');
    assert.ok(modal.querySelector('[data-testid="builtin-preset-locked-badge"]'));
    assert.equal(modal.querySelector('[data-testid="add-op-minima"]'), null, 'Built-in preset hides Add stage buttons');
    const autoBraceToggle = modal.querySelector('[data-testid="stack-auto-brace-toggle"]') as HTMLButtonElement;
    assert.equal(autoBraceToggle.disabled, true, 'Built-in preset Auto-Brace toggle must be disabled');
    const resetBtn = modal.querySelector('[data-testid="modal-reset-slot-btn"]') as HTMLButtonElement;
    assert.equal(resetBtn.disabled, true, 'Reset Slot must be disabled when viewing a preset');

    // Duplicate to Custom Preset creates editable custom preset without color/brush
    const dupBtn = modal.querySelector('[data-testid="duplicate-builtin-preset-btn"]') as HTMLButtonElement;
    assert.ok(dupBtn);
    await act(async () => { dupBtn.click(); });

    assert.equal(modal.querySelector('[data-testid="slot-associated-brush-card"]'), null, 'Custom preset editor must NOT render Associated Brush card');
    assert.equal(modal.querySelector('[data-testid="builtin-preset-locked-badge"]'), null);
    const nameInput = modal.querySelector('[data-testid="preset-editor-name-input"]') as HTMLInputElement;
    assert.ok(nameInput);
    assert.match(nameInput.value, /Mixed Footing/);

    // 3. Edit custom preset name, Auto-Brace, and add stage -> Cancel discards!
    await act(async () => { setInputValue(nameInput, 'My Draft Footing'); });
    const customAutoBrace = modal.querySelector('[data-testid="stack-auto-brace-toggle"]') as HTMLButtonElement;
    assert.equal(customAutoBrace.disabled, false);
    await act(async () => { customAutoBrace.click(); });
    const addInfill = modal.querySelector('[data-testid="add-op-infill"]') as HTMLButtonElement;
    assert.ok(addInfill);
    await act(async () => { addInfill.click(); });

    const cancelBtn = modal.querySelector('[data-testid="modal-cancel-btn"]') as HTMLButtonElement;
    await act(async () => { cancelBtn.click(); });
    assert.equal(useSupportPainterStore.getState().savedPresets.length, 0, 'Cancel must discard draft custom preset');

    // Re-open, create New Stack Preset, edit, and Apply -> persists to store!
    await act(async () => { openPlacementStackModal(7, 'slots'); });
    const newPresetBtn = document.body.querySelector('[data-testid="modal-rail-new-preset-btn"]') as HTMLButtonElement;
    await act(async () => { newPresetBtn.click(); });
    const newNameInput = document.body.querySelector('[data-testid="preset-editor-name-input"]') as HTMLInputElement;
    await act(async () => { setInputValue(newNameInput, 'Studio Fine Stack'); });
    const addPerim = document.body.querySelector('[data-testid="add-op-perimeter"]') as HTMLButtonElement;
    await act(async () => { addPerim.click(); });
    const applyBtn = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtn.click(); });

    const persisted = useSupportPainterStore.getState().savedPresets;
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].name, 'Studio Fine Stack');
    assert.equal(persisted[0].operations.length, 3);
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('V4.3-C2: Built-in Color Slots are locked except Show in Sidebar toggle which hides sidebar preset button without turning off 3D slot.visible', async () => {
  const modelId = 'v43-sidebar-vis-m2';
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId(modelId);

  const tree = await renderWithProviders(<SupportPainterPanel />);
  try {
    assert.ok(tree.container.querySelector('[data-testid="preset-brush-perimeter-demo"]'));

    // Open modal on built-in Slot 9 (Perimeter Demo)
    await act(async () => { openPlacementStackModal(9, 'slots'); });
    const modal = document.body.querySelector('[data-testid="placement-stack-modal"]') as HTMLElement;
    assert.ok(modal);

    // Built-in Slot 9 is locked (badge, disabled brush shape & add stage buttons, disabled Reset Slot)
    assert.ok(modal.querySelector('[data-testid="builtin-slot-locked-badge"]'));
    assert.equal((modal.querySelector('[data-testid="slot-brush-shape-sphere"]') as HTMLButtonElement).disabled, true);
    assert.equal((modal.querySelector('[data-testid="add-op-minima"]') as HTMLButtonElement).disabled, true);
    assert.equal((modal.querySelector('[data-testid="modal-reset-slot-btn"]') as HTMLButtonElement).disabled, true);

    // Toggle Show in Sidebar OFF on Slot 9 -> Apply
    const sidebarVisToggle = modal.querySelector('[data-testid="modal-slot-sidebar-visible-9"]') as HTMLButtonElement;
    assert.ok(sidebarVisToggle);
    assert.equal(sidebarVisToggle.getAttribute('aria-pressed'), 'true');
    await act(async () => { sidebarVisToggle.click(); });
    assert.equal(sidebarVisToggle.getAttribute('aria-pressed'), 'false');
    assert.ok(modal.querySelector('[data-testid="modal-rail-slot-hidden-9"]'), 'Rail must show hidden indicator');

    const applyBtn = modal.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtn.click(); });

    const slot9 = useSupportPainterStore.getState().slots.find((s) => s.id === 9)!;
    assert.equal(slot9.sidebarVisible, false);
    assert.equal(slot9.visible, true, '3D paint visibility must stay true when hidden from sidebar');
    assert.equal(tree.container.querySelector('[data-testid="preset-brush-perimeter-demo"]'), null, 'Hidden built-in slot must not render in sidebar');

    // Support Blocker spans full width (col-span-2) when visible enforcer count is even (8)
    const blockerBtn = tree.container.querySelector('[data-testid="preset-brush-support-blocker"]') as HTMLButtonElement;
    assert.equal(blockerBtn.classList.contains('col-span-2'), true);
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('V4.3-C2: Sidebar geometry edit auto-forks to Custom Slot 10 with Add Stack -> Edit Stack after modal Apply, 2-row summary, and D3 non-forking guards', async () => {
  const modelId = 'v43-sidebar-fork-m3';
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId(modelId);

  const tree = await renderWithProviders(<SupportPainterPanel />);
  try {
    // 7. 2-row active-slot-summary with stage breakdown on Row 2 alongside Eye toggle
    const row1 = tree.container.querySelector('[data-testid="active-slot-summary-row-1"]') as HTMLElement;
    const row2 = tree.container.querySelector('[data-testid="active-slot-summary-row-2"]') as HTMLElement;
    assert.ok(row1 && row2, 'active-slot-summary must have 2 rows');
    const stageBadge = row2.querySelector('[data-testid="slot-badge-7"]') as HTMLElement;
    assert.ok(stageBadge, 'stage description must render on Row 2');
    assert.match(stageBadge.textContent ?? '', /Minima.*Perimeter.*Infill/);
    assert.ok(row2.querySelector('[data-testid="slot-visible-7"]'), '3D visibility Eye toggle must render on Row 2');

    // Edit Stack button reads "Edit Stack" on built-in Slot 7
    const stackBtn = tree.container.querySelector('[data-testid="edit-slot-stack-btn"]') as HTMLButtonElement;
    assert.match(stackBtn.textContent ?? '', /Edit Stack/);

    // D3: Toggling Brush Options (overhangOnly / auto-heal) does NOT fork away from Slot 7
    await act(async () => { (tree.container.querySelector('[data-testid="brush-options-toggle"]') as HTMLButtonElement).click(); });
    await act(async () => { (tree.container.querySelector('[data-testid="overhang-only-toggle"]') as HTMLButtonElement).click(); });
    await act(async () => { (tree.container.querySelector('[data-testid="auto-heal-gaps-toggle"]') as HTMLButtonElement).click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 7, 'global stroke toggles must not auto-fork');

    // D3: Support Blocker (Slot 0) shape/radius edit does NOT fork
    await act(async () => { (tree.container.querySelector('[data-testid="preset-brush-support-blocker"]') as HTMLButtonElement).click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 0);
    await act(async () => { (tree.container.querySelector('[data-testid="brush-shape-sphere"]') as HTMLButtonElement).click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 0, 'Support Blocker brush edit must not auto-fork');

    // 5. Return to Medium Foundation (Slot 7) and click Circle brush -> auto-forks to Custom Slot 10!
    await act(async () => { (tree.container.querySelector('[data-testid="preset-brush-medium-foundation"]') as HTMLButtonElement).click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 7);
    await act(async () => { (tree.container.querySelector('[data-testid="brush-shape-circle"]') as HTMLButtonElement).click(); });

    assert.equal(useSupportPainterStore.getState().activeSlotId, 10);
    const custom10Chip = tree.container.querySelector('[data-testid="custom-slot-10"]') as HTMLButtonElement;
    assert.ok(custom10Chip, 'Custom Slots strip must auto-expand on auto-fork');
    assert.equal(custom10Chip.getAttribute('aria-pressed'), 'true');
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, 3, 'cloned 3 stages from Slot 7');
    assert.match(
      (tree.container.querySelector('[data-testid="edit-slot-stack-btn"]') as HTMLButtonElement).textContent ?? '',
      /Add Stack/,
      'unconfigured forked custom slot must display Add Stack',
    );

    // Open PlacementStackModal from Add Stack button and click Apply -> flips to Edit Stack!
    await act(async () => { (tree.container.querySelector('[data-testid="edit-slot-stack-btn"]') as HTMLButtonElement).click(); });
    const modalApplyBtn = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    assert.ok(modalApplyBtn);
    await act(async () => { modalApplyBtn.click(); });

    assert.equal(useSupportPainterStore.getState().slots.find((s) => s.id === 10)?.stackConfigured, true);
    assert.match(
      (tree.container.querySelector('[data-testid="edit-slot-stack-btn"]') as HTMLButtonElement).textContent ?? '',
      /Edit Stack/,
      'configured custom slot must display Edit Stack after Apply',
    );
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});
