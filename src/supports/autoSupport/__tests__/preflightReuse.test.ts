import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { resetKickstandsInState, resetStore } from '../../state';
import type { Vec3 } from '../../types';
import { computeAutoSupportPlan, resolvePrefetchedCandidateTips } from '../autoPlace';
import {
    createNativePlacePreflightCache,
    preflightPlaceCandidateNative,
    preflightPlaceCandidatesNative,
} from '../nativePlacePreflight';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';
import { clearSupportBlockers, setSupportBlockedTriangles } from '../supportBlockers';
import type { AutoSupportSettings } from '../settings';
import type { CandidatePoint } from '../types';

initializeBVH();

const MODEL_ID = 'model-1';
const CACHE_KEY = 'preflight-reuse-key';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
    clearSupportBlockers(MODEL_ID);
});

function candidate(id: string, tipPos: Vec3, tipNormal: Vec3, extra?: Partial<CandidatePoint>): CandidatePoint {
    return {
        id,
        tipPos,
        tipNormal,
        modelId: MODEL_ID,
        source: 'voxel',
        islandAreaMm2: 2.5,
        zHeight: tipPos.z,
        priority: 0,
        ...extra,
    };
}

function makeMesh(): { mesh: THREE.Mesh; dispose: () => void } {
    const geometry = new THREE.BoxGeometry(4, 4, 0.4).toNonIndexed();
    geometry.translate(0, 0, 10.2);
    (geometry as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh).installNativeQueryContext(CACHE_KEY);
    return {
        mesh,
        dispose: () => {
            clearSDFCacheForMesh(mesh.uuid);
            geometry.dispose();
        },
    };
}

interface LoggedRequest {
    op?: string;
    candidate?: { tipPos?: number[]; tipNormal?: number[]; tipDiameterMm?: number; source?: string };
    candidates?: Array<{ candidate: { tipPos?: number[]; tipNormal?: number[]; tipDiameterMm?: number }; preResolved?: boolean }>;
    preResolved?: boolean;
    settings?: { blockedTriangleIndices?: number[] };
    synthesis?: { mode?: string; contactRadiusMm?: number };
}

function installTransport(
    respond: (request: LoggedRequest) => Record<string, unknown>,
): LoggedRequest[] {
    const requests: LoggedRequest[] = [];
    setNativeSolverEnabled(true);
    setNativeRpcTransport((command, requestBytes) => {
        assert.equal(command, 'auto_support_placement_session_raw');
        const request = JSON.parse(decoder.decode(requestBytes)) as LoggedRequest;
        requests.push(request);
        return encoder.encode(JSON.stringify(respond(request)));
    });
    return requests;
}

function resultFor(
    tipPos: Vec3,
    tipNormal: Vec3,
    overrides?: Record<string, unknown>,
): Record<string, unknown> {
    return {
        tipPos,
        tipNormal,
        hit: true,
        preResolved: false,
        keepDiscreteAnchor: false,
        capApplied: false,
        blockedContact: false,
        unresolvedInsideMesh: false,
        ...overrides,
    };
}

function batchResponse(request: LoggedRequest, resultForCandidate: (candidate: NonNullable<LoggedRequest['candidates']>[number]) => Record<string, unknown>): Record<string, unknown> {
    return {
        status: 0,
        results: (request.candidates ?? []).map(resultForCandidate),
    };
}

function placementInput(
    candidatePoint: CandidatePoint,
    autoSettings: Partial<AutoSupportSettings>,
    synthesisOptions: { mode: 'raw' | 'flat' | 'edge-bisector' | 'curved'; contactRadiusMm: number },
    preResolved: boolean,
) {
    return {
        modelId: candidatePoint.modelId,
        candidate: {
            tipPos: candidatePoint.tipPos,
            tipNormal: candidatePoint.tipNormal,
            source: candidatePoint.source,
            ...(candidatePoint.interior !== undefined ? { interior: candidatePoint.interior } : {}),
            ...(candidatePoint.gridPoint !== undefined ? { gridPoint: candidatePoint.gridPoint } : {}),
            ...(candidatePoint.tipDiameterMm !== undefined
                ? { tipDiameterMm: candidatePoint.tipDiameterMm }
                : {}),
        },
        preResolved,
        autoSettings,
        synthesisOptions,
    };
}

const AUTO_SETTINGS: Partial<AutoSupportSettings> = { sizeScale: 1 };
const SYNTHESIS = { mode: 'raw' as const, contactRadiusMm: 0.14 };

test('batch prefetch cache hit avoids a duplicate single preflight RPC and matches uncached behavior', () => {
    const { mesh, dispose } = makeMesh();
    try {
        setSupportBlockedTriangles(MODEL_ID, [0, 1]);
        const c1 = candidate('c1', { x: 1, y: 2, z: 10 }, { x: 0.5, y: 0, z: -0.866 });
        const c2 = candidate('c2', { x: -1, y: 2, z: 10 }, { x: -0.5, y: 0, z: -0.866 });
        const cache = createNativePlacePreflightCache();

        const expectedByTip = new Map<string, Record<string, unknown>>();
        expectedByTip.set('1,2,10', resultFor(
            { x: 1.1, y: 2.2, z: 9.5 },
            { x: 0, y: 0, z: -1 },
            { capApplied: true, tipDiameterMm: 0.22 },
        ));
        expectedByTip.set('-1,2,10', resultFor(
            { x: -1.1, y: 2.2, z: 9.5 },
            { x: 0, y: 0, z: -1 },
        ));

        const resultForPayload = (payload: { tipPos?: number[] }): Record<string, unknown> => {
            const tip = payload.tipPos ?? [];
            return expectedByTip.get(tip.join(',')) ?? resultFor({ x: 0, y: 0, z: 9.5 }, { x: 0, y: 0, z: -1 });
        };

        const requests = installTransport((request) => {
            if (request.op === 'preflight_place_candidates_batch') {
                return batchResponse(request, (entry) => resultForPayload(entry.candidate));
            }
            assert.equal(request.op, 'preflight_place_candidate');
            return {
                status: 0,
                result: resultForPayload(request.candidate ?? {}),
            };
        });

        const tips = resolvePrefetchedCandidateTips(
            [c1, c2],
            mesh,
            AUTO_SETTINGS,
            SYNTHESIS,
            undefined,
            cache,
        );
        assert.equal(requests.length, 1, 'prefetch sends one batch preflight RPC');
        assert.equal(requests[0].op, 'preflight_place_candidates_batch');
        assert.deepEqual(
            requests[0].settings?.blockedTriangleIndices,
            [0, 1],
            'batch prefetch carries the real blocker mask for placement-equivalent results',
        );
        assert.deepEqual(tips.get(c1)?.tipPos, { x: 1.1, y: 2.2, z: 9.5 });

        const input = placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false);
        const cachedResult = preflightPlaceCandidateNative(mesh, input, { cache, candidate: c1 });
        assert.ok(cachedResult);
        assert.equal(requests.length, 1, 'cache hit must not issue a single preflight RPC');
        assert.deepEqual(cachedResult, expectedByTip.get('1,2,10'));

        const uncachedResult = preflightPlaceCandidateNative(mesh, input);
        assert.ok(uncachedResult);
        assert.equal(requests.length, 2, 'uncached placement sends the single preflight RPC');
        assert.equal(requests[1].op, 'preflight_place_candidate');
        assert.deepEqual(cachedResult, uncachedResult, 'cached result matches the uncached single preflight');
    } finally {
        dispose();
    }
});

test('cache misses when preResolved, synthesis, candidate inputs, or blockers differ', () => {
    const { mesh, dispose } = makeMesh();
    try {
        const c1 = candidate('c1', { x: 1, y: 2, z: 10 }, { x: 0.5, y: 0, z: -0.866 });
        const cache = createNativePlacePreflightCache();
        const batchResult = resultFor({ x: 1.1, y: 2.2, z: 9.5 }, { x: 0, y: 0, z: -1 });
        const singleResult = resultFor({ x: 8, y: 8, z: 8 }, { x: 0, y: 0, z: -1 });

        const requests = installTransport((request) => {
            if (request.op === 'preflight_place_candidates_batch') {
                return batchResponse(request, () => batchResult);
            }
            assert.equal(request.op, 'preflight_place_candidate');
            return { status: 0, result: singleResult };
        });

        resolvePrefetchedCandidateTips(
            [c1],
            mesh,
            AUTO_SETTINGS,
            SYNTHESIS,
            undefined,
            cache,
        );
        assert.equal(requests.length, 1);

        // Baseline cache hit.
        const hit = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: c1 },
        );
        assert.deepEqual(hit, batchResult);
        assert.equal(requests.length, 1);

        // preResolved differs.
        const preResolvedMiss = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, true),
            { cache, candidate: c1 },
        );
        assert.deepEqual(preResolvedMiss, singleResult);
        assert.equal(requests.length, 2);
        assert.equal(requests[1].preResolved, true);

        // synthesis differs.
        const synthesisMiss = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, { mode: 'raw', contactRadiusMm: 0.2 }, false),
            { cache, candidate: c1 },
        );
        assert.deepEqual(synthesisMiss, singleResult);
        assert.equal(requests.length, 3);
        assert.equal(requests[2].synthesis?.contactRadiusMm, 0.2);

        // Candidate inputs differ on the same object.
        c1.tipDiameterMm = 0.4;
        const candidateMiss = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: c1 },
        );
        assert.deepEqual(candidateMiss, singleResult);
        assert.equal(requests.length, 4);
        assert.equal(requests[3].candidate?.tipDiameterMm, 0.4);

        // Live blocker mask changes after prefetch.
        setSupportBlockedTriangles(MODEL_ID, [5]);
        const blockerMiss = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: c1 },
        );
        assert.deepEqual(blockerMiss, singleResult);
        assert.equal(requests.length, 5);
        assert.deepEqual(requests[4].settings?.blockedTriangleIndices, [5]);
    } finally {
        dispose();
    }
});

test('replacement and perturbation candidate objects do not inherit cache hits', () => {
    const { mesh, dispose } = makeMesh();
    try {
        const c1 = candidate('c1', { x: 1, y: 2, z: 10 }, { x: 0.5, y: 0, z: -0.866 });
        const cache = createNativePlacePreflightCache();
        const batchResult = resultFor(
            { x: 1.1, y: 2.2, z: 9.5 },
            { x: 0, y: 0, z: -1 },
            { capApplied: true, tipDiameterMm: 0.22 },
        );
        const singleResult = resultFor({ x: 7, y: 7, z: 7 }, { x: 0, y: 0, z: -1 });

        const requests = installTransport((request) => {
            if (request.op === 'preflight_place_candidates_batch') {
                return batchResponse(request, () => batchResult);
            }
            assert.equal(request.op, 'preflight_place_candidate');
            return { status: 0, result: singleResult };
        });

        resolvePrefetchedCandidateTips(
            [c1],
            mesh,
            AUTO_SETTINGS,
            SYNTHESIS,
            undefined,
            cache,
        );
        assert.equal(requests.length, 1);

        // Cap replacement creates a new candidate object.
        const replaced: CandidatePoint = {
            ...c1,
            tipPos: batchResult.tipPos as Vec3,
            tipNormal: batchResult.tipNormal as Vec3,
            tipDiameterMm: 0.22,
        };
        const replacedResult = preflightPlaceCandidateNative(
            mesh,
            placementInput(replaced, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: replaced },
        );
        assert.deepEqual(replacedResult, singleResult, 'replacement candidate uses its own preflight');
        assert.equal(requests.length, 2);
        assert.deepEqual(requests[1].candidate?.tipPos, [1.1, 2.2, 9.5]);
        assert.equal(requests[1].candidate?.tipDiameterMm, 0.22);

        // Perturbation retry creates a pre-resolved candidate object.
        const perturbed: CandidatePoint = {
            ...c1,
            tipPos: { x: 2, y: 2, z: 9.8 },
            tipNormal: { x: 0, y: 0, z: -1 },
            preResolved: true,
        };
        const perturbedResult = preflightPlaceCandidateNative(
            mesh,
            placementInput(perturbed, AUTO_SETTINGS, SYNTHESIS, true),
            { cache, candidate: perturbed },
        );
        assert.deepEqual(perturbedResult, singleResult, 'perturbed candidate uses its own preflight');
        assert.equal(requests.length, 3);
        assert.equal(requests[2].preResolved, true);

        // The original object still reuses its batch result.
        const originalResult = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: c1 },
        );
        assert.deepEqual(originalResult, batchResult);
        assert.equal(requests.length, 3, 'replacement/retry candidates must not evict the original cache entry');
    } finally {
        dispose();
    }
});

test('cache miss falls back to the native single preflight and then JS when native fails', () => {
    const { mesh, dispose } = makeMesh();
    try {
        const c1 = candidate('c1', { x: 1, y: 2, z: 10 }, { x: 0.5, y: 0, z: -0.866 });
        const cache = createNativePlacePreflightCache();
        const batchResult = resultFor({ x: 1.1, y: 2.2, z: 9.5 }, { x: 0, y: 0, z: -1 });

        const requests = installTransport((request) => {
            if (request.op === 'preflight_place_candidates_batch') {
                return batchResponse(request, () => batchResult);
            }
            return { status: 1, error: 'single preflight failed' };
        });

        resolvePrefetchedCandidateTips(
            [c1],
            mesh,
            AUTO_SETTINGS,
            SYNTHESIS,
            undefined,
            cache,
        );
        assert.equal(requests.length, 1);

        // Mismatched inputs force the single RPC; its failure returns null so
        // placeOneCandidate keeps the JS fallback path.
        const fallback = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, true),
            { cache, candidate: c1 },
        );
        assert.equal(fallback, null);
        assert.equal(requests.length, 2);
        assert.equal(requests[1].op, 'preflight_place_candidate');

        // Native unavailable also returns null (JS fallback) even with a cached entry.
        setNativeSolverEnabled(false);
        const unavailable = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: c1 },
        );
        assert.equal(unavailable, null);
    } finally {
        dispose();
    }
});

test('computeAutoSupportPlan reuses its batch prefetch preflight for candidate placement', () => {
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
        islandAt('o-1', -6, -6),
        islandAt('o-2', 6, -6),
        islandAt('o-3', -6, 6),
        islandAt('o-4', 6, 6),
    ];

    const requests: LoggedRequest[] = [];
    setNativeSolverEnabled(true);
    setNativeRpcTransport((command, requestBytes) => {
        assert.equal(command, 'auto_support_placement_session_raw');
        const request = JSON.parse(decoder.decode(requestBytes)) as LoggedRequest;
        requests.push(request);
        if (request.op === 'preflight_place_candidates_batch') {
            return encoder.encode(JSON.stringify({
                status: 0,
                results: (request.candidates ?? []).map((entry) => resultFor(
                    {
                        x: entry.candidate.tipPos?.[0] ?? 0,
                        y: entry.candidate.tipPos?.[1] ?? 0,
                        z: entry.candidate.tipPos?.[2] ?? 0,
                    },
                    {
                        x: entry.candidate.tipNormal?.[0] ?? 0,
                        y: entry.candidate.tipNormal?.[1] ?? 0,
                        z: entry.candidate.tipNormal?.[2] ?? -1,
                    },
                    {
                        preResolved: Boolean(entry.preResolved),
                        blockedContact: false,
                    },
                )),
            }));
        }
        if (request.op === 'preflight_place_candidate') {
            return encoder.encode(JSON.stringify({
                status: 0,
                result: resultFor(
                    {
                        x: request.candidate?.tipPos?.[0] ?? 0,
                        y: request.candidate?.tipPos?.[1] ?? 0,
                        z: request.candidate?.tipPos?.[2] ?? 0,
                    },
                    {
                        x: request.candidate?.tipNormal?.[0] ?? 0,
                        y: request.candidate?.tipNormal?.[1] ?? 0,
                        z: request.candidate?.tipNormal?.[2] ?? -1,
                    },
                    { blockedContact: false },
                ),
            }));
        }
        return encoder.encode(JSON.stringify({ status: 1, error: `unsupported test op ${String(request.op)}` }));
    });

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
        const batchCount = requests.filter((r) => r.op === 'preflight_place_candidates_batch').length;
        const singleCount = requests.filter((r) => r.op === 'preflight_place_candidate').length;
        assert.ok(batchCount >= 1, `expected a batch prefetch preflight, got ${batchCount}`);
        assert.equal(singleCount, 0, `placement must reuse batch preflight, got ${singleCount} single RPCs`);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        geometry.dispose();
    }
});

test('malformed batch response records no cache entries and keeps the single fallback', () => {
    const { mesh, dispose } = makeMesh();
    try {
        const c1 = candidate('c1', { x: 1, y: 2, z: 10 }, { x: 0.5, y: 0, z: -0.866 });
        const cache = createNativePlacePreflightCache();
        const singleResult = resultFor({ x: 3, y: 3, z: 3 }, { x: 0, y: 0, z: -1 });

        const requests = installTransport((request) => {
            if (request.op === 'preflight_place_candidates_batch') {
                return { status: 0, results: [] };
            }
            assert.equal(request.op, 'preflight_place_candidate');
            return { status: 0, result: singleResult };
        });

        const batch = preflightPlaceCandidatesNative(
            mesh,
            {
                modelId: MODEL_ID,
                items: [{
                    candidate: {
                        tipPos: c1.tipPos,
                        tipNormal: c1.tipNormal,
                        source: c1.source,
                    },
                    preResolved: false,
                    cacheTarget: c1,
                }],
                autoSettings: AUTO_SETTINGS,
                synthesisOptions: SYNTHESIS,
            },
            cache,
        );
        assert.equal(batch, null);
        assert.equal(cache.entries.has(c1), false, 'failed batch must not poison the cache');
        assert.equal(requests.length, 1);

        const single = preflightPlaceCandidateNative(
            mesh,
            placementInput(c1, AUTO_SETTINGS, SYNTHESIS, false),
            { cache, candidate: c1 },
        );
        assert.deepEqual(single, singleResult);
        assert.equal(requests.length, 2);
    } finally {
        dispose();
    }
});
