import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import * as THREE from 'three';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { resetStore } from '@/supports/state';
import { useSupportPainterStore } from '../../state/store';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import { SupportPainterPanel } from '../SupportPainterPanel';

function createOverhangTestMesh(): THREE.Mesh {
  const geom = new THREE.BoxGeometry(10, 10, 10);
  geom.translate(0, 0, 12);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

function findButtonByText(container: HTMLElement, pattern: RegExp): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) => pattern.test(b.textContent ?? ''));
}

test('SupportPainterPanel covers brush toggles, Lasso/ChalkLine, Preview/Build, stage chips, and ROI tab', async () => {
  resetStore();
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId('model-panel-1');

  const mesh = createOverhangTestMesh();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(0, -30, 20);
  const unregister = registerPainterViewportContext('model-panel-1', {
    modelId: 'model-panel-1',
    mesh,
    camera,
    controls: null,
  });

  // Paint bottom faces of the box (indices 0..11) into a Slot 1 enforcer ROI
  const allFaces = new Set<number>([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  store.addRegion({
    id: 'roi-overhang-1',
    modelId: 'model-panel-1',
    name: 'Bottom Overhang',
    slotId: 1,
    visible: true,
    locked: false,
    faceIds: allFaces,
    subTriangleCount: 12,
    surfaceAreaMm2: 100,
    createdAt: Date.now(),
  });

  const tree = await renderWithProviders(<SupportPainterPanel />);

  try {
    const text = tree.container.textContent ?? '';
    assert.match(text, /Support Painter/);
    assert.match(text, /Paint & Rules/);
    assert.match(text, /Regions \(1\)/);
    assert.ok(tree.container.querySelector('[data-testid="floating-color-slot-dock"]'));

    // Toggle Textured Surface (useMacroNormals)
    const macroToggle = tree.container.querySelector('[data-testid="macro-normals-toggle"]') as HTMLButtonElement;
    assert.ok(macroToggle, 'Textured Surface toggle should render');
    await act(async () => {
      macroToggle.click();
    });
    assert.equal(useSupportPainterStore.getState().brush.useMacroNormals, true);

    // Select Lasso and ChalkLine brush shapes
    const lassoBtn = tree.container.querySelector('[data-testid="brush-shape-lasso"]') as HTMLButtonElement;
    const chalkBtn = tree.container.querySelector('[data-testid="brush-shape-chalkLine"]') as HTMLButtonElement;
    assert.ok(lassoBtn && chalkBtn, 'Lasso and ChalkLine buttons must render');

    await act(async () => {
      lassoBtn.click();
    });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'lasso');

    await act(async () => {
      chalkBtn.click();
    });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'chalkLine');

    // Run Preview Candidates -> populates lastPipelineResult + stage chips
    const previewBtn = tree.container.querySelector('[data-testid="preview-candidates-btn"]') as HTMLButtonElement;
    assert.ok(previewBtn && !previewBtn.disabled);
    await act(async () => {
      previewBtn.click();
    });

    assert.ok(useSupportPainterStore.getState().lastPipelineResult, 'Preview should store pipeline result');
    assert.ok(tree.container.querySelector('[data-testid="stage-breadcrumb-chips"]'), 'Stage chips should render');

    // Toggle stage isolation chip
    const minimaChip = tree.container.querySelector('[data-testid="stage-chip-minima"]') as HTMLButtonElement;
    await act(async () => {
      minimaChip.click();
    });
    assert.equal(useSupportPainterStore.getState().isolatedStage, 'minima');

    await act(async () => {
      minimaChip.click();
    });
    assert.equal(useSupportPainterStore.getState().isolatedStage, null);

    // Run Build Supports -> exits preview & shows build status
    const buildBtn = tree.container.querySelector('[data-testid="build-supports-btn"]') as HTMLButtonElement;
    await act(async () => {
      buildBtn.click();
    });
    assert.equal(useSupportPainterStore.getState().showCandidatePreview, false);
    assert.ok(tree.container.querySelector('[data-testid="build-status-message"]'));

    // Switch to Regions tab, open AdaptiveROIDock, then delete ROI
    const regionsTab = findButtonByText(tree.container, /Regions \(/);
    assert.ok(regionsTab);
    await act(async () => {
      regionsTab.click();
    });
    assert.match(tree.container.textContent ?? '', /Bottom Overhang/);
    assert.match(tree.container.textContent ?? '', /12 faces/);

    const popOutBtn = tree.container.querySelector('[data-testid="open-satellite-roi-dock-btn"]') as HTMLButtonElement;
    assert.ok(popOutBtn);
    await act(async () => {
      popOutBtn.click();
    });
    assert.ok(tree.container.querySelector('[data-testid="adaptive-roi-dock"]'));

    const deleteBtn = tree.container.querySelector('[data-testid="roi-delete-roi-overhang-1"]') as HTMLButtonElement;
    assert.ok(deleteBtn);
    await act(async () => {
      deleteBtn.click();
    });
    assert.equal(useSupportPainterStore.getState().regions.length, 0);
  } finally {
    unregister();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    useSupportPainterStore.getState().resetAllPainterState();
    resetStore();
  }
});
