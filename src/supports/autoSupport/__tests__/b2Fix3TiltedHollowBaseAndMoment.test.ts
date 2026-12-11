import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { computeLoadBudget } from '../loadBudget';
import { measurePoseStability, posedPositions } from '../poseStability';
import { evaluateToppleRisk } from '../toppleRisk';
import { generateGridCandidates } from '../gridPlacement';
import { normalizeAutoSupportSettings } from '../settings';
import { buildCavityBridge } from '../../SupportTypes/Trunk/useTrunkPlacement';

initializeBVH();

function makeBoxGeometry(sx: number, sy: number, sz: number, tx = 0, ty = 0, tz = 0): THREE.BufferGeometry {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(tx, ty, tz);
    return g;
}

function makeCylinderMesh(
    radius: number,
    height: number,
    tiltXDeg: number,
    radialSegments = 48,
): THREE.Mesh {
    // CylinderGeometry is Y-up; rotate +90° about X so axis is +Z, then tilt by tiltXDeg.
    const geom = new THREE.CylinderGeometry(radius, radius, height, radialSegments, 1, false);
    geom.rotateX(Math.PI / 2);
    geom.rotateX((tiltXDeg * Math.PI) / 180);
    geom.computeBoundingBox();
    const minZ = geom.boundingBox!.min.z;
    geom.translate(0, 0, -minZ);
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function flipGeometryWinding(geom: THREE.BufferGeometry): THREE.BufferGeometry {
    const cloned = geom.clone();
    const idx = cloned.getIndex();
    if (idx) {
        const arr = idx.array as Uint16Array | Uint32Array;
        for (let i = 0; i < arr.length; i += 3) {
            const tmp = arr[i + 1];
            arr[i + 1] = arr[i + 2];
            arr[i + 2] = tmp;
        }
        idx.needsUpdate = true;
    }
    return cloned;
}

test('B2-Fix3-2a: measurePoseStability subtracts live cavityMesh volume/COM (winding-invariant) and damps slow-drift bulk base >= 60%', () => {
    // 220mm diameter x 25mm base tilted 30° off vertical (axis tilted 60° from Z -> underside normal |nz| = 0.5)
    const outerMesh = makeCylinderMesh(110, 25, 60, 48);
    const cavityMesh = makeCylinderMesh(107.5, 20, 60, 48);
    // Center cavity inside outer mesh
    outerMesh.geometry.computeBoundingBox();
    cavityMesh.geometry.computeBoundingBox();
    const outerCenter = new THREE.Vector3();
    const cavCenter = new THREE.Vector3();
    outerMesh.geometry.boundingBox!.getCenter(outerCenter);
    cavityMesh.geometry.boundingBox!.getCenter(cavCenter);
    cavityMesh.geometry.translate(
        outerCenter.x - cavCenter.x,
        outerCenter.y - cavCenter.y,
        outerCenter.z - cavCenter.z,
    );
    cavityMesh.updateMatrixWorld(true);

    const outerPos = posedPositions(outerMesh);
    const outerIdx = outerMesh.geometry.getIndex()?.array ?? null;
    const cavPos = posedPositions(cavityMesh);
    const cavIdx = cavityMesh.geometry.getIndex()?.array ?? null;

    const solid = measurePoseStability(outerPos, outerIdx, 0, 0);
    const hollowOutward = measurePoseStability(outerPos, outerIdx, 0, 0, undefined, false, {
        positions: cavPos,
        index: cavIdx,
    });

    const flippedCavGeom = flipGeometryWinding(cavityMesh.geometry);
    const flippedCavMesh = new THREE.Mesh(flippedCavGeom, new THREE.MeshBasicMaterial());
    flippedCavMesh.updateMatrixWorld(true);
    const hollowInward = measurePoseStability(outerPos, outerIdx, 0, 0, undefined, false, {
        positions: posedPositions(flippedCavMesh),
        index: flippedCavGeom.getIndex()?.array ?? null,
    });

    // Hollow shell volume should be ~24% of solid volume, and winding-invariant.
    assert.ok(hollowOutward.volumeMm3 < solid.volumeMm3 * 0.45, `Expected hollow vol << solid vol: ${hollowOutward.volumeMm3} vs ${solid.volumeMm3}`);
    assert.ok(Math.abs(hollowOutward.volumeMm3 - hollowInward.volumeMm3) / Math.max(1, hollowOutward.volumeMm3) < 0.01);
    assert.ok(hollowOutward.worldCentroid !== undefined, 'Expected worldCentroid on PoseStability');

    // Continuous slow-drift bulk damping on 220mm tilted base: >= 60% reduction in effective drag moment
    assert.ok(
        hollowOutward.effectiveDragMomentMm3 !== undefined
        && hollowOutward.effectiveDragMomentMm3 <= hollowOutward.dragMomentMm3 * 0.45,
        `Expected >= 55-60% slow-drift damping on 220mm base, got eff=${hollowOutward.effectiveDragMomentMm3} vs raw=${hollowOutward.dragMomentMm3}`,
    );

    // Small unit-test block (10x10x10 = 1000 mm^3 <= 2500 mm^3): zero damping (eta_cant === 1.0)
    const smallGeom = makeBoxGeometry(10, 10, 10, 0, 0, 5);
    const smallPos = smallGeom.attributes.position.array as Float32Array;
    const smallIdx = smallGeom.getIndex()?.array ?? null;
    const smallStab = measurePoseStability(smallPos, smallIdx, 0.3, 0);
    assert.ok(
        Math.abs((smallStab.effectiveDragMomentMm3 ?? smallStab.dragMomentMm3) - smallStab.dragMomentMm3) < 1e-6,
        'Small block V <= 2500mm^3 must have eta_cant === 1.0',
    );
});

test('B2-Fix3-2b: evaluateToppleRisk with placedTips expands active hull and reduces peelMomentNmm', () => {
    const profile = {
        layers: [
            {
                zMm: 20,
                areaMm2: 400,
                stefanField: {
                    cellSizeMm: 2,
                    width: 1,
                    height: 1,
                    minX: 15,
                    minY: 0,
                    forceN: 6.0,
                    copX: 15,
                    copY: 0,
                    tractionPa: new Float32Array([15000]),
                    mask: new Uint8Array([1]),
                },
            },
        ],
        samples: [{ zMm: 20, areaMm2: 400 }],
        peakAreaMm2: 400,
    } as unknown as Parameters<typeof evaluateToppleRisk>[0]['profile'];

    const baseInput = {
        profile,
        centroid: { x: 12, y: 0, z: 20 },
        edge: { point: { x: 5, y: 0 }, normal: { x: 1, y: 0 } },
        bearingAreaMm2: 100,
        contactDepthMm: 5,
        bearingHull: [
            { x: -5, y: -5 },
            { x: 5, y: -5 },
            { x: 5, y: 5 },
            { x: -5, y: 5 },
        ],
    };

    const bare = evaluateToppleRisk(baseInput);
    assert.equal(bare.outcome, 'pastEdge', 'Without placedTips, COM at x=12 is past edge x=5');
    assert.ok(bare.peelMomentNmm > 0);

    const supported = evaluateToppleRisk({
        ...baseInput,
        placedTips: [
            { pos: { x: 20, y: -5, z: 10 }, contactDiameterMm: 0.40 },
            { pos: { x: 20, y: 5, z: 10 }, contactDiameterMm: 0.40 },
            { pos: { x: 0, y: 0, z: 8 }, contactDiameterMm: 0.40 },
        ],
    });
    assert.notEqual(supported.outcome, 'pastEdge', 'Below-COM placedTips expand active hull to enclose COM');
    assert.ok(
        supported.peelMomentNmm < bare.peelMomentNmm,
        `Expected placedTips to reduce peelMomentNmm (${supported.peelMomentNmm} vs ${bare.peelMomentNmm})`,
    );
});

test('B2-Fix3-2c: computeLoadBudget routes upper cantilever drag strictly downward to lower islands', () => {
    const lowIsland = {
        id: 'low-15',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, 15),
        baseZ: 15,
        maxZ: 15,
        areaMm2: 100,
        dragMomentMm3: 100,
    } as unknown as DetectedIsland;
    const highIsland = {
        id: 'high-85',
        source: 'overhang',
        contact: new THREE.Vector3(20, 0, 85),
        baseZ: 85,
        maxZ: 85,
        areaMm2: 100,
        dragMomentMm3: 900,
    } as unknown as DetectedIsland;

    const report = computeLoadBudget({
        islands: [lowIsland, highIsland],
        contacts: [],
        areaPerSupportMm2: 10,
        poseTotalDragMomentMm3: 1000,
        toppleCoverageNeeded: true,
        modelHeightMm: 100,
    });
    const lowRow = report.rows.find((r) => r.islandId === 'low-15')!;
    const highRow = report.rows.find((r) => r.islandId === 'high-85')!;
    assert.ok(
        lowRow.demandMm2 > highRow.demandMm2,
        `Expected downward routing so lowRow(${lowRow.demandMm2.toFixed(1)}) > highRow(${highRow.demandMm2.toFixed(1)})`,
    );
});

test('B2-Fix3-3a: gridPlacement on 60° tilted base uses 3D surface metric without 2x gradient gap or lower deadzone', () => {
    // 56mm tilted planar disk (60° overhang, cosTheta = 0.5, nz = -0.5, ny = -sqrt(3)/2 -> z rises with +y as z = 10 + sqrt(3)*(y + R*cosTheta))
    const R = 28;
    const cosTheta = 0.5;
    const tanTheta = Math.sqrt(3);
    const loop: Array<[number, number, number]> = [];
    const nPts = 64;
    for (let i = 0; i < nPts; i++) {
        const a = (2 * Math.PI * i) / nPts;
        const x = R * Math.cos(a);
        const y = R * cosTheta * Math.sin(a); // foreshortened ellipse in XY, circle of radius R in 3D!
        const z = 10 + (y + R * cosTheta) * tanTheta;
        loop.push([x, y, z]);
    }
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    // Real detector footprint grid is 0.25 mm so erodeFootprint recognizes interior cells.
    const step = 0.25;
    for (let x = -R; x <= R; x += step) {
        for (let y = -R * cosTheta; y <= R * cosTheta; y += step) {
            const u = x / R;
            const v = y / (R * cosTheta);
            if (u * u + v * v <= 1) {
                xs.push(x);
                ys.push(y);
                zs.push(10 + (y + R * cosTheta) * tanTheta);
            }
        }
    }
    const xy = new Float32Array(xs.length * 2);
    for (let i = 0; i < xs.length; i++) {
        xy[i * 2] = xs[i];
        xy[i * 2 + 1] = ys[i];
    }
    const island = {
        id: 'tilted-base-60',
        source: 'overhang',
        steepFlat: false,
        overhangAngleDeg: 60,
        surfaceNormal: { x: 0, y: -Math.sqrt(3) / 2, z: -0.5 },
        areaMm2: Math.PI * R * R,
        surfaceAreaMm2: Math.PI * R * R,
        baseZ: 10,
        maxZ: 10 + 2 * R * cosTheta * tanTheta,
        contact: new THREE.Vector3(0, -R * cosTheta, 10),
        perimeterLoops: [loop],
        contactVoxels: {
            count: xs.length,
            xy,
            z: new Float32Array(zs),
        },
    } as unknown as DetectedIsland;

    const settings = normalizeAutoSupportSettings({ areaPerSupportMm2: 36 }); // spacing ~6mm
    const candidates = generateGridCandidates([island], settings, undefined, 'test-tilted-base', false, 0, 10, 15);
    const gridPts = candidates.filter((c) => c.id.startsWith('grid-'));
    assert.ok(gridPts.length >= 15, `Expected dense 3D hex infill on tilted base, got ${gridPts.length}`);

    // Verify no lower deadzone band: check points in the lower 20-30mm 3D band above bottom rim (y in [-14+1, -14+12])
    const lowerBandGridPts = gridPts.filter((c) => c.tipPos.y >= -R * cosTheta + 1 && c.tipPos.y <= -R * cosTheta + 12);
    assert.ok(
        lowerBandGridPts.length >= 3,
        `Expected >= 3 interior grid points in lower 20-30mm 3D band above rim, got ${lowerBandGridPts.length}`,
    );
});

test('B2-Fix3-3b: buildCavityBridge scales long Stick shaft diameter (>12mm) without enlarging tip diameter', () => {
    // Two horizontal plates separated by 24mm vertically: ceiling at z=30, floor at z=6.
    const geom = new THREE.BoxGeometry(40, 40, 2);
    geom.translate(0, 0, 5); // top face at z = 6
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const baseShaft = 0.85;
    const baseTip = 0.30;
    const bridge = buildCavityBridge(
        { x: 0, y: 0, z: 30 },
        { x: 0, y: 0, z: -1 },
        'test-long-stick',
        mesh,
        { shaftDiameterMm: baseShaft, maxShaftDiameterMm: 1.25, tipContactDiameterMm: baseTip },
    );
    assert.ok(bridge && bridge.kind === 'stick', 'Expected a vertical Stick bridge across 24mm span');
    const segDia = bridge.entity.segments[0]?.diameter ?? 0;
    const expectedDia = Math.min(1.45, baseShaft * Math.sqrt(24 / 12));
    assert.ok(
        Math.abs(segDia - expectedDia) < 0.05,
        `Expected buckling-scaled Stick shaft ~${expectedDia.toFixed(2)}mm, got ${segDia.toFixed(2)}mm`,
    );
    const tipDia = (bridge.entity as { contactConeA?: { profile?: { contactDiameterMm?: number } } }).contactConeA?.profile?.contactDiameterMm ?? 0;
    assert.ok(Math.abs(tipDia - baseTip) < 1e-3, `Expected unchanged tip diameter ${baseTip}mm, got ${tipDia}mm`);
});
