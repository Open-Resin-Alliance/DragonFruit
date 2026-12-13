import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { getPresetList } from '@/supports/Settings/presets';
import { type TransferCurveConfig } from '../../core/types';
import { useSupportPainterStore } from '../../state/store';
import { PlacementStackEditorPane } from '../PlacementStackEditorPane';
import { TransferCurveWidget } from '../TransferCurveWidget';

function StoreBackedEditorPane() {
  const activeSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const slots = useSupportPainterStore((s) => s.slots);
  const slotConfigs = useSupportPainterStore((s) => s.slotConfigs);
  const savedPresets = useSupportPainterStore((s) => s.savedPresets);
  const addSlotOperation = useSupportPainterStore((s) => s.addSlotOperation);
  const updateSlotOperation = useSupportPainterStore((s) => s.updateSlotOperation);
  const removeSlotOperation = useSupportPainterStore((s) => s.removeSlotOperation);
  const reorderSlotOperations = useSupportPainterStore((s) => s.reorderSlotOperations);
  const updateSlotConfig = useSupportPainterStore((s) => s.updateSlotConfig);
  const updateSlot = useSupportPainterStore((s) => s.updateSlot);
  const applyPreset = useSupportPainterStore((s) => s.applyPipelinePresetToSlot);
  const savePreset = useSupportPainterStore((s) => s.saveSlotAsCustomPreset);

  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[1];
  return (
    <PlacementStackEditorPane
      slot={activeSlot}
      slotConfig={slotConfigs[activeSlotId]}
      savedPresets={savedPresets}
      studioPresets={getPresetList()}
      slotContactCount={14}
      onApplyPreset={(presetId) => applyPreset(activeSlotId, presetId)}
      onSaveCustomPreset={(name) => savePreset(activeSlotId, name)}
      onUpdateBlockerBuffer={(mm) => updateSlot(0, { blockerBufferMm: mm })}
      onUpdateSupportPreset={(supportPresetId) => updateSlotConfig(activeSlotId, { supportPresetId })}
      onUpdateAutoBrace={(autoBrace) => updateSlotConfig(activeSlotId, { autoBrace })}
      onAddOperation={(type) => addSlotOperation(activeSlotId, type)}
      onUpdateOperation={(id, patch) => updateSlotOperation(activeSlotId, id, patch)}
      onRemoveOperation={(id) => removeSlotOperation(activeSlotId, id)}
      onReorderOperation={(from, to) => reorderSlotOperations(activeSlotId, from, to)}
    />
  );
}

test('PlacementStackEditorPane adds 2 Perimeter cards without overwrite, toggles stage, shows flat 2.0mm gauge and Z-Height Ramp toggle', async () => {
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId('model-stack-1');
  useSupportPainterStore.getState().setActiveSlotId(10);

  const initialCount = useSupportPainterStore.getState().slotConfigs[10].operations.length;
  const tree = await renderWithProviders(<StoreBackedEditorPane />);

  try {
    const addPerimeterBtn = tree.container.querySelector('[data-testid="add-op-perimeter"]') as HTMLButtonElement;
    assert.ok(addPerimeterBtn);

    await act(async () => { addPerimeterBtn.click(); });
    await act(async () => { addPerimeterBtn.click(); });

    const opsAfterAdd = useSupportPainterStore.getState().slotConfigs[10].operations;
    assert.equal(opsAfterAdd.length, initialCount + 2, 'adding 2 Perimeter ops must append without overwriting');
    assert.equal(opsAfterAdd.filter((op) => op.type === 'perimeter').length, 3);
    assert.equal(new Set(opsAfterAdd.map((o) => o.id)).size, opsAfterAdd.length, 'every stage id must be unique');

    // First stage is expanded by default -> shows flat 2.0 mm spacing input + SupportSpacingGauge
    const firstId = opsAfterAdd[0].id;
    const flatSpacingInput = tree.container.querySelector(`[data-testid="stage-flat-spacing-${firstId}"]`) as HTMLInputElement;
    assert.ok(flatSpacingInput, 'flat spacing input must render when not ramped');
    assert.equal(Number(flatSpacingInput.value), 2);
    assert.ok(tree.container.querySelector('[data-testid="support-spacing-gauge"]'), 'SupportSpacingGauge must render');

    // Toggle Z-Height Ramp ON -> swaps flat spacing for TransferCurveWidget
    const rampToggle = tree.container.querySelector(`[data-testid="stage-ramp-toggle-${firstId}"]`) as HTMLButtonElement;
    assert.ok(rampToggle);
    await act(async () => { rampToggle.click(); });
    assert.ok(tree.container.querySelector('[data-testid="curve-mode-cubicBezier"]'), 'TransferCurveWidget should appear when Z-Height Ramp is toggled ON');

    // Toggle first stage off
    const toggleBtn = tree.container.querySelector(`[data-testid="modifier-toggle-${firstId}"]`) as HTMLButtonElement;
    assert.ok(toggleBtn);
    await act(async () => { toggleBtn.click(); });
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations[0].enabled, false);

    // Save custom preset & apply built-in detail preset
    const saveNewBtn = tree.container.querySelector('[data-testid="editor-save-new-preset-btn"]') as HTMLButtonElement;
    await act(async () => { saveNewBtn.click(); });
    const nameInput = tree.container.querySelector('[data-testid="editor-save-preset-name-input"]') as HTMLInputElement;
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      nativeInputValueSetter?.call(nameInput, 'Heavy Perimeter Stack');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirmSave = tree.container.querySelector('[data-testid="editor-save-preset-confirm-btn"]') as HTMLButtonElement;
    await act(async () => { confirmSave.click(); });
    assert.ok(useSupportPainterStore.getState().savedPresets.some((p) => p.name === 'Heavy Perimeter Stack'));

    const presetTrigger = Array.from(tree.container.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === 'Slot placement preset',
    ) as HTMLButtonElement | undefined;
    assert.ok(presetTrigger, 'preset dropdown trigger must render');
    await act(async () => { presetTrigger.click(); });
    const detailOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
      /Detail/i.test(el.textContent ?? ''),
    ) as HTMLButtonElement | undefined;
    assert.ok(detailOption, 'Detail preset option must render in dropdown menu');
    await act(async () => { detailOption.click(); });
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, 2);
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].supportPresetId, 'detail');
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].autoBrace, false);
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations[0].presetId, null);

    // Stack-level Auto-Brace toggle & Support Size select are wired
    const autoBraceToggle = tree.container.querySelector('[data-testid="stack-auto-brace-toggle"]') as HTMLButtonElement;
    assert.ok(autoBraceToggle);
    await act(async () => { autoBraceToggle.click(); });
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].autoBrace, true);
  } finally {
    await tree.unmount();
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('TransferCurveWidget switches curve types, shows Bezier handles, and updates spacing', async () => {
  const updates: TransferCurveConfig[] = [];

  function Harness() {
    const [curve, setCurve] = React.useState<TransferCurveConfig>({
      type: 'linear',
      baseSpacingMm: 1.5,
      endSpacingMm: 3.5,
    });
    return (
      <TransferCurveWidget
        value={curve}
        onChange={(next) => {
          updates.push(next);
          setCurve(next);
        }}
      />
    );
  }

  const tree = await renderWithProviders(<Harness />);

  try {
    assert.equal(tree.container.querySelector('[data-testid="bezier-handle-1"]'), null);

    const bezierBtn = tree.container.querySelector('[data-testid="curve-mode-cubicBezier"]') as HTMLButtonElement;
    await act(async () => { bezierBtn.click(); });

    assert.ok(tree.container.querySelector('[data-testid="bezier-handle-1"]'), 'Bezier handle 1 should render');
    assert.ok(tree.container.querySelector('[data-testid="bezier-handle-2"]'), 'Bezier handle 2 should render');
    assert.equal(updates[updates.length - 1]?.type, 'cubicBezier');
    assert.equal(updates[updates.length - 1]?.controlPoints?.length, 4);

    const sigmoidBtn = tree.container.querySelector('[data-testid="curve-mode-sigmoid"]') as HTMLButtonElement;
    await act(async () => { sigmoidBtn.click(); });
    assert.equal(updates[updates.length - 1]?.type, 'sigmoid');
  } finally {
    await tree.unmount();
  }
});
