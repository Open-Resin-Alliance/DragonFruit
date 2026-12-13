import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import * as THREE from 'three';
import { clearHistory } from '@/history/historyStore';
import { getSnapshot, resetStore } from '@/supports/state';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { buildSupportsFromPainter } from '../../builder/painterSupportBuilder';
import { useSupportPainterStore } from '../../state/store';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import {
  clearModelDirtySinceBuild,
  closePlacementStackModal,
  getModalPeeking,
  openPlacementStackModal,
  resetTransientPainterModes,
} from '../../viewport/viewportHoverState';
import { CandidateDiagnosticsBar } from '../CandidateDiagnosticsBar';
import { PlacementStackModal } from '../PlacementStackModal';

function makeDownwardPlateMesh(): THREE.Mesh {
  const positions = new Float32Array([
    -5, -5, 14,
     5, -5, 14,
    -5,  5, 14,
     5,  5, 14,
  ]);
  const indices = [0, 2, 1, 1, 2, 3];
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

function seedPaintedRoi(modelId: string, roiId: string): void {
  const store = useSupportPainterStore.getState();
  const tree = store.getOrCreateOverlayTreeManager(modelId);
  tree.paintMacroFace(0, roiId);
  tree.paintMacroFace(1, roiId);
  store.addRegion({
    id: roiId,
    modelId,
    name: 'Bottom Plate #1',
    slotId: 10,
    visible: true,
    locked: false,
    faceIds: new Set<number>([0, 1]),
    subTriangleCount: 2,
    surfaceAreaMm2: 100,
    createdAt: Date.now(),
  });
}

function countLinkedSupports(modelId: string, roiId: string): number {
  const snap = getSnapshot();
  let count = 0;
  for (const key of MODEL_ID_COLLECTION_KEYS) {
    if (key === 'roots' || key === 'braces' || key === 'kickstands') continue;
    const col = snap[key];
    if (!col) continue;
    for (const entity of Object.values(col)) {
      const tagged = entity as { roiId?: string; modelId?: string };
      if (tagged.roiId === roiId && (!tagged.modelId || tagged.modelId === modelId)) count++;
    }
  }
  return count;
}

test('PlacementStackModal Hold to Peek computes draft preview even after build hid preview, clears modalPeeking on release, restores on Cancel, and preserves pre-modal preview visibility on Apply', async () => {
  const modelId = 'peek-after-build-m1';
  clearHistory();
  resetStore();
  resetTransientPainterModes();
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId(modelId);
  seedPaintedRoi(modelId, 'roi-peek-1');

  const mesh = makeDownwardPlateMesh();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  const unregister = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });
  const tree = await renderWithProviders(<PlacementStackModal />);

  try {
    // Build hides candidate preview (showCandidatePreview = false)
    let placedCount = 0;
    await act(async () => {
      placedCount = buildSupportsFromPainter(modelId, mesh).placedCount;
    });
    assert.ok(placedCount > 0);
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);
    const prevPipeline = useSupportPainterStore.getState().lastPipelineResult;

    await act(async () => { openPlacementStackModal(10, 'slots'); });

    // Modify draft stack (add infill stage)
    const addInfill = document.body.querySelector('[data-testid="add-op-infill"]') as HTMLButtonElement;
    assert.ok(addInfill);
    await act(async () => { addInfill.click(); });

    // Hold to Peek triggers draft preview, sets showCandidatePreview=true & modalPeeking=true
    const peekBtn = document.body.querySelector('[data-testid="modal-hold-peek-btn"]') as HTMLButtonElement;
    assert.ok(peekBtn);
    await act(async () => {
      peekBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
    });
    assert.equal(getModalPeeking(), true);
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, true);
    assert.notEqual(useSupportPainterStore.getState().lastPipelineResult, prevPipeline);

    // Releasing pointer clears modalPeeking
    await act(async () => { window.dispatchEvent(new Event('pointerup')); });
    assert.equal(getModalPeeking(), false);

    // Cancel restores pre-modal showCandidatePreview=false & prior pipeline result
    const cancelBtn = document.body.querySelector('[data-testid="modal-cancel-btn"]') as HTMLButtonElement;
    await act(async () => { cancelBtn.click(); });
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);
    assert.equal(useSupportPainterStore.getState().lastPipelineResult, prevPipeline);

    // Re-open, modify draft, click Apply while showCandidatePreview was false -> preserves hidden preview (no ghost spheres)
    await act(async () => { openPlacementStackModal(10, 'slots'); });
    const addPerimeter = document.body.querySelector('[data-testid="add-op-perimeter"]') as HTMLButtonElement;
    await act(async () => { addPerimeter.click(); });
    const applyBtn = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtn.click(); });
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);
    assert.equal(useSupportPainterStore.getState().lastPipelineResult, prevPipeline);

    // Re-open with showCandidatePreview=true, click Apply -> refreshes preview!
    await act(async () => {
      useSupportPainterStore.getState().setShowCandidatePreview(true);
      openPlacementStackModal(10, 'slots');
    });
    const applyBtnOn = document.body.querySelector('[data-testid="modal-apply-btn"]') as HTMLButtonElement;
    await act(async () => { applyBtnOn.click(); });
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, true);
    assert.ok(useSupportPainterStore.getState().lastPipelineResult);
  } finally {
    unregister();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    closePlacementStackModal();
    clearModelDirtySinceBuild(modelId);
    resetTransientPainterModes();
    useSupportPainterStore.getState().resetAllPainterState();
    resetStore();
    clearHistory();
  }
});

test('CandidateDiagnosticsBar removes stage stats rows, renders DF lit Instant Mode button with 0 role=switch, and toggling ON builds unbuilt ROIs immediately (D3)', async () => {
  const modelId = 'instant-toggle-m2';
  clearHistory();
  resetStore();
  resetTransientPainterModes();
  useSupportPainterStore.getState().resetAllPainterState();
  useSupportPainterStore.getState().setCurrentModelId(modelId);
  seedPaintedRoi(modelId, 'roi-unbuilt-1');

  const mesh = makeDownwardPlateMesh();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  const unregister = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  const tree = await renderWithProviders(
    <CandidateDiagnosticsBar
      currentModelId={modelId}
      hasEnforcerRegions={true}
      lastPipelineResult={{
        acceptedCandidates: [],
        suppressedCandidates: [],
        blockedCandidates: [],
        stageMetrics: [],
        totalDurationMs: 12,
      }}
      failedCandidates={[]}
      activeFailureIndex={null}
      isolatedStage={null}
    />,
  );

  try {
    // 0 stage breadcrumb/stats rows and 0 role="switch"
    assert.equal(tree.container.querySelector('[data-testid="stage-breadcrumb-chips"]'), null);
    assert.equal(tree.container.querySelectorAll('[role="switch"]').length, 0);

    const instantBtn = tree.container.querySelector('[data-testid="instant-mode-toggle"]') as HTMLButtonElement | null;
    assert.ok(instantBtn, 'DF lit Instant Mode button must render');
    assert.equal(instantBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(countLinkedSupports(modelId, 'roi-unbuilt-1'), 0);

    // Toggling Instant Mode ON immediately builds unbuilt enforcer ROI (Decision D3)
    await act(async () => { instantBtn.click(); });
    assert.equal(useSupportPainterStore.getState().instantMode, true);
    assert.equal(instantBtn.getAttribute('aria-pressed'), 'true');
    assert.ok(countLinkedSupports(modelId, 'roi-unbuilt-1') > 0, 'unbuilt ROI must be built immediately on Instant Mode ON');
  } finally {
    unregister();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    clearModelDirtySinceBuild(modelId);
    resetTransientPainterModes();
    useSupportPainterStore.getState().resetAllPainterState();
    resetStore();
    clearHistory();
  }
});
