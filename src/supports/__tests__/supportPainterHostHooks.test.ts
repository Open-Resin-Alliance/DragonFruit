import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import { clearAllSDFCaches } from '../PlacementLogic/Pathfinding/SDFCachePool';
import {
    buildCavityBridge,
    classifyLocalNarrowEscapeFeature,
    isRoutedTrunkUnstableForManualEscape,
    resolveGrazedDownwardApexNormal,
    resolveGrazedSteepAnglePlacement,
} from '../PlacementLogic/cavityBridgePlacement';
import { getSupportsForRoi, roiCascadeSeeds } from '../PlacementLogic/SupportModelLinker';
import { calculateSmartPlacementV3 } from '../PlacementLogicV3/SmartPlacementV3';
import { getSettings, setSettings } from '../Settings/state';
import { createDefaultSettings } from '../Settings/types';
import { decodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import { buildTrunkData } from '../SupportTypes/Trunk/trunkBuilder';
import {
    clearSupportBlockers,
    deleteSupportBlockers,
    getSupportBlockedTriangles,
    getSupportBlockersVersion,
    isSupportBlocked,
    isSupportBlockedContact,
    notifyExternalSupportBlockersChanged,
    registerExternalSupportBlockerProvider,
    setSupportBlockedTriangles,
    subscribeSupportBlockers,
} from '../autoSupport/supportBlockers';
import {
    addKnot,
    addRoot,
    addSupportEntity,
    deleteSupportsForRoi,
    getSnapshot,
    removeSupportEntitiesForRoi,
    resetStore,
} from '../state';
import type { Branch, Knot, Roots, Segment, Trunk, Twig } from '../types';

function makeBoxMesh(modelId: string, sx: number, sy: number, sz: number, cx: number, cy: number, cz: number): THREE.Mesh {
    initializeBVH();
    const geom = new THREE.BoxGeometry(sx, sy, sz);
    geom.translate(cx, cy, cz);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.userData = { modelId };
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeCavityShelfMesh(modelId: string): THREE.Mesh {
    initializeBVH();
    const topShelf = new THREE.BoxGeometry(10, 10, 2);
    topShelf.translate(0, 0, 14);
    const bottomShelf = new THREE.BoxGeometry(10, 10, 2);
    bottomShelf.translate(0, 0, 9);
    const merged = mergeGeometries([topShelf.toNonIndexed(), bottomShelf.toNonIndexed()]);
    assert.ok(merged, 'merged cavity geometry');
    merged.computeVertexNormals();
    accelerateGeometry(merged);
    const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial());
    mesh.userData = { modelId };
    mesh.updateMatrixWorld(true);
    return mesh;
}

function makeSegment(id: string, z0: number, z1: number): Segment {
    return {
        id,
        diameter: 1.0,
        bottomJoint: { id: `${id}-b`, pos: { x: 0, y: 0, z: z0 }, diameter: 1.1 },
        topJoint: { id: `${id}-t`, pos: { x: 0, y: 0, z: z1 }, diameter: 1.1 },
    };
}

function makeTwigEntity(id: string, modelId: string, roiId?: string): Twig {
    const profile = { type: 'disk' as const, diskThicknessMm: 0.1, maxStandoffMm: 0.25, standoffAngleThreshold: Math.PI / 4 };
    return {
        id,
        modelId,
        ...(roiId ? { roiId } : {}),
        segments: [makeSegment(`${id}-seg`, 2, 5)],
        contactDiskA: { id: `${id}-dA`, pos: { x: 0, y: 0, z: 2 }, surfaceNormal: { x: 0, y: 0, z: 1 }, coneAxis: { x: 0, y: 0, z: 1 }, profile, contactDiameterMm: 0.4 },
        contactDiskB: { id: `${id}-dB`, pos: { x: 0, y: 0, z: 5 }, surfaceNormal: { x: 0, y: 0, z: -1 }, coneAxis: { x: 0, y: 0, z: -1 }, profile, contactDiameterMm: 0.4 },
    };
}

const cleanupUnregisters: Array<() => void> = [];

afterEach(() => {
    while (cleanupUnregisters.length > 0) cleanupUnregisters.pop()?.();
    deleteSupportBlockers('blocker-model-a');
    clearSupportBlockers('blocker-model-a');
    setSettings(createDefaultSettings());
    clearAllSDFCaches();
    resetStore();
});

describe('Support Painter Host Hooks (C1)', () => {
    it('isolates per-slot settings and overrides in SmartPlacementV3 and buildTrunkData without mutating getSettings()', () => {
        const globalDefaults = createDefaultSettings();
        globalDefaults.shaft.diameterMm = 1.0;
        globalDefaults.tip.contactDiameterMm = 0.35;
        globalDefaults.tip.bodyDiameterMm = 1.0;
        globalDefaults.roots.diameterMm = 3.0;
        globalDefaults.grid.enabled = false;
        setSettings(globalDefaults);

        const globalBefore = structuredClone(getSettings());
        const mesh = makeBoxMesh('iso-model', 12, 12, 4, 0, 0, 14);

        const customSettings = createDefaultSettings();
        customSettings.shaft.diameterMm = 2.2;
        customSettings.tip.contactDiameterMm = 0.65;
        customSettings.tip.bodyDiameterMm = 2.0;
        customSettings.roots.diameterMm = 5.4;
        customSettings.grid.enabled = true;
        customSettings.grid.spacingMm = 4.0;

        const built = buildTrunkData({
            tipPos: { x: 1.7, y: 0.4, z: 12.0 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'iso-model',
            mesh,
            settings: customSettings,
        });

        assert.equal(built.error, undefined, 'custom settings trunk builds cleanly');
        assert.equal(built.trunk.baseDiameterMm, 2.2);
        assert.equal(built.root.diameter, 5.4);
        assert.equal(built.trunk.contactCone?.profile.contactDiameterMm, 0.65);
        const decoded = decodeSupportSettingsHex(built.trunk.settingsCodeHex ?? '');
        assert.ok(decoded && Math.abs(decoded.shaft.diameterMm - 2.2) < 0.05, 'settingsCodeHex reflects custom settings');
        assert.ok('snappedNodeKey' in built.route && built.route.snappedNodeKey, 'custom grid snapped route');

        const overridden = buildTrunkData({
            tipPos: { x: 0, y: 0, z: 12.0 },
            tipNormal: { x: 0, y: 0, z: -1 },
            modelId: 'iso-model',
            mesh,
            settings: customSettings,
            overrides: { shaftDiameterMm: 2.6, rootsDiameterMm: 6.2 },
            ignoreGrid: true,
        });
        assert.equal(overridden.trunk.baseDiameterMm, 2.6);
        assert.equal(overridden.root.diameter, 6.2);

        const placementOnly = calculateSmartPlacementV3({
            tipPos: { x: 1.7, y: 0.4, z: 12.0 },
            tipNormal: { x: 0, y: 0, z: -1 },
            tipProfile: {
                type: 'disk',
                contactDiameterMm: 0.65,
                bodyDiameterMm: 2.0,
                lengthMm: customSettings.tip.lengthMm,
                penetrationMm: customSettings.tip.penetrationMm,
                diskThicknessMm: 0.1,
                maxStandoffMm: 1.5,
                standoffAngleThreshold: Math.PI / 4,
            },
            rootsTopZ: customSettings.roots.diskHeightMm + customSettings.roots.coneHeightMm,
            mesh,
            modelId: 'iso-model',
            settings: customSettings,
        });
        assert.ok(placementOnly.snappedNodeKey, 'SmartPlacementV3 uses input.settings grid');
        assert.deepEqual(getSettings(), globalBefore, 'global getSettings() must remain unmutated');
    });

    it('supports external blocker providers for macro triangles, contacts with empty native mask, unregister, and notifications', () => {
        const modelId = 'blocker-model-a';
        const mesh = makeBoxMesh(modelId, 10, 10, 10, 0, 0, 10);

        let notified = 0;
        cleanupUnregisters.push(subscribeSupportBlockers(() => { notified += 1; }));

        assert.equal(isSupportBlocked(modelId, 7), false);
        assert.equal(isSupportBlockedContact(modelId, mesh, 0, 0, 5), false);

        let dynamicBlocked = true;
        const v0 = getSupportBlockersVersion();
        const unregister = registerExternalSupportBlockerProvider({
            getBlockedMacroTriangles: (id) => (id === modelId && dynamicBlocked ? new Set([7, 9]) : null),
            isContactBlocked: (id, _m, x) => id === modelId && dynamicBlocked && x >= 0,
        });
        cleanupUnregisters.push(unregister);

        assert.ok(getSupportBlockersVersion() > v0, 'registering provider bumps version');
        assert.ok(notified >= 1, 'registering provider notifies subscribers');

        // Empty native mask must NOT short-circuit external providers.
        assert.equal(isSupportBlocked(modelId, 7), true);
        assert.equal(isSupportBlocked(modelId, 3), false);
        assert.deepEqual([...getSupportBlockedTriangles(modelId)].sort((a, b) => a - b), [7, 9]);
        assert.equal(isSupportBlockedContact(modelId, mesh, 1, 0, 5), true);
        assert.equal(isSupportBlockedContact(modelId, mesh, -1, 0, 5), false);

        // Union with native mask preserves both without mutating native storage.
        setSupportBlockedTriangles(modelId, [2]);
        assert.deepEqual([...getSupportBlockedTriangles(modelId)].sort((a, b) => a - b), [2, 7, 9]);

        const vBeforeNotify = getSupportBlockersVersion();
        const nBeforeNotify = notified;
        dynamicBlocked = false;
        notifyExternalSupportBlockersChanged();
        assert.equal(getSupportBlockersVersion(), vBeforeNotify + 1);
        assert.equal(notified, nBeforeNotify + 1);
        assert.equal(isSupportBlocked(modelId, 7), false);
        assert.equal(isSupportBlockedContact(modelId, mesh, 1, 0, 5), false);

        dynamicBlocked = true;
        assert.equal(isSupportBlocked(modelId, 7), true);
        unregister();
        assert.equal(isSupportBlocked(modelId, 7), false);
        assert.equal(isSupportBlockedContact(modelId, mesh, 1, 0, 5), false);
        assert.deepEqual([...getSupportBlockedTriangles(modelId)], [2]);
    });

    it('exports pure cavityBridgePlacement helpers callable in headless Node without React', () => {
        assert.equal(typeof buildCavityBridge, 'function');
        assert.equal(typeof classifyLocalNarrowEscapeFeature, 'function');
        assert.equal(typeof isRoutedTrunkUnstableForManualEscape, 'function');
        assert.equal(typeof resolveGrazedDownwardApexNormal, 'function');
        assert.equal(typeof resolveGrazedSteepAnglePlacement, 'function');

        const mesh = makeCavityShelfMesh('cavity-shelf');
        const settings = createDefaultSettings();
        const bridge = buildCavityBridge(
            { x: 0, y: 0, z: 13.0 },
            { x: 0, y: 0, z: -1 },
            'cavity-shelf',
            mesh,
            undefined,
            { mode: 'manualBroadCavity', isPreview: true, settings },
        );
        assert.ok(bridge && bridge.entity.segments.length >= 1, 'bridges between upper and lower shelves');

        const narrow = classifyLocalNarrowEscapeFeature(mesh, { x: 0, y: 0, z: 13.0 }, { x: 0, y: 0, z: -1 }, settings, true);
        assert.equal(narrow.isNarrowFeature, false);

        const rejected = resolveGrazedSteepAnglePlacement({
            hit: null,
            tipPos: { x: 0, y: 0, z: 13.0 },
            tipNormal: { x: 0, y: 0, z: 1 },
            modelId: 'cavity-shelf',
            mesh,
            settings,
            isGridMode: false,
            isOverriddenBand: false,
            isPreview: true,
            resolveBridge: () => null,
        });
        assert.equal(rejected.kind, 'reject');
    });

    it('tags entities with roiId, queries via getSupportsForRoi, seeds safely, and cascades ROI deletion', () => {
        const rootA: Roots = {
            id: 'root-roi-a',
            modelId: 'model-1',
            roiId: 'roi-a',
            transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 3.0,
            diskHeight: 0.5,
            coneHeight: 1.5,
        };
        const trunkA: Trunk = {
            id: 'trunk-roi-a',
            typeId: 'trunk',
            modelId: 'model-1',
            roiId: 'roi-a',
            rootId: rootA.id,
            segments: [makeSegment('trunk-roi-a-seg', 2, 10)],
        };
        const knotOnA: Knot = {
            id: 'knot-roi-a',
            parentShaftId: 'trunk-roi-a-seg',
            t: 0.5,
            pos: { x: 0, y: 0, z: 6 },
            diameter: 1.0,
        };
        const dependentBranch: Branch = {
            id: 'branch-hanging-on-a',
            modelId: 'model-1',
            parentKnotId: knotOnA.id,
            segments: [makeSegment('branch-seg', 6, 12)],
        };
        addRoot(rootA);
        addSupportEntity('trunk', trunkA);
        addKnot(knotOnA);
        addSupportEntity('branch', dependentBranch);
        addSupportEntity('twig', makeTwigEntity('twig-roi-b', 'model-1', 'roi-b'));
        addSupportEntity('twig', makeTwigEntity('twig-manual', 'model-1'));

        const snapBefore = getSnapshot();
        const roiASupports = getSupportsForRoi(snapBefore, 'roi-a');
        assert.deepEqual(roiASupports.trunks, ['trunk-roi-a']);
        assert.deepEqual(roiASupports.roots, ['root-roi-a']);
        assert.deepEqual(roiCascadeSeeds({ collections: snapBefore, roiIds: ['roi-a'] }), [{ collection: 'trunks', id: 'trunk-roi-a' }]);

        assert.equal(removeSupportEntitiesForRoi('roi-a'), 1);
        const snapAfterA = getSnapshot();
        assert.equal(snapAfterA.trunks['trunk-roi-a'], undefined);
        assert.equal(snapAfterA.roots['root-roi-a'], undefined, 'owned root cascaded with trunk');
        assert.equal(snapAfterA.knots['knot-roi-a'], undefined, 'knot on ROI trunk cascaded');
        assert.equal(snapAfterA.branches['branch-hanging-on-a'], undefined, 'dependent branch cascaded');
        assert.ok(snapAfterA.twigs['twig-roi-b'], 'other ROI support preserved');
        assert.ok(snapAfterA.twigs['twig-manual'], 'untagged manual support preserved');

        assert.equal(deleteSupportsForRoi('roi-b'), 1);
        assert.equal(getSnapshot().twigs['twig-roi-b'], undefined);
        assert.ok(getSnapshot().twigs['twig-manual'], 'untagged support still preserved');
    });
});
