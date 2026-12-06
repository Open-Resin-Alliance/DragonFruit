import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';

import {
    coneAxisLeanFromVerticalDeg,
    coneKeepsContactHighest,
    isRenderedConeSideWall,
    isSideWallContact,
    maxConeBodyDiameterForContact,
    MAX_SIDE_WALL_CONTACT_LEAN_DEG,
    renderedConeLeanFromVerticalDeg,
    resolveConeAxisPolicy,
} from '../PlacementLogic/ConeAxisPolicy';
import type { Vec3 } from '../types';

test('maxConeBodyDiameterForContact is the body whose rim just reaches the tip', () => {
    const tip = { x: 0, y: 0, z: 10 };
    const socket = { x: 0, y: 1, z: 9 };
    const axis = { x: 0, y: 1, z: 0 };
    // leanSin = 1, z gap = 1 -> body 2.0.
    assert.equal(maxConeBodyDiameterForContact({ coneAxis: axis, socketPos: socket, tipPos: tip }), 2);
    assert.equal(coneKeepsContactHighest({ coneAxis: axis, socketPos: socket, tipPos: tip, bodyDiameterMm: 2 }), true);
    assert.equal(coneKeepsContactHighest({ coneAxis: axis, socketPos: socket, tipPos: tip, bodyDiameterMm: 2.01 }), false);
});

function angleBetween(a: Vec3, b: Vec3): number {
    const va = new THREE.Vector3(a.x, a.y, a.z).normalize();
    const vb = new THREE.Vector3(b.x, b.y, b.z).normalize();
    return THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(va.dot(vb), -1, 1)));
}

test('adaptive cone axis stays close to the surface normal on vertical walls', () => {
    const surfaceNormal = { x: 1, y: 0, z: 0 };
    const { coneAxis } = resolveConeAxisPolicy({
        surfaceNormal,
        coneAngleMode: 'adaptive',
        adaptiveConeAngleOffsetDeg: 60,
    });

    assert.ok(
        angleBetween(surfaceNormal, coneAxis) <= 35.001,
        `expected adaptive cone axis to stay within 35° of the surface normal, got ${angleBetween(surfaceNormal, coneAxis).toFixed(2)}°`,
    );
});

test('locked cone axis also remains broadly aligned with the contact-disk direction', () => {
    const surfaceNormal = { x: 1, y: 0, z: 0 };
    const { coneAxis } = resolveConeAxisPolicy({
        surfaceNormal,
        coneAngleMode: 'locked',
    });

    assert.ok(
        angleBetween(surfaceNormal, coneAxis) <= 35.001,
        `expected locked cone axis to stay within 35° of the surface normal, got ${angleBetween(surfaceNormal, coneAxis).toFixed(2)}°`,
    );
});
/** A surface leaning `leanDeg` off vertical, facing downward. */
function leaningNormal(leanDeg: number) {
    const rad = (leanDeg * Math.PI) / 180;
    return { x: Math.sin(rad), y: 0, z: -Math.cos(rad) };
}

test('the cone lean a contact renders is measured on the resolved axis, not the normal', () => {
    // A flat ceiling: the cone points straight at the plate, however it is
    // resolved.
    for (const mode of ['normal', 'locked', 'adaptive'] as const) {
        assert.ok(
            coneAxisLeanFromVerticalDeg({ x: 0, y: 0, z: -1 }, mode) < 0.001,
            `${mode}: a ceiling cone is vertical`,
        );
    }

    // A near-vertical face. Under `normal` the axis is the normal, so an 80.8°
    // contact renders 80.8° off vertical — 9° above flat. Adaptive tilts the
    // axis toward the plate and the same contact measures ~53.87°, which is the
    // difference between a whisker and a support.
    const wall = leaningNormal(80.8);
    assert.ok(Math.abs(coneAxisLeanFromVerticalDeg(wall, 'normal') - 80.8) < 0.05,
        'normal mode renders the normal');
    const adaptive = coneAxisLeanFromVerticalDeg(wall, 'adaptive');
    assert.ok(adaptive > 53 && adaptive < 55,
        `adaptive tilts the axis toward the plate (measured ${adaptive.toFixed(2)}°)`);
});

test('a contact whose cone renders within 15 degrees of flat is a side wall', () => {
    // 75° from vertical is the bound: 15° above flat. Inside it the contact
    // stands, past it the cone is a whisker.
    assert.equal(isSideWallContact(leaningNormal(MAX_SIDE_WALL_CONTACT_LEAN_DEG - 1), 'normal'), false,
        'just inside the bound the contact stands');
    assert.equal(isSideWallContact(leaningNormal(MAX_SIDE_WALL_CONTACT_LEAN_DEG + 1), 'normal'), true,
        'just past it the cone is refused');

    // The 80.8° minima side-wall contact the old 85° exemption kept.
    assert.equal(isSideWallContact(leaningNormal(80.8), 'normal'), true,
        'a cone 9° above flat is refused');
    // The same contact under adaptive renders at ~53.87°, so it is not a side wall.
    assert.equal(isSideWallContact(leaningNormal(80.8), 'adaptive'), false,
        'adaptive renders the same contact steeply enough to keep');
    // And a genuine overhang is never touched, however steep.
    assert.equal(isSideWallContact({ x: 0, y: 0, z: -1 }, 'normal'), false);
    assert.equal(isSideWallContact(leaningNormal(45), 'normal'), false);
});

/** A cone `leanDeg` off vertical, socket `lengthMm` down the axis from the tip. */
function coneUnderTest(leanDeg: number, lengthMm: number, bodyDiameterMm: number) {
    const rad = (leanDeg * Math.PI) / 180;
    const tipPos = { x: 0, y: 0, z: 10 };
    const coneAxis = { x: Math.sin(rad), y: 0, z: -Math.cos(rad) };
    return {
        tipPos,
        coneAxis,
        socketPos: {
            x: tipPos.x + coneAxis.x * lengthMm,
            y: tipPos.y + coneAxis.y * lengthMm,
            z: tipPos.z + coneAxis.z * lengthMm,
        },
        bodyDiameterMm,
    };
}

test('a cone stays under its contact until its own socket end would rise over it', () => {
    // 3mm cone, 1.2mm body: the socket end rises `0.6 * sin(lean)` over a descent
    // of `3 * cos(lean)`, so the tip stays on top up to atan(3 / 0.6) = 78.7°.
    const bound = (Math.atan2(3, 0.6) * 180) / Math.PI;
    assert.ok(coneKeepsContactHighest(coneUnderTest(bound - 1, 3, 1.2)),
        'just inside the bound the contact is still the highest point');
    assert.equal(coneKeepsContactHighest(coneUnderTest(bound + 1, 3, 1.2)), false,
        'past it the socket end is over the tip');

    // Flat is over the tip whatever the body: at 90° the descent is zero and the
    // socket's own rim is a body radius above the contact.
    assert.equal(coneKeepsContactHighest(coneUnderTest(90, 3, 1.2)), false,
        'a cone lying flat is not a support');

    // And past flat the socket is above the tip outright — the geometry that
    // grows back up over its contact.
    assert.equal(coneKeepsContactHighest(coneUnderTest(97, 3, 1.2)), false,
        'a cone pointing up is refused by the same check');

    // Steep cones are never in question: this is what a support normally is.
    assert.ok(coneKeepsContactHighest(coneUnderTest(0, 3, 1.2)), 'a vertical cone keeps its tip on top');
    assert.ok(coneKeepsContactHighest(coneUnderTest(45, 3, 1.2)), 'so does the 45° shape');
    assert.ok(coneKeepsContactHighest(coneUnderTest(60, 2.5, 1.0)),
        'the adaptive wall cone (60° off vertical) keeps its tip on top');
});

test('renderedConeLeanFromVerticalDeg and isRenderedConeSideWall measure raw cone axes directly', () => {
    assert.equal(isRenderedConeSideWall(leaningNormal(74)), false, '74° rendered cone stays inside 75° bound');
    assert.equal(isRenderedConeSideWall(leaningNormal(76)), true, '76° rendered cone is a side wall');

    const upwardCone = { x: Math.sin(0.2), y: 0, z: Math.cos(0.2) };
    const upwardLean = renderedConeLeanFromVerticalDeg(upwardCone);
    assert.ok(upwardLean > 168, `upward +Z cone must exceed 168° off -Z (got ${upwardLean.toFixed(2)}°)`);
    assert.equal(isRenderedConeSideWall(upwardCone), true, 'upward +Z cone is rejected as a side wall');

    const tilted80 = leaningNormal(80);
    assert.equal(isSideWallContact(tilted80, 'adaptive'), false, 're-running adaptive policy on 80° normal clears 75°');
    assert.equal(isSideWallContact(tilted80, 'locked'), false, 're-running locked policy on 80° normal clears 75°');
    assert.equal(isRenderedConeSideWall(tilted80), true, 'direct rendered check refuses 80° cone without double-policy');

    const singlePass = resolveConeAxisPolicy({
        surfaceNormal: leaningNormal(80.8),
        coneAngleMode: 'adaptive',
    }).coneAxis;
    const singlePassLean = renderedConeLeanFromVerticalDeg(singlePass);
    assert.ok(singlePassLean > 53 && singlePassLean < 55, `single-pass 80.8° adaptive cone leans ~53.87° (got ${singlePassLean.toFixed(2)}°)`);
    assert.equal(isRenderedConeSideWall(singlePass), false, 'single-pass 80.8° adaptive cone (~53.87°) stays accepted');
});

test('adaptive cone axis is strictly monotonic across [90°, 180°] with no plateau and leaves locked/normal unchanged', () => {
    // S is surface angle from +Z: 180° is flat ceiling (-Z, 0° lean), 90° is vertical wall, 85° tilts 5° up.
    for (const offset of [30, 60] as const) {
        const leansByS = new Map<number, number>();
        for (let s = 85; s <= 180; s++) {
            const surfaceNormal = leaningNormal(180 - s);
            const { coneAxis } = resolveConeAxisPolicy({
                surfaceNormal,
                coneAngleMode: 'adaptive',
                adaptiveConeAngleOffsetDeg: offset,
            });
            const lean = renderedConeLeanFromVerticalDeg(coneAxis);
            leansByS.set(s, lean);
            assert.equal(
                isRenderedConeSideWall(coneAxis),
                false,
                `adaptive (offset=${offset}) at S=${s}° must stay <= 75° off -Z (got ${lean.toFixed(2)}°)`,
            );
        }

        // Across [90°, 180°], increasing S moves the cone axis monotonically toward -Z
        // (equivalently, as surface lean from -Z increases across [0°, 90°], rendered cone lean strictly increases).
        for (let s = 91; s <= 180; s++) {
            const prevLean = leansByS.get(s - 1)!;
            const currLean = leansByS.get(s)!;
            assert.ok(
                currLean < prevLean - 1e-4,
                `adaptive (offset=${offset}) must strictly decrease lean from -Z as S increases (${s - 1}°: ${prevLean.toFixed(2)}° -> ${s}°: ${currLean.toFixed(2)}°)`,
            );
        }

        // Specifically verify zero plateau freeze across [120°, 150°] and exact endpoints.
        assert.ok(Math.abs(leansByS.get(120)! - 40) < 0.01, `S=120° lean ~40° (got ${leansByS.get(120)!.toFixed(2)}°)`);
        assert.ok(Math.abs(leansByS.get(150)! - 20) < 0.01, `S=150° lean ~20° (got ${leansByS.get(150)!.toFixed(2)}°)`);
        assert.ok(Math.abs(leansByS.get(90)! - 60) < 0.01, `S=90° lean ~60° (got ${leansByS.get(90)!.toFixed(2)}°)`);
        assert.ok(leansByS.get(180)! < 0.01, `S=180° lean ~0° (got ${leansByS.get(180)!.toFixed(2)}°)`);
    }

    // Verify 'locked' step transitions (+25° at 85°->110°, +30° at 110°->140°) are unchanged.
    const lockedCases: Array<[number, number]> = [
        [85, 70],
        [109, 70],
        [110, 40],
        [140, 40],
        [141, 39],
    ];
    for (const [s, expectedLean] of lockedCases) {
        const actual = coneAxisLeanFromVerticalDeg(leaningNormal(180 - s), 'locked');
        assert.ok(Math.abs(actual - expectedLean) < 0.05, `locked S=${s}° expected ${expectedLean}°, got ${actual.toFixed(2)}°`);
    }

    // Verify 'normal' downward tilt in [90°, 95°] and clampAxisDownward below 90° are unchanged.
    const normalCases: Array<[number, number]> = [
        [89, 85],
        [90, 80],
        [95, 80],
        [96, 84],
    ];
    for (const [s, expectedLean] of normalCases) {
        const actual = coneAxisLeanFromVerticalDeg(leaningNormal(180 - s), 'normal');
        assert.ok(Math.abs(actual - expectedLean) < 0.05, `normal S=${s}° expected ${expectedLean}°, got ${actual.toFixed(2)}°`);
    }
});
