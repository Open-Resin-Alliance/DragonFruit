import * as THREE from 'three';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { buildScopedSupportGeometryGroup } from '@/features/export/logic/supportExportReconstruction';
import { putNativeSoup, dropNativeMeshes } from '@/utils/nativeMeshStore';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { ensureCachedWorldMesh, recordNativeMeshUsage, runWithCachedNativeMesh } from '@/utils/nativeMeshCache';
import {
    appendGeometryWorldTriangles,
    buildWorldMeshTriangleSoup,
    geometryTriangleCount,
    triangleSoupBounds,
    worldMeshKey,
    type TriangleSoupBounds,
} from '@/utils/modelTriangleSoup';
import type { SupportState } from '../types';
import { closeResidualSliceIslands, forestReportSnapshotSummary } from './autoPlace';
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

export interface SliceRasterGrid {
    buildWidthMm: number;
    buildDepthMm: number;
    sourceWidthPx: number;
    sourceHeightPx: number;
}

export interface SliceVerificationOptions {
    layerHeightMm?: number;
    pxMm?: number;
    /** Active printer raster layout; aligns verification pixel centers with production. */
    rasterGrid?: SliceRasterGrid;
    supportBufferMm?: number;
    maxPasses?: number;
    settingsOverride?: Partial<AutoSupportSettings>;
}

export interface SliceVerificationGrid {
    pxMm: number;
    /** Global grid origin passed to the scanner (scanner center = origin + (i + 0.5) * px). */
    originXMm?: number;
    /** GridRef.origin_z (world Y center = -(origin_z + (row + 0.5) * px)). */
    originZMm?: number;
    approximate: boolean;
}

/**
 * Resolve the verification crop grid. With active printer metadata the crop is
 * anchored to the production plate lattice (plate corner origin, resolution
 * spacing) so each scanner cell matches a printer pixel center. A square
 * scanner cannot represent anisotropic XY pixels; it uses the finer pitch and
 * marks the result approximate instead of claiming equivalence.
 */
export function resolveSliceVerificationGrid(
    soupOrBounds: Float32Array | TriangleSoupBounds,
    requestedPxMm?: number,
    rasterGrid?: SliceRasterGrid,
): SliceVerificationGrid {
    const fallbackPx = Math.max(0.02, requestedPxMm ?? 0.05);
    if (!rasterGrid
        || !(rasterGrid.buildWidthMm > 0)
        || !(rasterGrid.buildDepthMm > 0)
        || !(rasterGrid.sourceWidthPx > 1)
        || !(rasterGrid.sourceHeightPx > 1)) {
        return { pxMm: fallbackPx, approximate: true };
    }
    const bounds = soupOrBounds instanceof Float32Array
        ? triangleSoupBounds(soupOrBounds)
        : soupOrBounds;
    if (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.minY)) {
        return { pxMm: fallbackPx, approximate: true };
    }
    const resX = Math.max(1, Math.round(rasterGrid.sourceWidthPx));
    const resY = Math.max(1, Math.round(rasterGrid.sourceHeightPx));
    // The production raster projects plate corners onto pixel indices 0..res-1.
    const pxX = rasterGrid.buildWidthMm / Math.max(1, resX - 1);
    const pxY = rasterGrid.buildDepthMm / Math.max(1, resY - 1);
    if (!(pxX > 0) || !(pxY > 0) || !Number.isFinite(pxX) || !Number.isFinite(pxY)) {
        return { pxMm: fallbackPx, approximate: true };
    }
    const isotropic = Math.abs(pxX - pxY) <= Math.max(pxX, pxY) * 1e-6;
    const pxMm = isotropic ? (pxX + pxY) / 2 : Math.min(pxX, pxY);
    const halfW = rasterGrid.buildWidthMm / 2;
    const halfD = rasterGrid.buildDepthMm / 2;
    const colStart = Math.floor((bounds.minX + halfW) / pxMm) - 1;
    const rowStart = Math.floor((halfD - bounds.maxY) / pxMm) - 1;
    return {
        pxMm,
        originXMm: -halfW + colStart * pxMm,
        // GridRef.origin_z stores -top_world_y for the row grid.
        originZMm: -halfD + rowStart * pxMm,
        approximate: !isotropic,
    };
}

export interface SliceVerificationBreakdown {
    scanMs: number;
    closeMs: number;
    scans: number;
    closures: number;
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

let lastVerificationBreakdown: SliceVerificationBreakdown | undefined;

/** Timing split for the verification call just completed (diagnostics only). */
export function consumeSliceVerificationBreakdown(): SliceVerificationBreakdown | undefined {
    const breakdown = lastVerificationBreakdown;
    lastVerificationBreakdown = undefined;
    return breakdown;
}

export { buildWorldMeshTriangleSoup } from '@/utils/modelTriangleSoup';

/**
 * Flatten a model's authored/generated supports into a world-space triangle soup
 * using the export geometry builder (shafts, joints, roots, contact cones, kickstands).
 */
export function buildSupportTriangleSoup(state: SupportState, modelId: string): Float32Array {
    const group = buildScopedSupportGeometryGroup(state, [modelId]);
    const meshes: THREE.Mesh[] = [];
    const geometriesToDispose = new Set<THREE.BufferGeometry>();

    try {
        group.updateMatrixWorld(true);
        group.traverse((obj) => {
            if (obj instanceof THREE.Mesh && obj.geometry) {
                geometriesToDispose.add(obj.geometry);
                meshes.push(obj);
            }
        });
        let triangles = 0;
        for (const mesh of meshes) triangles += geometryTriangleCount(mesh.geometry as THREE.BufferGeometry);
        const out = new Float32Array(triangles * 9);
        let offset = 0;
        for (const mesh of meshes) {
            offset = appendGeometryWorldTriangles(mesh.geometry as THREE.BufferGeometry, mesh.matrixWorld, out, offset);
        }
        return out;
    } finally {
        for (const geometry of geometriesToDispose) {
            geometry.dispose();
        }
    }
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
    support?: SupportState,
): AutoSupportPlan['analytics'] {
    if (!analytics.forestReport) return analytics;
    const counts = support && analytics.forestReport.modelId !== undefined
        ? forestReportSnapshotSummary(support, analytics.forestReport.modelId)
        : {};
    return {
        ...analytics,
        forestReport: {
            ...analytics.forestReport,
            ...counts,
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
        ? attachSliceVerification(plan.result.analytics, summary, plan.support)
        : undefined;
    return {
        ...plan,
        analytics: attachSliceVerification(plan.analytics, summary, plan.support),
        result: resultAnalytics
            ? { ...plan.result, analytics: resultAnalytics }
            : plan.result,
    };
}

async function scanSliceResiduals(
    core: TauriCoreModule,
    modelMeshId: string,
    support: SupportState,
    modelId: string,
    layerHeightMm: number,
    grid: SliceVerificationGrid,
    supportBufferMm: number | undefined,
): Promise<NativeResidualVoxelIsland[]> {
    const supportSoup = buildSupportTriangleSoup(support, modelId);
    let supportMeshId: string | null = null;
    try {
        if (supportSoup.length >= 9) {
            supportMeshId = await putNativeSoup(core, supportSoup);
            recordNativeMeshUsage('verificationSupports', 'upload');
        }
        return await core.invoke<NativeResidualVoxelIsland[]>(
            'verify_supports_slice_islands_reusable',
            {
                modelMeshId,
                supportMeshId,
                layerHeightMm,
                pxMm: grid.pxMm,
                supportBufferMm: supportBufferMm ?? null,
                ...(grid.originXMm !== undefined && grid.originZMm !== undefined
                    ? { gridOriginXMm: grid.originXMm, gridOriginZMm: grid.originZMm }
                    : {}),
            },
        );
    } finally {
        if (supportMeshId !== null) {
            await dropNativeMeshes(core, [supportMeshId]).catch(() => undefined);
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
    const breakdown: SliceVerificationBreakdown = {
        scanMs: 0,
        closeMs: 0,
        scans: 0,
        closures: 0,
    };
    lastVerificationBreakdown = breakdown;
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
    const maxPasses = Math.max(1, options?.maxPasses ?? 2);
    if (geometryTriangleCount(mesh.geometry as THREE.BufferGeometry) === 0) {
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
    // Uploading and measuring the model soup now yields bounds shared across
    // every pass; the native store keeps it for cached scans and precompute.
    const cachedModel = await ensureCachedWorldMesh(core, modelId, mesh, 'verification');
    const modelKey = worldMeshKey(modelId, mesh);
    const verificationGrid = resolveSliceVerificationGrid(cachedModel.bounds, options?.pxMm, options?.rasterGrid);
    const scanResidualsOnCachedModel = (
        support: SupportState,
    ) => runWithCachedNativeMesh(
        core,
        modelKey,
        () => buildWorldMeshTriangleSoup(mesh),
        (modelMeshId) => scanSliceResiduals(
            core,
            modelMeshId,
            support,
            modelId,
            layerHeightMm,
            verificationGrid,
            supportBufferMm,
        ),
        'verification',
    );

    let plan = initialPlan;
    let passes = 0;
    let totalClosed = 0;
    let residualCount = 0;
    let unresolved: DetectedIsland[] = [];
    let verified = false;

    {
    for (let pass = 0; pass < maxPasses; pass++) {
        const scanStartedAt = performance.now();
        const residualsRaw = await scanResidualsOnCachedModel(plan.support);
        breakdown.scanMs += performance.now() - scanStartedAt;
        breakdown.scans++;
        passes++;
        residualCount = residualsRaw.length;
        if (residualsRaw.length === 0) {
            unresolved = [];
            verified = true;
            break;
        }

        const residualIslands = residualsRaw.map(mapResidualToDetectedIsland);
        unresolved = residualIslands;
        const closeStartedAt = performance.now();
        const closed = closeResidualSliceIslands(
            plan,
            residualIslands,
            modelId,
            mesh,
            options?.settingsOverride,
        );
        breakdown.closeMs += performance.now() - closeStartedAt;
        breakdown.closures++;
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
                const finalScanStartedAt = performance.now();
                const finalRaw = await scanResidualsOnCachedModel(plan.support);
                breakdown.scanMs += performance.now() - finalScanStartedAt;
                breakdown.scans++;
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
    }

    const summary = passes > 0
        ? {
            verified,
            passes,
            residualCount,
            closedCount: totalClosed,
            unresolvedCount: unresolved.length,
            layerHeightMm,
            pxMm: verificationGrid.pxMm,
            approximateSampling: verificationGrid.approximate,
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
