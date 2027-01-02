import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings, updateGridSettings } from '../../Settings/state';
import { resetKickstandsInState, resetStore } from '../../state';
import { computeAutoSupportPlan, reinforcePostClosureStressTips } from '../autoPlace';
import { setModelMesh } from '../meshStore';
import { runSupportAnalysis } from '../supportAnalysis';

initializeBVH();

function makeMesh(geom: THREE.BufferGeometry): THREE.Mesh {
    geom.computeVertexNormals();
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function buildLiftedPureDiscreteFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    // Inverted teardrop/cone-capped body lifted to z_min = 6.0 mm: broad upper
    // cross-section (R = 6 mm, A ≈ 113 mm²) resting on a single discrete pole
    // (0 overhang islands, 0 bearing area on plate). Forces 1-3 initial tips/cones
    // to overload unless tractionProfile is sliced and Phase 5 reinforces them.
    const geom = new THREE.SphereGeometry(6.0, 48, 24);
    geom.translate(0, 0, 12.0); // z in [6.0, 18.0]
    const mesh = makeMesh(geom);

    const poleIsland: DetectedIsland = {
        id: 'v-lifted-pole',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(0, 0, 6.0),
        baseZ: 6.0,
        maxZ: 6.0,
        areaMm2: 1.0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([{ x: 0, y: 0, z: 6.0 }]),
    };

    return { mesh, islands: [poleIsland] };
}

function buildSolid30mmSphereFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    const R = 15.0;
    const CZ = 20.0; // z_min = 5.0 mm
    const R_CAP = R * Math.SQRT1_2;

    const geom = new THREE.SphereGeometry(R, 64, 32);
    geom.translate(0, 0, CZ);
    const mesh = makeMesh(geom);

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -R_CAP; x <= R_CAP; x += 0.4) {
        for (let y = -R_CAP; y <= R_CAP; y += 0.4) {
            const r2 = x * x + y * y;
            if (r2 <= R_CAP * R_CAP) {
                voxels.push({ x, y, z: CZ - Math.sqrt(Math.max(0, R * R - r2)) });
            }
        }
    }
    const rLoop = R_CAP - 0.10;
    const zLoop = CZ - Math.sqrt(Math.max(0, R * R - rLoop * rLoop));
    const perimeterLoop: Array<[number, number, number]> = [];
    for (let i = 0; i < 64; i++) {
        const theta = (i / 64) * Math.PI * 2;
        perimeterLoop.push([rLoop * Math.cos(theta), rLoop * Math.sin(theta), zLoop]);
    }

    const overhangIsland: DetectedIsland = {
        id: 'o-sphere-cap',
        source: 'overhang',
        contact: new THREE.Vector3(0, 0, CZ - R),
        baseZ: CZ - R,
        maxZ: zLoop,
        areaMm2: Math.PI * R_CAP * R_CAP,
        overhangAngleDeg: 30,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        prominenceMm: 0.05,
        perimeterLoops: [perimeterLoop],
        contactVoxels: footprintFromPoints(voxels),
        maxCantileverStandoffMm: 2.50,
        coreBackedFraction: 0.02,
    };

    const poleIsland: DetectedIsland = {
        id: 'v-sphere-pole',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(0, 0, CZ - R),
        baseZ: CZ - R,
        maxZ: CZ - R,
        areaMm2: 1.0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([{ x: 0, y: 0, z: CZ - R }]),
    };

    return { mesh, islands: [poleIsland, overhangIsland] };
}

test('O9.4: lifted pure-discrete model slices tractionProfile, reinforces tips/cones <= 85%, and matches runSupportAnalysis', () => {
    const prevGrid = getSettings().grid;
    updateGridSettings({ enabled: false });
    resetStore();
    resetKickstandsInState();
    const modelId = 'o9-4-lifted-discrete';
    const { mesh, islands } = buildLiftedPureDiscreteFixture();
    setModelMesh(modelId, mesh);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
        origWarn(...args);
    };

    try {
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { stabilizationEnabled: false },
            undefined,
            mesh,
            undefined,
            undefined,
            0.05,
        );
        assert.ok(plan, 'plan should be created');
        const phase5Errors = warnings.filter((w) => w.includes('Frame stress analysis failed'));
        assert.equal(phase5Errors.length, 0, `Expected 0 Phase 5 errors, got: ${phase5Errors.join('; ')}`);

        const frameStress = plan.analytics.forestReport?.frameStress;
        assert.ok(frameStress, 'frameStress should be populated');
        assert.ok(
            frameStress.layerProfile.length > 5,
            `Expected sliced tractionProfile (>5 layers) even with 0 overhang islands, got ${frameStress.layerProfile.length}`,
        );
        assert.equal(frameStress.overloadedTips, 0, `Expected 0 overloaded tips, got ${frameStress.overloadedTips}`);
        assert.equal(frameStress.overloadedMembers, 0, `Expected 0 overloaded members, got ${frameStress.overloadedMembers}`);
        assert.ok(
            frameStress.maxTipUtilizationPct <= 85,
            `Expected maxTipUtilizationPct <= 85%, got ${frameStress.maxTipUtilizationPct.toFixed(1)}%`,
        );
        assert.ok(
            frameStress.maxMemberUtilizationPct <= 85,
            `Expected maxMemberUtilizationPct <= 85%, got ${frameStress.maxMemberUtilizationPct.toFixed(1)}%`,
        );

        // Verify runSupportAnalysis parity with plan.analytics.forestReport.frameStress (taperedConeStress: true)
        const analysis = runSupportAnalysis(
            {
                modelId,
                islands: islands.map((i) => ({
                    ...i,
                    contact: { x: i.contact.x, y: i.contact.y, z: i.contact.z },
                })) as never,
                baseState: plan.support,
                appSettings: getSettings(),
                layerHeightMm: 0.05,
                analysis: { areaPerSupportMm2: 10 },
            },
            mesh,
        );
        assert.ok(
            Math.abs(analysis.frame.maxTipUtilizationPct - frameStress.maxTipUtilizationPct) <= 0.5,
            `Tip util mismatch: analysis=${analysis.frame.maxTipUtilizationPct.toFixed(2)}% vs plan=${frameStress.maxTipUtilizationPct.toFixed(2)}%`,
        );
        assert.ok(
            Math.abs(analysis.frame.maxMemberUtilizationPct - frameStress.maxMemberUtilizationPct) <= 0.5,
            `Member util mismatch: analysis=${analysis.frame.maxMemberUtilizationPct.toFixed(2)}% vs plan=${frameStress.maxMemberUtilizationPct.toFixed(2)}%`,
        );
        assert.equal(analysis.frame.overloadedTips, frameStress.overloadedTips);
        assert.equal(analysis.frame.overloadedMembers, frameStress.overloadedMembers);
    } finally {
        console.warn = origWarn;
        updateGridSettings(prevGrid);
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O9.4: a lifted small-island contact grows past the 0.26 mm detail floor when stress-hot', () => {
    const prevGrid = getSettings().grid;
    updateGridSettings({ enabled: false });
    resetStore();
    resetKickstandsInState();
    const modelId = 'o9-4-small-island-floor';
    const { mesh, islands } = buildLiftedPureDiscreteFixture();
    islands[0].areaMm2 = 0.05;
    setModelMesh(modelId, mesh);

    try {
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { stabilizationEnabled: false },
            undefined,
            mesh,
            undefined,
            undefined,
            0.05,
        );
        assert.ok(plan, 'plan should be created');
        const frameStress = plan.analytics.forestReport?.frameStress;
        assert.ok(frameStress, 'frameStress should be populated');
        assert.equal(frameStress.overloadedTips, 0,
            `expected 0 overloaded tips, got ${frameStress.overloadedTips} (max ${frameStress.maxTipUtilizationPct.toFixed(1)}%)`);
        const tipDiameters = Object.values(plan.support.trunks)
            .map((t) => t.contactCone?.profile?.contactDiameterMm ?? 0)
            .filter((d) => d > 0);
        assert.ok(tipDiameters.some((d) => d > 0.26 + 1e-6),
            `a hot wide-feature contact must grow past the detail floor, got ${JSON.stringify(tipDiameters)}`);
    } finally {
        updateGridSettings(prevGrid);
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('O9.4: solid 30 mm sphere has 0 Phase 5 exceptions and <= 85% peak tip & member utilization on both grid=off and grid=on', () => {
    const { mesh, islands } = buildSolid30mmSphereFixture();
    const prevGrid = getSettings().grid;

    try {
        for (const gridEnabled of [false, true]) {
            const mode = gridEnabled ? 'grid=on' : 'grid=off';
            updateGridSettings({ enabled: gridEnabled });
            resetStore();
            resetKickstandsInState();
            const modelId = `o9-4-solid-sphere-${gridEnabled ? 'grid' : 'nogrid'}`;
            setModelMesh(modelId, mesh);

            const warnings: string[] = [];
            const origWarn = console.warn;
            console.warn = (...args: unknown[]) => {
                warnings.push(args.map(String).join(' '));
                origWarn(...args);
            };
            try {
                const plan = computeAutoSupportPlan(
                    islands,
                    modelId,
                    { stabilizationEnabled: false },
                    undefined,
                    mesh,
                    undefined,
                    undefined,
                    0.05,
                );
                assert.ok(plan, `${mode}: plan should be created`);
                const phase5Errors = warnings.filter((w) => w.includes('Frame stress analysis failed'));
                assert.equal(phase5Errors.length, 0, `${mode}: expected 0 Phase 5 errors, got: ${phase5Errors.join('; ')}`);

                const frameStress = plan.analytics.forestReport?.frameStress;
                assert.ok(frameStress, `${mode}: frameStress should be present`);
                assert.equal(
                    frameStress.overloadedTips,
                    0,
                    `${mode}: expected 0 overloaded tips, got ${frameStress.overloadedTips} (max ${frameStress.maxTipUtilizationPct.toFixed(1)}%, hot=${JSON.stringify(frameStress.hotspots.slice(0, 4).map((h) => ({ k: h.kind, ek: h.entityKind, u: Math.round(h.utilizationPct), pos: h.pos })))})`,
                );
                assert.equal(frameStress.overloadedMembers, 0, `${mode}: expected 0 overloaded members, got ${frameStress.overloadedMembers}`);
                assert.ok(
                    frameStress.maxTipUtilizationPct <= 85,
                    `${mode}: expected maxTipUtilizationPct <= 85%, got ${frameStress.maxTipUtilizationPct.toFixed(1)}%`,
                );
                const topH = frameStress.hotspots[0];
                const topTr = topH?.entityKind === 'trunk' ? plan.support.trunks[topH.entityId] : undefined;
                assert.ok(
                    frameStress.maxMemberUtilizationPct <= 85,
                    `${mode}: expected maxMemberUtilizationPct <= 85%, got ${frameStress.maxMemberUtilizationPct.toFixed(1)}% (top=${JSON.stringify(topH && { k: topH.kind, ek: topH.entityKind, r: topH.role, u: Math.round(topH.utilizationPct), pos: topH.pos })}, dias=${JSON.stringify(topTr?.segments.map((s) => s.diameter))})`,
                );
            } finally {
                console.warn = origWarn;
            }
        }
    } finally {
        updateGridSettings(prevGrid);
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});

test('reinforcePostClosureStressTips upsizes an overloaded 0.26 mm tip left by closure', () => {
    const prevGrid = getSettings().grid;
    updateGridSettings({ enabled: false });
    resetStore();
    resetKickstandsInState();
    const modelId = 'post-closure-upsize-test';
    const { mesh, islands } = buildLiftedPureDiscreteFixture();
    setModelMesh(modelId, mesh);

    try {
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { stabilizationEnabled: false },
            undefined,
            mesh,
            undefined,
            undefined,
            0.05,
        );
        assert.ok(plan, 'plan should be created');
        const trunk = Object.values(plan.support.trunks)[0];
        assert.ok(trunk?.contactCone?.profile, 'expected at least one trunk contact cone');

        // Simulate a residual closure tip placed at the 0.26 mm detail floor.
        const shrunkPlan = {
            ...plan,
            support: {
                ...plan.support,
                trunks: {
                    ...plan.support.trunks,
                    [trunk.id]: {
                        ...trunk,
                        contactCone: {
                            ...trunk.contactCone,
                            profile: {
                                ...trunk.contactCone.profile,
                                contactDiameterMm: 0.26,
                                maxContactDiameterMm: 0.26,
                            },
                        },
                    },
                },
            },
        };

        const reinforced = reinforcePostClosureStressTips(shrunkPlan, modelId, mesh, {
            layerHeightMm: 0.05,
        });
        const finalTipMm = reinforced.support.trunks[trunk.id]?.contactCone?.profile?.contactDiameterMm ?? 0;
        assert.ok(
            finalTipMm > 0.26 + 1e-6,
            `expected post-closure stress check to grow 0.26 mm tip, got ${finalTipMm}`,
        );
    } finally {
        updateGridSettings(prevGrid);
        clearSDFCacheForMesh(mesh.uuid);
        mesh.geometry.dispose();
    }
});
