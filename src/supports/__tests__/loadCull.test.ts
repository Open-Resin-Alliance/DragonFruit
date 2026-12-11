import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import {
    cullLoadSurplusStandaloneOverhangs,
    placeOneCandidate,
    resolveCavityBridgeMaxSpanMm,
    shouldAllowExteriorLongBridgeRescue,
} from '../autoSupport/autoPlace';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import type { CandidatePoint, ForestLedgerEntry } from '../autoSupport/types';
import { createDefaultSettings } from '../Settings/types';
import { setSettings } from '../Settings/state';
import type { SupportState } from '../types';

function draftWithStandalone(): SupportState {
    const draft = {
        roots: {}, trunks: {}, branches: {}, leaves: {}, twigs: {}, sticks: {},
        braces: {}, anchors: {}, kickstands: {}, knots: {},
        selectedId: null, selectedCategory: null,
        hoveredId: null, hoveredCategory: 'none', interactionWarning: null,
    } as unknown as SupportState;
    (draft.roots as Record<string, unknown>).root = {
        id: 'root', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2, diskHeight: 0.5, coneHeight: 1,
    };
    (draft.trunks as Record<string, unknown>).t = {
        id: 't', modelId: 'm', rootId: 'root', origin: 'standalone',
        segments: [{
            id: 'seg', diameter: 1,
            bottomJoint: { id: 'b', pos: { x: 0, y: 0, z: 0 }, diameter: 1 },
            topJoint: { id: 'top', pos: { x: 0, y: 0, z: 10 }, diameter: 1 },
        }],
        contactCone: {
            id: 'cone', pos: { x: 0, y: 0, z: 10 }, normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1, lengthMm: 2, penetrationMm: 0.1 },
        },
    };
    return draft;
}

function island(id: string, areaMm2: number): DetectedIsland {
    const points = [
        { x: -0.25, y: -0.25 }, { x: 0, y: -0.25 }, { x: 0.25, y: -0.25 },
        { x: -0.25, y: 0 }, { x: 0, y: 0 }, { x: 0.25, y: 0 },
        { x: -0.25, y: 0.25 }, { x: 0, y: 0.25 }, { x: 0.25, y: 0.25 },
    ];
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        areaMm2,
        contactVoxels: footprintFromPoints(points),
    };
}

const LEDGER: ForestLedgerEntry[] = [{
    displayId: 'o217-a', kind: 'trunk', entityId: 't', areaMm2: 0.53,
    zHeight: 10, preset: 'structure', bandShaftMm: 1,
}];

test('a bare standalone overhang pillar on a non-deficit island is culled', () => {
    const result = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [island('o217', 0.53)], 'm', 5.5,
    );
    assert.deepEqual(result.removed, ['o217-a']);
    assert.equal(Object.keys(result.draft.trunks).length, 0);
    assert.equal(Object.keys(result.draft.roots).length, 0);
    assert.equal(result.ledger.length, 0);
});

test('a sub-0.75 mm² sliver is culled even when its contact is not credited to the island row', () => {
    // The eye-socket case: the pillar's tip does not land on the region's own
    // footprint, so the load budget sees demand with no capacity and calls it a
    // deficit. A sliver that small is not a load path either way.
    const misplaced = island('o217', 0.5);
    misplaced.contactVoxels = footprintFromPoints([
        { x: 99.75, y: -0.25 }, { x: 100, y: -0.25 }, { x: 100.25, y: -0.25 },
        { x: 99.75, y: 0 }, { x: 100, y: 0 }, { x: 100.25, y: 0 },
        { x: 99.75, y: 0.25 }, { x: 100, y: 0.25 }, { x: 100.25, y: 0.25 },
    ]);
    const result = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [misplaced], 'm', 5.5,
    );
    assert.deepEqual(result.removed, ['o217-a']);
});

test('a 2 mm² overhang keeps its standalone pillar', () => {
    const result = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [island('o217', 2)], 'm', 5.5,
    );
    assert.deepEqual(result.removed, []);
});

test('a standalone pillar carrying a real deficit stays', () => {
    const result = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [island('o217', 50)], 'm', 5.5,
    );
    assert.deepEqual(result.removed, []);
    assert.equal(Object.keys(result.draft.trunks).length, 1);
});

test('a start island keeps its standalone pillar even when the load is small', () => {
    const startIsland = { ...island('o217', 0.53), startIsland: true };
    const result = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [startIsland], 'm', 5.5,
    );
    assert.deepEqual(result.removed, []);
});

test('a hosted standalone trunk is not culled', () => {
    const draft = draftWithStandalone();
    (draft.knots as Record<string, unknown>).leafKnot = {
        id: 'leafKnot', parentShaftId: 'seg', t: 0.9, pos: { x: 0, y: 0, z: 9 }, diameter: 1,
    };
    (draft.leaves as Record<string, unknown>).hostedLeaf = {
        id: 'hostedLeaf',
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: 'leafKnot',
        contactCone: {
            id: 'hostedLeafCone',
            pos: { x: 1.5, y: 0, z: 11 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 0.8, lengthMm: 2, penetrationMm: 0.1 },
        },
    };
    const result = cullLoadSurplusStandaloneOverhangs(
        draft, LEDGER, [island('o217', 0.53)], 'm', 5.5,
    );
    assert.deepEqual(result.removed, []);
    assert.equal(Object.keys(result.draft.trunks).length, 1);
});

test('4D-1: prominent overhang spike (prominenceMm >= 0.35) is exempt from load-surplus cull', () => {
    const spike = { ...island('o217', 0.45), prominenceMm: 0.45 };
    const result = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [spike], 'm', 5.5,
    );
    assert.deepEqual(result.removed, []);
    assert.equal(Object.keys(result.draft.trunks).length, 1);
});

test('4I2-2: load-surplus cull preserves stepped boss < 0.75 mm² 0.60 mm below larger overhang when unsupported below, and preserves overhangs with covered prominenceMm >= 0.35', () => {
    const boss = island('o217', 0.40); // baseZ = 10, contact = (0, 0, 10)
    const upper = {
        ...island('o-upper', 12.0),
        contact: new THREE.Vector3(0.8, 0, 10.60),
        baseZ: 10.60,
    };
    const draft = draftWithStandalone();
    (draft.roots as Record<string, unknown>).rootUpper = {
        id: 'rootUpper', modelId: 'm', transform: { pos: { x: 0.8, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 2, diskHeight: 0.5, coneHeight: 1,
    };
    (draft.trunks as Record<string, unknown>).tUpper = {
        id: 'tUpper', modelId: 'm', rootId: 'rootUpper', origin: 'standalone',
        segments: [{
            id: 'segUpper', diameter: 1,
            bottomJoint: { id: 'bU', pos: { x: 0.8, y: 0, z: 0 }, diameter: 1 },
            topJoint: { id: 'topU', pos: { x: 0.8, y: 0, z: 10.60 }, diameter: 1 },
        }],
        contactCone: {
            id: 'coneUpper', pos: { x: 0.8, y: 0, z: 10.60 }, normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.3, bodyDiameterMm: 1, lengthMm: 2, penetrationMm: 0.1 },
        },
    };
    const ledger: ForestLedgerEntry[] = [
        ...LEDGER,
        { displayId: 'o-upper-a', kind: 'trunk', entityId: 'tUpper', areaMm2: 12.0, zHeight: 10.60, preset: 'structure', bandShaftMm: 1 },
    ];
    const bossRes = cullLoadSurplusStandaloneOverhangs(draft, ledger, [boss, upper], 'm', 5.5);
    assert.deepEqual(bossRes.removed, [], 'stepped boss 0.60 mm below upper overhang is preserved when no other support sits at <= baseZ + 0.35');
    assert.equal(Object.keys(bossRes.draft.trunks).length, 2);

    // Also preserve when coveredByOverhangId member supplies prominenceMm >= 0.35
    const coveredSpikeParent = island('o217', 0.45);
    const coveredMinima: DetectedIsland = {
        id: 'm-cov',
        source: 'minima',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        prominenceMm: 0.40,
        coveredByOverhangId: 'o217',
    };
    const promRes = cullLoadSurplusStandaloneOverhangs(
        draftWithStandalone(), LEDGER, [coveredSpikeParent, coveredMinima], 'm', 5.5,
    );
    assert.deepEqual(promRes.removed, [], 'overhang backed by >= 0.35 prominenceMm member is exempt from cull');
});

function emptyDraft(): SupportState {
    return {
        roots: {}, trunks: {}, branches: {}, leaves: {}, twigs: {}, sticks: {},
        braces: {}, anchors: {}, kickstands: {}, knots: {},
        selectedId: null, selectedCategory: null,
        hoveredId: null, hoveredCategory: 'none', interactionWarning: null,
    } as unknown as SupportState;
}

function addOverhangStick(
    draft: SupportState,
    id: string,
    opts?: { origin?: string; upperZ?: number; lowerZ?: number; x?: number; y?: number; withOrphanKnot?: boolean },
): void {
    const x = opts?.x ?? 0;
    const y = opts?.y ?? 0;
    const lowerZ = opts?.lowerZ ?? 2;
    const upperZ = opts?.upperZ ?? 10;
    (draft.sticks as Record<string, unknown>)[id] = {
        id,
        modelId: 'm',
        ...(opts?.origin !== undefined ? { origin: opts.origin } : { origin: 'overhang' }),
        segments: [{
            id: `${id}-seg`,
            diameter: 0.8,
            bottomJoint: { id: `${id}-bj`, pos: { x, y, z: lowerZ }, diameter: 0.8 },
            topJoint: { id: `${id}-tj`, pos: { x, y, z: upperZ }, diameter: 0.8 },
        }],
        contactConeA: {
            id: `${id}-coneA`,
            pos: { x, y, z: upperZ },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.22, bodyDiameterMm: 0.8, lengthMm: 2.0, penetrationMm: 0.1 },
        },
        contactConeB: {
            id: `${id}-coneB`,
            pos: { x, y, z: lowerZ },
            normal: { x: 0, y: 0, z: 1 },
            profile: { type: 'disk', contactDiameterMm: 0.22, bodyDiameterMm: 0.8, lengthMm: 2.0, penetrationMm: 0.1 },
        },
    };
    if (opts?.withOrphanKnot) {
        (draft.knots as Record<string, unknown>)[`${id}-knot`] = {
            id: `${id}-knot`,
            parentShaftId: `${id}-seg`,
            t: 0.5,
            pos: { x, y, z: (lowerZ + upperZ) * 0.5 },
            diameter: 0.8,
        };
    }
}

function addOverhangTwig(
    draft: SupportState,
    id: string,
    opts?: { origin?: string; upperZ?: number; lowerZ?: number; x?: number; y?: number; withOrphanKnot?: boolean },
): void {
    const x = opts?.x ?? 0;
    const y = opts?.y ?? 0;
    const lowerZ = opts?.lowerZ ?? 8;
    const upperZ = opts?.upperZ ?? 10;
    (draft.twigs as Record<string, unknown>)[id] = {
        id,
        modelId: 'm',
        ...(opts?.origin !== undefined ? { origin: opts.origin } : { origin: 'overhang' }),
        segments: [{
            id: `${id}-seg`,
            diameter: 0.3,
            bottomJoint: { id: `${id}-bj`, pos: { x, y, z: lowerZ }, diameter: 0.3 },
            topJoint: { id: `${id}-tj`, pos: { x, y, z: upperZ }, diameter: 0.3 },
        }],
        contactDiskA: {
            id: `${id}-diskA`,
            pos: { x, y, z: upperZ },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            coneAxis: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.22, bodyDiameterMm: 0.3, lengthMm: 0.8, penetrationMm: 0.1 },
            contactDiameterMm: 0.22,
        },
        contactDiskB: {
            id: `${id}-diskB`,
            pos: { x, y, z: lowerZ },
            surfaceNormal: { x: 0, y: 0, z: 1 },
            coneAxis: { x: 0, y: 0, z: 1 },
            profile: { type: 'disk', contactDiameterMm: 0.22, bodyDiameterMm: 0.3, lengthMm: 0.8, penetrationMm: 0.1 },
            contactDiameterMm: 0.22,
        },
    };
    if (opts?.withOrphanKnot) {
        (draft.knots as Record<string, unknown>)[`${id}-knot`] = {
            id: `${id}-knot`,
            parentShaftId: `${id}-seg`,
            t: 0.5,
            pos: { x, y, z: (lowerZ + upperZ) * 0.5 },
            diameter: 0.3,
        };
    }
}

test('PR-C4 Path 2b: non-start, non-interior overhang Stick and Twig on < 0.75 mm² surplus region are culled with owned knots cleaned up', () => {
    const stickDraft = draftWithStandalone();
    // Neighboring trunk already covers the island peel load; add a surplus overhang Stick with an unused owned knot.
    addOverhangStick(stickDraft, 'st1', { origin: 'overhang', withOrphanKnot: true });
    const stickLedger: ForestLedgerEntry[] = [
        { displayId: 'o106-neighbor', kind: 'trunk', entityId: 't', areaMm2: 0.50, zHeight: 9.5, preset: 'structure', bandShaftMm: 1 },
        { displayId: 'o106-a', kind: 'stick', entityId: 'st1', areaMm2: 0.50, zHeight: 10.0, preset: 'detail', bandShaftMm: 0.8 },
    ];
    const stickRes = cullLoadSurplusStandaloneOverhangs(
        stickDraft, stickLedger, [island('o106', 0.50)], 'm', 5.5,
    );
    assert.ok(stickRes.removed.includes('o106-a'), 'surplus sub-disc overhang stick must be culled');
    assert.equal(stickRes.draft.sticks.st1, undefined, 'culled stick removed from draft.sticks');
    assert.equal(stickRes.draft.knots['st1-knot'], undefined, 'owned unused knot cleaned up when stick is culled');
    assert.ok(!stickRes.ledger.some((e) => e.entityId === 'st1'), 'culled stick removed from ledger');

    const twigDraft = draftWithStandalone();
    addOverhangTwig(twigDraft, 'tw1', { origin: 'overhang', withOrphanKnot: true });
    const twigLedger: ForestLedgerEntry[] = [
        { displayId: 'o106-neighbor', kind: 'trunk', entityId: 't', areaMm2: 0.50, zHeight: 9.5, preset: 'structure', bandShaftMm: 1 },
        { displayId: 'o106-b', kind: 'twig', entityId: 'tw1', areaMm2: 0.50, zHeight: 10.0, preset: 'detail', bandShaftMm: 0.8 },
    ];
    const twigRes = cullLoadSurplusStandaloneOverhangs(
        twigDraft, twigLedger, [island('o106', 0.50)], 'm', 5.5,
    );
    assert.ok(twigRes.removed.includes('o106-b'), 'surplus sub-disc overhang twig must be culled');
    assert.equal(twigRes.draft.twigs.tw1, undefined, 'culled twig removed from draft.twigs');
    assert.equal(twigRes.draft.knots['tw1-knot'], undefined, 'owned unused knot cleaned up when twig is culled');
    assert.ok(!twigRes.ledger.some((e) => e.entityId === 'tw1'), 'culled twig removed from ledger');
});

test('PR-C4 Path 2b: preserves sole load-bearing sticks (positive deficit), startIsland, interior, >= 0.75 mm², hosted sticks, and non-overhang sticks', () => {
    const stickLedger = (areaMm2: number): ForestLedgerEntry[] => [{
        displayId: 'o106-a', kind: 'stick', entityId: 'st1', areaMm2, zHeight: 10.0, preset: 'detail', bandShaftMm: 0.8,
    }];

    // 1. Sole load-bearing overhang stick carrying positive deficit from upper shelf above it.
    {
        const draft = emptyDraft();
        addOverhangStick(draft, 'st1', { origin: 'overhang' });
        const lower = island('o106', 0.50);
        const upperCarried: DetectedIsland = {
            ...island('o-upper', 6.0),
            contact: new THREE.Vector3(0, 0, 14),
            baseZ: 14,
        };
        const res = cullLoadSurplusStandaloneOverhangs(draft, stickLedger(0.50), [lower, upperCarried], 'm', 5.5);
        assert.deepEqual(res.removed, [], 'sole load-bearing overhang stick with positive deficit must be preserved');
        assert.ok(res.draft.sticks.st1, 'sole load-bearing stick stays in draft');
    }

    // 2. startIsland stick is preserved.
    {
        const draft = emptyDraft();
        addOverhangStick(draft, 'st1', { origin: 'overhang' });
        const startIsl = { ...island('o106', 0.45), startIsland: true };
        const res = cullLoadSurplusStandaloneOverhangs(draft, stickLedger(0.45), [startIsl], 'm', 5.5);
        assert.deepEqual(res.removed, [], 'startIsland stick must be preserved');
        assert.ok(res.draft.sticks.st1);
    }

    // 3. interior: true cavity stick is preserved.
    {
        const draft = emptyDraft();
        addOverhangStick(draft, 'st1', { origin: 'overhang' });
        const interiorIsl = { ...island('o106', 0.45), interior: true };
        const res = cullLoadSurplusStandaloneOverhangs(draft, stickLedger(0.45), [interiorIsl], 'm', 5.5);
        assert.deepEqual(res.removed, [], 'interior cavity stick must be preserved');
        assert.ok(res.draft.sticks.st1);
    }

    // 4. Larger overhang (areaMm2 >= 0.75 mm²) is preserved (including exact 0.75 boundary).
    for (const area of [0.75, 0.90]) {
        const draft = emptyDraft();
        addOverhangStick(draft, 'st1', { origin: 'overhang' });
        const res = cullLoadSurplusStandaloneOverhangs(draft, stickLedger(area), [island('o106', area)], 'm', 5.5);
        assert.deepEqual(res.removed, [], `stick on areaMm2=${area} >= 0.75 must be preserved`);
        assert.ok(res.draft.sticks.st1);
    }

    // 5. Hosted stick with attachment (countAttachmentsOnHost > 0) is preserved.
    {
        const draft = emptyDraft();
        addOverhangStick(draft, 'st1', { origin: 'overhang', withOrphanKnot: true });
        (draft.leaves as Record<string, unknown>).hostedLeaf = {
            id: 'hostedLeaf',
            modelId: 'm',
            origin: 'overhang',
            parentKnotId: 'st1-knot',
            contactCone: {
                id: 'hostedLeafCone',
                pos: { x: 1.5, y: 0, z: 11 },
                normal: { x: 0, y: 0, z: -1 },
                profile: { type: 'disk', contactDiameterMm: 0.25, bodyDiameterMm: 0.6, lengthMm: 2, penetrationMm: 0.1 },
            },
        };
        const res = cullLoadSurplusStandaloneOverhangs(draft, stickLedger(0.45), [island('o106', 0.45)], 'm', 5.5);
        assert.deepEqual(res.removed, [], 'hosted stick with attached leaf must be preserved');
        assert.ok(res.draft.sticks.st1);
    }

    // 6. Non-overhang origin stick (e.g. island/stabilizer) is preserved.
    for (const nonOverhangOrigin of ['island', 'stabilizer'] as const) {
        const draft = emptyDraft();
        addOverhangStick(draft, 'st1', { origin: nonOverhangOrigin });
        const res = cullLoadSurplusStandaloneOverhangs(draft, stickLedger(0.45), [island('o106', 0.45)], 'm', 5.5);
        assert.deepEqual(res.removed, [], `stick with origin=${nonOverhangOrigin} must be preserved`);
        assert.ok(res.draft.sticks.st1);
    }
});

test('PR-C4 Path 3: shouldAllowExteriorLongBridgeRescue & resolveCavityBridgeMaxSpanMm gate 12->42 mm override on sub-disc / tip-shrunk exterior overhangs while preserving starts, interiors, and >= 0.75 mm² overhangs', () => {
    // Sub-disc (< 0.75 mm²) exterior non-start overhang -> blocked (stays at MAX_CAVITY_BRIDGE_MM = 12 mm).
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 0.45,
        cappedBridgeTipMm: 0.28,
        bandTipDiameterMm: 0.28,
    }), false);
    assert.equal(resolveCavityBridgeMaxSpanMm({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 0.45,
        cappedBridgeTipMm: 0.28,
        bandTipDiameterMm: 0.28,
        bridgeKind: 'stick',
        maxHorizSpanMm: 1.0,
        modelExtentMm: 220,
    }), 12);

    // Undefined islandAreaMm2 (treated as 0 < 0.75) exterior non-start overhang -> blocked (stays at 12 mm).
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: undefined,
        cappedBridgeTipMm: 0.28,
        bandTipDiameterMm: 0.28,
    }), false);
    assert.equal(resolveCavityBridgeMaxSpanMm({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: undefined,
        cappedBridgeTipMm: 0.28,
        bandTipDiameterMm: 0.28,
        bridgeKind: 'stick',
        maxHorizSpanMm: 1.0,
        modelExtentMm: 220,
    }), 12);

    // Tip-shrunk (cappedBridgeTipMm < bandTipDiameterMm) exterior non-start overhang even with >= 0.75 mm² -> blocked (12 mm).
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 1.5,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
    }), false);
    assert.equal(resolveCavityBridgeMaxSpanMm({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 1.5,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
        bridgeKind: 'stick',
        maxHorizSpanMm: 1.0,
        modelExtentMm: 220,
    }), 12);

    // Start island retains 42 mm rescue override even when < 0.75 mm² and tip-shrunk.
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: false,
        isStartIsland: true,
        source: 'overhang',
        islandAreaMm2: 0.30,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
    }), true);
    assert.equal(resolveCavityBridgeMaxSpanMm({
        interior: false,
        isStartIsland: true,
        source: 'overhang',
        islandAreaMm2: 0.30,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
        bridgeKind: 'stick',
        maxHorizSpanMm: 1.0,
        modelExtentMm: 220,
    }), 42);

    // Interior cavity candidate retains rescue eligibility even when < 0.75 mm² and tip-shrunk.
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: true,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 0.30,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
    }), true);

    // Full-size (>= 0.75 mm²) exterior overhang with un-shrunk tip retains 42 mm override (including exact 0.75 boundary).
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 0.75,
        cappedBridgeTipMm: 0.28,
        bandTipDiameterMm: 0.28,
    }), true);
    assert.equal(resolveCavityBridgeMaxSpanMm({
        interior: false,
        isStartIsland: false,
        source: 'overhang',
        islandAreaMm2: 0.75,
        cappedBridgeTipMm: 0.28,
        bandTipDiameterMm: 0.28,
        bridgeKind: 'stick',
        maxHorizSpanMm: 1.0,
        modelExtentMm: 220,
    }), 42);

    // Non-overhang source retains 42 mm override.
    assert.equal(shouldAllowExteriorLongBridgeRescue({
        interior: false,
        isStartIsland: false,
        source: 'voxel',
        islandAreaMm2: 0.30,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
    }), true);
    assert.equal(resolveCavityBridgeMaxSpanMm({
        interior: false,
        isStartIsland: false,
        source: 'voxel',
        islandAreaMm2: 0.30,
        cappedBridgeTipMm: 0.22,
        bandTipDiameterMm: 0.28,
        bridgeKind: 'stick',
        maxHorizSpanMm: 1.0,
        modelExtentMm: 220,
    }), 42);
});

function buildTwoSlabBridgeMesh(): THREE.Mesh {
    // Lower slab: 80x80x10 mm (Z = 2..12), Upper slab: 80x80x70 mm (Z = 30..100).
    // Vertical gap between slabs is 18 mm (> MAX_CAVITY_BRIDGE_MM = 12 mm, <= 0.20 * extent ≈ 23 mm).
    const lower = new THREE.BoxGeometry(80, 80, 10);
    lower.translate(0, 0, 7);
    const upper = new THREE.BoxGeometry(80, 80, 70);
    upper.translate(0, 0, 65);
    const lNon = lower.toNonIndexed();
    const uNon = upper.toNonIndexed();
    const lPos = lNon.getAttribute('position').array as Float32Array;
    const uPos = uNon.getAttribute('position').array as Float32Array;
    const mergedPos = new Float32Array(lPos.length + uPos.length);
    mergedPos.set(lPos, 0);
    mergedPos.set(uPos, lPos.length);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
    geo.computeVertexNormals();
    initializeBVH();
    accelerateGeometry(geo);
    const mesh = new THREE.Mesh(geo);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('PR-C4 Path 3: placeOneCandidate preserves interior > 12 mm cavity stick while blocking exterior sub-disc / tip-shrunk > 12 mm stick', () => {
    const appSettings = createDefaultSettings();
    appSettings.grid.enabled = false;
    setSettings(appSettings);
    const autoSettings = {
        ...createDefaultAutoSupportSettings(),
        sizingPreset: 'structure' as const, // band tipContactDiameterMm = 0.28 mm
    };
    const mesh = buildTwoSlabBridgeMesh();

    const makeCand = (overrides: Partial<CandidatePoint>): CandidatePoint => ({
        id: 'o106-a',
        islandId: 'o106',
        tipPos: { x: 0, y: 0, z: 30 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 0.45,
        zHeight: 30,
        priority: 1,
        interior: false,
        ...overrides,
    });

    // 1. Sub-disc (< 0.75 mm²) exterior non-start overhang: 18 mm stick blocked (> 12 mm).
    {
        const cand = makeCand({ islandAreaMm2: 0.45, isStart: false });
        const out = placeOneCandidate(cand, emptyDraft(), autoSettings, undefined, mesh, undefined, true, new WeakSet([cand]));
        assert.notEqual(out.kind, 'stick', 'sub-disc exterior overhang must not expand bridge cap beyond 12 mm');
        assert.equal(Object.keys(out.draft.sticks).length, 0);
    }

    // 2. Tip-shrunk (0.22 < 0.28 band tip) exterior non-start overhang even when >= 0.75 mm²: 18 mm stick blocked.
    {
        const cand = makeCand({ islandAreaMm2: 2.0, tipDiameterMm: 0.22, isStart: false });
        const out = placeOneCandidate(cand, emptyDraft(), autoSettings, undefined, mesh, undefined, true, new WeakSet([cand]));
        assert.notEqual(out.kind, 'stick', 'tip-shrunk exterior overhang must not expand bridge cap beyond 12 mm');
        assert.equal(Object.keys(out.draft.sticks).length, 0);
    }

    // 3. Interior cavity candidate retains > 12 mm bridge placement even when < 0.75 mm².
    {
        const cand = makeCand({ islandAreaMm2: 0.45, interior: true, isStart: false });
        const out = placeOneCandidate(cand, emptyDraft(), autoSettings, undefined, mesh, undefined, true, new WeakSet([cand]));
        assert.equal(out.kind, 'stick', 'interior cavity bridge must remain untouched');
        assert.equal(Object.keys(out.draft.sticks).length, 1);
    }
});
