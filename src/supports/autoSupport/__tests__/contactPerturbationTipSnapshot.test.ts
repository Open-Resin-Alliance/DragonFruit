import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import type { Vec3 } from '../../types';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../nativeRpcClient';
import {
    generateDiskCoveringPerturbations,
    perturbationTipSnapshotRadiusMm,
} from '../contactPerturbation';
import {
    PlacedTipSpatialIndex,
    type PlacedTipEntry,
} from '../placedTipSpatialIndex';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => {
    setNativeRpcTransport(null);
    setNativeSolverEnabled(false);
});

function makeTip(
    id: string,
    pos: Vec3,
    radiusMm = 0.14,
    normal: Vec3 = { x: 0, y: 0, z: -1 },
    extra?: Partial<PlacedTipEntry>,
): PlacedTipEntry {
    return {
        id,
        entityId: `${id}-entity`,
        kind: 'leaf',
        pos,
        normal,
        radiusMm,
        origin: 'overhang',
        isPreExisting: false,
        ...extra,
    };
}

test('snapshotEntriesNear keeps only bounded 3D neighbors across cells and preserves fields', () => {
    const index = new PlacedTipSpatialIndex();
    const origin = { x: 0.49, y: 0.49, z: 10 };
    const near = makeTip('near', { x: -0.51, y: 0.99, z: 10.2 });
    const boundary = makeTip('boundary', { x: origin.x + 1.5, y: origin.y, z: origin.z });
    const far = makeTip('far', { x: 5, y: 0, z: origin.z });
    const sameXyFarZ = makeTip('same-xy-far-z', { x: origin.x, y: origin.y, z: origin.z + 10 });
    const minimal: PlacedTipEntry = {
        id: 'minimal',
        kind: 'trunk',
        pos: { x: 0.6, y: 0.4, z: 10.05 },
        normal: { x: 0, y: 0, z: -1 },
        radiusMm: 0.12,
    };
    for (const entry of [near, boundary, far, sameXyFarZ, minimal]) index.insert(entry);

    const nearSnapshot = index.snapshotEntriesNear(origin, 1.5);
    assert.deepEqual(
        nearSnapshot.map((entry) => entry.id).sort(),
        ['boundary', 'minimal', 'near'],
    );
    const nearCopy = nearSnapshot.find((entry) => entry.id === 'near');
    assert.ok(nearCopy);
    assert.notEqual(nearCopy, near);
    assert.deepEqual(nearCopy, near);
    assert.equal(nearCopy.entityId, near.entityId);
    assert.equal(nearCopy.origin, 'overhang');
    assert.equal(nearCopy.isPreExisting, false);

    const minimalCopy = nearSnapshot.find((entry) => entry.id === 'minimal');
    assert.ok(minimalCopy);
    assert.equal('entityId' in minimalCopy, false);
    assert.equal('origin' in minimalCopy, false);
    assert.equal('isPreExisting' in minimalCopy, false);
    assert.deepEqual(minimalCopy.normal, { x: 0, y: 0, z: -1 });

    nearCopy.pos.x = 999;
    const fresh = index.snapshotEntriesNear(origin, 1.5).find((entry) => entry.id === 'near');
    assert.equal(fresh?.pos.x, near.pos.x, 'snapshots must not alias stored entries');

    assert.deepEqual(index.snapshotEntriesNear(origin, -1), []);
    assert.deepEqual(index.snapshotEntriesNear(origin, Number.NaN), []);
});

test('perturbation tip snapshot radius retains adversarial conflicts at the bound', () => {
    const origin = { x: 3.2, y: -1.7, z: 12.4 };
    const maxEntryRadius = 0.55;
    for (const extendedSearch of [false, true]) {
        for (const tipDiameterMm of [0.20, 0.28, 0.40]) {
            const effTipDia = Math.max(0.20, tipDiameterMm);
            const tipRadius = 0.5 * effTipDia;
            const maxOffsetMm = extendedSearch
                ? Math.max(0.42, 1.50 * effTipDia)
                : Math.max(0.18, 0.65 * effTipDia);
            const maxSum = tipRadius + maxEntryRadius;
            const perpBound = Math.max(0.22, 0.75 * maxSum);
            const tanBound = Math.max(0.24, 1.10 * maxSum);
            const reach = Math.hypot(perpBound, tanBound);
            const snapshotRadius = perturbationTipSnapshotRadiusMm(
                tipDiameterMm,
                extendedSearch,
                maxEntryRadius,
            );
            assert.ok(
                snapshotRadius >= maxOffsetMm + reach - 1e-9,
                `snapshot radius ${snapshotRadius} must cover maxOffset ${maxOffsetMm} + conflict reach ${reach}`,
            );

            const normal = { x: 0, y: 0, z: -1 };
            const u = { x: tanBound / reach, y: 0, z: -perpBound / reach };
            const candidate = {
                x: origin.x + maxOffsetMm * u.x,
                y: origin.y + maxOffsetMm * u.y,
                z: origin.z + maxOffsetMm * u.z,
            };
            const entryDistance = maxOffsetMm + reach - 1e-4;
            const edge = makeTip(
                'edge',
                {
                    x: origin.x + entryDistance * u.x,
                    y: origin.y + entryDistance * u.y,
                    z: origin.z + entryDistance * u.z,
                },
                maxEntryRadius,
                normal,
            );

            const full = new PlacedTipSpatialIndex();
            full.insert(edge);
            assert.equal(
                full.findConflict(candidate, normal, tipRadius)?.id,
                'edge',
                'adversarial entry at max candidate offset must conflict under full thresholds',
            );

            const bounded = new PlacedTipSpatialIndex();
            for (const entry of full.snapshotEntriesNear(origin, snapshotRadius)) {
                bounded.insert(entry);
            }
            assert.equal(
                bounded.findConflict(candidate, normal, tipRadius)?.id,
                'edge',
                'nearby snapshot must retain the conflicting entry at the bound',
            );
        }
    }
});

test('nearby filtered index matches full-index conflict outcomes across a deterministic sweep', () => {
    const origin = { x: 0.23, y: -0.37, z: 5 };
    const tipDiameterMm = 0.4;
    const extendedSearch = false;
    const tipRadius = 0.5 * Math.max(0.20, tipDiameterMm);
    const maxOffsetMm = Math.max(0.18, 0.65 * Math.max(0.20, tipDiameterMm));
    const maxEntryRadius = 0.35;
    const snapshotRadius = perturbationTipSnapshotRadiusMm(
        tipDiameterMm,
        extendedSearch,
        maxEntryRadius,
    );

    let seed = 0x1234567;
    const rand = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
    };

    const full = new PlacedTipSpatialIndex();
    const normals: Vec3[] = [
        { x: 0, y: 0, z: -1 },
        { x: 0.35, y: 0, z: -Math.sqrt(1 - 0.35 * 0.35) },
        { x: -0.35, y: 0.35, z: -Math.sqrt(1 - 2 * 0.35 * 0.35) },
        { x: 0, y: 0, z: 1 },
    ];
    for (let i = 0; i < 180; i++) {
        const angle = rand() * Math.PI * 2;
        const radial = Math.sqrt(rand()) * (snapshotRadius + 1.2);
        const zOffset = (rand() * 2 - 1) * 0.9;
        const normal = normals[i % normals.length];
        full.insert(makeTip(
            `entry-${i}`,
            {
                x: origin.x + Math.cos(angle) * radial,
                y: origin.y + Math.sin(angle) * radial,
                z: origin.z + zOffset,
            },
            0.04 + rand() * (maxEntryRadius - 0.04),
            normal,
        ));
    }

    const nearEntries = full.snapshotEntriesNear(origin, snapshotRadius);
    assert.ok(nearEntries.length > 0 && nearEntries.length < full.size, 'fixture must straddle the radius bound');
    const bounded = new PlacedTipSpatialIndex();
    for (const entry of nearEntries) bounded.insert(entry);

    const optionsList = [
        undefined,
        { relaxedProtectedPacking: true },
        { excludeEntityIds: new Set(['entry-0-entity', 'entry-1-entity']) },
    ];
    let conflictCount = 0;
    for (let ix = -4; ix <= 4; ix++) {
        for (let iy = -4; iy <= 4; iy++) {
            for (const dx of [-0.09, 0, 0.09]) {
                const x = origin.x + ix * (maxOffsetMm / 5) + dx;
                const y = origin.y + iy * (maxOffsetMm / 5);
                const xy = Math.hypot(x - origin.x, y - origin.y);
                if (xy > maxOffsetMm) continue;
                const zReach = Math.sqrt(Math.max(0, maxOffsetMm * maxOffsetMm - xy * xy));
                for (const z of [origin.z - zReach, origin.z, origin.z + zReach]) {
                    const candidate = { x, y, z };
                    for (const normal of normals) {
                        for (const options of optionsList) {
                            const fullHit = full.findConflict(candidate, normal, tipRadius, options);
                            const boundedHit = bounded.findConflict(candidate, normal, tipRadius, options);
                            if (fullHit) conflictCount++;
                            assert.equal(
                                boundedHit?.id ?? null,
                                fullHit?.id ?? null,
                                `filtered conflict mismatch at (${x.toFixed(3)}, ${y.toFixed(3)}, ${z.toFixed(3)}) normal (${normal.x}, ${normal.y}, ${normal.z})`,
                            );
                        }
                    }
                }
            }
        }
    }
    assert.ok(conflictCount > 0, 'sweep must exercise conflicts');
});

function makePerturbationMesh(): {
    mesh: THREE.Mesh;
    dispose: () => void;
} {
    initializeBVH();
    const geometry = new THREE.BoxGeometry(4, 4, 0.4).toNonIndexed();
    geometry.translate(0, 0, 10.2);
    (geometry as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    getOrCreateSDFCache(mesh).installNativeQueryContext('perturb-snapshot-key');
    return {
        mesh,
        dispose: () => {
            clearSDFCacheForMesh(mesh.uuid);
            geometry.dispose();
        },
    };
}

test('generateDiskCoveringPerturbations sends only nearby tip entries to native perturbation', () => {
    const { mesh, dispose } = makePerturbationMesh();
    try {
        const index = new PlacedTipSpatialIndex();
        const origin = { x: 0, y: 0, z: 10 };
        const tipDiameterMm = 0.4;
        const extendedSearch = true;
        const nearA = makeTip('near-a', { x: 0.15, y: 0, z: 10.1 }, 0.14);
        const nearB: PlacedTipEntry = {
            id: 'near-b',
            kind: 'trunk',
            pos: { x: -0.2, y: 0.1, z: 10.05 },
            normal: { x: 0, y: 0, z: -1 },
            radiusMm: 0.18,
        };
        const far = makeTip('far', { x: 10, y: 0, z: 10 });
        for (const entry of [nearA, nearB, far]) index.insert(entry);
        const radius = perturbationTipSnapshotRadiusMm(
            tipDiameterMm,
            extendedSearch,
            index.maxTipRadiusMm,
        );
        assert.ok(Math.hypot(10, 0, 0) > radius, 'far fixture entry must lie outside snapshot radius');

        const requests: Record<string, unknown>[] = [];
        setNativeSolverEnabled(true);
        setNativeRpcTransport((command, requestBytes) => {
            assert.equal(command, 'auto_support_placement_session_raw');
            requests.push(JSON.parse(decoder.decode(requestBytes)) as Record<string, unknown>);
            return encoder.encode(JSON.stringify({
                status: 0,
                result: {
                    candidates: [{
                        pos: { x: 0.1, y: 0, z: 10 },
                        rawNormal: { x: 0, y: 0, z: -1 },
                        synthNormal: { x: 0, y: 0, z: -1 },
                        offsetMm: 0.1,
                        score: 1,
                    }],
                },
            }));
        });

        const out = generateDiskCoveringPerturbations({
            originPos: origin,
            tipDiameterMm,
            mesh,
            tipIndex: index,
            extendedSearch,
        });

        assert.equal(requests.length, 1);
        const request = requests[0];
        assert.equal(request.op, 'generate_contact_perturbations');
        const tipEntries = request.tipEntries as Array<Record<string, unknown>>;
        const expected = index.snapshotEntriesNear(origin, radius)
            .map((entry) => ({
                id: entry.id,
                ...(entry.entityId !== undefined ? { entityId: entry.entityId } : {}),
                pos: [entry.pos.x, entry.pos.y, entry.pos.z],
                normal: [entry.normal.x, entry.normal.y, entry.normal.z],
                radiusMm: entry.radiusMm,
            }))
            .sort((a, b) => a.id.localeCompare(b.id));
        assert.deepEqual(
            tipEntries.slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
            expected,
        );
        const nearBEntry = tipEntries.find((entry) => entry.id === 'near-b');
        assert.ok(nearBEntry);
        assert.equal('entityId' in nearBEntry, false, 'optional entityId presence must be preserved');
        assert.equal(out.length, 1);
        assert.equal(out[0].pos.x, 0.1);
    } finally {
        dispose();
    }
});

test('native perturbation requests omit tipEntries without an index and keep small indexes intact', () => {
    const { mesh, dispose } = makePerturbationMesh();
    try {
        const origin = { x: 0, y: 0, z: 10 };
        const requests: Record<string, unknown>[] = [];
        setNativeSolverEnabled(true);
        setNativeRpcTransport((_command, requestBytes) => {
            requests.push(JSON.parse(decoder.decode(requestBytes)) as Record<string, unknown>);
            return encoder.encode(JSON.stringify({
                status: 0,
                result: { candidates: [] },
            }));
        });

        assert.deepEqual(generateDiskCoveringPerturbations({
            originPos: origin,
            tipDiameterMm: 0.4,
            mesh,
        }), []);
        assert.equal(requests.length, 1);
        assert.equal('tipEntries' in requests[0], false, 'no tipIndex must omit tipEntries');

        const smallIndex = new PlacedTipSpatialIndex();
        smallIndex.insert(makeTip('small', { x: 0.1, y: 0.1, z: 10 }, 0.14));
        assert.deepEqual(generateDiskCoveringPerturbations({
            originPos: origin,
            tipDiameterMm: 0.4,
            mesh,
            tipIndex: smallIndex,
        }), []);
        assert.equal(requests.length, 2);
        const tipEntries = requests[1].tipEntries as Array<Record<string, unknown>>;
        assert.deepEqual(tipEntries.map((entry) => entry.id), ['small']);
    } finally {
        dispose();
    }
});
