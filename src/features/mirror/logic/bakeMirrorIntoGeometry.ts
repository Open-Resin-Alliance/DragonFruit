import * as THREE from 'three';
import type { MirrorAxis } from '../types';

const AXIS_INDEX: Record<MirrorAxis, 0 | 1 | 2> = {
  x: 0,
  y: 1,
  z: 2,
};

export function bakeMirrorIntoGeometry(
  source: THREE.BufferGeometry,
  axis: MirrorAxis,
): THREE.BufferGeometry {
  const out = source.clone();

  const positionAttr = out.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!positionAttr) {
    throw new Error('bakeMirrorIntoGeometry: source geometry has no position attribute');
  }

  const axisIndex = AXIS_INDEX[axis];
  const positions = positionAttr.array as Float32Array;
  const itemSize = positionAttr.itemSize;
  for (let i = axisIndex; i < positions.length; i += itemSize) {
    positions[i] = -positions[i];
  }
  positionAttr.needsUpdate = true;

  const index = out.getIndex();
  if (!index) {
    throw new Error('bakeMirrorIntoGeometry: source geometry has no index');
  }
  const arr = index.array as Uint16Array | Uint32Array;
  for (let i = 0; i + 2 < arr.length; i += 3) {
    const tmp = arr[i + 1];
    arr[i + 1] = arr[i + 2];
    arr[i + 2] = tmp;
  }
  index.needsUpdate = true;

  out.computeBoundingBox();
  out.computeBoundingSphere();

  return out;
}
