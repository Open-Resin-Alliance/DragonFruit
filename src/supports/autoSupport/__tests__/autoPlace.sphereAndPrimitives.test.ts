import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { resetKickstandsInState, resetStore } from '../../state';
import type { SupportState } from '../../types';
import { computeAutoSupportPlan } from '../autoPlace';
import {
    isTrivialWallBackedOverhangLedge,
    measureCandidateCantileverStandoffMm,
} from '../candidateGeneration';
import { setModelMesh } from '../meshStore';
import { createDefaultAutoSupportSettings, resolveIslandPlacementPolicy } from '../settings';

initializeBVH();

const SPHERE_RADIUS = 15.0;
const SPHERE_CENTER_Z = 20.0; // z_min = 5.0 mm
const R_CAP = SPHERE_RADIUS * Math.SQRT1_2; // 10.6066 mm (45° cap)

function buildSphereFixture(withRustStandoffFields: boolean): {
    mesh: THREE.Mesh;
    islands: DetectedIsland[];
    overhangIsland: DetectedIsland;
} {
    const geom = new THREE.SphereGeometry(SPHERE_RADIUS, 64, 32);
    geom.translate(0, 0, SPHERE_CENTER_Z);
    geom.computeVertexNormals();
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    // Build 45° lower overhang cap footprint (r <= R_cap)
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    const step = 0.4;
    for (let x = -R_CAP; x <= R_CAP; x += step) {
        for (let y = -R_CAP; y <= R_CAP; y += step) {
            const r2 = x * x + y * y;
            if (r2 <= R_CAP * R_CAP) {
                const z = SPHERE_CENTER_Z - Math.sqrt(Math.max(0, SPHERE_RADIUS * SPHERE_RADIUS - r2));
                voxels.push({ x, y, z });
            }
        }
    }

    // Outer perimeter loop at r = R_CAP - 0.10 mm (matches SCAN_PERIMETER_BASE_INSET_MM)
    const rLoop = R_CAP - 0.10;
    const zLoop = SPHERE_CENTER_Z - Math.sqrt(SPHERE_RADIUS * SPHERE_RADIUS - rLoop * rLoop);
    const loopSegs = 64;
    const perimeterLoop: Array<[number, number, number]> = [];
    for (let i = 0; i < loopSegs; i++) {
        const theta = (i / loopSegs) * Math.PI * 2;
        perimeterLoop.push([rLoop * Math.cos(theta), rLoop * Math.sin(theta), zLoop]);
    }

    const overhangIsland: DetectedIsland = {
        id: 'o-sphere-cap',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, SPHERE_CENTER_Z - SPHERE_RADIUS),
        baseZ: SPHERE_CENTER_Z - SPHERE_RADIUS,
        maxZ: zLoop,
        areaMm2: Math.PI * R_CAP * R_CAP,
        overhangAngleDeg: 30,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        prominenceMm: 0.05,
        perimeterLoops: [perimeterLoop],
        contactVoxels: footprintFromPoints(voxels),
        ...(withRustStandoffFields
            ? {
                maxCantileverStandoffMm: 2.50,
                coreBackedFraction: 0.02,
            }
            : {}),
    };

    const poleIsland: DetectedIsland = {
        id: 'v-sphere-pole',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(0, 0, SPHERE_CENTER_Z - SPHERE_RADIUS),
        baseZ: SPHERE_CENTER_Z - SPHERE_RADIUS,
        maxZ: SPHERE_CENTER_Z - SPHERE_RADIUS,
        areaMm2: 1.0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([{ x: 0, y: 0, z: SPHERE_CENTER_Z - SPHERE_RADIUS }]),
    };

    return { mesh, islands: [poleIsland, overhangIsland], overhangIsland };
}

function collectAllTips(support: SupportState): Array<{ x: number; y: number; z: number }> {
    const tips: Array<{ x: number; y: number; z: number }> = [];
    for (const t of Object.values(support.trunks ?? {})) if (t.contactCone?.pos) tips.push(t.contactCone.pos);
    for (const s of Object.values(support.stumps ?? {})) if (s.contactCone?.pos) tips.push(s.contactCone.pos);
    for (const b of Object.values(support.branches ?? {})) if (b.contactCone?.pos) tips.push(b.contactCone.pos);
    for (const l of Object.values(support.leaves ?? {})) if (l.contactCone?.pos) tips.push(l.contactCone.pos);
    return tips;
}

function assertSpherePlanSymmetryAndPerimeter(
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    label: string,
): void {
    const outerRingTips = tips.filter((t) => Math.hypot(t.x, t.y) >= 9.4);
    const rMax = tips.reduce((acc, t) => Math.max(acc, Math.hypot(t.x, t.y)), 0);

    assert.ok(
        outerRingTips.length >= 18,
        `${label}: expected >= 18 outer perimeter tips at r >= 9.4 mm, got ${outerRingTips.length} (total=${tips.length}, r_max=${rMax.toFixed(2)})`,
    );
    assert.ok(
        rMax >= 9.9,
        `${label}: expected r_max >= 9.9 mm (R_cap=${R_CAP.toFixed(2)}), got ${rMax.toFixed(2)}`,
    );

    let qPP = 0;
    let qMP = 0;
    let qMM = 0;
    let qPM = 0;
    for (const t of tips) {
        if (Math.hypot(t.x, t.y) < 0.25) continue;
        if (t.x >= 0 && t.y >= 0) qPP++;
        else if (t.x < 0 && t.y >= 0) qMP++;
        else if (t.x < 0 && t.y < 0) qMM++;
        else qPM++;
    }
    const quadTotal = qPP + qMP + qMM + qPM;
    const quads = [qPP, qMP, qMM, qPM];
    const minQ = Math.min(...quads);
    const maxQ = Math.max(...quads);
    for (const [name, q] of [
        ['Q_pp', qPP],
        ['Q_mp', qMP],
        ['Q_mm', qMM],
        ['Q_pm', qPM],
    ] as const) {
        assert.ok(
            q / Math.max(1, quadTotal) >= 0.15,
            `${label}: quadrant ${name}=${q}/${quadTotal} (${((100 * q) / Math.max(1, quadTotal)).toFixed(1)}%) < 15% (quads=${JSON.stringify(quads)})`,
        );
    }
    const ratio = maxQ / Math.max(1, minQ);
    assert.ok(
        ratio <= 1.45,
        `${label}: quadrant imbalance max/min = ${maxQ}/${minQ} = ${ratio.toFixed(2)} > 1.45 (quads=${JSON.stringify(quads)})`,
    );
}

test('O9.1: measureCandidateCantileverStandoffMm returns Infinity across pole, mid, and rim of 30 mm sphere', () => {
    const { mesh } = buildSphereFixture(false);
    try {
        const zAt = (r: number) => SPHERE_CENTER_Z - Math.sqrt(SPHERE_RADIUS * SPHERE_RADIUS - r * r);
        const samples: Array<{ label: string; pt: { x: number; y: number; z: number }; avgNormal: { x: number; y: number; z: number } }> = [
            { label: 'pole', pt: { x: 0, y: 0, z: zAt(0) }, avgNormal: { x: 0, y: 0, z: -1 } },
            { label: 'mid +X', pt: { x: 5.74, y: 0, z: zAt(5.74) }, avgNormal: { x: 0, y: 0, z: -1 } },
            { label: 'mid -X (biased normal)', pt: { x: -5.74, y: 0, z: zAt(5.74) }, avgNormal: { x: 0.35, y: 0, z: -0.93 } },
            { label: 'rim +X', pt: { x: R_CAP, y: 0, z: zAt(R_CAP) }, avgNormal: { x: 0, y: 0, z: -1 } },
            { label: 'rim -X', pt: { x: -R_CAP, y: 0, z: zAt(R_CAP) }, avgNormal: { x: 0, y: 0, z: -1 } },
            { label: 'rim +Y', pt: { x: 0, y: R_CAP, z: zAt(R_CAP) }, avgNormal: { x: 0, y: 0, z: -1 } },
            { label: 'rim -Y', pt: { x: 0, y: -R_CAP, z: zAt(R_CAP) }, avgNormal: { x: 0, y: 0, z: -1 } },
        ];
        for (const s of samples) {
            const standoff = measureCandidateCantileverStandoffMm(s.pt, s.avgNormal, mesh, 0.05);
            assert.equal(
                standoff,
                Infinity,
                `${s.label}: expected Infinity standoff on 30 mm sphere, got ${standoff}`,
            );
        }
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O9.1: 30 mm sphere is never suppressed as wall-backed ledge and gets symmetric full outer perimeter ring (Rust fields + TS fallback)', () => {
    const settings = createDefaultAutoSupportSettings();
    const policy = resolveIslandPlacementPolicy(settings);

    for (const withRustFields of [true, false]) {
        const label = withRustFields ? 'Rust-standoff' : 'TS-fallback';
        resetStore();
        resetKickstandsInState();
        const modelId = `o9-1-sphere-${label}`;
        const { mesh, islands, overhangIsland } = buildSphereFixture(withRustFields);
        setModelMesh(modelId, mesh);

        try {
            assert.equal(
                isTrivialWallBackedOverhangLedge(overhangIsland, policy, mesh, 0.05),
                false,
                `${label}: 30 mm sphere must NOT be classified as trivial wall-backed ledge`,
            );

            const plan = computeAutoSupportPlan(
                islands,
                modelId,
                { debugSkipAutoBracing: true, stabilizationEnabled: false },
                undefined,
                mesh,
            );
            assert.ok(plan, `${label}: auto-support plan should be created`);
            const tips = collectAllTips(plan.support);
            assertSpherePlanSymmetryAndPerimeter(tips, label);
        } finally {
            clearSDFCacheForMesh(mesh.uuid);
            mesh.geometry.dispose();
        }
    }
});
