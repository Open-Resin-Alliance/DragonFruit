import assert from 'node:assert/strict';
import test from 'node:test';

import { computeForestDiameterProfile } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { syncContactConeDiameters } from '../autoSupport/autoPlace';
import { applySizingOverridesToSettings } from '../autoSupport/parameterSizing';
import { encodeSupportSettingsHex, decodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import { createDefaultSettings } from '../Settings/types';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import type { Branch, Knot, Roots, SupportState, Trunk } from '../types';

function createRoot(id: string, modelId: string, x: number, y = 0): Roots {
    return {
        id,
        modelId,
        transform: { pos: { x, y, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 3,
        diskHeight: 0.5,
        coneHeight: 0.5,
    };
}

function createTrunk(id: string, modelId: string, rootId: string, segmentId: string, x: number, y = 0, topZ = 10, shaftDia = 0.8): Trunk {
    return {
        id,
        typeId: 'trunk',
        modelId,
        rootId,
        segments: [
            {
                id: segmentId,
                diameter: shaftDia,
                bottomJoint: { id: `${segmentId}-bottom`, pos: { x, y, z: 1 }, diameter: shaftDia + 0.2 },
                topJoint: { id: `${segmentId}-top`, pos: { x, y, z: topZ }, diameter: shaftDia + 0.2 },
            },
        ],
    };
}

function createBranch(id: string, modelId: string, parentKnotId: string, diameter: number): Branch {
    return {
        id,
        typeId: 'branch',
        modelId,
        parentKnotId,
        segments: [{ id: `${id}-seg`, diameter }],
    };
}

function createEmptySnapshot(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        selectedCategory: null,
        hoveredId: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    };
}

test('lone trunk keeps its placed diameter', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 0.8);

    const resized = computeForestDiameterProfile(s);
    assert.equal(resized.trunks['t1'].segments[0].diameter, 0.8, 'no branches → no thickening');
});

test('a trunk carrying four branches thickens to the branch diameter below the knots', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 0.8);

    const knot: Knot = { id: 'k1', parentShaftId: 'seg-1', t: 0.5, pos: { x: 0, y: 0, z: 5.5 }, diameter: 1.0 };
    s.knots['k1'] = knot;
    for (let i = 0; i < 4; i++) {
        s.branches[`b${i}`] = createBranch(`b${i}`, 'm', 'k1', 1.0);
    }

    const resized = computeForestDiameterProfile(s);
    const segments = resized.trunks['t1'].segments;
    assert.ok(segments.length >= 2, `shaft split at the branch knot (${segments.length} segments)`);
    // Bottom segment (below the 1.0mm branch attachments) matches the
    // fattest member — no per-attachment growth (a count-based bulge read
    // as a thick shaft under a thin canopy on uniform chunk trees).
    assert.equal(segments[0].diameter, 1.0, 'below the branch knots → branch demand');
    assert.equal(segments[segments.length - 1].diameter, 0.8, 'tip section stays at placed diameter');

    // The knot is rehosted onto the split segment at t=1 without moving.
    const k = resized.knots['k1'];
    assert.ok(k, 'knot survives');
    assert.equal(k.t, 1);
    assert.deepEqual(k.pos, { x: 0, y: 0, z: 5.5 }, 'knot position unchanged');
});

test('a trunk hosting fan leaves thickens to the leaf diameter', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 0.8);

    // Auto fan/merge knots carry no `t` — the demand must still apply to
    // the knot's segment.
    s.knots['k1'] = { id: 'k1', parentShaftId: 'seg-1', pos: { x: 0, y: 0, z: 5.5 }, diameter: 0.9 };
    for (let i = 0; i < 4; i++) {
        s.leaves[`l${i}`] = {
            id: `l${i}`,
            modelId: 'm',
            parentKnotId: 'k1',
            contactCone: {
                id: `cone-${i}`,
                pos: { x: 0, y: 0, z: 8 },
                normal: { x: 0, y: 0, z: 1 },
                profile: {
                    type: 'disk',
                    contactDiameterMm: 0.4,
                    bodyDiameterMm: 1.0,
                    lengthMm: 2.5,
                    penetrationMm: 0,
                    diskThicknessMm: 0.1,
                    maxStandoffMm: 1.5,
                    standoffAngleThreshold: Math.PI / 4,
                },
            },
        };
    }

    const resized = computeForestDiameterProfile(s);
    const trunk = resized.trunks['t1'];
    assert.ok(trunk.segments.every((seg) => seg.diameter >= 1.0 - 1e-9),
        `leaf host thickens to the leaf body diameter (${trunk.segments[0].diameter})`);
});

test('forest resize is deterministic and pure', () => {
    const make = () => {
        const s = createEmptySnapshot();
        s.roots['r1'] = createRoot('r1', 'm', 0);
        s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 0.8);
        s.knots['k1'] = { id: 'k1', parentShaftId: 'seg-1', t: 0.5, pos: { x: 0, y: 0, z: 5.5 }, diameter: 1.0 };
        s.branches['b1'] = createBranch('b1', 'm', 'k1', 1.0);
        return s;
    };

    const a = computeForestDiameterProfile(make());
    const b = computeForestDiameterProfile(make());
    // Segment ids from the split are UUIDs — determinism is geometric.
    const stripIds = (o: unknown): string => JSON.stringify(o, (k, v) => (k === 'id' ? undefined : v));
    assert.equal(stripIds(a), stripIds(b));

    // The input snapshot is untouched (pure).
    const input = make();
    const inputSegDia = input.trunks['t1'].segments[0].diameter;
    computeForestDiameterProfile(input);
    assert.equal(input.trunks['t1'].segments[0].diameter, inputSegDia, 'input not mutated');
});

test('syncContactConeDiameters scales lagging cone bodies up to resized shafts', () => {
    // The resize pass thickens the shaft AFTER the cone is built: the cone
    // body keeps its placed diameter and renders as a step under the tip.
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = {
        ...createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 1.6),
        contactCone: {
            id: 'cone-t1',
            pos: { x: 0, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.28,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    const synced = syncContactConeDiameters(s);
    assert.equal(synced.trunks['t1'].contactCone?.profile?.bodyDiameterMm, 1.6, 'cone body matches the resized shaft');
    assert.equal(synced.trunks['t1'].contactCone!.profile!.contactDiameterMm, 0.28,
        'contact stays at its placed diameter when the host shaft widens');
});

test('syncContactConeDiameters still clamps oversized cone bodies down', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = {
        ...createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 1.5),
        contactCone: {
            id: 'cone-t1',
            pos: { x: 0, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.28,
                bodyDiameterMm: 1.8,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    const synced = syncContactConeDiameters(s);
    assert.equal(synced.trunks['t1'].contactCone?.profile?.bodyDiameterMm, 1.5, 'oversized cone clamped to the shaft');
    assert.equal(synced.trunks['t1'].contactCone!.profile!.contactDiameterMm, 0.28,
        'contact stays at its placed diameter when the shaft clamps');
});

test('syncContactConeDiameters lifts leaf cones to thickened hosts', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 1.6);
    s.knots['k1'] = { id: 'k1', parentShaftId: 'seg-1', pos: { x: 0, y: 0, z: 5.5 }, diameter: 1.0 };
    s.leaves['l1'] = {
        id: 'l1',
        modelId: 'm',
        parentKnotId: 'k1',
        contactCone: {
            id: 'cone-l1',
            pos: { x: 1, y: 0, z: 8 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.28,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    const synced = syncContactConeDiameters(s);
    assert.equal(synced.leaves['l1'].contactCone?.profile?.bodyDiameterMm, 1.12,
        'leaf cone body stays member-proportioned (0.7× host shaft) instead of bloating to full trunk width');
    assert.equal(synced.leaves['l1'].contactCone!.profile!.contactDiameterMm, 0.28,
        'leaf contact stays at its placed diameter when its body thickens');
});

test('syncContactConeDiameters refuses a cone widening that would hit a neighbor', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 1.6);
    s.knots['k1'] = { id: 'k1', parentShaftId: 'seg-1', pos: { x: 0, y: 0, z: 5.5 }, diameter: 1.0 };
    s.leaves['l1'] = {
        id: 'l1',
        modelId: 'm',
        parentKnotId: 'k1',
        contactCone: {
            id: 'cone-l1',
            pos: { x: 1, y: 0, z: 8 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.28,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };
    // A neighbor shaft sits between the old and widened cone envelopes.
    s.roots['r2'] = createRoot('r2', 'm', 0, 0.6);
    s.trunks['t2'] = createTrunk('t2', 'm', 'r2', 'seg-2', 0, 0.6, 8, 0.1);

    const synced = syncContactConeDiameters(s);
    assert.equal(synced.leaves['l1'].contactCone?.profile.bodyDiameterMm, 1.0,
        'widening is refused when the new cone would cross the neighbor');
});

test('syncContactConeDiameters is a no-op when bodies already match', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = {
        ...createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 1.0),
        contactCone: {
            id: 'cone-t1',
            pos: { x: 0, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.35,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    assert.equal(syncContactConeDiameters(s), s, 'matching forest returned untouched');
});

test('computeForestDiameterProfile scoped to model-b resizes model-b while leaving model-a untouched', () => {
    const s = createEmptySnapshot();
    // Model A: loaded trunk with 4 fat branches
    s.roots['ra'] = createRoot('ra', 'model-a', -10);
    s.trunks['ta'] = createTrunk('ta', 'model-a', 'ra', 'seg-a', -10, 0, 10, 0.8);
    s.knots['ka'] = { id: 'ka', parentShaftId: 'seg-a', t: 0.5, pos: { x: -10, y: 0, z: 5.5 }, diameter: 1.0 };
    for (let i = 0; i < 4; i++) {
        s.branches[`ba-${i}`] = createBranch(`ba-${i}`, 'model-a', 'ka', 1.2);
    }

    // Model B: loaded trunk with 4 fat branches
    s.roots['rb'] = createRoot('rb', 'model-b', 10);
    s.trunks['tb'] = createTrunk('tb', 'model-b', 'rb', 'seg-b', 10, 0, 10, 0.8);
    s.knots['kb'] = { id: 'kb', parentShaftId: 'seg-b', t: 0.5, pos: { x: 10, y: 0, z: 5.5 }, diameter: 1.0 };
    for (let i = 0; i < 4; i++) {
        s.branches[`bb-${i}`] = createBranch(`bb-${i}`, 'model-b', 'kb', 1.2);
    }

    const beforeTrunkA = JSON.stringify(s.trunks['ta']);
    const beforeKnotA = JSON.stringify(s.knots['ka']);

    const resized = computeForestDiameterProfile(s, 'model-b');

    // Model B was split and thickened
    assert.ok(resized.trunks['tb'].segments.length >= 2, 'model-b trunk split at branch knot');
    assert.equal(resized.trunks['tb'].segments[0].diameter, 1.2, 'model-b lower segment thickened to 1.2mm');
    assert.equal(resized.knots['kb'].t, 1, 'model-b knot rehosted to split segment boundary');

    // Model A is byte-for-byte untouched
    assert.equal(JSON.stringify(resized.trunks['ta']), beforeTrunkA, 'model-a trunk untouched');
    assert.equal(JSON.stringify(resized.knots['ka']), beforeKnotA, 'model-a knot untouched');
});

test('auto-support resize preserves hand-authored trunks when asked', () => {
    const s = createEmptySnapshot();
    s.roots['rm'] = createRoot('rm', 'm', -10);
    s.trunks['tm'] = createTrunk('tm', 'm', 'rm', 'seg-m', -10, 0, 10, 0.8);
    s.knots['km'] = { id: 'km', parentShaftId: 'seg-m', t: 0.5, pos: { x: -10, y: 0, z: 5.5 }, diameter: 1.0 };
    for (let i = 0; i < 4; i++) {
        s.branches[`bm-${i}`] = createBranch(`bm-${i}`, 'm', 'km', 1.2);
    }

    s.roots['ra'] = createRoot('ra', 'm', 10);
    s.trunks['ta'] = {
        ...createTrunk('ta', 'm', 'ra', 'seg-a', 10, 0, 10, 0.8),
        generatedBy: 'autoSupport',
    };
    s.knots['ka'] = { id: 'ka', parentShaftId: 'seg-a', t: 0.5, pos: { x: 10, y: 0, z: 5.5 }, diameter: 1.0 };
    for (let i = 0; i < 4; i++) {
        s.branches[`ba-${i}`] = createBranch(`ba-${i}`, 'm', 'ka', 1.2);
    }

    const beforeManualTrunk = JSON.stringify(s.trunks['tm']);
    const beforeManualKnot = JSON.stringify(s.knots['km']);

    const resized = computeForestDiameterProfile(s, 'm', { preserveManual: true });
    assert.equal(JSON.stringify(resized.trunks['tm']), beforeManualTrunk, 'manual trunk geometry untouched');
    assert.equal(JSON.stringify(resized.knots['km']), beforeManualKnot, 'manual knot untouched');
    assert.ok(resized.trunks['ta'].segments.length >= 2, 'auto-generated trunk still resizes');
    assert.equal(resized.trunks['ta'].segments[0].diameter, 1.2, 'auto-generated trunk thickens');
});

test('syncContactConeDiameters respects maxContactDiameterMm ceiling while allowing growth below cap', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.roots['r2'] = createRoot('r2', 'm', 6);
    // Steep side-slope tip (contact = 0.23 mm) on thickened 1.60 mm trunk (minContact = 0.32 mm)
    s.trunks['t-room'] = {
        ...createTrunk('t-room', 'm', 'r1', 'seg-room', 0, 0, 10, 1.6),
        contactCone: {
            id: 'cone-room',
            pos: { x: 0, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.23,
                maxContactDiameterMm: 0.45,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };
    s.trunks['t-tight'] = {
        ...createTrunk('t-tight', 'm', 'r2', 'seg-tight', 6, 0, 10, 1.6),
        contactCone: {
            id: 'cone-tight',
            pos: { x: 6, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.23,
                maxContactDiameterMm: 0.26,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    const synced = syncContactConeDiameters(s);
    assert.equal(synced.trunks['t-room'].contactCone!.profile.contactDiameterMm, 0.26,
        'stays at placed 0.26mm even when maxContactDiameterMm=0.45mm allows wider');
    assert.equal(synced.trunks['t-room'].contactCone!.profile.maxContactDiameterMm, 0.45);
    assert.ok(Math.abs(synced.trunks['t-tight'].contactCone!.profile.contactDiameterMm - 0.26) < 1e-6,
        `clamps at maxContactDiameterMm=0.26mm (${synced.trunks['t-tight'].contactCone!.profile.contactDiameterMm})`);
    assert.equal(synced.trunks['t-tight'].contactCone!.profile.maxContactDiameterMm, 0.26);
});

test('computeForestDiameterProfile and syncContactConeDiameters re-encode settingsCodeHex on resized entities', () => {
    const base = createDefaultSettings();
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);

    const trunkHex = encodeSupportSettingsHex(applySizingOverridesToSettings(base, {
        shaftDiameterMm: 0.8,
        tipBodyDiameterMm: 0.8,
        tipContactDiameterMm: 0.24,
    }));
    s.trunks['t1'] = {
        ...createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 0.8),
        settingsCodeHex: trunkHex,
        contactCone: {
            id: 'cone-t1',
            pos: { x: 0, y: 0, z: 10 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.24,
                bodyDiameterMm: 0.8,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    // Attach leaf and branch at top of seg-1 (t=1) so entire trunk thickens to 1.6mm
    s.knots['k-top'] = { id: 'k-top', parentShaftId: 'seg-1', t: 1, pos: { x: 0, y: 0, z: 10 }, diameter: 1.6 };
    const leafHex = encodeSupportSettingsHex(applySizingOverridesToSettings(base, {
        tipBodyDiameterMm: 1.0,
        tipContactDiameterMm: 0.24,
    }));
    s.leaves['l1'] = {
        id: 'l1',
        typeId: 'leaf',
        modelId: 'm',
        parentKnotId: 'k-top',
        settingsCodeHex: leafHex,
        contactCone: {
            id: 'cone-l1',
            pos: { x: 1, y: 0, z: 9.5 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.24,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    const branchHex = encodeSupportSettingsHex(applySizingOverridesToSettings(base, {
        shaftDiameterMm: 1.6,
        tipBodyDiameterMm: 1.0,
        tipContactDiameterMm: 0.24,
    }));
    s.branches['b1'] = {
        ...createBranch('b1', 'm', 'k-top', 1.6),
        settingsCodeHex: branchHex,
        contactCone: {
            id: 'cone-b1',
            pos: { x: -1, y: 0, z: 9.5 },
            normal: { x: 0, y: 0, z: 1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.24,
                bodyDiameterMm: 1.0,
                lengthMm: 2.5,
                penetrationMm: 0,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        },
    };

    const afterProfile = computeForestDiameterProfile(s);
    const decodedTrunkAfterProfile = decodeSupportSettingsHex(afterProfile.trunks['t1'].settingsCodeHex!, base)!;
    assert.equal(decodedTrunkAfterProfile.shaft.diameterMm, 1.6, 'trunk hex shaft updated after forest resize');

    const synced = syncContactConeDiameters(afterProfile);
    const decodedTrunk = decodeSupportSettingsHex(synced.trunks['t1'].settingsCodeHex!, base)!;
    assert.equal(decodedTrunk.shaft.diameterMm, 1.6);
    assert.equal(decodedTrunk.tip.bodyDiameterMm, 1.6);
    assert.equal(decodedTrunk.tip.contactDiameterMm, 0.26);

    const decodedBranch = decodeSupportSettingsHex(synced.branches['b1'].settingsCodeHex!, base)!;
    assert.equal(decodedBranch.shaft.diameterMm, 1.6);
    assert.equal(decodedBranch.tip.bodyDiameterMm, 1.6);
    assert.equal(decodedBranch.tip.contactDiameterMm, 0.26);

    const decodedLeaf = decodeSupportSettingsHex(synced.leaves['l1'].settingsCodeHex!, base)!;
    const expectedLeafBody = 1.12; // member-proportioned (0.7× host 1.6mm)
    assert.equal(decodedLeaf.tip.bodyDiameterMm, expectedLeafBody);
    assert.equal(decodedLeaf.tip.contactDiameterMm, 0.26);
});


test('maxDiameterByTrunkId caps attachment-driven thickening and keeps canopy segments placed', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 0.8);
    s.knots['k1'] = { id: 'k1', parentShaftId: 'seg-1', t: 0.5, pos: { x: 0, y: 0, z: 5.5 }, diameter: 1.0 };
    for (let i = 0; i < 4; i++) {
        s.branches[`b${i}`] = createBranch(`b${i}`, 'm', 'k1', 1.6);
    }

    const capped = computeForestDiameterProfile(s, undefined, {
        maxDiameterByTrunkId: new Map([['t1', 1.2]]),
    });
    const segments = capped.trunks['t1'].segments;
    assert.ok(segments.length >= 2, `shaft split at the branch knot (${segments.length} segments)`);
    assert.equal(segments[0].diameter, 1.2, 'attachment thickening stops at the category ceiling');
    assert.equal(segments[segments.length - 1].diameter, 0.8, 'segment above the highest hosted knot stays as placed');
});

test('maxDiameterByTrunkId never thins a placed segment already above the ceiling', () => {
    const s = createEmptySnapshot();
    s.roots['r1'] = createRoot('r1', 'm', 0);
    s.trunks['t1'] = createTrunk('t1', 'm', 'r1', 'seg-1', 0, 0, 10, 1.5);
    s.knots['k1'] = { id: 'k1', parentShaftId: 'seg-1', t: 0.5, pos: { x: 0, y: 0, z: 5.5 }, diameter: 1.4 };
    s.branches['b1'] = createBranch('b1', 'm', 'k1', 1.8);

    const capped = computeForestDiameterProfile(s, undefined, {
        maxDiameterByTrunkId: new Map([['t1', 1.0]]),
    });
    assert.equal(capped.trunks['t1'].segments[0].diameter, 1.5,
        'a placed segment thicker than the category ceiling keeps its diameter');
});
