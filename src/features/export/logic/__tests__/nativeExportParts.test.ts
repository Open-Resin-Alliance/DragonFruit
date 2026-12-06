import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { ExportManager, type NativeExportScenePart } from '../ExportManager';
import { decodeDfim } from '@/utils/dfim';
import { geometryFromIndexedMesh } from '@/utils/indexedGeometry';

function tetra(offset: number): THREE.BufferGeometry {
  return geometryFromIndexedMesh({
    positions: new Float32Array([
      offset, 0, 0, offset + 2.3, 0.1, 0, offset + 0.4, 1.7, 0.2, offset + 0.3, 0.6, 3.1,
    ]),
    index: new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2]),
  });
}

function modelGroup(geometry: THREE.BufferGeometry, configure: (group: THREE.Group) => void): THREE.Group {
  const group = new THREE.Group();
  configure(group);
  const mesh = new THREE.Mesh(geometry);
  mesh.position.set(-0.7, -0.4, -1.1);
  group.add(mesh);
  return group;
}

/** What `export_mesh_file` writes from the parts: each resident mesh placed by `apply_matrix4`, then appended. */
function concatParts(parts: NativeExportScenePart[]) {
  const positions: number[] = [];
  const index: number[] = [];
  const v = new THREE.Vector3();
  for (const part of parts) {
    const base = positions.length / 3;
    const mesh = part.kind === 'inline'
      ? decodeDfim(part.dfim)
      : {
        positions: (part.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array,
        index: part.geometry.getIndex()!.array as Uint32Array,
      };
    const matrix = part.kind === 'resident' ? new THREE.Matrix4().fromArray(part.matrix) : null;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      v.set(mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]);
      if (matrix) v.applyMatrix4(matrix);
      positions.push(Math.fround(v.x), Math.fround(v.y), Math.fround(v.z));
    }
    for (const vertex of mesh.index) index.push(vertex + base);
  }
  return { positions: Float32Array.from(positions), index: Uint32Array.from(index) };
}

test('the native export parts reproduce the scene mesh the exporter wrote whole', () => {
  const models = new THREE.Group();
  models.add(modelGroup(tetra(0), (group) => {
    group.position.set(5, -3, 0.5);
    group.scale.set(-1, 1.5, 1);
  }));
  models.add(modelGroup(tetra(4), (group) => {
    group.position.set(-6, 2, 1);
    group.rotation.set(0.3, -1.1, 2.2);
  }));
  models.updateMatrixWorld(true);

  const supports = new THREE.Group();
  const shaft = new THREE.Mesh(tetra(10));
  shaft.position.set(1, 1, 0);
  const tips = new THREE.InstancedMesh(tetra(-3), new THREE.MeshBasicMaterial(), 2);
  tips.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, 4));
  tips.setMatrixAt(1, new THREE.Matrix4().makeRotationZ(0.8));
  supports.add(shaft, tips);
  supports.updateMatrixWorld(true);

  const raft = new THREE.Group();
  raft.add(new THREE.Mesh(tetra(20)));
  raft.updateMatrixWorld(true);

  const scene = [models, supports, raft];
  const parts = ExportManager.nativeExportParts(scene, models);
  assert.deepEqual(parts.map((part) => part.kind), ['resident', 'resident', 'inline']);

  const whole = ExportManager['rawGeometryDfim'](scene);
  assert.ok(whole);
  const expected = decodeDfim(whole);
  const actual = concatParts(parts);
  assert.deepEqual(actual.index, expected.index);
  assert.deepEqual(actual.positions, expected.positions);
});
