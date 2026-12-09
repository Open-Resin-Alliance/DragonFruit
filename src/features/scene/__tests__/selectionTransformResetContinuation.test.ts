import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
  alignModelToLift,
  getModelLowestWorldZ,
  type LiftDropModel,
} from '@/features/scene/selectionLiftDrop';
import {
  gateDestructiveTransformSupportDeletion,
  hasDestructiveRotationChange,
  requiresDestructiveResetConfirmation,
  rotateSelectionFromActive,
  runSelectionReset,
  type PendingDestructiveTransformRequest,
  type SelectionTransformEntry,
} from '@/features/scene/selectionTransform';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { getSupportsForModel } from '@/supports/PlacementLogic/SupportModelLinker';
import {
  addRoot,
  getSnapshot,
  removeSupportEntitiesForModels,
  resetStore,
  transformSupportsForModel,
} from '@/supports/state';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import type { Roots } from '@/supports/types';
import { eulerFromGlobalEuler, quaternionFromGlobalEuler } from '@/utils/rotation';

function makeBoxGeometry(width = 10, depth = 10, height = 20): GeometryWithBounds {
  const geometry = new THREE.BoxGeometry(width, depth, height);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!.clone();
  return {
    geometry,
    bbox,
    center: bbox.getCenter(new THREE.Vector3()),
    size: bbox.getSize(new THREE.Vector3()),
    flatteningPlanes: [],
  };
}

function makeSupportRoot(id: string, modelId: string, x: number, y: number, z = 0): Roots {
  return {
    id,
    modelId,
    transform: {
      pos: { x, y, z },
      rot: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    },
    diameter: 3,
    diskHeight: 1,
    coneHeight: 2,
  };
}

function countSupportsForModel(modelId: string): number {
  const supportIds = getSupportsForModel(getSnapshot(), modelId);
  return MODEL_ID_COLLECTION_KEYS.reduce((total, key) => total + supportIds[key].length, 0);
}

function assertVecClose(actual: THREE.Vector3, expected: THREE.Vector3, eps = 1e-6) {
  assert.ok(
    actual.distanceTo(expected) <= eps,
    `expected (${expected.toArray().join(', ')}), got (${actual.toArray().join(', ')})`,
  );
}

function assertRotClose(actual: THREE.Euler, expected: THREE.Euler, eps = 1e-6) {
  assert.ok(
    quaternionFromGlobalEuler(actual).angleTo(quaternionFromGlobalEuler(expected)) <= eps,
    `expected (${expected.x}, ${expected.y}, ${expected.z}), got (${actual.x}, ${actual.y}, ${actual.z})`,
  );
}

function createResetHarness(initialModels: LiftDropModel[], liftDistance = 5) {
  const modelsById = new Map<string, LiftDropModel>(
    initialModels.map((model) => [
      model.id,
      {
        ...model,
        transform: {
          position: model.transform.position.clone(),
          rotation: model.transform.rotation.clone(),
          scale: model.transform.scale.clone(),
        },
      },
    ]),
  );

  const continueRef: { current: (() => void) | null } = { current: null };
  let pendingPrompt: PendingDestructiveTransformRequest | null = null;
  let promptOpenCount = 0;
  let applyCount = 0;
  let commitHistoryCount = 0;
  let islandClearCount = 0;

  const getEntries = (targetIds: readonly string[]): SelectionTransformEntry[] =>
    targetIds
      .map((id) => modelsById.get(id))
      .filter((model): model is LiftDropModel => Boolean(model))
      .map((model) => ({
        id: model.id,
        transform: {
          position: model.transform.position.clone(),
          rotation: model.transform.rotation.clone(),
          scale: model.transform.scale.clone(),
        },
      }));

  const holdBottoms = (
    entries: SelectionTransformEntry[],
    beforeEntries: SelectionTransformEntry[],
  ): SelectionTransformEntry[] => {
    const beforeById = new Map(beforeEntries.map((entry) => [entry.id, entry.transform]));
    return entries.map((entry) => {
      const model = modelsById.get(entry.id);
      const before = beforeById.get(entry.id);
      if (!model || !before) return entry;
      return {
        ...entry,
        transform: alignModelToLift({ ...model, transform: before }, entry.transform, liftDistance),
      };
    });
  };

  const applyUpdates = (updates: SelectionTransformEntry[]) => {
    applyCount += 1;
    for (const update of updates) {
      const current = modelsById.get(update.id);
      if (!current) continue;
      transformSupportsForModel(update.id, current.transform, update.transform);
      modelsById.set(update.id, {
        ...current,
        transform: {
          position: update.transform.position.clone(),
          rotation: update.transform.rotation.clone(),
          scale: update.transform.scale.clone(),
        },
      });
    }
  };

  const requestDestructiveSupportDeletion = (
    operationLabel: string,
    targetIds: readonly string[],
    onContinue?: () => void,
  ) => gateDestructiveTransformSupportDeletion({
    isPrepareMode: true,
    targetIds,
    hasPendingPrompt: pendingPrompt !== null,
    getSupportCountForModel: countSupportsForModel,
    operationLabel,
    onContinue,
    continueRef,
    onOpenPrompt: (request) => {
      promptOpenCount += 1;
      pendingPrompt = request;
    },
  });

  const confirmPrompt = () => {
    assert.ok(pendingPrompt, 'expected a pending destructive confirmation prompt');
    removeSupportEntitiesForModels(pendingPrompt.supportedModelIds);
    pendingPrompt = null;
    const continueAfterDeletion = continueRef.current;
    continueRef.current = null;
    continueAfterDeletion?.();
  };

  const cancelPrompt = () => {
    continueRef.current = null;
    pendingPrompt = null;
  };

  const triggerReset = (reset: 'rotation' | 'scale', targetIds: readonly string[]) =>
    runSelectionReset({
      reset,
      targetIds,
      operationLabel: reset === 'rotation' ? 'Reset Rotation' : 'Reset Scale',
      getEntries,
      holdBottoms,
      applyUpdates,
      commitPendingHistory: () => {
        commitHistoryCount += 1;
      },
      clearIslandScanData: () => {
        islandClearCount += 1;
      },
      requestDestructiveSupportDeletion,
    });

  return {
    modelsById,
    continueRef,
    getPendingPrompt: () => pendingPrompt,
    getStats: () => ({
      promptOpenCount,
      applyCount,
      commitHistoryCount,
      islandClearCount,
    }),
    requestDestructiveSupportDeletion,
    confirmPrompt,
    cancelPrompt,
    triggerReset,
  };
}

test('Reset Rotation with non-zero X/Y tilt defers behind destructive support dialog and continues once on confirm', () => {
  resetStore();
  try {
    const geom = makeBoxGeometry(10, 10, 20);
    const tiltedRotation = eulerFromGlobalEuler({
      x: Math.PI / 6,
      y: Math.PI / 12,
      z: Math.PI / 4,
    });
    const initialModel: LiftDropModel = {
      id: 'model-a',
      geometry: geom,
      transform: {
        position: new THREE.Vector3(4, -2, 18),
        rotation: tiltedRotation.clone(),
        scale: new THREE.Vector3(1, 1, 1),
      },
    };
    const initialBottomZ = getModelLowestWorldZ(initialModel);
    addRoot(makeSupportRoot('root-a', 'model-a', 4, -2, 0));

    const harness = createResetHarness([initialModel]);
    const ranImmediately = harness.triggerReset('rotation', ['model-a']);

    assert.equal(ranImmediately, false);
    assert.deepEqual(harness.getPendingPrompt(), {
      supportedModelIds: ['model-a'],
      supportCount: 1,
      operationLabel: 'Reset Rotation',
    });
    assert.equal(harness.getStats().applyCount, 0);
    assert.equal(harness.getStats().islandClearCount, 0);
    assert.equal(countSupportsForModel('model-a'), 1);
    assertRotClose(harness.modelsById.get('model-a')!.transform.rotation, tiltedRotation);

    harness.confirmPrompt();

    assert.equal(harness.getPendingPrompt(), null);
    assert.equal(harness.continueRef.current, null);
    assert.equal(countSupportsForModel('model-a'), 0);
    assert.equal(harness.getStats().applyCount, 1);
    assert.equal(harness.getStats().commitHistoryCount, 1);
    assert.equal(harness.getStats().islandClearCount, 1);

    const updated = harness.modelsById.get('model-a')!;
    assertRotClose(updated.transform.rotation, eulerFromGlobalEuler({ x: 0, y: 0, z: 0 }));
    assert.equal(updated.transform.rotation.order, 'ZYX');
    assert.ok(
      Math.abs(getModelLowestWorldZ(updated) - initialBottomZ) < 1e-6,
      'Reset Rotation holds the model bottom height',
    );
  } finally {
    resetStore();
  }
});

test('Reset Scale with supports defers behind destructive dialog, continues on confirm, and cancels cleanly', () => {
  resetStore();
  try {
    const geom = makeBoxGeometry(10, 10, 20);
    const initialModel: LiftDropModel = {
      id: 'model-scale',
      geometry: geom,
      transform: {
        position: new THREE.Vector3(0, 0, 25),
        rotation: eulerFromGlobalEuler({ x: 0, y: 0, z: 0 }),
        scale: new THREE.Vector3(2, 2, 2),
      },
    };
    const initialBottomZ = getModelLowestWorldZ(initialModel);
    addRoot(makeSupportRoot('root-scale', 'model-scale', 1, 1, 0));

    const harness = createResetHarness([initialModel]);

    // Cancel leaves supports and scale intact.
    assert.equal(harness.triggerReset('scale', ['model-scale']), false);
    harness.cancelPrompt();
    assert.equal(harness.continueRef.current, null);
    assert.equal(countSupportsForModel('model-scale'), 1);
    assertVecClose(harness.modelsById.get('model-scale')!.transform.scale, new THREE.Vector3(2, 2, 2));
    assert.equal(harness.getStats().applyCount, 0);

    // Retry and confirm executes reset once, holds bottom, and does not clear island scan data.
    assert.equal(harness.triggerReset('scale', ['model-scale']), false);
    harness.confirmPrompt();

    assert.equal(countSupportsForModel('model-scale'), 0);
    assert.equal(harness.getStats().applyCount, 1);
    assert.equal(harness.getStats().islandClearCount, 0);

    const updated = harness.modelsById.get('model-scale')!;
    assertVecClose(updated.transform.scale, new THREE.Vector3(1, 1, 1));
    assert.ok(
      Math.abs(getModelLowestWorldZ(updated) - initialBottomZ) < 1e-6,
      'Reset Scale holds the model bottom height',
    );
  } finally {
    resetStore();
  }
});

test('Reset Rotation and Reset Scale execute immediately once without double-running when no supports exist', () => {
  resetStore();
  try {
    const geom = makeBoxGeometry(8, 12, 16);
    const initialModel: LiftDropModel = {
      id: 'model-clean',
      geometry: geom,
      transform: {
        position: new THREE.Vector3(-5, 3, 15),
        rotation: eulerFromGlobalEuler({ x: 0.4, y: -0.25, z: 0.8 }),
        scale: new THREE.Vector3(1.5, 1.5, 1.5),
      },
    };
    const initialBottomZ = getModelLowestWorldZ(initialModel);
    const harness = createResetHarness([initialModel]);

    const rotResult = harness.triggerReset('rotation', ['model-clean']);
    assert.equal(rotResult, true);
    assert.equal(harness.getPendingPrompt(), null);
    assert.equal(harness.continueRef.current, null);
    assert.equal(harness.getStats().promptOpenCount, 0);
    assert.equal(harness.getStats().applyCount, 1);
    assert.equal(harness.getStats().islandClearCount, 1);

    const scaleResult = harness.triggerReset('scale', ['model-clean']);
    assert.equal(scaleResult, true);
    assert.equal(harness.getPendingPrompt(), null);
    assert.equal(harness.continueRef.current, null);
    assert.equal(harness.getStats().promptOpenCount, 0);
    assert.equal(harness.getStats().applyCount, 2);
    assert.equal(harness.getStats().islandClearCount, 1);

    const updated = harness.modelsById.get('model-clean')!;
    assertRotClose(updated.transform.rotation, eulerFromGlobalEuler({ x: 0, y: 0, z: 0 }));
    assertVecClose(updated.transform.scale, new THREE.Vector3(1, 1, 1));
    assert.ok(Math.abs(getModelLowestWorldZ(updated) - initialBottomZ) < 1e-6);
  } finally {
    resetStore();
  }
});

test('Pure Z-rotation and pure-Z Reset Rotation rotate attached supports without destructive prompt, while X/Y triggers prompt', () => {
  resetStore();
  try {
    const geom = makeBoxGeometry(10, 10, 10);
    const initialModel: LiftDropModel = {
      id: 'model-z',
      geometry: geom,
      transform: {
        position: new THREE.Vector3(10, 0, 8),
        rotation: eulerFromGlobalEuler({ x: 0, y: 0, z: 0 }),
        scale: new THREE.Vector3(1, 1, 1),
      },
    };
    // Support root sits +6 mm in +X relative to the model at (10, 0, 8).
    addRoot(makeSupportRoot('root-z', 'model-z', 16, 0, 0));

    const harness = createResetHarness([initialModel]);
    const currentRot = harness.modelsById.get('model-z')!.transform.rotation;

    // 1. Pure Z rotation (+90 deg) is non-destructive and rotates attached supports cleanly.
    const nextZ = { x: 0, y: 0, z: Math.PI / 2 };
    assert.equal(hasDestructiveRotationChange(currentRot, nextZ), false);
    assert.equal(hasDestructiveRotationChange(currentRot, { x: 0.1, y: 0, z: 0 }), true);
    assert.equal(hasDestructiveRotationChange(currentRot, { x: 0, y: -0.1, z: 0 }), true);

    const beforeEntries: SelectionTransformEntry[] = [
      { id: 'model-z', transform: harness.modelsById.get('model-z')!.transform },
    ];
    const rotatedZ = rotateSelectionFromActive(
      beforeEntries,
      'model-z',
      eulerFromGlobalEuler(nextZ),
      'individual',
    );
    transformSupportsForModel('model-z', beforeEntries[0].transform, rotatedZ[0].transform);
    harness.modelsById.set('model-z', {
      ...harness.modelsById.get('model-z')!,
      transform: rotatedZ[0].transform,
    });

    const rotatedRootPos = getSnapshot().roots['root-z'].transform.pos;
    assertVecClose(
      new THREE.Vector3(rotatedRootPos.x, rotatedRootPos.y, rotatedRootPos.z),
      new THREE.Vector3(10, 6, 0),
    );
    assert.equal(countSupportsForModel('model-z'), 1);

    // 2. Pure-Z Reset Rotation (X=0, Y=0, Z=90 deg -> 0) does NOT prompt and rotates support back.
    assert.equal(
      requiresDestructiveResetConfirmation(
        [{ id: 'model-z', transform: harness.modelsById.get('model-z')!.transform }],
        'rotation',
      ),
      false,
    );
    const resetImmediately = harness.triggerReset('rotation', ['model-z']);
    assert.equal(resetImmediately, true);
    assert.equal(harness.getStats().promptOpenCount, 0);
    assert.equal(countSupportsForModel('model-z'), 1);
    const restoredRootPos = getSnapshot().roots['root-z'].transform.pos;
    assertVecClose(
      new THREE.Vector3(restoredRootPos.x, restoredRootPos.y, restoredRootPos.z),
      new THREE.Vector3(16, 0, 0),
    );

    // 3. Non-zero X/Y rotation makes Reset Rotation require destructive confirmation when supports exist.
    const withTilt: SelectionTransformEntry = {
      id: 'model-z',
      transform: {
        position: new THREE.Vector3(10, 0, 8),
        rotation: eulerFromGlobalEuler({ x: 0, y: 0.25, z: 0.5 }),
        scale: new THREE.Vector3(1, 1, 1),
      },
    };
    assert.equal(requiresDestructiveResetConfirmation([withTilt], 'rotation'), true);
    harness.modelsById.set('model-z', {
      ...harness.modelsById.get('model-z')!,
      transform: withTilt.transform,
    });
    assert.equal(harness.triggerReset('rotation', ['model-z']), false);
    assert.equal(harness.getStats().promptOpenCount, 1);
  } finally {
    resetStore();
  }
});
