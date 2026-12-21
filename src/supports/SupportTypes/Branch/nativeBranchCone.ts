import type * as THREE from 'three';
import type { Vec3 } from '../../types';
import type { SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
import { getOrCreateCollisionSdf, isUniformPositiveScaleSdf } from '../../PlacementLogic/CollisionAvoidance';
import { callNativeSyncRpc, canUseNativeRpc } from '../../autoSupport/nativeRpcClient';
import { noteNativeBranchCone } from '../../autoSupport/nativeDiagnostics';

const BRANCH_CONE_RESPONSE_BYTES = 2048;
const BRANCH_CONE_CACHE_MAX = 512;
const branchConeResultCache = new Map<string, NativeBranchConeResult>();

export interface NativeBranchConeResult {
    normal: Vec3;
    socketPos: Vec3;
    lengthMm: number;
    diskLengthOverride?: number;
    rerouted: boolean;
    blocked: boolean;
}

interface NativeBranchConeWireResponse {
    status: number;
    outcome?: string;
    normal?: [number, number, number] | null;
    socketPos?: [number, number, number] | null;
    lengthMm?: number;
    diskLengthOverride?: number | null;
    rerouted?: boolean;
    blocked?: boolean;
    selected?: string;
    candidatesTested?: number;
    solveMs?: number;
}

function finiteVec3(value: unknown): Vec3 | null {
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [x, y, z] = value as number[];
    if (![x, y, z].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return { x, y, z };
}

/**
 * Run the auto-placement branch socket search (disk tips) in Rust over the
 * native precomputed SDF grid + BVH. Returns null to keep the JS path for
 * manual placement, edge safeguards, non-disk tips, or without native state.
 */
export function findBranchConeNative(
    mesh: THREE.Mesh | undefined,
    tipPos: Vec3,
    tipNormal: Vec3,
    effectiveConeAxis: Vec3,
    tipProfile: SupportTipProfile,
    options: { edgeSafeguards: boolean; manual: boolean },
): NativeBranchConeResult | null {
    if (!mesh || options.manual || options.edgeSafeguards) return null;
    if (tipProfile.type !== 'disk' || !canUseNativeRpc()) return null;
    const sdf = getOrCreateCollisionSdf(mesh);
    if (!sdf || !isUniformPositiveScaleSdf(sdf)) return null;
    const context = sdf.getNativeQueryContext();
    if (!context || !sdf.hasNativeDistanceGrid()) return null;

    let requestJson: string;
    try {
        requestJson = JSON.stringify({
            cacheKey: context.cacheKey,
            tipPos: [tipPos.x, tipPos.y, tipPos.z],
            tipNormal: [tipNormal.x, tipNormal.y, tipNormal.z],
            effectiveConeAxis: [effectiveConeAxis.x, effectiveConeAxis.y, effectiveConeAxis.z],
            tipProfile: {
                contactDiameterMm: tipProfile.contactDiameterMm,
                bodyDiameterMm: tipProfile.bodyDiameterMm,
                lengthMm: tipProfile.lengthMm,
                penetrationMm: tipProfile.penetrationMm,
                diskThicknessMm: tipProfile.diskThicknessMm,
                maxStandoffMm: tipProfile.maxStandoffMm,
                standoffAngleThreshold: tipProfile.standoffAngleThreshold,
            },
        });
    } catch {
        return null;
    }
    const cached = branchConeResultCache.get(requestJson);
    if (cached) {
        // Fresh vectors: builders may attach the cone normal object directly.
        return {
            ...cached,
            normal: { ...cached.normal },
            socketPos: { ...cached.socketPos },
        };
    }
    const requestBytes = new TextEncoder().encode(requestJson);
    const responseBytes = callNativeSyncRpc(
        'auto_support_branch_cone_raw',
        requestBytes,
        BRANCH_CONE_RESPONSE_BYTES,
    );
    if (!responseBytes) {
        noteNativeBranchCone(false);
        return null;
    }

    let response: NativeBranchConeWireResponse;
    try {
        response = JSON.parse(new TextDecoder().decode(responseBytes)) as NativeBranchConeWireResponse;
    } catch {
        return null;
    }
    if (response.status === 2) {
        sdf.invalidateNativeQueryContext(context.cacheKey);
        branchConeResultCache.clear();
        noteNativeBranchCone(false);
        return null;
    }
    if (response.status !== 0) {
        noteNativeBranchCone(false);
        return null;
    }
    const normal = finiteVec3(response.normal);
    const socketPos = finiteVec3(response.socketPos);
    if (!normal || !socketPos || typeof response.lengthMm !== 'number' || !Number.isFinite(response.lengthMm)) {
        noteNativeBranchCone(false);
        return null;
    }
    noteNativeBranchCone(true, typeof response.solveMs === 'number' ? response.solveMs : 0);
    const lengthMm = response.lengthMm;
    const diskLengthOverride = typeof response.diskLengthOverride === 'number'
        && Number.isFinite(response.diskLengthOverride)
        ? response.diskLengthOverride
        : undefined;
    const result: NativeBranchConeResult = {
        normal,
        socketPos,
        lengthMm,
        ...(diskLengthOverride !== undefined ? { diskLengthOverride } : {}),
        rerouted: response.rerouted === true,
        blocked: response.blocked === true,
    };
    if (branchConeResultCache.size >= BRANCH_CONE_CACHE_MAX) {
        const oldest = branchConeResultCache.keys().next().value;
        if (oldest !== undefined) branchConeResultCache.delete(oldest);
    }
    branchConeResultCache.set(requestJson, result);
    return {
        ...result,
        normal: { ...result.normal },
        socketPos: { ...result.socketPos },
    };
}
