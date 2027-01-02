import type * as THREE from 'three';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';
import type { SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import type { Vec3 } from '../types';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { callNativeSyncRpc, canUseNativeRpc, isSingleItemNativeRpcEnabled } from './nativeRpcClient';

export interface NativeBranchConePlacementResult {
    pos: Vec3;
    normal: Vec3;
    surfaceNormal: Vec3;
    socketPos: Vec3;
    lengthMm: number;
    diskLengthOverride?: number;
    rerouted: boolean;
    blocked: boolean;
}

const BRANCH_CONE_MAGIC = 0x4342_5341; // "ASBC" little-endian
const BRANCH_CONE_BATCH_MAGIC = 0x4242_5341; // "ASBB" little-endian
const RESPONSE_HEADER_BYTES = 8;
const RESPONSE_ITEM_BYTES = 120;
const QUERY_BYTES = 16 * 8 + 8;
const TEXT_ENCODER = new TextEncoder();

export interface NativeBranchConeQuery {
    tipPos: Vec3;
    tipNormal: Vec3;
    effectiveConeAxis: Vec3;
    tipProfile: SupportTipProfile;
    manual: boolean;
}

function writeQuery(view: DataView, offset: number, q: NativeBranchConeQuery): number {
    view.setFloat64(offset, q.tipPos.x, true); offset += 8;
    view.setFloat64(offset, q.tipPos.y, true); offset += 8;
    view.setFloat64(offset, q.tipPos.z, true); offset += 8;
    view.setFloat64(offset, q.tipNormal.x, true); offset += 8;
    view.setFloat64(offset, q.tipNormal.y, true); offset += 8;
    view.setFloat64(offset, q.tipNormal.z, true); offset += 8;
    view.setFloat64(offset, q.effectiveConeAxis.x, true); offset += 8;
    view.setFloat64(offset, q.effectiveConeAxis.y, true); offset += 8;
    view.setFloat64(offset, q.effectiveConeAxis.z, true); offset += 8;
    view.setFloat64(offset, q.tipProfile.contactDiameterMm, true); offset += 8;
    view.setFloat64(offset, q.tipProfile.bodyDiameterMm, true); offset += 8;
    view.setFloat64(offset, q.tipProfile.lengthMm, true); offset += 8;
    view.setFloat64(offset, q.tipProfile.penetrationMm, true); offset += 8;
    const diskProfile = q.tipProfile.type === 'disk' ? q.tipProfile : null;
    view.setFloat64(offset, diskProfile ? (diskProfile.diskThicknessMm ?? 0.1) : 0.1, true); offset += 8;
    view.setFloat64(offset, diskProfile ? (diskProfile.maxStandoffMm ?? 1.5) : 1.5, true); offset += 8;
    view.setFloat64(offset, diskProfile ? (diskProfile.standoffAngleThreshold ?? (Math.PI / 4)) : (Math.PI / 4), true); offset += 8;
    view.setUint32(offset, q.manual ? 1 : 0, true); offset += 4;
    view.setUint32(offset, diskProfile ? 1 : 0, true); offset += 4;
    return offset;
}

function readResultItem(rv: DataView, cursor: number): NativeBranchConePlacementResult {
    const flags = rv.getUint32(cursor, true); cursor += 8;
    const pos: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const normal: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const surfaceNormal: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const socketPos: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const lengthMm = rv.getFloat64(cursor, true); cursor += 8;
    const diskLengthOverrideRaw = rv.getFloat64(cursor, true);

    return {
        pos,
        normal,
        surfaceNormal,
        socketPos,
        lengthMm,
        ...(flags & 4 ? { diskLengthOverride: diskLengthOverrideRaw } : {}),
        rerouted: (flags & 1) !== 0,
        blocked: (flags & 2) !== 0,
    };
}

function encodeBranchConeBatchRequest(
    cacheKey: string,
    queries: ReadonlyArray<NativeBranchConeQuery>,
): { request: Uint8Array; expectedBytes: number } {
    const keyBytes = TEXT_ENCODER.encode(cacheKey);
    const keyEnd = align8(8 + keyBytes.byteLength);
    const headerEnd = align8(keyEnd + 4);
    const request = new Uint8Array(headerEnd + queries.length * QUERY_BYTES);
    const view = new DataView(request.buffer);

    view.setUint32(0, BRANCH_CONE_BATCH_MAGIC, true);
    view.setUint32(4, keyBytes.byteLength, true);
    request.set(keyBytes, 8);
    view.setUint32(keyEnd, queries.length, true);

    let offset = headerEnd;
    for (let i = 0; i < queries.length; i += 1) {
        offset = writeQuery(view, offset, queries[i]);
    }
    return {
        request,
        expectedBytes: RESPONSE_HEADER_BYTES + queries.length * RESPONSE_ITEM_BYTES,
    };
}

function decodeBranchConeBatchResponse(
    response: Uint8Array | null,
    expectedCount: number,
    expectedBytes: number,
): NativeBranchConePlacementResult[] | null {
    if (!response || response.byteLength < expectedBytes) {
        return null;
    }
    const rv = new DataView(response.buffer, response.byteOffset, response.byteLength);
    const status = rv.getUint32(0, true);
    const count = rv.getUint32(4, true);
    if (status !== 0 || count !== expectedCount) return null;

    const out: NativeBranchConePlacementResult[] = new Array(count);
    for (let i = 0; i < count; i += 1) {
        out[i] = readResultItem(rv, RESPONSE_HEADER_BYTES + i * RESPONSE_ITEM_BYTES);
    }
    return out;
}

export function solveNativeBranchConePlacementBatch(
    mesh: THREE.Mesh | undefined,
    queries: ReadonlyArray<NativeBranchConeQuery>,
): NativeBranchConePlacementResult[] | null {
    if (!mesh || queries.length === 0 || queries.length > 20_000 || !canUseNativeRpc()) return null;
    const cacheKey = nativeQueryCacheKey(mesh);
    if (!cacheKey) return null;

    const { request, expectedBytes } = encodeBranchConeBatchRequest(cacheKey, queries);
    const response = callNativeSyncRpc('auto_support_branch_cone_raw', request, expectedBytes);
    return decodeBranchConeBatchResponse(response, queries.length, expectedBytes);
}

/** Async main-thread batch solver used by slice-verification closure. */
export async function solveNativeBranchConePlacementBatchAsync(
    core: TauriCoreModule,
    mesh: THREE.Mesh | undefined,
    queries: ReadonlyArray<NativeBranchConeQuery>,
): Promise<NativeBranchConePlacementResult[] | null> {
    if (!mesh || queries.length === 0 || queries.length > 20_000) return null;
    const cacheKey = nativeQueryCacheKey(mesh);
    if (!cacheKey) return null;

    const { request, expectedBytes } = encodeBranchConeBatchRequest(cacheKey, queries);
    try {
        const raw = await core.invoke<ArrayBuffer | Uint8Array | number[]>(
            'auto_support_branch_cone_raw',
            request,
            { headers: { 'Content-Type': 'application/octet-stream' } },
        );
        const bytes = raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : raw instanceof Uint8Array
                ? raw
                : new Uint8Array(raw);
        return decodeBranchConeBatchResponse(bytes, queries.length, expectedBytes);
    } catch {
        return null;
    }
}

function align8(value: number): number {
    return (value + 7) & ~7;
}

function nativeQueryCacheKey(mesh: THREE.Mesh | undefined): string | null {
    if (!mesh || !hasWarmSDFCache(mesh)) return null;
    try {
        return getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey ?? null;
    } catch {
        return null;
    }
}

export function solveNativeBranchConePlacement(args: {
    tipPos: Vec3;
    tipNormal: Vec3;
    effectiveConeAxis: Vec3;
    tipProfile: SupportTipProfile;
    mesh?: THREE.Mesh;
    edgeSafeguards?: boolean;
    manual: boolean;
}): NativeBranchConePlacementResult | null {
    if (args.edgeSafeguards || !args.mesh || !canUseNativeRpc() || !isSingleItemNativeRpcEnabled()) return null;
    const cacheKey = nativeQueryCacheKey(args.mesh);
    if (!cacheKey) return null;

    const keyBytes = TEXT_ENCODER.encode(cacheKey);
    const keyEnd = align8(8 + keyBytes.byteLength);
    const request = new Uint8Array(keyEnd + QUERY_BYTES);
    const view = new DataView(request.buffer);

    let offset = 0;
    view.setUint32(offset, BRANCH_CONE_MAGIC, true); offset += 4;
    view.setUint32(offset, keyBytes.byteLength, true); offset += 4;
    request.set(keyBytes, offset);
    offset = keyEnd;

    view.setFloat64(offset, args.tipPos.x, true); offset += 8;
    view.setFloat64(offset, args.tipPos.y, true); offset += 8;
    view.setFloat64(offset, args.tipPos.z, true); offset += 8;
    view.setFloat64(offset, args.tipNormal.x, true); offset += 8;
    view.setFloat64(offset, args.tipNormal.y, true); offset += 8;
    view.setFloat64(offset, args.tipNormal.z, true); offset += 8;
    view.setFloat64(offset, args.effectiveConeAxis.x, true); offset += 8;
    view.setFloat64(offset, args.effectiveConeAxis.y, true); offset += 8;
    view.setFloat64(offset, args.effectiveConeAxis.z, true); offset += 8;
    view.setFloat64(offset, args.tipProfile.contactDiameterMm, true); offset += 8;
    view.setFloat64(offset, args.tipProfile.bodyDiameterMm, true); offset += 8;
    view.setFloat64(offset, args.tipProfile.lengthMm, true); offset += 8;
    view.setFloat64(offset, args.tipProfile.penetrationMm, true); offset += 8;
    const diskProfile = args.tipProfile.type === 'disk' ? args.tipProfile : null;
    view.setFloat64(offset, diskProfile ? (diskProfile.diskThicknessMm ?? 0.1) : 0.1, true); offset += 8;
    view.setFloat64(offset, diskProfile ? (diskProfile.maxStandoffMm ?? 1.5) : 1.5, true); offset += 8;
    view.setFloat64(offset, diskProfile ? (diskProfile.standoffAngleThreshold ?? (Math.PI / 4)) : (Math.PI / 4), true); offset += 8;
    view.setUint32(offset, args.manual ? 1 : 0, true); offset += 4;
    view.setUint32(offset, diskProfile ? 1 : 0, true);

    const response = callNativeSyncRpc(
        'auto_support_branch_cone_raw',
        request,
        RESPONSE_HEADER_BYTES + RESPONSE_ITEM_BYTES,
    );
    if (!response || response.byteLength < RESPONSE_HEADER_BYTES + RESPONSE_ITEM_BYTES) {
        return null;
    }

    const rv = new DataView(response.buffer, response.byteOffset, response.byteLength);
    const status = rv.getUint32(0, true);
    const count = rv.getUint32(4, true);
    if (status !== 0 || count < 1) return null;

    let cursor = RESPONSE_HEADER_BYTES;
    const flags = rv.getUint32(cursor, true); cursor += 8;
    const pos: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const normal: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const surfaceNormal: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const socketPos: Vec3 = {
        x: rv.getFloat64(cursor, true),
        y: rv.getFloat64(cursor + 8, true),
        z: rv.getFloat64(cursor + 16, true),
    };
    cursor += 24;
    const lengthMm = rv.getFloat64(cursor, true); cursor += 8;
    const diskLengthOverrideRaw = rv.getFloat64(cursor, true);

    return {
        pos,
        normal,
        surfaceNormal,
        socketPos,
        lengthMm,
        ...(flags & 4 ? { diskLengthOverride: diskLengthOverrideRaw } : {}),
        rerouted: (flags & 1) !== 0,
        blocked: (flags & 2) !== 0,
    };
}
