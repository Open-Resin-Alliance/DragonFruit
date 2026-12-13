import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import * as THREE from 'three';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { PlacementStackModal } from '../components/PlacementStackModal';
import { SlotModifierCard } from '../components/SlotModifierCard';
import type { ModifierStageConfig } from '../core/types';
import { buildOperationWithId } from '../state/presetBrushes';
import { useSupportPainterStore } from '../state/store';
import { registerPainterViewportContext } from '../viewport/cameraFocusHelper';
import { closePlacementStackModal, openPlacementStackModal } from '../viewport/viewportHoverState';

function dispatchPointer(target: EventTarget, type: 'pointerdown' | 'pointerup'): void {
  const Ctor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true }));
}

function makeDownwardPlateMesh(): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  const pos = new Float32Array([
    -6, -6, 10, -6, 6, 10, 6, 6, 10,
    -6, -6, 10, 6, 6, 10, 6, -6, 10,
  ]);
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

test('SlotModifierCard renders Suppresses label next to [Minima] [Perimeter] [Infill] lit toggles', async () => {
  const updates: Array<Partial<ModifierStageConfig>> = [];
  const stage = buildOperationWithId('perimeter', 'stage-perim-1');

  // Start collapsed to verify clicking the header and suppression accordion reveals the row
  const tree = await renderWithProviders(
    <SlotModifierCard
      stage={stage}
      index={0}
      totalCount={1}
      studioPresets={[]}
      defaultExpanded={false}
      onUpdate={(patch) => updates.push(patch)}
      onRemove={() => {}}
      onMoveUp={() => {}}
      onMoveDown={() => {}}
    />,
  );

  try {
    const expandBtn = tree.container.querySelector('[data-testid="modifier-expand-stage-perim-1"]') as HTMLButtonElement | null;
    assert.ok(expandBtn, 'card expand button must render');
    await act(async () => { expandBtn.click(); });

    const supToggle = tree.container.querySelector('[data-testid="stage-suppression-toggle-stage-perim-1"]') as HTMLButtonElement | null;
    assert.ok(supToggle, 'suppression accordion button must render');
    if (supToggle.getAttribute('aria-expanded') !== 'true') {
      await act(async () => { supToggle.click(); });
    }

    const cardText = tree.container.textContent ?? '';
    assert.ok(cardText.includes('Suppresses'), 'Suppresses label must render in suppression row');

    const buttons = Array.from(tree.container.querySelectorAll('button[aria-pressed]'));
    const minimaBtn = buttons.find((b) => b.textContent?.trim() === 'Minima') as HTMLButtonElement | undefined;
    const perimBtn = buttons.find((b) => b.textContent?.trim() === 'Perimeter') as HTMLButtonElement | undefined;
    const infillBtn = buttons.find((b) => b.textContent?.trim() === 'Infill') as HTMLButtonElement | undefined;
    assert.ok(minimaBtn && perimBtn && infillBtn, 'Minima, Perimeter, and Infill lit toggle buttons must render');

    // Verify Suppresses label is sibling-adjacent to the 3-button toggle container
    const toggleGroup = minimaBtn.parentElement;
    assert.equal(toggleGroup?.previousElementSibling?.textContent?.trim(), 'Suppresses');
    assert.equal(minimaBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(perimBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(infillBtn.getAttribute('aria-pressed'), 'true');

    await act(async () => { perimBtn.click(); });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].suppression?.suppressPerimeter, true);
  } finally {
    await tree.unmount();
  }
});

test('PlacementStackModal Hold to Peek -> Apply restores showCandidatePreview=false when preview was off and preserves true when preview was on', async () => {
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  closePlacementStackModal();

  const modelId = 'm-dom-peek';
  const mesh = makeDownwardPlateMesh();
  const camera = new THREE.PerspectiveCamera();
  const unregister = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  store.setCurrentModelId(modelId);
  const ovTree = store.getOrCreateOverlayTreeManager(modelId);
  ovTree.paintMacroFacesBatch([0, 1], 'roi-peek-1');
  store.addRegion({
    id: 'roi-peek-1',
    modelId,
    slotId: 1,
    name: 'Peek Plate',
    visible: true,
    locked: false,
    faceIds: new Set([0, 1]),
    subTriangleCount: 2,
    surfaceAreaMm2: 144,
    createdAt: 1,
  });

  const tree = await renderWithProviders(<PlacementStackModal />);

  try {
    // Case A: showCandidatePreview was FALSE before opening modal -> Hold to Peek -> Apply leaves it FALSE
    await act(async () => {
      const s = useSupportPainterStore.getState();
      s.setPipelineResult(null, modelId);
      s.setShowCandidatePreview(false);
      openPlacementStackModal(1, 'slots');
    });

    let modal = document.body.querySelector('[data-testid="placement-stack-modal"]');
    assert.ok(modal, 'PlacementStackModal must mount in document.body');

    const peekBtnA = document.body.querySelector('[data-testid="modal-hold-peek-btn"]') as HTMLButtonElement | null;
    const applyBtnA = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement | null;
    assert.ok(peekBtnA && applyBtnA);

    await act(async () => { dispatchPointer(peekBtnA, 'pointerdown'); });
    assert.equal(modal.getAttribute('data-peeking'), 'true');
    assert.ok(useSupportPainterStore.getState().lastPipelineResult !== null, 'Hold to Peek must stage draft preview');

    await act(async () => { dispatchPointer(window, 'pointerup'); });
    assert.equal(modal.getAttribute('data-peeking'), 'false');

    await act(async () => { applyBtnA.click(); });
    assert.equal(document.body.querySelector('[data-testid="placement-stack-modal"]'), null);
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false, 'Apply must keep showCandidatePreview=false when preview was off before modal');
    assert.equal(useSupportPainterStore.getState().lastPipelineResult, null, 'Apply must clear temporary peek result when preview was off');

    // Case B: showCandidatePreview was TRUE before opening modal -> Hold to Peek -> Apply keeps preview active
    await act(async () => {
      useSupportPainterStore.getState().setShowCandidatePreview(true);
      openPlacementStackModal(1, 'slots');
    });

    modal = document.body.querySelector('[data-testid="placement-stack-modal"]');
    assert.ok(modal);
    const peekBtnB = document.body.querySelector('[data-testid="modal-hold-peek-btn"]') as HTMLButtonElement | null;
    const applyBtnB = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement | null;
    assert.ok(peekBtnB && applyBtnB);

    await act(async () => { dispatchPointer(peekBtnB, 'pointerdown'); });
    await act(async () => { dispatchPointer(window, 'pointerup'); });
    await act(async () => { applyBtnB.click(); });

    assert.equal(document.body.querySelector('[data-testid="placement-stack-modal"]'), null);
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, true, 'Apply must keep showCandidatePreview=true when preview was on');
    assert.ok(useSupportPainterStore.getState().lastPipelineResult !== null, 'Apply must retain active preview result');
  } finally {
    closePlacementStackModal();
    unregister();
    await tree.unmount();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    useSupportPainterStore.getState().resetAllPainterState();
  }
});
