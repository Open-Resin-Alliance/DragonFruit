import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH, accelerateGeometry } from '@/utils/bvh';
import { JOINT_DIAMETER_OFFSET_MM } from '../constants';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { applySettingsToSupportTarget, addSupportEntity, getSnapshot, resetStore } from '../state';
import { buildStumpData } from '../SupportTypes/Stump/stumpBuilder';
import { DEFAULT_TIP_PROFILE, type ContactCone } from '../SupportPrimitives/ContactCone/types';
import { getSupportTypeDescriptor } from '../supportTypeRegistry';
import {
    buildSupportGraph,
    reinforceOverloadedFrameMembers,
    reinforcementDiameterCapMm,
    solveSupportFrameStress,
} from '../autoSupport/supportGraphStress';
import {
    reconcileStumpConeBodyWithHost,
    syncContactConeDiameters,
} from '../autoSupport/autoPlace';
import {
    resolveBatchedInlineRootInstance,
    resolveBatchedInlineRootJointDiameter,
} from '../SupportRenderer';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import type { Stump, SupportState } from '../types';

const SCENE_JOINT_BLEND_MM = JOINT_DIAMETER_OFFSET_MM * 0.75;

function makeSegmentedStump(
    id: string,
    opts: {
        shaftDia: number;
        jointDia: number;
        bodyDia: number;
        contactDia?: number;
        rootTopDia?: number;
        rootBaseDia?: number;
        tipZ?: number;
    },
): Stump {
    const tipZ = opts.tipZ ?? 4.2;
    const contactDia = opts.contactDia ?? 0.35;
    const cone: ContactCone = {
        id: `${id}-cone`,
        pos: { x: 0, y: 0, z: tipZ },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        socketJointId: `${id}-top-joint`,
        profile: {
            ...DEFAULT_TIP_PROFILE,
            contactDiameterMm: contactDia,
            bodyDiameterMm: opts.bodyDia,
            lengthMm: 1.0,
        },
    };
    return {
        id,
        typeId: 'stump',
        modelId: 'model-a',
        rootPos: { x: 0, y: 0, z: 0 },
        rootBaseDiameter: opts.rootBaseDia ?? 2.0,
        rootTopDiameter: opts.rootTopDia ?? opts.shaftDia,
        rootHeight: 1.0,
        joint: { id: `${id}-base-joint`, pos: { x: 0, y: 0, z: 1.1 }, diameter: opts.jointDia },
        segments: [
            {
                id: `${id}-seg-0`,
                diameter: opts.shaftDia,
                topJoint: { id: `${id}-top-joint`, pos: { x: 0, y: 0, z: tipZ - 1.0 }, diameter: opts.jointDia },
            },
        ],
        contactCone: cone,
    };
}

test('buildStumpData enforces coneBottom <= hostShaft <= renderedJoint across narrow, wide, and extreme contact overrides', () => {
    resetStore();
    setSettings(createDefaultSettings());

    const cases = [
        { label: 'narrow shaft 0.75', shaftDiameterMm: 0.75, tipContactDiameterMm: 0.30 },
        { label: 'medium shaft 1.10', shaftDiameterMm: 1.10, tipContactDiameterMm: 0.35 },
        { label: 'wide shaft 1.50', shaftDiameterMm: 1.50, tipContactDiameterMm: 0.45 },
        { label: 'contact wider than shaft', shaftDiameterMm: 0.75, tipContactDiameterMm: 0.95 },
    ];

    for (const c of cases) {
        const { stump } = buildStumpData({
            tipPos: { x: 0, y: 0, z: 3.5 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'model-a',
            overrides: {
                shaftDiameterMm: c.shaftDiameterMm,
                tipContactDiameterMm: c.tipContactDiameterMm,
                rootsDiameterMm: 2.0,
            },
        });

        assert.ok(stump.segments.length > 0, `${c.label}: builds segmented stump`);
        const hostShaft = stump.segments[stump.segments.length - 1]!.diameter;
        const coneBottom = stump.contactCone.profile.bodyDiameterMm;
        const renderedBaseJoint = stump.joint.diameter - SCENE_JOINT_BLEND_MM;
        const renderedTopJoint = stump.segments[stump.segments.length - 1]!.topJoint!.diameter - SCENE_JOINT_BLEND_MM;

        assert.ok(
            coneBottom <= hostShaft + 1e-6,
            `${c.label}: coneBottom (${coneBottom}) <= hostShaft (${hostShaft})`,
        );
        assert.ok(
            hostShaft <= renderedBaseJoint + 1e-6,
            `${c.label}: hostShaft (${hostShaft}) <= renderedBaseJoint (${renderedBaseJoint})`,
        );
        assert.ok(
            hostShaft <= renderedTopJoint + 1e-6,
            `${c.label}: hostShaft (${hostShaft}) <= renderedTopJoint (${renderedTopJoint})`,
        );
    }
});

test('reinforceOverloadedFrameMembers reinforces overloaded stumps while maintaining coneBottom <= hostShaft <= renderedJoint', () => {
    assert.equal(reinforcementDiameterCapMm('stump'), 1.4);

    const stump = makeSegmentedStump('stump-fea', {
        shaftDia: 0.85,
        jointDia: 0.95,
        bodyDia: 1.15, // intentionally violating coneBottom > hostShaft
        tipZ: 4.5,
    });
    const draft: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        stumps: { [stump.id]: stump },
    };

    const graph = buildSupportGraph(draft, 'model-a');
    assert.ok(graph.members.length >= 2, 'segmented stump emits shaft + cone members');
    const tipNodeIdx = graph.nodes.findIndex((n) => n.kind === 'tip');
    assert.ok(tipNodeIdx >= 0);

    const report = solveSupportFrameStress(graph, undefined, {
        explicitNodalLoads: new Map([[tipNodeIdx, [2.0, 0, 4.0, 0, 0, 0]]]),
    });

    const reinforced = reinforceOverloadedFrameMembers(draft, report, undefined, 'model-a');
    assert.equal(reinforced.changed, true, 'overloaded stump is reinforced');
    assert.equal(reinforced.reinforcedStumps, 1);

    const nextStump = reinforced.snapshot.stumps[stump.id]!;
    const hostShaft = nextStump.segments[nextStump.segments.length - 1]!.diameter;
    const coneBottom = nextStump.contactCone.profile.bodyDiameterMm;
    const renderedBaseJoint = nextStump.joint.diameter - SCENE_JOINT_BLEND_MM;
    const renderedTopJoint = nextStump.segments[nextStump.segments.length - 1]!.topJoint!.diameter - SCENE_JOINT_BLEND_MM;

    assert.ok(hostShaft > 0.85, `stump shaft thickened (${hostShaft})`);
    assert.ok(coneBottom <= hostShaft + 1e-6, `coneBottom (${coneBottom}) <= hostShaft (${hostShaft})`);
    assert.ok(hostShaft <= renderedBaseJoint + 1e-6, `hostShaft (${hostShaft}) <= renderedBaseJoint (${renderedBaseJoint})`);
    assert.ok(hostShaft <= renderedTopJoint + 1e-6, `hostShaft (${hostShaft}) <= renderedTopJoint (${renderedTopJoint})`);
});

test('reconcileStumpConeBodyWithHost co-widens unblocked stump shaft/joints and clamps when blocked by mesh', () => {
    const unblocked = makeSegmentedStump('stump-unblocked', {
        shaftDia: 0.80,
        jointDia: 0.90,
        bodyDia: 0.80,
        contactDia: 0.35,
    });
    const updatedBody = reconcileStumpConeBodyWithHost(unblocked, 1.15);
    assert.equal(updatedBody, 1.15, 'unblocked stump co-widens shaft to accept desiredBodyDia');
    assert.ok(unblocked.segments[0]!.diameter >= 1.15 - 1e-6);
    assert.ok(unblocked.joint.diameter - SCENE_JOINT_BLEND_MM >= unblocked.segments[0]!.diameter - 1e-6);
    assert.ok(unblocked.segments[0]!.topJoint!.diameter - SCENE_JOINT_BLEND_MM >= unblocked.segments[0]!.diameter - 1e-6);
    assert.equal(unblocked.contactCone.profile.contactDiameterMm, 0.35, 'contact tip untouched');

    // Place a wall right beside the shaft (x = 0.45) so widening past 0.80 mm is blocked.
    initializeBVH();
    const wallGeom = new THREE.BoxGeometry(1.0, 4.0, 5.0).translate(0.95, 0, 2.5); // x in [0.45, 1.45]
    accelerateGeometry(wallGeom);
    const wallMesh = new THREE.Mesh(wallGeom, new THREE.MeshBasicMaterial());
    wallMesh.updateMatrixWorld(true);

    const blocked = makeSegmentedStump('stump-blocked', {
        shaftDia: 0.80,
        jointDia: 0.90,
        bodyDia: 0.80,
        contactDia: 0.35,
    });
    const clampedBody = reconcileStumpConeBodyWithHost(blocked, 1.15, wallMesh);
    assert.ok(clampedBody <= blocked.segments[0]!.diameter + 1e-6, `blocked stump clamps body (${clampedBody}) <= shaft (${blocked.segments[0]!.diameter})`);
    assert.equal(blocked.segments[0]!.diameter, 0.80, 'blocked shaft did not widen into wall');
    assert.equal(blocked.contactCone.profile.contactDiameterMm, 0.35, 'contact tip untouched');
});

test('syncContactConeDiameters clamps oversized stump cone body <= host shaft without altering contact tip', () => {
    const stump = makeSegmentedStump('stump-sync', {
        shaftDia: 0.85,
        jointDia: 0.85, // too narrow once blend is subtracted
        bodyDia: 1.25, // wider than host shaft
        contactDia: 0.34,
    });
    const draft: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        stumps: { [stump.id]: stump },
    };

    const synced = syncContactConeDiameters(draft, 'model-a');
    assert.notEqual(synced, draft, 'sync modifies violating stump');
    const next = synced.stumps[stump.id]!;
    const hostShaft = next.segments[0]!.diameter;
    assert.ok(next.contactCone.profile.bodyDiameterMm <= hostShaft + 1e-6, 'body clamped <= hostShaft');
    assert.equal(next.contactCone.profile.contactDiameterMm, 0.34, 'contact tip unchanged');
    assert.ok(next.joint.diameter - SCENE_JOINT_BLEND_MM >= hostShaft - 1e-6, 'base joint clears hostShaft');
    assert.ok(next.segments[0]!.topJoint!.diameter - SCENE_JOINT_BLEND_MM >= hostShaft - 1e-6, 'top joint clears hostShaft');
});

test('applySettingsToSupportTarget enforces coneBottom <= hostShaft on inlineRoot while preserving rootTopDiameter and stretchConeToSocketZ', () => {
    resetStore();
    const stump = makeSegmentedStump('stump-edit', {
        shaftDia: 1.0,
        jointDia: 0.9,
        bodyDia: 1.0,
        rootTopDia: 1.0,
        tipZ: 4.5,
    });
    addSupportEntity('stump', stump);

    const base = createDefaultSettings();
    const edits = {
        ...base,
        shaft: { ...base.shaft, diameterMm: 1.05 },
        tip: { ...base.tip, bodyDiameterMm: 1.85, contactDiameterMm: 0.40 },
        roots: { ...base.roots, diameterMm: 4.0, neckDiameterMm: 1.4, coneHeightMm: 2.2 },
    };

    assert.equal(applySettingsToSupportTarget({ kind: 'stump', id: 'stump-edit' }, edits), true);
    const updated = getSnapshot().stumps['stump-edit']!;
    assert.equal(updated.rootTopDiameter, edits.roots.neckDiameterMm, 'rootTopDiameter contract preserved');
    assert.ok(
        updated.contactCone.profile.bodyDiameterMm <= updated.segments[0]!.diameter + 1e-6,
        `coneBottom (${updated.contactCone.profile.bodyDiameterMm}) <= hostShaft (${updated.segments[0]!.diameter})`,
    );
    assert.ok(
        updated.joint.diameter - SCENE_JOINT_BLEND_MM >= updated.segments[0]!.diameter - 1e-6,
        'rendered base joint >= hostShaft',
    );
});

test('batched inlineRoot root instance uses segments[0].diameter and batched joint stays >= hostShaft >= coneBottom', () => {
    const endpoint = getSupportTypeDescriptor('stump').lower;
    const stump = makeSegmentedStump('stump-batch', {
        shaftDia: 1.2,
        jointDia: 1.2, // equal to shaft; subtracting blend would dip below 1.2 without floor
        bodyDia: 1.15,
        rootTopDia: 1.5, // differs from segments[0].diameter
    });

    const rootInst = resolveBatchedInlineRootInstance(endpoint, stump as never);
    assert.ok(rootInst);
    assert.equal(rootInst.topRadius, 1.2 / 2, 'batched inlineRoot topRadius uses segments[0].diameter');

    const renderedJointDia = resolveBatchedInlineRootJointDiameter(
        stump.joint.diameter,
        stump.segments[0]!.diameter,
        stump.contactCone.profile.bodyDiameterMm,
    );
    assert.ok(renderedJointDia >= stump.segments[0]!.diameter - 1e-6, 'rendered joint >= hostShaft');
    assert.ok(renderedJointDia >= stump.contactCone.profile.bodyDiameterMm - 1e-6, 'rendered joint >= coneBottom');
});
