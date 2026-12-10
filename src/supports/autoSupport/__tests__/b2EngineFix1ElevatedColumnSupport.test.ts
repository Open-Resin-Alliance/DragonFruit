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
import {
    baseOverhangWindowMm,
    generateGridCandidates,
    shouldUseDensityGrid,
} from '../gridPlacement';
import { replaceConsolidatedLedgerHost } from '../autoPlace';
import { createDefaultAutoSupportSettings } from '../settings';
import { computeRegionDensityBudget } from '../zDensityBudget';
import {
    computeForceBudget,
    computeForceBudgetFromGraph,
    selectForceBudgetLayers,
} from '../forceBudget';
import {
    computeCuredDeadWeightN,
    computeLayerPeelForceAndCop,
    solveSupportFrameStress,
    type SupportGraph,
} from '../supportGraphStress';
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

function makeRectPadIsland(
    id: string,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    baseZ: number,
    maxZ = baseZ,
    angleDeg = 0,
): DetectedIsland {
    const base = makeRectIsland(id, minX, maxX, minY, maxY, baseZ, maxZ, angleDeg);
    return {
        ...base,
        perimeterLoops: [[
            [minX, minY, baseZ],
            [maxX, minY, baseZ],
            [maxX, maxY, baseZ],
            [minX, maxY, baseZ],
        ]],
    };
}

for (const presetCase of [
    { name: 'Old_Light_All_Minima', gridAreaThresholdMm2: 25, areaPerSupportMm2: 16 },
    { name: 'Light', gridAreaThresholdMm2: 6, areaPerSupportMm2: 16 },
]) {
    test(`EF-C2 (${presetCase.name}): 75mm stepped heel + forefoot get 2D anti-curl perimeter rings with columnBaseProtected`, () => {
        const mesh = makeFixtureAMesh(0);
        const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
        const heel = makeRectIsland('o-heel', 8, 13.5, -5.5, -2.7, 18, 18, 0);
        const forefoot = makeRectIsland('o-forefoot', 8, 14.5, 1.5, 4.5, 19.8, 21.1, 12);
        const baseWindowMm = baseOverhangWindowMm(75);
        const { padByIslandId } = analyzeUngroundedComponentColumns(profile, [heel, forefoot], {
            modelMinZ: 0,
            baseWindowMm,
            modelHeightMm: 75,
        });

        const settings = {
            ...createDefaultAutoSupportSettings(),
            sizingPreset: 'light' as const,
            gridAreaThresholdMm2: presetCase.gridAreaThresholdMm2,
            areaPerSupportMm2: presetCase.areaPerSupportMm2,
        };

        assert.equal(
            shouldUseDensityGrid(heel, settings, 0, baseWindowMm, padByIslandId.get('o-heel')),
            true,
            'heel pad must be rescued into density grid',
        );
        assert.equal(
            shouldUseDensityGrid(forefoot, settings, 0, baseWindowMm, padByIslandId.get('o-forefoot')),
            true,
            'forefoot pad must be rescued into density grid',
        );

        const cands = generateGridCandidates(
            [heel, forefoot],
            settings,
            undefined,
            'm',
            false,
            0,
            0,
            baseWindowMm,
            undefined,
            undefined,
            undefined,
            undefined,
            { modelHeightMm: 75 },
            padByIslandId,
        );

        const heelCands = cands.filter((c) => c.islandId === 'o-heel');
        const forefootCands = cands.filter((c) => c.islandId === 'o-forefoot');
        assert.ok(
            heelCands.length >= 4 && heelCands.length <= 9,
            `heel expected 4..9 supports, got ${heelCands.length}`,
        );
        assert.ok(
            forefootCands.length >= 4 && forefootCands.length <= 9,
            `forefoot expected 4..9 supports, got ${forefootCands.length}`,
        );
        assert.ok(
            cands.length >= 8 && cands.length <= 16,
            `total expected 8..16 supports, got ${cands.length}`,
        );

        for (const [label, list] of [['heel', heelCands], ['forefoot', forefootCands]] as const) {
            const ys = list.map((c) => c.tipPos.y);
            const ySpan = Math.max(...ys) - Math.min(...ys);
            assert.ok(ySpan >= 1.8, `${label} 2D Y-span=${ySpan.toFixed(2)}mm must be >= 1.8mm (not 1D centerline)`);
            for (const c of list) {
                assert.equal(c.columnBaseProtected, true, `${label} candidate ${c.id} must have columnBaseProtected=true`);
                assert.notEqual(c.nearBase, true, `${label} candidate ${c.id} must NOT pollute nearBase on elevated Z`);
            }
        }
    });
}

test('EF-C2: 28mm mini stepped boot pins >= 4 corners per pad, while 3.0mm² toe tip is capped to <= 3 by packingCap', () => {
    const parts = [
        // Grounded left leg: z = [0, 17]
        makeBox(-6, -2.5, -2, 2, 0, 17),
        // Raised right heel: 2.4 x 1.75 mm @ z = [6.5, 8.0]
        makeBox(2.5, 4.9, -2.2, -0.45, 6.5, 8.0),
        // Arch: z = [7.4, 8.5]
        makeBox(2.7, 4.9, -0.6, 0.7, 7.4, 8.5),
        // Forefoot: 2.8 x 1.9 mm @ z = [7.2, 8.5]
        makeBox(2.5, 5.3, 0.5, 2.4, 7.2, 8.5),
        // Calf/thigh climbing to torso: z = [7.5, 17]
        makeFrustumBox(3.8, 0.0, 1.1, 1.3, 7.5, 3.6, 0.0, 1.8, 1.8, 17),
        // Torso: z = [17, 28]
        makeBox(-6, 6, -3, 3, 17, 28),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    const heel = makeRectPadIsland('o-mini-heel', 2.5, 4.9, -2.2, -0.45, 6.5, 6.5, 0);
    const forefoot = makeRectPadIsland('o-mini-forefoot', 2.5, 5.3, 0.5, 2.4, 7.2, 7.2, 0);
    const baseWindowMm = baseOverhangWindowMm(28);
    const { padByIslandId } = analyzeUngroundedComponentColumns(profile, [heel, forefoot], {
        modelMinZ: 0,
        baseWindowMm,
        modelHeightMm: 28,
    });

    const settings = {
        ...createDefaultAutoSupportSettings(),
        sizingPreset: 'light' as const,
        gridAreaThresholdMm2: 25,
        areaPerSupportMm2: 16,
    };

    const cands = generateGridCandidates(
        [heel, forefoot],
        settings,
        undefined,
        'm',
        false,
        0,
        0,
        baseWindowMm,
        undefined,
        undefined,
        undefined,
        undefined,
        { modelHeightMm: 28 },
        padByIslandId,
    );
    const heelCands = cands.filter((c) => c.islandId === 'o-mini-heel');
    const forefootCands = cands.filter((c) => c.islandId === 'o-mini-forefoot');
    assert.ok(heelCands.length >= 4, `28mm heel expected >= 4 corners, got ${heelCands.length}`);
    assert.ok(forefootCands.length >= 4, `28mm forefoot expected >= 4 corners, got ${forefootCands.length}`);
    assert.ok(cands.length >= 8 && cands.length <= 10, `28mm boot expected 8..10 total corners, got ${cands.length}`);

    const toeBudget = computeRegionDensityBudget({
        nBase: 2,
        nTopo: 1,
        regionMeanZ: 7.2,
        zMin: 0,
        zMax: 28,
        regionAreaMm2: 3.0,
        areaPerSupportMm2: 16,
        columnBase: {
            peakPreMergeAreaMm2: 40,
            padAreaShare: 0.5,
            minPackingSpacingMm: 1.25,
        },
    });
    assert.ok(
        toeBudget.nMax <= 3 && toeBudget.nMaxStructural <= 3,
        `3.0mm² toe tip must be capped to <= 3 pins by packingCap (got nMax=${toeBudget.nMax}, nMaxStructural=${toeBudget.nMaxStructural})`,
    );
});

test('EF-C2 (negative control): drooping 14mm² horizontal elbow (dZ=2.5mm < 5.0mm) stays shouldUseDensityGrid=false under Old_Light_All_Minima', () => {
    const parts = [
        makeBox(-12, 12, -8, 8, 0, 70),
        makeBox(12, 34, -3, 3, 45, 52),
        makeBox(24, 31, -1, 1, 42.5, 45.0),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    const elbowIsland = makeRectPadIsland('o-elbow', 24, 31, -1, 1, 42.5, 42.5, 0);
    const baseWindowMm = baseOverhangWindowMm(70);
    const { padByIslandId } = analyzeUngroundedComponentColumns(profile, [elbowIsland], {
        modelMinZ: 0,
        baseWindowMm,
        modelHeightMm: 70,
    });

    const oldLightSettings = {
        ...createDefaultAutoSupportSettings(),
        sizingPreset: 'light' as const,
        gridAreaThresholdMm2: 25,
        areaPerSupportMm2: 16,
    };
    assert.equal(padByIslandId.get('o-elbow'), undefined);
    assert.equal(
        shouldUseDensityGrid(elbowIsland, oldLightSettings, 0, baseWindowMm, padByIslandId.get('o-elbow')),
        false,
        'drooping elbow must NOT be rescued into density grid under Old_Light_All_Minima',
    );
});

function makeStickGraph(
    tips: ReadonlyArray<{ id: string; x: number; y: number; z: number; tipDia?: number; shaftDia?: number }>,
): SupportGraph {
    const nodes: SupportGraph['nodes'] = [];
    const members: SupportGraph['members'] = [];
    for (const t of tips) {
        const rootIdx = nodes.length;
        nodes.push({
            id: `root-${t.id}`,
            pos: { x: t.x, y: t.y, z: 0 },
            kind: 'root',
            fixed: true,
            entityId: t.id,
            entityKind: 'stick',
        });
        const tipIdx = nodes.length;
        nodes.push({
            id: `tip-${t.id}`,
            pos: { x: t.x, y: t.y, z: t.z },
            kind: 'tip',
            fixed: false,
            entityId: t.id,
            entityKind: 'stick',
            tipContactDiameterMm: t.tipDia ?? 0.35,
        });
        members.push({
            id: `m-${t.id}`,
            entityId: t.id,
            entityKind: 'stick',
            nodeA: rootIdx,
            nodeB: tipIdx,
            lengthMm: Math.max(0.5, t.z),
            diameterMm: t.shaftDia ?? 1.2,
            angleFromVerticalDeg: 0,
            role: 'shaft',
        });
    }
    return {
        nodes,
        members,
        rootCount: tips.length,
        tipCount: tips.length,
        braceCount: 0,
    };
}

test('EF-C3: disconnected 2-column forceBudget & FEA evaluate pre-merge z≈42mm angled thigh and partition peel loads from grounded plateContacts', () => {
    // Grounded left leg: z = [0, 45], 8x8 = 64 mm² at x in [-18, -10]
    // Elevated right shoe: z = [18, 22], 6x6 = 36 mm² at x in [8, 14]
    // Angled right calf/thigh: z = [22, 45], shifts +6 mm laterally in +X from x=11 to x=17, ~64 mm² at z=42..44
    // Massive stepped upper torso: z = [45, 75] with 3 distinct cross-sections (dominates global top-3 peel layers)
    const parts = [
        makeBox(-18, -10, -4, 4, 0, 45),
        makeBox(8, 14, -3, 3, 18, 22),
        makeFrustumBox(11, 0, 2.8, 2.8, 22, 17, 0, 4.0, 4.0, 45),
        makeBox(-20, 22, -9, 9, 45, 55),
        makeBox(-22, 24, -10, 10, 55, 65),
        makeBox(-24, 26, -11, 11, 65, 75),
    ];
    const merged = mergeGeometries(parts);
    merged.computeVertexNormals();
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.05 });
    assert.ok(
        profile.ungroundedColumns && profile.ungroundedColumns.length === 1,
        `expected 1 ungrounded column, got ${profile.ungroundedColumns?.length ?? 0}`,
    );
    const col = profile.ungroundedColumns[0];

    // 1. selectForceBudgetLayers must include a pre-merge thigh slice below col.zMergeMm despite torso dominating top-3
    const selectedBudgetLayers = selectForceBudgetLayers(profile, profile.layers, 3);
    const preMergeBudgetLayer = selectedBudgetLayers.find(
        (e) => e.layer.zMm >= 36 && e.layer.zMm < col.zMergeMm && e.layer.areaMm2 < 300,
    );
    assert.ok(
        preMergeBudgetLayer,
        `selectForceBudgetLayers must include pre-merge thigh slice in [36, ${col.zMergeMm.toFixed(2)}) with area < 300 (got ${selectedBudgetLayers.map((e) => `z=${e.layer.zMm.toFixed(2)}/a=${e.layer.areaMm2.toFixed(0)}`).join(', ')})`,
    );

    // 2. computeForceBudget must NOT charge grounded-foot tip across empty air for an unsupported floating right leg
    const preMergeOnlyProfile: RepresentativeLayerProfile = {
        ...profile,
        layers: profile.layers.filter((l) => l.zMm < col.zMergeMm - 0.05 && l.areaMm2 < 300),
    };
    const leftOnlyBudget = computeForceBudget({
        tips: [{ entityId: 'left-only', pos: { x: -14, y: 0, z: 10 }, contactDiameterMm: 0.4, memberDiameterMm: 1.2 }],
        profile: preMergeOnlyProfile,
        islands: [],
    });
    assert.equal(
        leftOnlyBudget.rows[0].demandN,
        0,
        `grounded left tip must not absorb floating right leg cells across empty air (got ${leftOnlyBudget.rows[0].demandN} N)`,
    );
    assert.ok(
        leftOnlyBudget.unattributedN > 0.1,
        `unsupported floating right leg cells must be unattributed (got ${leftOnlyBudget.unattributedN} N)`,
    );

    // 3. computeForceBudgetFromGraph evaluates pre-merge thigh slice on elevated right shoe tips
    const rightShoeGraph = makeStickGraph([
        { id: 'r-0', x: 9, y: -2, z: 18 },
        { id: 'r-1', x: 13, y: -2, z: 18 },
        { id: 'r-2', x: 9, y: 2, z: 18 },
        { id: 'r-3', x: 13, y: 2, z: 18 },
    ]);
    const shoeIsland = makeRectIsland('o-right-shoe', 8, 14, -3, 3, 18, 18, 0);
    const budgetReport = computeForceBudgetFromGraph(rightShoeGraph, profile, [shoeIsland]);
    assert.ok(
        budgetReport.layersEvaluated >= 4,
        `computeForceBudget must evaluate top-3 torso + pre-merge thigh slice (got ${budgetReport.layersEvaluated})`,
    );

    // 4. solveSupportFrameStress evaluates pre-merge thigh slice & partitions peel force from grounded plateContacts
    const plateContacts = [{ x: -14, y: 0, areaMm2: 64 }];
    const feaWithPlate = solveSupportFrameStress(rightShoeGraph, profile, { plateContacts });
    const preMergeCurvePt = feaWithPlate.layerProfile.find(
        (pt) => pt.critical && pt.zMm >= 36 && pt.zMm < col.zMergeMm,
    );
    assert.ok(
        preMergeCurvePt,
        `solveSupportFrameStress must evaluate pre-merge thigh slice in [36, ${col.zMergeMm.toFixed(2)}) (critical z=${feaWithPlate.layerProfile.filter((p) => p.critical).map((p) => p.zMm.toFixed(2)).join(',')})`,
    );
    assert.ok(
        preMergeCurvePt.maxTipUtilPct > 0,
        `pre-merge thigh slice must load elevated right-shoe tips (got maxTipUtilPct=${preMergeCurvePt.maxTipUtilPct})`,
    );

    // Verify exact per-component peel force conservation & decoupling from grounded plateContacts on pre-merge slices
    const feaPreWithPlate = solveSupportFrameStress(rightShoeGraph, preMergeOnlyProfile, { plateContacts });
    const feaPreWithHugePlate = solveSupportFrameStress(rightShoeGraph, preMergeOnlyProfile, {
        plateContacts: [{ x: -14, y: 0, areaMm2: 5000 }],
    });
    const evalZ = feaPreWithPlate.peakLayerZMm;
    const evalLayer = preMergeOnlyProfile.layers.find((l) => Math.abs(l.zMm - evalZ) < 1e-3);
    assert.ok(evalLayer && evalLayer.stefanField, 'evaluated pre-merge peak layer must have stefanField');
    const field = evalLayer.stefanField;
    let totalW = 0;
    let rightW = 0;
    for (let i = 0; i < field.pressure.length; i++) {
        const p = field.pressure[i];
        if (p <= 0) continue;
        totalW += p;
        if (!field.coreGroundedMask || field.coreGroundedMask[i] !== 1) rightW += p;
    }
    const layerPeelN = computeLayerPeelForceAndCop(
        evalLayer,
        evalLayer.areaMm2,
        computeCuredDeadWeightN(preMergeOnlyProfile, evalLayer.zMm),
    ).forceN;
    const expectedRightN = layerPeelN * (rightW / totalW);

    const sumRightTipLoadAtEvalZ = feaPreWithPlate.hotspots
        .filter((h) => h.kind === 'tip' && Math.abs(h.layerZMm - evalZ) < 1e-3)
        .reduce((s, h) => s + (h.tipLoadN ?? 0), 0);
    assert.ok(
        Math.abs(sumRightTipLoadAtEvalZ - expectedRightN) <= 0.05 * expectedRightN,
        `floating right shoe tips at z=${evalZ.toFixed(2)} must carry full right-thigh peel force ${expectedRightN.toFixed(3)} N without plateContacts stealing it (got ${sumRightTipLoadAtEvalZ.toFixed(3)} N)`,
    );

    const sumWithPlateN = feaPreWithPlate.tipPoints.reduce((s, p) => s + p.loadN, 0);
    const sumWithHugePlateN = feaPreWithHugePlate.tipPoints.reduce((s, p) => s + p.loadN, 0);
    assert.ok(
        Math.abs(sumWithPlateN - sumWithHugePlateN) < 1e-6,
        `grounded left-foot plateContacts k_plate must not steal peel force from floating right leg (64mm²=${sumWithPlateN.toFixed(4)} vs 5000mm²=${sumWithHugePlateN.toFixed(4)})`,
    );
});

test('EF-C3: single-component t=1.5mm hollow annulus slice stays compCount===1 and distributes peel load symmetrically', () => {
    const mesh = new THREE.Mesh(
        makeHollowAnnularTube(0, 0, 12.0, 13.5, 10, 30, 64),
        new THREE.MeshBasicMaterial(),
    );
    mesh.updateMatrixWorld(true);
    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm: 0.1 });
    const graph = makeStickGraph([
        { id: 'h-0', x: 12.75, y: 0, z: 10 },
        { id: 'h-1', x: -12.75, y: 0, z: 10 },
        { id: 'h-2', x: 0, y: 12.75, z: 10 },
        { id: 'h-3', x: 0, y: -12.75, z: 10 },
    ]);
    const report = solveSupportFrameStress(graph, profile);
    const peakTipLoads = report.tipPoints.map((p) => p.loadN);
    assert.equal(peakTipLoads.length, 4);
    const sumLoads = peakTipLoads.reduce((a, b) => a + b, 0);
    assert.ok(
        Math.abs(sumLoads - report.peakLayerPeelForceN) <= 0.02 * report.peakLayerPeelForceN,
        `4 symmetric tips on hollow annulus must conserve peak peel force (sum=${sumLoads.toFixed(3)}, peak=${report.peakLayerPeelForceN.toFixed(3)})`,
    );
    const minL = Math.min(...peakTipLoads);
    const maxL = Math.max(...peakTipLoads);
    assert.ok(
        maxL - minL <= 0.15 * maxL,
        `hollow annulus (t=1.5mm) must stay 1 connected component with balanced tip loads (min=${minL.toFixed(3)}, max=${maxL.toFixed(3)})`,
    );
});
