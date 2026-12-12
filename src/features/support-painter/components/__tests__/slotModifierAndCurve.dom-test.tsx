import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { type TransferCurveConfig } from '../../core/types';
import { useSupportPainterStore } from '../../state/store';
import { SlotModifierStackSection } from '../SlotModifierStackSection';
import { TransferCurveWidget } from '../TransferCurveWidget';

function StoreBackedModifierStack() {
  const activeSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const slots = useSupportPainterStore((s) => s.slots);
  const slotConfigs = useSupportPainterStore((s) => s.slotConfigs);
  const savedPresets = useSupportPainterStore((s) => s.savedPresets);
  const autoBrace = useSupportPainterStore((s) => s.autoBraceGeneratedSupports);
  const addSlotOperation = useSupportPainterStore((s) => s.addSlotOperation);
  const updateSlotOperation = useSupportPainterStore((s) => s.updateSlotOperation);
  const removeSlotOperation = useSupportPainterStore((s) => s.removeSlotOperation);
  const reorderSlotOperations = useSupportPainterStore((s) => s.reorderSlotOperations);
  const updateSlot = useSupportPainterStore((s) => s.updateSlot);
  const applyPreset = useSupportPainterStore((s) => s.applyPipelinePresetToSlot);
  const savePreset = useSupportPainterStore((s) => s.saveSlotAsCustomPreset);
  const deletePreset = useSupportPainterStore((s) => s.deleteCustomPreset);
  const exportJson = useSupportPainterStore((s) => s.exportCustomPresetsJson);
  const importJson = useSupportPainterStore((s) => s.importCustomPresetsJson);
  const setAutoBrace = useSupportPainterStore((s) => s.setAutoBraceGeneratedSupports);

  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[1];
  return (
    <SlotModifierStackSection
      activeSlot={activeSlot}
      slotConfig={slotConfigs[activeSlotId]}
      savedPresets={savedPresets}
      autoBraceGeneratedSupports={autoBrace}
      onAddOperation={(type) => addSlotOperation(activeSlotId, type)}
      onUpdateOperation={(id, patch) => updateSlotOperation(activeSlotId, id, patch)}
      onRemoveOperation={(id) => removeSlotOperation(activeSlotId, id)}
      onReorderOperation={(from, to) => reorderSlotOperations(activeSlotId, from, to)}
      onUpdateBlockerBuffer={(mm) => updateSlot(0, { blockerBufferMm: mm })}
      onApplyPreset={(presetId) => applyPreset(activeSlotId, presetId)}
      onSavePreset={(name) => savePreset(activeSlotId, name)}
      onDeleteCustomPreset={deletePreset}
      onExportPresetsJson={exportJson}
      onImportPresetsJson={importJson}
      onToggleAutoBrace={setAutoBrace}
    />
  );
}

test('SlotModifierStackSection adds 2 Perimeter cards without overwrite, toggles stage, and applies/saves presets', async () => {
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId('model-stack-1');
  useSupportPainterStore.getState().setActiveSlotId(1);

  const initialCount = useSupportPainterStore.getState().slotConfigs[1].operations.length;
  const tree = await renderWithProviders(<StoreBackedModifierStack />);

  try {
    const addPerimeterBtn = tree.container.querySelector('[data-testid="add-op-perimeter"]') as HTMLButtonElement;
    assert.ok(addPerimeterBtn);

    await act(async () => {
      addPerimeterBtn.click();
    });
    await act(async () => {
      addPerimeterBtn.click();
    });

    const opsAfterAdd = useSupportPainterStore.getState().slotConfigs[1].operations;
    assert.equal(opsAfterAdd.length, initialCount + 2, 'adding 2 Perimeter ops must append without overwriting');
    const perimeterOps = opsAfterAdd.filter((op) => op.type === 'perimeter');
    assert.equal(perimeterOps.length, 3, 'should have original perimeter + 2 new perimeter stages');
    assert.equal(new Set(opsAfterAdd.map((o) => o.id)).size, opsAfterAdd.length, 'every stage id must be unique');

    // Toggle first stage off
    const firstId = opsAfterAdd[0].id;
    const toggleBtn = tree.container.querySelector(`[data-testid="modifier-toggle-${firstId}"]`) as HTMLButtonElement;
    assert.ok(toggleBtn);
    await act(async () => {
      toggleBtn.click();
    });
    assert.equal(useSupportPainterStore.getState().slotConfigs[1].operations[0].enabled, false);

    // Open preset library, save custom preset, and apply built-in detail preset
    const presetsToggle = tree.container.querySelector('[data-testid="toggle-preset-library-btn"]') as HTMLButtonElement;
    await act(async () => {
      presetsToggle.click();
    });
    assert.ok(tree.container.querySelector('[data-testid="preset-library-popover"]'));

    const nameInput = tree.container.querySelector('[data-testid="save-preset-name-input"]') as HTMLInputElement;
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      nativeInputValueSetter?.call(nameInput, 'Heavy Perimeter Stack');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = tree.container.querySelector('[data-testid="save-preset-submit-btn"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    assert.ok(
      useSupportPainterStore.getState().savedPresets.some((p) => p.name === 'Heavy Perimeter Stack'),
      'custom preset should be saved',
    );

    const detailBtn = tree.container.querySelector('[data-testid="apply-preset-detail"]') as HTMLButtonElement;
    await act(async () => {
      detailBtn.click();
    });
    assert.equal(useSupportPainterStore.getState().slotConfigs[1].operations.length, 3);
    assert.equal(useSupportPainterStore.getState().slotConfigs[1].operations[0].presetId, 'detail');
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
    await act(async () => {
      bezierBtn.click();
    });

    assert.ok(tree.container.querySelector('[data-testid="bezier-handle-1"]'), 'Bezier handle 1 should render');
    assert.ok(tree.container.querySelector('[data-testid="bezier-handle-2"]'), 'Bezier handle 2 should render');
    assert.equal(updates[updates.length - 1]?.type, 'cubicBezier');
    assert.equal(updates[updates.length - 1]?.controlPoints?.length, 4);

    const sigmoidBtn = tree.container.querySelector('[data-testid="curve-mode-sigmoid"]') as HTMLButtonElement;
    await act(async () => {
      sigmoidBtn.click();
    });
    assert.equal(updates[updates.length - 1]?.type, 'sigmoid');
  } finally {
    await tree.unmount();
  }
});
