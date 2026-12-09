import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { snapshotGeometryPositions } from '@/utils/geometrySnapshot';
import { clearPreparedGeometryCacheForModel, prepareResidentModelsForOutput } from '../prepareModelGeometry';
import { deleteStoredMeshModifiers, storeModelMeshModifiers } from '../meshModifierStore';
import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';

// A native mesh store that hollows by id; each hollow returns a fresh result id.
function fakeTauri() {
  let nextResult = 1;
  return fakeMeshStoreCore((cmd) => {
    switch (cmd) {
      case 'mesh_store_lease':
        return { missing: [] };
      case 'mesh_hollow_staged':
        return JSON.stringify({ removedVoxels: 10, meshId: `hollow-result-${nextResult++}` });
      default:
        return undefined;
    }
  });
}

async function prepare(core: TauriCoreModule, model: LoadedModel) {
  const prepared = await prepareResidentModelsForOutput(core, [model], 'lease');
  return { ...prepared.parts[0], baked: prepared.modifiedModelCount > 0 };
}

function buildHollowedModel(
  rotation: THREE.Euler,
  blockedVoxelIndices: number[],
  scale: THREE.Vector3 = new THREE.Vector3(1, 1, 1),
): LoadedModel {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0, 2, 0, 0, 0, 2, 0,
  ], 3));
  geometry.setIndex([0, 1, 2]);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox?.clone() ?? new THREE.Box3();
  return {
    id: 'hollow-model',
    name: 'hollow-model.stl',
    visible: true,
    polygonCount: 1,
    geometry: {
      geometry,
      bbox,
      center: bbox.getCenter(new THREE.Vector3()),
      size: bbox.getSize(new THREE.Vector3()),
      flatteningPlanes: [],
    },
    transform: {
      position: new THREE.Vector3(),
      rotation,
      scale,
    },
    meshModifiers: {
      hollowing: {
        enabled: true,
        bakedIntoGeometry: false,
        ...snapshotGeometryPositions(geometry),
        blockedVoxelIndices,
        mode: 'cavity',
        voxelSizeMm: 0.5,
        shellThicknessMm: 2,
        openFace: 'z_max',
      },
    },
  } as unknown as LoadedModel;
}

test('flags-only hollowing leaves the restored model solid at output', async () => {
  const { core, calls } = fakeTauri();
  const model = buildHollowedModel(new THREE.Euler(), []);
  const source = model.meshModifiers?.hollowing;
  assert.ok(source);
  model.meshModifiers = undefined;
  try {
    storeModelMeshModifiers(model.id, {
      hollowing: { ...source, sourcePositionsBase64: undefined, sourcePositionCount: undefined },
    });
    const prepared = await prepare(core, model);
    assert.equal(prepared.baked, false);
    assert.equal(calls.filter(({ cmd }) => cmd === 'mesh_hollow_staged').length, 0);
  } finally {
    clearPreparedGeometryCacheForModel(model.id);
    deleteStoredMeshModifiers(model.id);
    model.geometry.geometry.dispose();
  }
});

test('slice-time hollowing forwards painted blocked voxel indices', async () => {
  const { core, calls } = fakeTauri();
  const model = buildHollowedModel(new THREE.Euler(0, 0, 0), [3, 5, 8]);
  try {
    await prepare(core, model);

    const hollowCall = calls.find((call) => call.cmd === 'mesh_hollow_staged');
    assert.ok(hollowCall, 'expected mesh_hollow_staged to be invoked');
    const options = JSON.parse(
      (hollowCall.args as { optionsJson: string }).optionsJson,
    ) as { blockedVoxelIndices?: number[] };
    assert.deepEqual(
      options.blockedVoxelIndices,
      [3, 5, 8],
      'painted blockers must reach the slice-time hollow, not be silently dropped',
    );
  } finally {
    clearPreparedGeometryCacheForModel(model.id);
  }
});

test('slice-time hollow cache misses when the model rotation changes', async () => {
  const { core, calls } = fakeTauri();
  const modelA = buildHollowedModel(new THREE.Euler(0, 0, 0), []);
  try {
    await prepare(core, modelA);

    // Same geometry object (same uuid/versions), different rotation — today
    // this is a cache HIT and the stale-orientation cavity is served.
    const modelB = {
      ...modelA,
      transform: {
        ...modelA.transform,
        rotation: new THREE.Euler(0, 0, Math.PI / 2),
      },
    } as LoadedModel;
    await prepare(core, modelB);

    const hollowCalls = calls.filter((call) => call.cmd === 'mesh_hollow_staged');
    assert.equal(
      hollowCalls.length,
      2,
      'rotating the model must invalidate the prepared-geometry cache',
    );
    const optionsB = JSON.parse(
      (hollowCalls[1].args as { optionsJson: string }).optionsJson,
    ) as { rotationQuat?: number[] };
    assert.ok(
      Math.abs((optionsB.rotationQuat?.[2] ?? 0) - Math.sin(Math.PI / 4)) < 1e-6,
      'second hollow must be computed at the new rotation',
    );
  } finally {
    clearPreparedGeometryCacheForModel(modelA.id);
  }
});

test('slice-time hollow cache misses when the painted blockers change', async () => {
  const { core, calls } = fakeTauri();
  const modelA = buildHollowedModel(new THREE.Euler(0, 0, 0), [1, 2]);
  try {
    await prepare(core, modelA);

    // Same geometry object + rotation, different painted blockers. Today the
    // signature ignores blockedVoxelIndices → cache HIT → the previous cavity
    // (computed without the new blockers) is served.
    const modelB = {
      ...modelA,
      meshModifiers: {
        hollowing: {
          ...(modelA.meshModifiers?.hollowing ?? {}),
          blockedVoxelIndices: [1, 2, 3],
        },
      },
    } as LoadedModel;
    await prepare(core, modelB);

    const hollowCalls = calls.filter((call) => call.cmd === 'mesh_hollow_staged');
    assert.equal(
      hollowCalls.length,
      2,
      'changing painted blockers must invalidate the prepared-geometry cache',
    );
    const optionsB = JSON.parse(
      (hollowCalls[1].args as { optionsJson: string }).optionsJson,
    ) as { blockedVoxelIndices?: number[] };
    assert.deepEqual(optionsB.blockedVoxelIndices, [1, 2, 3]);
  } finally {
    clearPreparedGeometryCacheForModel(modelA.id);
  }
});

test('slice-time hollow converts world-mm params to local-mm on scaled models', async () => {
  const { core, calls } = fakeTauri();
  // Uniform scale ×2: the voxel grid lives in local space, so a 2 mm world
  // shell must be forwarded as a 1 mm local shell — the same conversion the
  // preview and Apply paths already apply. Today the raw world value leaks
  // through, painting blockers onto a mismatched grid on scaled models.
  const model = buildHollowedModel(
    new THREE.Euler(0, 0, 0),
    [],
    new THREE.Vector3(2, 2, 2),
  );
  try {
    await prepare(core, model);

    const hollowCall = calls.find((call) => call.cmd === 'mesh_hollow_staged');
    assert.ok(hollowCall, 'expected mesh_hollow_staged to be invoked');
    const options = JSON.parse(
      (hollowCall.args as { optionsJson: string }).optionsJson,
    ) as { shellThicknessMm?: number };
    assert.ok(
      Math.abs((options.shellThicknessMm ?? 0) - 1) < 1e-9,
      `scaled-model shell must be world→local converted (expected 1, got ${options.shellThicknessMm})`,
    );
  } finally {
    clearPreparedGeometryCacheForModel(model.id);
  }
});

test('undo releases only the reversed model\'s prepared shell before another bake', async () => {
  const { core, calls } = fakeTauri();
  const model = buildHollowedModel(new THREE.Euler(), []);
  const other = { ...buildHollowedModel(new THREE.Euler(), []), id: 'other-hollow-model' } as LoadedModel;
  const hollowing = model.meshModifiers?.hollowing;
  assert.ok(hollowing);
  model.meshModifiers = undefined;
  other.meshModifiers = undefined;
  storeModelMeshModifiers(model.id, { hollowing });
  storeModelMeshModifiers(other.id, { hollowing });
  const hollowCalls = () => calls.filter(({ cmd }) => cmd === 'mesh_hollow_staged').length;
  try {
    const shell = await prepare(core, model);
    assert.ok(shell.baked);
    assert.equal(shell.meshId, 'hollow-result-1');
    await prepare(core, other);
    assert.equal(hollowCalls(), 2);

    storeModelMeshModifiers(model.id, { hollowing: { ...hollowing, enabled: false, bakedIntoGeometry: false } });
    clearPreparedGeometryCacheForModel(model.id);
    const solid = await prepare(core, model);
    assert.equal(solid.baked, false);
    assert.equal(hollowCalls(), 2, 'restored solid must not be baked');

    storeModelMeshModifiers(model.id, { hollowing });
    assert.notEqual((await prepare(core, model)).meshId, shell.meshId);
    assert.equal(hollowCalls(), 3, 're-enabled hollow must not reuse the discarded shell');
    assert.equal((await prepare(core, other)).meshId, 'hollow-result-2');
    assert.equal(hollowCalls(), 3, 'other model cache remains valid');
  } finally {
    clearPreparedGeometryCacheForModel(model.id);
    clearPreparedGeometryCacheForModel(other.id);
    deleteStoredMeshModifiers(model.id);
    deleteStoredMeshModifiers(other.id);
    model.geometry.geometry.dispose();
    other.geometry.geometry.dispose();
  }
});
