import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { buildMeshBVH } from '../../utils/bvh';
import { SYNTHETIC_CORPUS, corpusEntry } from '../../../scripts/bench-auto-support-corpus';
import { clearHistory } from '../../history/historyStore';
import { footprintFromPoints } from '../../volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland, SubVolumeBranch, SubVolumeSliceEnvelope } from '../../volumeAnalysis/Islands/types';
import {
    computeAutoSupportPlan,
} from '../autoSupport/autoPlace';
import {
    resetAutoPlaceWorkerCache,
    runAutoPlaceRequest,
} from '../autoSupport/autoPlace.worker.shared';
import { buildAutoPlaceWorkerPayload } from '../autoSupport/autoPlaceWorkerClient';
import { setModelMesh } from '../autoSupport/meshStore';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import { detectSlenderSubVolumes } from '../autoSupport/slenderSubVolume';
import {
    computeSlenderCantileverQuota,
    extractSlenderProtrusionPaintTriangles,
    extractSlenderStabilizerRungs,
    isSheetParentChild,
    POST_ELIGIBLE_RUNG_STEP_SCALE,
} from '../autoSupport/slenderStabilizer';
import {
    getSettings,
    setSettings,
    withScopedTipConePolicy,
} from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import {
    getSnapshot,
    resetKickstandsInState,
    resetStore,
    setSnapshot,
} from '../state';
import { buildTwig } from '../SupportTypes/Twig/twigBuilder';
import type { SupportEntity, Twig } from '../types';
import { getOrCreateCollisionSdf } from '../PlacementLogic/CollisionAvoidance';
import {
    isContactConeFrustumClearOnMesh,
    isSurfaceContactValid,
} from '../PlacementLogic/contactConeInvariant';
import { computeThinWallMaxSafePenetrationMm } from '../PlacementLogic/PlacementNormalSynthesis';
import { probeAngledShortBridge } from '../PlacementLogic/shortBridgeProbe';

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

function collectStabilizerEntities(plan: NonNullable<ReturnType<typeof computeAutoSupportPlan>>): {
    all: SupportEntity[];
    trunks: SupportEntity[];
    leaves: SupportEntity[];
    twigs: Twig[];
} {
    const trunks = Object.values(plan.support.trunks).filter((e) => e.origin === 'stabilizer');
    const branches = Object.values(plan.support.branches).filter((e) => e.origin === 'stabilizer');
    const leaves = Object.values(plan.support.leaves).filter((e) => e.origin === 'stabilizer');
    const twigs = Object.values(plan.support.twigs).filter((e) => e.origin === 'stabilizer');
    return {
        all: [...trunks, ...branches, ...leaves, ...twigs],
        trunks,
        leaves,
        twigs,
    };
}

function makeSlice(
    zMm: number,
    cXy: [number, number],
    widthMajorMm: number,
    thicknessMinorMm: number,
    hasHole = false,
): SubVolumeSliceEnvelope {
    const areaMm2 = widthMajorMm * thicknessMinorMm;
    return {
        zMm,
        cXy,
        radiusMm: Math.sqrt(areaMm2 / Math.PI),
        halfMajorMm: widthMajorMm * 0.5,
        halfMinorMm: thicknessMinorMm * 0.5,
        areaMm2,
        iMinMm4: (widthMajorMm * thicknessMinorMm ** 3) / 12,
        iMaxMm4: (thicknessMinorMm * widthMajorMm ** 3) / 12,
        hasHole,
        weakAxisXy: [0, 1],
    };
}

function makeSyntheticBranch(overrides: Partial<SubVolumeBranch>): SubVolumeBranch {
    const zBirthMm = overrides.zBirthMm ?? 2.0;
    const zMergeMm = overrides.zMergeMm ?? 18.0;
    const hSpanMm = overrides.hSpanMm ?? (zMergeMm - zBirthMm);
    const widthMajorMm = overrides.widthMajorMm ?? 1.8;
    const thicknessMinorMm = overrides.thicknessMinorMm ?? 0.5;
    const areaP50Mm2 = overrides.areaP50Mm2 ?? widthMajorMm * thicknessMinorMm;
    const cBirthXy = overrides.cBirthXy ?? [0, 0];
    const cMergeXy = overrides.cMergeXy ?? [0, 0];
    const slices = overrides.slices ?? [
        makeSlice(zBirthMm, cBirthXy, widthMajorMm, thicknessMinorMm, overrides.hasInteriorHole ?? false),
        makeSlice(
            (zBirthMm + zMergeMm) * 0.5,
            [(cBirthXy[0] + cMergeXy[0]) * 0.5, (cBirthXy[1] + cMergeXy[1]) * 0.5],
            widthMajorMm,
            thicknessMinorMm,
            overrides.hasInteriorHole ?? false,
        ),
        makeSlice(zMergeMm, cMergeXy, widthMajorMm, thicknessMinorMm, overrides.hasInteriorHole ?? false),
    ];
    return {
        id: 'mock-branch',
        zBirthMm,
        zMergeMm,
        hSpanMm,
        volMm3: areaP50Mm2 * hSpanMm,
        birthAreaMm2: areaP50Mm2,
        minAreaMm2: areaP50Mm2,
        areaP50Mm2,
        iMinP10Mm4: (widthMajorMm * thicknessMinorMm ** 3) / 12,
        iMaxP50Mm4: (thicknessMinorMm * widthMajorMm ** 3) / 12,
        widthMajorMm,
        thicknessMinorMm,
        radiusP50Mm: Math.sqrt(areaP50Mm2 / Math.PI),
        grounded: false,
        bottomAnchored: false,
        splitFromParent: false,
        mergedIntoRoot: false,
        hasInteriorHole: false,
        cBirthXy,
        cMergeXy,
        axisUnit: [0, 0, 1],
        weakAxisXy: [0, 1],
        slices,
        ...overrides,
    };
}

function pointInExpandedSliceXy(
    p: { x: number; y: number },
    branch: SubVolumeBranch,
    zMm: number,
    marginMm: number,
): boolean {
    if (zMm < branch.zBirthMm - 0.5 || zMm > branch.zMergeMm + 0.5) return false;
    let best = branch.slices[0];
    let bestDz = Infinity;
    for (const s of branch.slices) {
        const dz = Math.abs(s.zMm - zMm);
        if (dz < bestDz) {
            bestDz = dz;
            best = s;
        }
    }
    if (!best) return false;
    const dx = p.x - best.cXy[0];
    const dy = p.y - best.cXy[1];
    const [wx, wy] = best.weakAxisXy;
    const wLen = Math.hypot(wx, wy) || 1;
    const nx = wx / wLen;
    const ny = wy / wLen;
    const tx = -ny;
    const ty = nx;
    const minorProj = Math.abs(dx * nx + dy * ny);
    const majorProj = Math.abs(dx * tx + dy * ty);
    return minorProj <= best.halfMinorMm + marginMm && majorProj <= best.halfMajorMm + marginMm;
}

test('K-B1/K-B2: 0-island upward vertical sword bypasses no-candidates and places outward stabilizer rungs', () => {
    resetTestEnv();
    const geom = new THREE.BoxGeometry(1.8, 0.5, 16).translate(0, 0, 8);
    const mesh = makeMesh(geom, 'sword-vertical');
    const sdf = getOrCreateCollisionSdf(mesh);
    assert.ok(sdf);
    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const plan = computeAutoSupportPlan([], 'sword-vertical', settings, getSnapshot(), mesh);
    assert.ok(plan);
    assert.equal(plan.result.changed, true);

    const stab = collectStabilizerEntities(plan);
    assert.ok(stab.all.length > 0, 'expected origin="stabilizer" entities on 16x1.8x0.5 vertical sword');

    for (const leaf of Object.values(plan.support.leaves)) {
        if (leaf.origin !== 'stabilizer') continue;
        assert.equal(
            isSurfaceContactValid(sdf, leaf.contactCone.pos, leaf.contactCone.surfaceNormal ?? leaf.contactCone.normal),
            true,
            'stabilizer leaf surfaceNormal must point outward (0 inward-flipped normals)',
        );
    }
    for (const trunk of Object.values(plan.support.trunks)) {
        if (trunk.origin !== 'stabilizer' || !trunk.contactCone) continue;
        assert.equal(
            isSurfaceContactValid(sdf, trunk.contactCone.pos, trunk.contactCone.surfaceNormal ?? trunk.contactCone.normal),
            true,
            'stabilizer trunk surfaceNormal must point outward',
        );
    }
});

test('K-B2 parity: 0-island squat cube, flat-base, and short <5 mm horn return noopPlan with no-candidates', () => {
    resetTestEnv();
    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const squatMesh = makeMesh(new THREE.BoxGeometry(10, 10, 8).translate(0, 0, 4), 'squat-cube');
    const squatPlan = computeAutoSupportPlan([], 'squat-cube', settings, getSnapshot(), squatMesh);
    assert.ok(squatPlan);
    assert.equal(squatPlan.result.changed, false);
    assert.equal(squatPlan.result.status, 'no-candidates');
    assert.equal(collectStabilizerEntities(squatPlan).all.length, 0);

    const flatBase = corpusEntry('flat-base');
    const flatMesh = makeMesh(flatBase.geometry(), 'flat-base-zero');
    const flatPlan = computeAutoSupportPlan([], 'flat-base-zero', settings, getSnapshot(), flatMesh);
    assert.ok(flatPlan);
    assert.equal(flatPlan.result.changed, false);
    assert.equal(flatPlan.result.status, 'no-candidates');
    assert.equal(collectStabilizerEntities(flatPlan).all.length, 0);

    const shortHorn = makeMesh(new THREE.ConeGeometry(0.6, 4.2, 16).rotateX(Math.PI / 2).translate(0, 0, 2.1), 'short-horn');
    const hornPlan = computeAutoSupportPlan([], 'short-horn', settings, getSnapshot(), shortHorn);
    assert.ok(hornPlan);
    assert.equal(hornPlan.result.changed, false);
    assert.equal(hornPlan.result.status, 'no-candidates');
    assert.equal(collectStabilizerEntities(hornPlan).all.length, 0);
});

test('60-deg tilted rapier (bottomAnchored=false, hSpanMm=18 > L_crit) places external stabilizer rungs without cone violations', () => {
    resetTestEnv();
    // Separate plate-grounded base block (layer 0) so the detached 60-deg tilted rapier above it has bottomAnchored === false.
    const plateAnchor = new THREE.BoxGeometry(8, 8, 2).translate(0, -10, 1);
    const blade = new THREE.BoxGeometry(1.4, 0.45, 20.8)
        .rotateX(Math.PI / 6)
        .translate(0, 2, 13.5);
    const mesh = makeMesh(mergeGeometries([plateAnchor, blade])!, 'tilted-rapier');
    const bladeBox = new THREE.Box3().setFromBufferAttribute(blade.getAttribute('position') as THREE.BufferAttribute);
    const bladeMinZ = bladeBox.min.z;

    const islands: DetectedIsland[] = [{
        id: 'rapier-base',
        source: 'voxel',
        contact: new THREE.Vector3(0, -3.2, bladeMinZ),
        baseZ: bladeMinZ,
        areaMm2: 1.2,
        overhangAngleDeg: 60,
        surfaceNormal: { x: 0, y: -0.5, z: -0.866 },
        isDetached: true,
    }];

    const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });
    assert.ok(branches.length >= 1, 'rapier must yield at least one slender branch');
    assert.equal(branches.some((b) => !b.bottomAnchored && b.hSpanMm > 15), true);

    const sdf = getOrCreateCollisionSdf(mesh);
    assert.ok(sdf);
    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const plan = computeAutoSupportPlan(islands, 'tilted-rapier', settings, getSnapshot(), mesh, undefined, undefined, undefined, undefined, branches);
    assert.ok(plan);
    assert.equal(plan.result.changed, true);

    const stab = collectStabilizerEntities(plan);
    assert.ok(stab.leaves.length + stab.trunks.length > 0, 'tilted rapier must get external Leaf/Trunk stabilizer rungs');

    for (const leaf of Object.values(plan.support.leaves)) {
        if (leaf.origin !== 'stabilizer') continue;
        assert.equal(isSurfaceContactValid(sdf, leaf.contactCone.pos, leaf.contactCone.surfaceNormal ?? leaf.contactCone.normal), true);
        assert.notEqual(isContactConeFrustumClearOnMesh(leaf.contactCone, mesh), false);
    }
    for (const trunk of Object.values(plan.support.trunks)) {
        if (trunk.origin !== 'stabilizer' || !trunk.contactCone) continue;
        assert.equal(isSurfaceContactValid(sdf, trunk.contactCone.pos, trunk.contactCone.surfaceNormal ?? trunk.contactCone.normal), true);
        assert.notEqual(isContactConeFrustumClearOnMesh(trunk.contactCone, mesh), false);
    }
});

test('K-B5 scabbard guard: micro blade beside >=2.0mm thick hip wall places safe Twig; beside <1.0mm thin wall or twin blade forbids internal Twig and routes externally', () => {
    resetTestEnv();
    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    // Subcase A: 1->2->1 sword-in-sheath slot over a wide scenic platform (z=0..1.5)
    // so plate trunks/sticks cannot reach the upper rungs and Tier 4a short steep Twig
    // bridges the 0.5 mm gap into the 4.0 mm thick hip wall.
    const blockingBase = new THREE.BoxGeometry(36, 36, 1.5).translate(0, 0, 0.75);
    const hipWall = new THREE.BoxGeometry(10, 4.0, 19).translate(0, 2.75, 11.0); // y = [0.75, 4.75], wall thickness = 4.0mm >= 2.0mm
    const microBlade = new THREE.BoxGeometry(1.4, 0.5, 18).translate(0, 0, 10.5); // y = [-0.25, 0.25] -> 0.5mm gap to y=0.75!
    const topJoin = new THREE.BoxGeometry(1.4, 1.5, 1.0).translate(0, 0.5, 20.0); // top 1->2->1 loop closure
    const hipGeom = mergeGeometries([blockingBase, hipWall, microBlade, topJoin])!;
    const hipMesh = makeMesh(hipGeom, 'sheath-thick-hip');
    const hipBranches = detectSlenderSubVolumes(hipMesh, { layerHeightMm: 0.05 });

    const hipPlan = computeAutoSupportPlan([], 'sheath-thick-hip', settings, getSnapshot(), hipMesh, undefined, undefined, undefined, undefined, hipBranches);
    assert.ok(hipPlan);
    const hipStab = collectStabilizerEntities(hipPlan);
    assert.ok(hipStab.all.length > 0, 'micro blade beside thick hip wall must get stabilizer support');
    assert.ok(hipStab.twigs.length > 0, 'micro blade facing 4.0mm thick hip wall with 0.5mm gap should place scabbard-safe Twig');
    const slenderBranches = hipBranches.filter(
        (b) => b.thicknessMinorMm < 2.0 || computeSlenderCantileverQuota(b, hipBranches).eligible,
    );
    assert.ok(slenderBranches.length >= 1, 'sheath-thick-hip must yield slender micro blade branch');
    for (const twig of hipStab.twigs) {
        const aInBlade = slenderBranches.some((b) => pointInExpandedSliceXy(twig.contactDiskA.pos, b, twig.contactDiskA.pos.z, 0.35));
        const bInBlade = slenderBranches.some((b) => pointInExpandedSliceXy(twig.contactDiskB.pos, b, twig.contactDiskB.pos.z, 0.35));
        assert.notEqual(aInBlade && bInBlade, true, 'twig must not bridge two slender envelopes');
        const bladeDisk = aInBlade ? twig.contactDiskA : twig.contactDiskB;
        const hipDisk = aInBlade ? twig.contactDiskB : twig.contactDiskA;
        const hipPen = computeThinWallMaxSafePenetrationMm(hipMesh, hipDisk.pos, hipDisk.surfaceNormal, 1.2);
        assert.equal(hipPen, undefined, `hip wall disk must have >= 1.2 mm safe thickness (got ${hipPen})`);
        const probed = probeAngledShortBridge({
            mesh: hipMesh,
            aPos: bladeDisk.pos,
            aNormal: bladeDisk.surfaceNormal,
            twigRadiusMm: 0.15,
            minSpanMm: 0.35,
            maxSpanMm: 4.5,
            minDropZMm: -0.15,
            maxCantDeg: 95,
            extraAnglesDeg: [60, 75, 90],
        });
        assert.ok(probed !== null, 'probeAngledShortBridge should confirm clear short bridge across 0.5mm sheath gap');
    }

    // Subcase B: twin parallel slender blades 0.5mm apart (AND/OR micro blade beside 0.8mm thin scabbard wall)
    resetTestEnv();
    const blade1 = new THREE.BoxGeometry(1.6, 0.5, 16).translate(0, -0.5, 8.0); // y = [-0.75, -0.25]
    const blade2 = new THREE.BoxGeometry(1.6, 0.5, 16).translate(0, 0.5, 8.0);  // y = [0.25, 0.75] -> 0.5mm gap, wall thickness = 0.5mm < 1.2mm!
    const thinPairMesh = makeMesh(mergeGeometries([blade1, blade2])!, 'twin-slender-blades');
    const thinPairBranches = detectSlenderSubVolumes(thinPairMesh, { layerHeightMm: 0.05 });
    assert.ok(thinPairBranches.length >= 2, 'twin parallel blades must detect as distinct branches');

    const thinPlan = computeAutoSupportPlan([], 'twin-slender-blades', settings, getSnapshot(), thinPairMesh, undefined, undefined, undefined, undefined, thinPairBranches);
    assert.ok(thinPlan);
    const thinStab = collectStabilizerEntities(thinPlan);
    assert.equal(thinStab.twigs.length, 0, 'FORBID Twig bridging between twin parallel slender blades');
    assert.ok(thinStab.leaves.length + thinStab.trunks.length > 0, 'twin blades must fall back to external Leaf/Trunk routing');

    // Subcase C: micro blade beside thin < 1.0 mm wide scabbard wall (0.5 mm gap)
    resetTestEnv();
    const thinScabbardWall = new THREE.BoxGeometry(10, 0.8, 17).translate(0, 1.15, 8.5); // y = [0.75, 1.55], 0.8mm < 1.2mm
    const sheathMicroBlade = new THREE.BoxGeometry(1.4, 0.5, 16).translate(0, 0, 8.0); // y = [-0.25, 0.25], 0.5mm gap
    const sheathTopJoin = new THREE.BoxGeometry(1.4, 1.5, 1.0).translate(0, 0.5, 16.5);
    const thinWallMesh = makeMesh(mergeGeometries([thinScabbardWall, sheathMicroBlade, sheathTopJoin])!, 'sheath-thin-wall');
    const thinWallBranches = detectSlenderSubVolumes(thinWallMesh, { layerHeightMm: 0.05 });

    const thinWallPlan = computeAutoSupportPlan([], 'sheath-thin-wall', settings, getSnapshot(), thinWallMesh, undefined, undefined, undefined, undefined, thinWallBranches);
    assert.ok(thinWallPlan);
    const thinWallStab = collectStabilizerEntities(thinWallPlan);
    assert.equal(thinWallStab.twigs.length, 0, 'FORBID Twig landing on < 1.2 mm thin scabbard wall');
    assert.ok(thinWallStab.leaves.length + thinWallStab.trunks.length > 0, 'thin scabbard wall case must route externally via Leaf/Trunk');
});

test('K-B4 anti-spam negative fixtures & all 7 SYNTHETIC_CORPUS models emit 0 stabilizer rungs', () => {
    resetTestEnv();
    // 1. Wide thin cape (aspect > 5.5 && widthMajor > 4.0)
    const capeMesh = makeMesh(new THREE.BoxGeometry(12.0, 0.8, 18.0).translate(0, 0, 9));
    const capeBranches = detectSlenderSubVolumes(capeMesh, { layerHeightMm: 0.05 });
    assert.equal(extractSlenderStabilizerRungs(capeMesh, capeBranches, []).length, 0, 'wide thin cape -> 0 rungs');

    // 2. Wide hollow body shell (hasInteriorHole && radiusP50 > 3.5)
    const hollowShape = new THREE.Shape().absarc(0, 0, 6.0, 0, Math.PI * 2, false);
    hollowShape.holes.push(new THREE.Path().absarc(0, 0, 4.0, 0, Math.PI * 2, true));
    const hollowGeom = new THREE.ExtrudeGeometry(hollowShape, { depth: 18.0, bevelEnabled: false, curveSegments: 24 });
    const hollowMesh = makeMesh(hollowGeom);
    const hollowBranches = detectSlenderSubVolumes(hollowMesh, { layerHeightMm: 0.05 });
    assert.equal(extractSlenderStabilizerRungs(hollowMesh, hollowBranches, []).length, 0, 'wide hollow shell -> 0 rungs');

    // 3. Grounded Ø5 mm dual boots (hSpan <= L_crit)
    const boot1 = new THREE.CylinderGeometry(2.5, 2.5, 18, 20).rotateX(Math.PI / 2).translate(-4, 0, 9);
    const boot2 = new THREE.CylinderGeometry(2.5, 2.5, 18, 20).rotateX(Math.PI / 2).translate(4, 0, 9);
    const bootsMesh = makeMesh(mergeGeometries([boot1, boot2])!);
    const bootsBranches = detectSlenderSubVolumes(bootsMesh, { layerHeightMm: 0.05 });
    assert.equal(extractSlenderStabilizerRungs(bootsMesh, bootsBranches, []).length, 0, 'grounded O5mm boots -> 0 rungs');

    // 4. Short < 5 mm fingers/feathers split off hand/wing
    const shortBranch = makeSyntheticBranch({ id: 'short-finger', zBirthMm: 10, zMergeMm: 14.2, hSpanMm: 4.2, splitFromParent: true });
    assert.equal(computeSlenderCantileverQuota(shortBranch).rungCount, 0);
    const shortSplitBranch = makeSyntheticBranch({ id: 'short-split', zBirthMm: 10, zMergeMm: 15.8, hSpanMm: 5.8, splitFromParent: true, thicknessMinorMm: 0.4, widthMajorMm: 1.0 });
    assert.equal(computeSlenderCantileverQuota(shortSplitBranch).rungCount, 0);

    // 5. Sheet-parent pleat child (splitFromParent near wide sheet parent, hSpan < 3 * parentWidthMajor)
    const parentSheet = makeSyntheticBranch({ id: 'cape-sheet', zBirthMm: 1.0, zMergeMm: 20.0, hSpanMm: 19.0, widthMajorMm: 8.0, thicknessMinorMm: 0.8, cBirthXy: [0, 0], cMergeXy: [0, 0] });
    const pleatChild = makeSyntheticBranch({ id: 'pleat-child', zBirthMm: 10.0, zMergeMm: 22.0, hSpanMm: 12.0, splitFromParent: true, widthMajorMm: 1.4, thicknessMinorMm: 0.4, cBirthXy: [0.5, 0], cMergeXy: [0.5, 0] });
    assert.equal(computeSlenderCantileverQuota(pleatChild, [parentSheet, pleatChild]).rungCount, 0, 'pleat child with hSpan < 3*parentWidthMajor -> 0 rungs');

    // 6. < 8.0 mm 1->2->1 fold loop
    const foldLoop = makeSyntheticBranch({ id: 'fold-loop', zBirthMm: 5.0, zMergeMm: 12.2, hSpanMm: 7.2, splitFromParent: true, mergedIntoRoot: true, widthMajorMm: 1.2, thicknessMinorMm: 0.4 });
    assert.equal(computeSlenderCantileverQuota(foldLoop).rungCount, 0, '<8.0mm fold loop -> 0 rungs');

    // 7. All 7 SYNTHETIC_CORPUS geometries
    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };
    for (const entry of SYNTHETIC_CORPUS) {
        resetTestEnv();
        const mesh = makeMesh(entry.geometry(), entry.name);
        const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });
        const rungs = extractSlenderStabilizerRungs(mesh, branches, []);
        assert.equal(rungs.length, 0, `corpus "${entry.name}" extractSlenderStabilizerRungs must emit 0 rungs`);

        if (entry.islands) {
            const plan = computeAutoSupportPlan(entry.islands(), entry.name, settings, getSnapshot(), mesh, undefined, undefined, undefined, undefined, branches);
            assert.ok(plan);
            assert.equal(collectStabilizerEntities(plan).all.length, 0, `corpus "${entry.name}" computeAutoSupportPlan must emit 0 stabilizer entities`);
        }
    }
});

test('K-B5 withScopedTipConePolicy restores settings on throw', () => {
    resetTestEnv();
    const initial = getSettings();

    assert.throws(() => {
        withScopedTipConePolicy('adaptive', 30, () => {
            const inside = getSettings();
            assert.equal(inside.tip.coneAngleMode, 'adaptive');
            assert.ok((inside.tip.adaptiveConeAngleOffsetDeg ?? 0) >= 30);
            throw new Error('intentional-failure');
        });
    }, /intentional-failure/);

    const restored = getSettings();
    assert.equal(restored.tip.coneAngleMode, initial.tip.coneAngleMode);
    assert.equal(restored.tip.adaptiveConeAngleOffsetDeg, initial.tip.adaptiveConeAngleOffsetDeg);
});

test('Worker IPC round-trips subVolumeBranches: [] skips Opt D fallback while undefined triggers fallback', () => {
    resetTestEnv();
    makeMesh(new THREE.BoxGeometry(1.8, 0.5, 16).translate(0, 0, 8), 'ipc-sword');
    const settingsOverride = {
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const payloadExplicitEmpty = buildAutoPlaceWorkerPayload([], 'ipc-sword', settingsOverride, null, []);
    assert.deepEqual(payloadExplicitEmpty.subVolumeBranches, []);
    const planExplicitEmpty = runAutoPlaceRequest(payloadExplicitEmpty);
    assert.ok(planExplicitEmpty);
    assert.equal(planExplicitEmpty.result.changed, false);
    assert.equal(planExplicitEmpty.result.status, 'no-candidates');
    assert.equal(collectStabilizerEntities(planExplicitEmpty).all.length, 0);

    const payloadFallback = buildAutoPlaceWorkerPayload([], 'ipc-sword', settingsOverride, null, undefined);
    assert.equal(payloadFallback.subVolumeBranches, undefined);
    const planFallback = runAutoPlaceRequest(payloadFallback);
    assert.ok(planFallback);
    assert.equal(planFallback.result.changed, true);
    assert.ok(collectStabilizerEntities(planFallback).all.length > 0, 'undefined subVolumeBranches must trigger Opt D fallback');
});

test('K-B5 assessStartSupport blindness: detached start island near origin="stabilizer" Twig still receives plate-anchored support', () => {
    resetTestEnv();
    // Vertical wall + detached small horizontal plate at z=3.5 near a stabilizer twig
    const wall = new THREE.BoxGeometry(10, 4, 16).translate(0, 3.0, 8.0);
    const plate = new THREE.BoxGeometry(4, 4, 0.8).translate(0, -1.0, 3.9); // underside at z=3.5, y=[-3, 1]
    const mesh = makeMesh(mergeGeometries([wall, plate])!, 'detached-near-twig');

    const prevState = getSnapshot();
    const builtTwig = buildTwig({
        modelId: 'detached-near-twig',
        origin: 'stabilizer',
        aPos: { x: 0, y: -0.8, z: 3.5 },
        aNormal: { x: 0, y: 0, z: -1 },
        bPos: { x: 0, y: 1.0, z: 3.5 },
        bNormal: { x: 0, y: -1, z: 0 },
    });
    assert.ok(!builtTwig.error);
    const twig = builtTwig.twig;
    setSnapshot({
        ...prevState,
        twigs: {
            ...prevState.twigs,
            [twig.id]: twig,
        },
    });

    const startIsland: DetectedIsland = {
        id: 'detached-start-plate',
        source: 'voxel',
        contact: new THREE.Vector3(0, -1.0, 3.5),
        baseZ: 3.5,
        areaMm2: 16,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        isDetached: true,
        startIsland: true,
        contactVoxels: footprintFromPoints([
            { x: -1.5, y: -2.5, z: 3.5 },
            { x: -0.5, y: -2.5, z: 3.5 },
            { x: 0.5, y: -2.5, z: 3.5 },
            { x: 1.5, y: -2.5, z: 3.5 },
            { x: -1.5, y: -1.0, z: 3.5 },
            { x: 0, y: -1.0, z: 3.5 },
            { x: 1.5, y: -1.0, z: 3.5 },
            { x: -1.5, y: 0.5, z: 3.5 },
            { x: 0, y: 0.5, z: 3.5 },
            { x: 1.5, y: 0.5, z: 3.5 },
        ]),
    };

    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };

    const plan = computeAutoSupportPlan([startIsland], 'detached-near-twig', settings, getSnapshot(), mesh, undefined, undefined, undefined, undefined, []);
    assert.ok(plan);
    const hasPlateStartSupport =
        Object.keys(plan.support.trunks).length > 0 ||
        Object.keys(plan.support.sticks).length > 0 ||
        Object.keys(plan.support.stumps).length > 0 ||
        Object.keys(plan.support.leaves).length > 0 ||
        Object.keys(plan.support.branches).length > 0;
    assert.equal(hasPlateStartSupport, true, 'stabilizer twig near detached start island must not suppress plate-anchored start support');
});

test('Opt C Euler-Bernoulli slenderness gate and core section-modulus consistency', () => {
    resetTestEnv();
    const geo = new THREE.BoxGeometry(10, 10, 10);
    geo.rotateX(THREE.MathUtils.degToRad(50));
    geo.translate(0, 0, 15);
    geo.computeVertexNormals();
    const mesh = makeMesh(geo, 'rotated-10mm-block');

    const rad50 = THREE.MathUtils.degToRad(50);
    const yLocal = -4.85;
    const zLocal = -5;
    const contactY = yLocal * Math.cos(rad50) - zLocal * Math.sin(rad50);
    const contactZ = yLocal * Math.sin(rad50) + zLocal * Math.cos(rad50) + 15;
    const steepFlankIsland: DetectedIsland = {
        id: 'steep-50',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: false,
        interior: false,
        contact: new THREE.Vector3(0, contactY, contactZ),
        baseZ: contactZ,
        areaMm2: 0.5,
    };

    const branches = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05 });
    assert.ok(branches.length >= 1, 'rotated 10mm box produces a Reeb branch');
    for (const branch of branches) {
        const quota = computeSlenderCantileverQuota(branch, branches);
        assert.equal(quota.eligible, false);
        assert.equal(quota.skipReason, 'non-slender-block');
    }
    assert.deepEqual(extractSlenderStabilizerRungs(mesh, branches, []), []);

    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
        normalSynthesisMode: 'raw' as const,
        leafCapOrbit: false,
    };
    const plan = computeAutoSupportPlan([steepFlankIsland], 'rotated-10mm-block', settings, getSnapshot(), mesh);
    assert.ok(plan);
    assert.equal(plan.result.status, 'no-candidates');
    assert.equal(plan.result.changed, false);

    // Pointed/beveled end-caps in outer 10% must not poison core iGov / zModGov on a sturdy 3x3x16 mm beam.
    const beveledBeamSlices: SubVolumeSliceEnvelope[] = Array.from({ length: 10 }, (_, idx) => {
        const isEndCap = idx === 0 || idx === 9;
        const dim = isEndCap ? 0.3 : 3.0;
        return makeSlice(2.0 + (idx / 9) * 16.0, [0, 0], dim, dim);
    });
    const beveledBeam = makeSyntheticBranch({
        id: 'beveled-sturdy-beam',
        zBirthMm: 2.0,
        zMergeMm: 18.0,
        hSpanMm: 16.0,
        widthMajorMm: 3.0,
        thicknessMinorMm: 3.0,
        iMinP10Mm4: (0.3 * 0.3 ** 3) / 12,
        slices: beveledBeamSlices,
    });
    const beveledQuota = computeSlenderCantileverQuota(beveledBeam);
    assert.equal(beveledQuota.eligible, false);
    assert.equal(beveledQuota.skipReason, 'below-lcrit');

    // 1:10-scale slender greatsword (4.0 x 1.5 x 35 mm, slenderness = 23.3) remains eligible.
    const swordSlices = Array.from({ length: 10 }, (_, idx) =>
        makeSlice(2.0 + (idx / 9) * 35.0, [0, 0], 4.0, 1.5),
    );
    const greatsword = makeSyntheticBranch({
        id: 'slender-greatsword',
        zBirthMm: 2.0,
        zMergeMm: 37.0,
        hSpanMm: 35.0,
        widthMajorMm: 4.0,
        thicknessMinorMm: 1.5,
        slices: swordSlices,
    });
    assert.equal(computeSlenderCantileverQuota(greatsword).eligible, true);

    // Hollow barrel (OD=2.0 mm, ID=1.0 mm, L=16 mm, slenderness = 8.0) remains eligible.
    const rOut = 1.0;
    const rIn = 0.5;
    const annulusArea = Math.PI * (rOut ** 2 - rIn ** 2);
    const annulusIMin = (Math.PI * (rOut ** 4 - rIn ** 4)) / 4;
    const barrelSlices: SubVolumeSliceEnvelope[] = Array.from({ length: 10 }, (_, idx) => ({
        zMm: 2.0 + (idx / 9) * 16.0,
        cXy: [0, 0],
        radiusMm: Math.sqrt(annulusArea / Math.PI),
        halfMajorMm: rOut,
        halfMinorMm: rOut,
        areaMm2: annulusArea,
        iMinMm4: annulusIMin,
        iMaxMm4: annulusIMin,
        hasHole: true,
        weakAxisXy: [0, 1],
    }));
    const hollowBarrel = makeSyntheticBranch({
        id: 'hollow-barrel',
        zBirthMm: 2.0,
        zMergeMm: 18.0,
        hSpanMm: 16.0,
        widthMajorMm: 2.0,
        thicknessMinorMm: 2.0,
        areaP50Mm2: annulusArea,
        iMinP10Mm4: annulusIMin,
        iMaxP50Mm4: annulusIMin,
        radiusP50Mm: Math.sqrt(annulusArea / Math.PI),
        hasInteriorHole: true,
        slices: barrelSlices,
    });
    assert.equal(computeSlenderCantileverQuota(hollowBarrel).eligible, true);
});

test('O3 causal K3/K4/S5: future tip and birth tip do not cancel lower rungs, spike twig ignored, 3.5 mm cape air gap not shadowed', () => {
    resetTestEnv();

    // 1. K3: future tip at z=22 mm does NOT cancel lower rung on floating z=[5, 25] slender stem
    const tallStem = makeSyntheticBranch({
        id: 'floating-stem',
        zBirthMm: 5.0,
        zMergeMm: 25.0,
        hSpanMm: 20.0,
        widthMajorMm: 0.9,
        thicknessMinorMm: 0.6,
        bottomAnchored: false,
        grounded: false,
    });
    const quotaWithFutureTip = computeSlenderCantileverQuota(tallStem, [tallStem], [
        { x: 0, y: 0, z: 22.0 },
    ]);
    assert.equal(quotaWithFutureTip.eligible, true);
    assert.ok(
        quotaWithFutureTip.rungZMm.some((z) => z < 10.0),
        `future tip at z=22 mm must not cancel lower rung (got [${quotaWithFutureTip.rungZMm.join(', ')}])`,
    );

    // 2. K3: single birth tip at z=5.0 mm does NOT self-cancel zFirstRung
    const quotaWithBirthTip = computeSlenderCantileverQuota(tallStem, [tallStem], [
        { x: 0, y: 0, z: 5.0 },
    ]);
    assert.equal(quotaWithBirthTip.eligible, true);
    assert.ok(quotaWithBirthTip.rungZMm.length > 0);
    assert.ok(
        quotaWithBirthTip.rungZMm[0]! - tallStem.zBirthMm >= 1.25 &&
        quotaWithBirthTip.rungZMm[0]! - tallStem.zBirthMm <= 3.25,
        `single birth tip must not self-cancel first pinned rung (got dz=${quotaWithBirthTip.rungZMm[0]! - tallStem.zBirthMm})`,
    );

    // 3. S5: 20 mm wide cape 3.5 mm across air from splitFromParent weapon gives isSheetParentChild === false
    const wideCape = makeSyntheticBranch({
        id: 'wide-cape-20mm',
        zBirthMm: 1.0,
        zMergeMm: 25.0,
        hSpanMm: 24.0,
        widthMajorMm: 20.0,
        thicknessMinorMm: 0.8,
        cBirthXy: [0, 0],
        cMergeXy: [0, 0],
    });
    const weaponAcrossAir = makeSyntheticBranch({
        id: 'weapon-across-air',
        zBirthMm: 6.0,
        zMergeMm: 20.0,
        hSpanMm: 14.0,
        splitFromParent: true,
        widthMajorMm: 1.4,
        thicknessMinorMm: 0.5,
        cBirthXy: [0, 4.15], // cape halfMinor=0.4, weapon halfMinor=0.25 -> 3.50 mm air gap
        cMergeXy: [0, 4.15],
    });
    assert.equal(
        isSheetParentChild(weaponAcrossAir, [wideCape, weaponAcrossAir]),
        false,
        '20 mm cape 3.5 mm across air must NOT shadow weapon as sheet-parent-child',
    );
    assert.equal(
        computeSlenderCantileverQuota(weaponAcrossAir, [wideCape, weaponAcrossAir]).eligible,
        true,
        'weapon across 3.5 mm air gap from 20 mm cape must remain FEA-eligible',
    );

    // 4. K4: pre-existing origin='spike' twig at first rung height does NOT cancel stabilizer rungs
    const swordGeom = new THREE.BoxGeometry(1.4, 0.5, 16).translate(0, 0, 8);
    const swordMesh = makeMesh(swordGeom, 'k4-spike-sword');
    const swordBranches = detectSlenderSubVolumes(swordMesh, { layerHeightMm: 0.05 });
    assert.ok(swordBranches.length >= 1);
    const baselineQuota = computeSlenderCantileverQuota(swordBranches[0]!, swordBranches, [], { mesh: swordMesh });
    assert.ok(baselineQuota.eligible && baselineQuota.rungZMm.length > 0);
    const firstRungZ = baselineQuota.rungZMm[0]!;

    const prevState = getSnapshot();
    const spikeTwig = buildTwig({
        modelId: 'k4-spike-sword',
        origin: 'spike',
        aPos: { x: 0, y: 0.25, z: firstRungZ },
        aNormal: { x: 0, y: 1, z: 0 },
        bPos: { x: 0, y: 2.25, z: firstRungZ },
        bNormal: { x: 0, y: -1, z: 0 },
    });
    assert.ok(!spikeTwig.error);
    setSnapshot({
        ...prevState,
        twigs: {
            ...prevState.twigs,
            [spikeTwig.twig.id]: spikeTwig.twig,
        },
    });
    const settings = {
        ...createDefaultAutoSupportSettings(),
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
        minimaReinforcementEnabled: false,
    };
    const planWithSpike = computeAutoSupportPlan([], 'k4-spike-sword', settings, getSnapshot(), swordMesh, undefined, undefined, undefined, undefined, swordBranches);
    assert.ok(planWithSpike);
    assert.ok(
        collectStabilizerEntities(planWithSpike).all.length > 0,
        'origin="spike" twig must NOT cancel stabilizer rungs (K4)',
    );
});

test('O5.1 rung density calibration', () => {
    resetTestEnv();

    const tilt15 = (15 * Math.PI) / 180;
    const sheathFloating = makeSyntheticBranch({
        id: 'sheath-floating',
        zBirthMm: 4.0,
        zMergeMm: 13.2,
        hSpanMm: 9.2,
        widthMajorMm: 2.2,
        thicknessMinorMm: 0.75,
        splitFromParent: false,
        bottomAnchored: false,
        grounded: false,
        axisUnit: [0, Math.sin(tilt15), Math.cos(tilt15)],
    });
    const floatingQuota = computeSlenderCantileverQuota(
        sheathFloating,
        [sheathFloating],
        [{ x: 0, y: 0, z: sheathFloating.zBirthMm }],
    );
    assert.equal(floatingQuota.eligible, true);
    assert.ok(
        floatingQuota.rungCount >= 4 && floatingQuota.rungCount <= 6,
        `expected floating 9.2 mm sheath rungCount in {4, 5, 6}, got ${floatingQuota.rungCount} (rungZ=[${floatingQuota.rungZMm.join(', ')}])`,
    );

    const groundedHip = makeSyntheticBranch({
        id: 'grounded-hip',
        zBirthMm: 0.0,
        zMergeMm: 20.0,
        hSpanMm: 20.0,
        widthMajorMm: 3.0,
        thicknessMinorMm: 3.0,
        areaP50Mm2: 6.0,
        grounded: true,
        bottomAnchored: true,
        cBirthXy: [0, -3.0],
        cMergeXy: [0, -3.0],
    });
    const sheathSplit = makeSyntheticBranch({
        id: 'sheath-split',
        zBirthMm: 4.0,
        zMergeMm: 13.2,
        hSpanMm: 9.2,
        widthMajorMm: 2.2,
        thicknessMinorMm: 0.75,
        splitFromParent: true,
        parentBranchId: 'grounded-hip',
        bottomAnchored: false,
        grounded: false,
        axisUnit: [0, Math.sin(tilt15), Math.cos(tilt15)],
    });
    const splitQuota = computeSlenderCantileverQuota(
        sheathSplit,
        [groundedHip, sheathSplit],
        [],
    );
    assert.equal(splitQuota.eligible, true);
    assert.ok(
        splitQuota.rungCount >= 4 && splitQuota.rungCount <= 5,
        `expected split 9.2 mm sheath rungCount in {4, 5}, got ${splitQuota.rungCount} (rungZ=[${splitQuota.rungZMm.join(', ')}])`,
    );

    const tilt8 = (8 * Math.PI) / 180;
    const tallerSword = makeSyntheticBranch({
        id: 'taller-sword-17.5mm',
        zBirthMm: 4.0,
        zMergeMm: 21.5,
        hSpanMm: 17.5,
        widthMajorMm: 2.4,
        thicknessMinorMm: 0.80,
        splitFromParent: false,
        bottomAnchored: false,
        grounded: false,
        axisUnit: [0, Math.sin(tilt8), Math.cos(tilt8)],
    });
    const swordQuota = computeSlenderCantileverQuota(
        tallerSword,
        [tallerSword],
        [{ x: 0, y: 0, z: tallerSword.zBirthMm }],
    );
    assert.equal(swordQuota.eligible, true);
    assert.ok(
        swordQuota.rungCount >= 6 && swordQuota.rungCount <= 8,
        `expected 17.5 mm sword rungCount in {6, 7, 8}, got ${swordQuota.rungCount} (rungZ=[${swordQuota.rungZMm.join(', ')}])`,
    );
    assert.equal(POST_ELIGIBLE_RUNG_STEP_SCALE, 0.76);
});

test('O8.3: extractSlenderProtrusionPaintTriangles paints gapless 0-90deg downward faces with zero top wrap and excludes non-eligible shapes', () => {
    resetTestEnv();

    // 1. Vertical slender blade: 2.0 x 0.7 x 18.0 mm standing from z=0 to z=18
    const bladeGeom = new THREE.BoxGeometry(2.0, 0.7, 18.0, 2, 2, 16);
    bladeGeom.translate(0, 0, 9.0);
    bladeGeom.computeVertexNormals();
    (bladeGeom as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = buildMeshBVH(bladeGeom);
    const bladeMesh = new THREE.Mesh(bladeGeom, new THREE.MeshBasicMaterial());
    bladeMesh.updateMatrixWorld(true);
    const bladeBranches = detectSlenderSubVolumes(bladeMesh);
    const bladeTriIds = extractSlenderProtrusionPaintTriangles(bladeMesh, bladeBranches);
    assert.ok(bladeTriIds.length > 0, `vertical blade should emit 0-90deg paint triangles (got ${bladeTriIds.length})`);

    // Verify every painted triangle has normal.z in [-1.0, 0.0] (0-90deg downward band, zero top wrap)
    const posAttr = bladeGeom.getAttribute('position') as THREE.BufferAttribute;
    const bladeIndex = bladeGeom.getIndex();
    const va = new THREE.Vector3();
    const vb = new THREE.Vector3();
    const vc = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const nrm = new THREE.Vector3();
    let sawPureBottom = false;
    for (let i = 0; i < bladeTriIds.length; i++) {
        const fi = bladeTriIds[i]!;
        const a = bladeIndex ? bladeIndex.getX(fi * 3) : fi * 3;
        const b = bladeIndex ? bladeIndex.getX(fi * 3 + 1) : fi * 3 + 1;
        const c = bladeIndex ? bladeIndex.getX(fi * 3 + 2) : fi * 3 + 2;
        va.fromBufferAttribute(posAttr, a);
        vb.fromBufferAttribute(posAttr, b);
        vc.fromBufferAttribute(posAttr, c);
        ab.subVectors(vb, va);
        ac.subVectors(vc, va);
        nrm.crossVectors(ab, ac).normalize();
        assert.ok(
            nrm.z >= -1.0 - 1e-4 && nrm.z <= 0.0 + 1e-4,
            `painted triangle ${fi} normal.z=${nrm.z.toFixed(3)} must lie in 0-90deg downward band (no top wrap)`,
        );
        if (nrm.z <= -0.99) sawPureBottom = true;
    }
    assert.equal(sawPureBottom, true, 'pure -Z bottom cap faces on eligible protrusion must paint cleanly');

    // 2. Tilted 15° slender sheath: 2.2 x 0.75 x 14.0 mm floating above z=4
    const sheathGeom = new THREE.BoxGeometry(2.2, 0.75, 14.0, 2, 2, 14);
    sheathGeom.rotateX((15 * Math.PI) / 180);
    sheathGeom.translate(0, 0, 11.0);
    sheathGeom.computeVertexNormals();
    (sheathGeom as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = buildMeshBVH(sheathGeom);
    const sheathMesh = new THREE.Mesh(sheathGeom, new THREE.MeshBasicMaterial());
    sheathMesh.updateMatrixWorld(true);
    const sheathBranches = detectSlenderSubVolumes(sheathMesh);
    const sheathTriIds = extractSlenderProtrusionPaintTriangles(sheathMesh, sheathBranches);
    assert.ok(sheathTriIds.length > 0, `tilted sheath should emit 0-90deg paint triangles (got ${sheathTriIds.length})`);
    const sheathPos = sheathGeom.getAttribute('position') as THREE.BufferAttribute;
    const sheathIndex = sheathGeom.getIndex();
    for (let i = 0; i < sheathTriIds.length; i++) {
        const fi = sheathTriIds[i]!;
        const a = sheathIndex ? sheathIndex.getX(fi * 3) : fi * 3;
        const b = sheathIndex ? sheathIndex.getX(fi * 3 + 1) : fi * 3 + 1;
        const c = sheathIndex ? sheathIndex.getX(fi * 3 + 2) : fi * 3 + 2;
        va.fromBufferAttribute(sheathPos, a);
        vb.fromBufferAttribute(sheathPos, b);
        vc.fromBufferAttribute(sheathPos, c);
        ab.subVectors(vb, va);
        ac.subVectors(vc, va);
        nrm.crossVectors(ab, ac).normalize();
        assert.ok(
            nrm.z <= 0.0 + 1e-4,
            `tilted sheath painted triangle ${fi} normal.z=${nrm.z.toFixed(3)} must not wrap onto upward top face`,
        );
    }

    // 3. Non-eligible wide thick cylinder & wide thin cape emit 0 paint triangles
    const cylGeom = new THREE.CylinderGeometry(4.0, 4.0, 14.0, 20);
    cylGeom.rotateX(Math.PI / 2);
    cylGeom.translate(0, 0, 7.0);
    cylGeom.computeVertexNormals();
    (cylGeom as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = buildMeshBVH(cylGeom);
    const cylMesh = new THREE.Mesh(cylGeom, new THREE.MeshBasicMaterial());
    cylMesh.updateMatrixWorld(true);
    const cylBranches = detectSlenderSubVolumes(cylMesh);
    assert.equal(extractSlenderProtrusionPaintTriangles(cylMesh, cylBranches).length, 0, 'non-eligible wide cylinder -> 0 paint triangles');

    const capeGeom = new THREE.BoxGeometry(12.0, 0.6, 16.0, 4, 1, 8);
    capeGeom.translate(0, 0, 8.0);
    capeGeom.computeVertexNormals();
    (capeGeom as THREE.BufferGeometry & { boundsTree?: MeshBVH }).boundsTree = buildMeshBVH(capeGeom);
    const capeMesh = new THREE.Mesh(capeGeom, new THREE.MeshBasicMaterial());
    capeMesh.updateMatrixWorld(true);
    const capeBranches = detectSlenderSubVolumes(capeMesh);
    assert.equal(extractSlenderProtrusionPaintTriangles(capeMesh, capeBranches).length, 0, 'non-eligible wide thin cape -> 0 paint triangles');

    bladeGeom.dispose();
    sheathGeom.dispose();
    cylGeom.dispose();
    capeGeom.dispose();
});
