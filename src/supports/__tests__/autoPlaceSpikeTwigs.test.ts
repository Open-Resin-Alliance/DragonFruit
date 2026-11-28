import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import {
    DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
    addMaterialProfile,
    addPrinterProfile,
    getActiveMaterialProfile,
    getActivePrinterProfile,
    removeMaterialProfile,
    removePrinterProfile,
    setActiveMaterialProfile,
    setActivePrinterProfile,
} from '@/features/profiles/profileStore';
import { buildSupportAndRaftWorldTriangles } from '@/features/slicing/rasterLayerZipExport';
import { clearHistory } from '@/history/historyStore';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import { clearSDFCacheForMesh } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getSettings, setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { computeAutoSupportPlan } from '../autoSupport/autoPlace';
import { collectSupportTips } from '../autoSupport/coverage';
import { setModelMesh } from '../autoSupport/meshStore';
import { buildSupportExportGroup } from '../exportGeometry/seam';
import { buildConeSlotIndex } from '../instanced/coneSlots';
import type { InstancedContactCone } from '../SupportPrimitives/ContactCone/InstancedContactConeGroup';
import { supportProxyGeometryOf } from '../proxyGeometry/seam';
import { getSnapshot, resetKickstandsInState, resetStore, setSnapshot } from '../state';
import '../SupportTypes/Twig/twigRegistration';
import type { Twig } from '../types';

function makeMesh(geoms: THREE.BufferGeometry[]): THREE.Mesh {
    initializeBVH();
    const normalized = geoms.map((g) => {
        const nonIdx = g.index ? g.toNonIndexed() : g;
        const posOnly = new THREE.BufferGeometry();
        posOnly.setAttribute('position', nonIdx.getAttribute('position'));
        return posOnly;
    });
    const soup = normalized.length === 1 ? normalized[0] : mergeGeometries(normalized)!;
    soup.computeVertexNormals();
    accelerateGeometry(soup);
    const mesh = new THREE.Mesh(soup);
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeDownwardConeGeometry(
    cx: number,
    cy: number,
    zBottom: number,
    zTop: number,
    rBottom: number,
    rTop: number,
    segments = 12,
): THREE.BufferGeometry {
    const pos: number[] = [];
    const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
        pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    };
    const topRing: Array<[number, number, number]> = [];
    const botRing: Array<[number, number, number]> = [];
    for (let i = 0; i < segments; i++) {
        const ang = (i / segments) * Math.PI * 2;
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        topRing.push([cx + c * rTop, cy + s * rTop, zTop]);
        botRing.push([cx + c * rBottom, cy + s * rBottom, zBottom]);
    }
    const topCenter: [number, number, number] = [cx, cy, zTop];
    const botCenter: [number, number, number] = [cx, cy, zBottom];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        pushTri(topCenter, topRing[i], topRing[next]);
        if (rBottom > 1e-6) {
            pushTri(botCenter, botRing[next], botRing[i]);
            pushTri(botRing[i], botRing[next], topRing[next]);
            pushTri(botRing[i], topRing[next], topRing[i]);
        } else {
            pushTri(botCenter, topRing[next], topRing[i]);
        }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    return geom;
}

function rectOverhangIsland(
    id: string,
    cx: number,
    cy: number,
    hx: number,
    hy: number,
    z: number,
    over: Partial<DetectedIsland> = {},
): DetectedIsland {
    const pts: Array<{ x: number; y: number; z?: number }> = [];
    for (let x = cx - hx; x <= cx + hx + 1e-9; x += 0.25) {
        for (let y = cy - hy; y <= cy + hy + 1e-9; y += 0.25) {
            pts.push({ x, y, z });
        }
    }
    return {
        id,
        source: 'overhang',
        contact: new THREE.Vector3(cx, cy, z),
        baseZ: z,
        areaMm2: (2 * hx) * (2 * hy),
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(pts),
        ...over,
    };
}

function closestMeshDistance(mesh: THREE.Mesh, p: { x: number; y: number; z: number }): number {
    const bvh = (mesh.geometry as THREE.BufferGeometry & {
        boundsTree?: {
            closestPointToPoint: (
                pt: THREE.Vector3,
                target: { point: THREE.Vector3; distance: number; faceIndex: number },
            ) => { distance: number } | null;
        };
    }).boundsTree;
    assert.ok(bvh, 'mesh BVH required');
    const local = new THREE.Vector3(p.x, p.y, p.z).applyMatrix4(new THREE.Matrix4().copy(mesh.matrixWorld).invert());
    const hit = bvh.closestPointToPoint(local, { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 });
    return hit ? hit.distance : Infinity;
}

test('4D-3: Snake-Skin shallow 0.12 mm micro-scales produce 0 Pass 2b twigs and no carpet', () => {
    const prevSettings = getSettings();
    const prevSnapshot = getSnapshot();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);
    resetStore();
    resetKickstandsInState();
    clearHistory();

    // Solid backing slab z in [12.0, 14.0] with 4 shallow 0.12 mm bumps (slope ~16.7 deg -> thetaSpread < 0.38)
    const slab = new THREE.BoxGeometry(8, 8, 2).translate(0, 0, 13.0);
    const bumps = [
        makeDownwardConeGeometry(-1.5, -1.5, 11.88, 12.1, 0, 0.40, 8),
        makeDownwardConeGeometry(1.5, -1.5, 11.88, 12.1, 0, 0.40, 8),
        makeDownwardConeGeometry(-1.5, 1.5, 11.88, 12.1, 0, 0.40, 8),
        makeDownwardConeGeometry(1.5, 1.5, 11.88, 12.1, 0, 0.40, 8),
    ];
    const mesh = makeMesh([slab, ...bumps]);
    setModelMesh('snake-model', mesh);

    try {
        const islands: DetectedIsland[] = [
            rectOverhangIsland('snake-base', 0, 0, 3.5, 3.5, 12.0, { startIsland: true }),
            {
                id: 'micro-0',
                source: 'minima',
                contact: new THREE.Vector3(-1.5, -1.5, 11.88),
                baseZ: 11.88,
                prominenceMm: 0.12,
            },
            {
                id: 'micro-1',
                source: 'minima',
                contact: new THREE.Vector3(1.5, -1.5, 11.88),
                baseZ: 11.88,
                prominenceMm: 0.12,
            },
        ];

        const plan = computeAutoSupportPlan(
            islands,
            'snake-model',
            { debugSkipAutoBracing: true, stabilizationEnabled: false },
            undefined,
            mesh,
        );
        assert.ok(plan);
        assert.equal(Object.keys(plan.support.twigs).length, 0, 'shallow 0.12 mm micro-scales emit 0 twigs');
        assert.equal(plan.result.placed.twig, 0);
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh('snake-model', null);
        setSnapshot(prevSnapshot);
        resetKickstandsInState();
        setSettings(prevSettings);
    }
});

test('4D-3: Alligator 2-tier acute & blunt spikes route via Pass 2b to Q8(a) >= 0.22 Twigs with non-aliased Pen-A1 across proxy/STL/slicer, C1 index, and open-plate Leaf/Trunk fallthrough', () => {
    const prevSettings = getSettings();
    const prevSnapshot = getSnapshot();
    const prevPrinter = getActivePrinterProfile();
    const prevMaterial = getActiveMaterialProfile();
    const settings = createDefaultSettings();
    settings.grid.enabled = false;
    setSettings(settings);
    resetStore();
    resetKickstandsInState();
    clearHistory();

    const tempPrinterId = prevPrinter
        ? null
        : addPrinterProfile({ name: 'Wave I Test Printer', manufacturer: 'Test' });
    const printerId = prevPrinter?.id ?? tempPrinterId!;
    const tempMaterialId = addMaterialProfile(printerId, {
        name: 'Wave I AA 0.40mm',
        layerHeightMm: 0.05,
        antiAliasingSettings: {
            ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
            enableCustomSettings: true,
            enableOverride: true,
            tipOffsetMode: 'manual',
            tipOffsetMm: 0.40,
            tipOffsetDisplayInUi: true,
        },
    });
    setActiveMaterialProfile(tempMaterialId);

    // 2-tier geometry:
    //  - (-4, 0, 12.0): acute 70 deg spike over thick lower ledge (top z=9.0, bottom z=6.0)
    //  - (+4, 0, 12.0) + sibling (+4.6, 0, 12.0): blunt & acute 70 deg spikes over 0.30 mm closed thin blade (z in [9.10, 9.40])
    //    (wallThickness=0.30 => maxSafePenetrationMm=0.135 < AA 0.40, and 0.25 mm interior SDF check at z=9.15 < 0)
    //  - (0, 10, 12.0): acute 70 deg spike over open build plate near a broad overhang base at (0, 7.2, 13.5)
    const upperDeckA = new THREE.BoxGeometry(3.0, 3.0, 2.0).translate(-4.0, 0, 14.5); // bottom z=13.5
    const spikeAcute = makeDownwardConeGeometry(-4.0, 0, 12.0, 13.6, 0.0, 0.58, 12);
    const thickLower = new THREE.BoxGeometry(4.0, 4.0, 3.0).translate(-4.0, 0, 7.5); // z in [6.0, 9.0]

    const upperDeckB = new THREE.BoxGeometry(3.6, 3.0, 2.0).translate(4.2, 0, 14.5); // bottom z=13.5
    const spikeBlunt = makeDownwardConeGeometry(4.0, 0, 12.0, 13.6, 0.08, 0.66, 12);
    const spikeSibThin = makeDownwardConeGeometry(4.8, 0, 12.0, 13.6, 0.0, 0.58, 12);
    const thinBladeLower = new THREE.BoxGeometry(4.4, 4.0, 0.30).translate(4.2, 0, 9.25); // z in [9.10, 9.40]

    const outerDeck = new THREE.BoxGeometry(6.0, 5.0, 2.0).translate(0, 8.5, 14.5); // bottom z=13.5
    const spikeOpen = makeDownwardConeGeometry(0.0, 10.0, 12.0, 13.6, 0.0, 0.58, 12);

    const mesh = makeMesh([
        upperDeckA, spikeAcute, thickLower,
        upperDeckB, spikeBlunt, spikeSibThin, thinBladeLower,
        outerDeck, spikeOpen,
    ]);
    const modelId = 'gator-model';
    setModelMesh(modelId, mesh);

    try {
        const islands: DetectedIsland[] = [
            rectOverhangIsland('deck-a', -4.0, 0, 1.4, 1.4, 13.5, { startIsland: true }),
            rectOverhangIsland('deck-b', 4.2, 0, 1.6, 1.4, 13.5, { startIsland: true }),
            rectOverhangIsland('deck-outer', 0, 7.2, 2.0, 1.2, 13.5, { startIsland: true }),
            rectOverhangIsland('thick-underside', -4.0, 0, 1.5, 1.5, 6.0, { startIsland: true }),
            rectOverhangIsland('blade-underside', 4.2, 0, 1.5, 1.5, 9.10, { startIsland: true }),
            {
                id: 'spike-thick',
                source: 'minima',
                contact: new THREE.Vector3(-4.0, 0, 12.0),
                baseZ: 12.0,
                areaMm2: 0.05,
                prominenceMm: 1.5,
            },
            {
                id: 'spike-blunt-thin',
                source: 'minima',
                contact: new THREE.Vector3(4.0, 0, 12.0),
                baseZ: 12.0,
                areaMm2: 0.06,
                prominenceMm: 1.5,
            },
            {
                id: 'spike-sib-thin',
                source: 'minima',
                contact: new THREE.Vector3(4.8, 0, 12.0),
                baseZ: 12.0,
                areaMm2: 0.05,
                prominenceMm: 1.5,
            },
            {
                id: 'spike-open',
                source: 'minima',
                contact: new THREE.Vector3(0, 10.0, 12.0),
                baseZ: 12.0,
                areaMm2: 0.05,
                prominenceMm: 1.5,
            },
        ];

        const plan = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, edgeSafeguards: true },
            undefined,
            mesh,
        );
        assert.ok(plan);
        assert.equal(plan.analytics.islandsUncovered, 0, 'alligator 2-tier spikes must reach 100% coverage');

        // Pass 2b must route spikes intentionally, never via Trunk error -> cavityFallbacks
        const cavityIds = new Set((plan.result.analytics?.forestReport?.diagnostics?.cavityFallbacks ?? []).map((f) => f.id));
        assert.equal(cavityIds.has('spike-thick'), false, 'spike-thick must route via Pass 2b, not cavity fallback');
        assert.equal(cavityIds.has('spike-blunt-thin'), false, 'spike-blunt-thin must route via Pass 2b, not cavity fallback');

        const twigs = Object.values(plan.support.twigs);
        assert.equal(twigs.length, 3, `expected 3 body-proximal Pass 2b twigs, got ${twigs.length}`);
        assert.equal(plan.result.placed.twig, 3);

        // C1 separation between the two neighboring twigs at (+4.0, 0) and (+4.8, 0) on both upper and lower disks
        for (let i = 0; i < twigs.length; i++) {
            for (let j = i + 1; j < twigs.length; j++) {
                for (const d1 of [twigs[i].contactDiskA, twigs[i].contactDiskB]) {
                    for (const d2 of [twigs[j].contactDiskA, twigs[j].contactDiskB]) {
                        const dist = Math.hypot(d1.pos.x - d2.pos.x, d1.pos.y - d2.pos.y, d1.pos.z - d2.pos.z);
                        assert.ok(dist >= 0.24 - 1e-6, `C1: sibling twig disks must not overlap (dist=${dist.toFixed(3)})`);
                    }
                }
            }
        }

        for (const twig of twigs) {
            assert.notEqual(
                twig.contactDiskA.profile,
                twig.contactDiskB.profile,
                'Q8(a)/Pen-A1: contactDiskA and contactDiskB must not alias the same profile object',
            );
            assert.ok(
                Math.abs(twig.contactDiskA.contactDiameterMm - twig.contactDiskB.contactDiameterMm) < 1e-6,
                'Auto-Twig must stay uniform across both ends',
            );
            assert.ok(
                twig.contactDiskA.contactDiameterMm >= 0.22 * 0.9 - 1e-6,
                `Q8(a): physical contactDiameter >= 0.198 mm (0.22 * 0.9), got ${twig.contactDiskA.contactDiameterMm}`,
            );
            // Both disks strictly on model surface (0 Trunk-shaft twigs)
            assert.ok(closestMeshDistance(mesh, twig.contactDiskA.pos) <= 0.15, 'diskA on model surface');
            assert.ok(closestMeshDistance(mesh, twig.contactDiskB.pos) <= 0.15, 'diskB on model surface');
        }

        // Identify thin-blade twig near x = +4
        const thinTwig: Twig | undefined = twigs.find((tw) => Math.abs(tw.contactDiskA.pos.x - 4.0) < 0.5 && Math.abs(tw.contactDiskB.pos.z - 12.0) < 0.5);
        assert.ok(thinTwig, 'blunt spike over 0.30 mm thin blade must route to Twig');
        assert.ok(
            Math.abs((thinTwig.contactDiskA.profile.maxSafePenetrationMm ?? 0) - 0.135) < 1e-3,
            `expected Pen-A1 cap ~0.135 on 0.30 mm blade, got ${thinTwig.contactDiskA.profile.maxSafePenetrationMm}`,
        );
        assert.equal(thinTwig.contactDiskB.profile.maxSafePenetrationMm, undefined, 'thick spike end stays uncapped');
        assert.equal('maxSafePenetrationMm' in thinTwig.contactDiskB.profile, false);

        // Proxy consumer check
        const proxyDef = supportProxyGeometryOf('twig');
        assert.ok(proxyDef);
        const emittedCones: InstancedContactCone[] = [];
        proxyDef.build(thinTwig as never, {
            state: plan.support,
            includeDetailedPrimitives: true,
            pushShaft: () => {},
            pushSegmentShafts: () => {},
            pushRoot: () => {},
            pushJoint: () => {},
            pushCone: (cone) => emittedCones.push(cone),
        });
        assert.equal(emittedCones.length, 2);
        const slotIndex = buildConeSlotIndex([{ color: '#ffffff', cones: emittedCones }]);
        const thinSlot = slotIndex.slots.find((s) => Math.abs(s.slot.pos.z - 9.4) < 0.5);
        const spikeSlot = slotIndex.slots.find((s) => Math.abs(s.slot.pos.z - 12.0) < 0.5);
        assert.ok(Math.abs((thinSlot?.slot.maxSafePenetrationMm ?? 0) - 0.135) < 1e-3, 'proxy forwards maxSafePenetrationMm');
        assert.equal(spikeSlot?.slot.maxSafePenetrationMm, undefined);

        // STL export consumer check (`twigRegistration`)
        const exportGroup = buildSupportExportGroup('twig', thinTwig, {
            supportState: plan.support,
            modelIdOf: () => modelId,
        });
        assert.ok(exportGroup);
        const diskGroups = exportGroup.children.filter((ch): ch is THREE.Group => ch instanceof THREE.Group);
        assert.ok(diskGroups.length >= 2);
        const lowerDiskCylinder = diskGroups[0].children[0] as THREE.Mesh;
        const lowerHeight = (lowerDiskCylinder.geometry as THREE.CylinderGeometry).parameters.height;
        const rawLowerThickness = thinTwig.contactDiskA.diskLengthOverride ?? 0.1;
        assert.ok(
            lowerHeight <= rawLowerThickness + 0.135 + 1e-4,
            `STL disk height ${lowerHeight} must clamp AA=0.40 to maxSafe=0.135 (<= ${rawLowerThickness + 0.135})`,
        );

        // Slicer raster export check (`appendContactDiskPrimitive`): blade bottom at z=9.10 must never be punctured down to 9.00
        setSnapshot(plan.support);
        const sliceTris = buildSupportAndRaftWorldTriangles(new Set([modelId]));
        const upperBladeContactTris = sliceTris.filter((tri) => {
            const cx = (tri.ax + tri.bx + tri.cx) / 3;
            const cy = (tri.ay + tri.by + tri.cy) / 3;
            return cx > 3.5 && cx < 4.4 && cy > -0.5 && cy < 0.5 && tri.zMax > 9.35 && tri.zMax < 9.75 && tri.zMin >= 9.0;
        });
        assert.ok(upperBladeContactTris.length > 0, 'slicer generated lower blade contact triangles');
        const bladeAreaMinZ = upperBladeContactTris.reduce((acc, tri) => Math.min(acc, tri.zMin), Infinity);
        assert.ok(
            bladeAreaMinZ >= 9.40 - 0.135 - 1e-4,
            `slicer triangles on 0.30 mm blade top must clamp >= 9.265 (not punch through 9.10), got ${bladeAreaMinZ}`,
        );

        // C1 spatial index check: no Trunk/Branch/Leaf tip collides with either Twig disk
        const nonTwigTips = collectSupportTips(
            { ...plan.support, twigs: {} },
            modelId,
        );
        for (const twig of twigs) {
            for (const disk of [twig.contactDiskA, twig.contactDiskB]) {
                for (const tip of nonTwigTips) {
                    const dist3 = Math.hypot(tip.x - disk.pos.x, tip.y - disk.pos.y, tip.z - disk.pos.z);
                    assert.ok(dist3 >= 0.24 - 1e-6, `C1 collision near twig disk: dist=${dist3.toFixed(3)}`);
                }
            }
        }

        // Open-plate spike at (0, 10, 12) must receive support (slim Leaf <= 0.5 mm body or standalone Trunk)
        const openLeaves = Object.values(plan.support.leaves).filter(
            (l) => Math.hypot(l.contactCone.pos.x - 0, l.contactCone.pos.y - 10.0) < 0.5 && Math.abs(l.contactCone.pos.z - 12.0) < 0.5,
        );
        const openTrunks = Object.values(plan.support.trunks).filter(
            (t) => t.contactCone && Math.hypot(t.contactCone.pos.x - 0, t.contactCone.pos.y - 10.0) < 0.5 && Math.abs(t.contactCone.pos.z - 12.0) < 0.5,
        );
        assert.ok(openLeaves.length + openTrunks.length >= 1, 'open-plate spike must fall through to Leaf/Trunk');
        for (const leaf of openLeaves) {
            assert.ok(
                leaf.contactCone.profile.bodyDiameterMm <= 0.5 + 1e-6,
                `open-plate fallback slim Leaf body <= 0.5 mm, got ${leaf.contactCone.profile.bodyDiameterMm}`,
            );
            assert.ok(leaf.contactCone.profile.contactDiameterMm >= 0.22 - 1e-6);
        }

        // edgeSafeguards: false must strip maxSafePenetrationMm from all Twig disks
        resetStore();
        const planNoSafeguard = computeAutoSupportPlan(
            islands,
            modelId,
            { debugSkipAutoBracing: true, stabilizationEnabled: false, edgeSafeguards: false },
            undefined,
            mesh,
        );
        assert.ok(planNoSafeguard);
        for (const tw of Object.values(planNoSafeguard.support.twigs)) {
            assert.equal(tw.contactDiskA.profile.maxSafePenetrationMm, undefined);
            assert.equal('maxSafePenetrationMm' in tw.contactDiskA.profile, false);
            assert.equal(tw.contactDiskB.profile.maxSafePenetrationMm, undefined);
            assert.equal('maxSafePenetrationMm' in tw.contactDiskB.profile, false);
        }
    } finally {
        clearSDFCacheForMesh(mesh.uuid);
        setModelMesh(modelId, null);
        setSnapshot(prevSnapshot);
        resetKickstandsInState();
        setSettings(prevSettings);
        if (prevPrinter) setActivePrinterProfile(prevPrinter.id);
        if (prevMaterial) setActiveMaterialProfile(prevMaterial.id);
        removeMaterialProfile(tempMaterialId);
        if (tempPrinterId) removePrinterProfile(tempPrinterId);
    }
});
