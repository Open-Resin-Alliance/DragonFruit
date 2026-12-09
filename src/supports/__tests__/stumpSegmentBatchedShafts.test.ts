import assert from 'node:assert/strict';
import test from 'node:test';

import type { InstancedJoint } from '../SupportPrimitives/Joint/InstancedJointGroup';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import { resolveSegmentEndpoints } from '../SupportPrimitives/Knot/segmentEndpoints';
import {
    batchesInView,
    buildPlainShaftSet,
    collectSceneBatchedTypeJoints,
    collectShaftJoints,
    groupPlainShaftsForSceneBatch,
} from '../rendering/batchCoverage';
import { getSupportTypeDescriptor } from '../supportTypeRegistry';
import type { Roots, Stump, Vec3 } from '../types';

const MODEL_ID = 'model-stump-batch';

function makeCone(id: string, tipPos: Vec3, lengthMm: number, socketJointId?: string): ContactCone {
    return {
        id,
        pos: tipPos,
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: {
            type: 'disk',
            contactDiameterMm: 0.35,
            bodyDiameterMm: 1.0,
            lengthMm,
            penetrationMm: 0,
            diskThicknessMm: 0.1,
            maxStandoffMm: 0.25,
            standoffAngleThreshold: Math.PI / 4,
        },
        ...(socketJointId ? { socketJointId } : {}),
    };
}

function makeClassicZeroSegmentStump(id: string): Stump {
    return {
        id,
        typeId: 'stump',
        modelId: MODEL_ID,
        rootPos: { x: 2, y: 3, z: 0 },
        rootBaseDiameter: 2.0,
        rootTopDiameter: 1.5,
        rootHeight: 1.0,
        joint: { id: `${id}-base-joint`, pos: { x: 2, y: 3, z: 1.1 }, diameter: 1.5 },
        segments: [],
        contactCone: makeCone(`${id}-cone`, { x: 2, y: 3, z: 2.6 }, 1.5, `${id}-base-joint`),
    };
}

function makeOneSegmentStump(id: string): Stump {
    const topJointId = `${id}-top-joint`;
    const cone = makeCone(`${id}-cone`, { x: 4, y: -1, z: 4.2 }, 1.0, topJointId);
    const socketPos = getFinalSocketPosition(cone);
    return {
        id,
        typeId: 'stump',
        modelId: MODEL_ID,
        rootPos: { x: 4, y: -1, z: 0 },
        rootBaseDiameter: 1.8,
        rootTopDiameter: 1.1,
        rootHeight: 1.5,
        joint: { id: `${id}-base-joint`, pos: { x: 4, y: -1, z: 1.6 }, diameter: 1.1 },
        segments: [
            {
                id: `${id}-seg-0`,
                diameter: 1.0,
                topJoint: { id: topJointId, pos: socketPos, diameter: 1.1 },
            },
        ],
        contactCone: cone,
    };
}

function makeTwoSegmentStump(id: string): Stump {
    const midJointId = `${id}-mid-joint`;
    const topJointId = `${id}-top-joint`;
    const cone = makeCone(`${id}-cone`, { x: -3, y: 5, z: 4.8 }, 0.9, topJointId);
    const socketPos = getFinalSocketPosition(cone);
    return {
        id,
        typeId: 'stump',
        modelId: MODEL_ID,
        rootPos: { x: -3, y: 5, z: 0 },
        rootBaseDiameter: 1.9,
        rootTopDiameter: 1.15,
        rootHeight: 1.2,
        joint: { id: `${id}-base-joint`, pos: { x: -3, y: 5, z: 1.3 }, diameter: 1.15 },
        segments: [
            {
                id: `${id}-seg-0`,
                diameter: 1.05,
                topJoint: { id: midJointId, pos: { x: -3, y: 5, z: 2.6 }, diameter: 1.15 },
            },
            {
                id: `${id}-seg-1`,
                diameter: 1.05,
                topJoint: { id: topJointId, pos: socketPos, diameter: 1.15 },
            },
        ],
        contactCone: cone,
    };
}

test('stump batches shafts in both normal Support view and simple view', () => {
    const stumpDescriptor = getSupportTypeDescriptor('stump');
    assert.equal(
        batchesInView('shaft', stumpDescriptor, false),
        true,
        'Support tab normal view batches stump trunk shafts',
    );
    assert.equal(
        batchesInView('shaft', stumpDescriptor, true),
        true,
        'Simple view batches stump trunk shafts',
    );
});

test('resolveSegmentEndpoints resolves inlineRoot base joint (or hosts.root top) for 1-segment and 2-segment stumps without bottomJoint', () => {
    const oneSeg = makeOneSegmentStump('stump-1seg');
    const ep0 = resolveSegmentEndpoints(oneSeg, oneSeg.segments[0]!, 0);
    assert.ok(ep0, '1-segment stump without segment[0].bottomJoint resolves non-null endpoints');
    assert.deepEqual(ep0.start, oneSeg.joint.pos);
    assert.deepEqual(ep0.end, oneSeg.segments[0]!.topJoint!.pos);

    // Explicit hosts.root override resolves from root top when supplied.
    const syntheticHostRoot: Roots = {
        id: 'override-root',
        modelId: MODEL_ID,
        transform: {
            pos: { x: 4, y: -1, z: 0 },
            rot: { x: 0, y: 0, z: 0, w: 1 },
        },
        diameter: 1.8,
        diskHeight: 0.2,
        coneHeight: 1.8,
    };
    const epWithHostRoot = resolveSegmentEndpoints(oneSeg, oneSeg.segments[0]!, 0, { root: syntheticHostRoot });
    assert.ok(epWithHostRoot);
    assert.deepEqual(epWithHostRoot.start, { x: 4, y: -1, z: 2.0 });
    assert.deepEqual(epWithHostRoot.end, oneSeg.segments[0]!.topJoint!.pos);

    const twoSeg = makeTwoSegmentStump('stump-2seg');
    const twoEp0 = resolveSegmentEndpoints(twoSeg, twoSeg.segments[0]!, 0);
    const twoEp1 = resolveSegmentEndpoints(twoSeg, twoSeg.segments[1]!, 1);
    assert.ok(twoEp0, '2-segment stump segment[0] resolves');
    assert.ok(twoEp1, '2-segment stump segment[1] resolves');
    assert.deepEqual(twoEp0.start, twoSeg.joint.pos);
    assert.deepEqual(twoEp0.end, twoSeg.segments[0]!.topJoint!.pos);
    assert.deepEqual(twoEp1.start, twoSeg.segments[0]!.topJoint!.pos);
    assert.deepEqual(twoEp1.end, twoSeg.segments[1]!.topJoint!.pos);
});

test('batched plain shafts and shaft joints emit trunk cylinders + base stump.joint for unselected segmented stumps, 0 for 0-segment stumps, and exclude selected stumps', () => {
    const classic = makeClassicZeroSegmentStump('stump-classic');
    const unselectedOne = makeOneSegmentStump('stump-unselected-1');
    const unselectedTwo = makeTwoSegmentStump('stump-unselected-2');
    const selectedOne = makeOneSegmentStump('stump-selected-1');
    const allStumps = [classic, unselectedOne, unselectedTwo, selectedOne];

    const shaftSet = buildPlainShaftSet('stump', allStumps, () => ({}));
    const jointSet = collectShaftJoints('stump', allStumps);

    // 0-segment classic leaf stump emits 0 shafts and 0 shaft joints.
    assert.equal(shaftSet.has(classic.id), false, '0-segment classic stump emits 0 batched shafts');
    assert.equal(jointSet.has(classic.id), false, '0-segment classic stump emits 0 batched shaft joints');

    // Unselected segmented stumps include trunk cylinders and entity-level base stump.joint + top joints.
    assert.equal(shaftSet.get(unselectedOne.id)?.shafts.length, 1);
    assert.deepEqual(shaftSet.get(unselectedOne.id)?.shafts[0]?.start, unselectedOne.joint.pos);
    assert.deepEqual(shaftSet.get(unselectedOne.id)?.shafts[0]?.end, unselectedOne.segments[0]!.topJoint!.pos);

    assert.equal(shaftSet.get(unselectedTwo.id)?.shafts.length, 2);
    assert.deepEqual(
        jointSet.get(unselectedOne.id)?.joints.map((j) => j.id),
        [unselectedOne.joint.id, unselectedOne.segments[0]!.topJoint!.id],
    );
    assert.deepEqual(
        jointSet.get(unselectedTwo.id)?.joints.map((j) => j.id),
        [
            unselectedTwo.joint.id,
            unselectedTwo.segments[0]!.topJoint!.id,
            unselectedTwo.segments[1]!.topJoint!.id,
        ],
    );

    // Scene batch grouping excludes selected stumps so StumpRenderer never double-renders.
    const selectedIds = new Set<string>([selectedOne.id]);
    const batchedShaftGroups = groupPlainShaftsForSceneBatch('stump', allStumps, shaftSet, selectedIds, {
        resolveColor: () => '#ff8800',
    });
    const emittedShaftSupportIds = batchedShaftGroups.flatMap((g) => g.shafts.map((s) => s.supportId));
    assert.deepEqual(emittedShaftSupportIds, [
        unselectedOne.id,
        unselectedTwo.id,
        unselectedTwo.id,
    ]);
    assert.equal(
        emittedShaftSupportIds.includes(selectedOne.id),
        false,
        'selected stump excluded from batched shafts',
    );

    const emittedJoints: InstancedJoint[] = [];
    collectSceneBatchedTypeJoints(
        'stump',
        allStumps,
        jointSet,
        selectedIds,
        (_color, joints) => emittedJoints.push(...joints),
    );
    assert.deepEqual(
        emittedJoints.map((j) => j.id),
        [
            unselectedOne.joint.id,
            unselectedOne.segments[0]!.topJoint!.id,
            unselectedTwo.joint.id,
            unselectedTwo.segments[0]!.topJoint!.id,
            unselectedTwo.segments[1]!.topJoint!.id,
        ],
    );
    assert.equal(
        emittedJoints.some((j) => j.supportId === selectedOne.id),
        false,
        'selected stump excluded from batched joints',
    );
});
