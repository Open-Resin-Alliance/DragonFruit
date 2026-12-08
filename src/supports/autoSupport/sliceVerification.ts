import * as THREE from 'three';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { buildScopedSupportGeometryGroup } from '@/features/export/logic/supportExportReconstruction';
import { putNativeSoup, dropNativeMeshes } from '@/utils/nativeMeshStore';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import type { SupportState } from '../types';
import { closeResidualSliceIslands } from './autoPlace';
import { autoPlaceProgress, type AutoPlaceProgress } from './autoPlaceProgress';
import type { AutoSupportSettings } from './settings';
import { meshWorldScaleInvariants, smoothVerifyPxMm } from './smoothScale';
import type { AutoSupportPlan, ForestReport } from './types';

export interface NativeResidualVoxelIsland {
    id: string;
    source: string;
    contact: { x: number; y: number; z: number };
    baseZ: number;
    rawBaseZ?: number;
    areaMm2: number;
    peakAreaMm2?: number;
    isDetached?: boolean;
    layerSpan?: [number, number];
}

export interface SliceVerificationOptions {
    layerHeightMm?: number;
    pxMm?: number;
    supportBufferMm?: number;
    maxPasses?: number;
    settingsOverride?: Partial<AutoSupportSettings>;
    /** Optional off-main-thread hook to build support triangle soup inside autoPlace.worker. */
    buildSupportSoup?: (state: SupportState, modelId: string) => Promise<Float32Array>;
    /** Optional off-main-thread hook to close residual islands inside autoPlace.worker. */
    closeResiduals?: (
        plan: AutoSupportPlan,
        residuals: DetectedIsland[],
        modelId: string,
        settingsOverride?: Partial<AutoSupportSettings>,
    ) => Promise<{ plan: AutoSupportPlan; placed: number; unresolved: DetectedIsland[] }>;
    onProgress?: (progress: AutoPlaceProgress) => void;
}

export interface SliceVerificationOutcome {
    plan: AutoSupportPlan;
    passes: number;
    residualCount: number;
    closedCount: number;
    unresolved: DetectedIsland[];
}

const LOG_PREFIX = '[AutoSupport]';

function appendGeometryWorldTriangles(
    geometry: THREE.BufferGeometry,
    matrixWorld: THREE.Matrix4,
    out: number[],
): void {
    const pos = geometry.getAttribute('position');
    if (!pos || pos.count < 3) return;
    const index = geometry.getIndex();
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
    const v = new THREE.Vector3();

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
        out.push(ax, ay, az, bx, by, bz, v.x, v.y, v.z);
    }
}

/**
 * Flatten one model's world-space triangles into a 9-float-per-triangle soup.
 */
export function buildWorldMeshTriangleSoup(mesh: THREE.Mesh): Float32Array {
    mesh.updateMatrixWorld(true);
    const out: number[] = [];
    appendGeometryWorldTriangles(mesh.geometry, mesh.matrixWorld, out);
    return new Float32Array(out);
}

/**
 * Flatten a model's authored/generated supports into a world-space triangle soup
 * using the export geometry builder (shafts, joints, roots, contact cones, kickstands).
 */
export function buildSupportTriangleSoup(state: SupportState, modelId: string): Float32Array {
    const group = buildScopedSupportGeometryGroup(state, [modelId]);
    const out: number[] = [];
    const geometriesToDispose = new Set<THREE.BufferGeometry>();

    try {
        group.updateMatrixWorld(true);
        group.traverse((obj) => {
            if (obj instanceof THREE.Mesh && obj.geometry) {
                geometriesToDispose.add(obj.geometry);
                appendGeometryWorldTriangles(obj.geometry, obj.matrixWorld, out);
            }
        });
    } finally {
        for (const geometry of geometriesToDispose) {
            geometry.dispose();
        }
    }

    return new Float32Array(out);
}

export function mapResidualToDetectedIsland(raw: NativeResidualVoxelIsland): DetectedIsland {
    return {
        id: raw.id,
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        interior: false,
        grounded: false,
        contact: new THREE.Vector3(raw.contact.x, raw.contact.y, raw.contact.z),
        baseZ: raw.baseZ,
        rawBaseZ: raw.rawBaseZ ?? raw.baseZ,
        areaMm2: Math.max(1e-4, raw.areaMm2 ?? 0.0025),
        peakAreaMm2: raw.peakAreaMm2 ?? raw.areaMm2 ?? 0.0025,
        layerSpan: raw.layerSpan,
    };
}

export function withSliceVerificationReport(
    plan: AutoSupportPlan,
    summary: NonNullable<ForestReport['sliceVerification']>,
): AutoSupportPlan {
    if (!plan.analytics.forestReport) return plan;
    return {
        ...plan,
        analytics: {
            ...plan.analytics,
            forestReport: {
                ...plan.analytics.forestReport,
                sliceVerification: summary,
            },
        },
    };
}

/**
 * Verify the combined `Model ∪ Supports` slice stack through the native Rust
 * island scanner and run targeted closure for any remaining detached starts.
 * No-ops gracefully outside a Tauri runtime.
 */
export async function verifyAndCloseSliceIslands(
    initialPlan: AutoSupportPlan,
    modelId: string,
    mesh: THREE.Mesh,
    options?: SliceVerificationOptions,
): Promise<SliceVerificationOutcome> {
    const core = await loadTauriCore();
    if (!core || typeof core.invoke !== 'function') {
        return { plan: initialPlan, passes: 0, residualCount: 0, closedCount: 0, unresolved: [] };
    }

    const layerHeightMm = Math.max(0.01, options?.layerHeightMm ?? 0.05);
    const defaultPxMm = smoothVerifyPxMm(meshWorldScaleInvariants(mesh).dChar);
    const pxMm = Math.max(0.02, options?.pxMm ?? defaultPxMm);
    const maxPasses = Math.max(1, options?.maxPasses ?? 2);
    const modelSoup = buildWorldMeshTriangleSoup(mesh);
    if (modelSoup.length === 0) {
        return { plan: initialPlan, passes: 0, residualCount: 0, closedCount: 0, unresolved: [] };
    }

    let plan = initialPlan;
    let passes = 0;
    let totalClosed = 0;
    let lastResidualCount = 0;
    let lastUnresolved: DetectedIsland[] = [];
    let cropBounds: [number, number, number, number, number, number] | null = null;

    for (let pass = 0; pass < maxPasses; pass++) {
        options?.onProgress?.(autoPlaceProgress('Verifying slice islands', pass, maxPasses));
        const supportSoup = options?.buildSupportSoup
            ? await options.buildSupportSoup(plan.support, modelId)
            : buildSupportTriangleSoup(plan.support, modelId);
        let modelMeshId: string | null = null;
        let supportMeshId: string | null = null;
        let residualsRaw: NativeResidualVoxelIsland[];

        try {
            modelMeshId = await putNativeSoup(core, modelSoup);
            if (supportSoup.length >= 9) {
                supportMeshId = await putNativeSoup(core, supportSoup);
            }
            residualsRaw = await core.invoke<NativeResidualVoxelIsland[]>(
                'verify_supports_slice_islands',
                {
                    modelMeshId,
                    supportMeshId,
                    layerHeightMm,
                    pxMm,
                    supportBufferMm: options?.supportBufferMm ?? null,
                    cropBounds,
                },
            );
        } finally {
            const toDrop = [modelMeshId, supportMeshId].filter((id): id is string => id !== null);
            if (toDrop.length > 0) {
                await dropNativeMeshes(core, toDrop).catch(() => undefined);
            }
        }

        passes++;
        lastResidualCount = residualsRaw.length;
        if (residualsRaw.length === 0) {
            lastUnresolved = [];
            break;
        }

        const residualIslands = residualsRaw.map(mapResidualToDetectedIsland);
        // Crop Pass-2+ re-verification to Pass-1 residual XY/Z AABB padded by 8.0 mm XY & 4*layerHeight below.
        let rMinX = Infinity, rMinY = Infinity, rMinZ = Infinity;
        let rMaxX = -Infinity, rMaxY = -Infinity, rMaxZ = -Infinity;
        for (const r of residualIslands) {
            if (r.contact.x < rMinX) rMinX = r.contact.x;
            if (r.contact.x > rMaxX) rMaxX = r.contact.x;
            if (r.contact.y < rMinY) rMinY = r.contact.y;
            if (r.contact.y > rMaxY) rMaxY = r.contact.y;
            if (r.contact.z < rMinZ) rMinZ = r.contact.z;
            if (r.contact.z > rMaxZ) rMaxZ = r.contact.z;
        }
        if (Number.isFinite(rMinX) && Number.isFinite(rMaxX)) {
            const padXY = 8.0;
            cropBounds = [
                rMinX - padXY,
                rMinY - padXY,
                Math.max(0, rMinZ - 4.0 * layerHeightMm),
                rMaxX + padXY,
                rMaxY + padXY,
                rMaxZ + padXY,
            ];
        }

        const closed = options?.closeResiduals
            ? await options.closeResiduals(plan, residualIslands, modelId, options?.settingsOverride)
            : closeResidualSliceIslands(
                plan,
                residualIslands,
                modelId,
                mesh,
                options?.settingsOverride,
            );
        plan = closed.plan;
        totalClosed += closed.placed;
        lastUnresolved = closed.unresolved;
        console.log(
            LOG_PREFIX,
            `Slice verify pass ${pass}: ${residualIslands.length} residual detached island(s) → `
            + `closed ${closed.placed} (${closed.unresolved.length} unresolved)`,
        );
        if (closed.placed === 0) break;
    }
    options?.onProgress?.(autoPlaceProgress('Verifying slice islands', maxPasses, maxPasses));

    const finalPlan = passes > 0
        ? withSliceVerificationReport(plan, {
            passes,
            residualCount: lastResidualCount,
            closedCount: totalClosed,
            unresolvedCount: lastUnresolved.length,
        })
        : plan;

    return {
        plan: finalPlan,
        passes,
        residualCount: lastResidualCount,
        closedCount: totalClosed,
        unresolved: lastUnresolved,
    };
}
