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
        assert.equal(
            subsequentCalls,
            0,
            `stretches 2..4 along identical unit socketDir must hit cache (0 BVH calls), got ${subsequentCalls}`,
        );
        for (const t of thicknesses) {
            assert.equal(t, thicknesses[0], 'all stretch calls must share cached diskLengthOverride');
        }

        // Mutate matrixWorld (shift slab upward to z=0) -> cache must invalidate and re-sweep
        mesh.position.set(0, 0, 0);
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
