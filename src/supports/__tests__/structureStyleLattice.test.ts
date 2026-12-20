import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '@/utils/bvh';
import { createDefaultSettings } from '../Settings/types';
import { getSettings, setSettings, subscribeToSettings, withScopedGridSettings } from '../Settings/state';
import { resetKickstandsInState, resetStore } from '../state';
import { computeAutoSupportPlan } from '../autoSupport/autoPlace';
import { footprintFromPoints } from '../../volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';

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

test('withScopedGridSettings overrides grid without notifying and restores on return or throw', () => {
    const prev = getSettings();
    let notifications = 0;
    const unsub = subscribeToSettings(() => {
        notifications += 1;
    });
    try {
        const result = withScopedGridSettings({ ...prev.grid, enabled: !prev.grid.enabled, spacingMm: 7.5 }, () => {
            assert.equal(getSettings().grid.enabled, !prev.grid.enabled);
            assert.equal(getSettings().grid.spacingMm, 7.5);
            return 42;
        });
        assert.equal(result, 42);
        assert.equal(getSettings().grid.enabled, prev.grid.enabled);
        assert.equal(getSettings().grid.spacingMm, prev.grid.spacingMm);
        assert.equal(notifications, 0);

        assert.throws(() => {
            withScopedGridSettings({ ...prev.grid, enabled: true, spacingMm: 9 }, () => {
                assert.equal(getSettings().grid.spacingMm, 9);
                throw new Error('boom');
            });
        }, /boom/);
        assert.equal(getSettings().grid.enabled, prev.grid.enabled);
        assert.equal(getSettings().grid.spacingMm, prev.grid.spacingMm);
        assert.equal(notifications, 0);
    } finally {
        unsub();
    }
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

test('lattice structureStyle snaps trunks to latticeSpacingMm and generates cardinal braces with manual grid off', () => {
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
        const trunks = Object.values(plan.support.trunks);
        assert.ok(trunks.length >= 4, `expected at least 4 lattice trunks, got ${trunks.length}`);

        const onLatticeCount = trunks.filter((t) => {
            const root = plan.support.roots[t.rootId];
            return root && isOnLattice(root.transform.pos.x, spacingMm) && isOnLattice(root.transform.pos.y, spacingMm);
        }).length;
        assert.equal(onLatticeCount, trunks.length, 'every trunk root lies on the world lattice');

        const braces = Object.values(plan.support.braces);
        assert.ok(braces.length > 0, 'lattice mode generates braces between adjacent columns');
        assert.equal(getSettings().grid.enabled, false, 'manual grid setting stays off');
    } finally {
        setSettings(prev);
        resetStore();
        resetKickstandsInState();
    }
});

test('hybrid structureStyle snaps lattice base trunks, fans organic canopy members, and braces columns', () => {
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
        const plan = computeAutoSupportPlan(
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
        assert.ok(plan);
        const trunks = Object.values(plan.support.trunks);
        assert.ok(trunks.length >= 2, `expected hybrid lattice trunks, got ${trunks.length}`);

        const onLatticeCount = trunks.filter((t) => {
            const root = plan.support.roots[t.rootId];
            return root && isOnLattice(root.transform.pos.x, spacingMm) && isOnLattice(root.transform.pos.y, spacingMm);
        }).length;
        assert.equal(onLatticeCount, trunks.length, 'every hybrid base trunk root lies on the world lattice');

        const canopyMembers = Object.keys(plan.support.leaves).length + Object.keys(plan.support.branches).length;
        assert.ok(canopyMembers > 0, 'hybrid mode fans upper contacts into leaves/branches');
        assert.ok(Object.keys(plan.support.braces).length > 0, 'hybrid mode braces lattice base columns');
        assert.equal(getSettings().grid.enabled, false, 'manual grid setting stays off');
    } finally {
        setSettings(prev);
        resetStore();
        resetKickstandsInState();
    }
});
