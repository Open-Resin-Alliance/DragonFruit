import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { ModelMeshModifiers } from '../types';
import {
  deleteStoredMeshModifiers,
  getStoredMeshModifiers,
  resolveModelMeshModifiers,
  storeModelMeshModifiers,
} from '../meshModifierStore';
import { clearPreparedGeometryCacheForModel, prepareResidentModelsForOutput } from '../prepareModelGeometry';
import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';
import { residentMeshId } from '@/utils/residentMesh';

function fakeHollowingCore() {
  return fakeMeshStoreCore((cmd) => {
    if (cmd === 'mesh_store_lease') return { missing: [] };
    if (cmd === 'mesh_hollow_staged') return JSON.stringify({ meshId: 'hollowed' });
    return undefined;
  });
}

const HOLLOWING_MODIFIERS: ModelMeshModifiers = {
  hollowing: {
    enabled: true,
    bakedIntoGeometry: false,
    mode: 'cavity',
    voxelSizeMm: 0.65,
    shellThicknessMm: 1.2,
    sourcePositionsBase64: Buffer.from(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]).buffer).toString('base64'),
    sourcePositionCount: 3,
    openFace: 'z_max',
  },
};

function makeStrippedModel(id: string): LoadedModel {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 10, 0, 0, 0, 10, 0], 3),
  );
  geometry.setIndex([0, 1, 2]);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox?.clone() ?? new THREE.Box3();
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());
  return {
    id,
    name: `${id}.stl`,
    visible: true,
    polygonCount: 1,
    // Models in React state carry meshModifiers: undefined by design — the
    // externalized store is the source of truth.
    meshModifiers: undefined,
    geometry: {
      geometry,
      bbox,
      center,
      size,
      flatteningPlanes: [],
    },
    transform: {
      position: new THREE.Vector3(),
      rotation: new THREE.Euler(),
      scale: new THREE.Vector3(1, 1, 1),
    },
  } as unknown as LoadedModel;
}

test('store round-trip and resolve precedence', () => {
  const id = 'store-roundtrip-model';
  try {
    assert.equal(getStoredMeshModifiers(id), undefined);
    storeModelMeshModifiers(id, HOLLOWING_MODIFIERS);
    assert.equal(getStoredMeshModifiers(id), HOLLOWING_MODIFIERS);

    // Stripped model resolves from the store.
    assert.equal(
      resolveModelMeshModifiers({ id, meshModifiers: undefined }),
      HOLLOWING_MODIFIERS,
    );

    // A copy still attached to the model object wins over the store.
    const attached: ModelMeshModifiers = { hollowing: null };
    assert.equal(
      resolveModelMeshModifiers({ id, meshModifiers: attached }),
      attached,
    );

    // Storing null clears; delete is idempotent.
    storeModelMeshModifiers(id, null);
    assert.equal(getStoredMeshModifiers(id), undefined);
    deleteStoredMeshModifiers(id);
  } finally {
    deleteStoredMeshModifiers(id);
  }
});

// Regression test for the June 2026 externalization regression (`ecaa9186`):
// model objects carry meshModifiers: undefined, so any output path reading
// `model.meshModifiers` directly silently skips unbaked hollowing (and saved
// VOXLs lose re-editability). With modifiers resolved through the store,
// the output preparation must bake the hollowing the store holds.
test('output preparation resolves unbaked hollowing from the external store', async () => {
  const id = 'stripped-hollow-model';
  const model = makeStrippedModel(id);
  const { core, calls } = fakeHollowingCore();
  try {
    storeModelMeshModifiers(id, HOLLOWING_MODIFIERS);
    const prepared = await prepareResidentModelsForOutput(core, [model], 'lease');
    assert.equal(prepared.modifiedModelCount, 1, 'stored (externalized) hollowing modifiers were not resolved at output time');
    assert.equal(prepared.parts[0].meshId, 'hollowed');
    assert.equal(calls.filter(({ cmd }) => cmd === 'mesh_hollow_staged').length, 1);
  } finally {
    clearPreparedGeometryCacheForModel(id);
    deleteStoredMeshModifiers(id);
    model.geometry.geometry.dispose();
  }
});

test('output preparation leaves unmodified models untouched', async () => {
  const id = 'plain-model';
  const model = makeStrippedModel(id);
  const { core } = fakeHollowingCore();
  try {
    const prepared = await prepareResidentModelsForOutput(core, [model], 'lease');
    assert.equal(prepared.modifiedModelCount, 0);
    assert.equal(prepared.parts[0].meshId, residentMeshId(model.geometry.geometry));
  } finally {
    deleteStoredMeshModifiers(id);
    model.geometry.geometry.dispose();
  }
});
