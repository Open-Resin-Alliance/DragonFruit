import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DEFAULT_SUPPORT_BREAK_STRENGTH_MPA,
    GREEN_RESIN_BULK_MODULUS_MPA,
    RESIN_FAMILY_MODULUS_SCALE,
    contactBreakLoadN,
    effectiveBulkGreenModulusMpa,
    opticalMinTipDiameterMm,
    peelLiftSpeedFactor,
    requiredTipDiameterForLoadMm,
    greenModulusFromCantilever,
    greenSectionModulusMpa,
    greenSectionStrengthMpa,
    greenUtsFromContactPullOff,
    NOMINAL_PEEL_REFERENCE_AREA_MM2,
    peelPressureFromPullOff,
    peelTractionFactorForArea,
    roundBarInertiaMm4,
} from '../autoSupport/greenMaterialCalibration';

function close(actual: number | null, expected: number, tolerance: number, label: string): void {
    assert.ok(actual !== null && Math.abs(actual - expected) < tolerance,
        `${label}: ${actual} vs ${expected}`);
}

test('the traction factor is 1 at the reference coupon and clamps above it', () => {
    assert.equal(peelTractionFactorForArea(NOMINAL_PEEL_REFERENCE_AREA_MM2), 1);
    // 0.50 + 0.50·59.85^0.22 = 1.73 → clamped.
    assert.equal(peelTractionFactorForArea(598.5), 1.55);
});

test('pull-off on a reference coupon reads the nominal pressure directly', () => {
    close(peelPressureFromPullOff({ forceN: 0.15, couponAreaMm2: 10 }), 0.015, 1e-12, 'pressure');
});

test('the Cao et al. coupon calibrates a 45 kPa saturated layer traction', () => {
    // 31.7 N peak on a 706.85 mm² coupon (damage initiation, 0.4 mm lift).
    const pressureMpa = peelPressureFromPullOff({ forceN: 31.7, couponAreaMm2: 706.85 });
    assert.ok(pressureMpa !== null);
    const saturated = pressureMpa * peelTractionFactorForArea(706.85);
    close(saturated, 31.7 / 706.85, 1e-6, 'saturated traction (MPa)');
});

test('a larger coupon is inverted through the traction factor it measured', () => {
    const areaMm2 = 100;
    const pRef = 0.015;
    const measuredN = areaMm2 * peelTractionFactorForArea(areaMm2) * pRef;
    close(peelPressureFromPullOff({ forceN: measuredN, couponAreaMm2: areaMm2 }), pRef, 1e-12, 'pressure');
});

test('a measured cantilever deflection inverts to the modulus it was printed at', () => {
    const modulusMpa = 850;
    const forceN = 0.1;
    const lengthMm = 20;
    const diameterMm = 1;
    const deflectionMm = (forceN * lengthMm ** 3) / (3 * modulusMpa * roundBarInertiaMm4(diameterMm));
    close(greenModulusFromCantilever({ forceN, lengthMm, diameterMm, deflectionMm }), modulusMpa, 1e-9, 'modulus');
});

test('a contact pull-off reads the green UTS', () => {
    // 0.28 mm tip at 12 MPa holds π·0.14²·12.
    const forceN = Math.PI * 0.14 ** 2 * 12;
    close(greenUtsFromContactPullOff({ forceN, contactDiameterMm: 0.28 }), 12, 1e-9, 'uts');
});

test('measurements that cannot be physical return null instead of zero', () => {
    assert.equal(peelPressureFromPullOff({ forceN: 0, couponAreaMm2: 10 }), null);
    assert.equal(peelPressureFromPullOff({ forceN: 1, couponAreaMm2: 0 }), null);
    assert.equal(greenModulusFromCantilever({ forceN: 0.1, lengthMm: 0, diameterMm: 1, deflectionMm: 1 }), null);
    assert.equal(greenUtsFromContactPullOff({ forceN: 1, contactDiameterMm: 0 }), null);
});

test('greenSectionStrengthMpa and greenSectionModulusMpa match thin-section calibration anchors', () => {
    assert.equal(GREEN_RESIN_BULK_MODULUS_MPA, 850);

    // Strength anchors at 24 MPa datasheet: 2.64 @ 0.25, 4.80 @ 0.50, 6.60 @ 1.00, 12.00 @ >=2.50
    close(greenSectionStrengthMpa(0.25), 2.64, 1e-9, 'strength @ 0.25 mm');
    close(greenSectionStrengthMpa(0.50), 4.80, 1e-9, 'strength @ 0.50 mm');
    close(greenSectionStrengthMpa(1.00), 6.60, 1e-9, 'strength @ 1.00 mm');
    close(greenSectionStrengthMpa(2.50), 12.00, 1e-9, 'strength @ 2.50 mm');
    close(greenSectionStrengthMpa(5.00), 12.00, 1e-9, 'strength @ 5.00 mm');

    // Modulus anchors at 850 MPa bulk: 340 @ 0.25, ~396.67 @ 0.50, 510 @ 1.00, 850 @ >=2.50
    close(greenSectionModulusMpa(0.25), 340.0, 1e-9, 'modulus @ 0.25 mm');
    close(greenSectionModulusMpa(0.50), 850 * (0.40 + 0.60 * (0.25 / 2.25)), 1e-9, 'modulus @ 0.50 mm');
    close(greenSectionModulusMpa(1.00), 510.0, 1e-9, 'modulus @ 1.00 mm');
    close(greenSectionModulusMpa(2.50), 850.0, 1e-9, 'modulus @ 2.50 mm');
    close(greenSectionModulusMpa(5.00), 850.0, 1e-9, 'modulus @ 5.00 mm');
});

test('opticalMinTipDiameterMm floors contact tips per printer pixel pitch, AA shrink and halo', () => {
    assert.equal(opticalMinTipDiameterMm(null), 0.26, 'no context falls back to the default minimum');
    assert.equal(opticalMinTipDiameterMm({}), 0.26, 'missing pitch falls back');
    assert.equal(opticalMinTipDiameterMm({ pixelPitchMm: 0.019 }), 0.18, '19 µm printer clamps at the 0.18 mm floor');
    assert.equal(opticalMinTipDiameterMm({ pixelPitchMm: 0.035 }), 0.18, '35 µm printer clamps at the 0.18 mm floor');
    assert.equal(opticalMinTipDiameterMm({ pixelPitchMm: 0.050 }), 0.25, '50 µm printer holds a 5-pixel core');

    // AA tip shrink widens the core; shrink only applies with AA on supports.
    close(
        opticalMinTipDiameterMm({ pixelPitchMm: 0.050, aaOnSupports: true, supportTipShrinkPercent: 20 }),
        0.313,
        1e-9,
        'AA shrink 20%',
    );
    close(
        opticalMinTipDiameterMm({ pixelPitchMm: 0.050, aaOnSupports: false, supportTipShrinkPercent: 20 }),
        0.25,
        1e-9,
        'shrink ignored without AA',
    );

    // Halo bleed narrows the core, capped at 0.04 mm.
    close(
        opticalMinTipDiameterMm({ pixelPitchMm: 0.050, supportHaloRadiusMm: 0.040 }),
        0.23,
        1e-9,
        'halo bleed',
    );
    close(
        opticalMinTipDiameterMm({ pixelPitchMm: 0.050, supportHaloRadiusMm: 0.500 }),
        0.21,
        1e-9,
        'halo bleed caps at 0.04 mm',
    );
    close(
        opticalMinTipDiameterMm({ pixelPitchMm: 0.019, supportHaloRadiusMm: 0.020 }),
        0.18,
        1e-9,
        'halo cannot drop under the 0.18 mm floor',
    );
});

test('contactBreakLoadN matches thin-section scaling and the 0.50 mm anchor', () => {
    const areaAtHalf = Math.PI * 0.25 * 0.5 * 0.5;
    close(
        contactBreakLoadN(0.50),
        greenSectionStrengthMpa(0.50) * areaAtHalf,
        1e-12,
        '0.50 mm break load',
    );
    close(
        contactBreakLoadN(0.50),
        DEFAULT_SUPPORT_BREAK_STRENGTH_MPA * areaAtHalf,
        1e-12,
        '0.50 mm anchor parity with the default break strength',
    );
    assert.ok(contactBreakLoadN(0.25) < contactBreakLoadN(0.50), 'thin sections hold less');
    assert.ok(contactBreakLoadN(0.50) < contactBreakLoadN(1.00), 'thicker sections hold more');
    assert.ok(contactBreakLoadN(1.00, 36) > contactBreakLoadN(1.00, 24), 'higher datasheet tensile holds more');
});

test('requiredTipDiameterForLoadMm inverts the break-load curve monotonically and respects utilization', () => {
    assert.equal(requiredTipDiameterForLoadMm(0), 0);
    assert.equal(requiredTipDiameterForLoadMm(-1), 0);

    const light = requiredTipDiameterForLoadMm(0.1);
    const heavy = requiredTipDiameterForLoadMm(0.5);
    assert.ok(light >= 0.18 && light <= 1.5, `light demand in range (${light})`);
    assert.ok(heavy > light, `heavier demand asks for a larger tip (${heavy} > ${light})`);

    for (const demandN of [0.05, 0.2, 0.7]) {
        const d = requiredTipDiameterForLoadMm(demandN);
        assert.ok(contactBreakLoadN(d + 0.001) * 0.78 >= demandN, `returned diameter carries ${demandN} N`);
        if (d > 0.18) {
            assert.ok(contactBreakLoadN(d - 0.01) * 0.78 < demandN, `diameter is tight for ${demandN} N`);
        }
    }
    assert.ok(
        requiredTipDiameterForLoadMm(0.3, 24, 0.5) > requiredTipDiameterForLoadMm(0.3, 24, 0.9),
        'lower utilization target requires a thicker tip',
    );
});

test('effectiveBulkGreenModulusMpa scales 850 MPa by the resin family', () => {
    assert.equal(effectiveBulkGreenModulusMpa(), GREEN_RESIN_BULK_MODULUS_MPA);
    assert.equal(effectiveBulkGreenModulusMpa(null), GREEN_RESIN_BULK_MODULUS_MPA);
    assert.equal(effectiveBulkGreenModulusMpa({ resinFamily: 'standard' }), 850);
    assert.equal(effectiveBulkGreenModulusMpa({ resinFamily: 'engineering' }), 850 * RESIN_FAMILY_MODULUS_SCALE.engineering);
    close(effectiveBulkGreenModulusMpa({ resinFamily: 'flexible' }), 382.5, 1e-9, 'flexible modulus');
    assert.equal(effectiveBulkGreenModulusMpa({ resinFamily: 'other' }), 850);
});

test('peelLiftSpeedFactor is 1 at 60 mm/min and clamps both ends', () => {
    assert.equal(peelLiftSpeedFactor(), 1);
    assert.equal(peelLiftSpeedFactor(0), 1);
    assert.equal(peelLiftSpeedFactor(Number.NaN), 1);
    assert.equal(peelLiftSpeedFactor(60), 1);
    assert.ok(peelLiftSpeedFactor(30) < 1, 'slower lift reduces peel demand');
    assert.ok(peelLiftSpeedFactor(240) > 1, 'faster lift raises peel demand');
    assert.equal(peelLiftSpeedFactor(1), 0.8, 'slow end clamps at 0.8');
    assert.equal(peelLiftSpeedFactor(10000), 1.3, 'fast end clamps at 1.3');
});
