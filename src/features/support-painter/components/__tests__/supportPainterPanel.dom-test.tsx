import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import * as THREE from 'three';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { resetStore } from '@/supports/state';
import {
  clearIslandAnalysisSnapshot,
  publishIslandAnalysisSnapshot,
} from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { useSupportPainterStore } from '../../state/store';
import { registerPainterViewportContext } from '../../viewport/cameraFocusHelper';
import { ENABLE_SELECT_ENTITY_HUD } from '../../viewport/roiMetrics';
import {
  clearModelDirtySinceBuild,
  closePlacementStackModal,
  getOverhangPromoteMode,
  requestRoiListFocus,
  resetTransientPainterModes,
  setNewSeamLock,
} from '../../viewport/viewportHoverState';
import { SupportPainterPanel } from '../SupportPainterPanel';

function createOverhangTestMesh(): THREE.Mesh {
  const geom = new THREE.BoxGeometry(10, 10, 10);
  geom.translate(0, 0, 12);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

test('SupportPainterPanel single-view layout, More shapes, Brush Options, Sample, Edit Stack modal, Analysis Layers, confirmed Clear, L focus, and portaled HUDs', async () => {
  const modelId = 'model-panel-v4';
  resetStore();
  resetTransientPainterModes();
  setNewSeamLock(false);
  clearIslandAnalysisSnapshot(modelId);

  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setIsActive(true);
  store.setCurrentModelId(modelId);

  const mesh = createOverhangTestMesh();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(0, -30, 20);
  const unregister = registerPainterViewportContext(modelId, { modelId, mesh, camera, controls: null });

  store.addRegion({
    id: 'roi-slot1-a',
    modelId,
    name: 'Bottom Overhang',
    slotId: 1,
    visible: true,
    locked: false,
    faceIds: new Set<number>([0, 1, 2, 3]),
    subTriangleCount: 4,
    surfaceAreaMm2: 100,
    createdAt: Date.now(),
  });
  store.addRegion({
    id: 'roi-slot2-b',
    modelId,
    name: 'Side Fin',
    slotId: 2,
    visible: true,
    locked: false,
    faceIds: new Set<number>([4, 5]),
    subTriangleCount: 2,
    surfaceAreaMm2: 50,
    createdAt: Date.now() + 1,
  });

  const tree = await renderWithProviders(<SupportPainterPanel />);

  try {
    // 1. Single-view zero-tab layout, borderless CardHeader, & zero deleted docks
    const text = tree.container.textContent ?? '';
    assert.match(text, /Support Painter/);
    assert.doesNotMatch(text, /Paint & Rules/);
    assert.equal(tree.container.querySelector('[data-testid="adaptive-roi-dock"]'), null);
    assert.equal(tree.container.querySelector('[data-testid="floating-color-slot-dock"]'), null);
    assert.match(text, /Bottom Overhang/);
    const cardHeader = tree.container.querySelector('h2')?.closest('div')?.parentElement;
    assert.ok(cardHeader, 'CardHeader must exist');
    assert.equal(cardHeader.classList.contains('border-b'), false, 'CardHeader must NOT have border-b');

    // 1b. 10 named Preset Brush buttons render directly and apply brush + slot presets
    const expectedPresetLabels = [
      'Medium Foundation', 'Structure', 'Path Follow', 'Snap Line', 'Contour',
      'Crevice', 'Perimeter Demo', 'Free Region', 'Heavy Anchor', 'Support Blocker',
    ];
    for (const label of expectedPresetLabels) {
      assert.equal(text.includes(label), true, label);
    }
    const contourPresetBtn = tree.container.querySelector('[data-testid="preset-brush-contour"]') as HTMLButtonElement;
    assert.ok(contourPresetBtn);
    await act(async () => { contourPresetBtn.click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 5);
    assert.equal(useSupportPainterStore.getState().brush.shape, 'extraFill');
    assert.equal(useSupportPainterStore.getState().brush.smartFillMode, 'ridge');
    assert.equal(useSupportPainterStore.getState().brush.ridgeConvexity, 'convex');
    const heavyAnchorBtn = tree.container.querySelector('[data-testid="preset-brush-heavy-anchor"]') as HTMLButtonElement;
    await act(async () => { heavyAnchorBtn.click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 1);
    assert.equal(useSupportPainterStore.getState().brush.shape, 'smartFill');

    // 2. Sample button removed; Paint | Erase | Select SegmentedControl uses green accent-secondary tone
    assert.equal(tree.container.querySelector('[data-testid="tool-sample-btn"]'), null, 'Sample button must be removed');
    // i18n-ignore: test selector
    const modeGroup = tree.container.querySelector('[role="group"][aria-label="Painter tool mode"]') as HTMLElement | null;
    assert.ok(modeGroup, 'Paint | Erase | Select SegmentedControl must render');
    assert.equal(modeGroup.style.getPropertyValue('--segmented-tone'), 'var(--accent-secondary)');

    // 3. Standard 2x2 grid (SmartFill, Circle, Sphere, Chalk Line) & More popover (ExtraFill, 2D Stamp, Lasso, Facet)
    const primaryGrid = tree.container.querySelector('[data-testid="primary-brush-shapes-grid"]') as HTMLElement | null;
    assert.ok(primaryGrid, 'Standard brush grid must render');
    assert.equal(primaryGrid.classList.contains('grid-cols-2'), true, 'Standard brushes must use 2x2 grid-cols-2');
    assert.ok(primaryGrid.querySelector('[data-testid="brush-shape-smartFill"]'));
    assert.ok(primaryGrid.querySelector('[data-testid="brush-shape-circle"]'));
    assert.ok(primaryGrid.querySelector('[data-testid="brush-shape-sphere"]'));
    const chalkBtn = primaryGrid.querySelector('[data-testid="brush-shape-chalkLine"]') as HTMLButtonElement;
    assert.ok(chalkBtn, 'Chalk Line must render in Standard 2x2 grid');
    assert.equal(tree.container.querySelector('[data-testid="smartfill-mode-smooth"]'), null, 'SmartFill must render 0 mode chips');
    assert.equal(tree.container.querySelector('[data-testid="smartfill-mode-ridge"]'), null, 'SmartFill must render 0 mode chips');

    const moreBtn = tree.container.querySelector('[data-testid="brush-shape-more-btn"]') as HTMLButtonElement;
    assert.ok(moreBtn);
    await act(async () => { moreBtn.click(); });
    const extraFillBtn = tree.container.querySelector('[data-testid="brush-shape-extraFill"]') as HTMLButtonElement;
    assert.ok(extraFillBtn, 'More popover must expose ExtraFill');
    assert.ok(tree.container.querySelector('[data-testid="brush-shape-facet"]'), 'More popover must expose Facet');
    await act(async () => { extraFillBtn.click(); });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'extraFill');
    assert.equal(moreBtn.getAttribute('aria-pressed'), 'true');
    assert.match(moreBtn.textContent ?? '', /ExtraFill/);
    assert.ok(tree.container.querySelector('[data-testid="smartfill-mode-smooth"]'));
    assert.ok(tree.container.querySelector('[data-testid="smartfill-mode-shell"]'));
    assert.ok(tree.container.querySelector('[data-testid="smartfill-mode-coplanar"]'));
    const ridgeChip = tree.container.querySelector('[data-testid="smartfill-mode-ridge"]') as HTMLButtonElement;
    assert.ok(ridgeChip);
    await act(async () => { ridgeChip.click(); });
    assert.equal(useSupportPainterStore.getState().brush.smartFillMode, 'ridge');
    assert.ok(tree.container.querySelector('[data-testid="ridge-angle-slider"]'));

    await act(async () => { moreBtn.click(); });
    const lassoBtn = tree.container.querySelector('[data-testid="brush-shape-lasso"]') as HTMLButtonElement;
    assert.ok(lassoBtn);
    await act(async () => { lassoBtn.click(); });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'lasso');

    await act(async () => { chalkBtn.click(); });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'chalkLine');

    await act(async () => { moreBtn.click(); });
    const stampBtn = tree.container.querySelector('[data-testid="brush-shape-stamp2d"]') as HTMLButtonElement;
    assert.ok(stampBtn);
    await act(async () => { stampBtn.click(); });
    assert.equal(useSupportPainterStore.getState().brush.shape, 'stamp2d');
    assert.ok(tree.container.querySelector('[data-testid="stamp2d-controls"]'));
    await act(async () => { (tree.container.querySelector('[data-testid="stamp-kind-ngon"]') as HTMLButtonElement).click(); });
    assert.ok(tree.container.querySelector('[data-testid="stamp-sides-slider"]'));
    await act(async () => { (tree.container.querySelector('[data-testid="stamp-kind-star"]') as HTMLButtonElement).click(); });
    assert.ok(tree.container.querySelector('[data-testid="stamp-points-slider"]'));
    assert.ok(tree.container.querySelector('[data-testid="stamp-inner-ratio-slider"]'));

    // 4. Brush Options disclosure: DF lit/unlit aria-pressed buttons & zero role="switch"
    assert.equal(tree.container.querySelector('[data-testid="auto-heal-gaps-toggle"]'), null, 'Brush Options collapsed by default');
    const optionsToggle = tree.container.querySelector('[data-testid="brush-options-toggle"]') as HTMLButtonElement;
    await act(async () => { optionsToggle.click(); });
    assert.equal(tree.container.querySelectorAll('[role="switch"]').length, 0, 'SupportPainterPanel must contain 0 role="switch" toggles');
    const autoHealToggle = tree.container.querySelector('[data-testid="auto-heal-gaps-toggle"]') as HTMLButtonElement;
    const macroToggle = tree.container.querySelector('[data-testid="macro-normals-toggle"]') as HTMLButtonElement;
    assert.ok(autoHealToggle && macroToggle);
    assert.equal(autoHealToggle.getAttribute('aria-pressed'), 'true');
    await act(async () => { autoHealToggle.click(); });
    assert.equal(autoHealToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(useSupportPainterStore.getState().brush.infillSlivers, false);
    assert.equal(useSupportPainterStore.getState().brush.infillHoles, false);
    await act(async () => { autoHealToggle.click(); });
    assert.equal(autoHealToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(useSupportPainterStore.getState().brush.infillSlivers, true);
    assert.equal(useSupportPainterStore.getState().brush.infillHoles, true);
    assert.equal(macroToggle.getAttribute('aria-pressed'), 'false');
    await act(async () => { macroToggle.click(); });
    assert.equal(macroToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(useSupportPainterStore.getState().brush.useMacroNormals, true);

    // 5. Edit Stack... opens portaled PlacementStackModal on document.body
    const editStackBtn = tree.container.querySelector('[data-testid="edit-slot-stack-btn"]') as HTMLButtonElement;
    await act(async () => { editStackBtn.click(); });
    const modal = document.body.querySelector('[data-testid="placement-stack-modal"]');
    assert.ok(modal, 'PlacementStackModal must portal to document.body');
    assert.equal(tree.container.contains(modal), false);
    await act(async () => { closePlacementStackModal(); });

    // 6. Analysis Layers synced 1:1 with publishIslandAnalysisSnapshot
    assert.ok(tree.container.querySelector('[data-testid="analysis-layers-unscanned"]'));
    let showOverhangsState = false;
    let showMinimaState = true;
    const publishSnap = () => publishIslandAnalysisSnapshot({
      modelId,
      hasScanned: true,
      scanning: false,
      minimaIslands: [{ id: 'm1', source: 'minima', contact: new THREE.Vector3(0, 0, 7), baseZ: 7 }],
      voxelIslands: [{ id: 'v1', source: 'voxel', contact: new THREE.Vector3(1, 0, 7), baseZ: 7 }],
      overhangIslands: [{ id: 'o1', source: 'overhang', contact: new THREE.Vector3(0, 0, 7), baseZ: 7, triangleIds: [6, 7], areaMm2: 100 }],
      orderedIslands: [],
      tableStats: {
        voxelTotal: 3, voxelUnsupported: 1,
        geomTotal: 4, geomUnsupported: 2,
        coincidentTotal: 0, coincidentUnsupported: 0,
        allTotal: 7, allUnsupported: 3,
        overhangTotal: 1, overhangUnsupported: 1,
      },
      showVoxelOnly: true,
      showMinimaOnly: showMinimaState,
      showIntersection: true,
      showOverhangs: showOverhangsState,
      setShowVoxelOnly: () => {},
      setShowMinimaOnly: (v) => { showMinimaState = v; publishSnap(); },
      setShowIntersection: () => {},
      setShowOverhangs: (v) => { showOverhangsState = v; publishSnap(); },
      onRunScan: () => {},
      selectNext: () => {},
      selectPrev: () => {},
      setSelectedMarkerId: () => {},
    });

    await act(async () => { publishSnap(); });
    assert.ok(tree.container.querySelector('[data-testid="analysis-row-minima"]'));
    assert.ok(tree.container.querySelector('[data-testid="analysis-row-voxel"]'));
    assert.ok(tree.container.querySelector('[data-testid="analysis-row-overhangs"]'));
    assert.equal(tree.container.querySelector('[data-testid="analysis-minima-count"]')?.textContent, '2/4');
    assert.equal(tree.container.querySelector('[data-testid="analysis-voxel-count"]')?.textContent, '1/3');
    assert.equal(showOverhangsState, false, 'Overhangs must start Eye OFF');

    const promoteToggle = tree.container.querySelector('[data-testid="overhang-promote-mode-btn"]') as HTMLButtonElement;
    await act(async () => { promoteToggle.click(); });
    assert.equal(getOverhangPromoteMode(), true);
    assert.equal(showOverhangsState, true, 'Activating Promote mode must auto-enable Overhangs visibility');

    const promoteUncoveredBtn = tree.container.querySelector('[data-testid="overhang-promote-uncovered-btn"]') as HTMLButtonElement;
    assert.equal(promoteUncoveredBtn.disabled, false);
    const regionsBeforePromote = useSupportPainterStore.getState().regions.length;
    await act(async () => { promoteUncoveredBtn.click(); });
    assert.ok(useSupportPainterStore.getState().regions.length >= regionsBeforePromote);

    // 7. L hotkey (requestRoiListFocus) expands collapsed panel & focuses roi-search-input
    const collapseBtn = tree.container.querySelector('button[aria-expanded]') as HTMLButtonElement;
    if (collapseBtn && collapseBtn.getAttribute('aria-expanded') === 'true') {
      await act(async () => { collapseBtn.click(); });
    }
    await act(async () => { requestRoiListFocus(); });
    const searchInput = tree.container.querySelector('[data-testid="roi-search-input"]') as HTMLInputElement | null;
    assert.ok(searchInput, 'requestRoiListFocus must reveal roi-search-input');
    assert.equal(document.activeElement, searchInput, 'roi-search-input must receive focus');

    // 8. ContextualEntityInfoHUD gated off (ENABLE_SELECT_ENTITY_HUD === false); EyedropperLoupeHUD still portals
    assert.equal(ENABLE_SELECT_ENTITY_HUD, false);
    await act(async () => {
      useSupportPainterStore.getState().setEntityHud({
        visible: true, regionId: 'roi-slot1-a', slotId: 1, faceCount: 4, surfaceAreaMm2: 100,
        meanOverhangAngleDeg: 35, screenPosition: { x: 200, y: 180 },
      });
      useSupportPainterStore.getState().setEyedropper({
        active: true, isSpringLoaded: false, hoveredSlotId: 1, hoveredColor: '#ff0000',
        screenPosition: { x: 120, y: 120 },
      });
    });
    const entityHud = document.body.querySelector('[data-testid="contextual-entity-info-hud"]');
    const loupeHud = document.body.querySelector('[data-testid="eyedropper-loupe-hud"]');
    assert.equal(entityHud, null, 'ContextualEntityInfoHUD must not render when ENABLE_SELECT_ENTITY_HUD is false');
    assert.ok(loupeHud && !tree.container.contains(loupeHud), 'EyedropperLoupeHUD must portal to document.body');

    // 9. StructuredDialogModal-confirmed Clear Slot Paint & Clear Model Paint (re-select Slot 1 after brush geometry auto-forked to Custom Slot 10)
    const liveHeavyAnchorBtn = tree.container.querySelector('[data-testid="preset-brush-heavy-anchor"]') as HTMLButtonElement;
    await act(async () => { liveHeavyAnchorBtn.click(); });
    assert.equal(useSupportPainterStore.getState().activeSlotId, 1);
    const actionsBtn = tree.container.querySelector('[data-testid="roi-actions-menu-btn"]') as HTMLButtonElement;
    await act(async () => { actionsBtn.click(); });
    const clearSlotBtn = tree.container.querySelector('[data-testid="clear-slot-paint-btn"]') as HTMLButtonElement;
    await act(async () => { clearSlotBtn.click(); });
    const confirmSlotBtn = document.body.querySelector('[data-testid="confirm-clear-paint-btn"]') as HTMLButtonElement;
    assert.ok(confirmSlotBtn, 'Clear Slot Paint must open StructuredDialogModal confirmation');
    await act(async () => { confirmSlotBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.slotId === 1), false, 'Slot 1 regions cleared');
    assert.equal(useSupportPainterStore.getState().regions.some((r) => r.slotId === 2), true, 'Slot 2 regions preserved');

    await act(async () => { actionsBtn.click(); });
    const clearModelBtn = tree.container.querySelector('[data-testid="clear-model-paint-btn"]') as HTMLButtonElement;
    await act(async () => { clearModelBtn.click(); });
    const confirmModelBtn = document.body.querySelector('[data-testid="confirm-clear-paint-btn"]') as HTMLButtonElement;
    assert.ok(confirmModelBtn, 'Clear Model Paint must open StructuredDialogModal confirmation');
    await act(async () => { confirmModelBtn.click(); });
    assert.equal(useSupportPainterStore.getState().regions.length, 0, 'All model regions cleared');
  } finally {
    unregister();
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    await tree.unmount();
    clearIslandAnalysisSnapshot(modelId);
    resetTransientPainterModes();
    closePlacementStackModal();
    setNewSeamLock(false);
    clearModelDirtySinceBuild(modelId);
    useSupportPainterStore.getState().resetAllPainterState();
    resetStore();
  }
});
