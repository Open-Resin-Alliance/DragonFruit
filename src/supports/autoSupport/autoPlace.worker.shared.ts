/**
 * Auto-support worker: protocol and the worker's body.
 *
 * The plan is already pure with respect to the *stores* it writes (one commit
 * at the end, see `supportDraft.ts`), but it still reads three pieces of
 * module state: the settings store, the support snapshot and the model mesh.
 * A worker thread has its own copies of those, so every run seeds them from
 * the payload first. That seeding is what makes the worker's answer identical
 * to the main thread's rather than merely similar, and
 * `__tests__/autoPlaceWorker.test.ts` pins that equality.
 *
 * The body lives here rather than in the worker shell so it can be exercised
 * in-process; the shell is `autoPlace.worker.ts`.
 */

import * as THREE from 'three';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { DetectedIsland, SubVolumeBranch } from '@/volumeAnalysis/Islands/types';
import { setSnapshot } from '../state';
import { setSettings } from '../Settings/state';
import type { AutoPlaceProgressCallback } from './autoPlace';
import { autoPlaceProgress, type AutoPlaceProgress } from './autoPlaceProgress';
import type { SupportSettings } from '../Settings/types';
import type { SupportState } from '../types';
import { DEFAULT_RAFT_SETTINGS } from '../Rafts/Crenelated/RaftDefaults';
import { seedRaftStateSnapshot, type RaftStateSnapshot } from '../Rafts/Crenelated/RaftState';
import {
    getRegisteredMeshesForAutoBrace,
    registerMeshForAutoBrace,
    unregisterMeshForAutoBrace,
} from '../autoBracing/meshGeometryStore';
import { runSupportAnalysis, type SupportAnalysisResult } from './supportAnalysis';
import { closeResidualSliceIslands, computeAutoSupportPlan } from './autoPlace';
import { buildSupportTriangleSoup } from './sliceVerification';
import { setResolvedSizingBands } from './parameterSizing';
import type { SizingBand } from './settings';
import { getModelMesh, setModelMesh } from './meshStore';
import type { AutoSupportSettings } from './settings';
import type { AutoSupportPlan } from './types';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import {
    columnClearanceMm,
    computeColumnMapCellMm,
    setAllowSyncColumnMapInRealm,
} from '../PlacementLogicV3/SmartPlacementV3';

/**
 * A scene mesh on the wire. Arrays are **copied**, never transferred: the main
 * thread keeps rendering from the same buffers.
 */
export type SerializedModelMesh = {
    positions: Float32Array;
    /**
     * Vertex normals, when the geometry has them. They are not decoration:
     * three's raycast takes `face.normal` from this attribute when it is
     * present and computes it from the positions when it is not, and the two
     * disagree in the last few digits. The plan stores those normals on
     * contact cones, so dropping the attribute would make a worker run differ
     * from an in-process one in the 8th decimal.
     */
    normals?: Float32Array;
    index?: Uint32Array;
    position: [number, number, number];
    quaternion: [number, number, number, number];
    scale: [number, number, number];
};

/**
 * A detected island on the wire. `contact` is a `THREE.Vector3` in process and
 * a plain point after a structured clone, and the plan only ever reads x/y/z.
 */
export type SerializedIsland = Omit<DetectedIsland, 'contact'> & {
    contact: { x: number; y: number; z: number };
};

export type AutoPlaceWorkerSiblingMesh = {
    modelId: string;
    meshKey: string;
    mesh?: SerializedModelMesh;
};

export type AutoPlaceWorkerPayload = {
    /**
     * The sizing bands this run may resolve, by Support Studio preset id, resolved
     * on the main thread — the worker has no storage and cannot see a preset the
     * user made. See `resolvedSizingBandsForRun`.
     */
    sizingBands?: Record<string, SizingBand>;
    modelId: string;
    islands: SerializedIsland[];
    subVolumeBranches?: SubVolumeBranch[];
    settingsOverride?: Partial<AutoSupportSettings>;
    /** Print profile layer height; the worker has no profile store, so the
     *  sampling resolution must travel with the request. */
    layerHeightMm?: number;
    /** Green tensile strength from the active material (MPa); the worker has no
     *  profile store, so it travels with the request. */
    tensileStrengthMpa?: number;
    /** The app's full settings, which the plan reads through `getSettings()`. */
    appSettings: SupportSettings;
    /** Global and per-model raft settings snapshot from the main thread. */
    raftState?: RaftStateSnapshot;
    /** The pre-run snapshot: seeds the worker's store and is passed as `baseState`. */
    baseState: SupportState;
    mesh?: SerializedModelMesh;
    /** {@link modelMeshKey} of `mesh`, so an unchanged mesh is not rebuilt. */
    meshKey?: string;
    /** The cavity (void boundary) in the model's pose, for interior-contact
     *  classification. Absent when the model is not hollowed. */
    cavityMesh?: SerializedModelMesh;
    /** {@link modelMeshKey} of `cavityMesh`, or `null` when cleared. */
    cavityMeshKey?: string | null;
    /** Active sibling model meshes on the plate for cross-model brace clearance. */
    siblingMeshes?: AutoPlaceWorkerSiblingMesh[];
    /** Support-analysis inputs that the auto-place run itself does not use. */
    analysis?: {
        poseDragMomentMm3?: number;
        toppleCoverageNeeded?: boolean;
        areaPerSupportMm2?: number;
    };
};

export type AutoPlaceWorkerRequest =
    | { type: 'run'; requestId: number; payload: AutoPlaceWorkerPayload }
    | { type: 'analyze'; requestId: number; payload: AutoPlaceWorkerPayload }
    | { type: 'build-support-soup'; requestId: number; modelId: string; support: SupportState }
    | {
        type: 'close-residuals';
        requestId: number;
        modelId: string;
        plan: AutoSupportPlan;
        residuals: SerializedIsland[];
        settingsOverride?: Partial<AutoSupportSettings>;
    };

export type AutoPlaceWorkerResponse =
    | { type: 'started'; requestId: number }
    | { type: 'progress'; requestId: number; progress: AutoPlaceProgress }
    | { type: 'result'; requestId: number; plan: AutoSupportPlan | null }
    | { type: 'analysis'; requestId: number; result: SupportAnalysisResult }
    | { type: 'support-soup'; requestId: number; soup: Float32Array }
    | {
        type: 'closed-residuals';
        requestId: number;
        plan: AutoSupportPlan;
        placed: number;
        unresolved: SerializedIsland[];
    }
    | { type: 'error'; requestId: number; error: string; stack?: string };

export function serializeIsland(island: DetectedIsland): SerializedIsland {
    return {
        ...island,
        contact: { x: island.contact.x, y: island.contact.y, z: island.contact.z },
        ...(island.subApexes
            ? { subApexes: island.subApexes.map((p) => ({ x: p.x, y: p.y, z: p.z })) }
            : {}),
    };
}

const bufferArrayIdentityIds = new WeakMap<object, number>();
let nextBufferArrayIdentityId = 1;

function bufferArrayIdentity(array: ArrayLike<number> | null | undefined): number {
    if (!array || typeof array !== 'object') return 0;
    let id = bufferArrayIdentityIds.get(array);
    if (id === undefined) {
        id = nextBufferArrayIdentityId++;
        bufferArrayIdentityIds.set(array, id);
    }
    return id;
}

/** The identity a serialized mesh is valid for: geometry contents plus pose. */
export function modelMeshKey(mesh: THREE.Mesh): string {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const posArrayId = bufferArrayIdentity(position?.array);
    const idxArrayId = bufferArrayIdentity(index?.array);
    return [
        geometry.uuid,
        attributeVersion(position),
        `${posArrayId}:${position?.count ?? 0}`,
        attributeVersion(index),
        `${idxArrayId}:${index?.count ?? 0}`,
        ...mesh.matrixWorld.elements,
    ].join(',');
}

/** An interleaved attribute carries no version of its own. */
function attributeVersion(attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null | undefined): number {
    return attribute && 'version' in attribute ? attribute.version : -1;
}

export function serializeModelMesh(mesh: THREE.Mesh): SerializedModelMesh {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const positionAttr = geometry.getAttribute('position');
    const raw = positionAttr?.array;
    const positions = raw instanceof Float32Array
        ? raw.slice()
        : new Float32Array(raw ? Array.from(raw as ArrayLike<number>) : []);
    const normalAttr = geometry.getAttribute('normal');
    const rawNormal = normalAttr?.array;
    const normals = normalAttr
        ? (rawNormal instanceof Float32Array
            ? rawNormal.slice()
            : new Float32Array(Array.from(rawNormal as ArrayLike<number>)))
        : undefined;
    const indexAttr = geometry.getIndex();
    const rawIndex = indexAttr?.array;
    const index = indexAttr
        ? (rawIndex instanceof Uint32Array ? rawIndex.slice() : new Uint32Array(Array.from(rawIndex ?? [])))
        : undefined;

    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    mesh.matrixWorld.decompose(position, quaternion, scale);

    return {
        positions,
        normals,
        index,
        position: [position.x, position.y, position.z],
        quaternion: [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
        scale: [scale.x, scale.y, scale.z],
    };
}

/**
 * Rebuild a mesh from the wire, BVH included. The pose is set through
 * position/quaternion/scale rather than the matrix so the plan's own
 * `updateMatrixWorld()` reproduces it.
 */
export function deserializeModelMesh(serialized: SerializedModelMesh): THREE.Mesh {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(serialized.positions, 3));
    if (serialized.normals) geometry.setAttribute('normal', new THREE.BufferAttribute(serialized.normals, 3));
    if (serialized.index) geometry.setIndex(new THREE.BufferAttribute(serialized.index, 1));
    accelerateGeometry(geometry);

    const mesh = new THREE.Mesh(geometry);
    mesh.position.set(...serialized.position);
    mesh.quaternion.set(...serialized.quaternion);
    mesh.scale.set(...serialized.scale);
    mesh.updateMatrixWorld(true);
    return mesh;
}

/**
 * Meshes this thread has rebuilt, keyed by `modelId`. Building a mesh costs a
 * BVH over the whole model (measured ~210 ms at 500k triangles), and a model's
 * geometry/pose only changes when the user edits it, so an unchanged `meshKey`
 * reuses the warm `THREE.Mesh` even when `mesh` is omitted on the wire.
 */
const cachedModelMeshes = new Map<string, { meshKey: string; mesh: THREE.Mesh }>();
const cachedCavityMeshes = new Map<string, { meshKey: string; mesh: THREE.Mesh }>();

export function resetAutoPlaceWorkerCache(): void {
    cachedModelMeshes.clear();
    cachedCavityMeshes.clear();
}

function resolveModelMeshEntry(
    cache: Map<string, { meshKey: string; mesh: THREE.Mesh }>,
    modelId: string,
    serialized: SerializedModelMesh | null | undefined,
    meshKey: string | null | undefined,
): THREE.Mesh | undefined {
    if (serialized === null || meshKey === null || (!serialized && !meshKey)) {
        cache.delete(modelId);
        return undefined;
    }
    const existing = cache.get(modelId);
    if (serialized) {
        if (meshKey && existing && existing.meshKey === meshKey) {
            existing.mesh.updateMatrixWorld(true);
            return existing.mesh;
        }
        const mesh = deserializeModelMesh(serialized);
        if (meshKey) {
            cache.set(modelId, { meshKey, mesh });
        } else {
            cache.delete(modelId);
        }
        return mesh;
    }
    if (meshKey && existing && existing.meshKey === meshKey) {
        existing.mesh.updateMatrixWorld(true);
        return existing.mesh;
    }
    throw new Error(`Auto-place worker mesh cache miss for model "${modelId}" (key "${meshKey}")`);
}

/**
 * Point this thread's module state at the run's inputs. Returns the mesh the
 * plan should use, already registered for collision avoidance and for the
 * brace clearance check (which silently allows braces through the model when
 * no mesh is registered for the model id).
 */
export function seedAutoPlaceEnvironment(payload: AutoPlaceWorkerPayload): {
    mesh?: THREE.Mesh;
    cavityMesh?: THREE.Mesh;
} {
    initializeBVH();
    setSettings(payload.appSettings);
    setSnapshot(payload.baseState);
    seedRaftStateSnapshot(
        payload.raftState ?? {
            global: { ...DEFAULT_RAFT_SETTINGS },
            perModel: {},
        },
    );
    // This thread has no storage, so it cannot resolve a Support Studio preset the
    // user made: the main thread resolves every band the run can name and the
    // worker sizes with those numbers verbatim.
    setResolvedSizingBands(payload.sizingBands ?? null);

    const cavityMesh = resolveModelMeshEntry(
        cachedCavityMeshes,
        payload.modelId,
        payload.cavityMesh,
        payload.cavityMeshKey,
    );

    const activeMeshModelIds = new Set<string>();
    const mesh = resolveModelMeshEntry(
        cachedModelMeshes,
        payload.modelId,
        payload.mesh,
        payload.meshKey,
    );
    if (mesh) {
        setModelMesh(payload.modelId, mesh);
        registerMeshForAutoBrace(payload.modelId, mesh.geometry as THREE.BufferGeometry, mesh.matrixWorld);
        activeMeshModelIds.add(payload.modelId);
        // Synchronously prewarm ColumnClearanceMap in worker realm so _columnMap is never null.
        setAllowSyncColumnMapInRealm(true);
        const sdf = getOrCreateSDFCache(mesh);
        sdf.refreshMatrix();
        const colCellMm = computeColumnMapCellMm(mesh);
        const clearances = new Set<number>();
        if (typeof payload.appSettings.shaft?.diameterMm === 'number' && Number.isFinite(payload.appSettings.shaft.diameterMm)) {
            clearances.add(columnClearanceMm(payload.appSettings.shaft.diameterMm));
        }
        if (payload.sizingBands) {
            for (const band of Object.values(payload.sizingBands)) {
                if (typeof band.shaftDiameterMm === 'number' && Number.isFinite(band.shaftDiameterMm)) {
                    clearances.add(columnClearanceMm(band.shaftDiameterMm));
                }
            }
        }
        for (const clearance of clearances) {
            sdf.prewarmColumnMap(clearance, colCellMm);
        }
    } else {
        setModelMesh(payload.modelId, null);
    }

    for (const sibling of payload.siblingMeshes ?? []) {
        if (!sibling.modelId || sibling.modelId === payload.modelId) continue;
        const siblingMesh = resolveModelMeshEntry(
            cachedModelMeshes,
            sibling.modelId,
            sibling.mesh,
            sibling.meshKey,
        );
        if (siblingMesh) {
            registerMeshForAutoBrace(
                sibling.modelId,
                siblingMesh.geometry as THREE.BufferGeometry,
                siblingMesh.matrixWorld,
            );
            activeMeshModelIds.add(sibling.modelId);
        }
    }

    for (const registeredModelId of [...getRegisteredMeshesForAutoBrace().keys()]) {
        if (!activeMeshModelIds.has(registeredModelId)) {
            unregisterMeshForAutoBrace(registeredModelId);
        }
    }

    return { mesh, cavityMesh };
}

/** The worker's whole job: seed this thread, then plan. */
export function runAutoPlaceRequest(
    payload: AutoPlaceWorkerPayload,
    onProgress?: AutoPlaceProgressCallback,
): AutoSupportPlan | null {
    // Seeding rebuilds the mesh and its BVH (hundreds of milliseconds on a
    // large model); the bar must already be on screen for that.
    onProgress?.(autoPlaceProgress('Preparing model', 0, 1));
    const { mesh, cavityMesh } = seedAutoPlaceEnvironment(payload);
    onProgress?.(autoPlaceProgress('Preparing model', 1, 1));
    const islands: DetectedIsland[] = payload.islands.map((island) => ({
        ...island,
        contact: new THREE.Vector3(island.contact.x, island.contact.y, island.contact.z),
        ...(island.subApexes
            ? { subApexes: island.subApexes.map((p) => ({ x: p.x, y: p.y, z: p.z })) }
            : {}),
    }));
    return computeAutoSupportPlan(
        islands,
        payload.modelId,
        payload.settingsOverride,
        payload.baseState,
        mesh,
        onProgress,
        cavityMesh,
        payload.layerHeightMm,
        payload.tensileStrengthMpa,
        payload.subVolumeBranches,
    );
}


/** Seed this thread, then run the frame/printability/topple pass. */
export function runSupportAnalysisRequest(
    payload: AutoPlaceWorkerPayload,
    onProgress?: (progress: AutoPlaceProgress) => void,
): SupportAnalysisResult {
    onProgress?.({ phase: 'Preparing model', done: 0, total: 1 });
    const { mesh, cavityMesh } = seedAutoPlaceEnvironment(payload);
    onProgress?.({ phase: 'Preparing model', done: 1, total: 1 });
    return runSupportAnalysis(payload, mesh, onProgress, cavityMesh);
}

/** Build flat Float32Array support triangle soup off the UI thread. */
export function runBuildSupportSoupRequest(
    modelId: string,
    support: SupportState,
): Float32Array {
    return buildSupportTriangleSoup(support, modelId);
}

/** Close residual slice islands off the UI thread, reusing the warm worker SDF + ColumnClearanceMap. */
export function runCloseResidualsRequest(
    modelId: string,
    plan: AutoSupportPlan,
    residuals: SerializedIsland[],
    settingsOverride?: Partial<AutoSupportSettings>,
    onProgress?: (progress: AutoPlaceProgress) => void,
): { plan: AutoSupportPlan; placed: number; unresolved: SerializedIsland[] } {
    const mesh = getModelMesh(modelId);
    if (!mesh) {
        return { plan, placed: 0, unresolved: residuals };
    }
    onProgress?.(autoPlaceProgress('Verifying slice islands', 0, Math.max(1, residuals.length)));
    const detected: DetectedIsland[] = residuals.map((island) => ({
        ...island,
        contact: new THREE.Vector3(island.contact.x, island.contact.y, island.contact.z),
        ...(island.subApexes
            ? { subApexes: island.subApexes.map((p) => ({ x: p.x, y: p.y, z: p.z })) }
            : {}),
    }));
    const closed = closeResidualSliceIslands(plan, detected, modelId, mesh, settingsOverride);
    onProgress?.(autoPlaceProgress('Verifying slice islands', Math.max(1, residuals.length), Math.max(1, residuals.length)));
    return {
        plan: closed.plan,
        placed: closed.placed,
        unresolved: closed.unresolved.map(serializeIsland),
    };
}
