import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '@/utils/bvh';
import { createDefaultSettings } from '../Settings/types';
import { getSettings, setSettings, withScopedGridSettings } from '../Settings/state';
import { resetKickstandsInState, resetStore } from '../state';
import { computeAutoSupportPlan } from '../autoSupport/autoPlace';
import { footprintFromPoints } from '../../volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import type { Roots } from '../types';

function makeFlatPlateIsland(id: string, halfSizeMm: number, zMm: number, spacingMm = 0.5): DetectedIsland {
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -halfSizeMm; x <= halfSizeMm + 1e-6; x += spacingMm) {
        for (let y = -halfSizeMm; y <= halfSizeMm + 1e-6; y += spacingMm) {
            pts.push({ x, y, z: zMm });
        }
    }
    return {
        id,
        source: 'overhang',
        class: 'voxelOnly',
        contact: new THREE.Vector3(0, 0, zMm),
        baseZ: zMm,
        areaMm2: (halfSizeMm * 2) * (halfSizeMm * 2),
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(pts),
    };
}

function isOnLattice(value: number, spacingMm: number, tolMm = 0.08): boolean {
    const snapped = Math.round(value / spacingMm) * spacingMm;
    return Math.abs(value - snapped) <= tolMm;
}

test('withScopedGridSettings overrides grid and restores on return or throw', () => {
    const prev = getSettings();
    const result = withScopedGridSettings({ ...prev.grid, enabled: !prev.grid.enabled, spacingMm: 7.5 }, () => {
        assert.equal(getSettings().grid.enabled, !prev.grid.enabled);
        assert.equal(getSettings().grid.spacingMm, 7.5);
        return 42;
    });
    assert.equal(result, 42);
    assert.equal(getSettings().grid.enabled, prev.grid.enabled);
    assert.equal(getSettings().grid.spacingMm, prev.grid.spacingMm);

    assert.throws(() => {
        withScopedGridSettings({ ...prev.grid, enabled: true, spacingMm: 9 }, () => {
            assert.equal(getSettings().grid.spacingMm, 9);
            throw new Error('boom');
        });
    }, /boom/);
    assert.equal(getSettings().grid.enabled, prev.grid.enabled);
    assert.equal(getSettings().grid.spacingMm, prev.grid.spacingMm);
});

test('tree structureStyle ignores manual Support Studio grid.enabled', () => {
    initializeBVH();
    resetStore();
    resetKickstandsInState();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = true;
        settings.grid.minBranchAngleDeg = 60;
        settings.grid.spacingMm = 4.0;
        setSettings(settings);

        const hostIsland: DetectedIsland = {
            id: 'host-minima',
            source: 'minima',
            class: 'voxelOnly',
            contact: new THREE.Vector3(0, 0, 12),
            baseZ: 12,
            areaMm2: 1.0,
        };
        const overhang: DetectedIsland = {
            id: 'oh-side',
            source: 'overhang',
            class: 'voxelOnly',
            contact: new THREE.Vector3(3.4, 0, 18),
            baseZ: 18,
            areaMm2: 2.0,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints([
                { x: 3.3, y: 0, z: 18 },
                { x: 3.5, y: 0, z: 18 },
            ]),
        };

        const plan = computeAutoSupportPlan(
            [hostIsland, overhang],
            'tree-ignores-grid',
            {
                structureStyle: 'tree',
                leafFanMaxAngleDeg: 45,
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
            },
        );
        assert.ok(plan);
        assert.ok(
            plan.result.placed.leaf + plan.result.placed.branch >= 1,
            'tree mode places >30° fan leaf or branch even when manual grid is enabled',
        );
        assert.equal(getSettings().grid.enabled, true, 'manual grid setting is unchanged after run');
    } finally {
        setSettings(prev);
        resetStore();
        resetKickstandsInState();
    }
});

test('lattice structureStyle sends straight contact columns into a dense bottom lattice', () => {
    initializeBVH();
    resetStore();
    resetKickstandsInState();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);

        const spacingMm = 6.0;
        const plate = makeFlatPlateIsland('lat-plate', 9, 18, 0.75);
        const plan = computeAutoSupportPlan(
            [plate],
            'lattice-model',
            {
                structureStyle: 'lattice',
                latticeSpacingMm: spacingMm,
                stabilizationEnabled: false,
                coverageTargetPercent: 95,
            },
        );
        assert.ok(plan);
        assert.equal('lattices' in plan.support, false, 'no private lattice geometry collection is written');

        const trunks = Object.values(plan.support.trunks);
        const contactTrunks = trunks.filter((trunk) => trunk.contactCone);
        assert.ok(contactTrunks.length >= 20, `every contact gets a straight column (${contactTrunks.length})`);
        for (const trunk of contactTrunks) {
            const root: Roots | undefined = plan.support.roots[trunk.rootId];
            assert.ok(root, 'every contact column has a plate root');
            const top = trunk.segments[trunk.segments.length - 1]?.topJoint?.pos;
            assert.ok(top, 'contact column reaches its socket');
            assert.equal(root.transform.pos.z, 0, 'contact column starts on the plate');
            assert.ok(Math.hypot(root.transform.pos.x - top.x, root.transform.pos.y - top.y) < 1e-6,
                'contact column has no fanning: it is vertical above its root');
        }

        const latticePosts = trunks.filter((trunk) => !trunk.contactCone);
        assert.ok(latticePosts.length >= 4, `bottom lattice adds floor-filled columns (${latticePosts.length})`);
        for (const post of latticePosts) {
            const postRoot: Roots | undefined = plan.support.roots[post.rootId];
            assert.ok(postRoot, 'every lattice post has a real plate root');
            assert.equal(postRoot.transform.pos.z, 0, 'posts stand on the plate');
            assert.ok(isOnLattice(postRoot.transform.pos.x, spacingMm));
            assert.ok(isOnLattice(postRoot.transform.pos.y, spacingMm));
            assert.ok(post.segments.length >= 1);
        }

        const latticeTopZ = Math.max(
            0,
            ...latticePosts.flatMap((post) => post.segments.map((segment) => segment.topJoint?.pos.z ?? 0)),
        );
        const braces = Object.values(plan.support.braces);
        assert.ok(braces.length > 0, 'regular auto-bracing connects the bottom lattice');
        for (const brace of braces) {
            const start = plan.support.knots[brace.startKnotId];
            const end = plan.support.knots[brace.endKnotId];
            assert.ok(start && end, 'braces join ordinary knots');
            assert.ok(Math.abs(start.pos.z - end.pos.z) > 0.1, 'no horizontal rails; only diagonal braces');
            assert.ok(Math.max(start.pos.z, end.pos.z) <= latticeTopZ + 0.01,
                'shared bracing stays in the bottom lattice band');
            assert.equal(brace.generatedBy, 'autoBracing', 'lattice braces come from the shared bracing engine');
            assert.ok(brace.profile.diameter > 0);
        }
        assert.equal(Object.keys(plan.support.branches).length, 0,
            'contacts are straight columns, not top-fanned branches');
        assert.equal(getSettings().grid.enabled, false, 'manual grid setting stays off');
    } finally {
        setSettings(prev);
        resetStore();
        resetKickstandsInState();
    }
});

function maxLatticePostTopZ(plan: NonNullable<ReturnType<typeof computeAutoSupportPlan>>): number {
    let maxZ = 0;
    for (const post of Object.values(plan.support.trunks)) {
        if (post.contactCone) continue;
        for (const segment of post.segments) {
            maxZ = Math.max(maxZ, segment.topJoint?.pos.z ?? 0);
        }
    }
    return maxZ;
}

test('hybrid structureStyle builds a lower ordinary lattice scaffold than full lattice', () => {
    initializeBVH();
    resetStore();
    resetKickstandsInState();
    const prev = getSettings();
    try {
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);

        const spacingMm = 6.0;
        const plate = makeFlatPlateIsland('hyb-plate', 9, 20, 0.75);
        const hybridPlan = computeAutoSupportPlan(
            [plate],
            'hybrid-model',
            {
                structureStyle: 'hybrid',
                latticeSpacingMm: spacingMm,
                areaPerSupportMm2: 9,
                stabilizationEnabled: false,
                coverageTargetPercent: 95,
            },
        );
        assert.ok(hybridPlan);
        const hybridPosts = Object.values(hybridPlan.support.trunks).filter((trunk) => !trunk.contactCone);
        assert.ok(hybridPosts.length >= 4, 'hybrid mode commits a real post grid');
        assert.ok(
            Object.values(hybridPlan.support.braces).some((brace) => brace.generatedBy === 'autoBracing'),
            'hybrid mode uses the shared auto-bracing engine',
        );
        const hybridContactColumns = Object.values(hybridPlan.support.trunks).filter((trunk) => trunk.contactCone);
        assert.ok(hybridContactColumns.length >= 2, 'hybrid contacts are straight columns');

        resetStore();
        resetKickstandsInState();
        const fullPlan = computeAutoSupportPlan(
            [plate],
            'full-model',
            {
                structureStyle: 'lattice',
                latticeSpacingMm: spacingMm,
                areaPerSupportMm2: 9,
                stabilizationEnabled: false,
                coverageTargetPercent: 95,
            },
        );
        assert.ok(fullPlan);
        const fullPosts = Object.values(fullPlan.support.trunks).filter((trunk) => !trunk.contactCone);
        assert.ok(fullPosts.length >= 4);
        assert.ok(
            maxLatticePostTopZ(fullPlan) > maxLatticePostTopZ(hybridPlan),
            'full lattice fills higher toward the model than hybrid',
        );
        assert.equal(getSettings().grid.enabled, false, 'manual grid setting stays off');
    } finally {
        setSettings(prev);
        resetStore();
        resetKickstandsInState();
    }
});
