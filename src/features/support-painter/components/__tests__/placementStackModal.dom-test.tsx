import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import * as THREE from 'three';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { createBuiltInSlotOperations, exportPresetsToJson } from '../../state/presetLibrary';
import { useSupportPainterStore } from '../../state/store';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import {
  clearModelDirtySinceBuild,
  closePlacementStackModal,
  isModelDirtySinceBuild,
  openPlacementStackModal,
} from '../../viewport/viewportHoverState';
import { PlacementStackModal } from '../PlacementStackModal';

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeTestMesh(): THREE.Mesh {
  const geom = new THREE.BoxGeometry(10, 10, 10);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.position.set(0, 0, 15);
  mesh.updateMatrixWorld(true);
  return mesh;
}

test('PlacementStackModal portals to document.body with z-50 dialog semantics and Hold-to-Peek toggles opacity', async () => {
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId('modal-m1');
  openPlacementStackModal(1, 'slots');

  const tree = await renderWithProviders(<PlacementStackModal />);
  try {
    const modal = document.body.querySelector('[data-testid="placement-stack-modal"]') as HTMLElement | null;
    assert.ok(modal, 'modal must render in document.body');
    assert.equal(tree.container.contains(modal), false, 'modal must portal outside tree.container');
    assert.equal(document.body.contains(modal), true);
    assert.ok(modal.className.includes('z-50'), 'modal backdrop must use z-50');
    assert.equal(modal.getAttribute('role'), 'dialog');
    assert.equal(modal.getAttribute('aria-modal'), 'true');
    assert.equal(modal.getAttribute('data-peeking'), 'false');

    const peekBtn = document.body.querySelector('[data-testid="modal-hold-peek-btn"]') as HTMLButtonElement;
    assert.ok(peekBtn);
    await act(async () => {
      peekBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    });
    assert.equal(modal.getAttribute('data-peeking'), 'true');
    assert.equal(modal.style.opacity, '0.08');
    assert.equal(modal.style.pointerEvents, 'none');

    await act(async () => {
      window.dispatchEvent(new Event('pointerup'));
    });
    assert.equal(modal.getAttribute('data-peeking'), 'false');
    assert.equal(modal.style.opacity, '');
    assert.equal(modal.style.pointerEvents, '');
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild('modal-m1');
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('PlacementStackModal Cancel and Escape discard draft edits and restore pre-modal preview state', async () => {
  const modelId = 'modal-m2';
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId(modelId);
  useSupportPainterStore.getState().setShowCandidatePreview(false);
  const initialOpCount = useSupportPainterStore.getState().slotConfigs[10].operations.length;

  const mesh = makeTestMesh();
  const camera = new THREE.PerspectiveCamera();
  const unregister = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });
  const tree = await renderWithProviders(<PlacementStackModal />);

  try {
    await act(async () => { openPlacementStackModal(10, 'slots'); });
    const addPerimeter = document.body.querySelector('[data-testid="add-op-perimeter"]') as HTMLButtonElement;
    assert.ok(addPerimeter);
    await act(async () => { addPerimeter.click(); });

    // Store remains untouched while editing draft
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, initialOpCount);

    // Run draft preview, then Cancel must restore showCandidatePreview=false & null result
    const previewBtn = document.body.querySelector('[data-testid="modal-preview-btn"]') as HTMLButtonElement;
    await act(async () => { previewBtn.click(); });
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, true);
    assert.ok(useSupportPainterStore.getState().lastPipelineResult);

    const cancelBtn = document.body.querySelector('[data-testid="modal-cancel-btn"]') as HTMLButtonElement;
    await act(async () => { cancelBtn.click(); });

    assert.equal(document.body.querySelector('[data-testid="placement-stack-modal"]'), null);
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, initialOpCount);
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);
    assert.equal(useSupportPainterStore.getState().lastPipelineResult, null);

    // Re-open, add stage, dismiss via Escape hotkey
    await act(async () => { openPlacementStackModal(10, 'slots'); });
    const addMinima = document.body.querySelector('[data-testid="add-op-minima"]') as HTMLButtonElement;
    await act(async () => { addMinima.click(); });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('app-hotkey-keydown', { detail: { key: 'Escape' } }));
    });
    assert.equal(document.body.querySelector('[data-testid="placement-stack-modal"]'), null);
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, initialOpCount);
  } finally {
    unregister();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('PlacementStackModal Apply commits draft atomically and marks model dirty since build', async () => {
  const modelId = 'modal-m3';
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId(modelId);
  clearModelDirtySinceBuild(modelId);
  const initialCount = useSupportPainterStore.getState().slotConfigs[10].operations.length;

  const tree = await renderWithProviders(<PlacementStackModal />);
  try {
    await act(async () => { openPlacementStackModal(10, 'slots'); });
    const addInfill = document.body.querySelector('[data-testid="add-op-infill"]') as HTMLButtonElement;
    await act(async () => { addInfill.click(); });
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, initialCount);

    const applyBtn = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtn.click(); });

    assert.equal(document.body.querySelector('[data-testid="placement-stack-modal"]'), null);
    assert.equal(useSupportPainterStore.getState().slotConfigs[10].operations.length, initialCount + 1);
    assert.equal(isModelDirtySinceBuild(modelId), true);
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('Z-Height Ramp starts OFF with SupportSpacingGauge on flat stages and auto-opens ON for legacy V3 ramped curves', async () => {
  const modelId = 'modal-m4';
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId(modelId);

  const slot10Ops = useSupportPainterStore.getState().slotConfigs[10].operations;
  const flatStageId = slot10Ops[0].id;
  const legacyStageId = slot10Ops[1].id;
  useSupportPainterStore.getState().updateSlotOperation(10, legacyStageId, {
    transferCurve: { type: 'cubicBezier', baseSpacingMm: 1.5, endSpacingMm: 3.5, controlPoints: [0.42, 0, 0.58, 1] },
  });

  const tree = await renderWithProviders(<PlacementStackModal />);
  try {
    await act(async () => { openPlacementStackModal(10, 'slots'); });

    const flatCard = document.body.querySelector(`[data-testid="modifier-card-${flatStageId}"]`) as HTMLElement;
    const legacyCard = document.body.querySelector(`[data-testid="modifier-card-${legacyStageId}"]`) as HTMLElement;
    assert.ok(flatCard && legacyCard);

    const flatRampToggle = flatCard.querySelector(`[data-testid="stage-ramp-toggle-${flatStageId}"]`) as HTMLElement;
    assert.equal(flatRampToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(document.body.querySelectorAll('[data-testid="placement-stack-modal"] [role="switch"]').length, 0, 'PlacementStackModal must contain 0 role="switch" toggles');
    assert.ok(flatCard.querySelector(`[data-testid="stage-flat-spacing-${flatStageId}"]`), 'flat spacing input must show');
    assert.ok(flatCard.querySelector('[data-testid="support-spacing-gauge"]'), 'SupportSpacingGauge must show on flat stage');
    assert.equal(flatCard.querySelector('[data-testid="transfer-curve-widget"]'), null);

    const legacyRampToggle = legacyCard.querySelector(`[data-testid="stage-ramp-toggle-${legacyStageId}"]`) as HTMLElement;
    assert.equal(legacyRampToggle.getAttribute('aria-pressed'), 'true', 'legacy cubicBezier curve must auto-open ramp ON');
    assert.ok(legacyCard.querySelector('[data-testid="transfer-curve-widget"]'), 'TransferCurveWidget must show on ramped stage');
    assert.equal(legacyCard.querySelector('[data-testid="support-spacing-gauge"]'), null);

    // Clicking Apply preserves the legacy ramped curve without silent flattening
    const applyBtn = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtn.click(); });
    const savedCurve = useSupportPainterStore.getState().slotConfigs[10].operations[1].transferCurve;
    assert.equal(savedCurve.type, 'cubicBezier');
    assert.equal(savedCurve.baseSpacingMm, 1.5);
    assert.equal(savedCurve.endSpacingMm, 3.5);
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});

test('PresetManagerPane renames, confirms delete via StructuredDialogModal, and auto-suffixes colliding JSON imports', async () => {
  const modelId = 'modal-m5';
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId(modelId);
  const created = useSupportPainterStore.getState().saveSlotAsCustomPreset(1, 'Hero Rig');
  assert.ok(created);

  const tree = await renderWithProviders(<PlacementStackModal />);
  try {
    await act(async () => { openPlacementStackModal(1, 'presets'); });
    assert.ok(document.body.querySelector('[data-testid="preset-manager-pane"]'));

    // 1) Rename custom preset
    const renameBtn = document.body.querySelector(`[data-testid="preset-rename-btn-${created.id}"]`) as HTMLButtonElement;
    await act(async () => { renameBtn.click(); });
    const renameInput = document.body.querySelector(`[data-testid="preset-rename-input-${created.id}"]`) as HTMLInputElement;
    await act(async () => { setInputValue(renameInput, 'Studio Rig'); });
    const renameSave = document.body.querySelector(`[data-testid="preset-rename-save-${created.id}"]`) as HTMLButtonElement;
    await act(async () => { renameSave.click(); });
    assert.equal(useSupportPainterStore.getState().savedPresets[0].name, 'Studio Rig');

    // 2) Import colliding preset JSON -> appends "Studio Rig (Imported)" without overwriting local preset
    const collidingJson = exportPresetsToJson([
      { id: created.id, name: 'Studio Rig', updatedAt: 999, operations: createBuiltInSlotOperations('micro', 1) },
    ]);
    const fileInput = document.body.querySelector('[data-testid="preset-import-file-input"]') as HTMLInputElement;
    const mockFile = { name: 'presets.json', text: async () => collidingJson } as unknown as File;
    Object.defineProperty(fileInput, 'files', { value: [mockFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });

    const afterImport = useSupportPainterStore.getState().savedPresets;
    assert.equal(afterImport.length, 2, 'colliding import must append rather than overwrite');
    assert.equal(afterImport[0].name, 'Studio Rig');
    assert.equal(afterImport[0].id, created.id);
    assert.equal(afterImport[1].name, 'Studio Rig (Imported)');
    assert.notEqual(afterImport[1].id, created.id);

    // 3) Confirmed delete via StructuredDialogModal
    const deleteBtn = document.body.querySelector(`[data-testid="preset-delete-btn-${created.id}"]`) as HTMLButtonElement;
    await act(async () => { deleteBtn.click(); });
    const confirmDelete = document.body.querySelector('[data-testid="confirm-delete-preset-btn"]') as HTMLButtonElement;
    assert.ok(confirmDelete, 'StructuredDialogModal confirmation must appear');
    await act(async () => { confirmDelete.click(); });

    const afterDelete = useSupportPainterStore.getState().savedPresets;
    assert.equal(afterDelete.length, 1);
    assert.equal(afterDelete[0].name, 'Studio Rig (Imported)');
  } finally {
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
  }
});
