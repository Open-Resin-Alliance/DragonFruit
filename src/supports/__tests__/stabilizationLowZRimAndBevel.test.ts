import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { computeStabilizationAnchors } from '../autoSupport/stabilization';

/**
 * Tilted high-segment cylinder puck (128 radial segments → 2.8125° per rim chord,
 * under the 3° collinear step threshold) resting on its curved bottom rim.
 */
function buildTiltedSharpPuck(radiusMm: number, heightMm: number, radialSegments: number, tiltDeg: number): THREE.Mesh {
    // CylinderGeometry is Y-up; rotate +90° about X so cylinder axis is Z, then tilt about X.
    const geom = new THREE.CylinderGeometry(radiusMm, radiusMm, heightMm, radialSegments, 1, false);
    geom.rotateX(Math.PI / 2);
    const mesh = new THREE.Mesh(geom);
    mesh.rotation.x = (tiltDeg * Math.PI) / 180;
    mesh.position.set(0, 0, 20); // lifted so stabilization is guaranteed active
    mesh.updateMatrixWorld(true);
    return mesh;
}

/**
 * Tilted circular puck whose bottom rim is a multi-step convex micro-bevel
 * (all rim dihedrals in [3°, 15°), total strip width <= 0.75 mm, cumulative turn >= 35°).
 * Top rim is also beveled so NO edge anywhere on the mesh exceeds 15°.
 */
function buildMicroBeveledPuck(
    radiusMm: number,
    heightMm: number,
    radialSegments: number,
    bevelSteps: number,
    bevelRadiusMm: number,
    tiltDeg: number,
): THREE.Mesh {
    // Build a closed surface of revolution in (r, z) from bottom center to top center:
    // Bottom center (0, 0) -> bottom bevel arc (from r = R - br, z = 0 to r = R, z = br)
    // -> top bevel arc (from r = R, z = H - br to r = R - br, z = H) -> top center (0, H).
    const ringProfile: Array<[number, number]> = [];
    for (let i = 0; i <= bevelSteps; i++) {
        // Angle from -pi/2 (bottom flat) to 0 (vertical wall)
        const a = -Math.PI / 2 + (i / bevelSteps) * (Math.PI / 2);
        const r = (radiusMm - bevelRadiusMm) + bevelRadiusMm * Math.cos(a);
        const z = bevelRadiusMm + bevelRadiusMm * Math.sin(a);
        ringProfile.push([r, z]);
    }
    for (let i = 0; i <= bevelSteps; i++) {
        // Angle from 0 (vertical wall) to +pi/2 (top flat)
        const a = (i / bevelSteps) * (Math.PI / 2);
        const r = (radiusMm - bevelRadiusMm) + bevelRadiusMm * Math.cos(a);
        const z = (heightMm - bevelRadiusMm) + bevelRadiusMm * Math.sin(a);
        ringProfile.push([r, z]);
    }

    const verts: number[] = [];
    const indices: number[] = [];

    // Bottom center = 0, top center = 1
    verts.push(0, 0, 0);
    verts.push(0, 0, heightMm);

    const ringStart = (ri: number) => 2 + ri * radialSegments;
    for (const [r, z] of ringProfile) {
        for (let s = 0; s < radialSegments; s++) {
            const theta = (s / radialSegments) * Math.PI * 2;
            verts.push(r * Math.cos(theta), r * Math.sin(theta), z);
        }
    }

    // Bottom cap fan (outward normal -Z): (0, next, curr)
    const firstRing = ringStart(0);
    for (let s = 0; s < radialSegments; s++) {
        const sNext = (s + 1) % radialSegments;
        indices.push(0, firstRing + sNext, firstRing + s);
    }

    // Side & bevel strips (outward normal +R / bevel normal):
    for (let ri = 0; ri < ringProfile.length - 1; ri++) {
        const r0 = ringStart(ri);
        const r1 = ringStart(ri + 1);
        for (let s = 0; s < radialSegments; s++) {
            const sNext = (s + 1) % radialSegments;
            const a = r0 + s;
            const b = r0 + sNext;
            const c = r1 + sNext;
            const d = r1 + s;
            indices.push(a, b, c, a, c, d);
        }
    }

    // Top cap fan (outward normal +Z): (1, curr, next)
    const lastRing = ringStart(ringProfile.length - 1);
    for (let s = 0; s < radialSegments; s++) {
        const sNext = (s + 1) % radialSegments;
        indices.push(1, lastRing + s, lastRing + sNext);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geom.setIndex(indices);
    const mesh = new THREE.Mesh(geom);
    mesh.rotation.x = (tiltDeg * Math.PI) / 180;
    mesh.position.set(0, 0, 20); // lifted so stabilization is active
    mesh.updateMatrixWorld(true);
    return mesh;
}

function subdividedCornerDownBox(segments: number): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20, segments, segments, segments));
    const axis = new THREE.Vector3(1, -1, 0).normalize();
    mesh.quaternion.setFromAxisAngle(axis, Math.acos(1 / Math.sqrt(3)));
    mesh.updateMatrixWorld(true);
    return mesh;
}

function pointToSegmentDist3D(
    p: { x: number; y: number; z: number },
    a: THREE.Vector3,
    b: THREE.Vector3,
): number {
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const abz = b.z - a.z;
    const abLenSq = abx * abx + aby * aby + abz * abz;
    if (abLenSq <= 1e-12) return Math.hypot(p.x - a.x, p.y - a.y, p.z - a.z);
    const t = Math.min(1, Math.max(0, ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / abLenSq));
    return Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t), p.z - (a.z + abz * t));
}

test('P2R-C2: 128-segment circular disk rim does not collapse under collinear chaining and preserves dense low-Z rim coverage', () => {
    const mesh = buildTiltedSharpPuck(18, 6, 128, 12);
    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length >= 10, `expected dense circular rim coverage (got ${anchors.length})`);

    const zMin = Math.min(...anchors.map((a) => a.z));
    const lowRim = anchors.filter((a) => a.z - zMin <= 2.1);
    assert.ok(lowRim.length >= 8, `expected >= 8 low-Z circular rim anchors (got ${lowRim.length})`);

    // Anchors must span a wide lateral arc in X (not collapsed onto a single straight chord).
    const xs = lowRim.map((a) => a.x);
    const xSpan = Math.max(...xs) - Math.min(...xs);
    assert.ok(xSpan >= 18, `low-Z circular rim anchors must span wide X arc (got ${xSpan.toFixed(1)} mm)`);
    mesh.geometry.dispose();
});

test('P2R-C2: low-Z micro-beveled circular rim ([3°, 15°) edges, strip width <= 0.75 mm, cumulative >= 35°) is detected', () => {
    // 8 bevel steps over 90° → 11.25° per edge (< 15° hard crease), bevelRadius = 0.35 mm → arc width ≈ 0.55 mm <= 0.75 mm.
    const mesh = buildMicroBeveledPuck(16, 8, 64, 8, 0.35, 10);
    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length >= 8, `micro-beveled circular rim must emit bottom-rim anchors (got ${anchors.length})`);

    const zMin = Math.min(...anchors.map((a) => a.z));
    const lowRim = anchors.filter((a) => a.z - zMin <= 2.5);
    assert.ok(lowRim.length >= 6, `expected >= 6 low-Z anchors on micro-beveled rim (got ${lowRim.length})`);
    mesh.geometry.dispose();
});

test('P2R-C2: gently tilted 10°/10° cube splits zMin+2.0mm crossing edges (horizSpanMm >= 4.0) into dense low-Z bearing-band corner gradient', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(30, 30, 30));
    mesh.rotation.x = (10 * Math.PI) / 180;
    mesh.rotation.y = (10 * Math.PI) / 180;
    mesh.position.set(0, 0, 25); // lifted so stabilization runs on broad tilted corner
    mesh.updateMatrixWorld(true);

    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length >= 12, `expected dense bearing-band + climb anchors (got ${anchors.length})`);

    const zMin = Math.min(...anchors.map((a) => a.z));
    const bearingBand = anchors.filter((a) => a.z - zMin <= 2.05);
    const upperClimb = anchors.filter((a) => a.z - zMin > 2.5);

    // Two bottom edges rise at ~10°, each having ~11.3 mm horizontal reach within 2.0 mm Z → dense bearing teeth,
    // while upper climb edges use sparse 8 mm buttress spacing (bearingBand >= upperClimb).
    assert.ok(
        bearingBand.length >= 8,
        `broad bearing-band crossing must emit dense low-Z teeth (got ${bearingBand.length})`,
    );
    assert.ok(upperClimb.length >= 2, `upper climb buttresses still emitted (got ${upperClimb.length})`);
    assert.ok(
        bearingBand.length >= upperClimb.length,
        `broad bearing-band split concentrates dense teeth in low-Z band (${bearingBand.length}) vs sparse upper climb (${upperClimb.length})`,
    );
    // Verify the low-Z teeth span a genuine Z-gradient across [0, 2.0] mm above zMin.
    const maxBearingZ = Math.max(...bearingBand.map((a) => a.z - zMin));
    assert.ok(maxBearingZ >= 1.2, `bearing-band teeth form a corner Z-gradient up to ~2mm (got ${maxBearingZ.toFixed(2)} mm)`);
    mesh.geometry.dispose();
});

test('P2R-C2: P1-C10 C_3 symmetry holds on seg=12 subdivided cornerDownBox (horizSpanMm ~2.83 < 4.0) with 0 flat-face diagonal leaks', () => {
    const mesh = subdividedCornerDownBox(12);
    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length >= 7, `expected apex + symmetric edge combs (got ${anchors.length})`);

    const apex = new THREE.Vector3(-10, -10, -10).applyMatrix4(mesh.matrixWorld);
    const edgeEnds = [
        new THREE.Vector3(10, -10, -10).applyMatrix4(mesh.matrixWorld),
        new THREE.Vector3(-10, 10, -10).applyMatrix4(mesh.matrixWorld),
        new THREE.Vector3(-10, -10, 10).applyMatrix4(mesh.matrixWorld),
    ];

    const perEdgeCounts = [0, 0, 0];
    let apexCount = 0;
    for (const a of anchors) {
        if (Math.hypot(a.x - apex.x, a.y - apex.y, a.z - apex.z) < 1e-3) {
            apexCount++;
            continue;
        }
        const dists = edgeEnds.map((end) => pointToSegmentDist3D(a, apex, end));
        const minDist = Math.min(...dists);
        assert.ok(minDist < 1e-3, `seg=12 anchor leaked ${minDist.toFixed(3)} mm off true 90° edges`);
        perEdgeCounts[dists.indexOf(minDist)]!++;
    }

    assert.equal(apexCount, 1);
    assert.equal(perEdgeCounts[0], perEdgeCounts[1], `1:1:1 symmetry (${JSON.stringify(perEdgeCounts)})`);
    assert.equal(perEdgeCounts[1], perEdgeCounts[2], `1:1:1 symmetry (${JSON.stringify(perEdgeCounts)})`);
    mesh.geometry.dispose();
});
