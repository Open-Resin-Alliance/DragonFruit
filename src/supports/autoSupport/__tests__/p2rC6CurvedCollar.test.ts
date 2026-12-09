import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { createDefaultAutoSupportSettings } from '../settings';
import { generateGridCandidates } from '../gridPlacement';

initializeBVH();

function buildSphereCapFixture(diameterMm: number): { mesh: THREE.Mesh; island: DetectedIsland } {
    const r = diameterMm * 0.5;
    const zCenter = r + 5.0;
    // Rotate SphereGeometry so poles lie along Z (default Three.js SphereGeometry poles are along Y).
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
        id: `sphere-cap-${diameterMm}`,
        source: 'overhang',
        steepFlat: false,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contact: new THREE.Vector3(0, 0, zCenter - r),
        baseZ: zCenter - r,
        maxZ: zCenter - r * Math.SQRT1_2,
        areaMm2: Math.PI * rCap * rCap,
        triangleIds: capTriIds,
        contactVoxels: footprintFromPoints(voxels),
        perimeterLoops: [loop],
    };

    return { mesh, island };
}

function maxAzimuthGapDeg(pts: Array<{ x: number; y: number }>): number {
    if (pts.length < 2) return 360;
    const angles = pts.map((p) => Math.atan2(p.y, p.x)).sort((a, b) => a - b);
    let maxGap = 0;
    for (let i = 0; i < angles.length; i++) {
        const next = i + 1 < angles.length ? angles[i + 1]! : angles[0]! + 2 * Math.PI;
        const gap = ((next - angles[i]!) * 180) / Math.PI;
        if (gap > maxGap) maxGap = gap;
    }
    return maxGap;
}

test('P2R-C6-1: 30 mm sphere gets tightened 0.78x sloped rim and symmetric [48°, 63°] collar-* points with reinforcement contract', () => {
    const settings = { ...createDefaultAutoSupportSettings(), areaPerSupportMm2: 10 };
    const { mesh, island } = buildSphereCapFixture(30);
    try {
        const out = generateGridCandidates([island], settings, mesh, 'm-sphere', false, 30, 5.0, 3.0);

        const rCap = 15 * Math.SQRT1_2;
        const outerRimFill = out.filter(
            (c) => c.id.startsWith('fill-') && Math.hypot(c.tipPos.x, c.tipPos.y) >= rCap * 0.82,
        );
        const collars = out.filter((c) => c.id.startsWith('collar-'));
        assert.ok(
            outerRimFill.length >= 24,
            `0.78x rim tightening on 30 mm sphere should emit >= 24 outer fill-* rim tips (got ${outerRimFill.length})`,
        );
        assert.ok(
            collars.length >= 16,
            `30 mm sphere must emit >= 16 symmetric [48°, 63°] collar-* points (got ${collars.length})`,
        );

        const gapDeg = maxAzimuthGapDeg(collars.map((c) => c.tipPos));
        assert.ok(
            gapDeg <= 30.0,
            `collar-* azimuth coverage must be symmetric with max gap <= 30° (got ${gapDeg.toFixed(2)}°)`,
        );

        for (const c of collars) {
            assert.ok(!c.id.startsWith('fill-'), `collar id must not start with fill-: ${c.id}`);
            assert.ok(!c.id.includes(`-${island.id}-`), `collar id must not contain -${island.id}-: ${c.id}`);
            assert.equal(c.source, 'reinforcement', 'collar source must be reinforcement');
            assert.equal(c.priority, -1, 'collar priority must be -1');
            assert.equal(c.preResolved, true, 'collar preResolved must be true');

            const sn = c.surfaceNormal;
            assert.ok(sn, 'collar carries surfaceNormal');
            const nLen = Math.hypot(sn.x, sn.y, sn.z);
            const negNz = -sn.z / nLen;
            const angleDeg = (Math.acos(Math.min(1, Math.max(-1, negNz))) * 180) / Math.PI;
            assert.ok(
                angleDeg >= 47.9 && angleDeg <= 63.1,
                `collar surface normal angle must lie in [48°, 63°] (got ${angleDeg.toFixed(2)}°)`,
            );
            const r = Math.hypot(c.tipPos.x, c.tipPos.y);
            assert.ok(r > rCap, `collar radius (${r.toFixed(2)}) must lie outside 45° rim (${rCap.toFixed(2)})`);
        }
    } finally {
        mesh.geometry.dispose();
    }
});

test('P2R-C6-2: sharp flat vertical-walled box emits 0 spurious collar-* points', () => {
    const settings = createDefaultAutoSupportSettings();
    const geom = new THREE.BoxGeometry(20, 20, 10);
    geom.translate(0, 0, 15);
    geom.computeBoundingBox();
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    try {
        const voxels: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -10; x <= 10 + 1e-6; x += 0.25) {
            for (let y = -10; y <= 10 + 1e-6; y += 0.25) {
                voxels.push({ x, y, z: 10 });
            }
        }
        const boxIsland: DetectedIsland = {
            id: 'flat-box-20',
            source: 'overhang',
            steepFlat: false,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contact: new THREE.Vector3(0, 0, 10),
            baseZ: 10,
            maxZ: 10,
            areaMm2: 400,
            contactVoxels: footprintFromPoints(voxels),
            perimeterLoops: [[[-10, -10, 10], [10, -10, 10], [10, 10, 10], [-10, 10, 10]]],
        };

        const out = generateGridCandidates([boxIsland], settings, mesh, 'm-box', false, 10, 10, 3.0);
        const collars = out.filter((c) => c.id.startsWith('collar-'));
        assert.equal(collars.length, 0, `sharp vertical-walled box must emit 0 collar-* points (got ${collars.length})`);
    } finally {
        mesh.geometry.dispose();
    }
});
