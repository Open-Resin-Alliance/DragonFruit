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
import { computeAutoSupportPlan } from '../autoPlace';
import { setModelMesh } from '../meshStore';

initializeBVH();

function mergeGeometries(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
    const nonIndexed = geoms.map((g) => (g.index ? g.toNonIndexed() : g.clone()));
    let totalVerts = 0;
    for (const g of nonIndexed) totalVerts += g.getAttribute('position').count;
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

function makeMesh(geom: THREE.BufferGeometry): THREE.Mesh {
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeBox(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): THREE.BufferGeometry {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(cx, cy, cz);
    return g;
}

/**
 * Two-tier stepped model:
 * - Spine column on the back (y in [6, 12], z in [0, 50])
 * - Lower shelf at z in [14, 16], x in [-8, 8], y in [-2, 6]
 * - Upper slab at z in [46, 48], x in [-8, 8], y in [-6, 6]
 * Notice: the lower shelf (y in [-2, 6]) and upper slab (y in [-6, 6]) share grid nodes
 * along y = 0, 4 (wait: for a full-height trunk on (gx*4, gy*4) to clear the lower shelf,
 * the lower shelf edge sits slightly beside the grid node, e.g. lower shelf y in [-2.6, -0.6]
 * near y = -4 / y = 0, OR lower shelf x in [-6, 6], y in [-1.4, 2.6] with upper slab at z=46
 * overhanging at y = -1.4..4 -> shared grid node at (x, y=0) where lower shelf stops at y=0.6
 * or small tabs at z=14 right next to grid nodes (0,0), (4,0), (-4,0) so the vertical shaft on
 * (gx*4, 0) clears the lower tab and reaches z=46!).
 */
function buildTwoTierSteppedFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    const spine = makeBox(0, 10, 25, 20, 4, 50);
    // Lower tabs at z in [14, 16], cantilevered forward from spine, stopping at y = +0.9
    // so grid nodes at y = 0 (gx = -1, 0, 1 -> x = -4, 0, 4) have a clear vertical column up to z = 46,
    // while the lower tab contact at (x, y = 1.2, z = 14) snaps to the SAME grid node (gx, 0) (1.2 < 2.0)!
    const lowerShelf = makeBox(0, 4.5, 15, 16, 7.2, 2); // y in [0.9, 8.1]
    // Upper slab at z in [46, 48], spanning y in [-4, 8] (covers y = 0 directly!)
    const upperSlab = makeBox(0, 2.0, 47, 16, 12, 2);

    const mesh = makeMesh(mergeGeometries([spine, lowerShelf, upperSlab]));

    const lowerVoxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -6; x <= 6; x += 1.0) {
        for (let y = 1.2; y <= 6.2; y += 1.0) {
            lowerVoxels.push({ x, y, z: 14.0 });
        }
    }
    const upperVoxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -6; x <= 6; x += 1.0) {
        for (let y = -3.0; y <= 5.0; y += 1.0) {
            upperVoxels.push({ x, y, z: 46.0 });
        }
    }

    const islands: DetectedIsland[] = [
        {
            id: 'lower-shelf',
            source: 'overhang',
            contact: new THREE.Vector3(0, 1.2, 14.0),
            baseZ: 14.0,
            maxZ: 14.0,
            areaMm2: 12 * 5,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints(lowerVoxels),
        },
        {
            id: 'upper-slab',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, 46.0),
            baseZ: 46.0,
            maxZ: 46.0,
            areaMm2: 12 * 8,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints(upperVoxels),
        },
    ];
    return { mesh, islands };
}

function buildSteepFlatWedgeFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    const base = makeBox(0, 8, 5, 14, 4, 10);
    const wedge = new THREE.BoxGeometry(14, 10, 2);
    wedge.rotateX((35 * Math.PI) / 180);
    wedge.translate(0, 2, 14);
    const mesh = makeMesh(mergeGeometries([base, wedge]));
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -5; x <= 5; x += 1.0) {
        for (let y = -2; y <= 5; y += 1.0) {
            const z = 13.0 + (y - 2) * Math.tan((35 * Math.PI) / 180);
            voxels.push({ x, y, z });
        }
    }
    const islands: DetectedIsland[] = [
        {
            id: 'wedge-under',
            source: 'overhang',
            contact: new THREE.Vector3(0, -2, 10.2),
            baseZ: 10.2,
            maxZ: 15.1,
            areaMm2: 70,
            overhangAngleDeg: 35,
            surfaceNormal: { x: 0, y: 0.57, z: -0.82 },
            contactVoxels: footprintFromPoints(voxels),
        },
    ];
    return { mesh, islands };
}

function buildSlopedCantileverFixture(): { mesh: THREE.Mesh; islands: DetectedIsland[] } {
    const base = makeBox(-7, 0, 5, 4, 12, 10);
    const slab = new THREE.BoxGeometry(14, 12, 2);
    slab.rotateY(-(25 * Math.PI) / 180);
    slab.translate(1, 0, 12);
    const mesh = makeMesh(mergeGeometries([base, slab]));
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -4; x <= 6; x += 1.0) {
        for (let y = -4; y <= 4; y += 1.0) {
            const z = 10.9 + (x - 1) * Math.tan((25 * Math.PI) / 180);
            voxels.push({ x, y, z });
        }
    }
    const islands: DetectedIsland[] = [
        {
            id: 'cantilever-under',
            source: 'overhang',
            contact: new THREE.Vector3(-4, 0, 8.6),
            baseZ: 8.6,
            maxZ: 13.3,
            areaMm2: 80,
            overhangAngleDeg: 25,
            surfaceNormal: { x: 0.42, y: 0, z: -0.91 },
            contactVoxels: footprintFromPoints(voxels),
        },
    ];
    return { mesh, islands };
}

function countOffGridRoots(state: SupportState, spacingMm: number): { total: number; offGrid: number } {
    const trunks = Object.values(state.trunks);
    let offGrid = 0;
    for (const trunk of trunks) {
        const root = state.roots[trunk.rootId];
        if (!root) continue;
        const gx = Math.round(root.transform.pos.x / spacingMm) * spacingMm;
        const gy = Math.round(root.transform.pos.y / spacingMm) * spacingMm;
        const dist = Math.hypot(root.transform.pos.x - gx, root.transform.pos.y - gy);
        if (dist > 0.05) offGrid++;
    }
    return { total: trunks.length, offGrid };
}

test('O10.2 Test A: two-tier-stepped extends shared grid node trunks to upper z=46mm tier and re-hosts lower z=14mm contacts', () => {
    const prevGrid = { ...getSettings().grid };
    updateGridSettings({ enabled: true, spacingMm: 4.0 });
    resetStore();
    resetKickstandsInState();

    const { mesh, islands } = buildTwoTierSteppedFixture();
    const modelId = 'o10-2-two-tier-a';
    setModelMesh(modelId, mesh);
    try {
        const plan = computeAutoSupportPlan(islands, modelId, { sizingPreset: 'medium', stabilizationEnabled: false }, undefined, mesh);
        assert.ok(plan, 'two-tier plan must be generated');
        const trunks = Object.values(plan.support.trunks);
        const tallTrunks = trunks.filter((t) => (t.contactCone?.pos.z ?? 0) >= 40.0);
        const y0TallTrunks = tallTrunks.filter((t) => {
            const root = plan.support.roots[t.rootId];
            return root && Math.abs(root.transform.pos.y) <= 0.05;
        });

        assert.ok(
            y0TallTrunks.length >= 2,
            `shared y=0 grid nodes must extend trunks to z>=40mm tier (got ${y0TallTrunks.length} tall y=0 trunks out of ${trunks.length} total trunks)`,
        );

        // Verify lower z=14mm contacts on those shared nodes were re-hosted as Leaf/Branch off the tall trunk
        const lowerHosted = [
            ...Object.values(plan.support.leaves),
            ...Object.values(plan.support.branches),
        ].filter((m) => Math.abs((m.contactCone?.pos.z ?? 0) - 14.0) <= 1.5);
        assert.ok(
            lowerHosted.length >= 1,
            `lower z=14mm contacts on shared nodes must be hosted as Leaf/Branch (got ${lowerHosted.length})`,
        );
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh(modelId, null);
        updateGridSettings(prevGrid);
    }
});

test('O10.2 Test B: strict grid root compliance across two-tier-stepped, steep-flat-wedge, sloped-cantilever', () => {
    const prevGrid = { ...getSettings().grid };
    updateGridSettings({ enabled: true, spacingMm: 4.0 });
    try {
        const fixtures = [
            { name: 'two-tier-stepped', ...buildTwoTierSteppedFixture() },
            { name: 'steep-flat-wedge', ...buildSteepFlatWedgeFixture() },
            { name: 'sloped-cantilever', ...buildSlopedCantileverFixture() },
        ];

        let grandTotalTrunks = 0;
        let grandOffGridRoots = 0;

        for (const fx of fixtures) {
            resetStore();
            resetKickstandsInState();
            const modelId = `o10-2-${fx.name}`;
            setModelMesh(modelId, fx.mesh);
            try {
                const plan = computeAutoSupportPlan(
                    fx.islands,
                    modelId,
                    { sizingPreset: 'medium', stabilizationEnabled: false },
                    undefined,
                    fx.mesh,
                );
                assert.ok(plan, `${fx.name}: plan must be generated`);
                const { total, offGrid } = countOffGridRoots(plan.support, 4.0);
                const gridFallbacks = plan.analytics.forestReport?.diagnostics?.gridFallbacks ?? 0;
                const untrackedOffGrid = Math.max(0, offGrid - gridFallbacks);
                assert.equal(
                    untrackedOffGrid,
                    0,
                    `${fx.name}: every off-grid trunk root must increment diagnostics.gridFallbacks (offGrid=${offGrid}, gridFallbacks=${gridFallbacks})`,
                );
                grandTotalTrunks += total;
                grandOffGridRoots += offGrid;
            } finally {
                clearSDFCacheForMesh(fx.mesh.uuid);
                setModelMesh(modelId, null);
            }
        }

        const offGridFraction = grandTotalTrunks > 0 ? grandOffGridRoots / grandTotalTrunks : 0;
        assert.ok(
            offGridFraction <= 0.02,
            `total off-grid root fraction across fixtures must be <= 2% (got ${(offGridFraction * 100).toFixed(1)}%: ${grandOffGridRoots}/${grandTotalTrunks})`,
        );

        // Verify snapped z >= 5 mm small-island trunk keeps vertical lower shaft via a bend Joint
        resetStore();
        resetKickstandsInState();
        const smallBox = makeMesh(makeBox(1.2, 0.0, 12.0, 1.5, 1.5, 2.0));
        const smallModelId = 'o10-2-small-island';
        setModelMesh(smallModelId, smallBox);
        try {
            const smallIsland: DetectedIsland = {
                id: 'small-1',
                source: 'voxel',
                class: 'voxelOnly',
                isDetached: true,
                startIsland: true,
                contact: new THREE.Vector3(1.2, 0.0, 11.0),
                baseZ: 11.0,
                maxZ: 11.0,
                areaMm2: 1.5,
                surfaceNormal: { x: 0, y: 0, z: -1 },
                contactVoxels: footprintFromPoints([{ x: 1.2, y: 0.0, z: 11.0 }]),
            };
            const plan = computeAutoSupportPlan([smallIsland], smallModelId, { sizingPreset: 'medium', stabilizationEnabled: false }, undefined, smallBox);
            assert.ok(plan, 'small-island plan must be generated');
            const trunks = Object.values(plan.support.trunks);
            assert.ok(trunks.length >= 1, 'small-island must place >= 1 trunk');
            const t = trunks[0];
            const root = plan.support.roots[t.rootId];
            assert.ok(root, 'trunk must have root');
            const gx = Math.round(root.transform.pos.x / 4.0) * 4.0;
            const gy = Math.round(root.transform.pos.y / 4.0) * 4.0;
            assert.ok(Math.hypot(root.transform.pos.x - gx, root.transform.pos.y - gy) <= 0.05, 'small-island trunk root must sit on 4mm grid node');
            assert.ok(t.segments.length >= 2, `snapped z>=5mm small-island trunk must have >= 2 segments (vertical lower shaft + angled upper via bend Joint), got ${t.segments.length}`);
            const lowerSeg = t.segments[0];
            assert.ok(lowerSeg.topJoint, 'lower segment must end at a bend Joint');
            const lowerTilt = Math.hypot(
                lowerSeg.topJoint.pos.x - root.transform.pos.x,
                lowerSeg.topJoint.pos.y - root.transform.pos.y,
            );
            assert.ok(lowerTilt <= 0.05, `lower shaft must stay vertical on grid node (tilt=${lowerTilt.toFixed(3)}mm)`);
        } finally {
            clearSDFCacheForMesh(smallBox.uuid);
            setModelMesh(smallModelId, null);
        }
    } finally {
        updateGridSettings(prevGrid);
    }
});
