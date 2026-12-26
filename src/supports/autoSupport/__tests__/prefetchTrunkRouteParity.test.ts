import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { buildTrunkRouteCacheKey } from '../../PlacementLogicV3/SmartPlacementV3';
import { getScopedTipConeOverrides, getSettings } from '../../Settings/state';
import { buildTipProfile } from '../../SupportTypes/Trunk/trunkBuilder';
import type { Vec3 } from '../../types';
import {
    buildPrefetchedTrunkRouteSpec,
    resolvePrefetchedCandidateTips,
} from '../autoPlace';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';
import { sizeParameters } from '../parameterSizing';
import type { AutoSupportSettings } from '../settings';
import type { CandidatePoint } from '../types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
});

function candidate(
    id: string,
    tipPos: Vec3,
    tipNormal: Vec3,
    extra?: Partial<CandidatePoint>,
): CandidatePoint {
    return {
        id,
        tipPos,
        tipNormal,
        modelId: 'model-1',
        source: 'voxel',
        islandAreaMm2: 2.5,
        zHeight: tipPos.z,
        priority: 0,
        ...extra,
    };
}

function makeMesh(): { mesh: THREE.Mesh; dispose: () => void } {
    initializeBVH();
    const geometry = new THREE.BoxGeometry(4, 4, 0.4).toNonIndexed();
    geometry.translate(0, 0, 10.2);
    (geometry as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh).installNativeQueryContext('prefetch-route-parity-key');
    return {
        mesh,
        dispose: () => {
            clearSDFCacheForMesh(mesh.uuid);
            geometry.dispose();
        },
    };
}

test('prefetched trunk route spec matches placement key from preflight-resolved tips', () => {
    const { mesh, dispose } = makeMesh();
    try {
        const rawPos = { x: 1, y: 2, z: 10 };
        const rawNormal = { x: 0.5, y: 0, z: -0.8660254 };
        const movedPos = { x: 1.1, y: 2.2, z: 9.5 };
        const resolvedNormal = { x: 0, y: 0, z: -1 };
        const capped = candidate('c1', rawPos, rawNormal);
        const preResolvedCand = candidate('c2', { x: 0, y: 0, z: 10 }, rawNormal, {
            tipDiameterMm: 0.3,
            preResolved: true,
        });
        const preResolvedSet = new WeakSet<CandidatePoint>([preResolvedCand]);
        const autoSettings: Partial<AutoSupportSettings> = { sizeScale: 1 };
        const synthesisOptions = { mode: 'raw' as const, contactRadiusMm: 0.14 };

        const requests: Array<Record<string, unknown>> = [];
        setNativeSolverEnabled(true);
        setNativeRpcTransport((command, requestBytes) => {
            assert.equal(command, 'auto_support_placement_session_raw');
            const request = JSON.parse(decoder.decode(requestBytes)) as Record<string, unknown>;
            requests.push(request);
            assert.equal(request.op, 'preflight_place_candidates_batch');
            return encoder.encode(JSON.stringify({
                status: 0,
                results: [
                    {
                        tipPos: movedPos,
                        tipNormal: resolvedNormal,
                        hit: true,
                        preResolved: false,
                        keepDiscreteAnchor: false,
                        capApplied: true,
                        tipDiameterMm: 0.22,
                        blockedContact: false,
                        unresolvedInsideMesh: false,
                    },
                    {
                        tipPos: preResolvedCand.tipPos,
                        tipNormal: preResolvedCand.tipNormal,
                        hit: true,
                        preResolved: true,
                        keepDiscreteAnchor: false,
                        capApplied: false,
                        tipDiameterMm: 0.3,
                        blockedContact: false,
                        unresolvedInsideMesh: false,
                    },
                ],
            }));
        });

        const tips = resolvePrefetchedCandidateTips(
            [capped, preResolvedCand],
            mesh,
            autoSettings,
            synthesisOptions,
            preResolvedSet,
        );
        assert.equal(requests.length, 1, 'one batch preflight resolves the whole wave');

        // WeakSet semantics are evaluated on the original candidate objects.
        const batchItems = requests[0].candidates as Array<{ preResolved: boolean }>;
        assert.equal(batchItems.length, 2);
        assert.equal(batchItems[0].preResolved, false);
        assert.equal(batchItems[1].preResolved, true);

        const resolvedCapped = tips.get(capped);
        assert.ok(resolvedCapped);
        assert.deepEqual(resolvedCapped.tipPos, movedPos);
        assert.deepEqual(resolvedCapped.tipNormal, resolvedNormal);
        assert.equal(resolvedCapped.tipDiameterMm, 0.22);
        assert.notEqual(resolvedCapped.sizingCandidate, capped);
        assert.deepEqual(resolvedCapped.sizingCandidate.tipPos, movedPos);
        assert.deepEqual(resolvedCapped.sizingCandidate.tipNormal, resolvedNormal);
        assert.equal(resolvedCapped.sizingCandidate.tipDiameterMm, 0.22);
        // Prefetch must not mutate the candidate placement still owns.
        assert.deepEqual(capped.tipPos, rawPos);
        assert.deepEqual(capped.tipNormal, rawNormal);
        assert.equal(capped.tipDiameterMm, undefined);

        const resolvedPre = tips.get(preResolvedCand);
        assert.ok(resolvedPre);
        assert.equal(resolvedPre.sizingCandidate, preResolvedCand);
        assert.equal(resolvedPre.tipDiameterMm, 0.3);

        // Key the way placeOneCandidate → buildTrunkData → SmartPlacementV3 does:
        // resolved tipPos/tipNormal + overrides from the sizing candidate.
        const settings = getSettings();
        const scoped = getScopedTipConeOverrides();
        const expectedSpec = (
            resolved: typeof resolvedCapped,
        ): string => {
            const overrides = sizeParameters(resolved.sizingCandidate, 1, undefined, autoSettings);
            return buildTrunkRouteCacheKey({
                tipPos: resolved.tipPos,
                tipNormal: resolved.tipNormal,
                tipProfile: buildTipProfile(settings, overrides),
                rootsTopZ: (overrides.rootsDiskHeightMm ?? settings.roots.diskHeightMm)
                    + (overrides.rootsConeHeightMm ?? settings.roots.coneHeightMm),
                shaftDiameterMm: settings.shaft.diameterMm,
                rootsDiameterMm: settings.roots.diameterMm,
                diskHeightMm: settings.roots.diskHeightMm,
                coneHeightMm: settings.roots.coneHeightMm,
                gridEnabled: Boolean(settings.grid.enabled),
                gridSpacingMm: settings.grid.spacingMm,
                minRoutedTrunkAngleDeg: settings.grid.minRoutedTrunkAngleDeg,
                coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
                adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
                ignoreGrid: false,
                scopedMaxConeAxisDeviationDeg: scoped?.maxConeAxisDeviationDeg,
                scopedMinAllowedSurfaceAngleFromUpDeg: scoped?.minAllowedSurfaceAngleFromUpDeg,
            });
        };

        const spec = buildPrefetchedTrunkRouteSpec(resolvedCapped, {
            autoSettings,
            settings,
            scoped,
        });
        assert.equal(spec.key, expectedSpec(resolvedCapped));
        assert.deepEqual(spec.request.tipPos, movedPos);
        assert.deepEqual(spec.request.tipNormal, resolvedNormal);
        assert.equal(spec.request.tipProfile.contactDiameterMm, 0.22);
        assert.equal(spec.request.ignoreGrid, false);

        // The old raw-candidate key differs, so the resolved seed is what lands.
        const rawKey = buildTrunkRouteCacheKey({
            tipPos: capped.tipPos,
            tipNormal: capped.tipNormal,
            tipProfile: buildTipProfile(
                settings,
                sizeParameters(capped, 1, undefined, autoSettings),
            ),
            rootsTopZ: settings.roots.diskHeightMm + settings.roots.coneHeightMm,
            shaftDiameterMm: settings.shaft.diameterMm,
            rootsDiameterMm: settings.roots.diameterMm,
            diskHeightMm: settings.roots.diskHeightMm,
            coneHeightMm: settings.roots.coneHeightMm,
            gridEnabled: Boolean(settings.grid.enabled),
            gridSpacingMm: settings.grid.spacingMm,
            minRoutedTrunkAngleDeg: settings.grid.minRoutedTrunkAngleDeg,
            coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
            adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
            ignoreGrid: false,
            scopedMaxConeAxisDeviationDeg: scoped?.maxConeAxisDeviationDeg,
            scopedMinAllowedSurfaceAngleFromUpDeg: scoped?.minAllowedSurfaceAngleFromUpDeg,
        });
        assert.notEqual(spec.key, rawKey);

        const preSpec = buildPrefetchedTrunkRouteSpec(resolvedPre, {
            autoSettings,
            settings,
            scoped,
        });
        assert.equal(preSpec.key, expectedSpec(resolvedPre));
        assert.deepEqual(preSpec.request.tipPos, preResolvedCand.tipPos);
        assert.deepEqual(preSpec.request.tipNormal, preResolvedCand.tipNormal);
        assert.equal(preSpec.request.tipProfile.contactDiameterMm, 0.3);
    } finally {
        dispose();
    }
});
