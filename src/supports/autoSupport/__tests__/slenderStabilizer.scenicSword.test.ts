import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { buildMeshBVH } from '@/utils/bvh';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clearHistory } from '../../../history/historyStore';
import type { DetectedIsland, SubVolumeBranch } from '../../../volumeAnalysis/Islands/types';
import {
    computeAutoSupportPlan,
    validateAndCullOrphans,
} from '../autoPlace';
import { resetAutoPlaceWorkerCache } from '../autoPlace.worker.shared';
import { setModelMesh } from '../meshStore';
import { createDefaultAutoSupportSettings } from '../settings';
import {
    computeSlenderCantileverQuota,
    isSheetParentChild,
} from '../slenderStabilizer';
import { detectSlenderSubVolumes } from '../slenderSubVolume';
import { coneKeepsContactHighest } from '../../PlacementLogic/ConeAxisPolicy';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import { setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { getSnapshot, resetKickstandsInState, resetStore } from '../../state';
import type { SupportEntity } from '../../types';

type BvhGeometry = THREE.BufferGeometry & { boundsTree?: MeshBVH };

function makeMesh(geom: THREE.BufferGeometry, modelId?: string): THREE.Mesh {
    const g = geom as BvhGeometry;
    if (!g.boundsTree) {
        g.boundsTree = buildMeshBVH(g);
    }
    const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    if (modelId) {
        setModelMesh(modelId, mesh);
    }
    return mesh;
}

function resetTestEnv(): void {
    resetStore();
    resetKickstandsInState();
    clearHistory();
    resetAutoPlaceWorkerCache();
    setSettings(createDefaultSettings());
}

test('O4 scenic-base lifted miniature: 78-84 deg hanging sword places collision-free stabilizer over O28mm base with 0 orphans, 0 aboveContact, safe penetration clamp', () => {
    resetTestEnv();

    // Lifted miniature (+5.0 mm above plateZ = 0) over Ø28 mm scenic base (z ∈ [5.0, 7.0] mm).
    // Hanging Ø0.45 × 6.0 mm sword/tail tilted ~9° from vertical (crest normals at ~81° from +Z, inside 78°–84°),
    // floating above the Ø28 mm scenic base (z ∈ [10.0, 16.0] mm, x = 0, y = 0).
    const scenicBase = new THREE.CylinderGeometry(14.0, 14.0, 2.0, 32)
        .rotateX(Math.PI / 2)
        .translate(0, 0, 6.0);
    const hangingSword = new THREE.CylinderGeometry(0.225, 0.225, 6.0, 16)
        .rotateX(Math.PI / 2)
        .rotateX(THREE.MathUtils.degToRad(9))
        .translate(0, 0, 13.0);

    const mesh = makeMesh(mergeGeometries([scenicBase, hangingSword])!, 'scenic-sword-mini');
    const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });

    const swordBranch = branches.find(
        (b) => b.zBirthMm > 8.5 && b.thicknessMinorMm < 0.75 && b.hSpanMm >= 5.0,
    );
    assert.ok(swordBranch, 'expected hanging Ø0.45 x 6.0 mm sword branch above Ø28 mm scenic base');
    assert.equal(swordBranch.bottomAnchored, false, 'lifted hanging sword must have bottomAnchored === false');
    assert.equal(swordBranch.grounded, false, 'lifted hanging sword must have grounded === false');

    const quota = computeSlenderCantileverQuota(swordBranch, branches, [], { mesh });
    assert.equal(quota.eligible, true, 'hanging sword must be FEA-eligible');
    assert.ok(quota.rungZMm.length >= 1, 'hanging sword must emit at least one causal rung');
    const firstRungDeltaZ = quota.rungZMm[0]! - swordBranch.zBirthMm;
    assert.ok(
        firstRungDeltaZ >= 1.25 && firstRungDeltaZ <= 3.2,
        `expected zFirstRung - zBirthMm ∈ [1.25, 3.2] mm, got ${firstRungDeltaZ.toFixed(3)} mm`,
    );

    const swordBox = new THREE.Box3().setFromBufferAttribute(
        hangingSword.getAttribute('position') as THREE.BufferAttribute,
    );
    const baseIslands: DetectedIsland[] = [
        {
            id: 'sword-tip-island',
            source: 'voxel',
            contact: new THREE.Vector3(0, -0.45, swordBox.min.z),
            baseZ: swordBox.min.z,
            areaMm2: 0.16,
            overhangAngleDeg: 9,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            isDetached: true,
        },
    ];

    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const plan = computeAutoSupportPlan(
        baseIslands,
        'scenic-sword-mini',
        settings,
        getSnapshot(),
        mesh,
        undefined,
        undefined,
        undefined,
        undefined,
        branches,
    );
    assert.ok(plan);

    const stabEntities: SupportEntity[] = [
        ...Object.values(plan.support.trunks).filter((e) => e.origin === 'stabilizer'),
        ...Object.values(plan.support.branches).filter((e) => e.origin === 'stabilizer'),
        ...Object.values(plan.support.leaves).filter((e) => e.origin === 'stabilizer'),
        ...Object.values(plan.support.twigs).filter((e) => e.origin === 'stabilizer'),
        ...Object.values(plan.support.sticks).filter((e) => e.origin === 'stabilizer'),
    ];
    assert.ok(
        stabEntities.length > 0,
        'expected collision-free stabilizer to place over Ø28 mm scenic base',
    );

    // 0 orphans after validateAndCullOrphans
    const orphanCheck = validateAndCullOrphans(plan.support, mesh, 'scenic-sword-mini');
    assert.equal(orphanCheck.orphans.length, 0, 'scenic-sword stabilizer plan must have 0 orphans');

    // 0 aboveContact violations on stabilizer cones
    for (const trunk of Object.values(plan.support.trunks)) {
        if (trunk.origin !== 'stabilizer' || !trunk.contactCone) continue;
        assert.equal(
            coneKeepsContactHighest({
                coneAxis: trunk.contactCone.normal,
                socketPos: getFinalSocketPosition(trunk.contactCone),
                tipPos: trunk.contactCone.pos,
                bodyDiameterMm: trunk.contactCone.profile.bodyDiameterMm,
            }),
            true,
            'stabilizer trunk must have 0 aboveContact violations',
        );
    }
    for (const leaf of Object.values(plan.support.leaves)) {
        if (leaf.origin !== 'stabilizer') continue;
        assert.equal(
            coneKeepsContactHighest({
                coneAxis: leaf.contactCone.normal,
                socketPos: getFinalSocketPosition(leaf.contactCone),
                tipPos: leaf.contactCone.pos,
                bodyDiameterMm: leaf.contactCone.profile.bodyDiameterMm,
            }),
            true,
            'stabilizer leaf must have 0 aboveContact violations',
        );
    }

    // Safe penetration clamp (<= 0.28 * dMin + 1e-6) on thin sword contacts
    const dMin = swordBranch.thicknessMinorMm;
    for (const stick of Object.values(plan.support.sticks)) {
        if (stick.origin !== 'stabilizer') continue;
        const upperCone = stick.contactConeB.pos.z >= stick.contactConeA.pos.z
            ? stick.contactConeB
            : stick.contactConeA;
        if (upperCone.profile.maxSafePenetrationMm !== undefined) {
            assert.ok(
                upperCone.profile.maxSafePenetrationMm <= 0.28 * dMin + 1e-6,
                `expected safe penetration cap on thin sword <= ${(0.28 * dMin + 1e-6).toFixed(6)} mm, got ${upperCone.profile.maxSafePenetrationMm}`,
            );
        }
    }
    for (const twig of Object.values(plan.support.twigs)) {
        if (twig.origin !== 'stabilizer') continue;
        if (twig.contactDiskA.profile.maxSafePenetrationMm !== undefined) {
            assert.ok(
                twig.contactDiskA.profile.maxSafePenetrationMm <= 0.28 * dMin + 1e-6,
                `expected twig disk A penetration cap <= ${(0.28 * dMin + 1e-6).toFixed(6)} mm`,
            );
        }
    }
});

test('O4 broadside 60-deg sheath blade J_perp recovery & 20 mm cape 3.5 mm air-gap filter', () => {
    resetTestEnv();

    // 60° broadside 0.50 × 2.50 mm sheath blade (length 14 mm, tilted 60° from vertical along its thin 0.50 mm axis)
    const broadsideBlade = new THREE.BoxGeometry(2.50, 0.50, 14.0)
        .rotateX(THREE.MathUtils.degToRad(60))
        .translate(0, 0, 10.0);
    const bladeMesh = makeMesh(broadsideBlade, 'broadside-60-sheath');
    const bladeBranches = detectSlenderSubVolumes(bladeMesh, { layerHeightMm: 0.05 });
    assert.ok(bladeBranches.length >= 1, '60-deg broadside sheath blade must be detected');
    const blade = bladeBranches[0]!;
    assert.ok(
        blade.thicknessMinorMm < 0.65,
        `J_perp must recover true normal thickness ~0.50 mm (< 0.65 mm), got ${blade.thicknessMinorMm.toFixed(3)} mm`,
    );

    // 20 mm cape 3.5 mm across air from splitFromParent weapon
    const cape: SubVolumeBranch = {
        id: 'cape-20mm',
        zBirthMm: 5.0,
        zMergeMm: 25.0,
        hSpanMm: 20.0,
        volMm3: 20 * 0.8 * 20,
        birthAreaMm2: 16.0,
        minAreaMm2: 16.0,
        areaP50Mm2: 16.0,
        iMinP10Mm4: (20 * 0.8 ** 3) / 12,
        iMaxP50Mm4: (0.8 * 20 ** 3) / 12,
        widthMajorMm: 20.0,
        thicknessMinorMm: 0.8,
        radiusP50Mm: Math.sqrt(16 / Math.PI),
        grounded: false,
        bottomAnchored: false,
        splitFromParent: false,
        mergedIntoRoot: false,
        hasInteriorHole: false,
        cBirthXy: [0, 0],
        cMergeXy: [0, 0],
        axisUnit: [0, 0, 1],
        weakAxisXy: [0, 1],
        slices: [],
    };
    const weapon: SubVolumeBranch = {
        id: 'split-weapon',
        zBirthMm: 8.0,
        zMergeMm: 22.0,
        hSpanMm: 14.0,
        volMm3: 1.2 * 0.5 * 14,
        birthAreaMm2: 0.6,
        minAreaMm2: 0.6,
        areaP50Mm2: 0.6,
        iMinP10Mm4: (1.2 * 0.5 ** 3) / 12,
        iMaxP50Mm4: (0.5 * 1.2 ** 3) / 12,
        widthMajorMm: 1.2,
        thicknessMinorMm: 0.5,
        radiusP50Mm: Math.sqrt(0.6 / Math.PI),
        grounded: false,
        bottomAnchored: false,
        splitFromParent: true,
        mergedIntoRoot: false,
        hasInteriorHole: false,
        cBirthXy: [0, 4.15], // 0.4 + 3.5 + 0.25 = 4.15 mm -> 3.5 mm air gap
        cMergeXy: [0, 4.15],
        axisUnit: [0, 0, 1],
        weakAxisXy: [0, 1],
        slices: [],
    };
    assert.equal(
        isSheetParentChild(weapon, [cape, weapon]),
        false,
        '20 mm cape 3.5 mm across air must return isSheetParentChild === false',
    );
});

test('O5.2 horizontal bridge guard', () => {
    resetTestEnv();

    // Steep vertical blade (1.6 x 0.6 x 14 mm at x=0, y=0, z in [4, 18])
    const blade = new THREE.BoxGeometry(1.6, 0.6, 14.0).translate(0, 0, 11.0);
    // Blocking vertical thin inner rib/wall (6 x 0.8 x 14 mm at x=0, y=2.2, z in [2, 16])
    const blockingRib = new THREE.BoxGeometry(6.0, 0.8, 14.0).translate(0, 2.2, 9.0);
    // Adjacent pillar/shelf (8 x 4 x 10 mm at x=0, y=7.5, z in [0, 10])
    const adjacentShelf = new THREE.BoxGeometry(8.0, 4.0, 10.0).translate(0, 7.5, 5.0);
    // Lower shelf/base at z in [0, 2] spanning under y in [-6, 10]
    const lowerBase = new THREE.BoxGeometry(12.0, 16.0, 2.0).translate(0, 2.0, 1.0);

    const mesh = makeMesh(
        mergeGeometries([blade, blockingRib, adjacentShelf, lowerBase])!,
        'o52-horizontal-bridge-guard',
    );
    const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });

    const islands: DetectedIsland[] = [
        {
            id: 'blade-bottom',
            source: 'voxel',
            contact: new THREE.Vector3(0, 0, 4.0),
            baseZ: 4.0,
            areaMm2: 0.96,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            isDetached: true,
        },
    ];

    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const plan = computeAutoSupportPlan(
        islands,
        'o52-horizontal-bridge-guard',
        settings,
        getSnapshot(),
        mesh,
        undefined,
        undefined,
        undefined,
        undefined,
        branches,
    );
    assert.ok(plan);

    for (const stick of Object.values(plan.support.sticks)) {
        if (stick.origin !== 'stabilizer') continue;
        const seg = stick.segments[0];
        assert.ok(seg?.topJoint && seg.bottomJoint, 'stabilizer stick must have a rendered segment');
        const dz = seg.topJoint.pos.z - seg.bottomJoint.pos.z;
        const dxy = Math.hypot(
            seg.topJoint.pos.x - seg.bottomJoint.pos.x,
            seg.topJoint.pos.y - seg.bottomJoint.pos.y,
        );
        const angleDeg = (Math.atan2(dxy, dz) * 180) / Math.PI;
        assert.ok(
            dz >= 1.0 && angleDeg <= 45.01,
            `stabilizer stick must be steep (dz >= 1.0 mm, angle <= 45 deg), got dz=${dz.toFixed(3)} mm, angle=${angleDeg.toFixed(2)} deg`,
        );
    }

    for (const twig of Object.values(plan.support.twigs)) {
        if (twig.origin !== 'stabilizer') continue;
        const contactSpanMm = Math.hypot(
            twig.contactDiskA.pos.x - twig.contactDiskB.pos.x,
            twig.contactDiskA.pos.y - twig.contactDiskB.pos.y,
            twig.contactDiskA.pos.z - twig.contactDiskB.pos.z,
        );
        if (contactSpanMm > 1.85) {
            const seg = twig.segments[0];
            assert.ok(seg?.topJoint && seg.bottomJoint, 'stabilizer twig must have a rendered segment');
            const dz = seg.topJoint.pos.z - seg.bottomJoint.pos.z;
            const dxy = Math.hypot(
                seg.topJoint.pos.x - seg.bottomJoint.pos.x,
                seg.topJoint.pos.y - seg.bottomJoint.pos.y,
            );
            const angleDeg = (Math.atan2(dxy, dz) * 180) / Math.PI;
            assert.ok(
                dz >= 0.45 && angleDeg <= 45.01,
                `stabilizer twig (>1.85 mm span) must be steep (dz >= 0.45 mm, angle <= 45 deg), got span=${contactSpanMm.toFixed(3)} mm, dz=${dz.toFixed(3)} mm, angle=${angleDeg.toFixed(2)} deg`,
            );
        }
    }
});

test('O8.2 trunk-first routing: tilted O1.1x11mm sheath near vertical body column places >= 2 plate-rooted stabilizer Trunks and 0 stabilizer Twigs', () => {
    resetTestEnv();

    // Vertical body column (R=3.0 mm, z in [0, 22]) + ~35° tilted Ø1.1 x 11 mm sheath
    // merging at top (x=3.0, z=16.0) and extending down-outward to (x=9.3, z=7.0)
    // with 2.5-3.8 mm lateral gap to the column and clear build plate below.
    const bodyColumn = new THREE.CylinderGeometry(3.0, 3.0, 22.0, 24)
        .rotateX(Math.PI / 2)
        .translate(0, 0, 11.0);
    const tiltedSheath = new THREE.CylinderGeometry(0.55, 0.55, 11.0, 16)
        .rotateX(Math.PI / 2)
        .rotateY(THREE.MathUtils.degToRad(-35))
        .translate(6.15, 0, 11.5);

    const mesh = makeMesh(
        mergeGeometries([bodyColumn, tiltedSheath])!,
        'o82-puck-sheath-trunk-first',
    );
    const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });

    const sheathBox = new THREE.Box3().setFromBufferAttribute(
        tiltedSheath.getAttribute('position') as THREE.BufferAttribute,
    );
    const islands: DetectedIsland[] = [
        {
            id: 'sheath-tip-island',
            source: 'voxel',
            contact: new THREE.Vector3(9.3, 0, sheathBox.min.z),
            baseZ: sheathBox.min.z,
            areaMm2: 0.95,
            overhangAngleDeg: 35,
            surfaceNormal: { x: 0.57, y: 0, z: -0.82 },
            isDetached: true,
        },
    ];

    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const plan = computeAutoSupportPlan(
        islands,
        'o82-puck-sheath-trunk-first',
        settings,
        getSnapshot(),
        mesh,
        undefined,
        undefined,
        undefined,
        undefined,
        branches,
    );
    assert.ok(plan);

    const stabilizerTrunks = Object.values(plan.support.trunks).filter((t) => t.origin === 'stabilizer');
    const stabilizerTwigs = Object.values(plan.support.twigs).filter((t) => t.origin === 'stabilizer');
    assert.ok(
        stabilizerTrunks.length >= 2,
        `expected >= 2 plate-rooted stabilizer Trunks on tilted sheath with clear plate below, got ${stabilizerTrunks.length} (twigs=${stabilizerTwigs.length})`,
    );
    assert.equal(
        stabilizerTwigs.length,
        0,
        `expected 0 stabilizer Twigs when clear plate Trunks are available, got ${stabilizerTwigs.length}`,
    );
});
