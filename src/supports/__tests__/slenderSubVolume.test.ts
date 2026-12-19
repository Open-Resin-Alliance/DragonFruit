import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { SYNTHETIC_CORPUS } from '../../../scripts/bench-auto-support-corpus';
import {
    detectSlenderSubVolumes,
    type SubVolumeBranch,
} from '../autoSupport/slenderSubVolume';
import {
    extractMeshContourSlices,
    extractRepresentativeLayers,
} from '../autoSupport/tractionOptimization';

function makeMesh(geometry: THREE.BufferGeometry): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function boxAt(
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number,
): THREE.BufferGeometry {
    const geom = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0)
        .translate((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5)
        .toNonIndexed();
    geom.deleteAttribute('normal');
    geom.deleteAttribute('uv');
    return geom;
}

/**
 * Watertight prism extruded from `z0` to `z1` over a 2D annulus or open C-arc.
 * Triangles are outward-oriented in Three.js right-handed CCW winding.
 */
function makeAnnularArcGeometry(
    rIn: number,
    rOut: number,
    z0: number,
    z1: number,
    startDeg: number,
    endDeg: number,
    segments: number,
): THREE.BufferGeometry {
    const fullCircle = Math.abs(endDeg - startDeg - 360) < 1e-6;
    const step = ((endDeg - startDeg) * Math.PI) / 180 / segments;
    const startRad = (startDeg * Math.PI) / 180;
    const positions: number[] = [];

    const pushTri = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        cx: number, cy: number, cz: number,
    ) => {
        positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    };

    const pushQuad = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        cx: number, cy: number, cz: number,
        dx: number, dy: number, dz: number,
    ) => {
        pushTri(ax, ay, az, bx, by, bz, cx, cy, cz);
        pushTri(ax, ay, az, cx, cy, cz, dx, dy, dz);
    };

    for (let i = 0; i < segments; i++) {
        const a0 = startRad + i * step;
        const a1 = fullCircle && i === segments - 1 ? startRad : startRad + (i + 1) * step;
        const c0 = Math.cos(a0), s0 = Math.sin(a0);
        const c1 = Math.cos(a1), s1 = Math.sin(a1);

        const ox0 = rOut * c0, oy0 = rOut * s0;
        const ox1 = rOut * c1, oy1 = rOut * s1;
        const ix0 = rIn * c0, iy0 = rIn * s0;
        const ix1 = rIn * c1, iy1 = rIn * s1;

        // Outer wall (outward normal)
        pushQuad(ox0, oy0, z0, ox1, oy1, z0, ox1, oy1, z1, ox0, oy0, z1);
        // Inner wall (normal pointing inward toward hole center)
        pushQuad(ix1, iy1, z0, ix0, iy0, z0, ix0, iy0, z1, ix1, iy1, z1);
        // Top cap (+Z)
        pushQuad(ix0, iy0, z1, ox0, oy0, z1, ox1, oy1, z1, ix1, iy1, z1);
        // Bottom cap (-Z)
        pushQuad(ox0, oy0, z0, ix0, iy0, z0, ix1, iy1, z0, ox1, oy1, z0);
    }

    if (!fullCircle) {
        const aStart = startRad;
        const aEnd = startRad + segments * step;
        const cs = Math.cos(aStart), ss = Math.sin(aStart);
        const ce = Math.cos(aEnd), se = Math.sin(aEnd);
        pushQuad(
            rIn * cs, rIn * ss, z0,
            rOut * cs, rOut * ss, z0,
            rOut * cs, rOut * ss, z1,
            rIn * cs, rIn * ss, z1,
        );
        pushQuad(
            rOut * ce, rOut * se, z0,
            rIn * ce, rIn * se, z0,
            rIn * ce, rIn * se, z1,
            rOut * ce, rOut * se, z1,
        );
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    return geom;
}

/**
 * Watertight 60-deg sheared rectangular prism along +X as Z rises from z0 to z1.
 * Keeps every horizontal cross-section an exact `widthX x widthY` rectangle.
 */
function makeShearedPrismGeometry(
    cxStart: number,
    cy: number,
    widthX: number,
    widthY: number,
    z0: number,
    z1: number,
    dxPerDz: number,
): THREE.BufferGeometry {
    const hx = widthX * 0.5;
    const hy = widthY * 0.5;
    const cxEnd = cxStart + (z1 - z0) * dxPerDz;
    const b0 = [cxStart - hx, cy - hy, z0] as const;
    const b1 = [cxStart + hx, cy - hy, z0] as const;
    const b2 = [cxStart + hx, cy + hy, z0] as const;
    const b3 = [cxStart - hx, cy + hy, z0] as const;
    const t0 = [cxEnd - hx, cy - hy, z1] as const;
    const t1 = [cxEnd + hx, cy - hy, z1] as const;
    const t2 = [cxEnd + hx, cy + hy, z1] as const;
    const t3 = [cxEnd - hx, cy + hy, z1] as const;

    const p: number[] = [];
    const quad = (
        a: readonly [number, number, number],
        b: readonly [number, number, number],
        c: readonly [number, number, number],
        d: readonly [number, number, number],
    ) => {
        p.push(...a, ...b, ...c, ...a, ...c, ...d);
    };
    quad(b0, b1, t1, t0);
    quad(b1, b2, t2, t1);
    quad(b2, b3, t3, t2);
    quad(b3, b0, t0, t3);
    quad(t0, t1, t2, t3);
    quad(b3, b2, b1, b0);

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    return geom;
}

test('Opt D: vertical blade and 30-deg rotated 2.0x0.6 mm bar match analytic moments and weakAxisXy within <=5% of Opt A', () => {
    const bladeGeom = boxAt(-1.0, 1.0, -0.05, 0.05, 0.0, 5.0);
    const bladeBranches = detectSlenderSubVolumes(makeMesh(bladeGeom));
    assert.equal(bladeBranches.length, 1);
    const blade = bladeBranches[0];
    assert.equal(blade.grounded, true);
    assert.equal(blade.bottomAnchored, true);
    assert.equal(blade.splitFromParent, false);
    assert.equal(blade.mergedIntoRoot, false);
    assert.equal(blade.hasInteriorHole, false);
    assert.ok(blade.hSpanMm >= 4.9, `expected hSpanMm >= 4.9, got ${blade.hSpanMm}`);
    assert.ok(Math.abs(blade.widthMajorMm - 2.0) < 0.02);
    assert.ok(Math.abs(blade.thicknessMinorMm - 0.10) < 0.01);
    assert.ok(blade.iMinP10Mm4 > 0, 'thin 0.10 mm blade must have positive iMinP10Mm4');
    assert.ok(Math.abs(blade.iMinP10Mm4 - (2.0 * Math.pow(0.10, 3)) / 12) < 1e-6);

    const theta = Math.PI / 6; // +30 deg
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    const barGeom = new THREE.BoxGeometry(2.0, 0.6, 5.0)
        .rotateZ(theta)
        .translate(2.0, 2.0, 2.5)
        .toNonIndexed();
    const barBranches = detectSlenderSubVolumes(makeMesh(barGeom));
    assert.equal(barBranches.length, 1);
    const bar = barBranches[0];
    assert.ok(Math.abs(bar.cBirthXy[0] - 2.0) < 1e-3);
    assert.ok(Math.abs(bar.cBirthXy[1] - 2.0) < 1e-3);
    assert.ok(Math.abs(bar.widthMajorMm - 2.0) <= 2.0 * 0.05, `widthMajorMm=${bar.widthMajorMm}`);
    assert.ok(Math.abs(bar.thicknessMinorMm - 0.6) <= 0.6 * 0.05, `thicknessMinorMm=${bar.thicknessMinorMm}`);

    const expectedIMax = (0.6 * Math.pow(2.0, 3)) / 12; // 0.40
    const expectedIMin = (2.0 * Math.pow(0.6, 3)) / 12; // 0.036
    assert.ok(Math.abs(bar.iMaxP50Mm4 - expectedIMax) / expectedIMax <= 0.05, `iMax=${bar.iMaxP50Mm4}`);
    assert.ok(Math.abs(bar.iMinP10Mm4 - expectedIMin) / expectedIMin <= 0.05, `iMin=${bar.iMinP10Mm4}`);

    const dotMajor = Math.abs(bar.weakAxisXy[0] * cosT + bar.weakAxisXy[1] * sinT);
    assert.ok(dotMajor < 0.03, `weakAxisXy ${bar.weakAxisXy} must be perpendicular to +30deg major axis`);
    assert.ok(Math.abs(Math.hypot(bar.weakAxisXy[0], bar.weakAxisXy[1]) - 1) < 1e-6);
    assert.ok(bar.slices.length > 0);
    const sliceContour = bar.slices[0].contourXy;
    assert.ok(sliceContour && sliceContour.length >= 6 && sliceContour.length <= 64 && sliceContour.length % 2 === 0);
});

test('Opt D: closed hollow annulus subtracts CW cavity (hasInteriorHole=true) while open C-crescent and sub-noise pinhole keep hasInteriorHole=false', () => {
    const rIn = 0.7;
    const rOut = 1.4;
    const annulusGeom = makeAnnularArcGeometry(rIn, rOut, 0, 5.0, 0, 360, 64);
    const annulusBranches = detectSlenderSubVolumes(makeMesh(annulusGeom));
    assert.equal(annulusBranches.length, 1);
    const annulus = annulusBranches[0];
    assert.equal(annulus.hasInteriorHole, true);
    assert.ok(annulus.slices.every((s) => s.hasHole));

    const expectedArea = Math.PI * (rOut * rOut - rIn * rIn);
    const expectedIMom = (Math.PI / 4) * (Math.pow(rOut, 4) - Math.pow(rIn, 4));
    assert.ok(
        Math.abs(annulus.areaP50Mm2 - expectedArea) / expectedArea < 0.02,
        `annulus areaP50=${annulus.areaP50Mm2} expected ${expectedArea}`,
    );
    assert.ok(
        Math.abs(annulus.iMinP10Mm4 - expectedIMom) / expectedIMom < 0.03,
        `annulus iMin=${annulus.iMinP10Mm4} expected ${expectedIMom}`,
    );

    // Open C-crescent (40-deg gap) -> single CCW loop, no interior hole
    const crescentGeom = makeAnnularArcGeometry(rIn, rOut, 0, 5.0, 20, 340, 60);
    const crescentBranches = detectSlenderSubVolumes(makeMesh(crescentGeom));
    assert.equal(crescentBranches.length, 1);
    assert.equal(crescentBranches[0].hasInteriorHole, false);
    assert.ok(crescentBranches[0].slices.every((s) => !s.hasHole));

    // Tiny pinhole cavity (area = pi * 0.08^2 = 0.0201 < 0.04 mm^2) -> ignored
    const pinholeGeom = makeAnnularArcGeometry(0.08, 1.0, 0, 5.0, 0, 360, 32);
    const pinholeBranches = detectSlenderSubVolumes(makeMesh(pinholeGeom));
    assert.equal(pinholeBranches.length, 1);
    assert.equal(pinholeBranches[0].hasInteriorHole, false);
});

test('Opt D: 60-deg tilted rapier merges into grounded hilt and proximity fallback chains without stealing', () => {
    const tan60 = Math.tan((60 * Math.PI) / 180);
    const hilt = boxAt(10.0, 12.5, 0.4, 1.6, 0.0, 7.0);
    // Start at z=0.52 (ungrounded) around x=1.5 and rise at 60 deg until entering hilt at z=5.7..6.0
    const rapier = makeShearedPrismGeometry(1.5, 1.0, 0.8, 0.5, 0.52, 5.9, tan60);
    const merged = mergeGeometries([hilt, rapier])!;
    const branches = detectSlenderSubVolumes(makeMesh(merged));
    assert.equal(branches.length, 2);

    const rapierBranch = branches.find((b) => !b.grounded && !b.bottomAnchored);
    assert.ok(rapierBranch, 'expected floating 60-deg tilted rapier branch');
    assert.equal(rapierBranch.mergedIntoRoot, true);
    assert.equal(rapierBranch.splitFromParent, false);
    assert.ok(rapierBranch.hSpanMm >= 3.5);
    assert.ok(rapierBranch.volMm3 >= 0.8);
    assert.ok(
        Math.abs(rapierBranch.axisUnit[2] - 0.5) < 0.08,
        `expected 60-deg axisUnit.z ~= 0.5, got ${rapierBranch.axisUnit[2]}`,
    );

    // Thin 0.10 mm tilted blade (zero direct XY overlap across 0.25 mm Z steps) next to a vertical column
    // at 0.40 mm separation: directly-overlapping vertical column must NOT steal proximity link.
    const column = boxAt(0.5, 1.5, 0.5, 3.5, 0.0, 5.0);
    const thinTilted = makeShearedPrismGeometry(1.95, 2.0, 0.10, 2.0, 0.0, 5.0, 0.35 / 0.25);
    const proxBranches = detectSlenderSubVolumes(makeMesh(mergeGeometries([column, thinTilted])!));
    assert.equal(proxBranches.length, 2);
    const thinBranch = proxBranches.find((b) => b.thicknessMinorMm < 0.15);
    assert.ok(thinBranch, 'thin tilted blade chained via proximity fallback');
    assert.ok(thinBranch.hSpanMm >= 4.5);
    assert.equal(thinBranch.mergedIntoRoot, false);

    // True 3D rotated (rotateY 60 deg) rapier joining a vertical grounded hilt
    const hilt3D = boxAt(8.5, 11.0, -0.6, 0.6, 0.0, 7.0);
    const rapierBox = new THREE.BoxGeometry(0.6, 0.5, 9.0)
        .rotateY((60 * Math.PI) / 180)
        .translate(5.0, 0.0, 3.4)
        .toNonIndexed();
    rapierBox.deleteAttribute('normal');
    rapierBox.deleteAttribute('uv');
    const branches3D = detectSlenderSubVolumes(makeMesh(mergeGeometries([hilt3D, rapierBox])!));
    assert.equal(branches3D.length, 2);
    const r3d = branches3D.find((b) => !b.grounded);
    assert.ok(r3d && r3d.mergedIntoRoot && Math.abs(r3d.axisUnit[2] - 0.5) < 0.08);
});

test('Opt D: k->1 merge prefers grounded root over larger ungrounded branch (Opt A dominance)', () => {
    // Small grounded root (0.5x0.5, vol ~ 1.0) vs larger ungrounded branch born at z=0.25 (1.0x1.0, vol ~ 3.75)
    const smallRoot = boxAt(0.5, 1.0, 0.5, 1.0, 0.0, 4.0);
    const largeFloating = boxAt(2.0, 3.0, 0.5, 1.5, 0.25, 4.0);
    const topMerge = boxAt(0.5, 3.0, 0.5, 1.5, 4.0, 6.0);
    const branches = detectSlenderSubVolumes(makeMesh(mergeGeometries([smallRoot, largeFloating, topMerge])!));
    assert.equal(branches.length, 2);
    const root = branches.find((b) => b.grounded);
    const floating = branches.find((b) => !b.grounded);
    assert.ok(root && floating);
    assert.equal(root.mergedIntoRoot, false, 'grounded root survives k->1 merge');
    assert.equal(floating.mergedIntoRoot, true, 'larger floating branch merges into grounded root');
});

test('Opt D: solid pin inside hollow annulus hole stays a separate component without false merge', () => {
    const outerAnnulus = makeAnnularArcGeometry(1.2, 2.0, 0, 5.0, 0, 360, 48);
    const innerPin = boxAt(-0.4, 0.4, -0.4, 0.4, 0.0, 5.0);
    const branches = detectSlenderSubVolumes(makeMesh(mergeGeometries([outerAnnulus, innerPin])!));
    assert.equal(branches.length, 2, 'outer annulus and inner solid pin inside its hole stay 2 distinct branches');
    const ring = branches.find((b) => b.hasInteriorHole);
    const pin = branches.find((b) => !b.hasInteriorHole);
    assert.ok(ring && pin);
    assert.ok(Math.abs(pin.areaP50Mm2 - 0.64) < 0.02);
    const expectedRingArea = Math.PI * (2.0 * 2.0 - 1.2 * 1.2);
    assert.ok(Math.abs(ring.areaP50Mm2 - expectedRingArea) / expectedRingArea < 0.03);
});

test('Opt D: parallel shells across 0.30..1.50 mm gaps never cross-link or falsely merge by AABB', () => {
    for (const gapMm of [0.30, 0.50, 1.00, 1.50]) {
        const left = boxAt(0.0, 1.0, 0.0, 2.5, 0.0, 5.0);
        const right = boxAt(1.0 + gapMm, 2.0 + gapMm, 0.0, 2.5, 0.0, 5.0);
        const rotated = mergeGeometries([left, right])!.rotateZ((40 * Math.PI) / 180);
        const branches = detectSlenderSubVolumes(makeMesh(rotated));
        assert.equal(branches.length, 2, `gap=${gapMm} mm must stay 2 separate unmerged branches`);
        assert.ok(branches.every((b) => b.grounded && !b.mergedIntoRoot));
    }
});

test('Opt D: upward 1->2 split (dominant + minor) and symmetric tie 1->2 split match Opt A', () => {
    const trunk = boxAt(1.5, 5.5, 1.0, 2.0, 0.0, 1.0);
    const dominantChild = boxAt(1.5, 4.0, 1.0, 2.0, 1.0, 6.0);
    const minorChild = boxAt(4.7, 5.5, 1.0, 2.0, 1.0, 6.0);
    const splitMesh = makeMesh(mergeGeometries([trunk, dominantChild, minorChild])!);
    const branches = detectSlenderSubVolumes(splitMesh);
    assert.equal(branches.length, 2);

    const root = branches.find((b) => b.grounded);
    const minor = branches.find((b) => b.splitFromParent);
    assert.ok(root && minor);
    assert.equal(root.bottomAnchored, true);
    assert.equal(root.splitFromParent, false);
    assert.equal(root.mergedIntoRoot, false);
    assert.equal(minor.grounded, false);
    assert.equal(minor.bottomAnchored, true);
    assert.equal(minor.mergedIntoRoot, false);
    assert.ok(Math.abs(minor.zBirthMm - 1.05) < 0.26, `minor zBirth=${minor.zBirthMm}`);
    assert.ok(minor.hSpanMm >= 3.5);
    assert.ok(minor.volMm3 >= 0.8);

    // Symmetric tie 1->2 split: 5.0x1.0 trunk (0..4.0) -> two identical 1.0x1.0 children (4.0..8.5)
    const symTrunk = boxAt(0.5, 5.5, 0.5, 1.5, 0.0, 4.0);
    const leftSym = boxAt(0.5, 1.5, 0.5, 1.5, 4.0, 8.5);
    const rightSym = boxAt(4.5, 5.5, 0.5, 1.5, 4.0, 8.5);
    const symBranches = detectSlenderSubVolumes(makeMesh(mergeGeometries([symTrunk, leftSym, rightSym])!));
    assert.equal(symBranches.length, 3, 'parent + 2 symmetric split children');
    const symParent = symBranches.find((b) => b.grounded);
    assert.ok(symParent);
    assert.equal(symParent.mergedIntoRoot, false);
    assert.ok(symParent.hSpanMm < 4.5);
    const symChildren = symBranches.filter((b) => b.splitFromParent);
    assert.equal(symChildren.length, 2);
    for (const c of symChildren) {
        assert.equal(c.bottomAnchored, true);
        assert.equal(c.grounded, false);
    }
});

test('Opt D: sword-in-sheath 1->2->1 slot loop with 0.5 mm parallel gap stays distinct even when rotated so AABBs overlap', () => {
    const base = boxAt(1.0, 5.5, 1.0, 2.0, 0.0, 1.0);
    const blade = boxAt(1.0, 3.6, 1.0, 2.0, 1.0, 5.5); // 2.6 x 1.0 (>= 0.35 * 4.5)
    const sheath = boxAt(4.1, 5.5, 1.0, 2.0, 1.0, 5.5); // 0.5 mm gap from blade
    const topCap = boxAt(1.0, 5.5, 1.0, 2.0, 5.5, 7.0);
    const slotGeom = mergeGeometries([base, blade, sheath, topCap])!.rotateZ((35 * Math.PI) / 180);
    const branches = detectSlenderSubVolumes(makeMesh(slotGeom));
    assert.equal(branches.length, 2);

    const slotBranch = branches.find((b) => b.splitFromParent && b.mergedIntoRoot);
    assert.ok(slotBranch, '1->2->1 slot branch must have splitFromParent && mergedIntoRoot');
    assert.equal(slotBranch.bottomAnchored, true);
    assert.equal(slotBranch.grounded, false);
    assert.ok(slotBranch.hSpanMm >= 3.5);
    assert.ok(slotBranch.volMm3 >= 0.8);

    // Parallel disconnected sword + sheath with 0.5 mm gap rotated 35 deg (overlapping AABBs!)
    const parSword = boxAt(0.0, 1.0, 0.0, 3.0, 0.0, 5.0);
    const parSheath = boxAt(1.5, 2.5, 0.0, 3.0, 0.0, 5.0);
    const parGeom = mergeGeometries([parSword, parSheath])!.rotateZ((35 * Math.PI) / 180);
    const parBranches = detectSlenderSubVolumes(makeMesh(parGeom));
    assert.equal(parBranches.length, 2, 'parallel 0.5 mm sword+sheath must not falsely merge or cross-link via AABB');
    assert.ok(parBranches.every((b) => !b.mergedIntoRoot && b.grounded));
});

test('Opt D: unwelded intersecting kitbash shells union without double-counting while parallel 0.5 mm shell stays separate', () => {
    // Cross-shaped kitbash of two intersecting boxes + 1 completely embedded box + 1 parallel 0.5 mm shell
    const hiltBar = boxAt(-1.5, 1.5, -0.5, 0.5, 0.0, 5.0); // area 3.0
    const crossGuard = boxAt(-0.5, 0.5, -1.5, 1.5, 0.0, 5.0); // area 3.0, overlaps 1.0x1.0 center -> union area = 5.0
    const embeddedCore = boxAt(-0.3, 0.3, -0.3, 0.3, 0.0, 5.0); // embedded inside union
    const separateSheath = boxAt(2.0, 3.0, -1.5, 1.5, 0.0, 5.0); // 0.5 mm gap from hiltBar (x=1.5..2.0)

    const kitbashGeom = mergeGeometries([hiltBar, crossGuard, embeddedCore, separateSheath])!;
    const branches = detectSlenderSubVolumes(makeMesh(kitbashGeom));
    assert.equal(branches.length, 2, 'kitbash union merges overlapping shells while keeping 0.5 mm separated shell distinct');

    const crossBranch = branches.find((b) => b.areaP50Mm2 > 4.0);
    const sheathBranch = branches.find((b) => b.areaP50Mm2 < 3.5);
    assert.ok(crossBranch && sheathBranch);
    assert.ok(
        Math.abs(crossBranch.areaP50Mm2 - 5.0) < 0.25,
        `unioned cross kitbash area=${crossBranch.areaP50Mm2} expected ~5.0 (no double-counting)`,
    );
    assert.ok(Math.abs(sheathBranch.areaP50Mm2 - 3.0) < 0.05);
});

test('Opt D: non-0.05 mm layerHeightMm (0.03 & 0.10) and non-zero minZ match Opt A Z schedule', () => {
    const geom = boxAt(0.0, 2.0, 0.0, 2.0, 5.0, 10.0); // minZ = 5.0, maxZ = 10.0
    const mesh = makeMesh(geom);

    // layerHeightMm = 0.03 -> stride = round(0.25 / 0.03) = 8 -> dz = 0.24 mm
    const b03 = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.03 });
    assert.equal(b03.length, 1);
    assert.ok(Math.abs(b03[0].zBirthMm - (5.03 + 1e-6)) < 1e-5, `zBirth=${b03[0].zBirthMm}`);
    assert.ok(b03[0].zMergeMm <= 10.0);
    assert.ok(Math.abs((b03[0].slices[1].zMm - b03[0].slices[0].zMm) - 0.24) < 1e-6);

    // layerHeightMm = 0.10 -> stride = round(0.25 / 0.10) = 3 -> dz = 0.30 mm
    const b10 = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.10 });
    assert.equal(b10.length, 1);
    assert.ok(Math.abs(b10[0].zBirthMm - (5.10 + 1e-6)) < 1e-5, `zBirth=${b10[0].zBirthMm}`);
    assert.ok(b10[0].zMergeMm <= 10.0);
    assert.ok(Math.abs((b10[0].slices[1].zMm - b10[0].slices[0].zMm) - 0.30) < 1e-6);
});

test('Opt D: bridges <= 0.08 mm micro-cracks and enforces hSpanMm >= 3.5 && volMm3 >= 0.8 thresholds', () => {
    // Build a 2x2x5 prism with one front wall face split around a 0.05 mm vertical micro-slit [0.975, 1.025]
    const p: number[] = [];
    const quad = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        cx: number, cy: number, cz: number,
        dx: number, dy: number, dz: number,
    ) => {
        p.push(ax, ay, az, bx, by, bz, cx, cy, cz, ax, ay, az, cx, cy, cz, dx, dy, dz);
    };
    const z0 = 0, z1 = 5;
    // Front wall y=0 with 0.05 mm open gap between x=0.975 and x=1.025
    quad(0, 0, z0, 0.975, 0, z0, 0.975, 0, z1, 0, 0, z1);
    quad(1.025, 0, z0, 2, 0, z0, 2, 0, z1, 1.025, 0, z1);
    // Remaining three walls + top/bottom
    quad(2, 0, z0, 2, 2, z0, 2, 2, z1, 2, 0, z1);
    quad(2, 2, z0, 0, 2, z0, 0, 2, z1, 2, 2, z1);
    quad(0, 2, z0, 0, 0, z0, 0, 0, z1, 0, 2, z1);
    quad(0, 0, z1, 2, 0, z1, 2, 2, z1, 0, 2, z1);
    quad(0, 2, z0, 2, 2, z0, 2, 0, z0, 0, 0, z0);

    const crackGeom = new THREE.BufferGeometry();
    crackGeom.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    const crackBranches = detectSlenderSubVolumes(makeMesh(crackGeom));
    assert.equal(crackBranches.length, 1);
    assert.ok(Math.abs(crackBranches[0].areaP50Mm2 - 4.0) < 0.05);

    // Filter thresholds: micro-rod 0.3x0.3x5.0 retained via slenderness gate;
    // sub-0.20mm needle (0.15x0.15x4.0) and short stub (2x2x2.5) rejected.
    assert.equal(detectSlenderSubVolumes(makeMesh(boxAt(0, 2, 0, 2, 0, 2.5))).length, 0);
    assert.equal(detectSlenderSubVolumes(makeMesh(boxAt(0, 2, 0, 2, 0, 3.0))).length, 0);
    assert.equal(detectSlenderSubVolumes(makeMesh(boxAt(0, 0.15, 0, 0.15, 0, 4.0))).length, 0);
    assert.equal(detectSlenderSubVolumes(makeMesh(boxAt(0, 0.3, 0, 0.3, 0, 5.0))).length, 1);
    assert.equal(detectSlenderSubVolumes(null).length, 0);
});

test('Opt D: worker-safe module (zero DOM globals / module-scope side effects) and shared slicer preserves extractRepresentativeLayers', () => {
    const src = readFileSync(
        resolve(process.cwd(), 'src/supports/autoSupport/slenderSubVolume.ts'),
        'utf8',
    );
    assert.ok(!/\b(window|document|localStorage|sessionStorage|navigator)\b/.test(src));

    // Mirror autoPlaceWorkerClosure.test.ts depth-0 side-effect scan directly on slenderSubVolume.ts
    let depth = 0;
    let prevEnded = true;
    const sideEffects: string[] = [];
    for (const line of src.split('\n')) {
        const trimmed = line.trim();
        const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
        const isDecl = /^(import|export|type|interface|const|let|var|function|class|declare|abstract|return)\b/.test(trimmed);
        const looksLikeCall = /^[A-Za-z_$][\w$.]*\s*\(.*\)\s*;?$/.test(trimmed);
        if (depth === 0 && prevEnded && !isComment && !isDecl && looksLikeCall) {
            sideEffects.push(trimmed);
        }
        if (!isComment && trimmed.length > 0) {
            prevEnded = /[;{}]$/.test(trimmed) || looksLikeCall;
        }
        for (const ch of line) {
            if (ch === '{' || ch === '(' || ch === '[') depth++;
            else if (ch === '}' || ch === ')' || ch === ']') depth--;
        }
    }
    assert.deepEqual(sideEffects, [], 'zero module-scope side effects allowed');

    // Verify extractMeshContourSlices works cleanly and extractRepresentativeLayers stays deterministic
    const mesh = makeMesh(boxAt(-2, 2, -2, 2, 0, 10));
    const repA = extractRepresentativeLayers(mesh, 20);
    const repB = extractRepresentativeLayers(mesh, 20);
    assert.deepEqual(repA, repB);

    const contourSlices = extractMeshContourSlices(mesh, [1.0, 5.0, 9.0]);
    assert.equal(contourSlices.slices.length, 3);
    for (const s of contourSlices.slices) {
        assert.ok(s.segments.length >= 16);
    }
});

test('Opt D: all 7 SYNTHETIC_CORPUS models run deterministically in < 250 ms each', (t) => {
    const timings: Array<{ name: string; ms: number; branches: number }> = [];
    for (const entry of SYNTHETIC_CORPUS) {
        const mesh = makeMesh(entry.geometry());
        const t0 = performance.now();
        const first: SubVolumeBranch[] = detectSlenderSubVolumes(mesh);
        const elapsedMs = performance.now() - t0;
        const second = detectSlenderSubVolumes(mesh);

        assert.deepEqual(second, first, `${entry.name} must be deterministic`);
        assert.ok(elapsedMs < 250, `${entry.name} took ${elapsedMs.toFixed(2)} ms (>= 250 ms)`);
        timings.push({ name: entry.name, ms: Number(elapsedMs.toFixed(2)), branches: first.length });

        if (entry.name === 'cavity-ceiling') {
            assert.equal(first.length, 1);
            assert.equal(first[0].hasInteriorHole, true, 'cavity-ceiling enclosed walls must detect interior hole');
        } else if (entry.name === 'flat-base') {
            assert.equal(first.length, 1);
            assert.equal(first[0].grounded, true);
            assert.ok(Math.abs(first[0].areaP50Mm2 - 400) < 1);
        } else if (entry.name === 'staggered-twins') {
            assert.equal(first.length, 0, 'staggered-twins 1.5 mm slabs fall below 3.5 mm hSpanMm');
        }
    }
    assert.equal(timings.length, 7);
    t.diagnostic(`SYNTHETIC_CORPUS timings: ${timings.map((x) => `${x.name}=${x.ms}ms(${x.branches})`).join(', ')}`);
});

test('O1: plateZMm grounding (K2), regime-jump checkpointing (S3), J_perp 60-deg blade vs 45-deg circular rod (S6), and parentBranchId', () => {
    // 1. K2: lifted model (minZ=5.0) is ungrounded at default plateZMm=0, grounded at plateZMm=5.0
    const liftedMesh = makeMesh(boxAt(0, 2, 0, 2, 5.0, 10.0));
    const liftedDefault = detectSlenderSubVolumes(liftedMesh);
    assert.equal(liftedDefault.length, 1);
    assert.equal(liftedDefault[0].grounded, false);
    assert.equal(liftedDefault[0].bottomAnchored, false);
    const liftedOnPlate = detectSlenderSubVolumes(liftedMesh, { plateZMm: 5.0 });
    assert.equal(liftedOnPlate.length, 1);
    assert.equal(liftedOnPlate[0].grounded, true);
    assert.equal(liftedOnPlate[0].bottomAnchored, true);

    // 2. S3: regime-jump checkpointing (ungrounded 1x1 spear z=2..6 entering 6x6 bulk torso z=6..10.5)
    const spear = boxAt(-0.5, 0.5, -0.5, 0.5, 2.0, 6.0);
    const torso = boxAt(-3.0, 3.0, -3.0, 3.0, 6.0, 10.5);
    const jumpBranches = detectSlenderSubVolumes(makeMesh(mergeGeometries([spear, torso])!));
    assert.equal(jumpBranches.length, 2, 'checkpointed slender prefix + bulk torso');
    const spearBr = jumpBranches.find((b) => b.thicknessMinorMm < 2.0);
    const torsoBr = jumpBranches.find((b) => b.thicknessMinorMm > 4.5);
    assert.ok(spearBr && torsoBr);
    assert.equal(spearBr.mergedIntoRoot, true);
    assert.equal(spearBr.grounded, false);
    assert.ok(Math.abs(spearBr.zMergeMm - 6.05) < 0.30, `spear zMergeMm=${spearBr.zMergeMm}`);
    assert.equal(torsoBr.bottomAnchored, true);
    assert.equal(torsoBr.grounded, false);

    // 3. S6: 60-deg broadside blade (t=0.6 perp -> 1.2 horiz X, w=2.0 Y) shrinks d_minor back to ~0.6
    const tan60 = Math.tan((60 * Math.PI) / 180);
    const blade60 = makeShearedPrismGeometry(0, 0, 1.2, 2.0, 0.0, 5.0, tan60);
    const bladeRes = detectSlenderSubVolumes(makeMesh(blade60));
    assert.equal(bladeRes.length, 1);
    assert.ok(
        Math.abs(bladeRes[0].thicknessMinorMm - 0.60) < 0.06,
        `60-deg blade J_perp thicknessMinorMm=${bladeRes[0].thicknessMinorMm} expected ~0.60`,
    );
    assert.ok(
        Math.abs(bladeRes[0].widthMajorMm - 2.0) < 0.08,
        `60-deg blade widthMajorMm=${bladeRes[0].widthMajorMm} expected ~2.0`,
    );
    assert.ok(
        (bladeRes[0].arcLengthMm ?? 0) > bladeRes[0].hSpanMm * 1.85,
        `60-deg blade arcLengthMm=${bladeRes[0].arcLengthMm} expected ~2*hSpan`,
    );

    // 4. S6: 45-deg circular rod (diameter d=1.0 mm) preserves d_minor ~= 1.0 and d_major ~= 1.0
    const rod45 = new THREE.CylinderGeometry(0.5, 0.5, 8.0, 32)
        .rotateX(Math.PI / 2) // align cylinder axis to Z
        .rotateY(Math.PI / 4) // tilt 45 deg in XZ
        .translate(0, 0, 5.0)
        .toNonIndexed();
    rod45.deleteAttribute('normal');
    rod45.deleteAttribute('uv');
    const rodRes = detectSlenderSubVolumes(makeMesh(rod45));
    assert.equal(rodRes.length, 1);
    assert.ok(
        Math.abs(rodRes[0].thicknessMinorMm - 1.0) < 0.08,
        `45-deg circular rod J_perp d_minor=${rodRes[0].thicknessMinorMm} expected ~1.0`,
    );
    assert.ok(
        Math.abs(rodRes[0].widthMajorMm - 1.0) < 0.08,
        `45-deg circular rod J_perp d_major=${rodRes[0].widthMajorMm} expected ~1.0`,
    );

    // 5. parentBranchId on 1->2 split child
    const trunk = boxAt(1.5, 5.5, 1.0, 2.0, 0.0, 1.0);
    const domChild = boxAt(1.5, 4.0, 1.0, 2.0, 1.0, 6.0);
    const minChild = boxAt(4.7, 5.5, 1.0, 2.0, 1.0, 6.0);
    const splitRes = detectSlenderSubVolumes(makeMesh(mergeGeometries([trunk, domChild, minChild])!));
    const rootB = splitRes.find((b) => b.grounded);
    const minorB = splitRes.find((b) => b.splitFromParent);
    assert.ok(rootB && minorB);
    assert.equal(minorB.parentBranchId, rootB.id);
});

test('detectSlenderSubVolumes caches per mesh pose, isolates mutations, and invalidates on move', () => {
    const rod = boxAt(0, 1.5, 0, 1.5, 0, 8);
    const mesh = makeMesh(rod);
    const first = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05, plateZMm: 0 });
    assert.equal(first.length, 1);
    const origBirthZ = first[0].zBirthMm;
    const origSliceCount = first[0].slices.length;

    first[0].zBirthMm = 999;
    first[0].cBirthXy[0] = 999;
    first[0].slices.length = 0;

    const second = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05, plateZMm: 0 });
    assert.equal(second.length, 1);
    assert.equal(second[0].zBirthMm, origBirthZ);
    assert.equal(second[0].slices.length, origSliceCount);
    assert.notEqual(second[0].cBirthXy[0], 999);

    mesh.position.set(0, 0, 5);
    mesh.updateMatrixWorld(true);
    const moved = detectSlenderSubVolumes(mesh, { layerHeightMm: 0.05, plateZMm: 0 });
    assert.equal(moved.length, 1);
    assert.ok(Math.abs(moved[0].zBirthMm - (origBirthZ + 5)) < 0.5);
});
