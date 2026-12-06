import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import type { DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { updateGridSettings } from '../../Settings/state';
import { resetKickstandsInState, resetStore } from '../../state';
import type { SupportState } from '../../types';
import { classifyBakedInteriorIslands, computeAutoSupportPlan } from '../autoPlace';
import { setModelMesh } from '../meshStore';

initializeBVH();

function mergeGeometries(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
    const nonIndexed = geoms.map((g) => (g.index ? g.toNonIndexed() : g.clone()));
    let totalVerts = 0;
    for (const g of nonIndexed) {
        totalVerts += g.getAttribute('position').count;
    }
    const positions = new Float32Array(totalVerts * 3);
    let offset = 0;
    for (const g of nonIndexed) {
        const pos = g.getAttribute('position') as THREE.BufferAttribute;
        positions.set(pos.array as Float32Array, offset);
        offset += pos.count * 3;
        g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.computeVertexNormals();
    return merged;
}

function makeBox(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): THREE.BufferGeometry {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(cx, cy, cz);
    return g;
}

function makeCylZ(cx: number, cy: number, zMin: number, zMax: number, rTop: number, rBot = rTop, segs = 32): THREE.BufferGeometry {
    const h = zMax - zMin;
    const g = new THREE.CylinderGeometry(rTop, rBot, h, segs);
    g.rotateX(Math.PI / 2);
    g.translate(cx, cy, zMin + h * 0.5);
    return g;
}

function makeMesh(geom: THREE.BufferGeometry): THREE.Mesh {
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function buildOpenFrontAlcoveMesh(): THREE.Mesh {
    // 18x14x3 mm base (x in [-9,9], y in [-7,7], z in [0,3]),
    // back wall at y in [5,7], left wall x in [-9,-7], right wall x in [7,9],
    // roof at z in [12,14], front y = -7 completely open.
    const floor = makeBox(0, 0, 1.5, 18, 14, 3);
    const backWall = makeBox(0, 6, 7.5, 18, 2, 9);
    const leftWall = makeBox(-8, 0, 7.5, 2, 14, 9);
    const rightWall = makeBox(8, 0, 7.5, 2, 14, 9);
    const roof = makeBox(0, 0, 13, 18, 14, 2);
    return makeMesh(mergeGeometries([floor, backWall, leftWall, rightWall, roof]));
}

function buildSlopedCantileverMesh(): THREE.Mesh {
    // 25° sloped cantilever roof overhanging a base pedestal.
    const base = makeBox(-6, 0, 5, 6, 12, 10);
    const slab = new THREE.BoxGeometry(16, 12, 2);
    slab.rotateY(-(25 * Math.PI) / 180);
    slab.translate(2, 0, 12);
    return makeMesh(mergeGeometries([base, slab]));
}

function buildLiftedHumanoidMesh(baseRadiusMm: number): THREE.Mesh {
    // Scenic base disk z in [0, 3], lifted humanoid above it with groin, arms, chin overhangs.
    const base = makeCylZ(0, 0, 0, 3, baseRadiusMm, baseRadiusMm, 36);
    const leftLeg = makeCylZ(-2.5, 0, 3, 14, 1.6, 1.8, 16);
    const rightLeg = makeCylZ(2.5, 0, 3, 14, 1.6, 1.8, 16);
    const torso = makeBox(0, 0, 18, 8, 5, 8);
    const leftArm = makeBox(-6.5, 0, 18.5, 5, 2.5, 2.5);
    const rightArm = makeBox(6.5, 0, 18.5, 5, 2.5, 2.5);
    const neck = makeCylZ(0, 0, 22, 24, 1.4, 1.4, 16);
    const head = new THREE.SphereGeometry(3.2, 24, 16);
    head.translate(0, -3.2, 26.5);
    return makeMesh(mergeGeometries([base, leftLeg, rightLeg, torso, leftArm, rightArm, neck, head]));
}

function buildBakedHollowSphereMesh(withBottomDrainHole: boolean): THREE.Mesh {
    const centerZ = 20.0;
    const outer = new THREE.SphereGeometry(15.0, 48, 24);
    outer.translate(0, 0, centerZ);
    const inner = new THREE.SphereGeometry(12.0, 48, 24);
    inner.translate(0, 0, centerZ);
    // Invert inner winding (CW)
    const idx = inner.getIndex();
    if (idx) {
        const arr = idx.array as Uint16Array | Uint32Array;
        for (let i = 0; i < arr.length; i += 3) {
            const tmp = arr[i + 1];
            arr[i + 1] = arr[i + 2];
            arr[i + 2] = tmp;
        }
        idx.needsUpdate = true;
    }

    const filterDrainHole = (g: THREE.BufferGeometry): THREE.BufferGeometry => {
        if (!withBottomDrainHole) return g;
        const ni = g.index ? g.toNonIndexed() : g.clone();
        const pos = ni.getAttribute('position') as THREE.BufferAttribute;
        const kept: number[] = [];
        // Ø2 mm drain hole at bottom off-axis (x = 3, y = 0, z < centerZ)
        const hx = 3.0;
        const hy = 0.0;
        const r2Max = 1.0 * 1.0;
        for (let i = 0; i < pos.count; i += 3) {
            const cx = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3;
            const cy = (pos.getY(i) + pos.getY(i + 1) + pos.getY(i + 2)) / 3;
            const cz = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;
            if (cz < centerZ && (cx - hx) * (cx - hx) + (cy - hy) * (cy - hy) <= r2Max) {
                continue;
            }
            for (let k = 0; k < 3; k++) {
                kept.push(pos.getX(i + k), pos.getY(i + k), pos.getZ(i + k));
            }
        }
        const out = new THREE.BufferGeometry();
        out.setAttribute('position', new THREE.Float32BufferAttribute(kept, 3));
        out.computeVertexNormals();
        ni.dispose();
        return out;
    };

    const gOut = filterDrainHole(outer);
    const gIn = filterDrainHole(inner);
    return makeMesh(mergeGeometries([gOut, gIn]));
}

function makeIsland(id: string, x: number, y: number, z: number, areaMm2 = 6.0): DetectedIsland {
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(x, y, z),
        baseZ: z,
        maxZ: z,
        areaMm2,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints([{ x, y, z }]),
    };
}

function countOrphans(state: SupportState): number {
    const segOwner = new Set<string>();
    for (const t of Object.values(state.trunks)) {
        for (const s of t.segments) segOwner.add(s.id);
    }
    for (const b of Object.values(state.branches)) {
        for (const s of b.segments) segOwner.add(s.id);
    }
    let orphans = 0;
    for (const leaf of Object.values(state.leaves)) {
        const knot = state.knots[leaf.parentKnotId];
        if (!knot || !segOwner.has(knot.parentShaftId)) orphans++;
    }
    for (const branch of Object.values(state.branches)) {
        const knot = state.knots[branch.parentKnotId];
        if (!knot || !segOwner.has(knot.parentShaftId)) orphans++;
    }
    for (const trunk of Object.values(state.trunks)) {
        if (!state.roots[trunk.rootId]) orphans++;
    }
    return orphans;
}

test('O10.1 Test A: classifyBakedInteriorIslands rejects external alcoves/overhangs and detects baked hollow ceilings', () => {
    const alcoveMesh = buildOpenFrontAlcoveMesh();
    const alcoveIslands = [
        makeIsland('alcove-center', 0, 0, 12.0),
        makeIsland('alcove-left', -4, 2, 12.0),
        makeIsland('alcove-right', 4, 2, 12.0),
    ];
    const alcoveRes = classifyBakedInteriorIslands(alcoveIslands, alcoveMesh);
    assert.equal(alcoveRes.flagged, 0, 'open-front alcove roof must NOT be flagged interior');
    assert.equal(alcoveRes.islands.filter((i) => i.interior === true).length, 0);

    const slopeMesh = buildSlopedCantileverMesh();
    const slopeIslands = [
        makeIsland('slope-1', 2, 0, 10.9),
        makeIsland('slope-2', 6, 0, 12.7),
    ];
    const slopeRes = classifyBakedInteriorIslands(slopeIslands, slopeMesh);
    assert.equal(slopeRes.flagged, 0, '25° sloped cantilever must NOT be flagged interior');

    const humanoidMesh = buildLiftedHumanoidMesh(10.0);
    const humanoidIslands = [
        makeIsland('groin', 0, 0, 14.0),
        makeIsland('left-arm', -6.5, 0, 17.25),
        makeIsland('right-arm', 6.5, 0, 17.25),
        makeIsland('chin', 0, -3.2, 23.3),
    ];
    const humanoidRes = classifyBakedInteriorIslands(humanoidIslands, humanoidMesh);
    assert.equal(humanoidRes.flagged, 0, 'lifted humanoid overhangs over R=10mm base must NOT be flagged interior');

    const sealedHollow = buildBakedHollowSphereMesh(false);
    const sealedCeiling = [makeIsland('hollow-ceil', 0, 0, 32.0)];
    const sealedRes = classifyBakedInteriorIslands(sealedCeiling, sealedHollow);
    assert.equal(sealedRes.flagged, 1, 'sealed baked hollow sphere inner ceiling MUST be flagged interior');
    assert.equal(sealedRes.islands[0].interior, true);

    const drainedHollow = buildBakedHollowSphereMesh(true);
    const drainedCeiling = [makeIsland('hollow-ceil-drain', 0, 0, 32.0)];
    const drainedRes = classifyBakedInteriorIslands(drainedCeiling, drainedHollow);
    assert.equal(drainedRes.flagged, 1, 'baked hollow sphere with Ø2mm bottom drain hole MUST be flagged interior');
    assert.equal(drainedRes.islands[0].interior, true);
});

test('O10.1 Test B: open-front alcove and lifted humanoid route via Trunk/Dogleg/Fan ahead of sticks and twigs', () => {
    resetStore();
    resetKickstandsInState();
    updateGridSettings({ enabled: false });

    // 1. Open-front alcove (z=12mm roof over 18x14x3mm base)
    const alcoveMesh = buildOpenFrontAlcoveMesh();
    const alcoveModelId = 'o10-alcove';
    setModelMesh(alcoveModelId, alcoveMesh);
    try {
        const roofVoxels: Array<{ x: number; y: number; z: number }> = [];
        for (let x = -5.5; x <= 5.5; x += 1.0) {
            for (let y = -5.5; y <= -0.5; y += 1.0) {
                roofVoxels.push({ x, y, z: 12.0 });
            }
        }
        const alcoveIslands: DetectedIsland[] = [
            {
                id: 'alcove-roof',
                source: 'overhang',
                contact: new THREE.Vector3(0, -3, 12.0),
                baseZ: 12.0,
                maxZ: 12.0,
                areaMm2: 11 * 5,
                overhangAngleDeg: 0,
                surfaceNormal: { x: 0, y: 0, z: -1 },
                contactVoxels: footprintFromPoints(roofVoxels),
            },
        ];
        const plan = computeAutoSupportPlan(alcoveIslands, alcoveModelId, undefined, undefined, alcoveMesh);
        assert.ok(plan, 'alcove plan must be generated');
        const trunks = Object.keys(plan.support.trunks).length;
        const branches = Object.keys(plan.support.branches).length;
        const leaves = Object.keys(plan.support.leaves).length;
        const sticks = Object.keys(plan.support.sticks).length;
        const twigs = Object.keys(plan.support.twigs).length;
        const interiorSticks = Object.values(plan.support.sticks).filter((s) => (s.origin as string | undefined) === 'interior').length;
        const orphans = countOrphans(plan.support);

        assert.equal(interiorSticks, 0, `alcove must have 0 interior sticks (got ${interiorSticks})`);
        assert.equal(orphans, 0, `alcove must have 0 orphans (got ${orphans})`);
        assert.ok(trunks >= 1, `alcove must place >= 1 trunk/dogleg (got ${trunks})`);
        assert.ok(
            trunks + branches + leaves > (sticks + twigs) * 3,
            `alcove must route primarily via Trunk/Dogleg/Fan, not sticks/twigs (trunks=${trunks}, branches=${branches}, leaves=${leaves}, sticks=${sticks}, twigs=${twigs})`,
        );
    } finally {
        clearSDFCacheForMesh(alcoveMesh.uuid);
        setModelMesh(alcoveModelId, null);
    }

    // 2. Lifted humanoid over R=12.5mm base
    resetStore();
    resetKickstandsInState();
    const humMesh = buildLiftedHumanoidMesh(12.5);
    const humModelId = 'o10-humanoid';
    setModelMesh(humModelId, humMesh);
    try {
        const humIslands: DetectedIsland[] = [
            makeIsland('groin', 0, 0, 14.0, 4.0),
            makeIsland('l-arm-1', -6.5, 0, 17.25, 4.0),
            makeIsland('l-arm-2', -8.0, 0, 17.25, 3.0),
            makeIsland('r-arm-1', 6.5, 0, 17.25, 4.0),
            makeIsland('r-arm-2', 8.0, 0, 17.25, 3.0),
            makeIsland('chin', 0, -3.2, 23.3, 3.0),
        ];
        const plan = computeAutoSupportPlan(humIslands, humModelId, undefined, undefined, humMesh);
        assert.ok(plan, 'humanoid plan must be generated');
        const trunks = Object.keys(plan.support.trunks).length;
        const branches = Object.keys(plan.support.branches).length;
        const leaves = Object.keys(plan.support.leaves).length;
        const sticks = Object.keys(plan.support.sticks).length;
        const twigs = Object.keys(plan.support.twigs).length;
        const interiorSticks = Object.values(plan.support.sticks).filter((s) => (s.origin as string | undefined) === 'interior').length;
        const orphans = countOrphans(plan.support);

        assert.equal(interiorSticks, 0, `humanoid must have 0 interior sticks (got ${interiorSticks})`);
        assert.equal(orphans, 0, `humanoid must have 0 orphans (got ${orphans})`);
        assert.ok(trunks >= 1, `humanoid must place >= 1 trunk/dogleg (got ${trunks})`);
        assert.ok(
            sticks + twigs <= 1,
            `humanoid external sticks+twigs should be <= 1 (got sticks=${sticks}, twigs=${twigs}, trunks=${trunks}, branches=${branches}, leaves=${leaves})`,
        );
    } finally {
        clearSDFCacheForMesh(humMesh.uuid);
        setModelMesh(humModelId, null);
    }
});
