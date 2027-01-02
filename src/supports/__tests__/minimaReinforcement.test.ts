import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { computeMinimaReinforcementPoints } from '../autoSupport/minimaReinforcement';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import {
    INITIAL_ISLAND_DEDUP_RADIUS_MM,
    INITIAL_ISLAND_RING_COUNT,
    INITIAL_ISLAND_RING_RADIUS_MM,
    MINIMA_RING_COUNT,
} from '../autoSupport/constants';
import { collectContactPositions, runAutoPlace } from '../autoSupport/autoPlace';
import { setModelMesh } from '../autoSupport/meshStore';
import { getSnapshot, resetKickstandsInState, resetStore } from '../state';
import { clearHistory } from '../../history/historyStore';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

/** A cone pointing straight down, apex at `apexZ`, half-angle `halfAngleDeg`
 *  from the vertical axis (so a 60° half-angle is a 30°-from-horizontal flank). */
function makeDownConeMesh(halfAngleDeg: number, apexZ: number): THREE.Mesh {
    const height = 4;
    const radius = height * Math.tan((halfAngleDeg * Math.PI) / 180);
    const geometry = new THREE.ConeGeometry(radius, height, 64);
    geometry.rotateZ(Math.PI);
    geometry.rotateX(Math.PI / 2);
    geometry.translate(0, 0, apexZ + height / 2);
    const mesh = new THREE.Mesh(geometry);
    mesh.updateMatrixWorld();
    return mesh;
}

function minimaIsland(id: string, x: number, y: number, z: number, cls = 'minimaOnly'): DetectedIsland {
    return {
        id,
        source: 'minima',
        class: cls as DetectedIsland['class'],
        contact: new THREE.Vector3(x, y, z),
        baseZ: z,
    };
}

const settings = createDefaultAutoSupportSettings();

test('a minima on an overhang flank gets a full ring at the ring radius', () => {
    // 30°-from-horizontal flank: at 1.25 mm out, the surface has risen
    // 1.25 / tan(60°) = 0.72 mm — inside the band (≥ 0.2, ≤ 1.25 at 45°).
    const mesh = makeDownConeMesh(60, 20);
    const points = computeMinimaReinforcementPoints(
        [minimaIsland('m0', 0, 0, 20)],
        mesh,
        settings,
    );

    assert.equal(points.length, MINIMA_RING_COUNT, 'every ring direction finds the flank');
    for (const p of points) {
        const dist = Math.hypot(p.x - 0, p.y - 0);
        assert.ok(
            Math.abs(dist - INITIAL_ISLAND_RING_RADIUS_MM) < 1e-6,
            `point sits on the ring (r=${dist.toFixed(3)})`,
        );
        assert.ok(
            Math.abs(p.z - (20 + INITIAL_ISLAND_RING_RADIUS_MM / Math.tan(Math.PI / 3))) < 0.02,
            `point sits on the flank surface (z=${p.z.toFixed(3)})`,
        );
        assert.equal(p.islandId, 'm0');
    }
});

test('a flat around the minima is not a flank, and a needle is too steep to grip', () => {
    // Underside of a box at z = 20: same height all around the minima, so no
    // direction has a flank to ring.
    const boxGeometry = new THREE.BoxGeometry(40, 40, 10);
    boxGeometry.translate(0, 0, 25);
    const box = new THREE.Mesh(boxGeometry);
    box.updateMatrixWorld();
    assert.deepEqual(
        computeMinimaReinforcementPoints([minimaIsland('m0', 0, 0, 20)], box, settings),
        [],
        'a flat underside gets no ring — its tip is the whole feature',
    );

    // 20° half-angle needle: the flank at 2.5 mm out is 6.9 mm above the apex,
    // far past the 45° self-support band — a needle holds itself.
    const needle = makeDownConeMesh(20, 20);
    assert.deepEqual(
        computeMinimaReinforcementPoints([minimaIsland('m0', 0, 0, 20)], needle, settings),
        [],
        'a needle flank is steeper than the self-support angle and is left to its tip',
    );
});

test('non-detached voxel islands and non-expanding starts are skipped while expanding roots get a crown', () => {
    const mesh = makeDownConeMesh(60, 20);
    assert.deepEqual(
        computeMinimaReinforcementPoints(
            [{ ...minimaIsland('v0', 0, 0, 20), source: 'voxel', class: undefined }],
            mesh,
            settings,
        ),
        [],
        'non-detached voxel islands are not reinforced',
    );

    const boxGeometry = new THREE.BoxGeometry(20, 20, 10);
    boxGeometry.translate(0, 0, 25);
    const box = new THREE.Mesh(boxGeometry);
    box.updateMatrixWorld();

    const primaryStart: DetectedIsland = {
        ...minimaIsland('s0', 0, 0, 20),
        source: 'voxel',
        class: 'intersection',
        isDetached: true,
        startIsland: true,
        areaMm2: 0.5,
    };
    const upperFlatStart: DetectedIsland = {
        ...primaryStart,
        id: 's-upper',
        contact: new THREE.Vector3(0, 0, 25),
        baseZ: 25,
    };
    assert.deepEqual(
        computeMinimaReinforcementPoints([upperFlatStart], box, settings, { lowestZMm: 20 }),
        [],
        'a non-primary tiny flat start is served by its recipe contacts, not a crown',
    );

    const primaryPts = computeMinimaReinforcementPoints([primaryStart], box, settings, { lowestZMm: 20 });
    assert.equal(primaryPts.length, INITIAL_ISLAND_RING_COUNT, 'a primary lowest-band start gets one crown ring');
    for (const p of primaryPts) {
        const dist = Math.hypot(p.x, p.y);
        assert.ok(
            Math.abs(dist - INITIAL_ISLAND_RING_RADIUS_MM) < 1e-6,
            `root crown dot sits on the tight ring (r=${dist.toFixed(3)})`,
        );
    }

    const upperBoxGeometry = new THREE.BoxGeometry(20, 20, 10);
    upperBoxGeometry.translate(0, 0, 30);
    const upperBox = new THREE.Mesh(upperBoxGeometry);
    upperBox.updateMatrixWorld();

    const expandingStart: DetectedIsland = { ...upperFlatStart, id: 's-exp', peakAreaMm2: 12 };
    const expandingPts = computeMinimaReinforcementPoints([expandingStart], upperBox, settings, { lowestZMm: 20 });
    assert.equal(expandingPts.length, INITIAL_ISLAND_RING_COUNT, 'an expanding non-primary root gets one crown ring');

    const blockedPts = computeMinimaReinforcementPoints([expandingStart], upperBox, settings, {
        lowestZMm: 20,
        existingContacts: [{ x: INITIAL_ISLAND_RING_RADIUS_MM, y: 0, z: 25 }],
    });
    assert.equal(
        blockedPts.length,
        INITIAL_ISLAND_RING_COUNT - 1,
        `existing contact within ${INITIAL_ISLAND_DEDUP_RADIUS_MM} mm suppresses only that direction`,
    );

    const walledMinima: DetectedIsland = {
        ...minimaIsland('m-wall', 0, 0, 20),
        lateralWallDistMm: 0.4,
    };
    assert.deepEqual(
        computeMinimaReinforcementPoints([walledMinima], mesh, settings),
        [],
        'a minima whose ring would cross a nearby wall is left to its recipe',
    );
});

test('a minima tip ends up held by its own tip plus a ring of contacts', () => {
    resetStore();
    resetKickstandsInState();
    clearHistory();

    // 20 mm tip hanging from a 30°-from-horizontal cone, so the ring lands on
    // the cone's own flank and the tip support stays clear of the model.
    initializeBVH();
    const mesh = makeDownConeMesh(60, 20);
    accelerateGeometry(mesh.geometry);
    setModelMesh('model-a', mesh);

    const result = runAutoPlace([minimaIsland('m0', 0, 0, 20)], 'model-a', {
        debugSkipAutoBracing: true,
        // Stabilization anchors teeth up a bare cone's radiating edges, which
        // lands them on this feature too — off, so the ring is what is measured.
        stabilizationEnabled: false,
    });

    const bySource = result.analytics?.forestReport?.diagnostics?.candidatesBySource;
    assert.equal(bySource?.reinforcement, MINIMA_RING_COUNT, 'the ring reaches placement');

    const contacts = collectContactPositions(getSnapshot());
    assert.ok(contacts.length >= MINIMA_RING_COUNT + 1,
        `${MINIMA_RING_COUNT + 1} contacts expected (tip + ring), got ${contacts.length}`);
    // The ring is a base, not decoration: contacts sit off the tip's axis.
    const ringed = contacts.filter((c) => Math.hypot(c.x, c.y) > 1);
    assert.ok(ringed.length >= MINIMA_RING_COUNT,
        `ring contacts sit off the minima's axis (${ringed.length} of ${contacts.length})`);

    // ... and the crown chunks: ring supports are stamped with their own origin,
    // declared convertible, so Dumas merge and the consolidation pass pull them
    // onto the central minima pillar (one plate contact per chunk) while
    // preserving the reinforcement origin across trunks, branches, and leaves.
    const snapshot = getSnapshot();
    const roots = Object.keys(snapshot.roots).length;
    assert.ok(
        roots < MINIMA_RING_COUNT + 1,
        `the crown chunks: ${roots} plate contacts for ${MINIMA_RING_COUNT + 1} contacts`,
    );
    const reinforcementSupports = [
        ...Object.values(snapshot.trunks),
        ...Object.values(snapshot.branches),
        ...Object.values(snapshot.leaves),
    ].filter((e) => e.origin === 'reinforcement');
    assert.equal(
        reinforcementSupports.length,
        MINIMA_RING_COUNT,
        'all ring supports preserve the reinforcement origin across merge and consolidation',
    );

    // Re-running on the now-supported model stacks nothing: the ring sits
    // inside ALREADY_SUPPORTED_RADIUS_MM of its own minima, so the tips the
    // first run placed filter every direction.
    const trunksAfterFirst = Object.keys(getSnapshot().trunks).length;
    const second = runAutoPlace([minimaIsland('m0', 0, 0, 20)], 'model-a', {
        debugSkipAutoBracing: true,
        stabilizationEnabled: false,
    });
    assert.equal(second.changed, false, 'a second run adds nothing');
    assert.equal(Object.keys(getSnapshot().trunks).length, trunksAfterFirst);

    setModelMesh('model-a', null);
});

test('micro-minima below basin/persistence thresholds are skipped from reinforcement ringing', () => {
    const mesh = makeDownConeMesh(60, 20);
    const shallowDimple: DetectedIsland = {
        ...minimaIsland('m-dimple', 0, 0, 20),
        basinAreaMm2: 0.4,
        persistenceMm: 0.2,
    };
    const deepTip: DetectedIsland = {
        ...minimaIsland('m-deep', 0, 0, 20),
        basinAreaMm2: 2.0,
        persistenceMm: 1.5,
    };
    assert.deepEqual(computeMinimaReinforcementPoints([shallowDimple], mesh, settings), []);
    assert.equal(computeMinimaReinforcementPoints([deepTip], mesh, settings).length, MINIMA_RING_COUNT);
});

test('reinforcement ring rays reject non-downward surfaces (walls and upward faces)', () => {
    // Upward-facing Box top at z = 20.5 cannot be downward-reinforced when a minima sits at z = 20.0.
    const plateGeo = new THREE.BoxGeometry(10, 10, 0.5).translate(0, 0, 20.25);
    const plateMesh = new THREE.Mesh(plateGeo);
    plateMesh.updateMatrixWorld();
    const pts = computeMinimaReinforcementPoints([minimaIsland('m-up', 0, 0, 20.0)], plateMesh, settings);
    assert.deepEqual(pts, [], 'hits on upward-facing top faces (normal.z >= -0.15) are ignored');
});

test('category reinforcement spacing overrides ring radius and count', () => {
    const mesh = makeDownConeMesh(60, 20);
    const custom = {
        ...settings,
        reinforcementRingRadiusMm: 1,
        reinforcementRingCount: 2,
    };
    const points = computeMinimaReinforcementPoints([minimaIsland('m0', 0, 0, 20)], mesh, custom);
    assert.equal(points.length, 2, 'the category ring count override is honored');
    for (const p of points) {
        const distance = Math.hypot(p.x, p.y);
        assert.ok(
            Math.abs(distance - 1) < 0.05,
            `ring radius override must place contacts at 1mm, got ${distance.toFixed(3)}mm`,
        );
    }
});
