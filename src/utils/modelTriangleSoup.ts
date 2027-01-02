import * as THREE from 'three';

/** Amount of triangles a mesh geometry renders. */
export function geometryTriangleCount(geometry: THREE.BufferGeometry): number {
    const pos = geometry.getAttribute('position');
    if (!pos || pos.count < 3) return 0;
    const index = geometry.getIndex();
    return index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
}

/** Append one geometry's world-space triangles into `out`, returning the new offset. */
export function appendGeometryWorldTriangles(
    geometry: THREE.BufferGeometry,
    matrixWorld: THREE.Matrix4,
    out: Float32Array,
    startOffset: number,
): number {
    const pos = geometry.getAttribute('position');
    if (!pos || pos.count < 3) return startOffset;
    const index = geometry.getIndex();
    const triCount = geometryTriangleCount(geometry);
    const v = new THREE.Vector3();
    let offset = startOffset;

    for (let i = 0; i < triCount; i++) {
        const i0 = index ? index.getX(i * 3) : i * 3;
        const i1 = index ? index.getX(i * 3 + 1) : i * 3 + 1;
        const i2 = index ? index.getX(i * 3 + 2) : i * 3 + 2;

        v.fromBufferAttribute(pos, i0).applyMatrix4(matrixWorld);
        const ax = v.x;
        const ay = v.y;
        const az = v.z;

        v.fromBufferAttribute(pos, i1).applyMatrix4(matrixWorld);
        const bx = v.x;
        const by = v.y;
        const bz = v.z;

        v.fromBufferAttribute(pos, i2).applyMatrix4(matrixWorld);
        out[offset++] = ax;
        out[offset++] = ay;
        out[offset++] = az;
        out[offset++] = bx;
        out[offset++] = by;
        out[offset++] = bz;
        out[offset++] = v.x;
        out[offset++] = v.y;
        out[offset++] = v.z;
    }
    return offset;
}

/**
 * Flatten one model's world-space triangles into a 9-float-per-triangle soup.
 * The final Float32Array is the only large allocation; no JS number[] staging
 * copy exists for million-triangle meshes.
 */
export function buildWorldMeshTriangleSoup(mesh: THREE.Mesh): Float32Array {
    mesh.updateMatrixWorld(true);
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const out = new Float32Array(geometryTriangleCount(geometry) * 9);
    appendGeometryWorldTriangles(geometry, mesh.matrixWorld, out, 0);
    return out;
}

export interface TriangleSoupBounds {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

export function triangleSoupBounds(soup: Float32Array): TriangleSoupBounds {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i + 2 < soup.length; i += 9) {
        for (let k = 0; k < 3; k++) {
            const x = soup[i + k * 3];
            const y = soup[i + k * 3 + 1];
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    return { minX, maxX, minY, maxY };
}

function attributeVersion(
    attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null | undefined,
): number {
    if (!attribute) return -1;
    if (attribute instanceof THREE.BufferAttribute) return attribute.version;
    return attribute.data?.version ?? -1;
}

/** Content key for a model's world-space triangle soup. */
export function worldMeshKey(modelId: string, mesh: THREE.Mesh): string {
    mesh.updateMatrixWorld(true);
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const pos = geometry.getAttribute('position');
    const index = geometry.getIndex();
    return [
        'world',
        modelId,
        geometry.uuid,
        attributeVersion(pos),
        pos?.count ?? 0,
        attributeVersion(index),
        index?.count ?? 0,
        ...mesh.matrixWorld.elements,
    ].join('|');
}

/** Content key for pre-TRS local soup positions, independent of the model pose. */
export function localMeshKey(modelId: string, geometry: THREE.BufferGeometry): string {
    const pos = geometry.getAttribute('position');
    const index = geometry.getIndex();
    return [
        'local',
        modelId,
        geometry.uuid,
        attributeVersion(pos),
        pos?.count ?? 0,
        attributeVersion(index),
        index?.count ?? 0,
    ].join('|');
}
