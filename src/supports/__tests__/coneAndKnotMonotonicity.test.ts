import assert from 'node:assert/strict';
import test from 'node:test';

import { JOINT_DIAMETER_OFFSET_MM } from '../constants';
import { encodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import { getSettings, setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import {
    addKnot,
    addRoot,
    addSupportEntity,
    applySettingsToSupportTarget,
    getSnapshot,
    resetStore,
} from '../state';
import {
    createEmptySupportCollections,
    getSupportTypeDescriptor,
    inferSupportSettings,
} from '../supportTypeRegistry';
import { DEFAULT_TIP_PROFILE, type ContactCone } from '../SupportPrimitives/ContactCone/types';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import { buildBranchData } from '../SupportTypes/Branch/branchBuilder';
import { buildStick } from '../SupportTypes/Stick/stickBuilder';
import { buildLeafData } from '../SupportTypes/Leaf/leafBuilder';
import { computeForestDiameterProfile } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { syncContactConeDiameters } from '../autoSupport/autoPlace';
import {
    reinforceOverloadedFrameMembers,
    type solveSupportFrameStress,
} from '../autoSupport/supportGraphStress';
import type { Branch, Knot, Leaf, Roots, Segment, Stick, SupportState, Trunk, Twig } from '../types';

const MODEL = 'model-mono';

function makeCone(id: string, posZ: number, bodyDiameterMm: number, contactDiameterMm = 0.35): ContactCone {
    return {
        id,
        pos: { x: 0, y: 0, z: posZ },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        socketJointId: `${id}-socket`,
        profile: {
            ...DEFAULT_TIP_PROFILE,
            contactDiameterMm,
            bodyDiameterMm,
            lengthMm: 1.5,
        },
    };
}

function makeSeg(id: string, diameter: number, z0: number, z1: number, topId?: string): Segment {
    return {
        id,
        diameter,
        bottomJoint: { id: `${id}-b`, pos: { x: 0, y: 0, z: z0 }, diameter: diameter + JOINT_DIAMETER_OFFSET_MM },
        topJoint: { id: topId ?? `${id}-t`, pos: { x: 0, y: 0, z: z1 }, diameter: diameter + JOINT_DIAMETER_OFFSET_MM },
    };
}

function makeRoot(id: string): Roots {
    return {
        id,
        modelId: MODEL,
        transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
        diameter: 3.0,
        diskHeight: 0.5,
        coneHeight: 1.5,
    };
}

test('H2: branch coneBodyFollows is ownLastSegment and multi-segment branch sync/infer/FEA read seg[last] while knot reads seg[0]', () => {
    const desc = getSupportTypeDescriptor('branch');
    assert.equal(desc.coneBodyFollows, 'ownLastSegment');

    resetStore();
    const root = makeRoot('r-h2');
    addRoot(root);
    const trunk: Trunk = {
        id: 't-h2',
        typeId: 'trunk',
        modelId: MODEL,
        rootId: root.id,
        segments: [makeSeg('t-h2-s0', 1.8, 2, 10)],
        contactCone: makeCone('t-h2-cone', 11.5, 1.8),
    };
    addSupportEntity('trunk', trunk);

    const parentKnot: Knot = {
        id: 'k-h2',
        parentShaftId: 't-h2-s0',
        t: 0.5,
        pos: { x: 0, y: 0, z: 6 },
        diameter: 1.0,
    };
    addKnot(parentKnot);

    const branch: Branch = {
        id: 'b-h2',
        typeId: 'branch',
        modelId: MODEL,
        parentKnotId: parentKnot.id,
        segments: [
            makeSeg('b-h2-s0', 1.25, 6, 8),
            makeSeg('b-h2-s1', 0.75, 8, 10, 'b-h2-cone-socket'),
        ],
        contactCone: makeCone('b-h2-cone', 11.5, 1.3),
    };
    addSupportEntity('branch', branch);

    // inferSupportSettings reads last segment
    const inferred = inferSupportSettings<ReturnType<typeof createDefaultSettings>>('branch', branch);
    assert.ok(inferred);
    assert.equal(inferred.shaft.diameterMm, 0.75);

    // syncContactConeDiameters syncs branch cone body to seg[last] (0.75), not seg[0] (1.25)
    const synced = syncContactConeDiameters(getSnapshot());
    assert.equal(synced.branches['b-h2'].contactCone?.profile.bodyDiameterMm, 0.75);

    // FEA reinforceOverloadedFrameMembers: cone body <= seg[last], parentKnot >= seg[0] + 0.125
    const fakeBranchReport = {
        memberSegments: [
            { entityKind: 'branch' as const, entityId: 'b-h2', utilizationPct: 140, role: 'shaft' as const },
        ],
    } as unknown as ReturnType<typeof solveSupportFrameStress>;
    const reinforced = reinforceOverloadedFrameMembers(synced, fakeBranchReport, undefined, MODEL);
    assert.equal(reinforced.changed, true);
    const rb = reinforced.snapshot.branches['b-h2'];
    const rFirst = rb.segments[0]!.diameter;
    const rLast = rb.segments[rb.segments.length - 1]!.diameter;
    assert.ok(rFirst > rLast, `expected seg[0] (${rFirst}) > seg[last] (${rLast})`);
    assert.ok(
        rb.contactCone!.profile.bodyDiameterMm <= rLast + 1e-6,
        `branch cone body (${rb.contactCone!.profile.bodyDiameterMm}) must be <= seg[last] (${rLast})`,
    );
    assert.ok(
        (reinforced.snapshot.knots['k-h2'].diameter ?? 0) >= rFirst + 0.125 - 1e-6,
        `parentKnot diameter (${reinforced.snapshot.knots['k-h2'].diameter}) must be >= seg[0] + 0.125 (${rFirst + 0.125})`,
    );
});

test('H5: Trunk, Branch, and Stick builders clamp cone body <= shaft, floor shaft >= contact, and floor joints', () => {
    const prev = getSettings();
    try {
        const custom = createDefaultSettings();
        custom.shaft.diameterMm = 0.8;
        custom.tip.contactDiameterMm = 0.35;
        custom.tip.bodyDiameterMm = 1.4; // intentionally wider than shaft
        setSettings(custom);

        // Trunk: body > shaft
        const trunkRes = buildTrunkData({
            tipPos: { x: 0, y: 0, z: 12 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: MODEL,
        });
        const tShaft = trunkRes.trunk.segments[trunkRes.trunk.segments.length - 1]!.diameter;
        assert.ok(trunkRes.trunk.contactCone!.profile.bodyDiameterMm <= tShaft + 1e-6);
        assert.ok(trunkRes.trunk.segments[trunkRes.trunk.segments.length - 1]!.topJoint!.diameter >= tShaft + JOINT_DIAMETER_OFFSET_MM - 1e-6);

        // Trunk: contact > shaft
        const trunkWideContact = buildTrunkData({
            tipPos: { x: 0, y: 0, z: 12 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: MODEL,
            overrides: { shaftDiameterMm: 0.7, tipContactDiameterMm: 0.95, tipBodyDiameterMm: 0.6 },
        });
        const twShaft = trunkWideContact.trunk.segments[trunkWideContact.trunk.segments.length - 1]!.diameter;
        assert.ok(twShaft >= 0.95 - 1e-6);
        assert.ok(trunkWideContact.trunk.contactCone!.profile.bodyDiameterMm >= 0.95 - 1e-6);
        assert.ok(trunkWideContact.trunk.contactCone!.profile.bodyDiameterMm <= twShaft + 1e-6);

        // Branch: body > shaft
        const knot: Knot = { id: 'k-b', parentShaftId: 's-b', pos: { x: 0, y: 0, z: 4 }, diameter: 1.0 };
        const branchRes = buildBranchData({
            tipPos: { x: 2, y: 0, z: 10 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: MODEL,
            parentKnot: knot,
        });
        const bShaft = branchRes.branch.segments[branchRes.branch.segments.length - 1]!.diameter;
        assert.ok(branchRes.branch.contactCone!.profile.bodyDiameterMm <= bShaft + 1e-6);
        assert.ok(branchRes.branch.segments[branchRes.branch.segments.length - 1]!.topJoint!.diameter >= bShaft + JOINT_DIAMETER_OFFSET_MM - 1e-6);

        // Stick: body > shaft (manual settings path)
        const stickRes = buildStick({
            modelId: MODEL,
            aPos: { x: 0, y: 0, z: 5 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0, y: 0, z: 15 },
            bNormal: { x: 0, y: 0, z: -1 },
        });
        const sShaft = stickRes.stick.segments[0]!.diameter;
        assert.ok(stickRes.stick.contactConeA.profile.bodyDiameterMm <= sShaft + 1e-6);
        assert.ok(stickRes.stick.contactConeB.profile.bodyDiameterMm <= sShaft + 1e-6);
        // Stick joints sit flush at the shaft diameter (no +0.10mm bulge); Trunk/Branch keep H5 above.
        assert.ok(Math.abs(stickRes.stick.segments[0]!.bottomJoint!.diameter - sShaft) <= 1e-6);
        assert.ok(Math.abs(stickRes.stick.segments[0]!.topJoint!.diameter - sShaft) <= 1e-6);

        // Stick: contact > shaft
        const stickWideContact = buildStick({
            modelId: MODEL,
            aPos: { x: 0, y: 0, z: 5 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0, y: 0, z: 15 },
            bNormal: { x: 0, y: 0, z: -1 },
            shaftDiameterMm: 0.6,
            tipContactDiameterMm: 0.85,
        });
        const swShaft = stickWideContact.stick.segments[0]!.diameter;
        assert.ok(swShaft >= 0.85 - 1e-6);
        assert.ok(stickWideContact.stick.contactConeA.profile.bodyDiameterMm <= swShaft + 1e-6);
        assert.ok(stickWideContact.stick.contactConeB.profile.bodyDiameterMm <= swShaft + 1e-6);
    } finally {
        setSettings(prev);
    }
});

test('H5: applySettingsToSupportTarget clamps cone body <= terminal shaft on trunk and branch without mutating settingsCodeHex', () => {
    resetStore();
    addRoot(makeRoot('r-edit'));
    addSupportEntity('trunk', {
        id: 't-edit',
        typeId: 'trunk',
        modelId: MODEL,
        rootId: 'r-edit',
        segments: [makeSeg('t-edit-s0', 1.2, 2, 10, 't-edit-cone-socket')],
        contactCone: makeCone('t-edit-cone', 11.5, 1.2),
    } as Trunk);
    addKnot({ id: 'k-edit', parentShaftId: 't-edit-s0', t: 0.5, pos: { x: 0, y: 0, z: 6 }, diameter: 1.3 });
    addSupportEntity('branch', {
        id: 'b-edit',
        typeId: 'branch',
        modelId: MODEL,
        parentKnotId: 'k-edit',
        segments: [makeSeg('b-edit-s0', 1.2, 6, 10, 'b-edit-cone-socket')],
        contactCone: makeCone('b-edit-cone', 11.5, 1.2),
    } as Branch);

    const s = createDefaultSettings();
    s.shaft.diameterMm = 0.9;
    s.tip.contactDiameterMm = 0.35;
    s.tip.bodyDiameterMm = 1.5; // wider than shaft
    const expectedHex = encodeSupportSettingsHex(s);

    assert.equal(applySettingsToSupportTarget({ kind: 'trunk', id: 't-edit' }, s), true);
    assert.equal(applySettingsToSupportTarget({ kind: 'branch', id: 'b-edit' }, s), true);

    const snap = getSnapshot();
    assert.equal(snap.trunks['t-edit'].contactCone!.profile.bodyDiameterMm, 0.9);
    assert.equal(snap.trunks['t-edit'].settingsCodeHex, expectedHex);
    assert.ok(snap.trunks['t-edit'].segments[0]!.topJoint!.diameter >= 0.9 + JOINT_DIAMETER_OFFSET_MM - 1e-6);

    assert.equal(snap.branches['b-edit'].contactCone!.profile.bodyDiameterMm, 0.9);
    assert.equal(snap.branches['b-edit'].settingsCodeHex, expectedHex);
    assert.ok(snap.branches['b-edit'].segments[0]!.topJoint!.diameter >= 0.9 + JOINT_DIAMETER_OFFSET_MM - 1e-6);
});

test('H7b-Opt2: Stick/Twig keep coneBodyFollows undefined, buildLeafData avoids inverted flare on thin host, FEA leaf clamps to Stick/Twig host', () => {
    assert.equal(getSupportTypeDescriptor('stick').coneBodyFollows, undefined);
    assert.equal(getSupportTypeDescriptor('twig').coneBodyFollows, undefined);

    // Leaf built on thin Twig host (0.25 mm) with 0.35 mm contact must not produce contact > body
    const thinKnot: Knot = { id: 'k-thin', parentShaftId: 'twig-s0', pos: { x: 0, y: 0, z: 5 }, diameter: 0.35 };
    const leafBuilt = buildLeafData({
        tipPos: { x: 1, y: 0, z: 7 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        modelId: MODEL,
        parentKnot: thinKnot,
        hostDiameterMm: 0.25,
        tipContactDiameterMm: 0.35,
    });
    assert.ok(leafBuilt.leaf.contactCone.profile.bodyDiameterMm <= 0.25 + 1e-6);
    assert.ok(
        leafBuilt.leaf.contactCone.profile.contactDiameterMm <= leafBuilt.leaf.contactCone.profile.bodyDiameterMm + 1e-6,
        'leaf contact must be <= body on thin host',
    );

    // FEA reinforceOverloadedFrameMembers on leaf hosted by Stick (0.85 mm)
    const stick: Stick = {
        id: 'st-h7b',
        modelId: MODEL,
        segments: [makeSeg('st-h7b-s0', 0.85, 2, 10)],
        contactConeA: makeCone('st-h7b-ca', 0.5, 0.85),
        contactConeB: makeCone('st-h7b-cb', 11.5, 0.85),
    };
    const stickKnot: Knot = {
        id: 'k-st-h7b',
        parentShaftId: 'st-h7b-s0',
        t: 0.5,
        pos: { x: 0, y: 0, z: 6 },
        diameter: 0.8,
    };
    const leafOnStick: Leaf = {
        id: 'l-st-h7b',
        typeId: 'leaf',
        modelId: MODEL,
        parentKnotId: stickKnot.id,
        contactCone: makeCone('l-st-cone', 8.5, 0.55, 0.35),
    };

    // Also a Twig (tapered 0.90 -> 0.60, at t=0.5 => 0.75 mm) hosting another leaf
    const twig: Twig = {
        id: 'tw-h7b',
        modelId: MODEL,
        contactDiskA: {
            id: 'tw-da',
            pos: { x: 5, y: 0, z: 2 },
            surfaceNormal: { x: 0, y: 0, z: 1 },
            coneAxis: { x: 0, y: 0, z: 1 },
            contactDiameterMm: 0.90,
            profile: { type: 'disk', contactDiameterMm: 0.90, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
        },
        contactDiskB: {
            id: 'tw-db',
            pos: { x: 5, y: 0, z: 10 },
            surfaceNormal: { x: 0, y: 0, z: -1 },
            coneAxis: { x: 0, y: 0, z: -1 },
            contactDiameterMm: 0.60,
            profile: { type: 'disk', contactDiameterMm: 0.60, diskThicknessMm: 0.1, maxStandoffMm: 1.5, standoffAngleThreshold: Math.PI / 4 },
        },
        segments: [{
            id: 'tw-h7b-s0',
            diameter: 0.75,
            bottomJoint: { id: 'tw-b', pos: { x: 5, y: 0, z: 2 }, diameter: 1.0 },
            topJoint: { id: 'tw-t', pos: { x: 5, y: 0, z: 10 }, diameter: 0.7 },
        }],
    };
    const twigKnot: Knot = {
        id: 'k-tw-h7b',
        parentShaftId: 'tw-h7b-s0',
        t: 0.5,
        pos: { x: 5, y: 0, z: 6 },
        diameter: 0.7,
    };
    const leafOnTwig: Leaf = {
        id: 'l-tw-h7b',
        typeId: 'leaf',
        modelId: MODEL,
        parentKnotId: twigKnot.id,
        contactCone: {
            ...makeCone('l-tw-cone', 8.5, 0.50, 0.35),
            pos: { x: 6, y: 0, z: 8.5 },
        },
    };

    const draft: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        sticks: { [stick.id]: stick },
        twigs: { [twig.id]: twig },
        knots: { [stickKnot.id]: stickKnot, [twigKnot.id]: twigKnot },
        leaves: { [leafOnStick.id]: leafOnStick, [leafOnTwig.id]: leafOnTwig },
    };

    // Synthetic stress report overloading both leaves
    const fakeReport = {
        memberSegments: [
            { entityKind: 'leaf' as const, entityId: leafOnStick.id, utilizationPct: 350, role: 'cone' as const },
            { entityKind: 'leaf' as const, entityId: leafOnTwig.id, utilizationPct: 350, role: 'cone' as const },
        ],
    } as unknown as ReturnType<typeof solveSupportFrameStress>;

    const reinforced = reinforceOverloadedFrameMembers(draft, fakeReport, undefined, MODEL);
    assert.equal(reinforced.changed, true);

    const newStickLeafBody = reinforced.snapshot.leaves[leafOnStick.id].contactCone.profile.bodyDiameterMm;
    assert.ok(newStickLeafBody > 0.55 && newStickLeafBody <= 0.85 + 1e-6, `stick leaf body ${newStickLeafBody} must be in (0.55, 0.85]`);
    assert.ok(
        (reinforced.snapshot.knots[stickKnot.id].diameter ?? 0) >= newStickLeafBody + 0.125 - 1e-6,
        'stick leaf knot must be bumped',
    );

    const newTwigLeafBody = reinforced.snapshot.leaves[leafOnTwig.id].contactCone.profile.bodyDiameterMm;
    assert.ok(newTwigLeafBody > 0.50 && newTwigLeafBody <= 0.75 + 1e-6, `twig leaf body ${newTwigLeafBody} must be in (0.50, 0.75]`);
    assert.ok(
        (reinforced.snapshot.knots[twigKnot.id].diameter ?? 0) >= newTwigLeafBody + 0.125 - 1e-6,
        'twig leaf knot must be bumped',
    );
});

test('H7c: syncContactConeDiameters preserveWidenedLeafBodies preserves FEA leaf up to hostDia and shrinks balloon knot when clamped', () => {
    const draft: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: { r1: makeRoot('r1') },
        trunks: {
            t1: {
                id: 't1',
                typeId: 'trunk',
                modelId: MODEL,
                rootId: 'r1',
                segments: [makeSeg('t1-s0', 1.4, 2, 10)],
                contactCone: makeCone('t1-c', 11.5, 1.4),
            },
            t2: {
                id: 't2',
                typeId: 'trunk',
                modelId: MODEL,
                rootId: 'r1',
                segments: [makeSeg('t2-s0', 1.1, 2, 10)],
                contactCone: makeCone('t2-c', 11.5, 1.1),
            },
        },
        knots: {
            k1: { id: 'k1', parentShaftId: 't1-s0', t: 0.5, pos: { x: 0, y: 0, z: 6 }, diameter: 1.525 },
            // Orphaned balloon knot from pre-clamp 1.45 mm FEA leaf on 1.10 mm host
            k2: { id: 'k2', parentShaftId: 't2-s0', t: 0.5, pos: { x: 5, y: 0, z: 6 }, diameter: 1.575 },
        },
        leaves: {
            // Widened to 1.25 on 1.40 host (> 0.7 * 1.4 = 0.98, <= 1.40)
            l1: { id: 'l1', typeId: 'leaf', modelId: MODEL, parentKnotId: 'k1', contactCone: makeCone('l1-c', 8, 1.25, 0.35) },
            // Over-widened to 1.45 on 1.10 host -> must clamp to 1.10 and shrink k2 from 1.575 to 1.225
            l2: { id: 'l2', typeId: 'leaf', modelId: MODEL, parentKnotId: 'k2', contactCone: makeCone('l2-c', 8, 1.45, 0.35) },
        },
    };

    // Default (false/undefined): Phase-4 0.7x sync shrinks l1 to 0.98 (or band floor)
    const defaultSynced = syncContactConeDiameters(draft, MODEL);
    assert.ok(defaultSynced.leaves['l1'].contactCone.profile.bodyDiameterMm < 1.25);

    // Post-FEA preserveWidenedLeafBodies: true
    const postFeaSynced = syncContactConeDiameters(draft, MODEL, undefined, undefined, { preserveWidenedLeafBodies: true });
    assert.equal(postFeaSynced.leaves['l1'].contactCone.profile.bodyDiameterMm, 1.25);
    assert.equal(postFeaSynced.leaves['l2'].contactCone.profile.bodyDiameterMm, 1.1);
    assert.ok(
        Math.abs((postFeaSynced.knots['k2'].diameter ?? 0) - 1.225) < 1e-6,
        `expected balloon knot k2 to shrink to 1.225, got ${postFeaSynced.knots['k2'].diameter}`,
    );
});

test('H7d: computeForestDiameterProfile floors knot.diameter to seg.diameter + 0.125 when trunk segment widens', () => {
    const draft: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: { r1: makeRoot('r1') },
        trunks: {
            t1: {
                id: 't1',
                typeId: 'trunk',
                modelId: MODEL,
                rootId: 'r1',
                segments: [makeSeg('t1-s0', 1.0, 2, 12)],
                contactCone: makeCone('t1-c', 13.5, 1.0),
            },
        },
        knots: {
            k1: { id: 'k1', parentShaftId: 't1-s0', t: 0.5, pos: { x: 0, y: 0, z: 7 }, diameter: 1.05 },
        },
        branches: {
            b1: {
                id: 'b1',
                typeId: 'branch',
                modelId: MODEL,
                parentKnotId: 'k1',
                segments: [makeSeg('b1-s0', 1.5, 7, 10)],
                contactCone: makeCone('b1-c', 11.5, 1.5),
            },
        },
    };

    const resized = computeForestDiameterProfile(draft, MODEL);
    const knot = resized.knots['k1'];
    const hostSeg = resized.trunks['t1'].segments.find((s) => s.id === knot.parentShaftId);
    assert.ok(hostSeg, 'host segment must exist');
    assert.ok(hostSeg.diameter >= 1.5 - 1e-6, `host segment should widen to >= 1.5, got ${hostSeg.diameter}`);
    assert.ok(
        (knot.diameter ?? 0) >= hostSeg.diameter + 0.125 - 1e-6,
        `knot diameter (${knot.diameter}) must be >= seg.diameter + 0.125 (${hostSeg.diameter + 0.125})`,
    );
});
