import type { Vec3 } from '../types';
import type { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';
import {
    callNativeSyncRpc,
    canUseNativeRpc,
} from '../autoSupport/nativeRpcClient';
import type { EscapeJointSearchOptions, EscapeJointSearchResult } from './EscapeJointSearch';

const ESCAPE_JOINT_RESPONSE_BYTES = 4096;
const DEG_TO_RAD = Math.PI / 180;

interface NativeEscapeJointResponse {
    status: number;
    outcome?: string;
    joint?: [number, number, number] | null;
    leanFromVerticalDeg?: number;
    lateralMm?: number;
    directionIndex?: number | null;
    probes?: number;
    rootsChecks?: number;
    rootsSamples?: number;
    solveMs?: number;
}

function isOutcome(value: string | undefined): value is EscapeJointSearchResult['outcome'] {
    return value === 'found'
        || value === 'no-direction'
        || value === 'never-cleared'
        || value === 'probe-budget';
}

/**
 * Run the router's free escape-joint search in Rust when the worker has a
 * native precompute context and sync RPC bridge. Returns null whenever native
 * geometry is unavailable so the caller keeps its JS implementation.
 */
export function solveEscapeJointNative(
    sdf: SDFCache,
    socketPos: Vec3,
    rootTopZ: number,
    opts: EscapeJointSearchOptions,
): EscapeJointSearchResult | null {
    if (!opts.native || !canUseNativeRpc()) return null;
    const context = sdf.getNativeQueryContext();
    if (!context || !sdf.hasNativeDistanceGrid() || !sdf.hasColumnMap(opts.clearanceMm)) return null;

    const requestBytes = new TextEncoder().encode(JSON.stringify({
        cacheKey: context.cacheKey,
        socket: [socketPos.x, socketPos.y, socketPos.z],
        rootTopZ,
        clearanceMm: opts.clearanceMm,
        maxLateralMm: opts.maxLateralMm,
        stepMm: opts.stepMm,
        leanDeg: opts.leanFromVerticalDeg,
        sinLean: Math.sin(opts.leanFromVerticalDeg * DEG_TO_RAD),
        cosLean: Math.cos(opts.leanFromVerticalDeg * DEG_TO_RAD),
        minVerticalLegMm: opts.minVerticalLegMm,
        directions: opts.directions.map((direction) => [direction.x, direction.y]),
        roots: {
            diskHeightMm: opts.native.roots.diskHeightMm,
            coneHeightMm: opts.native.roots.coneHeightMm,
            rootsRadiusMm: opts.native.roots.rootsRadiusMm,
            shaftRadiusMm: opts.native.roots.shaftRadiusMm,
            safetyMm: opts.native.roots.safetyMm,
            perimeterSamples: opts.native.roots.perimeterSamples,
        },
    }));
    const responseBytes = callNativeSyncRpc(
        'auto_support_escape_joint_raw',
        requestBytes,
        ESCAPE_JOINT_RESPONSE_BYTES,
    );
    if (!responseBytes) return null;

    let response: NativeEscapeJointResponse;
    try {
        response = JSON.parse(new TextDecoder().decode(responseBytes)) as NativeEscapeJointResponse;
    } catch {
        return null;
    }
    if (response.status === 2) {
        sdf.invalidateNativeQueryContext(context.cacheKey);
        return null;
    }
    if (response.status !== 0) return null;
    const outcome = response.outcome;
    if (!isOutcome(outcome)) return null;
    const probes = Math.max(0, Math.trunc(response.probes ?? 0));
    const rootsChecks = Math.max(0, Math.trunc(response.rootsChecks ?? 0));
    const rootsSamples = Math.max(0, Math.trunc(response.rootsSamples ?? 0));

    if (outcome !== 'found') {
        return { joint: null, probes, outcome, rootsChecks, rootsSamples };
    }
    const joint = response.joint;
    if (!joint || joint.length !== 3 || !joint.every((value) => Number.isFinite(value))) {
        return null;
    }
    const leanFromVerticalDeg = response.leanFromVerticalDeg;
    const lateralMm = response.lateralMm;
    if (!Number.isFinite(leanFromVerticalDeg) || !Number.isFinite(lateralMm)) return null;
    const directionIndex = response.directionIndex;
    return {
        joint: {
            joint: { x: joint[0], y: joint[1], z: joint[2] },
            leanFromVerticalDeg: leanFromVerticalDeg as number,
            lateralMm: lateralMm as number,
            ...(typeof directionIndex === 'number' ? { directionIndex } : {}),
        },
        probes,
        outcome,
        rootsChecks,
        rootsSamples,
    };
}
