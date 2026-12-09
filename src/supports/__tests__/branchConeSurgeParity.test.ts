import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { createDefaultSettings } from '../Settings/types';
import { getSettings, setSettings } from '../Settings/state';
import { buildBranchData } from '../SupportTypes/Branch/branchBuilder';
import { recomputeContactConeForMovedDisk } from '../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { decideGridPlacement } from '../PlacementLogic/Grid/gridPlacement';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import {
    contactConeTipIgnoreMm,
    isContactConeBlocked,
    type ContactConeSdf,
    type ContactConeSweep,
} from '../PlacementLogic/CollisionAvoidance';
import { isConeFrustumClear } from '../PlacementLogic/contactConeInvariant';
import {
    collectFanShaftPoints,
    fanLeafToHost,
    mergeNearbyTrunkRoots,
} from '../autoSupport/autoPlace';
import type { ContactCone, SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import type { Knot, SupportState } from '../types';

function makeBvhMesh(...parts: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const geometry = parts.length === 1 ? parts[0] : mergeGeometries(parts, false)!;
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function instrumentBvhClosestPoint(mesh: THREE.Mesh): { count: () => number; reset: () => void; restore: () => void } {
    const geom = mesh.geometry as unknown as {
        boundsTree?: { closestPointToPoint: (...args: unknown[]) => unknown };
    };
    const bvh = geom.boundsTree;
    assert.ok(bvh, 'mesh geometry must have a boundsTree');
    const orig = bvh.closestPointToPoint.bind(bvh);
    let calls = 0;
    bvh.closestPointToPoint = (...args: unknown[]) => {
        calls += 1;
        return orig(...args);
    };
    return {
        count: () => calls,
        reset: () => { calls = 0; },
        restore: () => { bvh.closestPointToPoint = orig; },
    };
}

function makeEmptySupportState(): SupportState {
    return {
        selectedId: null,
        hoveredId: null,
        roots: {},
        trunks: {},
        branches: {},
        leaves: {},
        knots: {},
        braces: {},
        stumps: {},
        twigs: {},
        sticks: {},
        kickstands: {},
    };
}

test('L1.1a: clear normal-mode branch short-circuits after directCone while preserving near-horizontal and adaptive/locked parity', () => {
    const floor = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, -1);
    const mesh = makeBvhMesh(floor);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const probe = instrumentBvhClosestPoint(mesh);
    const prevSettings = getSettings();

    try {
        // 1. Clear normal-mode branch (lean <= 75°) must short-circuit after directCone
        const normalSettings = createDefaultSettings();
        normalSettings.tip.coneAngleMode = 'normal';
        setSettings(normalSettings);

        const parentKnot: Knot = {
            id: 'knot-clear',
            parentShaftId: 'trunk-1',
            pos: { x: 0.8, y: 0, z: 8 },
        };

        probe.reset();
        const res = buildBranchData({
            tipPos: { x: 0, y: 0, z: 0 },
            tipNormal: { x: 0, y: 0, z: 1 },
            modelId: 'model-1',
            parentKnot,
            mesh,
            tipContactDiameterMm: normalSettings.tip.contactDiameterMm,
            settings: normalSettings,
        });
        const calls = probe.count();

        assert.ok(res.branch.contactCone, 'branch must have a contactCone');
        assert.ok(
            calls < 150,
            `clear normal-mode branch should short-circuit after directCone (< 150 BVH calls), got ${calls}`,
        );
        // Normal direction should be exact vertical (0, 0, 1)
        assert.ok(Math.abs(res.branch.contactCone.normal.x) < 1e-6);
        assert.ok(Math.abs(res.branch.contactCone.normal.y) < 1e-6);
        assert.ok(Math.abs(res.branch.contactCone.normal.z - 1) < 1e-6);

        // 2. Near-horizontal tip normal (lean > 75°): directCone has lean=90° (> 75°),
        //    so sweep must still search for a steeper preferred candidate (lean <= 75°).
        const wall = new THREE.BoxGeometry(2, 20, 20).translate(-1, 0, 5);
        const wallMesh = makeBvhMesh(wall);
        const wallSdf = getOrCreateSDFCache(wallMesh);
        wallSdf.refreshMatrix();
        try {
            const nearHoriz = buildBranchData({
                tipPos: { x: 0, y: 0, z: 5 },
                tipNormal: { x: 1, y: 0, z: 0 },
                modelId: 'model-1',
                parentKnot: { id: 'knot-wall', parentShaftId: 'trunk-1', pos: { x: 4, y: 0, z: 1 } },
                mesh: wallMesh,
                tipContactDiameterMm: normalSettings.tip.contactDiameterMm,
                settings: normalSettings,
            });
            const cone = nearHoriz.branch.contactCone!;
            const horiz = Math.hypot(cone.normal.x, cone.normal.y);
            const vert = Math.abs(cone.normal.z);
            const leanDeg = THREE.MathUtils.radToDeg(Math.atan2(horiz, Math.max(0.001, vert)));
            assert.ok(
                leanDeg <= 75.5,
                `near-horizontal tip must still tilt into preferred lean <= 75°, got ${leanDeg.toFixed(2)}°`,
            );
        } finally {
            clearSDFCacheForMesh(wallMesh.uuid);
        }

        // 3. Adaptive and locked modes must still consider polar=0 surfaceNormal when effectiveConeAxis tilts
        for (const mode of ['adaptive', 'locked'] as const) {
            const modeSettings = createDefaultSettings();
            modeSettings.tip.coneAngleMode = mode;
            modeSettings.tip.adaptiveConeAngleOffsetDeg = 30;
            const modeRes = buildBranchData({
                tipPos: { x: 0, y: 0, z: 0 },
                tipNormal: { x: 0.5, y: 0, z: Math.sqrt(0.75) },
                modelId: 'model-1',
                parentKnot: { id: `knot-${mode}`, parentShaftId: 'trunk-1', pos: { x: 2, y: 0, z: 8 } },
                mesh,
                tipContactDiameterMm: modeSettings.tip.contactDiameterMm,
                settings: modeSettings,
            });
            assert.ok(modeRes.branch.contactCone, `${mode} mode must produce a contactCone`);
        }
    } finally {
        probe.restore();
        setSettings(prevSettings);
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('L1.1b: ContactDiskInteraction safe-offset cache reuses across lengthStretch along same unit socketDir and invalidates on matrixWorld change', () => {
    const floor = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, -1);
    const mesh = makeBvhMesh(floor);
    mesh.position.set(0, 0, -0.25);
    mesh.updateMatrixWorld(true);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const probe = instrumentBvhClosestPoint(mesh);

    try {
        const profile: SupportTipProfile = {
            type: 'disk',
            contactDiameterMm: 0.3,
            bodyDiameterMm: 1.0,
            lengthMm: 2.0,
            penetrationMm: 0.2,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.5,
            standoffAngleThreshold: Math.PI / 4,
        };
        const tipPos = { x: 0, y: 0, z: 0 };
        const tipNormal = { x: 0, y: 0, z: 1 };
        const dir = new THREE.Vector3(0.15, 0.05, 1).normalize();
        const baseCone: ContactCone = {
            id: 'test-cone',
            pos: tipPos,
            normal: { x: dir.x, y: dir.y, z: dir.z },
            surfaceNormal: tipNormal,
            profile,
        };

        const stretches = [1, 1.05, 1.12, 1.2];
        const thicknesses: number[] = [];

        probe.reset();
        const firstSocket = {
            x: tipPos.x + dir.x * (profile.lengthMm * stretches[0]),
            y: tipPos.y + dir.y * (profile.lengthMm * stretches[0]),
            z: tipPos.z + dir.z * (profile.lengthMm * stretches[0]),
        };
        const firstCone = recomputeContactConeForMovedDisk(baseCone, tipPos, tipNormal, firstSocket, mesh);
        thicknesses.push(firstCone.diskLengthOverride ?? 0);
        const firstCalls = probe.count();
        assert.ok(firstCalls > 0, `first call must run BVH sweep, got ${firstCalls}`);

        probe.reset();
        const repeatedCone = recomputeContactConeForMovedDisk(baseCone, tipPos, tipNormal, firstSocket, mesh);
        assert.equal(
            probe.count(),
            0,
            `identical (unit socketDir, socketLength) must hit cache (0 BVH calls), got ${probe.count()}`,
        );
        assert.equal(
            repeatedCone.diskLengthOverride ?? 0,
            thicknesses[0],
            'identical socket call must share cached diskLengthOverride',
        );

        // Disk Fix #6: distinct socket lengths along the same unit ray have distinct cache keys
        // so a long cavity-clipping socket never poisons a shorter clear socket.
        probe.reset();
        for (let i = 1; i < stretches.length; i++) {
            const len = profile.lengthMm * stretches[i];
            const sock = {
                x: tipPos.x + dir.x * len,
                y: tipPos.y + dir.y * len,
                z: tipPos.z + dir.z * len,
            };
            const c = recomputeContactConeForMovedDisk(baseCone, tipPos, tipNormal, sock, mesh);
            thicknesses.push(c.diskLengthOverride ?? 0);
        }
        const subsequentCalls = probe.count();
        assert.ok(
            subsequentCalls > 0,
            `distinct socket lengths along same unit ray must not share cache entry (got ${subsequentCalls} BVH calls)`,
        );
        for (const t of thicknesses) {
            assert.equal(t, thicknesses[0], 'all clear stretch calls resolve to consistent diskLengthOverride');
        }

        // Mutate matrixWorld (shift slab upward into cone body at z=0.8) -> cache must invalidate and re-sweep
        mesh.position.set(0, 0, 0.8);
        mesh.updateMatrixWorld(true);
        sdf.refreshMatrix();

        probe.reset();
        const afterMoveCone = recomputeContactConeForMovedDisk(baseCone, tipPos, tipNormal, firstSocket, mesh);
        const afterMoveCalls = probe.count();
        assert.ok(
            afterMoveCalls > 0,
            `matrixWorld mutation must invalidate safe-offset cache, got ${afterMoveCalls} BVH calls`,
        );
        assert.ok(
            (afterMoveCone.diskLengthOverride ?? 0) > thicknesses[0],
            `shifted-closer mesh should increase diskLengthOverride (${afterMoveCone.diskLengthOverride} > ${thicknesses[0]})`,
        );
    } finally {
        probe.restore();
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('L1.1e (K7): gridPlacement passes explicit tipContactDiameterMm to buildLeafData and buildBranchData', () => {
    const prevSettings = getSettings();
    const settings = createDefaultSettings();
    settings.grid = {
        ...settings.grid,
        enabled: true,
        spacingMm: 4,
        minBranchAngleDeg: 30,
        attachSearchStepMm: 0.5,
    };
    settings.tip.contactDiameterMm = 0.3;
    setSettings(settings);

    try {
        // Place a host trunk standing at grid node (0, 0) up to z = 14
        const hostBuild = buildTrunkData({
            tipPos: { x: 0, y: 0, z: 14 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });
        const snapshot = makeEmptySupportState();
        snapshot.roots[hostBuild.root.id] = hostBuild.root;
        snapshot.trunks[hostBuild.trunk.id] = hostBuild.trunk;

        const overrideTipMm = 0.42;

        // 1. Short-span contact near the host trunk -> auto leaf
        const leafTip = { x: 0.6, y: 0, z: 12 };
        const leafCand = buildTrunkData({
            tipPos: leafTip,
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });
        const leafDecision = decideGridPlacement({
            settings,
            snapshot,
            candidate: leafCand,
            tipPos: leafTip,
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
            overrides: { tipContactDiameterMm: overrideTipMm },
        });
        assert.equal(leafDecision.kind, 'place', 'leaf grid placement should succeed');
        if (leafDecision.kind === 'place') {
            assert.equal(leafDecision.placed.typeId, 'leaf');
            const leafCone = (leafDecision.placed.entity as { contactCone?: ContactCone }).contactCone;
            assert.ok(leafCone, 'placed leaf must have contactCone');
            assert.equal(
                leafCone.profile.contactDiameterMm,
                overrideTipMm,
                'gridPlacement buildLeafData must receive explicit tipContactDiameterMm',
            );
        }

        // 2. Longer-span contact on the same grid node above the host -> auto branch
        const branchTip = { x: 1.4, y: 0, z: 19 };
        const branchCand = buildTrunkData({
            tipPos: branchTip,
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });
        const branchDecision = decideGridPlacement({
            settings,
            snapshot,
            candidate: branchCand,
            tipPos: branchTip,
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
            overrides: { tipContactDiameterMm: overrideTipMm },
        });
        assert.equal(branchDecision.kind, 'place', 'branch grid placement should succeed');
        if (branchDecision.kind === 'place') {
            assert.equal(branchDecision.placed.typeId, 'branch');
            const branchCone = (branchDecision.placed.entity as { contactCone?: ContactCone }).contactCone;
            assert.ok(branchCone, 'placed branch must have contactCone');
            assert.equal(
                branchCone.profile.contactDiameterMm,
                overrideTipMm,
                'gridPlacement buildBranchData must receive explicit tipContactDiameterMm',
            );
        }
    } finally {
        setSettings(prevSettings);
    }
});

/** Unbounded reference implementation of isContactConeBlocked (pre-L1.2). */
function referenceIsContactConeBlocked(sdf: ContactConeSdf, cone: ContactConeSweep): boolean {
    const dx = cone.end.x - cone.start.x;
    const dy = cone.end.y - cone.start.y;
    const dz = cone.end.z - cone.start.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length <= 0.000001) return false;
    const minStep = Math.max(Math.min(0.1, sdf.cellSize * 0.8), 0.1);
    const startT = Math.min(1, contactConeTipIgnoreMm(cone.startRadius) / length);
    const maxRadius = cone.endRadius + 0.05;
    let t = startT;
    for (;;) {
        const radius = cone.startRadius + (cone.endRadius - cone.startRadius) * t + 0.05;
        const d = sdf.exactSignedDistanceAt(cone.start.x + dx * t, cone.start.y + dy * t, cone.start.z + dz * t);
        if (d < radius) return true;
        if (t >= 1) break;
        const advanceMm = Math.max(d - maxRadius, minStep);
        t = Math.min(1, t + advanceMm / length);
    }
    return false;
}

/** Unbounded reference implementation of isConeFrustumClear (pre-L1.2). */
function referenceIsConeFrustumClear(sdf: ContactConeSdf, cone: ContactConeSweep): boolean {
    if (referenceIsContactConeBlocked(sdf, cone)) return false;
    const dx = cone.end.x - cone.start.x;
    const dy = cone.end.y - cone.start.y;
    const dz = cone.end.z - cone.start.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length <= 1e-6) return true;
    const windowT = Math.min(1, contactConeTipIgnoreMm(cone.startRadius) / length);
    const steps = Math.max(1, Math.ceil((windowT * length) / 0.025));
    for (let i = 0; i <= steps; i++) {
        const t = (windowT * i) / steps;
        if (sdf.exactSignedDistanceAt(cone.start.x + dx * t, cone.start.y + dy * t, cone.start.z + dz * t) <= 0) {
            return false;
        }
    }
    return true;
}

test('L1.2: grid-Lipschitz fast-skip & B_exact match unbounded reference (exterior, grazing, deep interior) with >=5x fewer BVH calls on clear frustums', () => {
    // Solid 20x20x10 block spanning z in [-10, 0] plus a side wall at x in [1.5, 5], z in [0, 10]
    const block = new THREE.BoxGeometry(20, 20, 10).translate(0, 0, -5);
    const wall = new THREE.BoxGeometry(3.5, 20, 10).translate(3.25, 0, 5);
    const mesh = makeBvhMesh(block, wall);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const probe = instrumentBvhClosestPoint(mesh);

    try {
        const cases: Array<{ label: string; cone: ContactConeSweep; mustBeBlocked?: boolean }> = [
            // Clear exterior cones
            { label: 'clear-open-1', cone: { start: { x: -4, y: 0, z: 1.5 }, end: { x: -4, y: 0, z: 4.5 }, startRadius: 0.15, endRadius: 0.45 } },
            { label: 'clear-open-2', cone: { start: { x: -2, y: 2, z: 0.12 }, end: { x: -2, y: 2, z: 3.12 }, startRadius: 0.15, endRadius: 0.5 } },
            { label: 'clear-open-3', cone: { start: { x: -3, y: -3, z: 2.0 }, end: { x: -3, y: -2, z: 5.0 }, startRadius: 0.2, endRadius: 0.55 } },
            // Grazing cones (0.01 - 0.30 mm from wall at x = 1.5)
            { label: 'grazing-clear-0.02', cone: { start: { x: 0.93, y: 0, z: 2.0 }, end: { x: 0.93, y: 0, z: 5.0 }, startRadius: 0.15, endRadius: 0.5 } },
            { label: 'grazing-clip-0.01', cone: { start: { x: 0.96, y: 0, z: 2.0 }, end: { x: 0.96, y: 0, z: 5.0 }, startRadius: 0.15, endRadius: 0.5 } },
            { label: 'grazing-clear-0.15', cone: { start: { x: 0.80, y: 0, z: 2.0 }, end: { x: 0.80, y: 0, z: 5.0 }, startRadius: 0.15, endRadius: 0.5 } },
            { label: 'grazing-clear-0.30', cone: { start: { x: 0.65, y: 0, z: 2.0 }, end: { x: 0.65, y: 0, z: 5.0 }, startRadius: 0.15, endRadius: 0.5 } },
            // Deep solid interior (d = -2.5 mm buried inside block z in [-10, 0]) — MUST NEVER false clear!
            { label: 'deep-interior-vertical', cone: { start: { x: 0, y: 0, z: -2.5 }, end: { x: 0, y: 0, z: -5.5 }, startRadius: 0.15, endRadius: 0.5 }, mustBeBlocked: true },
            { label: 'deep-interior-horizontal', cone: { start: { x: -2, y: 0, z: -3.0 }, end: { x: 1, y: 0, z: -3.0 }, startRadius: 0.15, endRadius: 0.5 }, mustBeBlocked: true },
            { label: 'deep-interior-tip-only', cone: { start: { x: 0, y: 0, z: -2.5 }, end: { x: 0, y: 0, z: 1.5 }, startRadius: 0.15, endRadius: 0.5 }, mustBeBlocked: true },
        ];

        // 1. Differential parity check across all cases
        for (const c of cases) {
            const refBlocked = referenceIsContactConeBlocked(sdf, c.cone);
            const gotBlocked = isContactConeBlocked(sdf, c.cone);
            assert.equal(gotBlocked, refBlocked, `${c.label}: isContactConeBlocked parity mismatch`);

            const refClear = referenceIsConeFrustumClear(sdf, c.cone);
            const gotClear = isConeFrustumClear(sdf, c.cone);
            assert.equal(gotClear, refClear, `${c.label}: isConeFrustumClear parity mismatch`);

            if (c.mustBeBlocked) {
                assert.equal(gotBlocked, true, `${c.label}: deep interior must be blocked`);
                assert.equal(gotClear, false, `${c.label}: deep interior must NOT false-clear`);
            }
        }

        // 2. BVH call reduction >= 5x on clear frustums (fan of clear candidate sockets from a tip)
        const clearCones: ContactConeSweep[] = [
            { start: { x: -5, y: 0, z: 1.5 }, end: { x: -5, y: 0, z: 4.5 }, startRadius: 0.15, endRadius: 0.5 },
            { start: { x: -5, y: 0, z: 1.5 }, end: { x: -4.7, y: 0.2, z: 4.5 }, startRadius: 0.15, endRadius: 0.5 },
            { start: { x: -5, y: 0, z: 1.5 }, end: { x: -5.3, y: -0.2, z: 4.5 }, startRadius: 0.15, endRadius: 0.5 },
            { start: { x: -5, y: 0, z: 1.5 }, end: { x: -5, y: 0.3, z: 4.8 }, startRadius: 0.15, endRadius: 0.5 },
        ];

        probe.reset();
        for (const cone of clearCones) {
            assert.equal(referenceIsConeFrustumClear(sdf, cone), true);
        }
        const refCalls = probe.count();

        probe.reset();
        for (const cone of clearCones) {
            assert.equal(isConeFrustumClear(sdf, cone), true);
        }
        const optCalls = probe.count();

        assert.ok(
            refCalls >= optCalls * 5,
            `expected >= 5x BVH reduction on clear frustums (ref=${refCalls}, opt=${optCalls})`,
        );
    } finally {
        probe.restore();
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('L1.3a: at-capacity host triggers 0 buildHostedBranch/BVH probes in fanLeafToHost', () => {
    const floor = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, -1);
    const mesh = makeBvhMesh(floor);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const probe = instrumentBvhClosestPoint(mesh);
    const prevSettings = getSettings();

    try {
        const settings = createDefaultSettings();
        setSettings(settings);

        const hostBuild = buildTrunkData({
            tipPos: { x: 0, y: 0, z: 20 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });
        const draft = makeEmptySupportState();
        draft.roots[hostBuild.root.id] = hostBuild.root;
        draft.trunks[hostBuild.trunk.id] = hostBuild.trunk;

        // Fill host to maxAttachments = 1 by attaching a leaf on its top segment
        const hostSeg = hostBuild.trunk.segments[hostBuild.trunk.segments.length - 1];
        const knotId = 'k-fill-1';
        draft.knots[knotId] = {
            id: knotId,
            parentShaftId: hostSeg.id,
            t: 0.5,
            pos: { x: 0, y: 0, z: 10 },
            diameter: 1.2,
        };
        draft.leaves['leaf-fill-1'] = {
            id: 'leaf-fill-1',
            typeId: 'leaf',
            modelId: 'model-1',
            parentKnotId: knotId,
            contactCone: {
                id: 'cone-fill-1',
                pos: { x: 1, y: 0, z: 12 },
                normal: { x: 0, y: 0, z: -1 },
                surfaceNormal: { x: 0, y: 0, z: -1 },
                profile: {
                    type: 'disk',
                    contactDiameterMm: 0.3,
                    bodyDiameterMm: 1.0,
                    lengthMm: 2.0,
                    penetrationMm: 0.2,
                    diskThicknessMm: 0.1,
                    maxStandoffMm: 1.5,
                    standoffAngleThreshold: Math.PI / 4,
                },
            },
        };

        const shaftPoints = collectFanShaftPoints(draft);
        probe.reset();
        const res = fanLeafToHost(
            { x: 2.0, y: 0, z: 18 }, // > 4.5 mm span from lower samples -> branch attempt
            'model-1',
            shaftPoints,
            new Set<string>(),
            'test',
            12,
            12,
            50,
            1, // maxAttachments = 1 -> host is already at capacity!
            draft,
            mesh,
            'island',
            'steepest',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { skipSurfaceRaycast: true, preResolvedTip: true, preResolvedNormal: { x: 0, y: 0, z: -1 } },
        );
        const bvhCalls = probe.count();

        assert.equal(res.ok, false, 'at-capacity host must refuse');
        if (!res.ok) {
            assert.equal(res.reason, 'capacity', 'refusal reason must be capacity');
        }
        assert.equal(
            bvhCalls,
            0,
            `at-capacity host must trigger 0 buildHostedBranch/BVH probes, got ${bvhCalls}`,
        );
    } finally {
        probe.restore();
        setSettings(prevSettings);
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('L1.3b: mergeNearbyTrunkRoots skips exhausted hosts and deduplicates failed (contact, host) pairs across tiers', () => {
    const floor = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, -1);
    const mesh = makeBvhMesh(floor);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const probe = instrumentBvhClosestPoint(mesh);
    const prevSettings = getSettings();

    try {
        const settings = createDefaultSettings();
        setSettings(settings);

        // Survivor at (0, 0, 20), victim at (0.3, 0, 18), neighbor at (3.5, 0, 20).
        // Both survivor and neighbor are already at maxAttachments = 1.
        const survivorBuild = buildTrunkData({
            tipPos: { x: 0, y: 0, z: 20 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });
        const victimBuild = buildTrunkData({
            tipPos: { x: 0.3, y: 0, z: 18 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });
        const neighborBuild = buildTrunkData({
            tipPos: { x: 3.5, y: 0, z: 20 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-1',
        });

        const draft = makeEmptySupportState();
        for (const b of [survivorBuild, victimBuild, neighborBuild]) {
            draft.roots[b.root.id] = b.root;
            draft.trunks[b.trunk.id] = b.trunk;
        }

        const fillHost = (trunk: typeof survivorBuild.trunk, tag: string, xOffset: number) => {
            const seg = trunk.segments[trunk.segments.length - 1];
            const kid = `k-${tag}`;
            draft.knots[kid] = {
                id: kid,
                parentShaftId: seg.id,
                t: 0.5,
                pos: { x: xOffset, y: 0, z: 10 },
                diameter: 1.2,
            };
            draft.leaves[`leaf-${tag}`] = {
                id: `leaf-${tag}`,
                typeId: 'leaf',
                modelId: 'model-1',
                parentKnotId: kid,
                contactCone: {
                    id: `cone-${tag}`,
                    pos: { x: xOffset + 0.5, y: 0.5, z: 12 },
                    normal: { x: 0, y: 0, z: -1 },
                    surfaceNormal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk',
                        contactDiameterMm: 0.3,
                        bodyDiameterMm: 1.0,
                        lengthMm: 2.0,
                        penetrationMm: 0.2,
                        diskThicknessMm: 0.1,
                        maxStandoffMm: 1.5,
                        standoffAngleThreshold: Math.PI / 4,
                    },
                },
            };
        };

        fillHost(survivorBuild.trunk, 'surv', 0);
        fillHost(neighborBuild.trunk, 'neigh', 3.5);

        probe.reset();
        const mergeRes = mergeNearbyTrunkRoots(draft, 'model-1', {
            mesh,
            maxAngleDeg: 50,
            maxAttachments: 1,
            fanRadiusMm: 12,
            gridHostFanRadiusMm: 12,
            gridHostIds: new Set<string>(),
        });
        const bvhCalls = probe.count();

        assert.equal(mergeRes.merged, 0, 'exhausted hosts cannot absorb victim');
        assert.equal(
            bvhCalls,
            0,
            `mergeNearbyTrunkRoots must skip already-exhausted hosts across all tiers (0 BVH probes), got ${bvhCalls}`,
        );
    } finally {
        probe.restore();
        setSettings(prevSettings);
        clearSDFCacheForMesh(mesh.uuid);
    }
});
