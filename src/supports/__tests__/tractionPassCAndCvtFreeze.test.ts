import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import {
    computeGrowthProtected,
    optimizeContactsByTraction,
    type RepresentativeLayerProfile,
} from '../autoSupport/tractionOptimization';
import { createDefaultAutoSupportSettings, type AutoSupportSettings } from '../autoSupport/settings';
import type { CandidatePoint } from '../autoSupport/types';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';

function makeFlatBoxMesh(widthMm: number, depthMm: number, heightMm: number, baseZ: number): THREE.Mesh {
    const geom = new THREE.BoxGeometry(widthMm, depthMm, heightMm);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, baseZ + heightMm * 0.5);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeFlatRegion(
    id: string,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    z: number,
    pxMm = 0.25,
): DetectedIsland {
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let y = minY; y <= maxY + 1e-6; y += pxMm) {
        for (let x = minX; x <= maxX + 1e-6; x += pxMm) {
            voxels.push({ x, y, z });
        }
    }
    const areaMm2 = (maxX - minX) * (maxY - minY);
    return {
        id,
        modelId: 'model-test',
        type: 'overhang',
        baseZ: z,
        maxZ: z,
        areaMm2,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        centroid: { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5, z },
        contactVoxels: footprintFromPoints(voxels),
    } as unknown as DetectedIsland;
}

function makeCandidate(
    id: string,
    x: number,
    y: number,
    z: number,
    overrides: Partial<CandidatePoint> = {},
): CandidatePoint {
    return {
        id,
        modelId: 'model-test',
        source: 'overhang',
        tipPos: { x, y, z },
        tipNormal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        zHeight: z,
        islandAreaMm2: 100,
        priority: 1,
        ...overrides,
    };
}

function makeProfile(layers: Array<{ zMm: number; areaMm2: number }>, growth?: RepresentativeLayerProfile['growth'], growthGrid?: RepresentativeLayerProfile['growthGrid']): RepresentativeLayerProfile {
    return {
        layers: layers.map((l) => ({
            zMm: l.zMm,
            areaMm2: l.areaMm2,
            perimeterMm: 4 * Math.sqrt(Math.max(1, l.areaMm2)),
            tractionFactor: 1.0,
            components: [],
        })),
        peakAreaMm2: Math.max(...layers.map((l) => l.areaMm2), 1),
        ...(growth ? { growth } : {}),
        ...(growthGrid ? { growthGrid } : {}),
    } as unknown as RepresentativeLayerProfile;
}

const DEFAULT_AUTO_SETTINGS: AutoSupportSettings = {
    ...createDefaultAutoSupportSettings(),
    areaPerSupportMm2: 12,
    sizingPreset: 'medium',
};

test('P2R-C3: Pass C protects owned overhang sheet perimeter from discrete non-overhang heel anchor beyond max(0.75, 1.5*tipRadius) while still pruning exact duplicates', () => {
    const z = 5.0;
    const mesh = makeFlatBoxMesh(12, 12, 10, z);
    const region = makeFlatRegion('sheet-foot', -5, 5, -5, 5, z);
    const profile = makeProfile([{ zMm: z, areaMm2: 100 }, { zMm: z + 5, areaMm2: 100 }]);

    // Discrete heel anchor (non-overhang) sitting at (0, -4.5, z)
    const heelAnchor = makeCandidate('island-heel', 0, -4.5, z, {
        source: 'minima',
        tipDiameterMm: 0.35,
    });
    // Exact duplicate sheet perimeter point 0.30 mm away (<= 0.75 mm) -> SHOULD be pruned
    const dupPerim = makeCandidate('fill-perim-dup', 0.30, -4.5, z, {
        islandId: 'sheet-foot',
        tipDiameterMm: 0.35,
    });
    // Sheet perimeter point 1.20 mm away (> 0.75 mm) -> MUST survive Pass C!
    const nearPerim = makeCandidate('fill-perim-keep', 1.20, -4.5, z, {
        islandId: 'sheet-foot',
        tipDiameterMm: 0.35,
    });
    // Additional owned sheet seeds so largeRegionOwnerByCandidate owns 'sheet-foot' (>= 3 owned seeds)
    const corner1 = makeCandidate('fill-c1', -4.5, 4.5, z, { islandId: 'sheet-foot' });
    const corner2 = makeCandidate('fill-c2', 4.5, 4.5, z, { islandId: 'sheet-foot' });
    const corner3 = makeCandidate('fill-c3', -4.5, -4.5, z, { islandId: 'sheet-foot' });
    const corner4 = makeCandidate('fill-c4', 4.5, -4.5, z, { islandId: 'sheet-foot' });

    const out = optimizeContactsByTraction(
        [heelAnchor, dupPerim, nearPerim, corner1, corner2, corner3, corner4],
        [region],
        { ...DEFAULT_AUTO_SETTINGS, areaPerSupportMm2: 40 },
        mesh,
        'model-test',
        { profile, zRange: { zMin: z, zMax: z + 10 } },
    );
    const survivingIds = new Set(out.candidates.map((c) => c.id));
    assert.ok(survivingIds.has('island-heel'), 'discrete heel anchor survives');
    assert.ok(survivingIds.has('fill-perim-keep'), 'sheet perimeter 1.20 mm from discrete heel anchor must survive Pass C');
    assert.ok(!survivingIds.has('fill-perim-dup'), 'exact duplicate 0.30 mm from discrete heel anchor is pruned');
    mesh.geometry.dispose();
});

test('P2R-C3: computeGrowthProtected scales birth & Z tolerance with slice step and Pass B skips growthProtected grid-* seeds', () => {
    // Coarse slice step = 1.0 mm: rapid front at z = 2.0 mm (2.0 mm above birthZ = 0.0, > hardcoded 1.50 mm)
    // and candidate at z = 1.5 mm (0.50 mm below g.zMm = 2.0, > hardcoded 0.25 mm below tolerance).
    const grid = { minX: -2, minY: -2, cellMm: 1.0, nx: 4, ny: 4 };
    const profile = makeProfile(
        [
            { zMm: 0.0, areaMm2: 4 },
            { zMm: 1.0, areaMm2: 6 },
            { zMm: 2.0, areaMm2: 20 },
        ],
        [
            { zMm: 1.0, addedAreaMm2: 2.0, growthRatio: 0.1, addedCells: new Uint32Array([5]) },
            { zMm: 2.0, addedAreaMm2: 14.0, growthRatio: 0.7, addedCells: new Uint32Array([5, 6, 9, 10]) },
        ],
        grid,
    );
    const region = makeFlatRegion('birth-sheet', -2, 2, -2, 2, 1.5);
    const birthCand = makeCandidate('grid-birth', 0.0, 0.0, 1.5, {
        islandId: 'birth-sheet',
        gridPoint: true,
    });

    const protectedSet = computeGrowthProtected(profile, [birthCand], [region]);
    assert.ok(
        protectedSet.has(birthCand),
        'computeGrowthProtected must scale with 1.0 mm slice step to protect birth front candidate at z=1.5',
    );

    // Verify Pass B does NOT prune a growth-protected grid-* candidate even when densely surrounded by low-load neighbors.
    const z = 5.0;
    const mesh = makeFlatBoxMesh(10, 10, 10, z);
    const sheet = makeFlatRegion('passb-sheet', -4, 4, -4, 4, z);
    const passBProfile = makeProfile(
        [
            { zMm: z, areaMm2: 10 },
            { zMm: z + 0.5, areaMm2: 64 },
        ],
        [
            { zMm: z + 0.5, addedAreaMm2: 54, growthRatio: 0.84, addedCells: new Uint32Array([5, 6, 9, 10]) },
        ],
        { minX: -2, minY: -2, cellMm: 1.0, nx: 4, ny: 4 },
    );
    const protectedGrid = makeCandidate('grid-protected', 0, 0, z, {
        islandId: 'passb-sheet',
        gridPoint: true,
    });
    // Dense surrounding non-prunable fill-* anchors within 1.5 mm so Pass B would otherwise eagerly prune grid-protected
    const anchors = [
        makeCandidate('fill-n1', -1.2, 0, z, { islandId: 'passb-sheet' }),
        makeCandidate('fill-n2', 1.2, 0, z, { islandId: 'passb-sheet' }),
        makeCandidate('fill-n3', 0, -1.2, z, { islandId: 'passb-sheet' }),
        makeCandidate('fill-n4', 0, 1.2, z, { islandId: 'passb-sheet' }),
        makeCandidate('fill-n5', -3.5, -3.5, z, { islandId: 'passb-sheet' }),
        makeCandidate('fill-n6', 3.5, 3.5, z, { islandId: 'passb-sheet' }),
    ];
    const passBOut = optimizeContactsByTraction(
        [protectedGrid, ...anchors],
        [sheet],
        { ...DEFAULT_AUTO_SETTINGS, areaPerSupportMm2: 40 },
        mesh,
        'model-test',
        { profile: passBProfile, zRange: { zMin: z, zMax: z + 10 } },
    );
    assert.ok(
        passBOut.candidates.some((c) => c.id === 'grid-protected'),
        'Pass B must not prune growthProtected grid-* candidate',
    );
    mesh.geometry.dispose();
});

test('P2R-C3: CVT freezes low-Z birth tips (perim-* and fill-*) at exact coordinates', () => {
    const zMin = 5.0;
    const mesh = makeFlatBoxMesh(12, 12, 10, zMin);
    const region = makeFlatRegion('cvt-low-sheet', -5, 5, -5, 5, zMin); // 100 mm² >= 50, angle 0° <= 15° -> cvTRegion=true
    const profile = makeProfile([{ zMm: zMin, areaMm2: 100 }, { zMm: zMin + 5, areaMm2: 100 }]);

    // Off-center organic perimeter & fill points on the lowest birth layer (z === zMin).
    // Without the low-Z birth freeze, CVT pulls perim-birth toward the traction centroid.
    const perimBirth = makeCandidate('perim-birth', -4.2, -3.8, zMin, { islandId: 'cvt-low-sheet' });
    const fillBirth = makeCandidate('fill-birth', 4.1, 3.7, zMin, { islandId: 'cvt-low-sheet' });
    const c3 = makeCandidate('fill-birth-3', -4.2, 3.8, zMin, { islandId: 'cvt-low-sheet' });
    const c4 = makeCandidate('fill-birth-4', 4.1, -3.7, zMin, { islandId: 'cvt-low-sheet' });

    const out = optimizeContactsByTraction(
        [perimBirth, fillBirth, c3, c4],
        [region],
        DEFAULT_AUTO_SETTINGS,
        mesh,
        'model-test',
        { profile, zRange: { zMin, zMax: zMin + 10 } },
    );

    const movedIds = new Set((out.cvtMovedCandidates ?? []).map((c) => c.id));
    assert.equal(movedIds.has('perim-birth'), false, 'low-Z birth perim-* tip must be frozen in CVT');
    assert.equal(movedIds.has('fill-birth'), false, 'low-Z birth fill-* tip must be frozen in CVT');
    assert.deepEqual(perimBirth.tipPos, { x: -4.2, y: -3.8, z: zMin }, 'perim-birth coordinates stay exact');
    assert.deepEqual(fillBirth.tipPos, { x: 4.1, y: 3.7, z: zMin }, 'fill-birth coordinates stay exact');
    mesh.geometry.dispose();
});
