import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { buildSlenderProtrusionOverlayGeometry } from '../SlenderProtrusionOverlay';
import { triangleCorners } from '@/utils/__tests__/helpers/indexedGeometryFixtures';

test('O7.3: buildSlenderProtrusionOverlayGeometry extracts indexed and non-indexed triangles safely', () => {
  const indexed = new THREE.BoxGeometry(2, 2, 2);
  const indexedOut = buildSlenderProtrusionOverlayGeometry(indexed, new Uint32Array([0, 2, 999]));
  assert.ok(indexedOut, 'should build geometry for valid indexed triangle IDs');
  assert.equal(indexedOut.getAttribute('position').count, 6, '2 valid triangles = 6 vertices');
  indexedOut.dispose();
  indexed.dispose();

  const nonIndexedSource = new THREE.BoxGeometry(2, 2, 2);
  const nonIndexed = new THREE.BufferGeometry();
  nonIndexed.setAttribute('position', new THREE.BufferAttribute(triangleCorners(nonIndexedSource), 3));
  nonIndexedSource.dispose();
  const nonIndexedOut = buildSlenderProtrusionOverlayGeometry(nonIndexed, [1, 3, 5]);
  assert.ok(nonIndexedOut, 'should build geometry for valid non-indexed triangle IDs');
  assert.equal(nonIndexedOut.getAttribute('position').count, 9, '3 valid triangles = 9 vertices');
  nonIndexedOut.dispose();
  nonIndexed.dispose();

  assert.equal(buildSlenderProtrusionOverlayGeometry(null, [0]), null);
  assert.equal(buildSlenderProtrusionOverlayGeometry(new THREE.BoxGeometry(1, 1, 1), new Uint32Array(0)), null);
});
