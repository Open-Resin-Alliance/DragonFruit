import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { createDefaultAutoSupportSettings } from '../settings';
import { intraRegionZSpacingScale } from '../zDensityBudget';
import {
    computeAngleSpacingForIsland,
    generateGridCandidates,
} from '../gridPlacement';

initializeBVH();

function buildCurvedSphereCap(diameterMm: number): { mesh: THREE.Mesh; island: DetectedIsland; rCap: number } {
    const r = diameterMm * 0.5;
    const zCenter = r + 5.0;
    const raw = new THREE.SphereGeometry(r, 36, 24);
    raw.rotateX(Math.PI * 0.5);
    const geom = raw.index ? raw.toNonIndexed() : raw;
    geom.translate(0, 0, zCenter);
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const pos = geom.getAttribute('position');
    const idx = geom.getIndex();
    const triCount = idx ? idx.count / 3 : pos.count / 3;
    const cos45 = Math.SQRT1_2;
    const capTriIds: number[] = [];
    const vA = new THREE.Vector3();
    const vB = new THREE.Vector3();
    const vC = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const nVec = new THREE.Vector3();

    for (let f = 0; f < triCount; f++) {
        const i0 = idx ? idx.getX(f * 3) : f * 3;
        const i1 = idx ? idx.getX(f * 3 + 1) : f * 3 + 1;
        const i2 = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
        vA.fromBufferAttribute(pos, i0);
        vB.fromBufferAttribute(pos, i1);
        vC.fromBufferAttribute(pos, i2);
        e1.subVectors(vB, vA);
        e2.subVectors(vC, vA);
        nVec.crossVectors(e1, e2).normalize();
        if (-nVec.z >= cos45) {
            capTriIds.push(f);
        }
    }

    const rCap = r * Math.SQRT1_2;
    const rLoop = rCap - 0.15;
    const zLoop = zCenter - Math.sqrt(Math.max(0, r * r - rLoop * rLoop));
    const loop: Array<[number, number, number]> = [];
    for (let i = 0; i < 36; i++) {
        const theta = (2 * Math.PI * i) / 36;
        loop.push([rLoop * Math.cos(theta), rLoop * Math.sin(theta), zLoop]);
    }

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -rCap; x <= rCap + 1e-6; x += 0.25) {
        for (let y = -rCap; y <= rCap + 1e-6; y += 0.25) {
            const r2 = x * x + y * y;
            if (r2 <= rCap * rCap) {
                voxels.push({ x, y, z: zCenter - Math.sqrt(Math.max(0, r * r - r2)) });
            }
        }
    }

    const island: DetectedIsland = {
        id: `curved-dome-${diameterMm}`,
        source: 'overhang',
        steepFlat: false,
        overhangAngleDeg: 24,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contact: new THREE.Vector3(0, 0, zCenter - r),
        baseZ: zCenter - r,
        maxZ: zCenter - r * Math.SQRT1_2,
        areaMm2: Math.PI * rCap * rCap,
        triangleIds: capTriIds,
        contactVoxels: footprintFromPoints(voxels),
        perimeterLoops: [loop],
    };

    return { mesh, island, rCap };
}

test('P2R-C7-1: intraRegionZSpacingScale is neutral on flat regions, monotonic, smooth, and bounded in [0.84, 1.16]', () => {
    // Flat region (span < 0.5 mm) stays neutral at 1.0
    assert.equal(intraRegionZSpacingScale(10.0, 10.0, 10.0), 1.0);
    assert.equal(intraRegionZSpacingScale(10.2, 10.0, 10.3), 1.0);

    // Tall curved region spanning z = 5..15 inside a 40 mm model
    const lo = intraRegionZSpacingScale(5.0, 5.0, 15.0, 5.0, 40.0);
    const mid = intraRegionZSpacingScale(10.0, 5.0, 15.0, 5.0, 40.0);
    const hi = intraRegionZSpacingScale(15.0, 5.0, 15.0, 5.0, 40.0);
    assert.ok(lo >= 0.84 && lo < 0.95, `bottom scale denser and >= 0.84 (got ${lo.toFixed(3)})`);
    assert.ok(hi > 1.05 && hi <= 1.16, `top scale sparser and <= 1.16 (got ${hi.toFixed(3)})`);
    assert.ok(lo < mid && mid < hi, `strictly monotonic lo=${lo.toFixed(3)} < mid=${mid.toFixed(3)} < hi=${hi.toFixed(3)}`);

    // Smoothness & strict bounds across sweep
    let prev = intraRegionZSpacingScale(5.0, 5.0, 15.0, 5.0, 40.0);
    for (let z = 5.2; z <= 15.0 + 1e-6; z += 0.2) {
        const cur = intraRegionZSpacingScale(z, 5.0, 15.0, 5.0, 40.0);
        assert.ok(cur >= 0.84 && cur <= 1.16, `bounded at z=${z} (got ${cur})`);
        assert.ok(cur >= prev - 1e-12, `monotonic at z=${z}`);
        assert.ok(cur - prev <= 0.02, `smooth step at z=${z} (delta=${cur - prev})`);
        prev = cur;
    }
});

test('P2R-C7-2: curved sphere dome uses useVariableLocalSpacing with denser lower/flatter pole than upper steeper skirt and 4-quadrant symmetry', () => {
    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 8,
        suctionAreaExponent: 0,
    };
    const { mesh, island, rCap } = buildCurvedSphereCap(40);
    try {
        const spPole = computeAngleSpacingForIsland(island, settings, 0);
        const spSkirt = computeAngleSpacingForIsland(island, settings, 42);
        assert.ok(
            spPole < spSkirt,
            `computeAngleSpacingForIsland must give tighter spacing at 0° pole (${spPole.toFixed(2)}) than 42° skirt (${spSkirt.toFixed(2)})`,
        );

        const out = generateGridCandidates(
            [island],
            settings,
            mesh,
            'm-dome',
            false,
            40,
            5.0,
            3.0,
            undefined,
            undefined,
            undefined,
            undefined,
            { toppleCoverageNeeded: false, bearingAreaMm2: 0, modelHeightMm: 40 },
        );

        const interior = out.filter((c) => c.id.startsWith('grid-'));
        assert.ok(interior.length >= 25, `expected >= 25 curved interior grid-* points (got ${interior.length})`);

        // Compare areal density (points / mm²) in inner pole disk (r < 0.55 * rCap)
        // vs outer steeper annulus (0.55 * rCap <= r < 0.90 * rCap).
        const rInner = 0.55 * rCap;
        const rOuter = 0.90 * rCap;
        const innerPts = interior.filter((c) => Math.hypot(c.tipPos.x, c.tipPos.y) < rInner);
        const outerPts = interior.filter((c) => {
            const r = Math.hypot(c.tipPos.x, c.tipPos.y);
            return r >= rInner && r < rOuter;
        });
        const innerArea = Math.PI * rInner * rInner;
        const outerArea = Math.PI * (rOuter * rOuter - rInner * rInner);
        const innerDensity = innerPts.length / innerArea;
        const outerDensity = outerPts.length / outerArea;
        assert.ok(
            innerDensity > outerDensity * 1.15,
            `curved dome pole density (${innerDensity.toFixed(4)}/mm², n=${innerPts.length}) must exceed steeper skirt density (${outerDensity.toFixed(4)}/mm², n=${outerPts.length}) by >= 15%`,
        );

        // 4-quadrant azimuth symmetry
        const qCounts = [0, 0, 0, 0];
        for (const p of interior) {
            if (Math.hypot(p.tipPos.x, p.tipPos.y) < 0.5) continue;
            const qi = (p.tipPos.x >= 0 ? 0 : 1) + (p.tipPos.y >= 0 ? 0 : 2);
            qCounts[qi]!++;
        }
        const minQ = Math.min(...qCounts);
        const maxQ = Math.max(...qCounts);
        assert.ok(
            minQ >= 4 && maxQ <= minQ * 1.6 + 2,
            `4-quadrant symmetry on curved dome interior (counts=${qCounts.join(',')})`,
        );

        // Perimeter ring and P2R-C6 collar remain intact
        const collars = out.filter((c) => c.id.startsWith('collar-'));
        assert.ok(collars.length >= 16, `P2R-C6 collar remains active on curved dome (got ${collars.length})`);
    } finally {
        mesh.geometry.dispose();
    }
});

test('P2R-C7-3: planar ~10°/10° tilted overhang keeps C4 lowZInteriorTiltActive (!useVariableLocalSpacing)', () => {
    const tan10 = Math.tan((10 * Math.PI) / 180);
    const nLen = Math.hypot(tan10, tan10, 1);
    const surfaceNormal = { x: -tan10 / nLen, y: -tan10 / nLen, z: -1 / nLen };
    const zPlane = (x: number, y: number): number => 5.0 + (x + 15) * tan10 + (y + 15) * tan10;

    // Build an actual planar tilted quad mesh (2 triangles, uniform normal -> angleSpread === 0 -> !useVariableLocalSpacing)
    const geom = new THREE.BufferGeometry();
    const verts = new Float32Array([
        -15, -15, zPlane(-15, -15),
        -15, 15, zPlane(-15, 15),
        15, 15, zPlane(15, 15),
        -15, -15, zPlane(-15, -15),
        15, 15, zPlane(15, 15),
        15, -15, zPlane(15, -15),
    ]);
    geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    try {
        const voxels: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -15; x <= 15 + 1e-9; x += 0.25) {
            for (let y = -15; y <= 15 + 1e-9; y += 0.25) {
                voxels.push({ x, y, z: zPlane(x, y) });
            }
        }
        const maxZ = zPlane(15, 15);
        const midZ = 0.5 * (5.0 + maxZ);
        const island: DetectedIsland = {
            id: 'planar-tilted-10-10',
            source: 'overhang',
            steepFlat: false,
            overhangAngleDeg: 14,
            surfaceNormal,
            contact: new THREE.Vector3(0, 0, midZ),
            baseZ: 5.0,
            maxZ,
            areaMm2: 900,
            triangleIds: [0, 1],
            contactVoxels: footprintFromPoints(voxels),
            perimeterLoops: [[
                [-14.8, -14.8, zPlane(-14.8, -14.8)],
                [14.8, -14.8, zPlane(14.8, -14.8)],
                [14.8, 14.8, zPlane(14.8, 14.8)],
                [-14.8, 14.8, zPlane(-14.8, 14.8)],
            ]],
        };
        const settings = {
            ...createDefaultAutoSupportSettings(),
            areaPerSupportMm2: 12,
            gridAreaThresholdMm2: 4,
            suctionAreaExponent: 0,
        };
        const out = generateGridCandidates([island], settings, mesh, 'm-planar', false, 10, 5.0, 3.0);
        const interior = out.filter((c) => c.id.startsWith('grid-'));
        const lowHalf = interior.filter((c) => c.tipPos.z < midZ - 0.1).length;
        const highHalf = interior.filter((c) => c.tipPos.z > midZ + 0.1).length;
        assert.ok(
            lowHalf > highHalf,
            `planar tilted face must retain C4 lowZInteriorTiltActive compaction (lowHalf=${lowHalf} vs highHalf=${highHalf})`,
        );
    } finally {
        mesh.geometry.dispose();
    }
});
