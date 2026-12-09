import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { measurePoseStability, posedPositions } from '../autoSupport/poseStability';
import { computeStabilizationAnchors } from '../autoSupport/stabilization';

/** A 20mm box, face-down (centered at origin → the −Z face is the base). */
function faceDownBox(): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20));
    mesh.updateMatrixWorld(true);
    return mesh;
}

/** The same box rotated so the (−10,−10,−10) corner is the lowest point. */
function cornerDownBox(): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20));
    // Body diagonal (1,1,1) → (0,0,√3): rotate about (1,−1,0) by acos(1/√3).
    const axis = new THREE.Vector3(1, -1, 0).normalize();
    mesh.quaternion.setFromAxisAngle(axis, Math.acos(1 / Math.sqrt(3)));
    mesh.updateMatrixWorld(true);
    return mesh;
}

/** The same box rotated so a whole 20mm edge rests on the base (45° about X). */
function edgeDownBox(): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20));
    mesh.rotation.x = Math.PI / 4;
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('a face-down box is stable and needs no anchors', () => {
    assert.deepEqual(computeStabilizationAnchors(faceDownBox()), [], 'flat base → stable');
});

test('a corner-down box is unstable and gets a comb of anchors along its low edges', () => {
    const anchors = computeStabilizationAnchors(cornerDownBox());
    assert.ok(anchors.length >= 6, `comb, not a sparse tripod (got ${anchors.length})`);
    // Non-collinear: the projected hull of the anchors must have area.
    const pts = anchors.map((a) => new THREE.Vector2(a.x, a.y));
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const q = pts[(i + 1) % pts.length];
        area += p.x * q.y - q.x * p.y;
    }
    assert.ok(Math.abs(area) / 2 > 1, `anchors span a base (area ${(Math.abs(area) / 2).toFixed(1)})`);
});

test('an edge-down box is unstable and gets anchors on both sides', () => {
    const anchors = computeStabilizationAnchors(edgeDownBox());
    assert.ok(anchors.length >= 6, `edge gets a row plus flanking anchors (got ${anchors.length})`);
    // The anchors must not all lie on a single line (they broaden the edge).
    const xs = new Set(anchors.map((a) => Math.round(a.x * 10)));
    const ys = new Set(anchors.map((a) => Math.round(a.y * 10)));
    assert.ok(xs.size > 1 && ys.size > 1, 'anchors spread off the edge line');
});

/** 20 long × 2 thin × 60 tall blade, tilted 45° about X so a 20mm edge rests on the plate. */
function bladeOnEdge(): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(20, 2, 60));
    mesh.rotation.x = Math.PI / 4;
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('a tall blade on its edge gets buttresses up its faces', () => {
    const anchors = computeStabilizationAnchors(bladeOnEdge());
    const zs = anchors.map((a) => a.z);
    const rise = Math.max(...zs) - Math.min(...zs);
    assert.ok(rise > 6, `buttresses reach up the blade (got ${rise.toFixed(1)}mm rise, want > 6)`);
});

test('a small part below the bearing minimum is still covered', () => {
    // 2mm cube face-down: hull area 4mm² at the threshold is still stable.
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
    mesh.updateMatrixWorld(true);
    const anchors = computeStabilizationAnchors(mesh);
    assert.deepEqual(anchors, [], 'tiny but flat is stable');
});

/** A face-down 20mm box plus two collapsed triangles on one vertex 10mm below it. */
function boxWithStrayVertex(): THREE.Mesh {
    const base = new THREE.BoxGeometry(20, 20, 20);
    const positions = Array.from(base.getAttribute('position').array as ArrayLike<number>);
    // The box's bottom face is at z = -10; the defect sits 10mm under it.
    const stray = [40, 33.5, -20];
    for (let i = 0; i < 2; i++) {
        positions.push(0, 0, 0, ...stray, ...stray);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('a stray vertex does not decide where the part touches the plate', () => {
    // The defect (one vertex 10mm below the model on zero-area faces) must not
    // define the bearing locus: it used to empty the contact band, declare a
    // flat base unstable and climb the defect's own edges instead of the base.
    // A face-down box is stable either way once the defect is ignored.
    assert.deepEqual(
        computeStabilizationAnchors(boxWithStrayVertex()),
        [],
        'flat base stays stable despite the defect',
    );
});

test('HIGH-06: tilted plank on an X-aligned 1D bearing edge prioritizes tension flank normal to X-edge instead of biasing -X', () => {
    // 80mm wide (along X) × 8mm thick × 40mm tall plank, rotated -30° about X so it rests on
    // a single X-aligned 1D bearing edge (y ≈ -6.54, z ≈ -19.32) and leans strongly toward +Y.
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(80, 8, 40, 16, 1, 2));
    mesh.rotation.x = -Math.PI / 6;
    mesh.updateMatrixWorld(true);

    const worldPos = posedPositions(mesh);
    const index = mesh.geometry.getIndex()?.array as ArrayLike<number> | undefined;
    const stability = measurePoseStability(worldPos, index, 0, 0);
    assert.equal(stability.bearingEdges, 0);
    assert.ok(Math.abs(stability.pushDirDeg - 90) < 5, `tilted plank leans +Y (~90°), got ${stability.pushDirDeg}`);

    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length > 0);
    const zMin = Math.min(...anchors.map((a) => a.z));
    const stanceY = anchors.find((a) => Math.abs(a.z - zMin) < 1e-3)!.y;
    const raised = anchors.filter((a) => a.z - zMin > 0.5);
    assert.ok(raised.length > 0, 'emits raised buttress teeth');

    // Tension side is -Y (y < stanceY), opposite the +Y overhang push direction:
    const tensionCount = raised.filter((a) => a.y < stanceY - 0.1).length;
    const pushCount = raised.filter((a) => a.y > stanceY + 0.1).length;
    assert.ok(
        tensionCount > pushCount,
        `buttresses must prioritize -Y tension flank (${tensionCount}) over +Y overhang (${pushCount})`,
    );

    // Must NOT bias along -X (x < 0) vs +X (x > 0) from pushDirDeg = 0° fallback:
    const negX = raised.filter((a) => a.x < -0.5).length;
    const posX = raised.filter((a) => a.x > 0.5).length;
    assert.ok(
        Math.abs(negX - posX) <= 2,
        `buttresses along X-edge should be X-symmetric (-X: ${negX}, +X: ${posX})`,
    );
});

test('HIGH-06: symmetric X-aligned V-wedge aligns pushDirDeg normal to X-edge and avoids -X anchor bias', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(80, 20, 20, 16, 1, 1));
    mesh.rotation.x = Math.PI / 4;
    mesh.updateMatrixWorld(true);

    const worldPos = posedPositions(mesh);
    const index = mesh.geometry.getIndex()?.array as ArrayLike<number> | undefined;
    const stability = measurePoseStability(worldPos, index, 0, 0);
    assert.equal(stability.bearingEdges, 0);
    assert.ok(
        Math.abs(stability.pushDirDeg - 90) < 5 || Math.abs(stability.pushDirDeg - 270) < 5,
        `symmetric X-wedge pushDirDeg must be normal to X-edge (90° or 270°), got ${stability.pushDirDeg}`,
    );

    const anchors = computeStabilizationAnchors(mesh);
    const zMin = Math.min(...anchors.map((a) => a.z));
    const raised = anchors.filter((a) => a.z - zMin > 0.5);
    const negX = raised.filter((a) => a.x < -0.5).length;
    const posX = raised.filter((a) => a.x > 0.5).length;
    assert.ok(
        Math.abs(negX - posX) <= 2,
        `symmetric X-wedge buttresses must not bias -X (-X: ${negX}, +X: ${posX})`,
    );
});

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

function buildLiftedIcosphereMesh(diameterMm: number, subdivisions: number, zMinMm = 5.0): THREE.Mesh {
    const radius = diameterMm * 0.5;
    const tGold = (1 + Math.sqrt(5)) * 0.5;
    const normV = (x: number, y: number, z: number): [number, number, number] => {
        const l = Math.hypot(x, y, z);
        return [x / l, y / l, z / l];
    };
    const verts: Array<[number, number, number]> = [
        normV(-1, tGold, 0), normV(1, tGold, 0), normV(-1, -tGold, 0), normV(1, -tGold, 0),
        normV(0, -1, tGold), normV(0, 1, tGold), normV(0, -1, -tGold), normV(0, 1, -tGold),
        normV(tGold, 0, -1), normV(tGold, 0, 1), normV(-tGold, 0, -1), normV(-tGold, 0, 1),
    ];
    let faces: Array<[number, number, number]> = [
        [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
        [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
        [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
        [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
    ];
    for (let s = 0; s < subdivisions; s++) {
        const midCache = new Map<string, number>();
        const midpoint = (u: number, v: number): number => {
            const key = u < v ? `${u},${v}` : `${v},${u}`;
            const hit = midCache.get(key);
            if (hit !== undefined) return hit;
            const pu = verts[u]!;
            const pv = verts[v]!;
            const idx = verts.length;
            verts.push(normV(pu[0] + pv[0], pu[1] + pv[1], pu[2] + pv[2]));
            midCache.set(key, idx);
            return idx;
        };
        const next: Array<[number, number, number]> = [];
        for (const [a, b, c] of faces) {
            const ab = midpoint(a, b);
            const bc = midpoint(b, c);
            const ca = midpoint(c, a);
            next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
        }
        faces = next;
    }
    const pos = new Float32Array(verts.length * 3);
    for (let i = 0; i < verts.length; i++) {
        pos[i * 3] = verts[i]![0] * radius;
        pos[i * 3 + 1] = verts[i]![1] * radius;
        pos[i * 3 + 2] = verts[i]![2] * radius + radius + zMinMm;
    }
    const idx = new Uint32Array(faces.length * 3);
    for (let fi = 0; fi < faces.length; fi++) {
        const [i0, i1, i2] = faces[fi]!;
        const v0 = verts[i0]!, v1 = verts[i1]!, v2 = verts[i2]!;
        const cx = (v1[1] - v0[1]) * (v2[2] - v0[2]) - (v1[2] - v0[2]) * (v2[1] - v0[1]);
        const cy = (v1[2] - v0[2]) * (v2[0] - v0[0]) - (v1[0] - v0[0]) * (v2[2] - v0[2]);
        const cz = (v1[0] - v0[0]) * (v2[1] - v0[1]) - (v1[1] - v0[1]) * (v2[0] - v0[0]);
        const outward = cx * v0[0] + cy * v0[1] + cz * v0[2] >= 0;
        idx[fi * 3] = i0;
        idx[fi * 3 + 1] = outward ? i1 : i2;
        idx[fi * 3 + 2] = outward ? i2 : i1;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setIndex(new THREE.BufferAttribute(idx, 1));
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);
    return mesh;
}

test('P1-C10: C_3 apex-down cube places 0 stabilization anchors on 0°-dihedral flat-face diagonals and achieves exact 1:1:1 symmetry across the 3 rising 90° edges', () => {
    const mesh = cornerDownBox();
    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length >= 7, `expected apex + symmetric edge combs (got ${anchors.length})`);

    // World coordinates of the bottom corner (-10, -10, -10) and its 3 adjacent 90°-edge corners:
    const apex = new THREE.Vector3(-10, -10, -10).applyMatrix4(mesh.matrixWorld);
    const edgeEnds = [
        new THREE.Vector3(10, -10, -10).applyMatrix4(mesh.matrixWorld),
        new THREE.Vector3(-10, 10, -10).applyMatrix4(mesh.matrixWorld),
        new THREE.Vector3(-10, -10, 10).applyMatrix4(mesh.matrixWorld),
    ];

    const perEdgeCounts = [0, 0, 0];
    let apexCount = 0;
    for (const a of anchors) {
        const dApex = Math.hypot(a.x - apex.x, a.y - apex.y, a.z - apex.z);
        if (dApex < 1e-3) {
            apexCount++;
            continue;
        }
        const dists = edgeEnds.map((end) => pointToSegmentDist3D(a, apex, end));
        const minDist = Math.min(...dists);
        assert.ok(
            minDist < 1e-3,
            `anchor (${a.x.toFixed(3)}, ${a.y.toFixed(3)}, ${a.z.toFixed(3)}) lies ${minDist.toFixed(3)} mm off the 3 true 90° cube edges (leaked onto flat face diagonal!)`,
        );
        const edgeIdx = dists.indexOf(minDist);
        perEdgeCounts[edgeIdx]!++;
    }

    assert.equal(apexCount, 1, 'bottom apex emitted once');
    assert.ok(perEdgeCounts[0]! >= 2, `each rising 90° edge gets multiple anchors (got ${JSON.stringify(perEdgeCounts)})`);
    assert.equal(
        perEdgeCounts[0],
        perEdgeCounts[1],
        `exact 1:1:1 anchor count symmetry across rising edges 0 and 1 (${JSON.stringify(perEdgeCounts)})`,
    );
    assert.equal(
        perEdgeCounts[1],
        perEdgeCounts[2],
        `exact 1:1:1 anchor count symmetry across rising edges 1 and 2 (${JSON.stringify(perEdgeCounts)})`,
    );
});

test('P1-C10: lifted smooth 36 mm 32x16 UV sphere and 60 mm Ico4 sphere emit 0 tessellation-edge stabilization anchors', () => {
    // 1) Lifted (zMin = 5 mm) 36 mm 32x16 UV sphere (11.25° meridian dihedral < 15° crease threshold)
    const uvGeom = new THREE.SphereGeometry(18, 32, 16);
    const uvMesh = new THREE.Mesh(uvGeom);
    uvMesh.position.set(0, 0, 23); // z in [5..41 mm]
    uvMesh.updateMatrixWorld(true);
    const uvAnchors = computeStabilizationAnchors(uvMesh);
    assert.equal(
        uvAnchors.length,
        0,
        `lifted 36 mm 32x16 UV sphere must emit 0 tessellation stabilization anchors (got ${uvAnchors.length})`,
    );
    uvGeom.dispose();

    // 2) Lifted (zMin = 5 mm) 60 mm Ico4 sphere (~5.2° dihedral < 15° crease threshold)
    const ico60Mesh = buildLiftedIcosphereMesh(60, 4, 5.0);
    const icoAnchors = computeStabilizationAnchors(ico60Mesh);
    assert.equal(
        icoAnchors.length,
        0,
        `lifted 60 mm Ico4 sphere must emit 0 tessellation stabilization anchors (got ${icoAnchors.length})`,
    );
    ico60Mesh.geometry.dispose();
});

test('P1-C10: internal 90° concave valley creases are rejected while external convex ridges and open boundaries are kept', () => {
    // Extrude an L-shaped cross-section in Y (y in [-10..10]) resting on its bottom outer corner
    // (-10, y, 0) with an internal 90° concave valley running along (x = 0, y, z = 1.5) inside
    // the 2.0 mm bearing band.
    // 2D L-polygon in (X, Z) CCW (outward normals when extruded along +Y..-Y):
    // p0=(-10, 0), p1=(10, 0), p2=(10, 1.5), p3=(0, 1.5) [CONCAVE 90°], p4=(0, 25), p5=(-10, 25).
    const profile: Array<[number, number]> = [
        [-10, 0],
        [10, 0],
        [10, 1.5],
        [0, 1.5], // concave inner valley at z = 1.5 mm (within BEARING_BAND_MM = 2.0 of zMin = 0!)
        [0, 25],
        [-10, 25],
    ];
    // Rotate slightly so bearing hull is insufficient / lifted (zMin = 5 mm) to trigger stabilization:
    const zLift = 5.0;
    const tris: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        tris.push(...a, ...b, ...c);
    };
    const y0 = -6;
    const y1 = 6;
    for (let i = 0; i < profile.length; i++) {
        const [xA, zA] = profile[i]!;
        const [xB, zB] = profile[(i + 1) % profile.length]!;
        // Outward side wall for CCW XZ profile: (xA,y0,zA) -> (xA,y1,zA) -> (xB,y1,zB) has normal (zB-zA, 0, -(xB-xA))?
        // Check edge p0(-10,0)->p1(10,0): dx=20, dz=0 -> want outward normal (0, 0, -1):
        // (0, 12, 0) x (20, 12, 0) = (0, 0, -240) -> outward -Z!
        pushTri([xA, y0, zA + zLift], [xA, y1, zA + zLift], [xB, y1, zB + zLift]);
        pushTri([xA, y0, zA + zLift], [xB, y1, zB + zLift], [xB, y0, zB + zLift]);
    }
    // Triangulate L-caps at y0 (outward -Y) and y1 (outward +Y) into two rectangles:
    // Bottom horizontal leg: p0(-10,0), p1(10,0), p2(10,1.5), q(-10,1.5) — split at p3(0,1.5):
    // Use exact profile vertices so mesh is 100% manifold:
    // Cap triangles in CCW XZ: (p0, p1, p2), (p0, p2, p3), (p0, p3, p4), (p0, p4, p5)
    const capTris: Array<[number, number, number]> = [
        [0, 1, 2],
        [0, 2, 3],
        [0, 3, 4],
        [0, 4, 5],
    ];
    for (const [ia, ib, ic] of capTris) {
        const a = profile[ia]!, b = profile[ib]!, c = profile[ic]!;
        // In XZ, (b-a)x(c-a) along Y: (xB-xA)*(zC-zA) - (zB-zA)*(xC-xA) > 0 for CCW XZ,
        // so normal3D((x,y,z)) has ny = -((xB-xA)*(zC-zA) - (zB-zA)*(xC-xA)) < 0 (-Y outward at y0!).
        pushTri([a[0], y0, a[1] + zLift], [b[0], y0, b[1] + zLift], [c[0], y0, c[1] + zLift]);
        pushTri([a[0], y1, a[1] + zLift], [c[0], y1, c[1] + zLift], [b[0], y1, b[1] + zLift]);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(tris, 3));
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);

    const anchors = computeStabilizationAnchors(mesh);
    assert.ok(anchors.length > 0, 'lifted L-extrusion emits stabilization anchors on outer convex ridges');
    const valleyA = new THREE.Vector3(0, y0 + 0.5, 1.5 + zLift);
    const valleyB = new THREE.Vector3(0, y1 - 0.5, 1.5 + zLift);
    for (const a of anchors) {
        const dValley = pointToSegmentDist3D(a, valleyA, valleyB);
        assert.ok(
            dValley > 0.4,
            `interior of 90° concave valley edge must receive 0 stabilization anchors (got anchor at dist ${dValley.toFixed(3)} mm: ${JSON.stringify(a)})`,
        );
    }
    geom.dispose();
});
