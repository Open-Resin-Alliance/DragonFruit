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

const poseKeyCache = new WeakMap<object, { contentKey: string; elements: number[]; key: string }>();

/** World-pose + geometry identity for caches invalidated by moving or editing a mesh. */
export function meshGeometryPoseKey(mesh: THREE.Mesh): string {
    mesh.updateMatrixWorld();
    const contentKey = meshGeometryContentKey(mesh);
    const elements = mesh.matrixWorld.elements;
    const cached = poseKeyCache.get(mesh);
    if (cached && cached.contentKey === contentKey) {
        let same = true;
        for (let i = 0; i < 16; i++) {
            if (cached.elements[i] !== elements[i]) {
                same = false;
                break;
            }
        }
        if (same) return cached.key;
    }
    const key = `${contentKey}|${elements.join(',')}`;
    poseKeyCache.set(mesh, { contentKey, elements: Array.from(elements), key });
    return key;
}
