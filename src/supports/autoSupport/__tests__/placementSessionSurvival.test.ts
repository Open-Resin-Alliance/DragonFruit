import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { resetKickstandsInState, resetStore } from '../../state';
import { computeAutoSupportPlan } from '../autoPlace';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';

initializeBVH();

const MODEL_ID = 'session-survival-model';
const CACHE_KEY = 'session-survival-key';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SINGLE_ITEM_OPS: Record<string, true> = {
    find_merge_host_full: true,
    find_merge_host: true,
    build_merge_member: true,
    check_trunk_blocked: true,
    check_grid_trunk_collision: true,
    generate_contact_perturbations: true,
    check_contact_blocked: true,
    check_unresolved_tip: true,
    compute_thin_wall_probe: true,
    build_branch: true,
    extract_leaf_cap_anchor: true,
    select_grid_attachment: true,
    try_build_grid_leaf: true,
    build_leaf: true,
    check_surface_contact: true,
    check_cone_frustum: true,
    build_trunk: true,
};

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
});

function ok(value: Record<string, unknown>): Uint8Array {
    return encoder.encode(JSON.stringify(value));
}

test('autoPlace keeps its placement session after a merge-miss when single-item ops are disabled', () => {
    resetStore();
    resetKickstandsInState();
    const geometry = new THREE.BoxGeometry(20, 20, 2).toNonIndexed();
    geometry.deleteAttribute('uv');
    geometry.translate(0, 0, 11);
    geometry.computeVertexNormals();
    (geometry as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh).installNativeQueryContext(CACHE_KEY);

    const islandAt = (id: string, x: number, y: number): DetectedIsland => ({
        id,
        source: 'overhang',
        contact: new THREE.Vector3(x, y, 10),
        baseZ: 10,
        maxZ: 10,
        areaMm2: 3,
        overhangAngleDeg: 10,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        prominenceMm: 0.5,
        maxCantileverStandoffMm: 2.5,
        coreBackedFraction: 0.05,
        contactVoxels: footprintFromPoints([
            { x: x - 0.5, y, z: 10 },
            { x, y, z: 10 },
            { x: x + 0.5, y, z: 10 },
        ]),
    });
    const islands = [
        islandAt('o-1', -2, -2),
        islandAt('o-2', 2, -2),
        islandAt('o-3', -2, 2),
        islandAt('o-4', 2, 2),
    ];

    const allOps: string[] = [];
    const sessionOps: string[] = [];
    let sessionVersion = 0;

    setNativeSolverEnabled(true);
    setNativeRpcTransport((command, requestBytes) => {
        if (command !== 'auto_support_placement_session_raw') return null;
        const body = JSON.parse(decoder.decode(requestBytes)) as Record<string, unknown>;
        const op = typeof body.op === 'string' ? body.op : '';
        allOps.push(op);
        if (op === 'preflight_place_candidates_batch') {
            const candidates = Array.isArray(body.candidates) ? body.candidates as Array<Record<string, unknown>> : [];
            return ok({
                status: 0,
                results: candidates.map((entry) => {
                    const candidate = entry.candidate as { tipPos?: number[]; tipNormal?: number[] } | undefined;
                    return {
                        tipPos: candidate?.tipPos ?? [0, 0, 0],
                        tipNormal: candidate?.tipNormal ?? [0, 0, -1],
                        hit: true,
                        preResolved: false,
                        keepDiscreteAnchor: false,
                        capApplied: false,
                        blockedContact: false,
                        unresolvedInsideMesh: false,
                    };
                }),
            });
        }
        if (op === 'preflight_place_candidate') {
            // Disabled by the single-item quarantine; reaching this is a regression.
            return ok({ status: 2, error: 'single-item preflight must not be called' });
        }
        sessionOps.push(op);
        const delta = { version: sessionVersion, ops: [] };
        switch (op) {
            case 'create':
                sessionVersion = typeof body.version === 'number' ? body.version : 0;
                return ok({ status: 0, sessionId: 1, version: sessionVersion });
            case 'sync':
                if (body.fromVersion !== sessionVersion) {
                    return ok({ status: 1, error: 'version mismatch' });
                }
                if (typeof body.toVersion === 'number') sessionVersion = body.toVersion;
                return ok({ status: 0, version: sessionVersion });
            case 'reset_draft':
                if (typeof body.version === 'number') sessionVersion = body.version;
                return ok({ status: 0, version: sessionVersion });
            case 'destroy':
                return ok({ status: 0 });
            case 'fan_place_batch': {
                const jobs = Array.isArray(body.jobs) ? body.jobs : [];
                return ok({
                    status: 0,
                    version: sessionVersion,
                    results: jobs.map(() => ({ ok: false, reason: 'noHost' })),
                    delta,
                });
            }
            case 'root_merge':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    merged: 0,
                    mergedTrunkIds: [],
                    refusals: {},
                    delta,
                });
            case 'rehost_long_leaves':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    rehostedCount: 0,
                    replacements: [],
                    delta,
                });
            case 'resolve_cross_orphans':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    resolved: [],
                    needStandalone: [],
                    delta,
                });
            case 'consolidate_trunks':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    converted: [],
                    failed: [],
                    refusals: {},
                    delta,
                });
            case 'build_auto_braced_snapshot':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    generatedBraceCount: 0,
                    removedBraceCount: 0,
                    skippedSupportCount: 0,
                    changed: false,
                    autoBraceStatus: 'complete',
                    delta,
                });
            case 'add_stress_braces':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    added: 0,
                    skipped: 0,
                    changed: false,
                    reasons: {},
                    bracedEntityIds: [],
                    delta,
                });
            case 'validate_and_cull_orphans':
                return ok({
                    status: 0,
                    version: sessionVersion,
                    orphans: [],
                    delta,
                });
            case 'check_host_shafts_blocked':
                return ok({ status: 0, blockedIds: [] });
            default:
                return ok({ status: 2, error: `unsupported test op '${op}'` });
        }
    }, { singleItemOps: false });

    try {
        const plan = computeAutoSupportPlan(
            islands,
            MODEL_ID,
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                supportAllIslands: true,
            },
            undefined,
            mesh,
        );
        assert.ok(plan, 'plan generated');
        assert.equal(allOps.includes('preflight_place_candidate'), false);
        const leakedSingle = allOps.filter((op) => SINGLE_ITEM_OPS[op] === true);
        assert.deepEqual(leakedSingle, [], 'single-item session ops must not reach the transport');
        assert.equal(
            sessionOps.filter((op) => op === 'create').length,
            1,
            `session should be created once: ${sessionOps.join(' -> ')}`,
        );
        assert.equal(
            sessionOps.filter((op) => op === 'destroy').length,
            1,
            `only final cleanup should destroy the session: ${sessionOps.join(' -> ')}`,
        );
        assert.equal(
            sessionOps[sessionOps.length - 1],
            'destroy',
            `session must survive through placement and teardown last: ${sessionOps.join(' -> ')}`,
        );
        assert.ok(
            sessionOps.filter((op) => op === 'fan_place_batch').length >= 2,
            `bulk fan batches must continue after a merge miss: ${sessionOps.join(' -> ')}`,
        );
        assert.ok(
            sessionOps.includes('root_merge') && sessionOps.includes('validate_and_cull_orphans'),
            `later bulk phases must still reach the surviving session: ${sessionOps.join(' -> ')}`,
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        geometry.dispose();
    }
});
