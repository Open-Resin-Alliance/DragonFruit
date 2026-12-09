import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import { clearHistory } from '../../../history/historyStore';
import { clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { supportProxyGeometryOf, type ProxyGeometryContext } from '../../proxyGeometry/seam';
import { clearRaftSettingsForModel, getRaftSettingsForModel, setRaftSettingsForModel } from '../../Rafts/Crenelated/RaftState';
import { getSettings, setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import { getSnapshot, resetKickstandsInState, resetStore } from '../../state';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import type { InstancedContactCone } from '../../SupportPrimitives/ContactCone/InstancedContactConeGroup';
import type { InstancedJoint } from '../../SupportPrimitives/Joint/InstancedJointGroup';
import type { InstancedRoot } from '../../SupportPrimitives/Roots/InstancedRootsGroup';
import type { InstancedShaft } from '../../SupportPrimitives/Shaft/InstancedShaftGroup';
import '../../SupportTypes/Stump/stumpRegistration';
import { buildContactOverride } from '../../supportTypeRegistry';
import type { Segment, Stump, Vec3 } from '../../types';
import { runAutoPlace } from '../autoPlace';
import { setModelMesh } from '../meshStore';

initializeBVH();

/**
 * Closed manifold tilted box whose bottom sole is tilted by `tiltDeg` around X
 * (`+Y` rises at `tiltDeg`), with the heel edge (`y = -sizeY / 2`) sitting at `heelZ`.
 */
function buildTiltedFootFixture(params: {
    sizeX: number;
    sizeY: number;
    thicknessZ: number;
    tiltDeg: number;
    heelZ: number;
}): {
    mesh: THREE.Mesh;
    soleNormal: Vec3;
    islands: DetectedIsland[];
} {
    const { sizeX, sizeY, thicknessZ, tiltDeg, heelZ } = params;
    const tiltRad = (tiltDeg * Math.PI) / 180;
    const sinT = Math.sin(tiltRad);
    const cosT = Math.cos(tiltRad);

    // Local box: bottom face at local z = 0, heel edge at local y = -sizeY / 2.
    const geom = new THREE.BoxGeometry(sizeX, sizeY, thicknessZ).toNonIndexed();
    geom.translate(0, sizeY * 0.5, thicknessZ * 0.5);
    geom.rotateX(tiltRad);
    // Shift so heel edge sits centered around y = 0 footprint [-sizeY/2..+sizeY/2] with heel at z = heelZ.
    geom.translate(0, -(sizeY * 0.5) * cosT, heelZ);
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    accelerateGeometry(geom);

    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    // Underside outward normal of local z = 0 face rotated by +tiltRad about X:
    // R_x(tiltRad) * (0, 0, -1) = (0, sin(tiltRad), -cos(tiltRad)).
    const soleNormal: Vec3 = { x: 0, y: sinT, z: -cosT };

    const yHeel = -(sizeY * 0.5) * cosT;
    const ySpan = sizeY * cosT;
    const voxels: Array<{ x: number; y: number; z: number }> = [];
    const step = 0.40;
    const halfX = sizeX * 0.5 - 0.15;
    for (let x = -halfX; x <= halfX + 1e-6; x += step) {
        for (let s = 0.15; s <= sizeY - 0.15 + 1e-6; s += step) {
            const y = yHeel + s * cosT;
            const z = heelZ + s * sinT;
            voxels.push({ x, y, z });
        }
    }

    const inset = 0.15;
    const y0 = yHeel + inset * cosT;
    const z0 = heelZ + inset * sinT;
    const y1 = yHeel + (sizeY - inset) * cosT;
    const z1 = heelZ + (sizeY - inset) * sinT;
    const perimeterLoop: Array<[number, number, number]> = [
        [-halfX, y0, z0],
        [halfX, y0, z0],
        [halfX, y1, z1],
        [-halfX, y1, z1],
    ];

    const soleOverhang: DetectedIsland = {
        id: 'o-tilted-sole',
        source: 'overhang',
        contact: new THREE.Vector3(0, yHeel + 0.5 * ySpan, heelZ + 0.5 * sizeY * sinT),
        baseZ: heelZ,
        maxZ: z1,
        areaMm2: sizeX * sizeY,
        overhangAngleDeg: tiltDeg,
        surfaceNormal: soleNormal,
        prominenceMm: 0.15,
        maxCantileverStandoffMm: 6.0,
        coreBackedFraction: 0.05,
        perimeterLoops: [perimeterLoop],
        contactVoxels: footprintFromPoints(voxels),
    };

    const heelStart: DetectedIsland = {
        id: 'v-heel-start',
        source: 'voxel',
        class: 'voxelOnly',
        isDetached: true,
        startIsland: true,
        contact: new THREE.Vector3(0, y0 + 0.25, heelZ + (inset + 0.25) * (sinT / cosT)),
        baseZ: heelZ,
        maxZ: heelZ + 0.20,
        areaMm2: 1.8,
        surfaceNormal: soleNormal,
    };

    // Mid-sole / toe discrete feature at L167 (z = 6.67 mm @ 0.040 mm layers)
    const sToe = (6.67 - heelZ) / sinT;
    const toeContact: DetectedIsland = {
        id: 'm-toe-l167',
        source: 'minima',
        class: 'minimaOnly',
        contact: new THREE.Vector3(0, yHeel + sToe * cosT, 6.67),
        baseZ: 6.67,
        maxZ: 6.67,
        areaMm2: 0.6,
        surfaceNormal: soleNormal,
        coveredByOverhangId: 'o-tilted-sole',
    };

    return { mesh, soleNormal, islands: [heelStart, toeContact, soleOverhang] };
}

test('B2-Fix7-a: 12-deg tilted 14x24mm foot sole above 1.5mm raft places only near-vertical trunks/stumps on z <= 6.7mm with high ball joints and 0 raft-knot leaves', () => {
    const prevSettings = getSettings();
    const modelId = 'b2fix7-tilted-foot-12deg';
    const prevRaft = getRaftSettingsForModel(modelId);
    const { mesh, islands } = buildTiltedFootFixture({
        sizeX: 14,
        sizeY: 24,
        thicknessZ: 8,
        tiltDeg: 12,
        heelZ: 5.00, // L125 @ 0.040 mm
    });

    try {
        resetStore();
        resetKickstandsInState();
        clearHistory();
        const settings = createDefaultSettings();
        settings.grid.enabled = false;
        setSettings(settings);
        setRaftSettingsForModel(modelId, {
            ...prevRaft,
            bottomMode: 'solid',
            thickness: 1.5,
        });
        setModelMesh(modelId, mesh);

        const res = runAutoPlace(
            islands,
            modelId,
            {
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
            },
            undefined,
            undefined,
            0.040,
        );
        assert.equal(res.changed, true, 'autoPlace placed supports on 12-deg tilted foot');

        const snap = getSnapshot();

        // 1. Zero raft-knot Leaf (or raft-knot Branch) conversions on the near-plate sole (z <= 6.7 mm).
        const soleLeaves = Object.values(snap.leaves).filter(
            (l) => l.modelId === modelId && l.contactCone.pos.z <= 6.7,
        );
        assert.equal(
            soleLeaves.length,
            0,
            `Expected 0 Leaf conversions on tilted sole z <= 6.7 mm, got ${soleLeaves.length}: ` +
                soleLeaves.map((l) => {
                    const k = snap.knots[l.parentKnotId];
                    return `tipZ=${l.contactCone.pos.z.toFixed(2)}->knotZ=${k?.pos.z.toFixed(2)}`;
                }).join(', '),
        );

        const raftBranchesOnSole = Object.values(snap.branches).filter((b) => {
            if (b.modelId !== modelId || !b.contactCone || b.contactCone.pos.z > 6.7) return false;
            const k = snap.knots[b.parentKnotId];
            return Boolean(k && k.pos.z <= 4.0);
        });
        assert.equal(
            raftBranchesOnSole.length,
            0,
            `Expected 0 low-knot Branches on tilted sole z <= 6.7 mm, got ${raftBranchesOnSole.length}`,
        );

        // 2. Collect every placed trunk and stump on the tilted sole (z <= 6.7 mm).
        const soleSupports: Array<{
            kind: 'trunk' | 'stump';
            id: string;
            tipPos: Vec3;
            rootXY: { x: number; y: number };
            topBallZ: number;
        }> = [];

        for (const trunk of Object.values(snap.trunks)) {
            if (trunk.modelId !== modelId || !trunk.contactCone) continue;
            if (trunk.contactCone.pos.z > 6.7) continue;
            const root = snap.roots[trunk.rootId];
            assert.ok(root, `trunk ${trunk.id} must have a root`);
            const topSeg = trunk.segments[trunk.segments.length - 1];
            const topBallZ = topSeg?.topJoint?.pos.z ?? getFinalSocketPosition(trunk.contactCone).z;
            soleSupports.push({
                kind: 'trunk',
                id: trunk.id,
                tipPos: trunk.contactCone.pos,
                rootXY: { x: root.transform.pos.x, y: root.transform.pos.y },
                topBallZ,
            });
        }

        for (const stump of Object.values(snap.stumps)) {
            if (stump.modelId !== modelId || !stump.contactCone) continue;
            if (stump.contactCone.pos.z > 6.7) continue;
            const topSeg = stump.segments[stump.segments.length - 1];
            const topBallZ = topSeg?.topJoint?.pos.z ?? stump.joint.pos.z;
            soleSupports.push({
                kind: 'stump',
                id: stump.id,
                tipPos: stump.contactCone.pos,
                rootXY: { x: stump.rootPos.x, y: stump.rootPos.y },
                topBallZ,
            });
        }

        assert.ok(
            soleSupports.length >= 6,
            `Expected >= 6 grounded vertical supports on sole z <= 6.7 mm, got ${soleSupports.length}`,
        );

        let sumLateralMm = 0;
        for (const s of soleSupports) {
            const dXY = Math.hypot(s.rootXY.x - s.tipPos.x, s.rootXY.y - s.tipPos.y);
            sumLateralMm += dXY;
            assert.ok(
                dXY <= 0.65,
                `${s.kind} ${s.id} at tipZ=${s.tipPos.z.toFixed(2)} kicked out laterally by ${dXY.toFixed(3)} mm (> 0.65 mm)`,
            );
            assert.ok(
                s.topBallZ >= s.tipPos.z - 1.45,
                `${s.kind} ${s.id} at tipZ=${s.tipPos.z.toFixed(2)} has low ball joint z=${s.topBallZ.toFixed(2)} (< ${(s.tipPos.z - 1.45).toFixed(2)} mm)`,
            );
        }

        const meanLateralMm = sumLateralMm / soleSupports.length;
        assert.ok(
            meanLateralMm <= 0.30,
            `Expected mean lateral root-to-tip XY offset <= 0.30 mm on tilted sole, got ${meanLateralMm.toFixed(3)} mm`,
        );
    } finally {
        setModelMesh(modelId, null);
        clearRaftSettingsForModel(modelId);
        clearSDFCacheForMesh(mesh.geometry.uuid);
        setSettings(prevSettings);
        resetStore();
        resetKickstandsInState();
    }
});

test('B2-Fix7-b: auto-placed stump at z=4.2mm on 15-deg tilted sole with 1.5mm raft builds short vertical trunk anatomy and full proxy parity', () => {
    const prevSettings = getSettings();
    const modelId = 'b2fix7-auto-stump-4p2';
    const prevRaft = getRaftSettingsForModel(modelId);
    const { mesh, soleNormal } = buildTiltedFootFixture({
        sizeX: 12,
        sizeY: 16,
        thicknessZ: 6,
        tiltDeg: 15,
        heelZ: 3.60,
    });

    try {
        resetStore();
        resetKickstandsInState();
        setSettings(createDefaultSettings());
        setRaftSettingsForModel(modelId, {
            ...prevRaft,
            bottomMode: 'solid',
            thickness: 1.5,
        });
        setModelMesh(modelId, mesh);

        // Locate exact y on the 15-deg sole where z = 4.20 mm.
        const tiltRad = (15 * Math.PI) / 180;
        const yHeel = -(16 * 0.5) * Math.cos(tiltRad);
        const sAt4p2 = (4.20 - 3.60) / Math.sin(tiltRad);
        const tipPos: Vec3 = {
            x: 0.85,
            y: yHeel + sAt4p2 * Math.cos(tiltRad),
            z: 4.20,
        };

        const override = buildContactOverride('stump');
        assert.ok(override, 'stump contact override registered');

        // Pass active 3.0mm world grid to verify auto-stump ALSO resists 28-deg Tier-1 grid-snap kickout.
        const decision = override({
            tipPos,
            tipNormal: soleNormal,
            modelId,
            mesh,
            grid: { enabled: true, spacingMm: 3.0 },
            overrides: {
                shaftDiameterMm: 1.0,
                tipContactDiameterMm: 0.35,
                rootsDiameterMm: 2.0,
            },
        });

        assert.ok(decision, 'Expected stump override decision');
        assert.equal(decision.refusal, undefined, `Expected valid auto-stump, got refusal=${decision.refusal}`);

        const stump = decision.placed.entity as Stump;
        assert.equal(stump.segments.length, 1, 'Auto-placed stump at z=4.2mm must emit 1 vertical trunk segment');

        const seg = stump.segments[0]!;
        assert.ok(seg.topJoint, 'Short-trunk stump segment must carry topJoint at compressed cone socket');
        const topJoint = seg.topJoint!;

        assert.ok(
            topJoint.pos.z >= 2.9,
            `Expected high top ball joint z >= 2.9 mm (near tipPos.z - compressedConeLen), got ${topJoint.pos.z.toFixed(3)} mm`,
        );
        assert.ok(
            Math.hypot(stump.rootPos.x - stump.joint.pos.x, stump.rootPos.y - stump.joint.pos.y) < 1e-4,
            'Bottom root frustum joint must align vertically over rootPos',
        );
        assert.ok(
            Math.hypot(stump.rootPos.x - topJoint.pos.x, stump.rootPos.y - topJoint.pos.y) < 1e-4,
            'Short-trunk stump shaft must be strictly vertical from bottom joint to topJoint',
        );
        const lateralOffset = Math.hypot(topJoint.pos.x - tipPos.x, topJoint.pos.y - tipPos.y);
        assert.ok(
            lateralOffset <= 0.45,
            `Expected topJoint XY offset from tipPos <= 0.45 mm, got ${lateralOffset.toFixed(3)} mm`,
        );

        const finalSocket = getFinalSocketPosition(stump.contactCone);
        assert.ok(
            Math.hypot(
                finalSocket.x - topJoint.pos.x,
                finalSocket.y - topJoint.pos.y,
                finalSocket.z - topJoint.pos.z,
            ) < 1e-6,
            'Contact cone final socket must meet topJoint.pos',
        );
        assert.equal(stump.contactCone.socketJointId, topJoint.id, 'contactCone.socketJointId must reference topJoint.id');

        // Verify viewport proxy geometry emits root + bottom/top joints + vertical shaft segment + cone!
        const proxyEntry = supportProxyGeometryOf('stump');
        assert.ok(proxyEntry, 'stump proxy geometry registered');

        const pushedRoots: InstancedRoot[] = [];
        const pushedJoints: InstancedJoint[] = [];
        const pushedCones: InstancedContactCone[] = [];
        const pushedSegmentShafts: Array<{ segment: Segment; start: Vec3; end: Vec3 }> = [];
        const pushedShafts: InstancedShaft[] = [];

        const ctx: ProxyGeometryContext = {
            state: getSnapshot(),
            includeDetailedPrimitives: true,
            pushRoot: (r) => pushedRoots.push(r),
            pushJoint: (j) => pushedJoints.push(j),
            pushCone: (c) => pushedCones.push(c),
            pushShaft: (s) => pushedShafts.push(s),
            pushSegmentShafts: (segment, start, end) => pushedSegmentShafts.push({ segment, start, end }),
        };

        (proxyEntry.build as unknown as (entity: Stump, context: ProxyGeometryContext) => void)(stump, ctx);

        assert.equal(pushedRoots.length, 1, 'stumpProxyGeometry emits 1 root');
        assert.equal(pushedSegmentShafts.length, 1, 'stumpProxyGeometry emits 1 vertical shaft segment');
        assert.ok(
            Math.hypot(
                pushedSegmentShafts[0]!.start.x - stump.joint.pos.x,
                pushedSegmentShafts[0]!.start.y - stump.joint.pos.y,
                pushedSegmentShafts[0]!.start.z - stump.joint.pos.z,
            ) < 1e-6 &&
            Math.hypot(
                pushedSegmentShafts[0]!.end.x - topJoint.pos.x,
                pushedSegmentShafts[0]!.end.y - topJoint.pos.y,
                pushedSegmentShafts[0]!.end.z - topJoint.pos.z,
            ) < 1e-6,
            'stumpProxyGeometry shaft spans stump.joint.pos -> topJoint.pos',
        );
        assert.ok(
            pushedJoints.some((j) => j.id === topJoint.id),
            'stumpProxyGeometry emits topJoint sphere',
        );
        assert.equal(pushedCones.length, 1, 'stumpProxyGeometry emits contactCone');
    } finally {
        setModelMesh(modelId, null);
        clearRaftSettingsForModel(modelId);
        clearSDFCacheForMesh(mesh.geometry.uuid);
        setSettings(prevSettings);
        resetStore();
        resetKickstandsInState();
    }
});

test('B2-Fix7-c: manual stump (overrides === undefined) preserves legacy single-frustum segments=[] behavior', () => {
    const prevSettings = getSettings();
    const modelId = 'b2fix7-manual-stump';
    const prevRaft = getRaftSettingsForModel(modelId);
    const { mesh, soleNormal } = buildTiltedFootFixture({
        sizeX: 12,
        sizeY: 16,
        thicknessZ: 6,
        tiltDeg: 15,
        heelZ: 3.60,
    });

    try {
        resetStore();
        resetKickstandsInState();
        setSettings(createDefaultSettings());
        setRaftSettingsForModel(modelId, {
            ...prevRaft,
            bottomMode: 'solid',
            thickness: 1.5,
        });

        const tiltRad = (15 * Math.PI) / 180;
        const yHeel = -(16 * 0.5) * Math.cos(tiltRad);
        const sAt4p2 = (4.20 - 3.60) / Math.sin(tiltRad);
        const tipPos: Vec3 = {
            x: 0,
            y: yHeel + sAt4p2 * Math.cos(tiltRad),
            z: 4.20,
        };

        const override = buildContactOverride('stump');
        assert.ok(override);
        const decision = override({
            tipPos,
            tipNormal: soleNormal,
            modelId,
            mesh,
        });

        assert.ok(decision);
        assert.equal(decision.refusal, undefined);
        const stump = decision.placed.entity as Stump;
        assert.equal(stump.segments.length, 0, 'Manual stump preserves legacy segments=[] layout');
        assert.ok(Math.abs(stump.joint.pos.z - 2.1) < 1e-6, 'Manual stump joint stays on raft root top (z = 2.1 mm)');
        const finalSocket = getFinalSocketPosition(stump.contactCone);
        assert.ok(
            Math.hypot(
                stump.joint.pos.x - finalSocket.x,
                stump.joint.pos.y - finalSocket.y,
                stump.joint.pos.z - finalSocket.z,
            ) < 1e-9,
            'Manual stump aligns joint.pos with getFinalSocketPosition',
        );
        assert.equal(stump.contactCone.socketJointId, stump.joint.id);
    } finally {
        clearRaftSettingsForModel(modelId);
        clearSDFCacheForMesh(mesh.geometry.uuid);
        setSettings(prevSettings);
        resetStore();
        resetKickstandsInState();
    }
});
