import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { decodeDfim, encodeDfim } from '@/utils/dfim';
import { extractTriangleRange, geometryFromIndexedMesh, indexedMeshFromGeometry } from '@/utils/indexedGeometry';
import { fakeMeshStoreCore } from '@/utils/__tests__/helpers/fakeMeshStoreCore';
import { prepareResidentModelsForOutput } from '../prepareModelGeometry';

function storeWithSections() {
  const leased: string[] = [];
  let nextSection = 1;
  const fake = fakeMeshStoreCore((cmd, args) => {
    const mesh = () => decodeDfim(fake.entries.get(args.meshId as string)!);
    switch (cmd) {
      case 'mesh_store_lease':
        leased.push(...(args.meshIds as string[]));
        return { missing: [] };
      case 'mesh_store_extract_ranges': {
        const source = geometryFromIndexedMesh(mesh());
        const meshIds = (args.ranges as [number, number][]).map(([start, end]) => {
          const id = `section${nextSection++}`;
          fake.entries.set(id, encodeDfim(indexedMeshFromGeometry(extractTriangleRange(source, start, end))));
          return id;
        });
        return { meshIds };
      }
      case 'mesh_store_bbox': {
        const box = new THREE.Box3().setFromBufferAttribute(new THREE.BufferAttribute(mesh().positions, 3));
        return { min: box.min.toArray(), max: box.max.toArray() };
      }
      default:
        return undefined;
    }
  });
  return { ...fake, leased };
}

test('a classified model slices as two leased sections placed where they were', async () => {
  const store = storeWithSections();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0, 2, 0, 0, 0, 2, 0,
    10, 0, 0, 12, 0, 0, 10, 2, 0,
  ], 3));
  // Classification addresses triangles in index order, so the index defines the
  // model/support boundary, not the position order.
  geometry.setIndex([3, 4, 5, 0, 1, 2]);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!.clone();
  const source = {
    id: 'combined',
    name: 'combined.stl',
    visible: true,
    polygonCount: 2,
    geometry: {
      geometry,
      bbox,
      center: bbox.getCenter(new THREE.Vector3()),
      size: bbox.getSize(new THREE.Vector3()),
      flatteningPlanes: [],
      meshDefects: {
        hasDefects: false,
        repairedFloats: 0,
        totalVertices: 6,
        nativeRepairReport: { model_triangle_count: 1, likely_support_geometry: false },
      },
    },
    transform: {
      position: new THREE.Vector3(3, 4, 5),
      rotation: new THREE.Euler(0, 0, Math.PI / 4),
      scale: new THREE.Vector3(2, 3, 1),
    },
  } as unknown as LoadedModel;

  const prepared = await prepareResidentModelsForOutput(store.core, [source], 'lease-1');
  const [modelPart, supportPart] = prepared.parts;
  assert.equal(prepared.parts.length, 2);
  assert.deepEqual([modelPart.model.id, supportPart.model.id], ['combined', 'combined:slice-supports']);
  assert.deepEqual([modelPart.triangleCount, supportPart.triangleCount], [1, 1]);
  assert.equal(supportPart.model.isSupportGeometry, true);
  assert.equal(supportPart.model.geometry.meshDefects?.nativeRepairReport?.model_triangle_count, null);
  assert.ok([modelPart.meshId, supportPart.meshId].every((id) => store.leased.includes(id)));

  const placed = (part: (typeof prepared.parts)[number], vertex: number) => {
    const positions = decodeDfim(store.entries.get(part.meshId)!).positions;
    return new THREE.Vector3(positions[vertex * 3], positions[vertex * 3 + 1], positions[vertex * 3 + 2])
      .sub(part.model.geometry.center)
      .multiply(part.model.transform.scale)
      .applyEuler(part.model.transform.rotation)
      .add(part.model.transform.position);
  };
  const world = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z)
    .sub(source.geometry.center)
    .multiply(source.transform.scale)
    .applyEuler(source.transform.rotation)
    .add(source.transform.position);
  assert.ok(placed(modelPart, 0).distanceTo(world(10, 0, 0)) < 1e-6);
  assert.ok(placed(supportPart, 0).distanceTo(world(0, 0, 0)) < 1e-6);

  prepared.dispose();
  assert.ok(!store.entries.has(modelPart.meshId) && !store.entries.has(supportPart.meshId));
});
