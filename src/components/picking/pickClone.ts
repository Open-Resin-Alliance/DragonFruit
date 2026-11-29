import * as THREE from 'three';

/** A node flagged this way is cloned but kept hidden in the pick scene. */
export function shouldExcludeFromPickClone(object: THREE.Object3D): boolean {
  return object.userData?.excludeFromPickingClone === true;
}

const EMPTY_USER_DATA: Record<string, never> = Object.freeze({});

/**
 * Clone `source` and its subtree for the pick scene, giving every clone a
 * fresh, empty `userData`.
 *
 * three's `Object3D.copy` deep-copies `userData` through
 * `JSON.parse(JSON.stringify(...))`. Anything heavy kept there is serialized
 * whole on every clone (a geometry goes through `toJSON`, vertex by vertex),
 * and the copy is a plain object no pick render reads. So each node's
 * `userData` is swapped for an empty one while it is cloned, and put back.
 *
 * The clone tree mirrors the source tree child for child, which is what the
 * pick renderer's per-frame transform sync walks. `visit` is called for every
 * pair, parents first, so flags are read from the source node.
 */
export function clonePickSubtree(
  source: THREE.Object3D,
  visit?: (source: THREE.Object3D, clone: THREE.Object3D) => void,
): THREE.Object3D {
  const userData = source.userData;
  let clone: THREE.Object3D;
  source.userData = EMPTY_USER_DATA;
  try {
    clone = source.clone(false);
  } finally {
    source.userData = userData;
  }
  clone.userData = {};
  visit?.(source, clone);
  for (const child of source.children) {
    clone.add(clonePickSubtree(child, visit));
  }
  return clone;
}
