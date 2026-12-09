import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { createDefaultAutoSupportSettings } from '../settings';
import type { CandidatePoint } from '../types';
import {
    generateGridCandidates,
    leadingEdgeBumperScale,
} from '../gridPlacement';
import {
    optimizeContactsByTraction,
    type RepresentativeLayerProfile,
} from '../tractionOptimization';

function makeTiltedPlateIsland(
    id: string,
    leadLengthY: number,
    depthX: number,
    tiltDeg = 12,
): DetectedIsland {
    const rad = (tiltDeg * Math.PI) / 180;
    const tanA = Math.tan(rad);
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    const halfY = leadLengthY * 0.5;
    const zAtX = (x: number): number => 5.0 + x * tanA;

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = 0; x <= depthX + 1e-9; x += 0.25) {
        const z = zAtX(x);
        for (let y = -halfY; y <= halfY + 1e-9; y += 0.25) {
            voxels.push({ x, y, z });
        }
    }
    const maxZ = zAtX(depthX);
    const fp = footprintFromPoints(voxels);

    return {
        id,
        source: 'overhang',
        steepFlat: false,
        overhangAngleDeg: tiltDeg,
        surfaceNormal: { x: -sinA, y: 0, z: -cosA },
        contact: new THREE.Vector3(depthX * 0.5, 0, 0.5 * (5.0 + maxZ)),
        baseZ: 5.0,
        maxZ,
        areaMm2: leadLengthY * depthX,
        contactVoxels: fp,
        // CCW outer perimeter loop: leading edge runs along x = 0 from y = +halfY to -halfY
        perimeterLoops: [[
            [0, -halfY, zAtX(0)],
            [depthX, -halfY, zAtX(depthX)],
            [depthX, halfY, zAtX(depthX)],
            [0, halfY, zAtX(0)],
        ]],
    };
}

test('P2R-C5-1: 3-regime smooth C1 leadingEdgeBumperScale ramps smoothly across small/medium/large L_lead with no 8-tip cliff', () => {
    // Pure C1 curve checks:
    assert.equal(leadingEdgeBumperScale(0), 0);
    assert.equal(leadingEdgeBumperScale(3.5), 0);
    assert.equal(leadingEdgeBumperScale(4.0), 0);
    const sMid1 = leadingEdgeBumperScale(10.0);
    assert.ok(sMid1 > 0.2 && sMid1 < 0.3, `medium-low regime scale ~0.25 (got ${sMid1})`);
    assert.ok(Math.abs(leadingEdgeBumperScale(16.0) - 0.5) < 1e-9, 'regime 2/3 knot at 16 mm equals 0.5');
    const sMid2 = leadingEdgeBumperScale(28.0);
    assert.ok(sMid2 > 0.7 && sMid2 < 0.8, `medium-high regime scale ~0.75 (got ${sMid2})`);
    assert.equal(leadingEdgeBumperScale(40.0), 1.0);
    assert.equal(leadingEdgeBumperScale(80.0), 1.0);

    // Monotonicity & finite-difference C1 smoothness across the knots (4, 16, 40 mm):
    let prev = 0;
    for (let L = 0; L <= 50; L += 0.5) {
        const cur = leadingEdgeBumperScale(L);
        assert.ok(cur >= prev - 1e-12, `scale must be monotonic at L=${L}`);
        prev = cur;
    }
    const eps = 1e-3;
    for (const knot of [4.0, 16.0, 40.0]) {
        const leftDeriv = (leadingEdgeBumperScale(knot) - leadingEdgeBumperScale(knot - eps)) / eps;
        const rightDeriv = (leadingEdgeBumperScale(knot + eps) - leadingEdgeBumperScale(knot)) / eps;
        assert.ok(
            Math.abs(leftDeriv - rightDeriv) < 1e-2,
            `C1 derivative continuity at knot ${knot} mm (left=${leftDeriv}, right=${rightDeriv})`,
        );
    }

    // End-to-end generateGridCandidates across tiny (3 mm), medium (16 mm), and large (60 mm) L_lead:
    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 10,
        gridAreaThresholdMm2: 4,
        suctionAreaExponent: 0,
    };

    const tinyOut = generateGridCandidates([makeTiltedPlateIsland('plate-tiny', 3.0, 12.0)], settings, undefined, undefined, false, 0, 5.0, 3.0);
    const tinyBumpers = tinyOut.filter((c) => c.id.startsWith('fill-bumper-'));
    assert.equal(tinyBumpers.length, 0, `tiny 3 mm leading edge must emit 0 bumpers (got ${tinyBumpers.length})`);

    const medOut = generateGridCandidates([makeTiltedPlateIsland('plate-med', 16.0, 14.0)], settings, undefined, undefined, false, 0, 5.0, 3.0);
    const medBumpers = medOut.filter((c) => c.id.startsWith('fill-bumper-'));
    assert.ok(
        medBumpers.length >= 2 && medBumpers.length <= 7,
        `medium 16 mm leading edge must emit moderate backing bumpers (got ${medBumpers.length})`,
    );

    const largeOut = generateGridCandidates([makeTiltedPlateIsland('plate-large', 60.0, 16.0)], settings, undefined, undefined, false, 0, 5.0, 3.0);
    const largeBumpers = largeOut.filter((c) => c.id.startsWith('fill-bumper-'));
    assert.ok(
        largeBumpers.length > 8,
        `large 60 mm leading edge must exceed legacy 8-tip cap (got ${largeBumpers.length})`,
    );
    assert.ok(
        largeBumpers.length > medBumpers.length,
        `large leading edge (${largeBumpers.length}) must emit more bumpers than medium (${medBumpers.length})`,
    );
});

test('P2R-C5-2: fill-bumper-* points are inset inward behind the leading edge and stay strictly inside the overhang footprint', () => {
    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 10,
        gridAreaThresholdMm2: 4,
        suctionAreaExponent: 0,
    };
    const island = makeTiltedPlateIsland('plate-inset', 36.0, 16.0);
    const out = generateGridCandidates([island], settings, undefined, undefined, false, 0, 5.0, 3.0);
    const bumpers = out.filter((c) => c.id.startsWith('fill-bumper-'));
    assert.ok(bumpers.length >= 6, `expected >= 6 fill-bumper-* points on 36 mm leading edge (got ${bumpers.length})`);

    for (const b of bumpers) {
        assert.ok(
            b.tipPos.x > 0.6 && b.tipPos.x < 3.0,
            `bumper x=${b.tipPos.x.toFixed(2)} must be inset inward behind x=0 leading edge`,
        );
        assert.ok(
            b.tipPos.y > -18.0 && b.tipPos.y < 18.0,
            `bumper y=${b.tipPos.y.toFixed(2)} must stay strictly inside [-18, 18] footprint`,
        );
    }
});

test('P2R-C5-3: tractionOptimization treats fill-bumper-* as hardProtected (survives Pass B/C) and !cvtMovable (frozen in CVT)', () => {
    const z = 10.0; // > modelMinZ (5.0) + 1.50 so ordinary fill-* IS CVT-movable
    const geom = new THREE.BoxGeometry(16, 16, 10);
    const mesh = new THREE.Mesh(geom);
    mesh.position.set(0, 0, z + 5);
    mesh.updateMatrixWorld(true);

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let y = -7; y <= 7 + 1e-6; y += 0.25) {
        for (let x = -7; x <= 7 + 1e-6; x += 0.25) {
            voxels.push({ x, y, z });
        }
    }
    const region = {
        id: 'ov-bumper-test',
        modelId: 'm-bumper',
        source: 'overhang',
        baseZ: z,
        maxZ: z,
        areaMm2: 196,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contact: new THREE.Vector3(0, 0, z),
        contactVoxels: footprintFromPoints(voxels),
    } as unknown as DetectedIsland;

    const makeCand = (id: string, x: number, y: number, overrides: Partial<CandidatePoint> = {}): CandidatePoint => ({
        id,
        islandId: 'ov-bumper-test',
        modelId: 'm-bumper',
        source: 'overhang',
        tipPos: { x, y, z },
        tipNormal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        zHeight: z,
        islandAreaMm2: 10,
        priority: 0,
        ...overrides,
    });

    const profile = {
        layers: [
            { zMm: 5.0, areaMm2: 20, perimeterMm: 18, tractionFactor: 1.0, components: [] },
            { zMm: z, areaMm2: 256, perimeterMm: 64, tractionFactor: 2.0, components: [] },
        ],
        peakAreaMm2: 256,
    } as unknown as RepresentativeLayerProfile;

    const settings = {
        ...createDefaultAutoSupportSettings(),
        areaPerSupportMm2: 12,
        sizingPreset: 'medium' as const,
    };

    // (a) CVT freeze check: place fill-bumper-* near the left edge with an empty center so CVT pulls
    //     movable fill-* points inward, while fill-bumper-* (!cvtMovable) must stay frozen at exact coords.
    const bumperX = -6.5;
    const bumperY = 0.0;
    const bumperCand = makeCand('fill-bumper-ov-bumper-test--6.50-0.00', bumperX, bumperY);
    const controlFill = makeCand('fill-ov-bumper-test-6.50-0.00', 6.5, 0.0);
    const resCvt = optimizeContactsByTraction(
        [bumperCand, controlFill],
        [region],
        settings,
        mesh,
        'm-bumper',
        { profile, zRange: { zMin: 5.0, zMax: z + 10 } },
    );
    const cvtBumper = resCvt.candidates.find((c) => c.id === bumperCand.id);
    const cvtControl = resCvt.candidates.find((c) => c.id === controlFill.id);
    assert.ok(cvtBumper, 'fill-bumper-* survives CVT run');
    assert.ok(cvtControl, 'control fill-* survives CVT run');
    assert.ok(
        Math.hypot(cvtControl.tipPos.x - 6.5, cvtControl.tipPos.y) > 0.1,
        'control ordinary fill-* moves under CVT when z - modelMinZ > 1.50',
    );
    assert.equal(cvtBumper.tipPos.x, bumperX, 'fill-bumper-* X must remain frozen (!cvtMovable)');
    assert.equal(cvtBumper.tipPos.y, bumperY, 'fill-bumper-* Y must remain frozen (!cvtMovable)');
    assert.equal(cvtBumper.tipPos.z, z, 'fill-bumper-* Z must remain frozen (!cvtMovable)');

    // (b) Pass C hardProtected check: place a discrete non-overhang anchor 0.30 mm away
    //     (inside the 0.75 mm duplicate threshold where Pass C prunes unprotected fill-*).
    const bumperPassC = makeCand('fill-bumper-ov-bumper-test-0.30-0.00', 0.30, 0.0, {
        islandAreaMm2: 0.4,
    });
    const nearbyAnchor = makeCand('island-competing', 0.0, 0.0, {
        source: 'minima',
        islandId: undefined,
    });
    const resPassC = optimizeContactsByTraction(
        [bumperPassC, nearbyAnchor],
        [region],
        settings,
        mesh,
        'm-bumper',
        { profile, zRange: { zMin: 5.0, zMax: z + 10 } },
    );
    assert.ok(
        resPassC.candidates.some((c) => c.id === bumperPassC.id),
        'fill-bumper-* must be hardProtected and survive Pass C even next to a discrete anchor',
    );
    mesh.geometry.dispose();
});
