import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { isRenderedConeSideWall, renderedConeLeanFromVerticalDeg } from '../PlacementLogic/ConeAxisPolicy';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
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
import {
    applyEdgeSafeguardsToDraftCones,
    collectFanShaftPoints,
    fanLeafToHost,
    syncContactConeDiameters,
    validateAndCullOrphans,
} from '../autoSupport/autoPlace';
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

test('PR-C5: syncContactConeDiameters and applyEdgeSafeguardsToDraftCones enforce structural cone-base floor and attempt -Z/open-SDF axis nudge', () => {
    initializeBVH();
    // Concave overhang pocket: ceiling at z=10 with an opposing vertical wall at x=1.55
    // so a laterally deflected cone axis is pinched both by the rim height check and the wall.
    const ceiling = new THREE.BoxGeometry(20, 20, 2).translate(0, 0, 11);
    const sideWall = new THREE.BoxGeometry(2, 20, 8).translate(2.55, 0, 6);
    const geom = mergeGeometries([ceiling, sideWall], false)!;
    geom.computeVertexNormals();
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    try {
        // Laterally deflected ~72° cone on a 55° overhang normal:
        // original socket Z = 9.79 -> tipZ - socketZ = 0.21, leanSin ~0.95 -> maxBody ~0.43 < 0.45.
        // Worse grazing cone: ~74.5° lean with tipZ - socketZ = 0.12 -> maxBody ~0.24 < 0.45.
        const surfaceNormal = new THREE.Vector3(Math.sin(THREE.MathUtils.degToRad(55)), 0, -Math.cos(THREE.MathUtils.degToRad(55))).normalize();
        const grazingAxis = new THREE.Vector3(Math.sin(THREE.MathUtils.degToRad(74)), 0, -Math.cos(THREE.MathUtils.degToRad(74))).normalize();
        const makeDeflectedCone = (id: string, tipPos: { x: number; y: number; z: number }, bodyDia: number, lengthMm: number): ContactCone => ({
            id,
            pos: tipPos,
            normal: { x: grazingAxis.x, y: grazingAxis.y, z: grazingAxis.z },
            surfaceNormal: { x: surfaceNormal.x, y: surfaceNormal.y, z: surfaceNormal.z },
            socketJointId: `${id}-socket`,
            profile: {
                type: 'disk',
                contactDiameterMm: 0.25,
                bodyDiameterMm: bodyDia,
                lengthMm,
                penetrationMm: DEFAULT_TIP_PROFILE.penetrationMm,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
        });

        const trunkCone = makeDeflectedCone('t-c5-cone', { x: 0.4, y: 0, z: 10 }, 0.65, 0.45);
        const trunkSocket = getFinalSocketPosition(trunkCone);

        const branchCone = makeDeflectedCone('b-c5-cone', { x: 0.4, y: 3, z: 10 }, 0.55, 0.45);
        const branchSocket = getFinalSocketPosition(branchCone);

        const leafCone = makeDeflectedCone('l-c5-cone', { x: 0.4, y: -3, z: 10 }, 0.55, 0.45);
        const leafSocket = getFinalSocketPosition(leafCone);

        // Tighter hostDia=0.40 trunk to also verify M-C2a (body <= hostShaftDia)
        const thinTrunkCone = makeDeflectedCone('t-thin-cone', { x: -4, y: 0, z: 10 }, 0.40, 0.45);
        const thinSocket = getFinalSocketPosition(thinTrunkCone);

        const draft: SupportState = {
            ...createEmptySupportCollections(),
            selectedId: null,
            hoveredId: null,
            roots: {
                r1: makeRoot('r1'),
                r2: makeRoot('r2'),
                rThin: makeRoot('rThin'),
            },
            trunks: {
                t1: {
                    id: 't1',
                    typeId: 'trunk',
                    modelId: MODEL,
                    rootId: 'r1',
                    segments: [{
                        id: 't1-s0',
                        diameter: 0.80,
                        bottomJoint: { id: 't1-b', pos: { x: trunkSocket.x, y: trunkSocket.y, z: 2 }, diameter: 0.90 },
                        topJoint: { id: 't1-c5-cone-socket', pos: trunkSocket, diameter: 0.90 },
                    }],
                    contactCone: trunkCone,
                },
                tHost: {
                    id: 'tHost',
                    typeId: 'trunk',
                    modelId: MODEL,
                    rootId: 'r2',
                    segments: [{
                        id: 'tHost-s0',
                        diameter: 0.80,
                        bottomJoint: { id: 'tHost-b', pos: { x: leafSocket.x, y: leafSocket.y, z: 2 }, diameter: 0.90 },
                        topJoint: { id: 'tHost-t', pos: { x: leafSocket.x, y: leafSocket.y, z: 10 }, diameter: 0.90 },
                    }],
                    contactCone: makeCone('tHost-c', 11.5, 0.80, 0.25),
                },
                tThin: {
                    id: 'tThin',
                    typeId: 'trunk',
                    modelId: MODEL,
                    rootId: 'rThin',
                    segments: [{
                        id: 'tThin-s0',
                        diameter: 0.40,
                        bottomJoint: { id: 'tThin-b', pos: { x: thinSocket.x, y: thinSocket.y, z: 2 }, diameter: 0.50 },
                        topJoint: { id: 'tThin-t', pos: thinSocket, diameter: 0.50 },
                    }],
                    contactCone: thinTrunkCone,
                },
            },
            knots: {
                kBranch: { id: 'kBranch', parentShaftId: 'tHost-s0', t: 0.5, pos: { x: leafSocket.x, y: 3, z: 6 }, diameter: 0.925 },
                kLeaf: { id: 'kLeaf', parentShaftId: 'tHost-s0', t: 0.95, pos: leafSocket, diameter: 0.925 },
            },
            branches: {
                b1: {
                    id: 'b1',
                    typeId: 'branch',
                    modelId: MODEL,
                    parentKnotId: 'kBranch',
                    segments: [{
                        id: 'b1-s0',
                        diameter: 0.80,
                        bottomJoint: { id: 'b1-b', pos: { x: leafSocket.x, y: 3, z: 6 }, diameter: 0.90 },
                        topJoint: { id: 'b-c5-cone-socket', pos: branchSocket, diameter: 0.90 },
                    }],
                    contactCone: branchCone,
                },
            },
            leaves: {
                l1: {
                    id: 'l1',
                    typeId: 'leaf',
                    modelId: MODEL,
                    parentKnotId: 'kLeaf',
                    contactCone: leafCone,
                },
            },
        };

        const synced = syncContactConeDiameters(draft, MODEL, undefined, mesh);
        const t1Cone = synced.trunks['t1'].contactCone!;
        const b1Cone = synced.branches['b1'].contactCone!;
        const l1Cone = synced.leaves['l1'].contactCone!;
        const tThinSynced = synced.trunks['tThin'].contactCone!;

        assert.ok(
            t1Cone.profile.bodyDiameterMm >= 0.45 - 1e-6,
            `syncContactConeDiameters crushed trunk cone body to ${t1Cone.profile.bodyDiameterMm.toFixed(3)} mm (< 0.45 mm)`,
        );
        assert.ok(
            t1Cone.profile.bodyDiameterMm <= 0.80 + 1e-6,
            `trunk cone body must obey M-C2a <= 0.80 mm, got ${t1Cone.profile.bodyDiameterMm}`,
        );
        assert.ok(
            renderedConeLeanFromVerticalDeg(t1Cone.normal) < renderedConeLeanFromVerticalDeg(trunkCone.normal) - 0.5,
            `expected -Z/open-SDF nudge to steepen trunk cone axis from ${renderedConeLeanFromVerticalDeg(trunkCone.normal).toFixed(1)}°`,
        );
        assert.ok(
            b1Cone.profile.bodyDiameterMm >= 0.45 - 1e-6 && b1Cone.profile.bodyDiameterMm <= 0.80 + 1e-6,
            `syncContactConeDiameters branch cone body must stay in [0.45, 0.80], got ${b1Cone.profile.bodyDiameterMm.toFixed(3)}`,
        );
        assert.ok(
            l1Cone.profile.bodyDiameterMm >= 0.45 - 1e-6 && l1Cone.profile.bodyDiameterMm <= 0.80 + 1e-6,
            `syncContactConeDiameters leaf cone body must stay in [0.45, 0.80], got ${l1Cone.profile.bodyDiameterMm.toFixed(3)}`,
        );
        assert.ok(
            tThinSynced.profile.bodyDiameterMm <= 0.40 + 1e-6,
            `M-C2a must cap thin trunk cone body <= 0.40 mm, got ${tThinSynced.profile.bodyDiameterMm}`,
        );

        // applyEdgeSafeguardsToDraftCones on a concave corner cone must also never crush >= 0.45 mm cone to 0.25 mm
        const concaveCone: ContactCone = {
            ...trunkCone,
            capAnchor: {
                nMean: { x: surfaceNormal.x, y: surfaceNormal.y, z: surfaceNormal.z },
                baseNormal: { x: surfaceNormal.x, y: surfaceNormal.y, z: surfaceNormal.z },
                thetaSpreadRad: THREE.MathUtils.degToRad(40),
                rimSlackRad: 0,
                thetaCapRad: THREE.MathUtils.degToRad(40),
                coneAngleLimitRad: THREE.MathUtils.degToRad(30),
                isConcave: true,
                downwardTriCount: 2,
                tipPos: { x: 0.4, y: 0, z: 10 },
            },
        };
        const cornerDraft: SupportState = {
            ...draft,
            trunks: {
                ...draft.trunks,
                t1: {
                    ...draft.trunks['t1'],
                    contactCone: concaveCone,
                },
            },
        };
        const safeguarded = applyEdgeSafeguardsToDraftCones(cornerDraft, MODEL, mesh, { mode: 'bisector' });
        const sgTrunkBody = safeguarded.draft.trunks['t1'].contactCone!.profile.bodyDiameterMm;
        assert.ok(
            sgTrunkBody >= 0.45 - 1e-6 && sgTrunkBody <= 0.80 + 1e-6,
            `applyEdgeSafeguardsToDraftCones must not crush concave trunk cone body below 0.45 mm, got ${sgTrunkBody.toFixed(3)}`,
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        geom.dispose();
    }
});

test('PR-C5: auto branchBuilder (!manual) rejects >75° horizontal side-wall cones while manual === true remains unblocked', () => {
    initializeBVH();
    // Upward-tilted side wall normal (+20° above horizontal = 110° from -Z):
    // within 30° polar sweep the steepest achievable axis is 80° from vertical (> 75° side-wall limit).
    const tipPos = { x: 0, y: 0, z: 10 };
    const tiltRad = THREE.MathUtils.degToRad(20);
    const tipNormal = { x: Math.cos(tiltRad), y: 0, z: Math.sin(tiltRad) };
    const parentKnot: Knot = {
        id: 'k-sidewall',
        parentShaftId: 't-sidewall-s0',
        pos: { x: 5, y: 0, z: 4 },
        diameter: 1.0,
    };

    const autoRes = buildBranchData({
        tipPos,
        tipNormal,
        modelId: MODEL,
        parentKnot,
        shaftDiameterMm: 0.8,
        tipContactDiameterMm: 0.28,
        manual: false,
    });
    assert.ok(
        autoRes.supportData.error !== undefined,
        `auto branchBuilder (!manual) must reject >75° horizontal side-wall cone, got error=${autoRes.supportData.error}`,
    );

    const manualRes = buildBranchData({
        tipPos,
        tipNormal,
        modelId: MODEL,
        parentKnot,
        manual: true,
    });
    assert.equal(
        manualRes.supportData.error,
        undefined,
        `manual branchBuilder (manual: true) must remain unblocked, got error=${manualRes.supportData.error}`,
    );
});

test('PR-C5: fanLeafToHost rejects horizontal side-wall cones and validateAndCullOrphans culls side-wall and twig-collapsed Leaf/Branch cones', () => {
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
                segments: [makeSeg('t1-s0', 1.0, 1, 14)],
                contactCone: makeCone('t1-c', 15.5, 1.0, 0.30),
            },
        },
    };

    // 1. fanLeafToHost with an upward-tilted crest normal (+20° above horizontal) at branch span (~6.5 mm):
    //    auto branch cone leans > 75° and must be rejected.
    const pool = collectFanShaftPoints(draft);
    const tiltRad = THREE.MathUtils.degToRad(20);
    const crestNormal = { x: Math.cos(tiltRad), y: 0, z: Math.sin(tiltRad) };
    const fanRes = fanLeafToHost(
        { x: 4.8, y: 0, z: 12.5 },
        MODEL,
        pool,
        new Set(),
        'c5-sidewall',
        8.0,
        8.0,
        50,
        10,
        draft,
        undefined,
        'stabilizer',
        'steepest',
        12,
        undefined,
        undefined,
        0.28,
        undefined,
        {
            preResolvedTip: true,
            preResolvedNormal: crestNormal,
            skipSurfaceRaycast: true,
        },
    );
    if (fanRes.ok) {
        const placedCone = fanRes.kind === 'branch'
            ? fanRes.draft.branches[fanRes.entityId]?.contactCone
            : fanRes.draft.leaves[fanRes.entityId]?.contactCone;
        assert.ok(placedCone, 'placed member has contactCone');
        assert.equal(
            isRenderedConeSideWall(placedCone.normal),
            false,
            `fanLeafToHost must never emit a >75° horizontal side-wall cone (got ${renderedConeLeanFromVerticalDeg(placedCone.normal).toFixed(1)}°)`,
        );
    }

    // 2. validateAndCullOrphans culls:
    //    (a) a Branch whose knot->tip chord is steep (30°) but rendered cone.normal is 82° (>75° side-wall)
    //    (b) a Leaf whose rendered cone is twig-collapsed (bodyDiameterMm = 0.28 < 0.45 && leanDeg = 66° > 60°)
    //    while keeping a healthy Leaf (bodyDiameterMm = 0.55 >= 0.45 at 66° lean).
    const lean82 = THREE.MathUtils.degToRad(82);
    const lean66 = THREE.MathUtils.degToRad(66);
    const cullDraft: SupportState = {
        ...draft,
        knots: {
            kBadBranch: { id: 'kBadBranch', parentShaftId: 't1-s0', t: 0.3, pos: { x: 0, y: 0, z: 5 }, diameter: 1.125 },
            kTwigLeaf: { id: 'kTwigLeaf', parentShaftId: 't1-s0', t: 0.6, pos: { x: 0, y: 0, z: 9 }, diameter: 1.125 },
            kGoodLeaf: { id: 'kGoodLeaf', parentShaftId: 't1-s0', t: 0.7, pos: { x: 0, y: 0, z: 10 }, diameter: 1.125 },
        },
        branches: {
            bSidewall: {
                id: 'bSidewall',
                typeId: 'branch',
                modelId: MODEL,
                parentKnotId: 'kBadBranch',
                segments: [{
                    id: 'bSidewall-s0',
                    diameter: 0.8,
                    bottomJoint: { id: 'bs-b', pos: { x: 0, y: 0, z: 5 }, diameter: 0.9 },
                    topJoint: { id: 'bs-t', pos: { x: 2.0, y: 0, z: 9.8 }, diameter: 0.9 },
                }],
                contactCone: {
                    ...makeCone('bSidewall-c', 10.0, 0.80, 0.28),
                    pos: { x: 3.0, y: 0, z: 10.0 },
                    normal: { x: Math.sin(lean82), y: 0, z: -Math.cos(lean82) },
                    surfaceNormal: { x: Math.sin(lean82), y: 0, z: -Math.cos(lean82) },
                },
            },
        },
        leaves: {
            lTwigCollapsed: {
                id: 'lTwigCollapsed',
                typeId: 'leaf',
                modelId: MODEL,
                parentKnotId: 'kTwigLeaf',
                contactCone: {
                    ...makeCone('lTwig-c', 10.0, 0.28, 0.25),
                    pos: { x: 2.2, y: 0, z: 10.0 },
                    normal: { x: Math.sin(lean66), y: 0, z: -Math.cos(lean66) },
                    surfaceNormal: { x: Math.sin(lean66), y: 0, z: -Math.cos(lean66) },
                },
            },
            lHealthy: {
                id: 'lHealthy',
                typeId: 'leaf',
                modelId: MODEL,
                parentKnotId: 'kGoodLeaf',
                contactCone: {
                    ...makeCone('lGood-c', 11.0, 0.55, 0.25),
                    pos: { x: -2.2, y: 0, z: 11.0 },
                    normal: { x: -Math.sin(lean66), y: 0, z: -Math.cos(lean66) },
                    surfaceNormal: { x: -Math.sin(lean66), y: 0, z: -Math.cos(lean66) },
                },
            },
        },
    };

    const { draft: cleaned, orphans } = validateAndCullOrphans(cullDraft, undefined, MODEL);
    assert.equal(cleaned.branches['bSidewall'], undefined, 'horizontal side-wall branch cone (>75°) must be culled');
    assert.equal(cleaned.leaves['lTwigCollapsed'], undefined, 'twig-collapsed leaf cone (<0.45mm at >60° lean) must be culled');
    assert.ok(cleaned.leaves['lHealthy'], 'healthy leaf cone (>=0.45mm at 66° lean) must be kept');
    assert.ok(
        orphans.some((o) => o.id === 'bSidewall') && orphans.some((o) => o.id === 'lTwigCollapsed'),
        `both bad members must be reported in orphans, got ${orphans.map((o) => o.id).join(', ')}`,
    );
});
