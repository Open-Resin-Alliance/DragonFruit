import * as THREE from 'three';

const _invMatrix = new THREE.Matrix4();
const _scaleVec = new THREE.Vector3();

/**
 * Coordinate Space Contract Utilities
 *
 * Standardized transformations between Local Mesh Space (CAD/Geometry)
 * and World Scene Space (Build Plate/Solver/Viewport).
 */

/**
 * Transforms a local mesh position to world scene coordinates.
 */
export function toWorldPoint(localPoint: THREE.Vector3, matrixWorld: THREE.Matrix4): THREE.Vector3 {
  return localPoint.clone().applyMatrix4(matrixWorld);
}

/**
 * Transforms a world scene position to local mesh coordinates.
 */
export function toLocalPoint(worldPoint: THREE.Vector3, matrixWorld: THREE.Matrix4): THREE.Vector3 {
  _invMatrix.copy(matrixWorld).invert();
  return worldPoint.clone().applyMatrix4(_invMatrix);
}

/**
 * Transforms a local mesh surface normal to a world normal using the normal matrix (inverse transpose).
 */
export function toWorldNormal(localNormal: THREE.Vector3, normalMatrix: THREE.Matrix3): THREE.Vector3 {
  return localNormal.clone().applyMatrix3(normalMatrix).normalize();
}

/**
 * Computes the normal matrix from `matrixWorld`.
 */
export function getWorldNormalMatrix(matrixWorld: THREE.Matrix4): THREE.Matrix3 {
  return new THREE.Matrix3().getNormalMatrix(matrixWorld);
}

/**
 * Computes the geometric mean world-space scale factor `cbrt(|sx * sy * sz|)` from `matrixWorld`.
 */
export function getWorldScale(matrixWorld: THREE.Matrix4): number {
  _scaleVec.setFromMatrixScale(matrixWorld);
  const scale = Math.cbrt(Math.abs(_scaleVec.x * _scaleVec.y * _scaleVec.z));
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}
