import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../utils/bvh';
import { buildStick } from '../SupportTypes/Stick/stickBuilder';
import { buildCavityBridge } from '../SupportTypes/Trunk/useTrunkPlacement';
import { setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { activeSizingBand } from '../autoSupport/parameterSizing';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import '../SupportTypes/Stick/stickRegistration';
import '../SupportTypes/Twig/twigRegistration';

initializeBVH();

/**
 * A stick built for auto supports carries the tier band; a manual one carries
 * the Studio preset. The builder ignored both tier overrides once, so an auto
 * run silently inherited whatever profile was selected by hand.
 */
test('auto-tier overrides size the stick, not the Studio preset', () => {
    const studio = createDefaultSettings();
    setSettings({
        ...studio,
        shaft: { ...studio.shaft, diameterMm: 0.6 },
        tip: { ...studio.tip, contactDiameterMm: 0.5 },
    });

    try {
        const band = activeSizingBand();
        assert.notEqual(band.shaftDiameterMm, 0.6,
            'fixture is only meaningful while the tier and the Studio preset differ');

        const placement = {
            modelId: 'm',
            aPos: { x: 0, y: 0, z: 10 }, aNormal: { x: 0, y: 0, z: -1 },
            bPos: { x: 0, y: 0, z: 18 }, bNormal: { x: 0, y: 0, z: 1 },
        };

        const auto = buildStick({
            ...placement,
            shaftDiameterMm: band.shaftDiameterMm,
            tipContactDiameterMm: band.tipContactDiameterMm,
        });
        const manual = buildStick(placement);

        assert.ok(!auto.error && !manual.error, 'both sticks build');
        assert.equal(auto.stick.segments[0].diameter, band.shaftDiameterMm,
            `auto shaft is the tier band (${auto.stick.segments[0].diameter})`);
        assert.equal(auto.stick.contactConeA?.profile.contactDiameterMm, band.tipContactDiameterMm,
            `auto tip contact is the tier band (${auto.stick.contactConeA?.profile.contactDiameterMm})`);
        assert.equal(manual.stick.segments[0].diameter, 0.6,
            'manual placement still sizes from the Studio preset');
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('recomputes disk thickness and socket position after final cone axis clamp', () => {
    const studio = createDefaultSettings();
    setSettings({
        ...studio,
        tip: {
            ...studio.tip,
            contactDiameterMm: 0.2,
            diskThicknessMm: 0.1,
            maxStandoffMm: 1.4,
            standoffAngleThreshold: 0.39,
        },
    });

    try {
        const result = buildStick({
            modelId: 'm',
            aPos: { x: 0, y: 0, z: 0 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0.38, y: 0, z: 0.98 },
            bNormal: { x: 0, y: 0, z: -1 },
        });

        assert.equal(result.error, undefined);
        const segment = result.stick.segments[0];
        const coneA = result.stick.contactConeA;
        const coneB = result.stick.contactConeB;
        assert.ok(coneA && coneB && segment.bottomJoint && segment.topJoint);
        if (coneA.profile.type !== 'disk' || coneB.profile.type !== 'disk') {
            assert.fail('expected disk tip profiles on stick contact cones');
        }

        assert.equal(coneA.diskLengthOverride, undefined);
        assert.equal(coneB.diskLengthOverride, undefined);

        const expectedSocketA = getFinalSocketPosition(coneA);
        const expectedSocketB = getFinalSocketPosition(coneB);
        for (const axis of ['x', 'y', 'z'] as const) {
            assert.ok(
                Math.abs(segment.bottomJoint.pos[axis] - expectedSocketA[axis]) < 1e-6,
                `bottomJoint.pos.${axis} (${segment.bottomJoint.pos[axis]}) matches getFinalSocketPosition (${expectedSocketA[axis]})`,
            );
            assert.ok(
                Math.abs(segment.topJoint.pos[axis] - expectedSocketB[axis]) < 1e-6,
                `topJoint.pos.${axis} (${segment.topJoint.pos[axis]}) matches getFinalSocketPosition (${expectedSocketB[axis]})`,
            );
        }
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('PR-C3: buildStick clamps shaft <= maxShaftDiameterMm, body <= shaft, and sets flush joints (zero +0.10mm bulge)', () => {
    const studio = createDefaultSettings();
    setSettings({
        ...studio,
        shaft: { ...studio.shaft, diameterMm: 1.40 },
        tip: { ...studio.tip, contactDiameterMm: 0.35, bodyDiameterMm: 1.50 },
    });

    try {
        const cappedAuto = buildStick({
            modelId: 'm-cap',
            aPos: { x: 0, y: 0, z: 6 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0, y: 0, z: 31 },
            bNormal: { x: 0, y: 0, z: -1 },
            shaftDiameterMm: 1.45,
            maxShaftDiameterMm: 0.80,
            tipContactDiameterMm: 0.35,
        });
        assert.equal(cappedAuto.error, undefined);
        const segAuto = cappedAuto.stick.segments[0];
        assert.ok(segAuto.bottomJoint && segAuto.topJoint);
        assert.ok(
            segAuto.diameter <= 0.80 + 1e-6,
            `expected capped shaft <= 0.80 mm, got ${segAuto.diameter}`,
        );
        assert.ok(
            cappedAuto.stick.contactConeA.profile.bodyDiameterMm <= segAuto.diameter + 1e-6,
            `coneA body (${cappedAuto.stick.contactConeA.profile.bodyDiameterMm}) must be <= shaft (${segAuto.diameter})`,
        );
        assert.ok(
            cappedAuto.stick.contactConeB.profile.bodyDiameterMm <= segAuto.diameter + 1e-6,
            `coneB body (${cappedAuto.stick.contactConeB.profile.bodyDiameterMm}) must be <= shaft (${segAuto.diameter})`,
        );
        assert.equal(
            segAuto.bottomJoint.diameter,
            segAuto.diameter,
            `stick bottomJoint must be flush (${segAuto.diameter}), got ${segAuto.bottomJoint.diameter}`,
        );
        assert.equal(
            segAuto.topJoint.diameter,
            segAuto.diameter,
            `stick topJoint must be flush (${segAuto.diameter}), got ${segAuto.topJoint.diameter}`,
        );

        const cappedManual = buildStick({
            modelId: 'm-cap',
            aPos: { x: 0, y: 0, z: 6 },
            aNormal: { x: 0, y: 0, z: 1 },
            bPos: { x: 0, y: 0, z: 20 },
            bNormal: { x: 0, y: 0, z: -1 },
            maxShaftDiameterMm: 1.20,
        });
        assert.equal(cappedManual.error, undefined);
        const segManual = cappedManual.stick.segments[0];
        assert.ok(segManual.bottomJoint && segManual.topJoint);
        assert.ok(segManual.diameter <= 1.20 + 1e-6, `expected manual capped shaft <= 1.20 mm, got ${segManual.diameter}`);
        assert.ok(cappedManual.stick.contactConeA.profile.bodyDiameterMm <= segManual.diameter + 1e-6);
        assert.ok(cappedManual.stick.contactConeB.profile.bodyDiameterMm <= segManual.diameter + 1e-6);
        assert.equal(segManual.bottomJoint.diameter, segManual.diameter);
        assert.equal(segManual.topJoint.diameter, segManual.diameter);
    } finally {
        setSettings(createDefaultSettings());
    }
});

test('PR-C3: buildCavityBridge (>12mm Stick) caps shaft <= maxShaftDiameterMm (0.80 Light / 1.20) with flush joints', () => {
    const floorGeom = new THREE.BoxGeometry(40, 40, 2);
    floorGeom.translate(0, 0, 5); // top face at z = 6
    (floorGeom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(floorGeom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    // 25 mm vertical gap (ceiling z = 31 -> floor z = 6)
    const lightBridge = buildCavityBridge(
        { x: 0, y: 0, z: 31 },
        { x: 0, y: 0, z: -1 },
        'm-cavity-cap',
        mesh,
        {
            shaftDiameterMm: 0.80,
            maxShaftDiameterMm: 0.80,
            tipContactDiameterMm: 0.30,
        },
    );
    assert.ok(lightBridge && lightBridge.kind === 'stick', 'expected 25 mm stick cavity bridge');
    const lightStick = lightBridge.entity as unknown as {
        segments: Array<{ diameter: number; bottomJoint?: { diameter: number }; topJoint?: { diameter: number } }>;
        contactConeA: { profile: { bodyDiameterMm: number } };
        contactConeB: { profile: { bodyDiameterMm: number } };
    };
    const lightSeg = lightStick.segments[0];
    assert.ok(lightSeg.bottomJoint && lightSeg.topJoint);
    assert.ok(
        lightSeg.diameter <= 0.80 + 1e-6,
        `Light 25 mm stick must stay <= 0.80 mm active trunk ceiling, got ${lightSeg.diameter}`,
    );
    assert.ok(lightStick.contactConeA.profile.bodyDiameterMm <= lightSeg.diameter + 1e-6);
    assert.ok(lightStick.contactConeB.profile.bodyDiameterMm <= lightSeg.diameter + 1e-6);
    assert.equal(lightSeg.bottomJoint.diameter, lightSeg.diameter);
    assert.equal(lightSeg.topJoint.diameter, lightSeg.diameter);

    const medBridge = buildCavityBridge(
        { x: 0, y: 0, z: 31 },
        { x: 0, y: 0, z: -1 },
        'm-cavity-cap',
        mesh,
        {
            shaftDiameterMm: 1.00,
            maxShaftDiameterMm: 1.20,
            tipContactDiameterMm: 0.35,
        },
    );
    assert.ok(medBridge && medBridge.kind === 'stick', 'expected 25 mm stick cavity bridge');
    const medStick = medBridge.entity as unknown as typeof lightStick;
    const medSeg = medStick.segments[0];
    assert.ok(medSeg.bottomJoint && medSeg.topJoint);
    assert.ok(
        medSeg.diameter <= 1.20 + 1e-6 && medSeg.diameter > 1.00,
        `25 mm stick with 1.20 mm trunk cap should thicken within (1.00, 1.20], got ${medSeg.diameter}`,
    );
    assert.ok(medStick.contactConeA.profile.bodyDiameterMm <= medSeg.diameter + 1e-6);
    assert.ok(medStick.contactConeB.profile.bodyDiameterMm <= medSeg.diameter + 1e-6);
    assert.equal(medSeg.bottomJoint.diameter, medSeg.diameter);
    assert.equal(medSeg.topJoint.diameter, medSeg.diameter);
});
