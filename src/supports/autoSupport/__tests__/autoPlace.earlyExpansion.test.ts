import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { resetKickstandsInState, resetStore } from '../../state';
import type { SupportState } from '../../types';
import { computeAutoSupportPlan } from '../autoPlace';
import { ISLAND_ROOT_TIP_SCALE } from '../constants';
import { generateGridCandidates } from '../gridPlacement';
import { setModelMesh } from '../meshStore';
import { activeSizingBand, sizeParameters } from '../parameterSizing';
import { createDefaultAutoSupportSettings } from '../settings';
import { round } from '@/utils/math';

initializeBVH();

const TILT_DEG = 20;
const TILT_RAD = (TILT_DEG * Math.PI) / 180;
const COS_T = Math.cos(TILT_RAD);
const SIN_T = Math.sin(TILT_RAD);
const SOLE_LEN = 36.0;
const SOLE_W = 14.0;
const SOLE_H = 8.0;
const HEEL_Z0 = 5.0;

function soleLocalToWorld(u: number, y: number, w: number): [number, number, number] {
    return [
        -SOLE_LEN * 0.5 + u * COS_T - w * SIN_T,
        y,
        HEEL_Z0 + u * SIN_T + w * COS_T,
    ];
}

function buildSoleFixture(rounded: boolean): {
    mesh: THREE.Mesh;
    islands: DetectedIsland[];
    widthAtDz055: number;
} {
    // Build a 2D stadium (rounded) or rectangle (sharp) in (u, y) extruded along +w in [0, SOLE_H],
    // then transformed by soleLocalToWorld into world coordinates (heel at z_0 = 5.0 mm).
    const r = SOLE_W * 0.5;
    const shape = new THREE.Shape();
    if (rounded) {
        const segs = 24;
        // Start at heel tip (u = 0, y = 0) -> bottom semicircle -> right side -> toe semicircle -> left side
        shape.absarc(r, 0, r, Math.PI * 0.5, Math.PI * 1.5, false);
        shape.lineTo(SOLE_LEN - r, -r);
        shape.absarc(SOLE_LEN - r, 0, r, -Math.PI * 0.5, Math.PI * 0.5, false);
        shape.lineTo(r, r);
        void segs;
    } else {
        shape.moveTo(0, -r);
        shape.lineTo(SOLE_LEN, -r);
        shape.lineTo(SOLE_LEN, r);
        shape.lineTo(0, r);
        shape.closePath();
    }

    const geom = new THREE.ExtrudeGeometry(shape, {
        depth: SOLE_H,
        bevelEnabled: false,
        curveSegments: 24,
    });
    const pos = geom.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
        const u = pos.getX(i);
        const y = pos.getY(i);
        const w = pos.getZ(i);
        const [wx, wy, wz] = soleLocalToWorld(u, y, w);
        pos.setXYZ(i, wx, wy, wz);
    }
    pos.needsUpdate = true;
    geom.computeVertexNormals();
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const insideSole2D = (u: number, y: number): boolean => {
        if (u < 0 || u > SOLE_LEN || Math.abs(y) > r) return false;
        if (!rounded) return true;
        if (u < r) return (u - r) ** 2 + y * y <= r * r;
        if (u > SOLE_LEN - r) return (u - (SOLE_LEN - r)) ** 2 + y * y <= r * r;
        return true;
    };

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    const step = 0.4;
    for (let u = 0; u <= SOLE_LEN; u += step) {
        for (let y = -r; y <= r; y += step) {
            if (!insideSole2D(u, y)) continue;
            const [wx, wy, wz] = soleLocalToWorld(u, y, 0);
            voxels.push({ x: wx, y: wy, z: wz });
        }
    }

    // Perimeter loop inset by 0.15 mm in (u, y)
    const loopPts: Array<[number, number, number]> = [];
    const inset = 0.15;
    if (rounded) {
        const ri = r - inset;
        const arcSegs = 24;
        // Heel arc: angle from pi/2 to 3*pi/2 around (r, 0)
        for (let i = 0; i <= arcSegs; i++) {
            const a = Math.PI * 0.5 + (Math.PI * i) / arcSegs;
            loopPts.push(soleLocalToWorld(r + ri * Math.cos(a), ri * Math.sin(a), 0));
        }
        // Toe arc: angle from -pi/2 to pi/2 around (SOLE_LEN - r, 0)
        for (let i = 0; i <= arcSegs; i++) {
            const a = -Math.PI * 0.5 + (Math.PI * i) / arcSegs;
            loopPts.push(soleLocalToWorld(SOLE_LEN - r + ri * Math.cos(a), ri * Math.sin(a), 0));
        }
    } else {
        loopPts.push(
            soleLocalToWorld(inset, -r + inset, 0),
            soleLocalToWorld(SOLE_LEN - inset, -r + inset, 0),
            soleLocalToWorld(SOLE_LEN - inset, r - inset, 0),
            soleLocalToWorld(inset, r - inset, 0),
        );
    }

    const areaMm2 = rounded
        ? (SOLE_LEN - SOLE_W) * SOLE_W + Math.PI * r * r
        : SOLE_LEN * SOLE_W;
    const [heelX, heelY, heelZ] = soleLocalToWorld(0, 0, 0);
    const [, , toeZ] = soleLocalToWorld(SOLE_LEN, 0, 0);

    const overhangIsland: DetectedIsland = {
        id: rounded ? 'o-sole-rounded' : 'o-sole-sharp',
        source: 'overhang',
        contact: new THREE.Vector3(heelX, heelY, heelZ),
        baseZ: heelZ,
        maxZ: toeZ,
        areaMm2,
        overhangAngleDeg: TILT_DEG,
        surfaceNormal: { x: SIN_T, y: 0, z: -COS_T },
        prominenceMm: 0.25,
        maxCantileverStandoffMm: 2.5,
        coreBackedFraction: 0.02,
        perimeterLoops: [loopPts],
        contactVoxels: footprintFromPoints(voxels),
    };

    const startIsland: DetectedIsland = {
        id: rounded ? 'v-heel-rounded' : 'v-heel-sharp',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(heelX, heelY, heelZ),
        baseZ: heelZ,
        maxZ: heelZ,
        areaMm2: 1.0,
        surfaceNormal: { x: SIN_T, y: 0, z: -COS_T },
        contactVoxels: footprintFromPoints([{ x: heelX, y: heelY, z: heelZ }]),
    };

    const uAt055 = 0.55 / SIN_T;
    const widthAtDz055 = rounded
        ? 2 * Math.sqrt(Math.max(0, r * r - (r - uAt055) ** 2))
        : SOLE_W;

    return { mesh, islands: [startIsland, overhangIsland], widthAtDz055 };
}

function buildMiniatureOverhangFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    // Small 2.2 x 2.2 x 4.0 mm (< 6 mm²) tilted miniature overhang at z_0 = 5.0 mm.
    const geom = new THREE.BoxGeometry(2.2, 2.2, 4.0);
    geom.rotateY(-TILT_RAD);
    geom.computeBoundingBox();
    const minZ = geom.boundingBox!.min.z;
    geom.translate(0, 0, HEEL_Z0 - minZ);
    geom.computeVertexNormals();
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let u = 0; u <= 2.2; u += 0.25) {
        for (let y = -1.1; y <= 1.1; y += 0.25) {
            voxels.push({
                x: -1.1 * COS_T + u * COS_T,
                y,
                z: HEEL_Z0 + u * SIN_T,
            });
        }
    }

    const miniOverhang: DetectedIsland = {
        id: 'o-mini-small',
        source: 'overhang',
        contact: new THREE.Vector3(-1.1 * COS_T, 0, HEEL_Z0),
        baseZ: HEEL_Z0,
        maxZ: HEEL_Z0 + 2.2 * SIN_T,
        areaMm2: 4.84,
        overhangAngleDeg: TILT_DEG,
        surfaceNormal: { x: SIN_T, y: 0, z: -COS_T },
        prominenceMm: 0.25,
        maxCantileverStandoffMm: 2.5,
        coreBackedFraction: 0.0,
        contactVoxels: footprintFromPoints(voxels),
    };

    const miniStart: DetectedIsland = {
        id: 'v-mini-start',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(-1.1 * COS_T, 0, HEEL_Z0),
        baseZ: HEEL_Z0,
        maxZ: HEEL_Z0,
        areaMm2: 0.5,
        surfaceNormal: { x: SIN_T, y: 0, z: -COS_T },
        contactVoxels: footprintFromPoints([{ x: -1.1 * COS_T, y: 0, z: HEEL_Z0 }]),
    };

    return { mesh, islands: [miniStart, miniOverhang] };
}

function collectAllTips(support: SupportState): Array<{ x: number; y: number; z: number }> {
    const tips: Array<{ x: number; y: number; z: number }> = [];
    for (const t of Object.values(support.trunks ?? {})) if (t.contactCone?.pos) tips.push(t.contactCone.pos);
    for (const s of Object.values(support.stumps ?? {})) if (s.contactCone?.pos) tips.push(s.contactCone.pos);
    for (const b of Object.values(support.branches ?? {})) if (b.contactCone?.pos) tips.push(b.contactCone.pos);
    for (const l of Object.values(support.leaves ?? {})) if (l.contactCone?.pos) tips.push(l.contactCone.pos);
    return tips;
}

test('O9.2: 20° tilted rounded & sharp 36x14 mm soles densify early birth-zone expansion without global grid inflation', () => {
    for (const rounded of [true, false]) {
        const label = rounded ? 'rounded-sole' : 'sharp-sole';
        resetStore();
        resetKickstandsInState();
        const modelId = `o9-2-${label}`;
        const { mesh, islands, widthAtDz055 } = buildSoleFixture(rounded);
        setModelMesh(modelId, mesh);

        try {
            const plan = computeAutoSupportPlan(
                islands,
                modelId,
                { debugSkipAutoBracing: true, stabilizationEnabled: false },
                undefined,
                mesh,
            );
            assert.ok(plan, `${label}: plan should be created`);
            const tips = collectAllTips(plan.support);
            const sortedZ = tips.map((t) => t.z).sort((a, b) => a - b);
            const z0 = sortedZ[0];
            // Second support tier above heel z_0 (distinct from heel contact at z_0 + <=0.08 mm)
            const tier2 = sortedZ.find((z) => z >= z0 + 0.08);
            const earlyTips = tips.filter((t) => t.z <= z0 + 0.65);
            const ySpan = earlyTips.length > 0
                ? Math.max(...earlyTips.map((t) => t.y)) - Math.min(...earlyTips.map((t) => t.y))
                : 0;
            assert.ok(tier2 !== undefined, `${label}: expected second support tier above heel z_0=${z0.toFixed(2)}`);
            const dzTier2 = tier2 - z0;
            assert.ok(
                dzTier2 <= 0.40,
                `${label}: second support tier dz=${dzTier2.toFixed(3)} mm (${(dzTier2 / 0.05).toFixed(1)} layers) must be <= 0.40 mm (<= 8 layers)`,
            );

            assert.ok(
                earlyTips.length >= 3,
                `${label}: expected >= 3 supports within z <= z_0 + 0.65 mm, got ${earlyTips.length}`,
            );
            const earlyWidthSpan = ySpan;
            assert.ok(
                earlyWidthSpan >= 0.60 * widthAtDz055,
                `${label}: early-zone Y span ${earlyWidthSpan.toFixed(2)} mm must be >= 60% of ${widthAtDz055.toFixed(2)} mm (${(0.60 * widthAtDz055).toFixed(2)} mm)`,
            );

            // Bounded total support count (<= +12% over baseline: rounded=109->122, sharp=104->116)
            const baselineTips = rounded ? 109 : 104;
            const maxAllowedTips = Math.floor(baselineTips * 1.12);
            assert.ok(
                tips.length <= maxAllowedTips,
                `${label}: total tips ${tips.length} exceeded +12% bound (${maxAllowedTips} vs baseline ${baselineTips})`,
            );
        } finally {
            clearSDFCacheForMesh(mesh.uuid);
            mesh.geometry.dispose();
        }
    }
});

test('O9.2: small < 6 mm² miniature overhang island receives 0 extra birth-zone supports (only start inner-ring reinforcement)', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o9-2-mini-overhang';
    const { mesh, islands } = buildMiniatureOverhangFixture();
    setModelMesh(modelId, mesh);

    try {
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan, 'mini overhang plan should be created');
        const tips = collectAllTips(plan.support);
        const reinfCount = plan.analytics?.forestReport?.diagnostics?.candidatesBySource?.reinforcement ?? 0;
        assert.equal(reinfCount, 2, 'tilted start corner picks up 2 inner-ring flank reinforcement points');
        assert.equal(
            tips.length,
            8,
            `small < 6 mm² miniature overhang gets only its 2 start-island reinforcement contacts beyond baseline (got ${tips.length})`,
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('island-root densification boosts root/reinforcement discs by 1.3x and densifies 6–16 mm² expanding feet', () => {
    const settings = createDefaultAutoSupportSettings();
    const bandTip = activeSizingBand(settings).tipContactDiameterMm;
    const expectedRootTip = round(bandTip * ISLAND_ROOT_TIP_SCALE, 3);

    // Sloped reinforcement candidate keeps full band tip without angleFactor thinning.
    const slopedReinf = sizeParameters(
        {
            id: 'reinf-test',
            tipPos: { x: 0, y: 0, z: 10 },
            tipNormal: { x: 0.7, y: 0, z: -0.71 },
            modelId: 'm',
            source: 'reinforcement',
            islandAreaMm2: 0.05,
            zHeight: 10,
            priority: 0,
        },
        1,
        undefined,
        settings,
    );
    assert.ok(
        slopedReinf.tipContactDiameterMm !== undefined && slopedReinf.tipContactDiameterMm >= bandTip,
        `reinforcement tip ${slopedReinf.tipContactDiameterMm} should not shrink below band tip ${bandTip}`,
    );

    // Medium 10 mm² expanding foot (below the old 16 mm² cutoff) triggers birth-zone
    // densification and 1.3x contact discs, denser near the bottom than elevated.
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= 4.0; x += 0.25) {
        for (let y = -1.25; y <= 1.25; y += 0.25) {
            voxels.push({ x, y, z: 5.0 + x * 0.30 });
        }
    }
    const makeFoot = (baseZ: number, id: string): DetectedIsland => ({
        id,
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, baseZ),
        baseZ,
        maxZ: baseZ + 1.2,
        areaMm2: 10.0,
        overhangAngleDeg: 17,
        surfaceNormal: { x: 0.29, y: 0, z: -0.96 },
        contactVoxels: footprintFromPoints(voxels.map((v) => ({ x: v.x, y: v.y, z: baseZ + (v.z - 5.0) }))),
    });

    const bottomCandidates = generateGridCandidates([makeFoot(5.0, 'o-foot-low')], settings, undefined, 'm', false, 0, 5.0);
    const elevatedCandidates = generateGridCandidates([makeFoot(25.0, 'o-foot-high')], settings, undefined, 'm', false, 0, 5.0);

    const bottomBoosted = bottomCandidates.filter((c) => c.tipDiameterMm === expectedRootTip);
    const elevatedBoosted = elevatedCandidates.filter((c) => c.tipDiameterMm === expectedRootTip);

    assert.ok(
        bottomBoosted.length >= 2,
        `bottom 10 mm² expanding foot should get 1.3x (${expectedRootTip} mm) root contacts, got ${bottomBoosted.length}`,
    );
    assert.ok(
        elevatedBoosted.length >= 2,
        `elevated 10 mm² expanding foot should get 1.3x (${expectedRootTip} mm) root contacts, got ${elevatedBoosted.length}`,
    );
    assert.ok(
        bottomCandidates.length >= elevatedCandidates.length,
        `bottom foot (${bottomCandidates.length}) should be at least as dense as elevated foot (${elevatedCandidates.length})`,
    );
});
