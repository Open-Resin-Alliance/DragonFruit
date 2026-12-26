import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { probeAngledShortBridge } from '../PlacementLogic/shortBridgeProbe';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import type { Vec3 } from '../types';

function makeMesh(geoms: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const normalized = geoms.map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const soup = normalized.length === 1 ? normalized[0] : mergeGeometries(normalized)!;
    soup.computeVertexNormals();
    accelerateGeometry(soup);
    const mesh = new THREE.Mesh(soup);
    mesh.updateMatrixWorld(true);
    return mesh;
}

/** Watertight frustum/cone along Z with outward normals. */
function makeDownwardConeGeometry(
    cx: number,
    cy: number,
    zBottom: number,
    zTop: number,
    rBottom: number,
    rTop: number,
    segments = 12,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    const botRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        topRing.push([cx + c * rTop, cy + s * rTop, zTop]);
        botRing.push([cx + c * rBottom, cy + s * rBottom, zBottom]);
    }
    const topCenter: [number, number, number] = [cx, cy, zTop];
    const botCenter: [number, number, number] = [cx, cy, zBottom];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        if (rBottom > 1e-6) {
            pushTri(botCenter, botRing[next], botRing[i]);
            pushTri(botRing[i], botRing[next], topRing[next]);
            pushTri(botRing[i], topRing[next], topRing[i]);
        } else {
            pushTri(botCenter, topRing[next], topRing[i]);
        }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return geom;
}

test('4D-2 probeAngledShortBridge escapes 0.35 mm spike flank via tiered offset and hits sloped lower body', () => {
    // 70 deg downward cone spike at (0, 0, 12.0) beside a solid sloped body ledge
    // at x in [0.9, 5.0], z in [6.0, 10.6] rotated gently so floor/wall normal z >= 0.35.
    const spike = makeDownwardConeGeometry(0, 0, 12.0, 14.0, 0.0, 0.72, 12);
    const body = new THREE.BoxGeometry(5.0, 6.0, 3.0).rotateY(-0.35).translate(2.2, 0, 8.2);
    const mesh = makeMesh([spike, body]);

    const hit = probeAngledShortBridge({
        mesh,
        aPos: { x: 0, y: 0, z: 12.0 },
        aNormal: { x: 0, y: 0, z: -1 },
        twigRadiusMm: 0.11,
        minSpanMm: 0.8,
        maxSpanMm: 5.0,
        minDropZMm: 0.50,
        maxCantDeg: 45,
        requireInteriorBacking: true,
    });

    assert.ok(hit, 'angled short-bridge probe must find clean landing on lower sloped body');
    assert.ok(hit.spanMm >= 0.8 && hit.spanMm <= 5.0, `span ${hit.spanMm} within [0.8, 5.0]`);
    assert.ok(hit.bPos.z <= 12.0 - 0.50, `landing z=${hit.bPos.z} drops >= 0.50 mm`);
    assert.ok(hit.cantDeg <= 45, `cant ${hit.cantDeg}° <= 45°`);
    assert.ok(hit.bNormal.z >= 0.35, `prefers upward/floor-like normal, got ${hit.bNormal.z}`);
});

test('4D-2 probeAngledShortBridge rejects downward ceilings, hollow shells without interior backing, and obstructed spans', () => {
    // 1) Downward ceiling facing (0, 0, -1) directly below spike -> must reject (bNormal.z < -0.20)
    // Put an upside-down thin triangle at z=9.5 (normal = -Z, no upward face above it)
    const ceilingTri = new THREE.BufferGeometry();
    ceilingTri.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([-3, -3, 9.5, 3, 3, 9.5, 3, -3, 9.5, -3, -3, 9.5, -3, 3, 9.5, 3, 3, 9.5], 3),
    );
    const openCeilingMesh = makeMesh([makeDownwardConeGeometry(0, 0, 12.0, 14.0, 0, 0.7, 12), ceilingTri]);
    assert.equal(
        probeAngledShortBridge({
            mesh: openCeilingMesh,
            aPos: { x: 0, y: 0, z: 12.0 },
            aNormal: { x: 0, y: 0, z: -1 },
            twigRadiusMm: 0.11,
            minSpanMm: 0.8,
            maxSpanMm: 5.0,
            minDropZMm: 0.50,
            maxCantDeg: 45,
            requireInteriorBacking: true,
        }),
        null,
        'ceiling facing -Z (bNormal.z = -1) must be rejected',
    );

    // 2) Thin 0.10 mm shell (z in [9.40, 9.50]) lacking 0.25 mm interior solid backing -> SDF(9.25) = +0.15 > 0 -> reject
    const hollowMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.0, 0, 0.7, 12),
        new THREE.BoxGeometry(6, 6, 0.10).translate(0, 0, 9.45),
    ]);
    assert.equal(
        probeAngledShortBridge({
            mesh: hollowMesh,
            aPos: { x: 0, y: 0, z: 12.0 },
            aNormal: { x: 0, y: 0, z: -1 },
            twigRadiusMm: 0.11,
            minSpanMm: 0.8,
            maxSpanMm: 5.0,
            minDropZMm: 0.50,
            maxCantDeg: 45,
            requireInteriorBacking: true,
        }),
        null,
        '0.10 mm thin shell lacking 0.25 mm interior solid backing must be rejected',
    );

    // 3) Mid-span obstacle directly blocking vertical drop -> isBridgeClear / collision blocks it
    const occludedMesh = makeMesh([
        makeDownwardConeGeometry(0, 0, 12.0, 14.0, 0, 0.6, 12),
        new THREE.BoxGeometry(2.0, 2.0, 1.0).translate(0, 0, 8.5),
    ]);
    let seenB: Vec3 | null = null;
    assert.equal(
        probeAngledShortBridge({
            mesh: occludedMesh,
            aPos: { x: 0, y: 0, z: 12.0 },
            aNormal: { x: 0, y: 0, z: -1 },
            twigRadiusMm: 0.11,
            minSpanMm: 0.8,
            maxSpanMm: 5.0,
            minDropZMm: 0.50,
            maxCantDeg: 45,
            requireInteriorBacking: true,
            isBridgeClear: (_a, b) => {
                seenB = b;
                return false;
            },
        }),
        null,
        'isBridgeClear returning false rejects landing candidate',
    );
    assert.ok(seenB, 'isBridgeClear callback was invoked for clean candidate');
});
