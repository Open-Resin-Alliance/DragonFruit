import assert from 'node:assert/strict';
import test from 'node:test';

import '../state';
import { buildContactBridge, getSupportTypeDescriptor } from '../supportTypeRegistry';
import { buildTwig } from '../SupportTypes/Twig/twigBuilder';

test('buildTwig persists explicit origin and omits absent origin', () => {
    const withOrigin = buildTwig({
        modelId: 'm-origin',
        aPos: { x: 0, y: 0, z: 4 },
        aNormal: { x: 0, y: 0, z: 1 },
        bPos: { x: 0, y: 0, z: 6 },
        bNormal: { x: 0, y: 0, z: -1 },
        origin: 'spike',
    });
    assert.equal(withOrigin.twig.origin, 'spike');

    const withoutOrigin = buildTwig({
        modelId: 'm-origin',
        aPos: { x: 0, y: 0, z: 4 },
        aNormal: { x: 0, y: 0, z: 1 },
        bPos: { x: 0, y: 0, z: 6 },
        bNormal: { x: 0, y: 0, z: -1 },
    });
    assert.equal(withoutOrigin.twig.origin, undefined);
    assert.equal('origin' in withoutOrigin.twig, false);
    assert.equal(getSupportTypeDescriptor('twig').hasOrigin, true);
});

test('buildContactBridge forwards twig origin into the created entity', () => {
    const bridged = buildContactBridge('twig', {
        modelId: 'm-origin',
        aPos: { x: 0, y: 0, z: 4 },
        aNormal: { x: 0, y: 0, z: 1 },
        bPos: { x: 0, y: 0, z: 6 },
        bNormal: { x: 0, y: 0, z: -1 },
        origin: 'stabilizer',
    });
    assert.ok(bridged);
    const entity = bridged.entity;
    assert.equal('origin' in entity ? entity.origin : undefined, 'stabilizer');
});
