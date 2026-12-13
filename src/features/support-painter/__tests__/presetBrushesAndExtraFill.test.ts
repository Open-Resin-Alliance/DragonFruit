import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { buildClientAdjacencyMap } from '../brushes/meshAdjacency';
import { proposeRegionOnClient } from '../brushes/smartFillFlood';
import { SupportPainterRaycaster } from '../brushes/SupportPainterRaycaster';
import { OverlayTreeManager } from '../core/OverlayTreeManager';
import {
  DEFAULT_BRUSH_SETTINGS,
  DEFAULT_COLOR_SLOTS,
  isSmartFillBrushShape,
  type ColorSlotIndex,
} from '../core/types';
import {
  BUILT_IN_PRESET_IDS,
  PRESET_BRUSHES,
  createBuiltInSlotOperations,
  defaultAutoBraceForBuiltIn,
  defaultSupportPresetForBuiltIn,
  type PresetBrushId,
} from '../state/presetBrushes';
import { useSupportPainterStore } from '../state/store';
import { makeTransientStrokeId, reconcilePaintTopology } from '../state/topologyReconciler';

function makeTwoTriQuadMesh(): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        0, 0, 0, 10, 0, 0, 0, 10, 0,
        10, 0, 0, 10, 10, 0, 0, 10, 0,
      ]),
      3,
    ),
  );
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

function makeDihedralPairMesh(): THREE.Mesh {
  // Face 0 flat on XY plane (normal +Z); Face 1 shares edge (10,0,0)-(10,10,0), tilted 60 deg
  const geom = new THREE.BufferGeometry();
  const c = Math.cos(Math.PI / 3);
  const s = Math.sin(Math.PI / 3);
  geom.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array([
        0, 0, 0, 10, 0, 0, 10, 10, 0,
        10, 0, 0, 10 + 10 * c, 0, -10 * s, 10, 10, 0,
      ]),
      3,
    ),
  );
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('Wave 3: 7 Named Preset Brushes, 3 Stack Presets, ExtraFill, and ROI brush naming', () => {
  beforeEach(() => {
    useSupportPainterStore.getState().resetAllPainterState();
  });

  it('selects each of the 10 named Preset Brushes with exact slot, brush settings, and stack operations', () => {
    assert.equal(PRESET_BRUSHES.length, 10);
    const store = useSupportPainterStore.getState();
    store.setCurrentModelId('model-presets-10');

    const expected: Array<{
      id: PresetBrushId;
      name: string;
      slotId: ColorSlotIndex;
      shape: string;
      radiusMm?: number;
      smartFillMode?: string;
      dihedralAngleDeg?: number;
      ridgeAngleDeg?: number;
      ridgeConvexity?: 'convex' | 'concave';
      ops: string[];
      perimeterMode?: 'boundary' | 'midline';
      supportPresetId: 'anchor' | 'structure' | 'detail' | null;
      isBlocker?: boolean;
    }> = [
      {
        id: 'medium-foundation', name: 'Medium Foundation', slotId: 7,
        shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30,
        ops: ['minima', 'perimeter', 'infill'], perimeterMode: 'boundary', supportPresetId: 'structure',
      },
      {
        id: 'structure', name: 'Structure', slotId: 2,
        shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 40,
        ops: ['minima', 'infill'], supportPresetId: 'structure',
      },
      {
        id: 'path-follow', name: 'Path Follow', slotId: 4,
        shape: 'circle', radiusMm: 0.5,
        ops: ['minima', 'perimeter'], perimeterMode: 'midline', supportPresetId: 'structure',
      },
      {
        id: 'snap-line', name: 'Snap Line', slotId: 8,
        shape: 'chalkLine', radiusMm: 0.3,
        ops: ['minima', 'perimeter'], perimeterMode: 'midline', supportPresetId: 'structure',
      },
      {
        id: 'contour', name: 'Contour', slotId: 5,
        shape: 'extraFill', smartFillMode: 'ridge', ridgeAngleDeg: 10, ridgeConvexity: 'convex',
        ops: ['minima', 'perimeter'], perimeterMode: 'midline', supportPresetId: 'detail',
      },
      {
        id: 'crevice', name: 'Crevice', slotId: 6,
        shape: 'extraFill', smartFillMode: 'ridge', ridgeAngleDeg: 10, ridgeConvexity: 'concave',
        ops: ['minima', 'infill'], supportPresetId: 'detail',
      },
      {
        id: 'perimeter-demo', name: 'Perimeter Demo', slotId: 9,
        shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30,
        ops: ['perimeter', 'perimeter', 'infill'], perimeterMode: 'boundary', supportPresetId: 'detail',
      },
      {
        id: 'free-region', name: 'Free Region', slotId: 3,
        shape: 'sphere', radiusMm: 0.5,
        ops: ['minima', 'infill'], supportPresetId: 'detail',
      },
      {
        id: 'heavy-anchor', name: 'Heavy Anchor', slotId: 1,
        shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30,
        ops: ['minima', 'perimeter', 'infill'], perimeterMode: 'boundary', supportPresetId: 'anchor',
      },
      {
        id: 'support-blocker', name: 'Support Blocker', slotId: 0,
        shape: 'circle', radiusMm: 1.0,
        ops: [], supportPresetId: null, isBlocker: true,
      },
    ];

    for (const tc of expected) {
      useSupportPainterStore.getState().selectPresetBrush(tc.id);
      const s = useSupportPainterStore.getState();
      assert.equal(s.activePresetBrushId, tc.id, `${tc.id}: activePresetBrushId`);
      assert.equal(s.activeBrushName, tc.name, `${tc.id}: activeBrushName`);
      assert.equal(s.activeSlotId, tc.slotId, `${tc.id}: activeSlotId`);
      assert.equal(s.brush.shape, tc.shape, `${tc.id}: brush.shape`);
      if (tc.radiusMm !== undefined) assert.equal(s.brush.radiusMm, tc.radiusMm, `${tc.id}: radiusMm`);
      if (tc.smartFillMode !== undefined) assert.equal(s.brush.smartFillMode, tc.smartFillMode, `${tc.id}: smartFillMode`);
      if (tc.dihedralAngleDeg !== undefined) assert.equal(s.brush.dihedralAngleDeg, tc.dihedralAngleDeg, `${tc.id}: dihedralAngleDeg`);
      if (tc.ridgeAngleDeg !== undefined) assert.equal(s.brush.ridgeAngleDeg, tc.ridgeAngleDeg, `${tc.id}: ridgeAngleDeg`);
      if (tc.ridgeConvexity !== undefined) assert.equal(s.brush.ridgeConvexity, tc.ridgeConvexity, `${tc.id}: ridgeConvexity`);

      const cfg = s.slotConfigs[tc.slotId];
      assert.equal(cfg.supportPresetId ?? null, tc.supportPresetId, `${tc.id}: supportPresetId`);
      assert.equal(Boolean(cfg.isBlocker), Boolean(tc.isBlocker), `${tc.id}: isBlocker`);
      assert.deepEqual(cfg.operations.map((o) => o.type), tc.ops, `${tc.id}: operations`);
      if (tc.perimeterMode) {
        const perim = cfg.operations.find((o) => o.type === 'perimeter');
        assert.equal(perim?.placementMode, tc.perimeterMode, `${tc.id}: perimeter placementMode`);
      }
    }
  });

  it('uses activeBrushName in reconcilePaintTopology when naming newly created ROIs', () => {
    const mesh = makeTwoTriQuadMesh();
    const adj = buildClientAdjacencyMap(mesh.geometry);
    const tree = new OverlayTreeManager();

    try {
      const stroke1 = makeTransientStrokeId(1);
      tree.paintMacroFace(0, stroke1);
      const res1 = reconcilePaintTopology({
        modelId: 'm-roi-name',
        mesh,
        treeManager: tree,
        adjacencyMap: adj,
        touchedFaces: new Set([0]),
        strokeRegionId: stroke1,
        strokeSlotId: 1,
        mode: 'paint',
        newSeamLock: false,
        regions: [],
        slots: DEFAULT_COLOR_SLOTS,
        lockedRegionIds: new Set(),
        activeBrushName: 'Heavy Anchor',
      });
      assert.equal(res1.nextRegions.length, 1);
      assert.equal(res1.nextRegions[0].name, 'Heavy Anchor #1');

      const stroke2 = makeTransientStrokeId(5);
      tree.paintMacroFace(1, stroke2);
      const res2 = reconcilePaintTopology({
        modelId: 'm-roi-name',
        mesh,
        treeManager: tree,
        adjacencyMap: adj,
        touchedFaces: new Set([1]),
        strokeRegionId: stroke2,
        strokeSlotId: 5,
        mode: 'paint',
        newSeamLock: false,
        regions: res1.nextRegions,
        slots: DEFAULT_COLOR_SLOTS,
        lockedRegionIds: new Set(),
        activeBrushName: 'Contour',
      });
      assert.equal(res2.nextRegions.length, 2);
      assert.equal(res2.nextRegions[1].name, 'Contour #1');
    } finally {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it('defines the 3 additional stack presets (#10a dense-infill, #10b gradient-infill, #10c chunky-solid)', () => {
    for (const id of ['dense-infill', 'gradient-infill', 'chunky-solid'] as const) {
      assert.ok(BUILT_IN_PRESET_IDS.includes(id), `BUILT_IN_PRESET_IDS must include ${id}`);
    }

    // 10a: Dense Infill (Detail)
    const denseOps = createBuiltInSlotOperations('dense-infill', 1);
    assert.deepEqual(denseOps.map((o) => o.type), ['minima', 'infill']);
    assert.equal(denseOps[0].transferCurve.baseSpacingMm, 1.0);
    assert.equal(denseOps[0].transferCurve.endSpacingMm, 1.0);
    assert.equal(denseOps[1].transferCurve.baseSpacingMm, 1.0);
    assert.equal(denseOps[1].transferCurve.endSpacingMm, 1.0);
    assert.ok(denseOps.every((o) => o.presetId === null));
    assert.equal(defaultSupportPresetForBuiltIn('dense-infill'), 'detail');
    assert.equal(defaultAutoBraceForBuiltIn('dense-infill'), false);

    // 10b: Gradient Infill (Structure)
    const gradOps = createBuiltInSlotOperations('gradient-infill', 2);
    assert.deepEqual(gradOps.map((o) => o.type), ['minima', 'infill']);
    assert.equal(gradOps[0].transferCurve.baseSpacingMm, 2.0);
    assert.equal(gradOps[0].transferCurve.endSpacingMm, 2.0);
    assert.equal(gradOps[1].transferCurve.type, 'linear');
    assert.equal(gradOps[1].transferCurve.baseSpacingMm, 2.0);
    assert.equal(gradOps[1].transferCurve.endSpacingMm, 5.0);
    assert.ok(gradOps.every((o) => o.presetId === null));
    assert.equal(defaultSupportPresetForBuiltIn('gradient-infill'), 'structure');
    assert.equal(defaultAutoBraceForBuiltIn('gradient-infill'), true);

    // 10c: Chunky Solid (Mixed)
    const chunkyOps = createBuiltInSlotOperations('chunky-solid', 2);
    assert.deepEqual(chunkyOps.map((o) => o.type), ['perimeter', 'minima', 'infill']);
    assert.equal(chunkyOps[0].transferCurve.baseSpacingMm, 2.0);
    assert.equal(chunkyOps[0].transferCurve.endSpacingMm, 2.0);
    assert.equal(chunkyOps[0].presetId, 'anchor');
    assert.equal(chunkyOps[1].transferCurve.baseSpacingMm, 2.0);
    assert.equal(chunkyOps[1].transferCurve.endSpacingMm, 2.0);
    assert.equal(chunkyOps[1].presetId, 'detail');
    assert.equal(chunkyOps[2].transferCurve.type, 'linear');
    assert.equal(chunkyOps[2].transferCurve.baseSpacingMm, 1.0);
    assert.equal(chunkyOps[2].transferCurve.endSpacingMm, 3.0);
    assert.equal(chunkyOps[2].presetId, 'structure');
    for (const op of chunkyOps) {
      assert.equal(op.suppression.scope, 'current');
      assert.equal(op.suppression.suppressMinima, false);
      assert.equal(op.suppression.suppressPerimeter, false);
      assert.equal(op.suppression.suppressInfill, true);
    }
    assert.equal(defaultSupportPresetForBuiltIn('chunky-solid'), 'structure');
    assert.equal(defaultAutoBraceForBuiltIn('chunky-solid'), true);
  });

  it('forces planar mode for smartFill while letting extraFill run shell/smooth/coplanar/ridge floods', () => {
    assert.equal(isSmartFillBrushShape('smartFill'), true);
    assert.equal(isSmartFillBrushShape('extraFill'), true);
    assert.equal(isSmartFillBrushShape('circle'), false);

    const mesh = makeDihedralPairMesh();
    const adj = buildClientAdjacencyMap(mesh.geometry);
    const tree = new OverlayTreeManager();
    const raycaster = new SupportPainterRaycaster(tree);

    try {
      // Face 0 & Face 1 meet at 60 deg: planar @ 20 deg keeps only [0], shell floods [0, 1]
      const smartForced = proposeRegionOnClient(adj, 0, {
        ...DEFAULT_BRUSH_SETTINGS,
        shape: 'smartFill',
        smartFillMode: 'shell',
        dihedralAngleDeg: 20,
      });
      assert.deepEqual(smartForced, [0], 'smartFill must force planar mode even if smartFillMode is shell');

      const extraShell = proposeRegionOnClient(adj, 0, {
        ...DEFAULT_BRUSH_SETTINGS,
        shape: 'extraFill',
        smartFillMode: 'shell',
        dihedralAngleDeg: 20,
      });
      assert.deepEqual(extraShell.sort((a, b) => a - b), [0, 1], 'extraFill must honor shell mode');

      // Raycaster paintSmartFill also enforces planar on smartFill and honors shell on extraFill
      raycaster.paintSmartFill(
        0, mesh,
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'smartFill', smartFillMode: 'shell', dihedralAngleDeg: 20 },
        'roi-planar-only',
      );
      assert.equal(tree.getFaceCount(), 1);

      tree.clearAll();
      raycaster.paintSmartFill(
        0, mesh,
        { ...DEFAULT_BRUSH_SETTINGS, shape: 'extraFill', smartFillMode: 'shell', dihedralAngleDeg: 20 },
        'roi-extra-shell',
      );
      assert.equal(tree.getFaceCount(), 2);
    } finally {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });
});
