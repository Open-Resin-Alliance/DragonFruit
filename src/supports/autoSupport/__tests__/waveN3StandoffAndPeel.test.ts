import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { initializeBVH } from '../../../utils/bvh';
import { indexedPositionOnly } from '@/utils/__tests__/helpers/indexedGeometryFixtures';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { createDefaultAutoSupportSettings } from '../settings';
import type { CandidatePoint } from '../types';
import {
    generateCandidates,
    measureCandidateCantileverStandoffMm,
} from '../candidateGeneration';
import {
    computeDownwardLoadProtected,
    sampleStefanPressure,
    type RepresentativeLayerProfile,
    type StefanPressureField,
} from '../tractionOptimization';
import { computeForceBudget } from '../forceBudget';
import { countIslandContacts } from '../startIslands';

initializeBVH();

function makeBoxGeometry(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    minZ: number,
    maxZ: number,
): THREE.BufferGeometry {
    const geom = new THREE.BoxGeometry(maxX - minX, maxY - minY, maxZ - minZ);
    geom.deleteAttribute('uv');
    geom.translate((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    geom.computeVertexNormals();
    return geom;
}

function makeManifoldBustCylinder(
    baseRadius: number,
    height: number,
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

    // Build side walls between consecutive z levels (including stepped shelves when z repeats).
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

    // Bottom cap at z = 0 (normal -Z)
    const bot = rings[0];
    for (let i = 0; i < radialSegments; i++) {
        const ni = (i + 1) % radialSegments;
        const [x0, y0] = bot.pts[i];
        const [x1, y1] = bot.pts[ni];
        pushTri(0, 0, bot.z, x1, y1, bot.z, x0, y0, bot.z);
    }

    // Top cap at z = height (normal +Z)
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
    void baseRadius;
    void height;
    return geom;
}

function makeMesh(parts: THREE.BufferGeometry[]): THREE.Mesh {
    const normalized = parts.map(indexedPositionOnly);
    const merged = normalized.length === 1 ? normalized[0] : mergeGeometries(normalized, false);
    assert.ok(merged, 'merged geometry should be created');
    (merged as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeField(
    nx: number,
    ny: number,
    cellMm: number,
    minX: number,
    minY: number,
    fillFn: (i: number, j: number) => number,
    coreGroundedMask?: Uint8Array,
): StefanPressureField {
    const pressure = new Float32Array(nx * ny);
    let sumP = 0;
    let peakP = 0;
    let solidCount = 0;
    for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
            const p = fillFn(i, j);
            pressure[j * nx + i] = p;
            if (p > 0) {
                sumP += p;
                if (p > peakP) peakP = p;
                solidCount++;
            }
        }
    }
    const h2 = cellMm * cellMm;
    return {
        minX,
        minY,
        cellMm,
        nx,
        ny,
        pressure,
        peakPressureMm2: peakP,
        meanPressureMm2: solidCount > 0 ? sumP / solidCount : 0,
        integratedForceMm4: sumP * h2,
        maskAreaMm2: solidCount * h2,
        ...(coreGroundedMask ? { coreGroundedMask } : {}),
    };
}

function makeCand(id: string, x: number, y: number, z: number): CandidatePoint {
    return {
        id,
        tipPos: { x, y, z },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm1',
        source: 'overhang',
        islandAreaMm2: 1.0,
        zHeight: z,
        priority: 0.5,
    };
}

// ---------------------------------------------------------------------------
// K10a: sampleStefanPressure tight bbox rim + interior air hole guard
// ---------------------------------------------------------------------------
test('K10a: sampleStefanPressure returns non-zero rim pressure at i=-1/nx and 0 inside interior air hole >0.85 cell from solid', () => {
    // 10x10 grid, cellMm = 1.0, minX = 0, minY = 0.
    // Solid everywhere except an interior 4x4 air hole at i in [3..6], j in [3..6].
    const field = makeField(10, 10, 1.0, 0, 0, (i, j) => {
        if (i >= 3 && i <= 6 && j >= 3 && j <= 6) return 0;
        return 4.0;
    });

    // Contact slightly outside minX (i = -1, within 0.5 cell of solid cell i=0 center at x=0.5).
    const rimLeft = sampleStefanPressure(field, -0.01, 1.5);
    assert.ok(rimLeft > 0, `expected non-zero rim pressure at x=-0.01 (i=-1), got ${rimLeft}`);

    // Contact slightly outside maxX (i = nx, within 0.5 cell of solid cell i=9 center at x=9.5).
    const rimRight = sampleStefanPressure(field, 10.01, 1.5);
    assert.ok(rimRight > 0, `expected non-zero rim pressure at x=10.01 (i=nx), got ${rimRight}`);

    // Center of interior air hole at (5.0, 5.0): distance to nearest solid cell center (2.5 or 7.5) is >= 2.5 cells > 0.85 cell.
    const holeCenter = sampleStefanPressure(field, 5.0, 5.0);
    assert.equal(holeCenter, 0, `expected 0 in interior air hole center, got ${holeCenter}`);

    // Point inside interior hole just > 0.85 cell from solid edge:
    // Cell (3,3) has center (3.5, 3.5); nearest solid cell center is (2.5, 3.5) at dist = 1.0 cell > 0.85 cell.
    const holeNearEdge = sampleStefanPressure(field, 3.5, 3.5);
    assert.equal(holeNearEdge, 0, `expected 0 in air hole >0.85 cell from solid, got ${holeNearEdge}`);
});

// ---------------------------------------------------------------------------
// K10b: computeDownwardLoadProtected disconnected towers & grounded core exclusion
// ---------------------------------------------------------------------------
test('K10b: computeDownwardLoadProtected budgets disconnected twin towers separately and excludes grounded core demand', () => {
    // Two disconnected 6x6 towers separated by empty air (cellMm = 1.0):
    // Tower A: i in [1..6], j in [1..6] (area = 36 mm²)
    // Tower B: i in [13..18], j in [1..6] (area = 36 mm²)
    const field = makeField(20, 8, 1.0, 0, 0, (i, j) => {
        const inA = i >= 1 && i <= 6 && j >= 1 && j <= 6;
        const inB = i >= 13 && i <= 18 && j >= 1 && j <= 6;
        return inA || inB ? 5.0 : 0;
    });
    const profile: RepresentativeLayerProfile = {
        layers: [{
            zMm: 20,
            areaMm2: 72,
            areaJumpRatio: 1,
            clusterSpanCount: 1,
            stefanField: field,
        }],
        peakAreaMm2: 72,
        sampledPlaneCount: 1,
    };

    // Tower A has 1 support (under-supported -> should be load-protected).
    // Tower B has 10 supports (heavily over-supported -> should NOT be load-protected,
    // and its surplus must NOT unprotect Tower A).
    const candA = makeCand('towerA-0', 3.5, 3.5, 10);
    const candsB = Array.from({ length: 10 }, (_, k) =>
        makeCand(`towerB-${k}`, 13.5 + (k % 5), 2.0 + Math.floor(k / 5) * 2.0, 10),
    );
    const protectedSet = computeDownwardLoadProtected(profile, [candA, ...candsB], 10);
    assert.equal(protectedSet.has(candA), true, 'under-supported Tower A candidate must be protected');
    for (const cb of candsB) {
        assert.equal(protectedSet.has(cb), false, `well-supported Tower B candidate ${cb.id} must not be protected`);
    }

    // Grounded core exclusion: if all cells of Tower A are marked coreGroundedMask = 1,
    // its grounded solid core demand must NOT load-protect lateral rim ledges.
    const groundedMask = new Uint8Array(20 * 8);
    for (let j = 1; j <= 6; j++) {
        for (let i = 1; i <= 6; i++) {
            groundedMask[j * 20 + i] = 1;
        }
    }
    const groundedField = makeField(20, 8, 1.0, 0, 0, (i, j) => {
        const inA = i >= 1 && i <= 6 && j >= 1 && j <= 6;
        return inA ? 5.0 : 0;
    }, groundedMask);
    const groundedProfile: RepresentativeLayerProfile = {
        layers: [{
            zMm: 20,
            areaMm2: 36,
            areaJumpRatio: 1,
            clusterSpanCount: 1,
            stefanField: groundedField,
        }],
        peakAreaMm2: 36,
        sampledPlaneCount: 1,
    };
    const rimLedge = makeCand('rim-ledge', 7.2, 3.5, 15);
    const protectedGrounded = computeDownwardLoadProtected(groundedProfile, [rimLedge], 10);
    assert.equal(
        protectedGrounded.has(rimLedge),
        false,
        'plate-grounded solid core must not load-protect lateral rim ledge',
    );
});

// ---------------------------------------------------------------------------
// Force budget: excludes plate-grounded solid core cells
// ---------------------------------------------------------------------------
test('computeForceBudget excludes plate-grounded solid core cells from cell-to-tip peel attribution', () => {
    // 10x10 solid cross-section where all cells are plate-grounded (coreGroundedMask = 1).
    const groundedMask = new Uint8Array(10 * 10);
    groundedMask.fill(1);
    const field = makeField(10, 10, 1.0, 0, 0, () => 6.0, groundedMask);
    const profile: RepresentativeLayerProfile = {
        layers: [{
            zMm: 25,
            areaMm2: 100,
            areaJumpRatio: 1,
            clusterSpanCount: 1,
            stefanField: field,
        }],
        peakAreaMm2: 100,
        sampledPlaneCount: 1,
    };

    const report = computeForceBudget({
        tips: [{ entityId: 'tip-1', pos: { x: 5, y: 5, z: 10 }, contactDiameterMm: 0.28 }],
        profile,
        islands: [],
    });

    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].demandN, 0, 'grounded core cells must not attribute peel demand to tip');
    assert.equal(report.overloadedTips, 0);
});

// ---------------------------------------------------------------------------
// S-B2: startIslands countIslandContacts causal Z bounds
// ---------------------------------------------------------------------------
test('S-B2: countIslandContacts rejects tip.z = baseZ + 2.0 on overhang and tip.z = baseZ - 5.0 on voxel', () => {
    const overhangIsland: DetectedIsland = {
        id: 'o-sb2',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 10),
        baseZ: 10,
        maxZ: 10,
        areaMm2: 4.0,
        contactVoxels: footprintFromPoints([
            { x: 0, y: 0, z: 10 },
            { x: 0.25, y: 0, z: 10 },
            { x: 0, y: 0.25, z: 10 },
        ]),
    };
    const aboveTip = [{ x: 0, y: 0, z: 12.0 }];
    assert.equal(
        countIslandContacts(overhangIsland, aboveTip, 1.5),
        0,
        'overhang must reject tip.z = baseZ + 2.0 mm',
    );

    const voxelIsland: DetectedIsland = {
        id: 'v-sb2',
        source: 'voxel',
        contact: new THREE.Vector3(0, 0, 20),
        baseZ: 20,
        maxZ: 20,
        areaMm2: 2.0,
        contactVoxels: footprintFromPoints([
            { x: 0, y: 0, z: 20 },
            { x: 0.25, y: 0, z: 20 },
        ]),
    };
    const farBelowTip = [{ x: 0, y: 0, z: 15.0 }];
    assert.equal(
        countIslandContacts(voxelIsland, farBelowTip, 1.5),
        0,
        'voxel island must reject tip.z = baseZ - 5.0 mm',
    );
});

// ---------------------------------------------------------------------------
// Cured-core standoff in candidateGeneration
// ---------------------------------------------------------------------------
test('cured-core standoff suppresses 0.55 mm wall-backed brow ledge while keeping 2.4 mm chin, 0.25 mm thin cape hem, and 3.5x4.0 mm visor bridge', () => {
    // Watertight manifold grounded Ø14 mm cylinder (radius 7 mm, z in [0, 30]) with:
    // 1. Brow ledge: protrudes 0.55 mm in +X at z in [20, 22], |angle| <= 22°
    // 2. Chin cantilever: protrudes 2.4 mm in -X at z in [12, 14], |angle - π| <= 20°
    // 3. Visor bridge: protrudes 4.0 mm in +Y at z in [24, 26], |angle - π/2| <= 16°
    // 4. Separate thin 0.25 mm vertical cape hem at x in [12.0, 12.25], y in [-4, 4], z in [8, 20]
    const zLevels = [0, 11.999, 12.0, 14.0, 14.001, 19.999, 20.0, 22.0, 22.001, 23.999, 24.0, 26.0, 26.001, 30.0];
    const bust = makeManifoldBustCylinder(7.0, 30.0, 72, zLevels, (theta, z) => {
        const deg = (theta * 180) / Math.PI;
        const normDeg = deg > 180 ? deg - 360 : deg;
        if (z >= 20.0 && z <= 22.0 && Math.abs(normDeg) <= 22) return 7.55;
        if (z >= 12.0 && z <= 14.0 && Math.abs(Math.abs(normDeg) - 180) <= 20) return 9.40;
        if (z >= 24.0 && z <= 26.0 && Math.abs(normDeg - 90) <= 16) return 11.0;
        return 7.0;
    });
    const mesh = makeMesh([
        bust,
        makeBoxGeometry(12.0, 12.25, -4.0, 4.0, 8.0, 20.0),
    ]);

    try {
        const browStandoff = measureCandidateCantileverStandoffMm(
            { x: 7.45, y: 0, z: 20.0 },
            { x: 0.2, y: 0, z: -0.98 },
            mesh,
        );
        const chinStandoff = measureCandidateCantileverStandoffMm(
            { x: -9.2, y: 0, z: 12.0 },
            { x: -0.2, y: 0, z: -0.98 },
            mesh,
        );
        const capeStandoff = measureCandidateCantileverStandoffMm(
            { x: 12.125, y: 0, z: 8.0 },
            { x: 0, y: 0, z: -1 },
            mesh,
        );
        const visorStandoff = measureCandidateCantileverStandoffMm(
            { x: 0, y: 9.8, z: 24.0 },
            { x: 0, y: 0.2, z: -0.98 },
            mesh,
        );

        assert.ok(browStandoff <= 0.65, `brow standoff should be small wall-backed (~0.55 mm), got ${browStandoff}`);
        assert.ok(chinStandoff > 1.0, `chin cantilever standoff should be > 1.0 mm, got ${chinStandoff}`);
        assert.equal(capeStandoff, Infinity, `thin 0.25 mm cape hem has no >=0.50mm solid core, expected Infinity, got ${capeStandoff}`);
        assert.ok(visorStandoff > 1.0, `visor bridge mid-span standoff should be > 1.0 mm, got ${visorStandoff}`);

        const browIsland: DetectedIsland = {
            id: 'o-brow',
            source: 'overhang',
            contact: new THREE.Vector3(7.45, 0, 20.0),
            baseZ: 20.0,
            maxZ: 20.0,
            areaMm2: 2.75,
            overhangAngleDeg: 25,
            surfaceNormal: { x: 0.42, y: 0, z: -0.91 },
            prominenceMm: 0.05,
            contactVoxels: footprintFromPoints([
                { x: 7.2, y: 0, z: 20.0 },
                { x: 7.45, y: 0, z: 20.0 },
            ]),
        };
        const chinIsland: DetectedIsland = {
            id: 'o-chin',
            source: 'overhang',
            contact: new THREE.Vector3(-9.2, 0, 12.0),
            baseZ: 12.0,
            maxZ: 12.0,
            areaMm2: 9.6,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            prominenceMm: 0.05,
            contactVoxels: footprintFromPoints([
                { x: -7.5, y: 0, z: 12.0 },
                { x: -8.5, y: 0, z: 12.0 },
                { x: -9.2, y: 0, z: 12.0 },
            ]),
        };
        const capeIsland: DetectedIsland = {
            id: 'o-cape',
            source: 'overhang',
            contact: new THREE.Vector3(12.125, 0, 8.0),
            baseZ: 8.0,
            maxZ: 8.0,
            areaMm2: 2.0,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            prominenceMm: 0.05,
            contactVoxels: footprintFromPoints([
                { x: 12.125, y: -1, z: 8.0 },
                { x: 12.125, y: 0, z: 8.0 },
                { x: 12.125, y: 1, z: 8.0 },
            ]),
        };
        const visorIsland: DetectedIsland = {
            id: 'o-visor',
            source: 'overhang',
            contact: new THREE.Vector3(0, 9.8, 24.0),
            baseZ: 24.0,
            maxZ: 24.0,
            areaMm2: 14.0,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            prominenceMm: 0.05,
            contactVoxels: footprintFromPoints([
                { x: 0, y: 7.5, z: 24.0 },
                { x: 0, y: 9.8, z: 24.0 },
            ]),
        };

        const settings = createDefaultAutoSupportSettings();
        const candidates = generateCandidates(
            [browIsland, chinIsland, capeIsland, visorIsland],
            settings,
            { mesh },
        );
        const ids = new Set(candidates.map((c) => c.islandId ?? c.id));
        assert.equal(ids.has('o-brow'), false, '0.55 mm wall-backed brow ledge must be suppressed');
        assert.equal(ids.has('o-chin'), true, '2.4 mm protruding chin cantilever must be kept');
        assert.equal(ids.has('o-cape'), true, 'thin 0.25 mm cape hem must be kept');
        assert.equal(ids.has('o-visor'), true, 'visor bridge mid-span must be kept');
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});
