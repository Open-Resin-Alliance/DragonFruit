import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import {
    analyzeUngroundedComponentColumns,
    computeGrowthProtected,
    extractRepresentativeLayers,
    type RepresentativeLayerProfile,
    type StefanPressureField,
} from '../tractionOptimization';
import { baseOverhangWindowMm } from '../gridPlacement';
import { replaceConsolidatedLedgerHost } from '../autoPlace';
import type { CandidatePoint, ForestLedgerEntry } from '../types';

function makeBox(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    minZ: number,
    maxZ: number,
): THREE.BufferGeometry {
    const g = new THREE.BoxGeometry(maxX - minX, maxY - minY, maxZ - minZ).toNonIndexed();
    g.deleteAttribute('uv');
    g.translate((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    g.computeVertexNormals();
    return g;
}

function makeFrustumBox(
    cx0: number, cy0: number, hx0: number, hy0: number, z0: number,
    cx1: number, cy1: number, hx1: number, hy1: number, z1: number,
): THREE.BufferGeometry {
    const b = [
        [cx0 - hx0, cy0 - hy0, z0],
        [cx0 + hx0, cy0 - hy0, z0],
        [cx0 + hx0, cy0 + hy0, z0],
        [cx0 - hx0, cy0 + hy0, z0],
    ];
    const t = [
        [cx1 - hx1, cy1 - hy1, z1],
        [cx1 + hx1, cy1 - hy1, z1],
        [cx1 + hx1, cy1 + hy1, z1],
        [cx1 - hx1, cy1 + hy1, z1],
    ];
    const pos: number[] = [];
    const tri = (p: number[], q: number[], r: number[]) => {
        pos.push(p[0], p[1], p[2], q[0], q[1], q[2], r[0], r[1], r[2]);
    };
    // Bottom (-Z)
    tri(b[0], b[2], b[1]);
    tri(b[0], b[3], b[2]);
    // Top (+Z)
    tri(t[0], t[1], t[2]);
    tri(t[0], t[2], t[3]);
    // 4 sides
    for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4;
        tri(b[i], b[j], t[j]);
        tri(b[i], t[j], t[i]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return g;
}

function makeHollowAnnularTube(
    cx: number,
    cy: number,
    rInner: number,
    rOuter: number,
    z0: number,
    z1: number,
    segments = 48,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const tri = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        cxp: number, cyp: number, czp: number,
    ) => {
        pos.push(ax, ay, az, bx, by, bz, cxp, cyp, czp);
    };
    for (let i = 0; i < segments; i++) {
        const a0 = (i / segments) * Math.PI * 2;
        const a1 = ((i + 1) / segments) * Math.PI * 2;
        const ox0 = cx + rOuter * Math.cos(a0);
        const oy0 = cy + rOuter * Math.sin(a0);
        const ox1 = cx + rOuter * Math.cos(a1);
        const oy1 = cy + rOuter * Math.sin(a1);
        const ix0 = cx + rInner * Math.cos(a0);
        const iy0 = cy + rInner * Math.sin(a0);
        const ix1 = cx + rInner * Math.cos(a1);
        const iy1 = cy + rInner * Math.sin(a1);

        // Outer wall (outward normal)
        tri(ox0, oy0, z0, ox1, oy1, z0, ox1, oy1, z1);
        tri(ox0, oy0, z0, ox1, oy1, z1, ox0, oy0, z1);
        // Inner wall (inward normal)
        tri(ix0, iy0, z0, ix1, iy1, z1, ix1, iy1, z0);
        tri(ix0, iy0, z0, ix0, iy0, z1, ix1, iy1, z1);
        // Bottom cap (-Z)
        tri(ox0, oy0, z0, ix1, iy1, z0, ox1, oy1, z0);
        tri(ox0, oy0, z0, ix0, iy0, z0, ix1, iy1, z0);
        // Top cap (+Z)
        tri(ox0, oy0, z1, ox1, oy1, z1, ix1, iy1, z1);
        tri(ox0, oy0, z1, ix1, iy1, z1, ix0, iy0, z1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return g;
}

function makeRectIsland(
    id: string,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    baseZ: number,
    maxZ = baseZ,
    angleDeg = 0,
): DetectedIsland {
    const pts: Array<{ x: number; y: number; z: number }> = [];
    for (let x = minX; x <= maxX; x += 0.25) {
        for (let y = minY; y <= maxY; y += 0.25) {
            pts.push({ x, y, z: baseZ });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3((minX + maxX) * 0.5, (minY + maxY) * 0.5, baseZ),
        baseZ,
        maxZ,
        areaMm2: (maxX - minX) * (maxY - minY),
        overhangAngleDeg: angleDeg,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(pts),
    };
}

function makeFixtureAMesh(zOffset: number): THREE.Mesh {
    // 75 mm scale statue:
    // - Grounded left leg: z = [0, 45], 8 x 8 mm = 64 mm²
    // - Raised right stepped heel: 5.5 x 2.8 mm @ z = [18, 21.5]
    // - Arch: bridges heel & forefoot @ z = [20.5, 22.5]
    // - Forefoot: 6.5 x 3.0 mm @ z = [19.8, 22.5]
    // - Angled calf/thigh: z = [20.5, 45], expanding to ~58 mm² @ z = 42
    // - Torso: 28 x 14 mm = 392 mm² @ z = [45, 75]
    const parts = [
        makeBox(-14, -6, -4, 4, 0 + zOffset, 45 + zOffset),
        makeBox(8, 13.5, -5.5, -2.7, 18 + zOffset, 21.5 + zOffset),
        makeBox(8.5, 13.5, -3.0, 2.0, 20.5 + zOffset, 22.5 + zOffset),
        makeBox(8, 14.5, 1.5, 4.5, 19.8 + zOffset, 22.5 + zOffset),
        makeFrustumBox(
            11.0, -0.5, 2.2, 3.0, 20.5 + zOffset,
            10.2, 0.0, 3.9, 3.9, 45 + zOffset,
        ),
        makeBox(-14, 14, -7, 7, 45 + zOffset, 75 + zOffset),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

for (const zOffset of [0, 5]) {
    test(`EF-C1 Fixture A (minZ=${zOffset}mm): tracks stepped raised leg column and guarantees pre-merge peak layer`, () => {
        const mesh = makeFixtureAMesh(zOffset);
        const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });

        const heel = makeRectIsland('o-heel', 8, 13.5, -5.5, -2.7, 18 + zOffset, 18 + zOffset, 0);
        const forefoot = makeRectIsland('o-forefoot', 8, 14.5, 1.5, 4.5, 19.8 + zOffset, 21.1 + zOffset, 12);
        const { columns, padByIslandId } = analyzeUngroundedComponentColumns(
            profile,
            [heel, forefoot],
            {
                modelMinZ: zOffset,
                baseWindowMm: baseOverhangWindowMm(75),
                modelHeightMm: 75,
            },
        );

        assert.equal(columns.length, 1, `expected 1 ungrounded column, got ${columns.length}`);
        const col = columns[0];
        assert.ok(
            Math.abs(col.zBirthMm - (18 + zOffset)) <= 0.65,
            `zBirthMm=${col.zBirthMm.toFixed(2)} should be near ${18 + zOffset}`,
        );
        assert.ok(
            Math.abs(col.zMergeMm - (45 + zOffset)) <= 0.85,
            `zMergeMm=${col.zMergeMm.toFixed(2)} should be near ${45 + zOffset}`,
        );
        assert.ok(
            col.peakPreMergeAreaMm2 >= 50,
            `peakPreMergeAreaMm2=${col.peakPreMergeAreaMm2.toFixed(1)} should be >= 50 mm²`,
        );

        const heelPad = padByIslandId.get('o-heel');
        const forefootPad = padByIslandId.get('o-forefoot');
        assert.ok(heelPad, 'o-heel matched to raised leg column');
        assert.ok(forefootPad, 'o-forefoot matched to raised leg column');
        assert.equal(heelPad.columnId, col.id);
        assert.equal(forefootPad.columnId, col.id);
        assert.ok(
            Math.abs(heelPad.padAreaShare + forefootPad.padAreaShare - 1.0) < 1e-6,
            `padAreaShare should sum to 1 (got ${heelPad.padAreaShare + forefootPad.padAreaShare})`,
        );

        const preMergeLayer = profile.layers.find(
            (l) => l.zMm >= 38 + zOffset && l.zMm <= 44.95 + zOffset,
        );
        assert.ok(
            preMergeLayer,
            `profile.layers must contain a pre-merge peak layer in [${38 + zOffset}, ${44.95 + zOffset}] (got z=${profile.layers.map((l) => l.zMm.toFixed(1)).join(',')})`,
        );
    });
}

test('EF-C1 Fixture B: 150mm hollowed statue leg (t=2.0mm annular wall) tracks as 1 connected column without fragmentation', () => {
    const parts = [
        // Grounded left leg: z = [0, 90]
        makeBox(-32, -18, -7, 7, 0, 90),
        // Raised right hollowed leg: R_outer=14, R_inner=12 (t=2.0mm), z = [30, 90]
        makeHollowAnnularTube(24, 0, 12, 14, 30, 90, 48),
        // Torso: z = [90, 150]
        makeBox(-36, 40, -16, 16, 90, 150),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    const { columns } = analyzeUngroundedComponentColumns(profile, [], {
        modelMinZ: 0,
        baseWindowMm: baseOverhangWindowMm(150),
        modelHeightMm: 150,
    });

    assert.equal(columns.length, 1, `hollowed annular leg must track as 1 column, got ${columns.length}`);
    assert.ok(Math.abs(columns[0].zBirthMm - 30) <= 0.8, `zBirthMm=${columns[0].zBirthMm.toFixed(2)} near 30`);
    assert.ok(Math.abs(columns[0].zMergeMm - 90) <= 1.0, `zMergeMm=${columns[0].zMergeMm.toFixed(2)} near 90`);
    assert.ok(columns[0].peakPreMergeAreaMm2 >= 120, `annular area ~163 mm² (got ${columns[0].peakPreMergeAreaMm2.toFixed(1)})`);
});

test('EF-C1 Fixture C (negative control): outward arm + 2.5mm drooping elbow produces 0 column-base pads', () => {
    const parts = [
        // Grounded torso: z = [0, 70]
        makeBox(-12, 12, -8, 8, 0, 70),
        // Outward horizontal arm splitting from torso: z = [45, 52]
        makeBox(12, 34, -3, 3, 45, 52),
        // Shallow 2.5mm drooping elbow/hand (14 mm²): z = [42.5, 45]
        makeBox(24, 31, -1, 1, 42.5, 45.0),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    const elbowIsland = makeRectIsland('o-elbow', 24, 31, -1, 1, 42.5, 42.5, 0);
    const { columns, padByIslandId } = analyzeUngroundedComponentColumns(profile, [elbowIsland], {
        modelMinZ: 0,
        baseWindowMm: baseOverhangWindowMm(70),
        modelHeightMm: 70,
    });

    assert.equal(columns.length, 0, `expected 0 qualifying columns for shallow 2.5mm dip, got ${columns.length}`);
    assert.equal(padByIslandId.size, 0, 'negative control must match 0 column-base pads');
});

test('EF-C1 Fixture D: consolidation replaces host entry in forestLedger in-place without double-counting', () => {
    const ledger: ForestLedgerEntry[] = [
        {
            displayId: 'grid-o1-0',
            kind: 'stick',
            entityId: 'stick-1',
            islandId: 'o1',
            areaMm2: 15,
            zHeight: 18,
            preset: 'structure',
            bandShaftMm: 1.1,
        },
        {
            displayId: 'grid-o1-1',
            kind: 'stick',
            entityId: 'stick-2',
            islandId: 'o1',
            areaMm2: 15,
            zHeight: 18,
            preset: 'structure',
            bandShaftMm: 1.1,
        },
        {
            displayId: 'grid-o1-2',
            kind: 'stick',
            entityId: 'stick-3',
            islandId: 'o1',
            areaMm2: 15,
            zHeight: 18,
            preset: 'structure',
            bandShaftMm: 1.1,
        },
    ];

    assert.equal(replaceConsolidatedLedgerHost(ledger, 'stick-1', 'branch', 'branch-101'), true);
    assert.equal(replaceConsolidatedLedgerHost(ledger, 'stick-2', 'leaf', 'leaf-202'), true);
    assert.equal(replaceConsolidatedLedgerHost(ledger, 'missing-id', 'leaf', 'leaf-999'), false);

    assert.equal(ledger.length, 3, 'in-place replacement must not grow forestLedger');
    const o1Count = ledger.filter((e) => e.islandId === 'o1').length;
    assert.equal(o1Count, 3, 'region count stays exact (3) without double-counting converted trunks');
    assert.equal(ledger.some((e) => e.entityId === 'stick-1' || e.entityId === 'stick-2'), false);
    assert.deepEqual(
        ledger.map((e) => [e.entityId, e.kind, e.islandId]),
        [
            ['branch-101', 'branch', 'o1'],
            ['leaf-202', 'leaf', 'o1'],
            ['stick-3', 'stick', 'o1'],
        ],
    );
});

test('EF-C1: per-component positive growth detects elevated sole birth even under tapering grounded cloak', () => {
    // Grounded tapering cloak: tapers strongly from 24x24 (576 mm²) at z=0 down to 10x10 (100 mm²) at z=45
    // Raised shoe/leg: born at z=18 (5x5 = 25 mm²), climbs to z=45 and merges into torso
    const parts = [
        makeFrustumBox(-16, 0, 12, 12, 0, -16, 0, 5, 5, 45),
        makeBox(10, 15, -2.5, 2.5, 18, 45),
        makeBox(-21, 16, -8, 8, 45, 65),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.20 });
    assert.ok(profile.ungroundedColumns && profile.ungroundedColumns.length === 1, 'raised leg tracked');
    const soleGrowth = (profile.growth ?? []).find((g) => Math.abs(g.zMm - 18) <= 0.8 && g.addedAreaMm2 >= 15);
    assert.ok(soleGrowth, 'per-component positive growth records sole birth despite tapering cloak');

    const soleCandidate: CandidatePoint = {
        id: 'grid-o-sole-0',
        tipPos: { x: 12.5, y: 0, z: 18 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 25,
        zHeight: 18,
        priority: 0.5,
        gridPoint: true,
    };
    const protectedSet = computeGrowthProtected(profile, [soleCandidate], []);
    assert.ok(protectedSet.has(soleCandidate), 'computeGrowthProtected uses ungroundedColumns zBirthMm');
});

test('EF-C1: analyzeUngroundedComponentColumns fallback works on synthetic hand-built profile without ungroundedColumns', () => {
    const makeField = (rects: Array<[number, number, number, number]>): StefanPressureField => {
        const minX = -20;
        const minY = -10;
        const cellMm = 1.0;
        const nx = 40;
        const ny = 20;
        const pressure = new Float32Array(nx * ny);
        let solid = 0;
        for (let j = 0; j < ny; j++) {
            const y = minY + (j + 0.5) * cellMm;
            for (let i = 0; i < nx; i++) {
                const x = minX + (i + 0.5) * cellMm;
                if (rects.some(([x0, x1, y0, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) {
                    pressure[j * nx + i] = 1.0;
                    solid++;
                }
            }
        }
        return {
            minX, minY, cellMm, nx, ny, pressure,
            peakPressureMm2: 1, meanPressureMm2: 1,
            integratedForceMm4: solid, maskAreaMm2: solid,
        };
    };

    const syntheticProfile: RepresentativeLayerProfile = {
        peakAreaMm2: 400,
        sampledPlaneCount: 5,
        layers: [
            { zMm: 0.2, areaMm2: 64, areaJumpRatio: 1, clusterSpanCount: 1, stefanField: makeField([[-14, -6, -4, 4]]) },
            { zMm: 18.0, areaMm2: 88, areaJumpRatio: 1.37, clusterSpanCount: 1, stefanField: makeField([[-14, -6, -4, 4], [8, 14, -2, 2]]) },
            { zMm: 30.0, areaMm2: 100, areaJumpRatio: 1.14, clusterSpanCount: 1, stefanField: makeField([[-14, -6, -4, 4], [8, 14, -3, 3]]) },
            { zMm: 45.0, areaMm2: 400, areaJumpRatio: 4.0, clusterSpanCount: 1, stefanField: makeField([[-14, 14, -7, 7]]) },
        ],
    };

    const sole = makeRectIsland('o-synth-sole', 8, 14, -2, 2, 18.0, 18.0, 0);
    const { columns, padByIslandId } = analyzeUngroundedComponentColumns(
        syntheticProfile,
        [sole],
        { modelMinZ: 0, baseWindowMm: 3.0, modelHeightMm: 60 },
    );
    assert.equal(columns.length, 1);
    assert.equal(columns[0].zBirthMm, 18.0);
    assert.equal(columns[0].zMergeMm, 45.0);
    assert.ok(padByIslandId.has('o-synth-sole'));
});
