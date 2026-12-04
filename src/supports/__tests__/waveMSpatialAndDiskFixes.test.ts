import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    measurePoseStability,
    plateContactsFromStability,
    posedPositions,
} from '../autoSupport/poseStability';
import { computeStabilizationAnchors } from '../autoSupport/stabilization';
import {
    buildSupportGraph,
    solveSupportFrameStress,
} from '../autoSupport/supportGraphStress';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import type { SupportState } from '../types';

type RepresentativeLayerProfile = NonNullable<Parameters<typeof solveSupportFrameStress>[1]>;

function makeBoxMesh(
    width: number,
    depth: number,
    height: number,
    zMin: number,
): THREE.Mesh {
    const geom = new THREE.BoxGeometry(width, depth, height);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, zMin + height / 2);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeSimpleSupportGraph(tipZ: number) {
    const snapshot: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            r1: {
                id: 'r1',
                modelId: 'm',
                transform: { pos: { x: 0, y: 0, z: 0 } },
                diameter: 2.0,
                diskHeight: 0.5,
                coneHeight: 0.5,
            } as never,
        },
        trunks: {
            t1: {
                id: 't1',
                modelId: 'm',
                rootId: 'r1',
                segments: [
                    {
                        id: 's1',
                        diameter: 1.0,
                        bottomJoint: { id: 'j0', pos: { x: 0, y: 0, z: 1.0 }, diameter: 1.0 },
                        topJoint: { id: 'j1', pos: { x: 0, y: 0, z: tipZ - 0.5 }, diameter: 1.0 },
                    },
                ],
                contactCone: {
                    id: 'c1',
                    pos: { x: 0, y: 0, z: tipZ },
                    normal: { x: 0, y: 0, z: -1 },
                    profile: {
                        type: 'disk' as const,
                        contactDiameterMm: 0.28,
                        bodyDiameterMm: 1.0,
                        lengthMm: 2.5,
                        penetrationMm: 0,
                    },
                },
            } as never,
        },
    };
    return buildSupportGraph(snapshot, 'm');
}

test('M1 S-A2: Auto-Lifted model (zMin = 5mm > plateZ = 0) yields plateContacts === undefined for both hasRaft false and true, routing 100% peel force into support frame', () => {
    const liftedMesh = makeBoxMesh(20, 20, 10, 5.0);
    const worldPos = posedPositions(liftedMesh);
    const index = liftedMesh.geometry.getIndex()?.array as ArrayLike<number> | undefined;

    for (const hasRaft of [false, true]) {
        const stability = measurePoseStability(worldPos, index, 0, 0, undefined, hasRaft);
        assert.ok(stability.plateZMm >= 4.99, `expected plateZMm ≈ 5, got ${stability.plateZMm}`);
        const plateContacts = plateContactsFromStability(stability);
        assert.equal(
            plateContacts,
            undefined,
            `lifted model (hasRaft=${hasRaft}) must not produce direct plateContacts`,
        );

        const graph = makeSimpleSupportGraph(5.0);
        const profile: RepresentativeLayerProfile = {
            layers: [
                { zMm: 5.0, areaMm2: 400, areaJumpRatio: 1.0, clusterSpanCount: 1 },
                { zMm: 10.0, areaMm2: 400, areaJumpRatio: 1.0, clusterSpanCount: 1 },
            ],
            peakAreaMm2: 400,
            sampledPlaneCount: 2,
        };
        const withGatedContacts = solveSupportFrameStress(graph, profile, {
            areaPerSupportMm2: 10,
            plateContacts,
        });
        const baselineNoPlate = solveSupportFrameStress(graph, profile, {
            areaPerSupportMm2: 10,
            plateContacts: undefined,
        });
        assert.ok(
            withGatedContacts.maxTipUtilizationPct > 0,
            `lifted model (hasRaft=${hasRaft}) must load support frame`,
        );
        assert.equal(
            withGatedContacts.maxTipUtilizationPct,
            baselineNoPlate.maxTipUtilizationPct,
            `lifted model (hasRaft=${hasRaft}) must route 100% of peel force into support frame`,
        );
    }

    // Grounded model at zMin = 0 still produces valid plateContacts
    const groundedMesh = makeBoxMesh(20, 20, 10, 0.0);
    const groundedPos = posedPositions(groundedMesh);
    const groundedIndex = groundedMesh.geometry.getIndex()?.array as ArrayLike<number> | undefined;
    const groundedStability = measurePoseStability(groundedPos, groundedIndex, 0, 0, undefined, false);
    const groundedContacts = plateContactsFromStability(groundedStability);
    assert.ok(groundedContacts && groundedContacts.length >= 3, 'grounded model keeps plateContacts');
});

test('M1 S-A3: computeStabilizationAnchors does not declare lifted bottom direct plate bearing unless assumeDroppedToPlate is true', () => {
    const liftedFlatBox = makeBoxMesh(20, 20, 10, 5.0);
    const liftedAnchors = computeStabilizationAnchors(liftedFlatBox);
    assert.ok(
        liftedAnchors.length > 0,
        'lifted flat box (zMin = 5mm) must not be declared stable on direct plate bearing',
    );

    const droppedAnchors = computeStabilizationAnchors(liftedFlatBox, {
        assumeDroppedToPlate: true,
    });
    assert.deepEqual(
        droppedAnchors,
        [],
        'lifted flat box with assumeDroppedToPlate: true is stable on its flat base',
    );
});

test('M1 S-C4b: stabilization.ts welds vertices in world space after matrixWorld scaling', () => {
    // Corner-down 20mm box authored at 1e-6 local scale and scaled by 1e6 in world space.
    // In local space all vertices sit within ±1e-5, so local-space rounding at 1e4 collapses
    // the entire mesh to a single vertex (0 edges -> 0 anchors). World-space welding preserves it.
    const scale = 1e6;
    const geom = new THREE.BoxGeometry(20 / scale, 20 / scale, 20 / scale);
    const mesh = new THREE.Mesh(geom);
    const axis = new THREE.Vector3(1, -1, 0).normalize();
    mesh.quaternion.setFromAxisAngle(axis, Math.acos(1 / Math.sqrt(3)));
    mesh.scale.set(scale, scale, scale);
    mesh.updateMatrixWorld(true);

    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(
        anchors.length >= 6,
        `world-space welding must preserve corner-down box edges under large matrixWorld scale (got ${anchors.length} anchors)`,
    );
});
