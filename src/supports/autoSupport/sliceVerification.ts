import * as THREE from 'three';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { buildScopedSupportGeometryGroup } from '@/features/export/logic/supportExportReconstruction';
import { putNativeSoup, dropNativeMeshes } from '@/utils/nativeMeshStore';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import type { SupportState } from '../types';
import { closeResidualSliceIslands } from './autoPlace';
import type { AutoSupportSettings } from './settings';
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
}

export interface SliceVerificationOutcome {
    plan: AutoSupportPlan;
    /** Number of scanner passes, including the final read-only scan. */
    passes: number;
    /** Residual detached starts from the last scan (the final geometry when `verified`). */
    residualCount: number;
    closedCount: number;
    /** Residual detached starts from the last scan, not placement leftovers. */
    unresolved: DetectedIsland[];
    /** True when the reported residuals were measured on the final geometry. */
    verified: boolean;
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
        areaMm2: Math.max(0.01, raw.areaMm2 ?? 0.01),
        peakAreaMm2: raw.peakAreaMm2 ?? raw.areaMm2 ?? 0.01,
        layerSpan: raw.layerSpan,
    };
}

function attachSliceVerification(
    analytics: AutoSupportPlan['analytics'],
    summary: NonNullable<ForestReport['sliceVerification']>,
): AutoSupportPlan['analytics'] {
    if (!analytics.forestReport) return analytics;
    return {
        ...analytics,
        forestReport: {
            ...analytics.forestReport,
            sliceVerification: summary,
        },
    };
}

const UNVERIFIED_SUMMARY: NonNullable<ForestReport['sliceVerification']> = {
    verified: false,
    passes: 0,
    residualCount: 0,
    closedCount: 0,
    unresolvedCount: 0,
};

export function withSliceVerificationReport(
    plan: AutoSupportPlan,
    summary: NonNullable<ForestReport['sliceVerification']>,
): AutoSupportPlan {
    const resultAnalytics = plan.result.analytics
        ? attachSliceVerification(plan.result.analytics, summary)
        : undefined;
    return {
        ...plan,
        analytics: attachSliceVerification(plan.analytics, summary),
        result: resultAnalytics
            ? { ...plan.result, analytics: resultAnalytics }
            : plan.result,
    };
}

async function scanSliceResiduals(
    core: TauriCoreModule,
    modelSoup: Float32Array,
    support: SupportState,
    modelId: string,
    layerHeightMm: number,
    pxMm: number,
    supportBufferMm: number | undefined,
): Promise<NativeResidualVoxelIsland[]> {
    const supportSoup = buildSupportTriangleSoup(support, modelId);
    let modelMeshId: string | null = null;
    let supportMeshId: string | null = null;
    try {
        modelMeshId = await putNativeSoup(core, modelSoup);
        if (supportSoup.length >= 9) {
            supportMeshId = await putNativeSoup(core, supportSoup);
        }
        return await core.invoke<NativeResidualVoxelIsland[]>(
            'verify_supports_slice_islands',
            {
                modelMeshId,
                supportMeshId,
                layerHeightMm,
                pxMm,
                supportBufferMm: supportBufferMm ?? null,
            },
        );
    } finally {
        const toDrop = [modelMeshId, supportMeshId].filter((id): id is string => id !== null);
        if (toDrop.length > 0) {
            await dropNativeMeshes(core, toDrop).catch(() => undefined);
        }
    }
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
        return {
            plan: withSliceVerificationReport(initialPlan, UNVERIFIED_SUMMARY),
            passes: 0,
            residualCount: 0,
            closedCount: 0,
            unresolved: [],
            verified: false,
        };
    }

    const layerHeightMm = Math.max(0.01, options?.layerHeightMm ?? 0.05);
    const pxMm = Math.max(0.02, options?.pxMm ?? 0.05);
    const maxPasses = Math.max(1, options?.maxPasses ?? 2);
    const modelSoup = buildWorldMeshTriangleSoup(mesh);
    if (modelSoup.length === 0) {
        return {
            plan: withSliceVerificationReport(initialPlan, UNVERIFIED_SUMMARY),
            passes: 0,
            residualCount: 0,
            closedCount: 0,
            unresolved: [],
            verified: false,
        };
    }
    const supportBufferMm = options?.supportBufferMm;

    let plan = initialPlan;
    let passes = 0;
    let totalClosed = 0;
    let residualCount = 0;
    let unresolved: DetectedIsland[] = [];
    let verified = false;

    for (let pass = 0; pass < maxPasses; pass++) {
        const residualsRaw = await scanSliceResiduals(
            core,
            modelSoup,
            plan.support,
            modelId,
            layerHeightMm,
            pxMm,
            supportBufferMm,
        );
        passes++;
        residualCount = residualsRaw.length;
        if (residualsRaw.length === 0) {
            unresolved = [];
            verified = true;
            break;
        }

        const residualIslands = residualsRaw.map(mapResidualToDetectedIsland);
        unresolved = residualIslands;
        const closed = closeResidualSliceIslands(
            plan,
            residualIslands,
            modelId,
            mesh,
            options?.settingsOverride,
        );
        totalClosed += closed.placed;
        console.log(
            LOG_PREFIX,
            `Slice verify pass ${pass}: ${residualIslands.length} residual detached island(s) → `
            + `closed ${closed.placed} (${closed.unresolved.length} unresolved)`,
        );
        if (closed.placed === 0) {
            // The geometry did not change after this scan, so its residuals stand.
            verified = true;
            break;
        }
        plan = closed.plan;

        // A repair changed the geometry, so the next pass re-measures it. On the
        // last allowed pass, run one read-only scan instead of trusting placement.
        if (pass === maxPasses - 1) {
            try {
                const finalRaw = await scanSliceResiduals(
                    core,
                    modelSoup,
                    plan.support,
                    modelId,
                    layerHeightMm,
                    pxMm,
                    supportBufferMm,
                );
                passes++;
                residualCount = finalRaw.length;
                unresolved = finalRaw.map(mapResidualToDetectedIsland);
                verified = true;
            } catch (error) {
                // The last scan's residuals are kept for context, but `verified`
                // says they were not measured on the repaired geometry.
                verified = false;
                console.warn(
                    LOG_PREFIX,
                    'Final slice verification scan failed; remaining islands are not verified.',
                    error,
                );
            }
        }
    }

    const summary = passes > 0
        ? {
            verified,
            passes,
            residualCount,
            closedCount: totalClosed,
            unresolvedCount: unresolved.length,
            layerHeightMm,
            pxMm,
        }
        : undefined;
    const finalPlan = summary
        ? withSliceVerificationReport(plan, summary)
        : plan;

    return {
        plan: finalPlan,
        passes,
        residualCount,
        closedCount: totalClosed,
        unresolved,
        verified,
    };
}
