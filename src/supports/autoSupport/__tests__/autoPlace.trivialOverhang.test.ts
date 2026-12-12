import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { resetKickstandsInState, resetStore } from '../../state';
import type { SupportState } from '../../types';
import { computeAutoSupportPlan } from '../autoPlace';
import { setModelMesh } from '../meshStore';

initializeBVH();

function makeBoxNoUv(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    minZ: number,
    maxZ: number,
): THREE.BufferGeometry {
    const geom = new THREE.BoxGeometry(maxX - minX, maxY - minY, maxZ - minZ).toNonIndexed();
    geom.deleteAttribute('uv');
    geom.translate((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    geom.computeVertexNormals();
    return geom;
}

function makeManifoldBustCylinder(
    radialSegments: number,
    zLevels: number[],
    radiusAt: (angleRad: number, z: number) => number,
): THREE.BufferGeometry {
    const positions: number[] = [];
    const pushTri = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        cx: number, cy: number, cz: number,
    ) => {
        positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    };

    const ringPts = (z: number): Array<[number, number]> => {
        const pts: Array<[number, number]> = [];
        for (let i = 0; i < radialSegments; i++) {
            const theta = (i / radialSegments) * Math.PI * 2;
            const r = radiusAt(theta, z);
            pts.push([r * Math.cos(theta), r * Math.sin(theta)]);
        }
        return pts;
    };

    const rings = zLevels.map((z) => ({ z, pts: ringPts(z) }));
    for (let k = 0; k < rings.length - 1; k++) {
        const r0 = rings[k];
        const r1 = rings[k + 1];
        for (let i = 0; i < radialSegments; i++) {
            const ni = (i + 1) % radialSegments;
            const [x00, y00] = r0.pts[i];
            const [x01, y01] = r0.pts[ni];
            const [x10, y10] = r1.pts[i];
            const [x11, y11] = r1.pts[ni];
            pushTri(x00, y00, r0.z, x01, y01, r0.z, x11, y11, r1.z);
            pushTri(x00, y00, r0.z, x11, y11, r1.z, x10, y10, r1.z);
        }
    }

    const bot = rings[0];
    for (let i = 0; i < radialSegments; i++) {
        const ni = (i + 1) % radialSegments;
        const [x0, y0] = bot.pts[i];
        const [x1, y1] = bot.pts[ni];
        pushTri(0, 0, bot.z, x1, y1, bot.z, x0, y0, bot.z);
    }

    const top = rings[rings.length - 1];
    for (let i = 0; i < radialSegments; i++) {
        const ni = (i + 1) % radialSegments;
        const [x0, y0] = top.pts[i];
        const [x1, y1] = top.pts[ni];
        pushTri(0, 0, top.z, x0, y0, top.z, x1, y1, top.z);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.computeVertexNormals();
    return geom;
}

function buildHumanoidBustFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    // Grounded Ø14 mm humanoid bust cylinder (radius 7.0 mm, z in [0, 34]):
    // Trivial wall-backed overhangs:
    //  - Brow ridge: +X (0°), 5.0 x 0.55 mm at z in [24.0, 26.0], r = 7.55
    //  - Eyelid rim: +X/+Y (+40°), 3.2 x 0.35 mm at z in [20.0, 21.5], r = 7.35
    //  - Cuirass ridge: -Y (-90°), 8.0 x 0.85 mm sloped 30° at z in [10.0, 12.5], r ramps 7.0 -> 7.85
    // Structural overhangs / starts:
    //  - Chin cantilever: -X (180°), 2.4 mm protrusion at z in [15.0, 17.5], r = 9.40
    //  - Visor bridge: +Y (+90°), 3.5 x 4.0 mm flat protrusion at z in [28.0, 30.5], r = 11.0
    //  - Detached mid-air cape hem: 12 x 0.8 mm box at x in [12.0, 12.8], y in [-6, 6], z in [8.0, 18.0]
    const zLevels = [
        0,
        9.999, 10.0, 10.49, 12.5, 12.501,
        14.999, 15.0, 17.5, 17.501,
        19.999, 20.0, 21.5, 21.501,
        23.999, 24.0, 26.0, 26.001,
        27.999, 28.0, 30.5, 30.501,
        34.0,
    ];
    const bust = makeManifoldBustCylinder(72, zLevels, (theta, z) => {
        const deg = (theta * 180) / Math.PI;
        const normDeg = deg > 180 ? deg - 360 : deg;
        // Brow ridge (+X, 0°, ±20° arc ≈ 5 mm)
        if (z >= 24.0 && z <= 26.0 && Math.abs(normDeg) <= 20) return 7.55;
        // Eyelid rim (+40°, ±13° arc ≈ 3.2 mm)
        if (z >= 20.0 && z <= 21.5 && Math.abs(normDeg - 40) <= 13) return 7.35;
        // Cuirass ridge (-90°, ±32° arc ≈ 8 mm, 30° sloped underside from z=10.0 to 10.49)
        if (z >= 10.0 && z <= 12.5 && Math.abs(normDeg + 90) <= 32) {
            if (z < 10.49) return 7.0 + 0.85 * ((z - 10.0) / 0.49);
            return 7.85;
        }
        // Chin cantilever (180°, ±18°)
        if (z >= 15.0 && z <= 17.5 && Math.abs(Math.abs(normDeg) - 180) <= 18) return 9.40;
        // Visor bridge (+90°, ±15°)
        if (z >= 28.0 && z <= 30.5 && Math.abs(normDeg - 90) <= 15) return 11.0;
        return 7.0;
    });

    const capeHem = makeBoxNoUv(12.0, 12.8, -6.0, 6.0, 8.0, 18.0);
    const merged = mergeGeometries([bust, capeHem], false);
    assert.ok(merged, 'bust + cape merged geometry');
    (merged as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const browIsland: DetectedIsland = {
        id: 'o-brow',
        source: 'overhang',
        contact: new THREE.Vector3(7.40, 0, 24.0),
        baseZ: 24.0,
        maxZ: 24.0,
        areaMm2: 2.75,
        overhangAngleDeg: 25,
        surfaceNormal: { x: 0.42, y: 0, z: -0.91 },
        prominenceMm: 0.04,
        maxCantileverStandoffMm: 0.55,
        coreBackedFraction: 0.96,
        contactVoxels: footprintFromPoints([
            { x: 7.25, y: -1.5, z: 24.0 },
            { x: 7.40, y: 0, z: 24.0 },
            { x: 7.25, y: 1.5, z: 24.0 },
        ]),
    };

    const eyeRad = (40 * Math.PI) / 180;
    const eyelidIsland: DetectedIsland = {
        id: 'o-eyelid',
        source: 'overhang',
        contact: new THREE.Vector3(7.25 * Math.cos(eyeRad), 7.25 * Math.sin(eyeRad), 20.0),
        baseZ: 20.0,
        maxZ: 20.0,
        areaMm2: 1.12,
        overhangAngleDeg: 15,
        surfaceNormal: { x: 0.26 * Math.cos(eyeRad), y: 0.26 * Math.sin(eyeRad), z: -0.966 },
        prominenceMm: 0.03,
        maxCantileverStandoffMm: 0.35,
        coreBackedFraction: 0.98,
        contactVoxels: footprintFromPoints([
            { x: 7.20 * Math.cos(eyeRad), y: 7.20 * Math.sin(eyeRad), z: 20.0 },
            { x: 7.30 * Math.cos(eyeRad), y: 7.30 * Math.sin(eyeRad), z: 20.0 },
        ]),
    };

    const cuirassIsland: DetectedIsland = {
        id: 'o-cuirass',
        source: 'overhang',
        contact: new THREE.Vector3(0, -7.65, 10.25),
        baseZ: 10.0,
        maxZ: 10.5,
        areaMm2: 6.80,
        overhangAngleDeg: 30,
        surfaceNormal: { x: 0, y: -0.5, z: -0.866 },
        prominenceMm: 0.05,
        maxCantileverStandoffMm: 0.65,
        coreBackedFraction: 0.94,
        contactVoxels: footprintFromPoints([
            { x: -2.0, y: -7.50, z: 10.25 },
            { x: 0, y: -7.65, z: 10.25 },
            { x: 2.0, y: -7.50, z: 10.25 },
        ]),
    };

    const microDimple: DetectedIsland = {
        id: 'm-dimple',
        source: 'minima',
        class: 'minimaOnly',
        contact: new THREE.Vector3(7.35, 0.2, 23.98),
        baseZ: 23.98,
        prominenceMm: 0.06,
        lateralWallDistMm: 0.20,
        coveredByOverhangId: 'o-brow',
    };

    const chinVoxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -9.25; x <= -7.50; x += 0.25) {
        for (let y = -1.5; y <= 1.5; y += 0.25) {
            chinVoxels.push({ x, y, z: 15.0 });
        }
    }
    const chinIsland: DetectedIsland = {
        id: 'o-chin',
        source: 'overhang',
        contact: new THREE.Vector3(-9.0, 0, 15.0),
        baseZ: 15.0,
        maxZ: 15.0,
        areaMm2: 7.2,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        maxCantileverStandoffMm: 2.4,
        coreBackedFraction: 0.25,
        contactVoxels: footprintFromPoints(chinVoxels),
    };

    const visorVoxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -1.5; x <= 1.5; x += 0.25) {
        for (let y = 7.5; y <= 10.75; y += 0.25) {
            visorVoxels.push({ x, y, z: 28.0 });
        }
    }
    const visorIsland: DetectedIsland = {
        id: 'o-visor',
        source: 'overhang',
        contact: new THREE.Vector3(0, 9.5, 28.0),
        baseZ: 28.0,
        maxZ: 28.0,
        areaMm2: 14.0,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        maxCantileverStandoffMm: 4.0,
        coreBackedFraction: 0.15,
        contactVoxels: footprintFromPoints(visorVoxels),
    };

    const capeVoxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 12.125; x <= 12.625; x += 0.25) {
        for (let y = -5.5; y <= 5.5; y += 0.5) {
            capeVoxels.push({ x, y, z: 8.0 });
        }
    }
    const capeStartIsland: DetectedIsland = {
        id: 'v-cape',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(12.4, 0, 8.0),
        baseZ: 8.0,
        maxZ: 8.0,
        areaMm2: 9.6,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(capeVoxels),
    };

    return {
        mesh,
        islands: [
            browIsland,
            eyelidIsland,
            cuirassIsland,
            microDimple,
            chinIsland,
            visorIsland,
            capeStartIsland,
        ],
    };
}

function collectAllTips(support: SupportState): Array<{ x: number; y: number; z: number }> {
    const tips: Array<{ x: number; y: number; z: number }> = [];
    for (const t of Object.values(support.trunks ?? {})) if (t.contactCone?.pos) tips.push(t.contactCone.pos);
    for (const s of Object.values(support.stumps ?? {})) if (s.contactCone?.pos) tips.push(s.contactCone.pos);
    for (const b of Object.values(support.branches ?? {})) if (b.contactCone?.pos) tips.push(b.contactCone.pos);
    for (const l of Object.values(support.leaves ?? {})) if (l.contactCone?.pos) tips.push(l.contactCone.pos);
    return tips;
}

function hasTipNear(
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    target: { x: number; y: number; z: number },
    xyRadius: number,
    zRadius: number,
): boolean {
    return tips.some(
        (t) => Math.hypot(t.x - target.x, t.y - target.y) <= xyRadius && Math.abs(t.z - target.z) <= zRadius,
    );
}

test('N4: default settings suppress trivial wall-backed ledges with 0 resurrections while supporting structural cantilevers and detached starts', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'n4-humanoid-bust';
    const { mesh, islands } = buildHumanoidBustFixture();
    setModelMesh(modelId, mesh);

    try {
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan, 'default auto-support plan should be created');
        const tips = collectAllTips(plan.support);

        // 0 supports on trivial wall-backed ledges (eyelid, cuirass), while default supportAllMinimaIslands=true supports m-dimple near brow
        assert.equal(
            hasTipNear(tips, { x: 7.40, y: 0, z: 24.0 }, 1.6, 1.0),
            true,
            'micro-dimple minima on brow receives support under default supportAllMinimaIslands: true',
        );
        const eyeRad = (40 * Math.PI) / 180;
        assert.equal(
            hasTipNear(tips, { x: 7.25 * Math.cos(eyeRad), y: 7.25 * Math.sin(eyeRad), z: 20.0 }, 1.4, 1.0),
            false,
            'eyelid rim (0.35 mm wall-backed) must receive 0 supports',
        );
        assert.equal(
            hasTipNear(tips, { x: 0, y: -7.65, z: 10.25 }, 2.2, 1.0),
            false,
            'cuirass 30° ridge (wall-backed) must receive 0 supports',
        );

        // 100% supported on chin cantilever, visor bridge mid-span, and detached cape hem
        assert.equal(
            hasTipNear(tips, { x: -8.5, y: 0, z: 15.0 }, 2.2, 1.0),
            true,
            '2.4 mm protruding chin cantilever must be supported',
        );
        assert.equal(
            hasTipNear(tips, { x: 0, y: 9.5, z: 28.0 }, 2.5, 1.0),
            true,
            '3.5x4.0 mm visor bridge mid-span must be supported',
        );
        assert.equal(
            hasTipNear(tips, { x: 12.4, y: 0, z: 8.0 }, 3.5, 1.0),
            true,
            'detached 12x0.8 mm cape hem start must be supported',
        );

        // 0 orphans (cross = 0)
        const orphans = plan.result.analytics?.forestReport?.orphans ?? [];
        assert.equal(orphans.length, 0, `expected 0 orphans, got ${orphans.length}`);

        // With supportAllMinimaIslands: false, brow ridge & micro-dimple receive 0 tips
        resetStore();
        resetKickstandsInState();
        const planMinimaOff = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, supportAllMinimaIslands: false },
            undefined,
            mesh,
        );
        assert.ok(planMinimaOff, 'supportAllMinimaIslands: false plan should be created');
        const tipsMinimaOff = collectAllTips(planMinimaOff.support);
        assert.equal(
            hasTipNear(tipsMinimaOff, { x: 7.40, y: 0, z: 24.0 }, 1.6, 1.0),
            false,
            'brow ridge and micro-dimple must receive 0 supports when supportAllMinimaIslands is disabled',
        );

        // With supportAllIslands: true, trivial ledges DO receive supports
        resetStore();
        resetKickstandsInState();
        const planAll = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, supportAllIslands: true },
            undefined,
            mesh,
        );
        assert.ok(planAll, 'supportAllIslands plan should be created');
        const tipsAll = collectAllTips(planAll.support);
        assert.equal(
            hasTipNear(tipsAll, { x: 7.40, y: 0, z: 24.0 }, 2.0, 1.2)
            || hasTipNear(tipsAll, { x: 0, y: -7.65, z: 10.25 }, 2.5, 1.2),
            true,
            'supportAllIslands: true must support trivial ledges',
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O6.1: 0° flat brow shelf, composite overhang wall-backed tail, and non-detached voxelOnly fringe get 0 supports at default s=0.30', () => {
    resetStore();
    resetKickstandsInState();
    const modelId = 'o6-1-composite-ledge';

    // Grounded solid cylinder (R = 7.0 mm, z in [0, 26]):
    //  (a) 0° flat brow shelf at +X (0°, ±18°), z in [20, 22], r = 7.36 (0.36 mm standoff)
    //  (b) Composite overhang strip at +Y (+90°), z in [12, 14]:
    //      - wall-backed rim along θ ∈ [40°, 78°] (r = 7.35, 0.35 mm standoff)
    //      - protruding visor along θ ∈ [78°, 108°] (r = 9.20, 2.20 mm standoff)
    //  (c) Non-detached voxelOnly fringe on the 0.35 mm wall-backed rim at -Y (-90°, ±15°), z in [16, 18], r = 7.35
    const zLevels = [
        0,
        11.999, 12.0, 14.0, 14.001,
        15.999, 16.0, 18.0, 18.001,
        19.999, 20.0, 22.0, 22.001,
        26.0,
    ];
    const geom = makeManifoldBustCylinder(72, zLevels, (theta, z) => {
        const deg = (theta * 180) / Math.PI;
        const normDeg = deg > 180 ? deg - 360 : deg;
        if (z >= 20.0 && z <= 22.0 && Math.abs(normDeg) <= 18) return 7.36;
        if (z >= 12.0 && z <= 14.0 && normDeg >= 40 && normDeg <= 108) {
            return normDeg >= 78 ? 9.20 : 7.35;
        }
        if (z >= 16.0 && z <= 18.0 && Math.abs(normDeg + 90) <= 15) return 7.35;
        return 7.0;
    });
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    setModelMesh(modelId, mesh);

    // (a) 0° flat brow shelf
    const flatBrow: DetectedIsland = {
        id: 'o-flat-brow',
        source: 'overhang',
        contact: new THREE.Vector3(7.25, 0, 20.0),
        baseZ: 20.0,
        maxZ: 20.0,
        areaMm2: 1.6,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        maxCantileverStandoffMm: 0.36,
        coreBackedFraction: 0.96,
        contactVoxels: footprintFromPoints([
            { x: 7.20, y: -1.0, z: 20.0 },
            { x: 7.25, y: 0, z: 20.0 },
            { x: 7.20, y: 1.0, z: 20.0 },
        ]),
    };

    // (b) Composite overhang strip: 0.35 mm wall-backed rim (θ ∈ [42°, 74°]) + 2.2 mm visor (θ ∈ [80°, 106°])
    const compPts: Array<{ x: number; y: number; z: number }> = [];
    for (let deg = 42; deg <= 74; deg += 4) {
        const rad = (deg * Math.PI) / 180;
        for (const r of [7.15, 7.30]) {
            compPts.push({ x: r * Math.cos(rad), y: r * Math.sin(rad), z: 12.0 });
        }
    }
    for (let deg = 80; deg <= 106; deg += 4) {
        const rad = (deg * Math.PI) / 180;
        for (let r = 7.25; r <= 9.05; r += 0.30) {
            compPts.push({ x: r * Math.cos(rad), y: r * Math.sin(rad), z: 12.0 });
        }
    }
    const compositeStrip: DetectedIsland = {
        id: 'o-composite',
        source: 'overhang',
        contact: new THREE.Vector3(0, 8.6, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 9.0,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        maxCantileverStandoffMm: 2.2,
        coreBackedFraction: 0.70,
        contactVoxels: footprintFromPoints(compPts),
    };

    // (c) Non-detached voxelOnly fringe on 0.35 mm wall-backed rim at -Y
    const voxelFringe: DetectedIsland = {
        id: 'v-fringe-rim',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: false,
        startIsland: false,
        contact: new THREE.Vector3(0, -7.25, 16.0),
        baseZ: 16.0,
        maxZ: 16.0,
        areaMm2: 0.9,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([
            { x: -0.6, y: -7.25, z: 16.0 },
            { x: 0.0, y: -7.25, z: 16.0 },
            { x: 0.6, y: -7.25, z: 16.0 },
        ]),
    };

    try {
        const plan = computeAutoSupportPlan(
            [flatBrow, compositeStrip, voxelFringe],
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan, 'O6.1 plan should be created');
        const tips = collectAllTips(plan.support);

        // (a) 0° flat brow shelf gets 0 supports
        assert.equal(
            hasTipNear(tips, { x: 7.25, y: 0, z: 20.0 }, 1.6, 1.0),
            false,
            '0° flat brow shelf (standoff 0.36 mm, coreBacked 0.96) must receive 0 supports',
        );

        // (b) Composite strip: supports ONLY on 2.2 mm protrusion, 0 on 0.35 mm wall-backed tail
        const visorTips = tips.filter(
            (t) => Math.abs(t.z - 12.0) <= 1.0 && Math.hypot(t.x, t.y) >= 7.6 && t.y > 0,
        );
        assert.ok(visorTips.length >= 1, '2.2 mm protruding visor of composite strip must receive >= 1 support');

        const tailTips = tips.filter((t) => {
            if (Math.abs(t.z - 12.0) > 1.0) return false;
            const deg = (Math.atan2(t.y, t.x) * 180) / Math.PI;
            return deg >= 38 && deg <= 75;
        });
        assert.equal(
            tailTips.length,
            0,
            `0.35 mm wall-backed tail of composite strip must receive 0 supports, got ${tailTips.length}`,
        );

        // (c) Non-detached voxelOnly fringe on 0.35 mm wall-backed rim gets 0 supports
        assert.equal(
            hasTipNear(tips, { x: 0, y: -7.25, z: 16.0 }, 1.6, 1.0),
            false,
            'non-detached voxelOnly fringe on 0.35 mm wall-backed rim must receive 0 supports',
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});
