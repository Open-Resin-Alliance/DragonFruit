import type * as THREE from 'three';
import type { SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import type { Vec3 } from '../types';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { callNativeSyncRpc, canUseNativeRpc } from './nativeRpcClient';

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
const RESPONSE_HEADER_BYTES = 8;
const RESPONSE_ITEM_BYTES = 120;
const QUERY_BYTES = 16 * 8 + 8;
const TEXT_ENCODER = new TextEncoder();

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
    if (args.edgeSafeguards || !args.mesh || !canUseNativeRpc()) return null;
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
