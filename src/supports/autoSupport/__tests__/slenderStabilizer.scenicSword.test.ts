import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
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
        g.boundsTree = new MeshBVH(g);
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
