import type * as THREE from 'three';

/**
 * Stable identity for a mesh's geometry buffers, including in-place edits
 * (three keeps the geometry UUID when attributes are rewritten).
 */
export function meshGeometryContentKey(mesh: THREE.Mesh): string {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const part = (attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined): string => {
        if (!attribute) return '';
        const version = 'version' in attribute ? attribute.version : -1;
        return `${attribute.count}:${attribute.array.byteLength}:${version}`;
    };
    return `${geometry.uuid}|${part(position)}|${part(index ?? undefined)}`;
}

/** World-pose + geometry identity for caches invalidated by moving or editing a mesh. */
export function meshGeometryPoseKey(mesh: THREE.Mesh): string {
    mesh.updateMatrixWorld();
    return `${meshGeometryContentKey(mesh)}|${mesh.matrixWorld.elements.join(',')}`;
}
