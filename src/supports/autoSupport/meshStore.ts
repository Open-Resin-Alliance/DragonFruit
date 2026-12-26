import * as THREE from 'three';

/**
 * Module-level store for model meshes, keyed by model id.
 *
 * Updated by SceneCanvas whenever any model mesh mounts/unmounts.
 * Consumed by {@link runAutoPlace} so that pathfinding and SDF
 * collision checks have access to the model geometry without
 * requiring the caller to thread a THREE.Mesh through the
 * component tree.
 */

const _meshes = new Map<string, THREE.Mesh>();
const _meshListeners = new Set<() => void>();

/** Called by SceneCanvas when any model mesh mounts or unmounts. */
export function setModelMesh(modelId: string, mesh: THREE.Mesh | null): void {
    const previous = _meshes.get(modelId) ?? null;
    if (previous === mesh) return;
    if (mesh) {
        _meshes.set(modelId, mesh);
    } else {
        _meshes.delete(modelId);
    }
    for (const listener of _meshListeners) listener();
}

/**
 * Subscribe to mesh mount/unmount. The analysis panel uses it to evaluate the
 * peel demand as soon as a model exists, before any island scan or support edit.
 */
export function subscribeModelMesh(listener: () => void): () => void {
    _meshListeners.add(listener);
    return () => {
        _meshListeners.delete(listener);
    };
}

/** Returns the mesh for the given model, or null if none. */
export function getModelMesh(modelId: string): THREE.Mesh | null {
    return _meshes.get(modelId) ?? null;
}

/** Geometries a model node carries besides the one it draws. */
export interface ModelNodeGeometries {
    /** The model's own mesh, when the node draws a display mesh apart from it. */
    raycast?: THREE.BufferGeometry | null;
    /** The hollowed model's cavity shell. */
    cavity?: THREE.BufferGeometry | null;
}

/**
 * Kept beside the node, not in its `userData`: three deep-copies `userData`
 * through JSON on every `clone`, which serializes every vertex of a geometry
 * kept there (680 ms for the picking clone of a 500k-triangle model, and a
 * `RangeError` at 2M).
 */
const _nodeGeometries = new WeakMap<THREE.Object3D, ModelNodeGeometries>();

/** Called by StlMesh whenever the model node's geometries change; `null` clears them. */
export function setModelNodeGeometries(node: THREE.Object3D, geometries: ModelNodeGeometries | null): void {
    if (geometries) {
        _nodeGeometries.set(node, geometries);
    } else {
        _nodeGeometries.delete(node);
    }
}

/** The hollowed model's cavity shell, when `node` is a model node that has one. */
export function modelCavityGeometryOf(node: THREE.Object3D): THREE.BufferGeometry | null {
    return _nodeGeometries.get(node)?.cavity ?? null;
}

/**
 * The model's own geometry. A model node may draw a refined display mesh while
 * its raycast geometry keeps the mesh the islands, blockers and every
 * `faceIndex` address; anything that reads triangles must read that one.
 */
export function modelGeometryOf(mesh: THREE.Mesh): THREE.BufferGeometry {
    const own = _nodeGeometries.get(mesh)?.raycast;
    return own ?? (mesh.geometry as THREE.BufferGeometry);
}

/**
 * The model as the planner sees it: its own geometry at the pose the node is
 * drawn at. The node itself when it draws that geometry; otherwise a detached
 * mesh that shares the geometry, so reads, raycasts and serialization all land
 * on the real triangles instead of the display mesh.
 */
export function getModelSourceMesh(modelId: string): THREE.Mesh | null {
    const node = _meshes.get(modelId);
    if (!node) return null;
    const own = modelGeometryOf(node);
    if (own === node.geometry) return node;
    node.updateMatrixWorld();
    const mesh = new THREE.Mesh(own);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(node.matrixWorld);
    mesh.matrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    mesh.updateMatrixWorld(true);
    mesh.userData = { modelId: node.userData?.modelId ?? modelId };
    return mesh;
}
