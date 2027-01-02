/**
 * Worker-side native voxel-coverage query.
 *
 * The Rust precompute cache already holds the world-space mesh, its BVH and
 * the quantized SDF built at import/prepare time. Coverage asks the same
 * cached geometry instead of re-walking the JS BVH from the worker, and falls
 * back to the JS implementation whenever the bridge or cache is unavailable.
 */
import type * as THREE from 'three';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { callNativeSyncRpc } from './nativeRpcClient';
import { noteNativeCoverage } from './nativeDiagnostics';

const COVERAGE_MAGIC = 0x5643_5341; // "ASCV" little-endian
const COVERAGE_SHARED_BATCH_MAGIC = 0x5356_4341; // "ACVS" little-endian
const RESPONSE_HEADER_BYTES = 8;
const TEXT_ENCODER = new TextEncoder();

function align8(value: number): number {
    return (value + 7) & ~7;
}

function writeCoverageQuery(
    view: DataView,
    offset: number,
    region: DetectedIsland,
    radiusMm: number,
    zOffsetMm: number,
    needUncovered: boolean,
    needLongestSpan: boolean = false,
): number {
    const voxels = region.contactVoxels!;
    const count = voxels.count;
    view.setFloat32(offset, radiusMm, true); offset += 4;
    view.setFloat32(offset, zOffsetMm, true); offset += 4;
    view.setFloat32(offset, region.overhangAngleDeg ?? 0, true); offset += 4;
    view.setFloat32(offset, region.baseZ, true); offset += 4;
    view.setFloat32(offset, region.areaMm2 ?? 0, true); offset += 4;
    view.setUint32(offset, region.source === 'overhang' ? 1 : 0, true); offset += 4;
    view.setUint32(offset, (needUncovered ? 1 : 0) | (needLongestSpan ? 2 : 0), true); offset += 4;
    view.setUint32(offset, count, true); offset += 4;
    const xy = voxels.xy;
    for (let i = 0; i < count; i++) {
        view.setFloat32(offset, xy[i * 2], true); offset += 4;
        view.setFloat32(offset, xy[i * 2 + 1], true); offset += 4;
    }
    if (voxels.z) {
        view.setUint32(offset, 1, true); offset += 4;
        for (let i = 0; i < count; i++) {
            view.setFloat32(offset, voxels.z[i], true); offset += 4;
        }
    } else {
        view.setUint32(offset, 0, true); offset += 4;
    }
    return offset;
}

export interface NativeCoverageResult {
    coverage: number;
    uncoveredCells: Array<{ x: number; y: number; z?: number }>;
    longestSpan?: { cell: { x: number; y: number; z: number }; spanMm: number } | null;
}

function nativeQueryCacheKey(mesh: THREE.Mesh | undefined): string | null {
    if (!mesh || !hasWarmSDFCache(mesh)) return null;
    try {
        return getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey ?? null;
    } catch {
        return null;
    }
}

export function encodeNativeCoverageRequest(
    cacheKey: string,
    region: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    zOffsetMm: number,
    needUncovered: boolean,
): Uint8Array | null {
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return null;
    const count = voxels.count;
    const keyBytes = TEXT_ENCODER.encode(cacheKey);
    const keyEnd = align8(8 + keyBytes.byteLength);
    const tipsBytes = tips.length * 12;
    const queryBytes = 8 * 4 + count * 8 + 4 + (voxels.z ? count * 4 : 0);
    const request = new Uint8Array(keyEnd + 4 + tipsBytes + 4 + queryBytes);
    const view = new DataView(request.buffer);
    let offset = 0;
    view.setUint32(offset, COVERAGE_MAGIC, true); offset += 4;
    view.setUint32(offset, keyBytes.byteLength, true); offset += 4;
    request.set(keyBytes, offset);
    offset = keyEnd;
    view.setUint32(offset, tips.length, true); offset += 4;
    for (const tip of tips) {
        view.setFloat32(offset, tip.x, true); offset += 4;
        view.setFloat32(offset, tip.y, true); offset += 4;
        view.setFloat32(offset, tip.z, true); offset += 4;
    }
    view.setUint32(offset, 1, true); offset += 4; // one query
    offset = writeCoverageQuery(view, offset, region, radiusMm, zOffsetMm, needUncovered);
    return offset === request.byteLength ? request : null;
}

export function evaluateNativeRegionCoverage(
    mesh: THREE.Mesh | undefined,
    region: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    radiusMm: number,
    zOffsetMm: number,
    needUncovered: boolean,
): NativeCoverageResult | null {
    const cacheKey = nativeQueryCacheKey(mesh);
    if (!cacheKey) return null;
    const voxels = region.contactVoxels;
    if (!voxels || voxels.count === 0) return { coverage: 0, uncoveredCells: [] };
    const count = voxels.count;
    const request = encodeNativeCoverageRequest(
        cacheKey,
        region,
        tips,
        radiusMm,
        zOffsetMm,
        needUncovered,
    );
    if (!request) return null;

    const responseBytes = RESPONSE_HEADER_BYTES + 8 + (needUncovered ? count * 12 : 0);
    const startedAt = performance.now();
    const response = callNativeSyncRpc('auto_support_coverage_raw', request, responseBytes);
    noteNativeCoverage(Boolean(response), performance.now() - startedAt);
    if (!response || response.byteLength < RESPONSE_HEADER_BYTES) return null;
    const rv = new DataView(response.buffer, response.byteOffset, response.byteLength);
    const status = rv.getUint32(0, true);
    const resultCount = rv.getUint32(4, true);
    if (status !== 0 || resultCount < 1) return null;
    if (response.byteLength < RESPONSE_HEADER_BYTES + 8) return null;
    const coverage = rv.getFloat32(8, true);
    const uncoveredCount = rv.getUint32(12, true);
    const uncoveredCells: Array<{ x: number; y: number; z?: number }> = [];
    let cursor = 16;
    if (needUncovered) {
        if (cursor + uncoveredCount * 12 > response.byteLength) return null;
        for (let i = 0; i < uncoveredCount; i++) {
            const x = rv.getFloat32(cursor, true);
            const y = rv.getFloat32(cursor + 4, true);
            const z = rv.getFloat32(cursor + 8, true);
            cursor += 12;
            uncoveredCells.push(Number.isFinite(z) ? { x, y, z } : { x, y });
        }
    }
    return { coverage, uncoveredCells };
}

export interface NativeCoverageBatchRequest {
    region: DetectedIsland;
    tips: ReadonlyArray<{ x: number; y: number; z: number }>;
    radiusMm: number;
    zOffsetMm: number;
    needUncovered: boolean;
    needLongestSpan?: boolean;
}

/**
 * Evaluate many region coverage queries in one worker→native round trip.
 * Distinct tip arrays are deduplicated once per batch rather than repeated per region.
 */
export function evaluateNativeRegionCoverageBatch(
    mesh: THREE.Mesh | undefined,
    requests: ReadonlyArray<NativeCoverageBatchRequest>,
): NativeCoverageResult[] | null {
    if (!mesh || requests.length === 0) return null;
    const cacheKey = nativeQueryCacheKey(mesh);
    if (!cacheKey) return null;
    const keyBytes = TEXT_ENCODER.encode(cacheKey);
    const keyEnd = align8(8 + keyBytes.byteLength);

    const tipGroups: Array<ReadonlyArray<{ x: number; y: number; z: number }>> = [];
    const groupIndexByTips = new Map<ReadonlyArray<{ x: number; y: number; z: number }>, number>();
    const groupOfQuery: number[] = [];
    let groupBytes = 0;
    let queryBytes = 0;
    let totalVoxelsWithOutput = 0;
    let totalLongestSpanResults = 0;

    for (const request of requests) {
        const voxels = request.region.contactVoxels;
        if (!voxels || voxels.count === 0) return null;
        const count = voxels.count;
        if (request.needUncovered) totalVoxelsWithOutput += count;
        if (request.needLongestSpan) totalLongestSpanResults++;
        let groupIndex = groupIndexByTips.get(request.tips);
        if (groupIndex === undefined) {
            groupIndex = tipGroups.length;
            groupIndexByTips.set(request.tips, groupIndex);
            tipGroups.push(request.tips);
            groupBytes += 4 + request.tips.length * 12;
        }
        groupOfQuery.push(groupIndex);
        queryBytes += 4 + 8 * 4 + count * 8 + 4 + (voxels.z ? count * 4 : 0);
    }

    const requestBytes = new Uint8Array(keyEnd + 4 + groupBytes + 4 + queryBytes);
    const view = new DataView(requestBytes.buffer);
    let offset = 0;
    view.setUint32(offset, COVERAGE_SHARED_BATCH_MAGIC, true); offset += 4;
    view.setUint32(offset, keyBytes.byteLength, true); offset += 4;
    requestBytes.set(keyBytes, offset);
    offset = keyEnd;
    view.setUint32(offset, tipGroups.length, true); offset += 4;
    for (const group of tipGroups) {
        view.setUint32(offset, group.length, true); offset += 4;
        for (const tip of group) {
            view.setFloat32(offset, tip.x, true); offset += 4;
            view.setFloat32(offset, tip.y, true); offset += 4;
            view.setFloat32(offset, tip.z, true); offset += 4;
        }
    }
    view.setUint32(offset, requests.length, true); offset += 4;
    for (let i = 0; i < requests.length; i++) {
        const request = requests[i];
        view.setUint32(offset, groupOfQuery[i], true); offset += 4;
        offset = writeCoverageQuery(
            view,
            offset,
            request.region,
            request.radiusMm,
            request.zOffsetMm,
            request.needUncovered,
            Boolean(request.needLongestSpan),
        );
    }
    const responseBytes = RESPONSE_HEADER_BYTES + requests.length * 8 + totalVoxelsWithOutput * 12 + totalLongestSpanResults * 16;
    const startedAt = performance.now();
    const response = callNativeSyncRpc('auto_support_coverage_raw', requestBytes, responseBytes);
    noteNativeCoverage(Boolean(response), performance.now() - startedAt, true);
    if (!response || response.byteLength < RESPONSE_HEADER_BYTES) return null;
    const rv = new DataView(response.buffer, response.byteOffset, response.byteLength);
    const status = rv.getUint32(0, true);
    const resultCount = rv.getUint32(4, true);
    if (status !== 0 || resultCount !== requests.length) return null;
    const out: NativeCoverageResult[] = [];
    let cursor = RESPONSE_HEADER_BYTES;
    for (let i = 0; i < resultCount; i++) {
        if (cursor + 8 > response.byteLength) return null;
        const coverage = rv.getFloat32(cursor, true); cursor += 4;
        const uncoveredCount = rv.getUint32(cursor, true); cursor += 4;
        const uncoveredCells: Array<{ x: number; y: number; z?: number }> = [];
        if (cursor + uncoveredCount * 12 > response.byteLength) return null;
        for (let j = 0; j < uncoveredCount; j++) {
            const x = rv.getFloat32(cursor, true); cursor += 4;
            const y = rv.getFloat32(cursor, true); cursor += 4;
            const z = rv.getFloat32(cursor, true); cursor += 4;
            uncoveredCells.push(Number.isFinite(z) ? { x, y, z } : { x, y });
        }
        let longestSpan: { cell: { x: number; y: number; z: number }; spanMm: number } | null | undefined;
        if (requests[i].needLongestSpan) {
            if (cursor + 16 > response.byteLength) return null;
            const spanMm = rv.getFloat32(cursor, true); cursor += 4;
            const sx = rv.getFloat32(cursor, true); cursor += 4;
            const sy = rv.getFloat32(cursor, true); cursor += 4;
            const sz = rv.getFloat32(cursor, true); cursor += 4;
            longestSpan = spanMm >= 0
                ? { cell: { x: sx, y: sy, z: sz }, spanMm }
                : null;
        }
        out.push({
            coverage,
            uncoveredCells,
            ...(longestSpan !== undefined ? { longestSpan } : {}),
        });
    }
    return out;
}
