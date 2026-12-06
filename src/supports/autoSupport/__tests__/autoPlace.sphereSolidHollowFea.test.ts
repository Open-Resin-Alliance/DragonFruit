import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings, updateGridSettings } from '../../Settings/state';
import { resetKickstandsInState, resetStore } from '../../state';
import type { SupportState } from '../../types';
import { computeAutoSupportPlan, classifyBakedInteriorIslands } from '../autoPlace';
import { getCachedRepresentativeLayers } from '../frameStressState';
import { setModelMesh } from '../meshStore';
import { buildSupportGraph, solveSupportFrameStress } from '../supportGraphStress';

initializeBVH();

const SPHERE_RADIUS = 15.0;
const SPHERE_CENTER_Z = 20.0; // z_min = 5.0 mm
const R_CAP = SPHERE_RADIUS * Math.SQRT1_2; // 10.6066 mm (45° cap)

function buildSphereGeometry(radius: number, invertWinding: boolean): THREE.BufferGeometry {
    const geom = new THREE.SphereGeometry(radius, 64, 32);
    geom.translate(0, 0, SPHERE_CENTER_Z);
    if (invertWinding) {
        const idx = geom.getIndex();
        if (idx) {
            const arr = idx.array as Uint16Array | Uint32Array;
            for (let i = 0; i < arr.length; i += 3) {
                const tmp = arr[i + 1];
                arr[i + 1] = arr[i + 2];
                arr[i + 2] = tmp;
            }
            idx.needsUpdate = true;
        }
    }
    geom.computeVertexNormals();
    return geom;
}

function mergeTwoIndexedGeometries(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
    const posA = a.getAttribute('position') as THREE.BufferAttribute;
    const posB = b.getAttribute('position') as THREE.BufferAttribute;
    const idxA = a.getIndex()!;
    const idxB = b.getIndex()!;

    const positions = new Float32Array((posA.count + posB.count) * 3);
    positions.set(posA.array as Float32Array, 0);
    positions.set(posB.array as Float32Array, posA.count * 3);

    const indices = new Uint32Array(idxA.count + idxB.count);
    for (let i = 0; i < idxA.count; i++) indices[i] = idxA.getX(i);
    for (let i = 0; i < idxB.count; i++) indices[idxA.count + i] = idxB.getX(i) + posA.count;

    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setIndex(new THREE.BufferAttribute(indices, 1));
    merged.computeVertexNormals();
    return merged;
}

function makeMesh(geom: THREE.BufferGeometry): THREE.Mesh {
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function buildSphereOuterIslands(): DetectedIsland[] {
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

    const rLoop = R_CAP - 0.10;
    const zLoop = SPHERE_CENTER_Z - Math.sqrt(Math.max(0, SPHERE_RADIUS * SPHERE_RADIUS - rLoop * rLoop));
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
        maxCantileverStandoffMm: 2.50,
        coreBackedFraction: 0.02,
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

    return [poleIsland, overhangIsland];
}

function collectTipMetrics(support: SupportState): { count: number; totalTipAreaMm2: number } {
    let count = 0;
    let totalTipAreaMm2 = 0;
    const addCone = (d?: number) => {
        const dia = d ?? 0.30;
        count++;
        totalTipAreaMm2 += Math.PI * 0.25 * dia * dia;
    };
    for (const t of Object.values(support.trunks ?? {})) if (t.contactCone?.pos) addCone(t.contactCone.profile?.contactDiameterMm);
    for (const s of Object.values(support.stumps ?? {})) if (s.contactCone?.pos) addCone(s.contactCone.profile?.contactDiameterMm);
    for (const b of Object.values(support.branches ?? {})) if (b.contactCone?.pos) addCone(b.contactCone.profile?.contactDiameterMm);
    for (const l of Object.values(support.leaves ?? {})) if (l.contactCone?.pos) addCone(l.contactCone.profile?.contactDiameterMm);
    return { count, totalTipAreaMm2 };
}

function runSphereConfig(args: {
    label: string;
    mesh: THREE.Mesh;
    cavityMesh?: THREE.Mesh;
    gridEnabled: boolean;
    extraIslands?: DetectedIsland[];
}) {
    const prevGrid = getSettings().grid;
    updateGridSettings({ enabled: args.gridEnabled });
    resetStore();
    resetKickstandsInState();
    const modelId = `o9-3-${args.label}-${args.gridEnabled ? 'grid' : 'nogrid'}`;
    setModelMesh(modelId, args.mesh);
    try {
        const islands = [...buildSphereOuterIslands(), ...(args.extraIslands ?? [])];
        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { sizingPreset: 'medium', stabilizationEnabled: false },
            undefined,
            args.mesh,
            undefined,
            args.cavityMesh,
            0.05,
        );
        assert.ok(plan, `${args.label}: plan should be generated`);
        const tips = collectTipMetrics(plan.support);
        const frameStress = plan.analytics.forestReport?.frameStress
            ?? solveSupportFrameStress(
                buildSupportGraph(plan.support, modelId),
                getCachedRepresentativeLayers(args.mesh, 0.05, args.cavityMesh),
                { taperedConeStress: true },
            );
        return {
            plan,
            volMm3: plan.analytics.sizingDebug?.modelVolumeMm3 ?? 0,
            peakPeelN: frameStress.peakLayerPeelForceN,
            maxTipUtilPct: frameStress.maxTipUtilizationPct,
            maxMemUtilPct: frameStress.maxMemberUtilizationPct,
            tipCount: tips.count,
            totalTipAreaMm2: tips.totalTipAreaMm2,
        };
    } finally {
        updateGridSettings(prevGrid);
        clearSDFCacheForMesh(args.mesh.uuid);
        if (args.cavityMesh) clearSDFCacheForMesh(args.cavityMesh.uuid);
    }
}

test('O9.3: 30 mm sphere solid vs baked hollow (t=3.0, t=1.5) vs split unbaked hollow (t=1.5) volume, peel force, and differential capacity', () => {
    const solidGeom = buildSphereGeometry(SPHERE_RADIUS, false);
    const cavity30Geom = buildSphereGeometry(12.0, false);
    const cavity30CwGeom = buildSphereGeometry(12.0, true);
    const baked30Geom = mergeTwoIndexedGeometries(solidGeom, cavity30CwGeom);

    const cavity15Geom = buildSphereGeometry(13.5, false);
    const cavity15CwGeom = buildSphereGeometry(13.5, true);
    const baked15Geom = mergeTwoIndexedGeometries(solidGeom, cavity15CwGeom);

    const solidMesh = makeMesh(solidGeom);
    const baked30Mesh = makeMesh(baked30Geom);
    const cavity30Mesh = makeMesh(cavity30Geom);
    const baked15Mesh = makeMesh(baked15Geom);
    const cavity15Mesh = makeMesh(cavity15Geom);

    try {
        for (const gridEnabled of [false, true]) {
            const mode = gridEnabled ? 'grid=on' : 'grid=off';
            const solid = runSphereConfig({ label: 'solid', mesh: solidMesh, gridEnabled });
            const baked30 = runSphereConfig({ label: 'baked-t3.0', mesh: baked30Mesh, cavityMesh: cavity30Mesh, gridEnabled });
            const baked15 = runSphereConfig({ label: 'baked-t1.5', mesh: baked15Mesh, cavityMesh: cavity15Mesh, gridEnabled });
            const split15 = runSphereConfig({ label: 'split-t1.5', mesh: solidMesh, cavityMesh: cavity15Mesh, gridEnabled });

            // 1. Volume: never double-subtracted to 0
            assert.ok(solid.volMm3 >= 13800 && solid.volMm3 <= 14300, `${mode} solid vol=${solid.volMm3}`);
            assert.ok(baked30.volMm3 >= 6700 && baked30.volMm3 <= 7050, `${mode} baked t=3.0 vol=${baked30.volMm3} (expected ~6800-6950)`);
            assert.ok(baked15.volMm3 >= 3700 && baked15.volMm3 <= 3950, `${mode} baked t=1.5 vol=${baked15.volMm3} (expected ~3750-3900)`);
            assert.ok(split15.volMm3 >= 3700 && split15.volMm3 <= 3950, `${mode} split t=1.5 vol=${split15.volMm3} (expected ~3750-3900)`);

            // 2. Peak peel force reflects wall thickness across baked & split cavityMesh
            assert.ok(
                solid.peakPeelN > 2.2 * baked30.peakPeelN,
                `${mode}: expected F_solid (${solid.peakPeelN.toFixed(2)}N) > 2.2 * F_t3.0 (${baked30.peakPeelN.toFixed(2)}N)`,
            );
            assert.ok(
                2.2 * baked30.peakPeelN > 3.8 * baked15.peakPeelN,
                `${mode}: expected 2.2 * F_t3.0 (${(2.2 * baked30.peakPeelN).toFixed(2)}N) > 3.8 * F_t1.5 (${(3.8 * baked15.peakPeelN).toFixed(2)}N)`,
            );
            assert.ok(
                2.2 * baked30.peakPeelN > 3.8 * split15.peakPeelN,
                `${mode}: expected 2.2 * F_t3.0 (${(2.2 * baked30.peakPeelN).toFixed(2)}N) > 3.8 * F_split1.5 (${(3.8 * split15.peakPeelN).toFixed(2)}N)`,
            );
            assert.ok(
                Math.abs(baked15.peakPeelN - split15.peakPeelN) <= Math.max(0.5, 0.15 * baked15.peakPeelN),
                `${mode}: baked t=1.5 (${baked15.peakPeelN.toFixed(2)}N) and split t=1.5 (${split15.peakPeelN.toFixed(2)}N) should match`,
            );

            // 3. Differential support capacity: solid > t=3.0mm > t=1.5mm
            assert.ok(
                solid.totalTipAreaMm2 > baked30.totalTipAreaMm2,
                `${mode}: expected tip area solid (${solid.totalTipAreaMm2.toFixed(2)}mm², n=${solid.tipCount}) > t=3.0 (${baked30.totalTipAreaMm2.toFixed(2)}mm², n=${baked30.tipCount})`,
            );
            assert.ok(
                baked30.totalTipAreaMm2 > baked15.totalTipAreaMm2,
                `${mode}: expected tip area t=3.0 (${baked30.totalTipAreaMm2.toFixed(2)}mm², n=${baked30.tipCount}) > t=1.5 (${baked15.totalTipAreaMm2.toFixed(2)}mm², n=${baked15.tipCount})`,
            );
        }
    } finally {
        solidGeom.dispose();
        cavity30Geom.dispose();
        cavity30CwGeom.dispose();
        baked30Geom.dispose();
        cavity15Geom.dispose();
        cavity15CwGeom.dispose();
        baked15Geom.dispose();
    }
});

test('O9.3: inner ceiling overhang on single-mesh baked hollow without separate cavityMesh is classified interior === true', () => {
    const solidGeom = buildSphereGeometry(SPHERE_RADIUS, false);
    const cavity30CwGeom = buildSphereGeometry(12.0, true);
    const baked30Geom = mergeTwoIndexedGeometries(solidGeom, cavity30CwGeom);
    const baked30Mesh = makeMesh(baked30Geom);

    try {
        const innerCeilingZ = SPHERE_CENTER_Z + 12.0; // z = 32.0 mm (inside hollow ceiling)
        const innerCeilingIsland: DetectedIsland = {
            id: 'o-inner-ceiling',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, innerCeilingZ),
            baseZ: innerCeilingZ,
            maxZ: innerCeilingZ,
            areaMm2: 12.0,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints([
                { x: 0, y: 0, z: innerCeilingZ },
                { x: 0.5, y: 0, z: innerCeilingZ - 0.02 },
                { x: -0.5, y: 0, z: innerCeilingZ - 0.02 },
            ]),
        };

        const classified = classifyBakedInteriorIslands([innerCeilingIsland], baked30Mesh);
        assert.equal(classified.flagged, 1, 'Expected inner ceiling overhang to be flagged interior');
        assert.equal(classified.islands[0].interior, true, 'Expected inner ceiling overhang island.interior === true');

        const run = runSphereConfig({
            label: 'baked-single-mesh-interior',
            mesh: baked30Mesh,
            cavityMesh: undefined,
            gridEnabled: false,
            extraIslands: [innerCeilingIsland],
        });

        // No plate-rooted trunk should terminate at the inner ceiling (z > 28 mm);
        // interior contacts must either be bridged internally or rejected from plate routing.
        const plateTrunksAtInnerCeiling = Object.values(run.plan.support.trunks ?? {}).filter(
            (t) => t.contactCone?.pos && t.contactCone.pos.z > 28.0,
        );
        assert.equal(
            plateTrunksAtInnerCeiling.length,
            0,
            `Expected 0 plate-rooted trunks reaching inner ceiling at z=${innerCeilingZ}, got ${plateTrunksAtInnerCeiling.length}`,
        );
    } finally {
        solidGeom.dispose();
        cavity30CwGeom.dispose();
        baked30Geom.dispose();
    }
});
