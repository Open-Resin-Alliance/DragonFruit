/**
 * Auto-support worker client.
 *
 * The placement run is seconds of synchronous work on a model that needs a few
 * hundred supports, which is why the UI used to lock up while it ran. This
 * runs the same plan on a worker thread and commits the result here, so the
 * main thread only pays the serialization and the single store write.
 *
 * Falls back to the in-process run when `Worker` is unavailable (tests, plain
 * browser), so callers never have to know which path they got.
 */

import type { DetectedIsland, SubVolumeBranch } from '@/volumeAnalysis/Islands/types';
import { getSettings } from '../Settings/state';
import { getActiveMaterialProfile, getActivePrinterProfile } from '@/features/profiles/profileStore';
import { getSnapshot, getSupportCollectionsSnapshot } from '../state';
import { setModelSliceVerification } from './frameStressState';
import { getRaftStateSnapshot } from '../Rafts/Crenelated/RaftState';
import { getRegisteredMeshesForAutoBrace } from '../autoBracing/meshGeometryStore';
import { SUPPORT_TYPES, type SupportCollectionKey } from '../supportTypeRegistry';
import type { SupportState } from '../types';
import { cancelledAutoPlaceResult, commitAutoPlacePlan, computeAutoSupportPlan, logAutoPlaceTimings, staleAutoPlaceResult } from './autoPlace';
import {
    clearVerifiedPlanCache,
    configureVerificationSettingsSnapshot,
    consumeSliceVerificationBreakdown,
    verifyAndCloseSliceIslands,
    withSliceVerificationReport,
    type SliceRasterGrid,
} from './sliceVerification';
import { autoPlaceProgress, type AutoPlaceProgress } from './autoPlaceProgress';
import {
    autoSupportNativePrecomputeOptions,
    prepareNativeAutoSupportPrecompute,
} from './nativePrecompute';
import { worldMeshKey } from '@/utils/modelTriangleSoup';
import { installNativePrecomputeOnMesh } from './nativePrecomputeApply';
import { resetNativeRunDiagnostics } from './nativeDiagnostics';
import { setNativeSolverEnabled } from './nativeRpcClient';
import { handleWorkerNativeRpcRequest } from './nativeRpcMain';
import { isTauriRuntime } from '@/utils/tauriRuntime';
import {
    attachSpeedDiagnostics,
    beginSpeedRunContext,
    buildSpeedDiagnostics,
    type SpeedRunContext,
} from './speedDiagnostics';
import * as THREE from 'three';
import { getModelMesh, getModelSourceMesh, modelCavityGeometryOf } from './meshStore';
import {
    getActiveHardwareSizingContext,
    resolvedSizingBandsForRun,
    setActiveHardwareSizingContext,
} from './parameterSizing';
import type { HardwareMaterialSizingContext } from './greenMaterialCalibration';
import { getSupportBlockedTriangles } from './supportBlockers';
import type { AutoSupportSettings } from './settings';
import type { AutoPlaceResult, AutoSupportPlan } from './types';
import type { SupportAnalysisResult } from './supportAnalysis';
import {
    modelGeometryKey,
    modelMeshKey,
    runSupportAnalysisRequest,
    serializeIsland,
    serializeModelMesh,
    type AutoPlaceWorkerPayload,
    type AutoPlaceWorkerResponse,
    type AutoPlaceWorkerSiblingMesh,
    type SerializedIsland,
    type SerializedMeshPose,
    type SerializedModelMesh,
} from './autoPlace.worker.shared';

let worker: Worker | null = null;
let requestSeq = 1;
configureVerificationSettingsSnapshot(() => {
    const settings = getSettings();
    return {
        autoSupport: settings.autoSupport,
        grid: settings.grid,
        devToolsEnabled: settings.devToolsEnabled,
        devTools: settings.devTools,
        raft: getRaftStateSnapshot(),
        sizingBands: resolvedSizingBandsForRun(),
    };
});
type WorkerPendingResult = AutoSupportPlan | null | SupportAnalysisResult | void;
const pending = new Map<number, {
    resolve: (result: WorkerPendingResult) => void;
    reject: (error: Error) => void;
    /** Cleared by the worker's ack; fires if the worker never gets that far. */
    startupTimer?: ReturnType<typeof setTimeout>;
    /** Called for each progress message the run posts. */
    onProgress?: (progress: AutoPlaceProgress) => void;
}>();

/**
 * How long to wait for the worker's ack. Module evaluation is what this covers,
 * and it is quick — the mesh BVH build happens after the ack. Without it a
 * worker that dies loading its import graph (an unguarded DOM access, say)
 * leaves the caller waiting forever, which is what "Generating Supports just
 * hangs" looked like.
 */
export const AUTO_PLACE_WORKER_STARTUP_TIMEOUT_MS = 10_000;

/**
 * Per-worker-session mesh keys already delivered to the active worker, so
 * consecutive runs omit unchanged geometry arrays from `postMessage`.
 */
const confirmedMeshKeys = new Map<string, string>();
const confirmedGeometryKeys = new Map<string, string>();
const confirmedCavityMeshKeys = new Map<string, string>();
const confirmedIslandsKeys = new Map<string, string>();
const confirmedNativePrecomputeKeys = new Map<string, string>();
const objectIdentityIds = new WeakMap<object, number>();
let nextObjectIdentityId = 1;
const objectId = (obj: object | undefined | null): number => {
    if (!obj) return 0;
    let id = objectIdentityIds.get(obj);
    if (id === undefined) {
        id = nextObjectIdentityId++;
        objectIdentityIds.set(obj, id);
    }
    return id;
};

const hashStringMix = (h: number, str: string): number => {
    for (let i = 0; i < str.length; i++) {
        h = Math.imul(h ^ str.charCodeAt(i), 16777619);
    }
    return h;
};

const islandsContentKey = (islands: readonly DetectedIsland[]): string => {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < islands.length; i++) {
        const isl = islands[i];
        h1 = hashStringMix(h1, isl.id);
        h1 = Math.imul(h1 ^ objectId(isl.contactVoxels), 16777619);
        h1 = Math.imul(h1 ^ objectId(isl.perimeterLoops), 16777619);
        h1 = Math.imul(h1 ^ objectId(isl.triangleIds), 16777619);
        h1 = Math.imul(h1 ^ (isl.subApexes?.length ?? 0), 16777619);
        h1 = Math.imul(
            h1
                ^ (isl.grounded ? 1 : 0)
                ^ (isl.isDetached ? 2 : 0)
                ^ (isl.startIsland ? 4 : 0)
                ^ (isl.interior ? 8 : 0),
            16777619,
        );
        if (isl.source) h1 = hashStringMix(h1, isl.source);
        if (isl.class) h1 = hashStringMix(h1, isl.class);
        if (isl.coveredByOverhangId) h1 = hashStringMix(h1, isl.coveredByOverhangId);
        h2 = Math.imul(h2 ^ Math.round((isl.areaMm2 ?? 0) * 1000), 2246822507);
        h2 = Math.imul(h2 ^ Math.round(isl.baseZ * 1000), 3266489909);
        h2 = Math.imul(h2 ^ Math.round((isl.maxZ ?? 0) * 1000), 2246822507);
        h2 = Math.imul(h2 ^ Math.round((isl.overhangAngleDeg ?? 0) * 100), 3266489909);
        h2 = Math.imul(h2 ^ Math.round(isl.contact.x * 1000), 2246822507);
        h2 = Math.imul(h2 ^ Math.round(isl.contact.y * 1000), 3266489909);
        h2 = Math.imul(h2 ^ Math.round(isl.contact.z * 1000), 2246822507);
        h2 = Math.imul(h2 ^ (isl.prominenceMm !== undefined ? Math.round(isl.prominenceMm * 1000) : 0), 3266489909);
    }
    return `${islands.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
};

const clearWorkerSessionCaches = (): void => {
    confirmedMeshKeys.clear();
    confirmedGeometryKeys.clear();
    confirmedCavityMeshKeys.clear();
    confirmedIslandsKeys.clear();
    confirmedNativePrecomputeKeys.clear();
};

/** Buffers created by serializeModelMesh for this request. The renderer's
 *  own display buffers are untouched; transfer only these fresh copies. */
const collectPayloadTransferBuffers = (payload: AutoPlaceWorkerPayload): Transferable[] => {
    const buffers = new Set<ArrayBuffer>();
    const addSerialized = (mesh: SerializedModelMesh | undefined): void => {
        if (!mesh) return;
        const candidates = [
            mesh.positions.buffer,
            mesh.normals?.buffer,
            mesh.index?.buffer,
        ];
        for (const buffer of candidates) {
            if (buffer instanceof ArrayBuffer) buffers.add(buffer);
        }
    };
    addSerialized(payload.mesh);
    addSerialized(payload.cavityMesh);
    for (const sibling of payload.siblingMeshes ?? []) addSerialized(sibling.mesh);
    return [...buffers];
};

const extractMeshPose = (mesh: THREE.Mesh): SerializedMeshPose => {
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    mesh.matrixWorld.decompose(position, quaternion, scale);
    return {
        position: [position.x, position.y, position.z],
        quaternion: [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
        scale: [scale.x, scale.y, scale.z],
    };
};

const encodeIslandsForWorker = (
    targetModelId: string,
    islands: readonly DetectedIsland[],
): { islands?: SerializedIsland[]; islandsKey?: string } => {
    const islandsKey = islandsContentKey(islands);
    if (worker && confirmedIslandsKeys.get(targetModelId) === islandsKey) {
        return { islands: undefined, islandsKey };
    }
    const serialized = islands.map(serializeIsland);
    if (worker) {
        confirmedIslandsKeys.set(targetModelId, islandsKey);
    }
    return { islands: serialized, islandsKey };
};

/**
 * Set once the worker has failed in a way that is not about the plan itself
 * (it never started, or it died mid-run). Everything after that runs
 * in-process: a run that blocks the UI beats a run that does nothing, and the
 * failure is logged loudly rather than silently retried on every Generate.
 */
let workerUnusable = false;
let workerConfirmedAlive = false;

const dropWorker = (target: Worker) => {
    try {
        target.terminate();
    } catch {
        // Already gone.
    }
    if (worker === target) {
        worker = null;
        workerConfirmedAlive = false;
        clearWorkerSessionCaches();
    }
};

const failAll = (error: Error) => {
    for (const entry of pending.values()) {
        clearTimeout(entry.startupTimer);
        entry.reject(error);
    }
    pending.clear();
};

class AutoSupportCancelledError extends Error {
    constructor() {
        super('AutoSupport cancelled');
        this.name = 'AutoSupportCancelledError';
    }
}

interface ActiveRunToken {
    cancelled: boolean;
    listeners: Set<() => void>;
}

let activeRunToken: ActiveRunToken | null = null;

function raceWithCancel<T>(promise: Promise<T>, token: ActiveRunToken): Promise<T> {
    if (token.cancelled) {
        promise.catch(() => undefined);
        return Promise.reject(new AutoSupportCancelledError());
    }
    return new Promise<T>((resolve, reject) => {
        const onCancel = (): void => {
            promise.catch(() => undefined);
            reject(new AutoSupportCancelledError());
        };
        token.listeners.add(onCancel);
        promise.then(
            (value) => {
                token.listeners.delete(onCancel);
                resolve(value);
            },
            (error) => {
                token.listeners.delete(onCancel);
                reject(error);
            },
        );
    });
}

function isCancellation(error: unknown, token?: ActiveRunToken): boolean {
    return Boolean(token?.cancelled) || error instanceof AutoSupportCancelledError;
}

/**
 * Cancel the active auto-support run. The worker is terminated and any pending
 * scan request is rejected; verification is raced against the same token so a
 * late reply can never reach commit.
 */
export function cancelAutoSupportRun(): boolean {
    const token = activeRunToken;
    if (!token || token.cancelled) return false;
    token.cancelled = true;
    const listeners = [...token.listeners];
    token.listeners.clear();
    for (const listener of listeners) listener();
    if (worker) {
        const target = worker;
        dropWorker(target);
        failAll(new AutoSupportCancelledError());
    }
    return true;
}

const ensureWorker = (): Worker | null => {
    if (typeof Worker === 'undefined' || workerUnusable) return null;
    if (worker) return worker;

    clearWorkerSessionCaches();
    try {
        const target = new Worker(new URL('./autoPlace.worker.ts', import.meta.url), { type: 'module' });
        target.onmessage = (event: MessageEvent<AutoPlaceWorkerResponse | {
            type: 'native-rpc';
            command: string;
            request: Uint8Array;
            responseBuffer: SharedArrayBuffer;
        }>) => {
            const msg = event.data;
            if (msg && (msg as { type?: string }).type === 'native-rpc') {
                void handleWorkerNativeRpcRequest(msg as Parameters<typeof handleWorkerNativeRpcRequest>[0]);
                return;
            }
            const entry = msg ? pending.get((msg as AutoPlaceWorkerResponse).requestId) : undefined;
            if (!msg || !entry) return;
            const response = msg as AutoPlaceWorkerResponse;
            if (response.type === 'started') {
                workerConfirmedAlive = true;
                clearTimeout(entry.startupTimer);
                return;
            }
            if (response.type === 'progress') {
                entry.onProgress?.(response.progress);
                return;
            }
            pending.delete(response.requestId);
            clearTimeout(entry.startupTimer);
            if (response.type === 'error') {
                const error = new Error(response.error);
                // The worker's own stack, not this one: it names the module that
                // failed inside the run.
                if (response.stack) error.stack = `${response.error}\n  --- from the worker ---\n${response.stack}`;
                entry.reject(error);
            } else if (response.type === 'analysis') {
                entry.resolve(response.result);
            } else if (response.type === 'warm-done') {
                entry.resolve();
            } else {
                entry.resolve(response.plan);
            }
        };
        target.onerror = (event) => {
            console.error('[AutoSupport] worker failed:', event.message);
            workerUnusable = true;
            failAll(new Error(event.message || 'auto-support worker failed'));
            dropWorker(target);
        };
        worker = target;
    } catch (error) {
        console.warn('[AutoSupport] worker unavailable, running in-process:', error);
        worker = null;
        clearWorkerSessionCaches();
    }

    return worker;
};

/**
 * Forget a worker that was retired after a failure, so the next run tries one
 * again. For tests, and for a caller that knows the cause is fixed.
 */
export function resetAutoPlaceWorker(): void {
    workerUnusable = false;
    clearWorkerSessionCaches();
    clearVerifiedPlanCache();
    if (worker) dropWorker(worker);
}

/** Pose the cavity geometry exactly like the model mesh the run uses: the
 *  cavity surface is in model-local space, contacts are world-space. */
const poseCavityMesh = (
    pose: THREE.Mesh,
    cavityGeometry: THREE.BufferGeometry,
): THREE.Mesh => {
    const mesh = new THREE.Mesh(cavityGeometry);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(pose.matrixWorld);
    mesh.matrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    mesh.updateMatrixWorld(true);
    return mesh;
};

const encodeMeshForWorker = (
    targetModelId: string,
    mesh: THREE.Mesh | null | undefined,
): { mesh?: SerializedModelMesh; meshKey?: string; meshGeometryKey?: string; meshPose?: SerializedMeshPose } => {
    // Plan and place on the source mesh, never the display mesh: the latter may
    // be decimated or AO-baked and must not change collision or contact data.
    const sourceMesh = getModelSourceMesh(targetModelId) ?? mesh;
    if (!sourceMesh) {
        confirmedMeshKeys.delete(targetModelId);
        confirmedGeometryKeys.delete(targetModelId);
        return {};
    }
    const meshKey = modelMeshKey(sourceMesh);
    const meshGeometryKey = modelGeometryKey(sourceMesh);
    if (confirmedMeshKeys.get(targetModelId) === meshKey) {
        return { mesh: undefined, meshKey, meshGeometryKey };
    }
    if (confirmedGeometryKeys.get(targetModelId) === meshGeometryKey) {
        confirmedMeshKeys.set(targetModelId, meshKey);
        return { mesh: undefined, meshKey, meshGeometryKey, meshPose: extractMeshPose(sourceMesh) };
    }
    const serialized = serializeModelMesh(sourceMesh);
    confirmedMeshKeys.set(targetModelId, meshKey);
    confirmedGeometryKeys.set(targetModelId, meshGeometryKey);
    return { mesh: serialized, meshKey, meshGeometryKey };
};

const encodeCavityForWorker = (
    targetModelId: string,
    primaryMesh: THREE.Mesh | null | undefined,
    cavityGeometry: THREE.BufferGeometry | null | undefined,
): { cavityMesh?: SerializedModelMesh; cavityMeshKey?: string | null } => {
    if (!cavityGeometry || !primaryMesh) {
        const hadConfirmed = confirmedCavityMeshKeys.delete(targetModelId);
        return hadConfirmed ? { cavityMeshKey: null } : {};
    }
    const posedCavity = poseCavityMesh(primaryMesh, cavityGeometry);
    const cavityMeshKey = modelMeshKey(posedCavity);
    if (confirmedCavityMeshKeys.get(targetModelId) === cavityMeshKey) {
        return { cavityMesh: undefined, cavityMeshKey };
    }
    const serialized = serializeModelMesh(posedCavity);
    confirmedCavityMeshKeys.set(targetModelId, cavityMeshKey);
    return { cavityMesh: serialized, cavityMeshKey };
};

const collectActiveSiblingModelIds = (
    baseState: SupportState,
    primaryModelId: string,
): string[] => {
    const siblingIds = new Set<string>();
    for (const root of Object.values(baseState.roots ?? {})) {
        if (root.modelId && root.modelId !== primaryModelId) {
            siblingIds.add(root.modelId);
        }
    }
    for (const descriptor of SUPPORT_TYPES) {
        const collection = baseState[descriptor.location.key as SupportCollectionKey] as unknown as Record<string, {
            modelId?: string;
            rootId?: string;
        }>;
        for (const entity of Object.values(collection ?? {})) {
            const entityModelId = entity.modelId
                ?? (typeof entity.rootId === 'string' ? baseState.roots?.[entity.rootId]?.modelId : undefined);
            if (entityModelId && entityModelId !== primaryModelId) {
                siblingIds.add(entityModelId);
            }
        }
    }
    for (const entity of Object.values(baseState.supports ?? {})) {
        if (entity.modelId && entity.modelId !== primaryModelId) {
            siblingIds.add(entity.modelId);
        }
    }
    for (const knot of Object.values(baseState.knots ?? {})) {
        const knotModelId = (knot as { modelId?: string }).modelId;
        if (knotModelId && knotModelId !== primaryModelId) {
            siblingIds.add(knotModelId);
        }
    }
    return [...siblingIds].sort();
};

/**
 * The printer/material terms sizing reads, resolved on this thread: a worker
 * has no profile store, so the pixel pitch, AA tip shrink, resin family, lift
 * speed and layer height travel with the request.
 */
export function buildActiveHardwareSizingContext(): HardwareMaterialSizingContext | undefined {
    const printer = getActivePrinterProfile();
    const material = getActiveMaterialProfile();
    const buildVolume = printer?.buildVolumeMm;
    const display = printer?.display;
    let pixelPitchMm: number | undefined;
    if (printer?.pixelSize && printer.pixelSize.x > 0 && printer.pixelSize.y > 0) {
        pixelPitchMm = Math.max(printer.pixelSize.x, printer.pixelSize.y);
    } else if (buildVolume && display && buildVolume.width > 0 && display.resolutionX > 0) {
        pixelPitchMm = Math.max(
            buildVolume.width / display.resolutionX,
            buildVolume.depth / Math.max(1, display.resolutionY),
        );
    }

    const aa = material?.antiAliasingSettings;
    const context: HardwareMaterialSizingContext = {
        ...(pixelPitchMm !== undefined && Number.isFinite(pixelPitchMm) ? { pixelPitchMm } : {}),
        ...(material?.tensileStrengthMpa !== undefined ? { tensileStrengthMpa: material.tensileStrengthMpa } : {}),
        ...(material?.resinFamily !== undefined ? { resinFamily: material.resinFamily } : {}),
        ...(material?.liftSpeedMmMin !== undefined ? { liftSpeedMmMin: material.liftSpeedMmMin } : {}),
        ...(material?.layerHeightMm !== undefined ? { layerHeightMm: material.layerHeightMm } : {}),
        ...(aa
            ? {
                aaOnSupports: Boolean(aa.aaOnSupports && aa.mode !== 'Off'),
                supportTipShrinkPercent: aa.supportTipShrinkPercent,
                supportHaloRadiusMm: aa.supportHaloEnabled ? aa.supportHaloRadiusMm : 0,
            }
            : {}),
    };
    return Object.keys(context).length > 0 ? context : undefined;
}

export function buildAutoPlaceWorkerPayload(
    islands: readonly DetectedIsland[],
    modelId: string,
    settingsOverride?: Partial<AutoSupportSettings>,
    cavityGeometry?: THREE.BufferGeometry | null,
    subVolumeBranches?: SubVolumeBranch[],
): AutoPlaceWorkerPayload {
    const appSettings = getSettings();
    const baseState = getSnapshot();
    const raftState = getRaftStateSnapshot();
    const primaryMesh = getModelMesh(modelId);
    const encodedPrimary = encodeMeshForWorker(modelId, primaryMesh);
    const encodedCavity = encodeCavityForWorker(modelId, primaryMesh, cavityGeometry);

    const encodedIslands = encodeIslandsForWorker(modelId, islands);
    const hardwareContext = buildActiveHardwareSizingContext();
    const blockedTriangles = getSupportBlockedTriangles(modelId);
    const registeredAutoBraceMeshes = getRegisteredMeshesForAutoBrace();
    const siblingMeshes: AutoPlaceWorkerSiblingMesh[] = [];
    for (const sibModelId of collectActiveSiblingModelIds(baseState, modelId)) {
        const sibMesh = getModelMesh(sibModelId) ?? registeredAutoBraceMeshes.get(sibModelId) ?? null;
        if (!sibMesh) {
            confirmedMeshKeys.delete(sibModelId);
            continue;
        }
        const encodedSibling = encodeMeshForWorker(sibModelId, sibMesh);
        if (encodedSibling.meshKey) {
            siblingMeshes.push({
                modelId: sibModelId,
                meshKey: encodedSibling.meshKey,
                ...(encodedSibling.mesh ? { mesh: encodedSibling.mesh } : {}),
            });
        }
    }

    return {
        modelId,
        ...(encodedIslands.islands !== undefined ? { islands: encodedIslands.islands } : {}),
        ...(encodedIslands.islandsKey ? { islandsKey: encodedIslands.islandsKey } : {}),
        settingsOverride,
        // The run's traction profile and its stress report are sampled at the
        // print profile's layer height; without it they fall back to the
        // slicer's ~1 mm grid and the peel graph reads coarse.
        layerHeightMm: getActiveMaterialProfile()?.layerHeightMm,
        tensileStrengthMpa: getActiveMaterialProfile()?.tensileStrengthMpa,
        ...(hardwareContext ? { hardwareContext } : {}),
        // The worker has no storage, so it cannot resolve a Support Studio preset
        // the user made: every band the run can name is resolved here, where the
        // preset table is, and handed over with the request.
        sizingBands: resolvedSizingBandsForRun(settingsOverride),
        appSettings,
        raftState,
        baseState,
        ...(encodedPrimary.mesh ? { mesh: encodedPrimary.mesh } : {}),
        ...(encodedPrimary.meshKey ? { meshKey: encodedPrimary.meshKey } : {}),
        ...(encodedPrimary.meshGeometryKey ? { meshGeometryKey: encodedPrimary.meshGeometryKey } : {}),
        ...(encodedPrimary.meshPose ? { meshPose: encodedPrimary.meshPose } : {}),
        ...(encodedCavity.cavityMesh ? { cavityMesh: encodedCavity.cavityMesh } : {}),
        ...(encodedCavity.cavityMeshKey !== undefined ? { cavityMeshKey: encodedCavity.cavityMeshKey } : {}),
        ...(subVolumeBranches !== undefined ? { subVolumeBranches } : {}),
        siblingMeshes,
        ...(blockedTriangles.size > 0 ? { blockedTriangleIndices: [...blockedTriangles] } : {}),
        nativeSolver: isTauriRuntime(),
    };
}

const requestPlan = (
    target: Worker,
    payload: AutoPlaceWorkerPayload,
    onProgress?: (progress: AutoPlaceProgress) => void,
): Promise<AutoSupportPlan | null> => {
    const requestId = requestSeq++;
    return new Promise<AutoSupportPlan | null>((resolve, reject) => {
        const startupTimer = !workerConfirmedAlive && pending.size === 0
            ? setTimeout(() => {
                pending.delete(requestId);
                workerUnusable = true;
                dropWorker(target);
                reject(new Error(
                    'auto-support worker did not start. It failed while loading its module graph — ' +
                    'check the console for the module error (a DOM access at module scope will do it). ' +
                    'Run auto-supports again to retry.',
                ));
            }, AUTO_PLACE_WORKER_STARTUP_TIMEOUT_MS)
            : undefined;

        pending.set(requestId, {
            resolve: (result) => resolve(result as AutoSupportPlan | null),
            reject,
            startupTimer,
            onProgress,
        });
        // Serialising the mesh and structured-cloning the payload happen
        // before the worker can report anything. Put the bar up now.
        onProgress?.(autoPlaceProgress('Preparing model', 0, 1));
        try {
            target.postMessage({ type: 'run', requestId, payload }, collectPayloadTransferBuffers(payload));
        } catch (err) {
            clearTimeout(startupTimer);
            pending.delete(requestId);
            clearWorkerSessionCaches();
            reject(err instanceof Error ? err : new Error(String(err)));
        }
    });
};

const requestReinforcePostClosure = (
    target: Worker,
    payload: AutoPlaceWorkerPayload & { plan: AutoSupportPlan },
): Promise<AutoSupportPlan> => {
    const requestId = requestSeq++;
    return new Promise<AutoSupportPlan>((resolve, reject) => {
        const startupTimer = !workerConfirmedAlive && pending.size === 0
            ? setTimeout(() => {
                pending.delete(requestId);
                reject(new Error('auto-support worker did not answer post-closure stress check'));
            }, AUTO_PLACE_WORKER_STARTUP_TIMEOUT_MS)
            : undefined;
        pending.set(requestId, {
            resolve: (result) => resolve(result as AutoSupportPlan),
            reject,
            startupTimer,
        });
        try {
            target.postMessage(
                { type: 'reinforce-post-closure', requestId, payload },
                collectPayloadTransferBuffers(payload),
            );
        } catch (error) {
            clearTimeout(startupTimer);
            pending.delete(requestId);
            reject(error instanceof Error ? error : new Error(String(error)));
        }
    });
};

const requestWarm = (
    target: Worker,
    payload: AutoPlaceWorkerPayload,
): Promise<void> => {
    const requestId = requestSeq++;
    return new Promise<void>((resolve, reject) => {
        const startupTimer = setTimeout(() => {
            pending.delete(requestId);
            reject(new Error('auto-support worker did not answer warmup'));
        }, AUTO_PLACE_WORKER_STARTUP_TIMEOUT_MS * 3);
        pending.set(requestId, {
            resolve: () => resolve(),
            reject,
            startupTimer,
        });
        try {
            target.postMessage(
                { type: 'warm', requestId, payload },
                collectPayloadTransferBuffers(payload),
            );
        } catch (error) {
            clearTimeout(startupTimer);
            pending.delete(requestId);
            reject(error instanceof Error ? error : new Error(String(error)));
        }
    });
};

/**
 * Pre-populate the persistent worker's mesh and geometry-analysis caches
 * (BVH, pose stability, topple profile, stabilization anchors, slender
 * branches). No supports are placed and no state is committed.
 */
export async function warmAutoPlaceWorker(
    modelId: string,
    cavityGeometry?: THREE.BufferGeometry | null,
): Promise<void> {
    const target = ensureWorker();
    if (!target) return;
    try {
        const payload = buildAutoPlaceWorkerPayload(
            [],
            modelId,
            undefined,
            cavityGeometry ?? undefined,
        );
        await requestWarm(target, payload);
    } catch (error) {
        // A failed warmup may have already advanced the client's confirmed
        // mesh/island keys; retire the worker so the next Generate re-seeds it
        // instead of sending a key-only payload to a half-initialised realm.
        clearWorkerSessionCaches();
        if (worker) dropWorker(worker);
        console.warn('[AutoSupport] worker geometry warmup skipped:', error);
    }
}

const requestAnalysis = (
    target: Worker,
    payload: AutoPlaceWorkerPayload,
    onProgress?: (progress: AutoPlaceProgress) => void,
): Promise<SupportAnalysisResult> => {
    const requestId = requestSeq++;
    return new Promise<SupportAnalysisResult>((resolve, reject) => {
        const startupTimer = !workerConfirmedAlive && pending.size === 0
            ? setTimeout(() => {
                pending.delete(requestId);
                workerUnusable = true;
                dropWorker(target);
                reject(new Error('support-analysis worker did not start'));
            }, AUTO_PLACE_WORKER_STARTUP_TIMEOUT_MS)
            : undefined;
        pending.set(requestId, {
            resolve: (result) => resolve(result as SupportAnalysisResult),
            reject,
            startupTimer,
            onProgress,
        });
        onProgress?.({ phase: 'Preparing model', done: 0, total: 1 });
        try {
            target.postMessage({ type: 'analyze', requestId, payload }, collectPayloadTransferBuffers(payload));
        } catch (err) {
            clearTimeout(startupTimer);
            pending.delete(requestId);
            clearWorkerSessionCaches();
            reject(err instanceof Error ? err : new Error(String(err)));
        }
    });
};

/**
 * Build the analysis request from the live support/mesh/settings state. The
 * mesh is encoded through the same confirmed-key cache the plan uses, so the
 * worker rebuilds it once and later analyses carry only the key.
 */
export function buildSupportAnalysisPayload(
    modelId: string,
    islands: readonly DetectedIsland[],
    analysis: { poseDragMomentMm3?: number; toppleCoverageNeeded?: boolean; areaPerSupportMm2?: number },
): AutoPlaceWorkerPayload {
    const appSettings = getSettings();
    const baseState = getSnapshot();
    const raftState = getRaftStateSnapshot();
    const primaryMesh = getModelMesh(modelId);
    const encoded = encodeMeshForWorker(modelId, primaryMesh);
    const encodedCavity = encodeCavityForWorker(
        modelId,
        primaryMesh,
        primaryMesh ? modelCavityGeometryOf(primaryMesh) : null,
    );
    const encodedIslands = encodeIslandsForWorker(modelId, islands);
    const material = getActiveMaterialProfile();
    const hardwareContext = buildActiveHardwareSizingContext();
    return {
        modelId,
        ...(encodedIslands.islands !== undefined ? { islands: encodedIslands.islands } : {}),
        ...(encodedIslands.islandsKey ? { islandsKey: encodedIslands.islandsKey } : {}),
        appSettings,
        baseState,
        raftState,
        layerHeightMm: material?.layerHeightMm,
        tensileStrengthMpa: material?.tensileStrengthMpa,
        ...(hardwareContext ? { hardwareContext } : {}),
        ...(encoded.mesh ? { mesh: encoded.mesh } : {}),
        ...(encoded.meshKey ? { meshKey: encoded.meshKey } : {}),
        ...(encoded.meshGeometryKey ? { meshGeometryKey: encoded.meshGeometryKey } : {}),
        ...(encoded.meshPose ? { meshPose: encoded.meshPose } : {}),
        ...(encodedCavity.cavityMesh ? { cavityMesh: encodedCavity.cavityMesh } : {}),
        ...(encodedCavity.cavityMeshKey !== undefined ? { cavityMeshKey: encodedCavity.cavityMeshKey } : {}),
        analysis,
        nativeSolver: isTauriRuntime(),
    };
}

/**
 * Evaluate the existing forest on the worker. Same store writes as the old
 * main-thread panel pass, but the frame/printability/topple work stays off the
 * UI thread. Falls back in-process when no worker exists (tests, plain browser).
 */
export async function analyzeSupportState(
    modelId: string,
    islands: readonly DetectedIsland[],
    analysis: { poseDragMomentMm3?: number; toppleCoverageNeeded?: boolean; areaPerSupportMm2?: number },
    onProgress?: (progress: AutoPlaceProgress) => void,
): Promise<SupportAnalysisResult> {
    const payload = buildSupportAnalysisPayload(modelId, islands, analysis);
    const target = ensureWorker();
    if (!target) return runSupportAnalysisRequest(payload, onProgress);
    try {
        return await requestAnalysis(target, payload, onProgress);
    } catch (error) {
        console.error('[AutoSupport] analysis worker failed, falling back to the in-process pass.', error);
        clearWorkerSessionCaches();
        return runSupportAnalysisRequest(payload, onProgress);
    }
}

const UNVERIFIED_SLICE_SUMMARY = {
    verified: false,
    passes: 0,
    residualCount: 0,
    closedCount: 0,
    unresolvedCount: 0,
};

function activeRasterGrid(): SliceRasterGrid | undefined {
    const printer = getActivePrinterProfile();
    if (!printer?.buildVolumeMm || !printer?.display) return undefined;
    return {
        buildWidthMm: printer.buildVolumeMm.width,
        buildDepthMm: printer.buildVolumeMm.depth,
        sourceWidthPx: printer.display.resolutionX,
        sourceHeightPx: printer.display.resolutionY,
    };
}

/** Final slice cross-check shared by the worker path and the in-process fallback. */
async function verifyPlanBeforeCommit(
    plan: AutoSupportPlan | null,
    modelId: string,
    settingsOverride?: Partial<AutoSupportSettings>,
    token?: ActiveRunToken,
): Promise<AutoSupportPlan | null> {
    if (!plan) return plan;
    if (token?.cancelled) return plan;
    const verifyMesh = getModelSourceMesh(modelId) ?? getModelMesh(modelId);
    if (!verifyMesh) {
        return withSliceVerificationReport(plan, UNVERIFIED_SLICE_SUMMARY);
    }
    try {
        const rasterGrid = activeRasterGrid();
        const activeWorker = ensureWorker();
        const verification = verifyAndCloseSliceIslands(plan, modelId, verifyMesh, {
            layerHeightMm: getActiveMaterialProfile()?.layerHeightMm,
            maxPasses: 4,
            ...(rasterGrid ? { rasterGrid } : {}),
            settingsOverride,
            ...(activeWorker ? { skipPostClosureStress: true } : {}),
        });
        const verified = token ? await raceWithCancel(verification, token) : await verification;
        if (activeWorker && verified.closedCount > 0 && !token?.cancelled) {
            try {
                const basePayload = buildSupportAnalysisPayload(modelId, [], {});
                const workerPlan = { ...verified.plan, before: undefined as never };
                const reinforced = requestReinforcePostClosure(activeWorker, {
                    ...basePayload,
                    settingsOverride,
                    baseState: verified.plan.support,
                    plan: workerPlan,
                });
                const reinforcedPlan = token ? await raceWithCancel(reinforced, token) : await reinforced;
                return { ...reinforcedPlan, before: verified.plan.before };
            } catch (error) {
                if (isCancellation(error, token)) return plan;
                console.warn('[AutoSupport] Post-closure worker stress check failed (non-fatal):', error);
                return verified.plan;
            }
        }
        return verified.plan;
    } catch (error) {
        if (isCancellation(error, token)) return plan;
        // The planner's own numbers are still valid, but the slice cross-check
        // did not run; say so instead of omitting the verification outcome.
        console.warn('[AutoSupport] Slice verification pass skipped (non-fatal):', error);
        return withSliceVerificationReport(plan, UNVERIFIED_SLICE_SUMMARY);
    }
}

async function runInProcessWithVerification(
    islands: DetectedIsland[],
    modelId: string,
    settingsOverride: Partial<AutoSupportSettings> | undefined,
    cavityMesh: THREE.Mesh | undefined,
    beforeOverride: SupportState | undefined,
    subVolumeBranches: SubVolumeBranch[] | undefined,
    plannedCollections: ReturnType<typeof getSupportCollectionsSnapshot>,
    token: ActiveRunToken,
    speedContext: SpeedRunContext = beginSpeedRunContext(),
    options?: { recordHistory?: boolean },
): Promise<AutoPlaceResult> {
    if (token.cancelled) return cancelledAutoPlaceResult();
    resetNativeRunDiagnostics();
    setNativeSolverEnabled(false);
    const nativeMesh = getModelMesh(modelId) ?? getModelSourceMesh(modelId);
    if (nativeMesh && isTauriRuntime()) {
        const nativePrecompute = await prepareNativeAutoSupportPrecompute(
            modelId,
            nativeMesh,
            autoSupportNativePrecomputeOptions(),
        );
        if (token.cancelled) return cancelledAutoPlaceResult();
        if (nativePrecompute) {
            installNativePrecomputeOnMesh(nativeMesh, nativePrecompute);
        }
    }
    const material = getActiveMaterialProfile();
    // The in-process path has no worker seeding pass, so the sizing context is
    // installed for the plan only and the previous one restored afterwards.
    const previousHardwareContext = getActiveHardwareSizingContext();
    setActiveHardwareSizingContext(buildActiveHardwareSizingContext() ?? null);
    let plan: AutoSupportPlan | null;
    try {
        plan = computeAutoSupportPlan(
            islands,
            modelId,
            settingsOverride,
            undefined,
            undefined,
            undefined,
            cavityMesh,
            material?.layerHeightMm,
            material?.tensileStrengthMpa,
            subVolumeBranches,
        );
    } finally {
        setActiveHardwareSizingContext(previousHardwareContext);
    }
    const verifyStartedAt = performance.now();
    const verifiedPlan = await verifyPlanBeforeCommit(plan, modelId, settingsOverride, token);
    const verificationMs = performance.now() - verifyStartedAt;
    const verificationBreakdown = consumeSliceVerificationBreakdown();
    if (token.cancelled) return cancelledAutoPlaceResult();
    if (getSupportCollectionsSnapshot() !== plannedCollections) {
        console.warn('[AutoSupport] Discarding the auto-support fallback: the support state changed while it ran.');
        return staleAutoPlaceResult();
    }
    const planWithSpeed = verifiedPlan
        ? attachSpeedDiagnostics(
            verifiedPlan,
            buildSpeedDiagnostics(
                verifiedPlan.analytics.timings,
                speedContext,
                verificationMs,
                verificationBreakdown,
            ),
        )
        : verifiedPlan;
    const result = commitAutoPlacePlan(planWithSpeed, beforeOverride, options);
    const sv = planWithSpeed?.analytics.forestReport?.sliceVerification;
    if (sv) {
        const collections = getSupportCollectionsSnapshot() as unknown as Record<string, unknown>;
        setModelSliceVerification(modelId, {
            collections: { ...collections },
            verified: sv.verified,
            unresolvedCount: sv.unresolvedCount,
        });
    }
    return result;
}

/**
 * Run auto-placement on the worker and commit the plan. Same result and same
 * history entry as `runAutoPlace`, without blocking the main thread.
 *
 * A worker failure falls back to the in-process run rather than leaving the
 * caller with nothing: the worker is an optimisation, and a run that blocks the
 * UI for a while beats a run that does nothing. The fallback is loud and
 * one-way (the worker stays retired for the session), so a broken worker cannot
 * quietly become the normal path.
 */
export async function runAutoPlaceInWorker(
    islands: DetectedIsland[],
    modelId: string,
    settingsOverride?: Partial<AutoSupportSettings>,
    onProgress?: (progress: AutoPlaceProgress) => void,
    cavityGeometry?: THREE.BufferGeometry | null,
    beforeOverride?: SupportState,
    subVolumeBranches?: SubVolumeBranch[],
    options?: { recordHistory?: boolean },
): Promise<AutoPlaceResult> {
    // The planning snapshot. If any support collection changes before the plan
    // commits (an undo, an edit, a delete), the plan describes a stale forest.
    const plannedCollections = getSupportCollectionsSnapshot();
    const speedContext = beginSpeedRunContext();
    const token: ActiveRunToken = { cancelled: false, listeners: new Set() };
    activeRunToken = token;
    try {
    const target = ensureWorker();
    const cavityPose = cavityGeometry ? getModelMesh(modelId) : null;
    const cavityMesh = cavityGeometry && cavityPose
        ? poseCavityMesh(cavityPose, cavityGeometry)
        : undefined;
    if (!target) {
        // No worker in this environment (tests, plain browser), or one that has
        // already failed: the plan is still correct, it just runs on this thread.
        return runInProcessWithVerification(
            islands,
            modelId,
            settingsOverride,
            cavityMesh,
            beforeOverride,
            subVolumeBranches,
            plannedCollections,
            token,
            speedContext,
            options,
        );
    }

    let plan: AutoSupportPlan | null;
    let beforeState: SupportState | undefined;
    try {
        const nativeMesh = getModelMesh(modelId) ?? getModelSourceMesh(modelId);
        const nativePrecomputePromise = nativeMesh && isTauriRuntime()
            ? prepareNativeAutoSupportPrecompute(
                modelId,
                nativeMesh,
                autoSupportNativePrecomputeOptions(),
            )
            : null;
        const payload = buildAutoPlaceWorkerPayload(
            islands,
            modelId,
            settingsOverride,
            cavityGeometry,
            subVolumeBranches,
        );
        beforeState = payload.baseState;
        if (nativePrecomputePromise) {
            const nativePrecompute = await raceWithCancel(nativePrecomputePromise, token);
            if (nativePrecompute) {
                const precomputeKey = nativePrecompute.cacheKey;
                if (confirmedNativePrecomputeKeys.get(modelId) === precomputeKey) {
                    payload.nativePrecomputeKey = precomputeKey;
                } else {
                    payload.nativePrecompute = nativePrecompute;
                    payload.nativePrecomputeKey = precomputeKey;
                    confirmedNativePrecomputeKeys.set(modelId, precomputeKey);
                }
                // Keep the main-thread mesh SDF/column maps warm too so
                // post-plan slice-verification closure doesn't rebuild them
                // cold on the main thread.
                const verifyMesh = getModelSourceMesh(modelId) ?? getModelMesh(modelId);
                if (verifyMesh && nativeMesh) {
                    installNativePrecomputeOnMesh(nativeMesh, nativePrecompute);
                    if (
                        verifyMesh !== nativeMesh
                        && worldMeshKey(modelId, verifyMesh) === worldMeshKey(modelId, nativeMesh)
                    ) {
                        installNativePrecomputeOnMesh(verifyMesh, nativePrecompute);
                    }
                }
            }
        }
        plan = await raceWithCancel(requestPlan(target, payload, onProgress), token);
    } catch (error) {
        if (isCancellation(error, token)) return cancelledAutoPlaceResult();
        clearWorkerSessionCaches();
        console.error(
            '[AutoSupport] worker run failed, falling back to the in-process run. ' +
            'Later runs this session go straight to in-process.',
            error,
        );
        if (getSupportCollectionsSnapshot() !== plannedCollections) {
            console.warn('[AutoSupport] Discarding the auto-support fallback: the support state changed while the worker ran.');
            return staleAutoPlaceResult();
        }
        return runInProcessWithVerification(
            islands,
            modelId,
            settingsOverride,
            cavityMesh,
            beforeOverride,
            subVolumeBranches,
            plannedCollections,
            token,
            speedContext,
            options,
        );
    }

    if (plan && beforeState) plan.before = beforeState;
    // The worker's own logs do not reach `dragonfruit.log`, and the run's
    // timing breakdown is the whole point of having it: log it here, where the
    // log bridge can see it.
    logAutoPlaceTimings(plan?.analytics.timings);
    const verifyStartedAt = performance.now();
    plan = await verifyPlanBeforeCommit(plan, modelId, settingsOverride, token);
    const verificationMs = performance.now() - verifyStartedAt;
    const verificationBreakdown = consumeSliceVerificationBreakdown();
    if (token.cancelled) return cancelledAutoPlaceResult();

    if (getSupportCollectionsSnapshot() !== plannedCollections) {
        console.warn('[AutoSupport] Discarding the auto-support plan: the support state changed while it ran.');
        return staleAutoPlaceResult();
    }
    if (plan) {
        plan = attachSpeedDiagnostics(
            plan,
            buildSpeedDiagnostics(
                plan.analytics.timings,
                speedContext,
                verificationMs,
                verificationBreakdown,
            ),
        );
    }

    const result = commitAutoPlacePlan(plan, beforeOverride, options);
    const sv = plan?.analytics.forestReport?.sliceVerification;
    if (sv) {
        const collections = getSupportCollectionsSnapshot() as unknown as Record<string, unknown>;
        setModelSliceVerification(modelId, {
            collections: { ...collections },
            verified: sv.verified,
            unresolvedCount: sv.unresolvedCount,
        });
    }
    return result;
    } finally {
        if (activeRunToken === token) activeRunToken = null;
    }
}

