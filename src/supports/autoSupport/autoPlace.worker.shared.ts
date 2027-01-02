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
import { computeAutoSupportPlan, reinforcePostClosureStressTips, warmAutoSupportPlannerForMesh } from './autoPlace';
import { setActiveHardwareSizingContext, setResolvedSizingBands } from './parameterSizing';
import type { HardwareMaterialSizingContext } from './greenMaterialCalibration';
import type { SizingBand } from './settings';
import { setModelMesh } from './meshStore';
import type { AutoSupportSettings } from './settings';
import type { AutoSupportPlan } from './types';
import { setSupportBlockedTriangles } from './supportBlockers';
import type { NativeAutoSupportPrecompute } from './nativePrecomputeTypes';
import { installNativePrecomputeOnMesh } from './nativePrecomputeApply';
import { setNativeSolverEnabled } from './nativeRpcClient';
import { resetNativeRunDiagnostics } from './nativeDiagnostics';
import { canonicalSupportStateKey, copySupportInteractionState } from './supportCacheKey';

/**
 * A scene mesh on the wire. Arrays are **copied from** the scene mesh; the fresh
 * copies (never the renderer's buffers) can then be transferred to the worker.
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

export type SerializedMeshPose = {
    position: [number, number, number];
    quaternion: [number, number, number, number];
    scale: [number, number, number];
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
    islands?: SerializedIsland[];
    islandsKey?: string;
    subVolumeBranches?: SubVolumeBranch[];
    settingsOverride?: Partial<AutoSupportSettings>;
    /** Print profile layer height; the worker has no profile store, so the
     *  sampling resolution must travel with the request. */
    layerHeightMm?: number;
    /** Green tensile strength from the active material (MPa); the worker has no
     *  profile store, so it travels with the request. */
    tensileStrengthMpa?: number;
    /** Hardware and material terms the sizing reads (pixel pitch, AA, resin
     *  family, lift speed); a worker realm has no profile store. */
    hardwareContext?: HardwareMaterialSizingContext;
    /** The app's full settings, which the plan reads through `getSettings()`. */
    appSettings: SupportSettings;
    /** Global and per-model raft settings snapshot from the main thread. */
    raftState?: RaftStateSnapshot;
    /** The pre-run snapshot: seeds the worker's store and is passed as `baseState`. */
    baseState: SupportState;
    mesh?: SerializedModelMesh;
    /** {@link modelMeshKey} of `mesh`, so an unchanged mesh is not rebuilt. */
    meshKey?: string;
    meshGeometryKey?: string;
    meshPose?: SerializedMeshPose;
    /** The cavity (void boundary) in the model's pose, for interior-contact
     *  classification. Absent when the model is not hollowed. */
    cavityMesh?: SerializedModelMesh;
    /** {@link modelMeshKey} of `cavityMesh`, or `null` when cleared. */
    cavityMeshKey?: string | null;
    cavityGeometryKey?: string | null;
    cavityPose?: SerializedMeshPose;
    /** Active sibling model meshes on the plate for cross-model brace clearance. */
    siblingMeshes?: AutoPlaceWorkerSiblingMesh[];
    /** Painted support-blocker triangle indices for the target model. */
    blockedTriangleIndices?: number[];
    /**
     * Native-precomputed SDF grid and column-clearance maps for the primary
     * mesh at this pose. Absent outside Tauri or when the native build skipped
     * the model; the worker then uses its JS geometry path unchanged.
     */
    nativePrecompute?: NativeAutoSupportPrecompute;
    /** `nativePrecompute.cacheKey` for a precompute the worker already holds. */
    nativePrecomputeKey?: string;
    /** True when the worker may call the sync main-thread native RPC bridge. */
    nativeSolver?: boolean;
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
    | { type: 'warm'; requestId: number; payload: AutoPlaceWorkerPayload }
    | { type: 'reinforce-post-closure'; requestId: number; payload: AutoPlaceWorkerPayload & { plan: AutoSupportPlan } };

export type AutoPlaceWorkerResponse =
    | { type: 'started'; requestId: number }
    | { type: 'progress'; requestId: number; progress: AutoPlaceProgress }
    | { type: 'result'; requestId: number; plan: AutoSupportPlan | null }
    | { type: 'analysis'; requestId: number; result: SupportAnalysisResult }
    | { type: 'warm-done'; requestId: number }
    | { type: 'reinforce-post-closure-done'; requestId: number; plan: AutoSupportPlan }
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

/** Identity of a mesh's geometry buffers only (invariant under rigid pose changes). */
export function modelGeometryKey(mesh: THREE.Mesh): string {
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
    ].join(',');
}

/** The identity a serialized mesh is valid for: geometry contents plus pose. */
export function modelMeshKey(mesh: THREE.Mesh): string {
    return `${modelGeometryKey(mesh)},${mesh.matrixWorld.elements.join(',')}`;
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
export function deserializeModelMesh(
    serialized: SerializedModelMesh,
    options?: { buildBvh?: boolean },
): THREE.Mesh {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(serialized.positions, 3));
    if (serialized.normals) geometry.setAttribute('normal', new THREE.BufferAttribute(serialized.normals, 3));
    if (serialized.index) geometry.setIndex(new THREE.BufferAttribute(serialized.index, 1));
    if (options?.buildBvh !== false) {
        accelerateGeometry(geometry);
    }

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
 * or `geometryKey` reuses the warm `THREE.Mesh` even when `mesh` is omitted on the wire.
 */
type CachedWorkerMeshEntry = {
    meshKey: string;
    geometryKey?: string;
    mesh: THREE.Mesh;
    hasBvh: boolean;
};

const cachedModelMeshes = new Map<string, CachedWorkerMeshEntry>();
const cachedCavityMeshes = new Map<string, CachedWorkerMeshEntry>();
const cachedIslands = new Map<string, { islandsKey: string; islands: SerializedIsland[] }>();
const cachedNativePrecomputes = new Map<string, NativeAutoSupportPrecompute>();

export function resetAutoPlaceWorkerCache(): void {
    cachedModelMeshes.clear();
    cachedCavityMeshes.clear();
    cachedIslands.clear();
    cachedNativePrecomputes.clear();
    lastPlans.clear();
}

function resolveWorkerIslands(
    modelId: string,
    islands: SerializedIsland[] | undefined,
    islandsKey: string | undefined,
): SerializedIsland[] {
    if (islands) {
        if (islandsKey) {
            cachedIslands.set(modelId, { islandsKey, islands });
        }
        return islands;
    }
    if (islandsKey) {
        const cached = cachedIslands.get(modelId);
        if (cached && cached.islandsKey === islandsKey) {
            return cached.islands;
        }
        throw new Error(`Auto-place worker islands cache miss for model "${modelId}" (key "${islandsKey}")`);
    }
    return [];
}

function applyMeshPose(mesh: THREE.Mesh, pose: SerializedMeshPose): void {
    mesh.position.set(...pose.position);
    mesh.quaternion.set(...pose.quaternion);
    mesh.scale.set(...pose.scale);
    mesh.updateMatrixWorld(true);
}

function resolveModelMeshEntry(
    cache: Map<string, CachedWorkerMeshEntry>,
    modelId: string,
    serialized: SerializedModelMesh | null | undefined,
    meshKey: string | null | undefined,
    options?: {
        requireBvh?: boolean;
        geometryKey?: string | null;
        pose?: SerializedMeshPose;
    },
): THREE.Mesh | undefined {
    const requireBvh = options?.requireBvh !== false;
    const ensureBvh = (entry: CachedWorkerMeshEntry): THREE.Mesh => {
        if (requireBvh && !entry.hasBvh) {
            accelerateGeometry(entry.mesh.geometry as THREE.BufferGeometry);
            entry.hasBvh = true;
        }
        return entry.mesh;
    };
    if (serialized === null || meshKey === null || (!serialized && !meshKey)) {
        cache.delete(modelId);
        return undefined;
    }
    const existing = cache.get(modelId);
    if (serialized) {
        if (meshKey && existing && existing.meshKey === meshKey) {
            existing.mesh.updateMatrixWorld(true);
            return ensureBvh(existing);
        }
        const mesh = deserializeModelMesh(serialized, { buildBvh: requireBvh });
        if (meshKey) {
            cache.set(modelId, {
                meshKey,
                geometryKey: options?.geometryKey ?? undefined,
                mesh,
                hasBvh: requireBvh,
            });
        } else {
            cache.delete(modelId);
        }
        return mesh;
    }
    if (meshKey && existing && existing.meshKey === meshKey) {
        existing.mesh.updateMatrixWorld(true);
        return ensureBvh(existing);
    }
    if (
        existing
        && options?.geometryKey
        && existing.geometryKey === options.geometryKey
        && options.pose
    ) {
        applyMeshPose(existing.mesh, options.pose);
        if (meshKey) existing.meshKey = meshKey;
        return ensureBvh(existing);
    }
    throw new Error(`Auto-place worker mesh cache miss for model "${modelId}" (key "${meshKey}")`);
}

/**
 * Point this thread's module state at the run's inputs. Returns the mesh the
 * plan should use, already registered for collision avoidance and for the
 * brace clearance check (which silently allows braces through the model when
 * no mesh is registered for the model id).
 */
export function seedAutoPlaceEnvironment(
    payload: AutoPlaceWorkerPayload,
    options?: { requireBvh?: boolean },
): {
    mesh?: THREE.Mesh;
    cavityMesh?: THREE.Mesh;
} {
    const requireBvh = options?.requireBvh !== false;
    if (requireBvh) {
        initializeBVH();
    }
    if (payload.nativePrecompute) {
        cachedNativePrecomputes.set(payload.nativePrecompute.cacheKey, payload.nativePrecompute);
    }
    const nativePrecompute = payload.nativePrecompute
        ?? (payload.nativePrecomputeKey
            ? cachedNativePrecomputes.get(payload.nativePrecomputeKey)
            : undefined);
    if (payload.nativePrecomputeKey && !nativePrecompute) {
        throw new Error(`Auto-place worker native precompute cache miss for key "${payload.nativePrecomputeKey}"`);
    }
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
    setActiveHardwareSizingContext(payload.hardwareContext ?? null);
    // A worker realm has its own support-blocker module state; reset it from
    // the payload on every run so a mask (or its absence) is authoritative.
    setSupportBlockedTriangles(payload.modelId, payload.blockedTriangleIndices ?? []);

    const cavityMesh = resolveModelMeshEntry(
        cachedCavityMeshes,
        payload.modelId,
        payload.cavityMesh,
        payload.cavityMeshKey,
        {
            requireBvh,
            geometryKey: payload.cavityGeometryKey,
            pose: payload.cavityPose,
        },
    );

    const activeMeshModelIds = new Set<string>();
    const mesh = resolveModelMeshEntry(
        cachedModelMeshes,
        payload.modelId,
        payload.mesh,
        payload.meshKey,
        {
            requireBvh,
            geometryKey: payload.meshGeometryKey,
            pose: payload.meshPose,
        },
    );
    if (mesh) {
        setModelMesh(payload.modelId, mesh);
        if (requireBvh) {
            registerMeshForAutoBrace(payload.modelId, mesh.geometry as THREE.BufferGeometry, mesh.matrixWorld);
            activeMeshModelIds.add(payload.modelId);
            if (nativePrecompute) {
                installNativePrecomputeOnMesh(mesh, nativePrecompute);
            }
        }
    } else {
        setModelMesh(payload.modelId, null);
    }

    if (requireBvh) {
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
    }

    return { mesh, cavityMesh };
}

/** The worker's whole job: seed this thread, then plan. */
function hashString(value: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < value.length; i++) {
        const ch = value.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function autoPlacePayloadCacheKey(payload: AutoPlaceWorkerPayload): string | null {
    if (!payload.meshKey) return null;
    try {
        const islandsPart = payload.islandsKey
            ? `islandsKey:${payload.islandsKey}`
            : payload.islands
                ? `islands:${hashString(JSON.stringify(payload.islands))}`
                : 'islands:none';
        const materialPart = [
            payload.layerHeightMm ?? '',
            payload.tensileStrengthMpa ?? '',
            JSON.stringify(payload.hardwareContext ?? null),
            JSON.stringify(payload.settingsOverride ?? null),
            JSON.stringify(payload.sizingBands ?? null),
            JSON.stringify(payload.appSettings),
            JSON.stringify(payload.raftState ?? null),
        ].join('|');
        const statePart = hashString(canonicalSupportStateKey(payload.baseState, payload.modelId));
        const extraPart = [
            payload.modelId,
            payload.meshKey,
            payload.meshGeometryKey ?? '',
            payload.meshPose ? JSON.stringify(payload.meshPose) : '',
            payload.cavityMeshKey ?? '',
            payload.cavityGeometryKey ?? '',
            payload.cavityPose ? JSON.stringify(payload.cavityPose) : '',
            JSON.stringify(payload.siblingMeshes?.map((s) => ({ id: s.modelId, key: s.meshKey, hasMesh: Boolean(s.mesh) })) ?? []),
            JSON.stringify(payload.blockedTriangleIndices ?? null),
            JSON.stringify(payload.subVolumeBranches ?? null),
            payload.nativePrecompute?.cacheKey ?? payload.nativePrecomputeKey ?? '',
        ].join('|');
        return hashString([extraPart, materialPart, islandsPart, statePart].join('||'));
    } catch {
        return null;
    }
}

const lastPlans = new Map<string, AutoSupportPlan | null>();
const MAX_CACHED_PLANS = 4;

function clonePlanForReuse(plan: AutoSupportPlan | null, baseState: SupportState): AutoSupportPlan | null {
    if (!plan) return null;
    const cloned = typeof structuredClone === 'function' ? structuredClone(plan) : plan;
    copySupportInteractionState(cloned.support, baseState);
    if (cloned.before && cloned.before !== cloned.support) {
        copySupportInteractionState(cloned.before, baseState);
    }
    if (cloned.analytics?.timings) {
        cloned.analytics = {
            ...cloned.analytics,
            timings: {
                ...cloned.analytics.timings,
                totalMs: 0,
                phases: [],
                detail: [{ label: 'plan-cache-hit', durationMs: 0, calls: 1 }],
                spikes: [],
            },
        };
    }
    return cloned;
}

export function clearAutoPlaceWorkerPlanCache(): void {
    lastPlans.clear();
}

export function runAutoPlaceRequest(
    payload: AutoPlaceWorkerPayload,
    onProgress?: AutoPlaceProgressCallback,
): AutoSupportPlan | null {
    resetNativeRunDiagnostics();
    setNativeSolverEnabled(payload.nativeSolver === true);
    const cacheKey = autoPlacePayloadCacheKey(payload);
    if (cacheKey !== null && lastPlans.has(cacheKey)) {
        const cached = lastPlans.get(cacheKey) ?? null;
        lastPlans.delete(cacheKey);
        lastPlans.set(cacheKey, cached);
        return clonePlanForReuse(cached, payload.baseState);
    }
    // Seeding rebuilds the mesh and its BVH (hundreds of milliseconds on a
    // large model); the bar must already be on screen for that.
    onProgress?.(autoPlaceProgress('Preparing model', 0, 1));
    const { mesh, cavityMesh } = seedAutoPlaceEnvironment(payload, { requireBvh: true });
    onProgress?.(autoPlaceProgress('Preparing model', 1, 1));
    const rawIslands = resolveWorkerIslands(payload.modelId, payload.islands, payload.islandsKey);
    const islands: DetectedIsland[] = rawIslands.map((island) => ({
        ...island,
        contact: new THREE.Vector3(island.contact.x, island.contact.y, island.contact.z),
        ...(island.subApexes
            ? { subApexes: island.subApexes.map((p) => ({ x: p.x, y: p.y, z: p.z })) }
            : {}),
    }));
    const plan = computeAutoSupportPlan(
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
    if (cacheKey !== null) {
        if (lastPlans.size >= MAX_CACHED_PLANS) {
            const oldest = lastPlans.keys().next().value;
            if (oldest !== undefined) lastPlans.delete(oldest);
        }
        lastPlans.set(cacheKey, plan);
    }
    return plan;
}


/** Seed the mesh and pre-populate its geometry analysis caches. */
export function runAutoPlaceWarmRequest(payload: AutoPlaceWorkerPayload): void {
    const { mesh, cavityMesh } = seedAutoPlaceEnvironment(payload, { requireBvh: true });
    if (!mesh) return;
    warmAutoSupportPlannerForMesh(mesh, cavityMesh, payload.modelId, payload.layerHeightMm);
}

/** Seed this thread, then run the frame/printability/topple pass. */
export function runSupportAnalysisRequest(
    payload: AutoPlaceWorkerPayload,
    onProgress?: (progress: AutoPlaceProgress) => void,
): SupportAnalysisResult {
    resetNativeRunDiagnostics();
    setNativeSolverEnabled(payload.nativeSolver === true);
    onProgress?.({ phase: 'Preparing model', done: 0, total: 1 });
    const { mesh, cavityMesh } = seedAutoPlaceEnvironment(payload, { requireBvh: false });
    onProgress?.({ phase: 'Preparing model', done: 1, total: 1 });
    const resolvedIslands = resolveWorkerIslands(payload.modelId, payload.islands, payload.islandsKey);
    return runSupportAnalysis({ ...payload, islands: resolvedIslands }, mesh, onProgress, cavityMesh);
}

/** Re-solve frame stress and upsize post-closure tips/members on the worker (native faer). */
export function runReinforcePostClosureRequest(
    payload: AutoPlaceWorkerPayload & { plan: AutoSupportPlan },
): AutoSupportPlan {
    resetNativeRunDiagnostics();
    setNativeSolverEnabled(payload.nativeSolver === true);
    const { mesh } = seedAutoPlaceEnvironment(payload, { requireBvh: false });
    if (!mesh) return payload.plan;
    return reinforcePostClosureStressTips(payload.plan, payload.modelId, mesh, {
        layerHeightMm: payload.layerHeightMm,
        settingsOverride: payload.settingsOverride,
        resinTensileMpa: payload.tensileStrengthMpa,
    });
}
