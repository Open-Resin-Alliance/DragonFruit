import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH } from '../../../utils/bvh';
import { islandScanCacheKey, type IslandScanSettings } from '../../../volumeAnalysis/Islands/scanCache';
import { OVERHANG_SELF_SUPPORT_ANGLE_DEG, type DetectedIsland } from '../../../volumeAnalysis/Islands/types';
import { footprintFromPoints } from '../../../volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings, updateGridSettings } from '../../Settings/state';
import { resetKickstandsInState, resetStore } from '../../state';
import { closeResidualSliceIslands, computeAutoSupportPlan } from '../autoPlace';
import { generateGridCandidates } from '../gridPlacement';
import { setModelMesh } from '../meshStore';
import { normalizeAutoSupportSettings } from '../settings';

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

function makeBox(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): THREE.BufferGeometry {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(cx, cy, cz);
    return g;
}

function makeMesh(geom: THREE.BufferGeometry): THREE.Mesh {
    (geom as THREE.BufferGeometry & { computeBoundsTree?: () => void }).computeBoundsTree?.();
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

function gridDeviationMm(x: number, y: number, spacingMm: number): number {
    const gx = Math.round(x / spacingMm) * spacingMm;
    const gy = Math.round(y / spacingMm) * spacingMm;
    return Math.hypot(x - gx, y - gy);
}

test('B2.2-1: narrow-rib overhang in Grid Mode stays strictly on world grid lattice (no off-lattice centerline1D)', () => {
    resetStore();
    resetKickstandsInState();
    const prevGrid = { ...getSettings().grid };
    const modelId = 'b2-narrow-rib-grid';
    // Narrow horizontal rib: x in [-0.2, 6.2] (majorDim = 6.4 mm), y in [0.7, 2.0] (minDim = 1.3 mm),
    // z in [12, 14] -> areaMm2 = 8.32 >= 6, centerline y = 1.35 (off both 2.5mm and 1.25mm world lattice).
    const mesh = makeMesh(makeBox(3.0, 1.35, 13.0, 6.4, 1.3, 2.0));

    const voxels: Array<{ x: number; y: number; z: number }> = [];
    for (let x = -0.2; x <= 6.2 + 1e-6; x += 0.25) {
        for (let y = 0.7; y <= 2.0 + 1e-6; y += 0.2) {
            voxels.push({ x, y, z: 12.0 });
        }
    }
    const ribIsland: DetectedIsland = {
        id: 'rib-overhang',
        source: 'overhang',
        contact: new THREE.Vector3(3.0, 1.35, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 6.4 * 1.3,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(voxels),
    };

    try {
        const spacingMm = 2.5;
        updateGridSettings({ enabled: true, spacingMm });
        setModelMesh(modelId, mesh);

        const settings = normalizeAutoSupportSettings({ areaPerSupportMm2: 4.0 });
        const candidates = generateGridCandidates(
            [ribIsland],
            settings,
            mesh,
            modelId,
            false,
            2.0,
            12.0,
            undefined,
            undefined,
            { enabled: true, spacingMm },
        );

        assert.ok(candidates.length > 0, 'Expected grid candidates on narrow rib overhang');
        // In Grid Mode, narrowRibMode must NOT hijack the region with sampleCenterline1D:
        // the world-lattice generator must emit `grid-` lattice candidates on sSub = spacingMm / nSub.
        const gridCandidates = candidates.filter((c) => c.id.startsWith('grid-'));
        assert.ok(
            gridCandidates.length > 0,
            `Expected world-lattice grid- candidates on narrow rib in Grid Mode (not sampleCenterline1D fill-only), got ids: ${candidates.map((c) => c.id).join(', ')}`,
        );
        const offLatticeGridCandidates = gridCandidates.filter((c) => {
            for (const nSub of [1, 2, 3, 4]) {
                if (gridDeviationMm(c.tipPos.x, c.tipPos.y, spacingMm / nSub) <= 0.02) return false;
            }
            return true;
        });
        assert.equal(
            offLatticeGridCandidates.length,
            0,
            `Expected 0 off-lattice narrow-rib grid- candidates in Grid Mode, got ${offLatticeGridCandidates.length}: `
            + offLatticeGridCandidates.map((c) => `(${c.tipPos.x.toFixed(2)},${c.tipPos.y.toFixed(2)})`).join(', '),
        );

        const plan = computeAutoSupportPlan([ribIsland], modelId, {
            areaPerSupportMm2: 4.0,
            debugSkipAutoBracing: true,
        });
        assert.ok(plan, 'Expected plan');
        for (const trunk of Object.values(plan.support.trunks)) {
            const root = plan.support.roots[trunk.rootId];
            assert.ok(root, `Trunk ${trunk.id} missing root`);
            const dev = gridDeviationMm(root.transform.pos.x, root.transform.pos.y, spacingMm);
            assert.ok(
                dev <= 0.02,
                `Expected trunk ${trunk.id} root (${root.transform.pos.x.toFixed(2)},${root.transform.pos.y.toFixed(2)}) on ${spacingMm}mm grid, dev=${dev.toFixed(3)}mm`,
            );
        }
    } finally {
        setModelMesh(modelId, null);
        clearSDFCacheForMesh(modelId);
        mesh.geometry.dispose();
        updateGridSettings(prevGrid);
        resetStore();
        resetKickstandsInState();
    }
});

test('B2.2-2: islandScanCacheKey invalidates on overhangSelfSupportAngleDeg and defaults to 45 when omitted', () => {
    const baseParts = {
        modelId: 'model-1',
        sourcePath: '/tmp/model.stl',
        geometryUuid: 'geom-uuid-1',
        transform: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
        },
    };
    const baseSettings: IslandScanSettings = {
        layerHeightMm: 0.05,
        pxMm: 0.05,
        supportBufMm: 0.25,
        connectivity: 8,
        minimaK: 2,
        minAreaMm2: 0.02,
        hasRaft: false,
    };

    const keyOmitted = islandScanCacheKey({ ...baseParts, settings: baseSettings });
    const keyDefault = islandScanCacheKey({
        ...baseParts,
        settings: { ...baseSettings, overhangSelfSupportAngleDeg: OVERHANG_SELF_SUPPORT_ANGLE_DEG } as IslandScanSettings,
    });
    const key35 = islandScanCacheKey({
        ...baseParts,
        settings: { ...baseSettings, overhangSelfSupportAngleDeg: 35 } as IslandScanSettings,
    });

    assert.ok(keyOmitted && keyDefault && key35, 'Expected non-null cache keys');
    assert.equal(keyOmitted, keyDefault, 'Omitted overhangSelfSupportAngleDeg must match default 45° for backward compatibility');
    assert.notEqual(keyDefault, key35, 'Distinct overhangSelfSupportAngleDeg (45 vs 35) must produce distinct cache keys');
});

test('B2.2-3a: closeResidualSliceIslands in Grid Mode places new trunks on grid lattice and braces them', () => {
    resetStore();
    resetKickstandsInState();
    const prevGrid = { ...getSettings().grid };
    const modelId = 'b2-residual-grid';
    // Tall horizontal slab at z in [22, 25], x in [-4, 24], y in [-4, 4]
    const mesh = makeMesh(makeBox(10, 0, 23.5, 28, 8, 3));

    // Seed a minimal plan with 1 initial trunk at (0, 0, 22) (no stabilization clutter)
    // and two residual slice islands at (15.2, -0.3, 22.0) and (17.8, 0.4, 22.0)
    // (> CAVITY_FAN_RADIUS_MM from x=0, so closeResidualSliceIslands must spawn new trunks!).
    const initialIsland: DetectedIsland = {
        id: 'init-0',
        source: 'voxel',
        contact: new THREE.Vector3(0, 0, 22.0),
        baseZ: 22.0,
        maxZ: 22.0,
        areaMm2: 2.0,
        isDetached: true,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const residualIslandMid: DetectedIsland = {
        id: 'res-mid',
        source: 'voxel',
        contact: new THREE.Vector3(15.2, -0.3, 22.0),
        baseZ: 22.0,
        maxZ: 22.0,
        areaMm2: 1.5,
        isDetached: true,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };
    const residualIsland: DetectedIsland = {
        id: 'res-offgrid',
        source: 'voxel',
        contact: new THREE.Vector3(17.8, 0.4, 22.0),
        baseZ: 22.0,
        maxZ: 22.0,
        areaMm2: 1.5,
        isDetached: true,
        surfaceNormal: { x: 0, y: 0, z: -1 },
    };

    try {
        const spacingMm = 2.5;
        updateGridSettings({ enabled: true, spacingMm });
        setModelMesh(modelId, mesh);

        // Build an initial plan with empty support state so closeResidualSliceIslands is solely
        // responsible for placing and bracing the two adjacent tall residual trunks.
        const initialPlan = computeAutoSupportPlan([initialIsland], modelId, {
            debugSkipAutoBracing: true,
        });
        assert.ok(initialPlan, 'Expected initial plan');
        // Strip stabilization trunks near x >= 10 so the residual islands at x=15.2 and x=17.8
        // cannot fan to any pre-existing trunk and MUST spawn new trunks.
        const prunedSupport = {
            ...initialPlan.support,
            trunks: Object.fromEntries(
                Object.entries(initialPlan.support.trunks).filter(([, t]) => {
                    const r = initialPlan.support.roots[t.rootId];
                    return !r || r.transform.pos.x < 6;
                }),
            ),
            branches: {},
            leaves: {},
            braces: {},
        };
        const basePlan = { ...initialPlan, support: prunedSupport };
        const initialTrunkIds = new Set(Object.keys(basePlan.support.trunks));

        const closed = closeResidualSliceIslands(
            basePlan,
            [residualIslandMid, residualIsland],
            modelId,
            mesh,
            { debugSkipAutoBracing: false },
        );
        assert.ok(closed.placed >= 2, `Expected >= 2 residual supports placed, got ${closed.placed}`);

        const newTrunks = Object.values(closed.plan.support.trunks).filter((t) => !initialTrunkIds.has(t.id));
        assert.ok(newTrunks.length >= 1, 'Expected at least 1 newly spawned trunk from residual islands');
        for (const trunk of newTrunks) {
            const root = closed.plan.support.roots[trunk.rootId];
            assert.ok(root, `New trunk ${trunk.id} missing root`);
            const dev = gridDeviationMm(root.transform.pos.x, root.transform.pos.y, spacingMm);
            assert.ok(
                dev <= 0.02,
                `Residual trunk ${trunk.id} root (${root.transform.pos.x.toFixed(2)},${root.transform.pos.y.toFixed(2)}) off ${spacingMm}mm grid (dev=${dev.toFixed(3)}mm)`,
            );
        }

        const totalBraces = Object.keys(closed.plan.support.braces).length;
        assert.ok(
            totalBraces > 0,
            `Expected incremental auto-bracing after closeResidualSliceIslands spawned ${newTrunks.length} tall trunk(s), got 0 braces`,
        );
    } finally {
        setModelMesh(modelId, null);
        clearSDFCacheForMesh(modelId);
        mesh.geometry.dispose();
        updateGridSettings(prevGrid);
        resetStore();
        resetKickstandsInState();
    }
});

test('B2.2-3b: coneRejection exterior discrete candidate prefers dogleg trunk ahead of stick/twig bridge', () => {
    resetStore();
    resetKickstandsInState();
    const prevGrid = { ...getSettings().grid };
    const modelId = 'b2-cone-reject-dogleg';
    // Narrow lower platform at z in [0, 3], x in [-3, 3], y in [-3, 3].
    // Upper block at z in [11, 16], x in [-3, 3], y in [-3, 3] with vertical side wall at x = 3.
    // An exterior discrete voxel contact on the vertical side wall at (3.0, 0, 12.0) with outward normal (1, 0, 0)
    // triggers trunkContactConeRejectionMessage (side-wall cone), has a lower platform beneath it (so a bridge would hit z=3),
    // AND has open exterior space at x > 3 so a silhouette dogleg trunk can reach the build plate at z = 0.
    const platform = makeBox(0, 0, 1.5, 6, 6, 3);
    const upperBlock = makeBox(0, 0, 13.5, 6, 6, 5);
    const mesh = makeMesh(mergeGeometries([platform, upperBlock]));

    const sideWallIsland: DetectedIsland = {
        id: 'sidewall-exterior-voxel',
        source: 'voxel',
        contact: new THREE.Vector3(3.0, 0, 12.0),
        baseZ: 12.0,
        maxZ: 12.0,
        areaMm2: 1.0,
        isDetached: true,
        surfaceNormal: { x: 1, y: 0, z: 0 },
    };

    try {
        updateGridSettings({ enabled: false });
        setModelMesh(modelId, mesh);

        const plan = computeAutoSupportPlan([sideWallIsland], modelId, {
            debugSkipAutoBracing: true,
        });
        assert.ok(plan, 'Expected plan');

        const trunkCount = Object.keys(plan.support.trunks).length;
        const stickCount = Object.keys(plan.support.sticks).length;
        const twigCount = Object.keys(plan.support.twigs).length;
        assert.ok(
            trunkCount >= 1 && stickCount === 0 && twigCount === 0,
            `Expected dogleg trunk ahead of stick/twig bridge on exterior coneRejection, got trunks=${trunkCount}, sticks=${stickCount}, twigs=${twigCount}`,
        );
    } finally {
        setModelMesh(modelId, null);
        clearSDFCacheForMesh(modelId);
        mesh.geometry.dispose();
        updateGridSettings(prevGrid);
        resetStore();
        resetKickstandsInState();
    }
});
