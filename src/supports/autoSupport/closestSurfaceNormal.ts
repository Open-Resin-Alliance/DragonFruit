import * as THREE from 'three';

import {
    synthesizePlacementNormal,
    type PlacementNormalSynthesisOptions,
} from '../PlacementLogic/PlacementNormalSynthesis';

type ClosestPointTarget = {
    point: THREE.Vector3;
    distance: number;
    faceIndex: number;
};

type BvhLike = {
    closestPointToPoint: (
        point: THREE.Vector3,
        target: ClosestPointTarget,
        minThreshold?: number,
        maxThreshold?: number,
    ) => ClosestPointTarget | null;
};

const _csInvMatrix = new THREE.Matrix4();
const _csLocal = new THREE.Vector3();
const _csTargetPoint = new THREE.Vector3();
const _csTarget: ClosestPointTarget = { point: _csTargetPoint, distance: Infinity, faceIndex: -1 };
const _csA = new THREE.Vector3();
const _csB = new THREE.Vector3();
const _csC = new THREE.Vector3();
const _csEdge1 = new THREE.Vector3();
const _csEdge2 = new THREE.Vector3();
const _csNormal = new THREE.Vector3();
const _csNormalMatrix = new THREE.Matrix3();

/**
 * The outward normal of the model surface nearest `worldPoint`.
 *
 * The vertical-ray resolver cannot see a side wall: both of its rays run along
 * Z, so a contact on a steep face falls back to "down" and every such island
 * looked like an underside. The BVH's nearest triangle answers for any
 * orientation.
 *
 * Returns null when the geometry has no BVH or no triangles.
 */
export function closestSurfaceNormal(
    mesh: THREE.Mesh,
    worldPoint: THREE.Vector3,
    synthesisOptions?: PlacementNormalSynthesisOptions,
): THREE.Vector3 | null {
    const geometry = mesh.geometry;
    const bvh = (geometry as THREE.BufferGeometry & { boundsTree?: BvhLike }).boundsTree;
    if (!bvh) return null;

    _csInvMatrix.copy(mesh.matrixWorld).invert();
    _csLocal.copy(worldPoint).applyMatrix4(_csInvMatrix);
    _csTarget.distance = Infinity;
    _csTarget.faceIndex = -1;
    const target = _csTarget;
    if (!bvh.closestPointToPoint(_csLocal, target) || target.faceIndex < 0) return null;

    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const i0 = index ? index.getX(target.faceIndex * 3) : target.faceIndex * 3;
    const i1 = index ? index.getX(target.faceIndex * 3 + 1) : target.faceIndex * 3 + 1;
    const i2 = index ? index.getX(target.faceIndex * 3 + 2) : target.faceIndex * 3 + 2;
    if (i2 >= position.count) return null;

    _csA.fromBufferAttribute(position, i0);
    _csB.fromBufferAttribute(position, i1);
    _csC.fromBufferAttribute(position, i2);
    _csNormal.crossVectors(_csEdge1.subVectors(_csB, _csA), _csEdge2.subVectors(_csC, _csA)).normalize();

    _csNormalMatrix.getNormalMatrix(mesh.matrixWorld);
    const worldNormal = new THREE.Vector3().copy(_csNormal).applyMatrix3(_csNormalMatrix).normalize();

    if (synthesisOptions && synthesisOptions.mode !== 'raw') {
        const surfaceWorldPoint = new THREE.Vector3().copy(target.point).applyMatrix4(mesh.matrixWorld);
        return synthesizePlacementNormal(mesh, surfaceWorldPoint, worldNormal, synthesisOptions).normal;
    }

    return worldNormal;
}
