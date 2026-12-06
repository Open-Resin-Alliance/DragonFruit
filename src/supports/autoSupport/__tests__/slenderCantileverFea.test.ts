import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { roundBarInertiaMm4 } from '../greenMaterialCalibration';
import {
    computeTipNeckRotationalStiffness,
    solveSlenderRungStep,
} from '../slenderCantileverFea';

test('computeTipNeckRotationalStiffness reproduces k_theta ~= 0.170 N*mm/rad at canonical tip neck', () => {
    const res = computeTipNeckRotationalStiffness({
        tipDiameterMm: 0.25,
        bodyDiameterMm: 0.80,
        coneLengthMm: 1.25,
        neckCylLengthMm: 0.20,
    });
    assert.ok(
        Math.abs(res.kThetaNmmPerRad - 0.170) < 0.002,
        `expected kTheta ~= 0.170 N*mm/rad, got ${res.kThetaNmmPerRad}`,
    );
    assert.ok(res.lNeckEffMm > 0.20 && res.lNeckEffMm < 0.50);
    assert.ok(Math.abs(res.iTipMm4 - roundBarInertiaMm4(0.25)) < 1e-12);
    assert.ok(Math.abs(res.wTipMm3 - (Math.PI * 0.25 ** 3) / 32) < 1e-12);
    assert.ok(Math.abs(res.aTipMm2 - Math.PI * 0.125 ** 2) < 1e-12);
});

test('solveSlenderRungStep pinned-tip O1.0 mm spear at 30 deg yields deltaZMm in [1.25, 3.2] mm', () => {
    const d = 1.0;
    const areaMm2 = Math.PI * (d * 0.5) ** 2;
    const iGovMm4 = roundBarInertiaMm4(d);
    const res = solveSlenderRungStep({
        pinnedTip: true,
        thicknessMinorMm: d,
        areaMm2,
        iGovMm4,
        tiltRad: (30 * Math.PI) / 180,
        tipDiameterMm: 0.25,
    });

    assert.equal(res.regime, 'pinned_tip');
    assert.ok(res.deltaZMm >= 1.25 && res.deltaZMm <= 3.2, `deltaZMm=${res.deltaZMm} out of [1.25, 3.2]`);
    assert.equal(res.lCritRawMm, res.deltaZMm);
    assert.equal(res.coupleMinMm, 1.25);
    assert.ok(res.dzRockMm !== undefined && res.dzRockMm > 0);
    assert.ok(res.dzNeckMm !== undefined && res.dzNeckMm > 0);
    assert.ok(res.f1N !== undefined && res.f1N > 0);

    // Larger tip diameter raises coupleMinMm = max(1.25, 3.5 * d_tip)
    const thickTip = solveSlenderRungStep({
        pinnedTip: true,
        thicknessMinorMm: d,
        areaMm2,
        iGovMm4,
        tiltRad: (30 * Math.PI) / 180,
        tipDiameterMm: 0.50,
    });
    assert.equal(thickTip.coupleMinMm, 1.75);
    assert.ok(thickTip.deltaZMm >= 1.75 && thickTip.deltaZMm <= 3.2);
});

test('solveSlenderRungStep clamped 3x3x16 mm beam yields lCritRawMm > 16.0 mm and obeys bracing compliance etaC', () => {
    const b = 3.0;
    const areaMm2 = b * b;
    const iGovMm4 = (b * b ** 3) / 12; // 6.75 mm^4
    const zModGovMm3 = (b * b ** 2) / 6; // 4.5 mm^3

    const rigid = solveSlenderRungStep({
        pinnedTip: false,
        rigidBase: true,
        thicknessMinorMm: b,
        areaMm2,
        iGovMm4,
        zModGovMm3,
        tiltRad: 0,
    });
    assert.equal(rigid.regime, 'clamped_cantilever');
    assert.equal(rigid.etaC, 1.0);
    assert.ok(rigid.lCritRawMm > 16.0, `expected lCritRawMm > 16.0, got ${rigid.lCritRawMm}`);
    assert.ok(rigid.deltaZMm >= 1.5 && rigid.deltaZMm <= 18.0);
    assert.ok(rigid.lDeflectMm! > 16.0);
    assert.ok(rigid.lStressMm! > 16.0);
    assert.ok(rigid.lBuckleMm! > 16.0);

    // Non-rigid braced base reduces etaC < 1 and shortens lDeflectMm
    const compliant = solveSlenderRungStep({
        pinnedTip: false,
        rigidBase: false,
        kBracePerpNPerMm: 2.0,
        hCoupleMm: 2.0,
        lEstMm: 6.0,
        thicknessMinorMm: b,
        areaMm2,
        iGovMm4,
        zModGovMm3,
        tiltRad: 0,
    });
    assert.ok(compliant.etaC! > 0 && compliant.etaC! < 1.0);
    assert.ok(compliant.lDeflectMm! < rigid.lDeflectMm!);
});

test('slenderCantileverFea.ts is worker-safe with zero DOM globals or module-scope side effects', () => {
    const src = readFileSync(
        resolve(process.cwd(), 'src/supports/autoSupport/slenderCantileverFea.ts'),
        'utf8',
    );
    assert.ok(!/\b(window|document|localStorage|sessionStorage|navigator)\b/.test(src));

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
});
