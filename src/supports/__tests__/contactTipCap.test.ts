import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { initializeBVH, accelerateGeometry } from '../../utils/bvh';
import { mergeIndexedPositionOnly } from '@/utils/__tests__/helpers/indexedGeometryFixtures';
import { weldExactGeometry } from '@/utils/indexedGeometry';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import { generateGridCandidates } from '../autoSupport/gridPlacement';
import { applyContactTipCap, applyContactTipCaps, localFreeWidthMm } from '../autoSupport/contactTipCap';
import {
    sizeParameters,
    smallIslandTipDiameterMm,
    activeSizingBand,
    setActiveHardwareSizingContext,
} from '../autoSupport/parameterSizing';
import { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';
import { clearSDFCacheForMesh, getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../autoSupport/nativeRpcClient';
import { createDefaultAutoSupportSettings, AUTO_SUPPORT_CONSTRAINTS, SIZING_BANDS } from '../autoSupport/settings';
import { setSettings, getSettings, updateAutoSupportSettings } from '../Settings/state';
import { createPreset, deletePreset } from '../Settings/presets';
import { createDefaultSettings } from '../Settings/types';
import { computeAutoSupportPlan } from '../autoSupport/autoPlace';
import type { SizingBand } from '../autoSupport/settings';
import type { CandidatePoint } from '../autoSupport/types';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

// ---------------------------------------------------------------------------
// Fixtures
//
// A rib undersides at z = 18 and its contact footprint is a strip of voxels at
// that height, mirroring the bench corpus' `narrow-rib` entry. The rib's own
// WIDTH is the free width at a contact on it: a tip whose rendered disc is
// wider than the rib cannot sit on the rib — it spills over whatever is beside
// it, which on a scalloped roof is the neighbouring tooth.
// ---------------------------------------------------------------------------

/** A rib `widthMm` across, `lengthMm` long, 1.2 mm tall, underside at z = 18. */
function ribMesh(widthMm: number, lengthMm = 24): THREE.Mesh {
    initializeBVH();
    const geometry = weldExactGeometry(new THREE.BoxGeometry(lengthMm, widthMm, 1.2).translate(0, 0, 18.6));
    accelerateGeometry(geometry);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);
    return mesh;
}

/** Overhang island covering the rib's underside at `voxelMm` spacing. */
function ribIsland(lengthMm: number, widthMm: number, voxelMm = 0.1): DetectedIsland {
    const points: { x: number; y: number; z: number }[] = [];
    for (let x = -lengthMm / 2; x <= lengthMm / 2 + 1e-9; x += voxelMm) {
        for (let y = -widthMm / 2; y <= widthMm / 2 + 1e-9; y += voxelMm) {
            points.push({ x, y, z: 18 });
        }
    }
    return {
        id: 'o-rib',
        source: 'overhang',
        contact: new THREE.Vector3(-lengthMm / 2 + 2, 0, 18),
        baseZ: 18,
        areaMm2: lengthMm * widthMm,
        overhangAngleDeg: 0,
        surfaceNormal: { x: 0, y: 0, z: -1 },
        contactVoxels: footprintFromPoints(points),
    };
}

function makeCandidate(over: Partial<CandidatePoint> = {}): CandidatePoint {
    return {
        id: 'c',
        tipPos: { x: 0, y: 0, z: 18 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'overhang',
        islandAreaMm2: 10,
        zHeight: 18,
        priority: 0,
        ...over,
    };
}

function sdfFor(mesh: THREE.Mesh): SDFCache {
    const sdf = new SDFCache(mesh, { cellSize: 0.5 });
    sdf.refreshMatrix();
    return sdf;
}

function withTier<T>(id: string, fn: () => T): T {
    const prev = getSettings().autoSupport;
    const tier = id in SIZING_BANDS ? (id as keyof typeof SIZING_BANDS) : 'structure';
    updateAutoSupportSettings({ sizingBand: { ...SIZING_BANDS[tier] } });
    try {
        return fn();
    } finally {
        updateAutoSupportSettings({ ...prev });
    }
}

function withBand<T>(band: typeof SIZING_BANDS.structure, fn: () => T): T {
    const prevAutoSupport = getSettings().autoSupport;
    updateAutoSupportSettings({ sizingBand: { ...band } });
    try {
        return fn();
    } finally {
        updateAutoSupportSettings({ ...prevAutoSupport });
    }
}

setSettings(createDefaultSettings());

// ---------------------------------------------------------------------------

test('localFreeWidthMm reads the feature width across a contact', () => {
    // On the 0.4 mm rib's own centreline the surface ends 0.2 mm away on both
    // sides: the largest disc that fits is 0.4 mm across.
    const narrowWidth = localFreeWidthMm(sdfFor(ribMesh(0.4)), 0, 0, 18, { x: 0, y: 0, z: -1 });
    assert.ok(Math.abs(narrowWidth - 0.4) < 0.05, `0.4 mm rib reads ~0.4, got ${narrowWidth}`);

    // The 8 mm rib is wider than the probe reach, so it reads full width and
    // the cap can never bind on it.
    const wideWidth = localFreeWidthMm(sdfFor(ribMesh(8)), 0, 0, 18, { x: 0, y: 0, z: -1 });
    assert.ok(wideWidth >= 0.9, `8 mm rib reads full width, got ${wideWidth}`);
});

test('a tip is capped to fit the narrow rib it lands on', () => {
    const mesh = ribMesh(0.26);
    const candidate = makeCandidate();
    applyContactTipCap(candidate, sdfFor(mesh));
    assert.equal(candidate.tipDiameterMm, 0.26, '0.9 x the 0.26 mm rib floors at the 0.26 mm minimum');

    // The cap is what the builders read: the contact that renders comes out of
    // sizeParameters, so assert the effective tip, not just the field.
    const size = sizeParameters(candidate);
    assert.equal(size.tipContactDiameterMm, 0.26);
    const uncapped = sizeParameters({ ...candidate, tipDiameterMm: undefined });
    assert.ok(uncapped.tipContactDiameterMm! > size.tipContactDiameterMm!,
        `the band contact was wider than the capped one (${uncapped.tipContactDiameterMm})`);
});

test('every lattice contact on a narrow rib comes out capped', () => {
    // Thinner than one lattice cell, so the ring carries the region — the same
    // shape the reported scalloped roof has.
    const settings = createDefaultAutoSupportSettings();
    const candidates = generateGridCandidates([ribIsland(24, 0.3)], settings, ribMesh(0.3), 'narrow-rib');
    assert.ok(candidates.length > 0, 'the narrow rib still gets contacts');

    const bandTip = activeSizingBand().tipContactDiameterMm;
    for (const candidate of candidates) {
        assert.ok(candidate.tipDiameterMm !== undefined, `${candidate.id} carries a capped tip`);
        assert.ok(candidate.tipDiameterMm! <= 0.27 + 1e-9, `${candidate.id}: must fit 0.9 x 0.3 mm`);
        assert.ok(candidate.tipDiameterMm! >= smallIslandTipDiameterMm(), `${candidate.id} floors at the detail band`);
        assert.ok(candidate.tipDiameterMm! < bandTip, `${candidate.id} is below the full band contact`);
    }
});

test('a contact with room above the band tip is untouched', () => {
    // 8 mm of rib: every contact sits further from the rib's edges than the
    // cap's reach, so nothing binds and the candidate keeps band sizing —
    // byte for byte, including the shaft floor the band tip sits under.
    const settings = createDefaultAutoSupportSettings();
    const candidates = generateGridCandidates([ribIsland(24, 8, 0.25)], settings, ribMesh(8), 'wide-rib');
    assert.ok(candidates.length > 0);

    for (const candidate of candidates) {
        assert.equal(candidate.tipDiameterMm, undefined,
            `${candidate.id} must keep band sizing — the cap never grows or re-floors a tip`);
        assert.equal(
            sizeParameters(candidate).tipContactDiameterMm,
            sizeParameters({ ...candidate, tipDiameterMm: undefined }).tipContactDiameterMm,
            'effective tip is the uncapped band sizing, byte for byte',
        );
    }
});

test('the cap never grows an already-small tip', () => {
    const candidate = makeCandidate({ tipDiameterMm: smallIslandTipDiameterMm() - 0.02 });
    applyContactTipCap(candidate, sdfFor(ribMesh(0.4)));
    assert.equal(candidate.tipDiameterMm, smallIslandTipDiameterMm() - 0.02,
        'a tip already below the floor is left alone');
});

test('a 0.3 mm tooth caps the anchor band to fit', () => {
    withTier('anchor', () => {
        const candidate = makeCandidate();
        applyContactTipCap(candidate, sdfFor(ribMesh(0.3)));
        assert.equal(candidate.tipDiameterMm, 0.27, '0.9 x 0.3 mm, above the 0.26 floor');
        assert.equal(sizeParameters(candidate).tipContactDiameterMm, 0.27,
            'the anchor band contact renders at the capped width');
    });
});

test('tipContactMarginScale sets the fraction of free width the contact keeps', () => {
    // An explicit 1.0 mm ceiling on a 0.6 mm-wide rib: the cap is the only
    // binder, so the rendered contact is exactly `freeWidth × marginScale`.
    const mesh = ribMesh(0.6);
    const prev = getSettings().autoSupport;
    try {
        updateAutoSupportSettings({ tipContactMarginScale: AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.defaultValue });
        const defaulted = makeCandidate({ tipDiameterMm: 1.0 });
        applyContactTipCap(defaulted, sdfFor(mesh));
        assert.ok(Math.abs(defaulted.tipDiameterMm! - 0.54) < 0.03,
            `0.9 x 0.6 mm rib → ~0.54, got ${defaulted.tipDiameterMm}`);

        updateAutoSupportSettings({ tipContactMarginScale: 0.5 });
        const tighter = makeCandidate({ tipDiameterMm: 1.0 });
        applyContactTipCap(tighter, sdfFor(mesh));
        assert.ok(Math.abs(tighter.tipDiameterMm! - 0.3) < 0.03,
            `0.5 x 0.6 mm rib → ~0.30, got ${tighter.tipDiameterMm}`);
        assert.ok(tighter.tipDiameterMm! < defaulted.tipDiameterMm!,
            'a lower margin scale thins the capped contact');
    } finally {
        updateAutoSupportSettings({ ...prev });
    }
});

test('auto-support never produces a contact tip below 0.26 mm or above the auto ceiling', () => {
    const tinyBand: SizingBand = { ...SIZING_BANDS.detail, tipContactDiameterMm: 0.1 };
    withBand(tinyBand, () => {
        assert.equal(activeSizingBand().tipContactDiameterMm, 0.26,
            'a preset tip below the floor is raised to it');
        assert.equal(smallIslandTipDiameterMm(), 0.26, 'and so is the small-island tip');

        const bandSized = sizeParameters(makeCandidate());
        assert.ok(bandSized.tipContactDiameterMm! >= 0.26,
            `band-sized contact floors at 0.26 (got ${bandSized.tipContactDiameterMm})`);

        const explicit = sizeParameters(makeCandidate({ tipDiameterMm: 0.1 }));
        assert.ok(explicit.tipContactDiameterMm! >= 0.26,
            `an explicit per-point tip cannot go below 0.26 (got ${explicit.tipContactDiameterMm})`);

        const oversized = sizeParameters(makeCandidate({ tipDiameterMm: 2.0 }));
        assert.equal(oversized.tipContactDiameterMm, 0.9,
            'an oversized explicit tip is capped by the auto ceiling');
    });
});

function concatIndexedGeometries(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
    const merged = mergeIndexedPositionOnly(geoms);
    merged.computeVertexNormals();
    accelerateGeometry(merged);
    return merged;
}

test('computeAutoSupportPlan caps standalone trunks and hosted members on a sloped sub-mm rib while leaving wide flats uncapped', () => {
    initializeBVH();
    // 0.35 mm narrow rib tilted in both X (30°) and Y (-30°): underside normal
    // is (0.433, 0.5, -0.75) (~41.4° from vertical), while placeholder (0,0,-1)
    // probes into the 4 mm thick rib depth rather than across the 0.35 mm width.
    const slopedRib = new THREE.BoxGeometry(12, 0.35, 4.0)
        .rotateX(Math.PI / 6)
        .rotateY(-Math.PI / 6)
        .translate(0, 0, 18);
    const wideFlat = new THREE.BoxGeometry(10, 10, 2.0).translate(25, 0, 19);
    const mesh = new THREE.Mesh(concatIndexedGeometries([slopedRib, wideFlat]), new THREE.MeshBasicMaterial());
    mesh.updateMatrixWorld(true);

    const pointOnSlopedRib = (s: number) => new THREE.Vector3(
        Math.cos(Math.PI / 6) * (s + 1),
        1.0,
        16.5 + 0.5 * s,
    );

    const islands: DetectedIsland[] = [
        {
            id: 'rib-lower',
            source: 'voxel',
            contact: pointOnSlopedRib(-2.0),
            baseZ: 15.5,
            areaMm2: 1.0,
        },
        {
            id: 'rib-upper',
            source: 'voxel',
            contact: pointOnSlopedRib(1.5),
            baseZ: 17.25,
            areaMm2: 1.0,
        },
        {
            id: 'wide-flat',
            source: 'voxel',
            contact: new THREE.Vector3(25, 0, 18),
            baseZ: 18,
            areaMm2: 2.0,
        },
    ];

    const prevSettings = getSettings();
    setSettings({
        ...prevSettings,
        grid: { ...prevSettings.grid, enabled: false },
        autoSupport: {
            ...prevSettings.autoSupport,
            sizingBand: { ...SIZING_BANDS.anchor },
            sizeScale: 1.2,
            tipContactMarginScale: 0.9,
            stabilizationEnabled: false,
            minimaReinforcementEnabled: false,
            debugSkipAutoBracing: true,
        },
    });
    try {
        const plan = computeAutoSupportPlan(islands, 'sloped-rib-model', undefined, undefined, mesh);
        assert.ok(plan, 'plan succeeds');
        const cap = 0.35 * 0.9; // 0.315 mm

        const trunks = Object.values(plan.support.trunks).filter((t) => t.modelId === 'sloped-rib-model');
        const members = [
            ...Object.values(plan.support.leaves).filter((l) => l.modelId === 'sloped-rib-model'),
            ...Object.values(plan.support.branches).filter((b) => b.modelId === 'sloped-rib-model'),
        ];

        const ribTrunks = trunks.filter((t) => (t.contactCone?.pos.x ?? 0) < 10);
        const wideTrunks = trunks.filter((t) => (t.contactCone?.pos.x ?? 0) > 15);

        assert.ok(ribTrunks.length >= 1, 'at least one standalone trunk on the sloped rib');
        assert.ok(members.length >= 1, 'second rib island attached as a fanned/merged leaf or branch');
        assert.equal(wideTrunks.length, 1, 'wide flat gets its standalone trunk');

        for (const t of ribTrunks) {
            const profile = t.contactCone!.profile;
            assert.ok(profile.maxContactDiameterMm !== undefined, 'rib trunk carries maxContactDiameterMm');
            assert.ok(profile.contactDiameterMm <= cap + 0.02,
                `rib trunk contact (${profile.contactDiameterMm}) capped to ~${cap} despite thickened shaft`);
        }
        for (const m of members) {
            const profile = m.contactCone!.profile;
            assert.ok(profile.maxContactDiameterMm !== undefined, 'rib hosted member carries maxContactDiameterMm');
            assert.ok(profile.contactDiameterMm <= cap + 0.02,
                `rib member contact (${profile.contactDiameterMm}) capped to ~${cap}`);
        }
        const wideProfile = wideTrunks[0].contactCone!.profile;
        assert.equal(wideProfile.maxContactDiameterMm, undefined, 'uncapped wide flat never stamps maxContactDiameterMm');
        assert.ok(wideProfile.contactDiameterMm >= 0.4, `wide flat keeps full anchor contact (${wideProfile.contactDiameterMm})`);
    } finally {
        setSettings(prevSettings);
    }
});


test('single applyContactTipCap uses the JS local free width without a native call', () => {
    const mesh = ribMesh(0.4);
    const sdf = sdfFor(mesh);
    const candidate = makeCandidate({ tipDiameterMm: 1.0 });
    const control = makeCandidate({ tipDiameterMm: 1.0 });
    getOrCreateSDFCache(mesh).installNativeQueryContext('tip-cap-single');
    let calls = 0;
    setNativeSolverEnabled(true);
    setNativeRpcTransport(() => {
        calls += 1;
        return null;
    }, { singleItemOps: false });
    try {
        applyContactTipCap(candidate, sdf, undefined, undefined, mesh);
        applyContactTipCap(control, sdf);
        assert.equal(calls, 0, 'single candidate cap must not issue a sync native RPC');
        assert.equal(candidate.tipDiameterMm, control.tipDiameterMm);
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('applyContactTipCaps uses native only for batches with at least 8 eligible candidates', () => {
    const mesh = ribMesh(0.4);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.installNativeQueryContext('tip-cap-batch');
    const marginScale = getSettings().autoSupport?.tipContactMarginScale
        ?? AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.defaultValue;
    const expectedNativeTarget = Math.round(Math.max(0.3 * marginScale, smallIslandTipDiameterMm()) * 1000) / 1000;
    let calls = 0;

    setNativeSolverEnabled(true);
    setNativeRpcTransport((_command, request) => {
        calls += 1;
        const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
        const keyLen = view.getUint32(4, true);
        const keyEnd = (8 + keyLen + 7) & ~7;
        const count = view.getUint32(keyEnd + 8, true);
        const out = new Uint8Array(8 + count * 8);
        const rv = new DataView(out.buffer);
        rv.setUint32(0, 0, true);
        rv.setUint32(4, count, true);
        for (let i = 0; i < count; i += 1) rv.setFloat64(8 + i * 8, 0.3, true);
        return out;
    }, { singleItemOps: false });

    try {
        const seven = Array.from({ length: 7 }, () => makeCandidate({ tipDiameterMm: 1.0 }));
        const controls = Array.from({ length: 7 }, () => makeCandidate({ tipDiameterMm: 1.0 }));
        applyContactTipCaps(seven, mesh);
        for (const control of controls) applyContactTipCap(control, sdf);
        assert.equal(calls, 0, '7 eligible candidates stay on the JS path');
        for (let i = 0; i < seven.length; i += 1) {
            assert.equal(seven[i].tipDiameterMm, controls[i].tipDiameterMm);
        }

        const eight = Array.from({ length: 8 }, () => makeCandidate({ tipDiameterMm: 1.0 }));
        applyContactTipCaps(eight, mesh);
        assert.equal(calls, 1, '8 eligible candidates use the native batch');
        for (const candidate of eight) {
            assert.equal(candidate.tipDiameterMm, expectedNativeTarget);
        }
    } finally {
        setNativeRpcTransport(null);
        setNativeSolverEnabled(false);
        clearSDFCacheForMesh(mesh.uuid);
    }
});

test('curvature-aware localFreeWidthMm clears curved spheres without widening narrow ribs', () => {
    initializeBVH();
    const sphereGeom = new THREE.SphereGeometry(0.8, 32, 16);
    sphereGeom.translate(0, 0, 5.8); // bottom pole at (0, 0, 5.0)
    sphereGeom.computeVertexNormals();
    accelerateGeometry(sphereGeom);
    const sphereMesh = new THREE.Mesh(sphereGeom, new THREE.MeshBasicMaterial());
    sphereMesh.updateMatrixWorld(true);

    const rib = ribMesh(0.4);
    try {
        const sphereSdf = sdfFor(sphereMesh);
        const flatWidth = localFreeWidthMm(sphereSdf, 0, 0, 5.0, { x: 0, y: 0, z: -1 });
        const curvedWidth = localFreeWidthMm(sphereSdf, 0, 0, 5.0, { x: 0, y: 0, z: -1 }, { curvatureDepthMm: 0.25 });
        assert.ok(flatWidth < 0.9, `flat tangent probe shrinks on curved R=0.8 sphere (got ${flatWidth})`);
        assert.ok(curvedWidth > flatWidth + 0.15, `curvature-aware probe recovers width on curved face (flat=${flatWidth}, curved=${curvedWidth})`);

        const ribSdf = sdfFor(rib);
        const ribFlat = localFreeWidthMm(ribSdf, 0, 0, 10, { x: 0, y: 0, z: -1 });
        const ribCurved = localFreeWidthMm(ribSdf, 0, 0, 10, { x: 0, y: 0, z: -1 }, { curvatureDepthMm: 0.25 });
        assert.ok(Math.abs(ribCurved - ribFlat) < 0.05, `narrow vertical rib stays capped (flat=${ribFlat}, curved=${ribCurved})`);
    } finally {
        clearSDFCacheForMesh(sphereMesh.uuid);
        clearSDFCacheForMesh(rib.uuid);
        sphereGeom.dispose();
    }
});

test('applyContactTipCap and applyContactTipCaps resolve free-width ceilings per candidate category preset', () => {
    const mesh = ribMesh(0.4);
    const sdf = sdfFor(mesh);
    const detailPreset = createPreset('Detail Cap Tier');
    detailPreset.settings.shaft.diameterMm = 0.8;
    detailPreset.settings.tip.contactDiameterMm = 0.26;
    const anchorPreset = createPreset('Anchor Cap Tier');
    anchorPreset.settings.shaft.diameterMm = 1.4;
    anchorPreset.settings.tip.contactDiameterMm = 0.4;

    try {
        // Global band is 0.40 mm anchor, while island category uses 0.26 mm detail:
        // on a 0.40 mm rib (0.9 * 0.40 = 0.36 mm), the 0.26 mm island tip already fits
        // and must NOT be enlarged to 0.36 mm.
        const globalAnchorIslandDetail = {
            ...createDefaultAutoSupportSettings(),
            sizingBand: { ...SIZING_BANDS.anchor },
            categoryPresets: {
                island: { sizingPreset: detailPreset.id },
            },
        };
        const singleIsland = makeCandidate({ source: 'voxel' });
        applyContactTipCap(singleIsland, sdf, undefined, globalAnchorIslandDetail);
        assert.equal(singleIsland.tipDiameterMm, undefined, 'finer category tip must not be stamped up to rib free-width');
        assert.equal(sizeParameters(singleIsland, 1, undefined, globalAnchorIslandDetail).tipContactDiameterMm, 0.26);

        const batchIslands = Array.from({ length: 8 }, (_, idx) => makeCandidate({ id: `isl-${idx}`, source: 'voxel' }));
        applyContactTipCaps(batchIslands, mesh, undefined, globalAnchorIslandDetail);
        for (const c of batchIslands) {
            assert.equal(c.tipDiameterMm, undefined, 'batch cap must not enlarge finer category tip');
        }

        // Global band is 0.26 mm detail, while overhang category uses 0.40 mm anchor:
        // on a 0.40 mm rib (0.9 * 0.40 = 0.36 mm), the 0.40 mm overhang tip overflows
        // and MUST be capped even though the global band is at the 0.26 mm floor.
        const globalDetailOverhangAnchor = {
            ...createDefaultAutoSupportSettings(),
            sizingBand: { ...SIZING_BANDS.detail },
            categoryPresets: {
                overhang: { sizingPreset: anchorPreset.id },
            },
        };
        const singleOverhang = makeCandidate({ source: 'overhang' });
        applyContactTipCap(singleOverhang, sdf, undefined, globalDetailOverhangAnchor);
        assert.ok(singleOverhang.tipDiameterMm !== undefined && singleOverhang.tipDiameterMm <= 0.37,
            `wider category tip must be capped on 0.40 mm rib (got ${singleOverhang.tipDiameterMm})`);

        const batchOverhangs = Array.from({ length: 8 }, (_, idx) => makeCandidate({ id: `ov-${idx}`, source: 'overhang' }));
        applyContactTipCaps(batchOverhangs, mesh, undefined, globalDetailOverhangAnchor);
        for (const c of batchOverhangs) {
            assert.ok(c.tipDiameterMm !== undefined && c.tipDiameterMm <= 0.37,
                `batch wider category tip must be capped on 0.40 mm rib (got ${c.tipDiameterMm})`);
        }
    } finally {
        deletePreset(detailPreset.id);
        deletePreset(anchorPreset.id);
        clearSDFCacheForMesh(mesh.uuid);
    }
});


test('measured free width is stamped on candidates even when the cap does not bind', () => {
    const mesh = ribMesh(8);
    const single = makeCandidate({ id: 'wide-single' });
    applyContactTipCap(single, sdfFor(mesh));
    assert.equal(single.tipDiameterMm, undefined, 'wide rib leaves the band tip untouched');
    assert.ok(single.freeWidthMm !== undefined && single.freeWidthMm >= 0.9,
        `wide feature still records its measured span (got ${single.freeWidthMm})`);

    const batch = Array.from({ length: 8 }, (_, idx) => makeCandidate({ id: `wide-${idx}` }));
    applyContactTipCaps(batch, mesh);
    for (const candidate of batch) {
        assert.equal(candidate.tipDiameterMm, undefined, `${candidate.id} keeps band sizing`);
        assert.ok(candidate.freeWidthMm !== undefined && candidate.freeWidthMm >= 0.9,
            `${candidate.id} records free width on the batch path (got ${candidate.freeWidthMm})`);
    }
});

test('sizing bounds and the hardware optical floor are honored by contact tip capping', () => {
    try {
        const narrowMesh = ribMesh(0.3);
        const narrowSdf = sdfFor(narrowMesh);
        const raisedFloor = {
            ...createDefaultAutoSupportSettings(),
            sizingBounds: { minTipContactDiameterMm: 0.34 },
        };
        const floored = makeCandidate({ tipDiameterMm: 1.0 });
        applyContactTipCap(floored, narrowSdf, undefined, raisedFloor);
        assert.equal(floored.tipDiameterMm, 0.34, '0.27 mm fit is raised to the configured 0.34 mm floor');

        const cappedMax = {
            ...createDefaultAutoSupportSettings(),
            sizingBounds: { maxTipContactDiameterMm: 0.6 },
        };
        const overMax = makeCandidate({ tipDiameterMm: 1.0 });
        applyContactTipCap(overMax, sdfFor(ribMesh(8)), undefined, cappedMax);
        assert.equal(overMax.tipDiameterMm, 0.6, 'a requested tip above maxTipContactDiameterMm is capped to it');

        const categoryMax = {
            ...createDefaultAutoSupportSettings(),
            categoryPresets: { overhang: { sizingBounds: { maxTipContactDiameterMm: 0.5 } } },
        };
        const categoryCapped = makeCandidate({ tipDiameterMm: 1.0 });
        applyContactTipCaps([categoryCapped], ribMesh(8), undefined, categoryMax);
        assert.equal(categoryCapped.tipDiameterMm, 0.5, 'category sizing bounds override the global ceiling');

        setActiveHardwareSizingContext({ pixelPitchMm: 0.06 });
        const anchorBand = {
            ...createDefaultAutoSupportSettings(),
            sizingBand: { ...SIZING_BANDS.anchor },
        };
        const optical = makeCandidate({ tipDiameterMm: 1.0 });
        applyContactTipCap(optical, narrowSdf, undefined, anchorBand);
        assert.equal(optical.tipDiameterMm, 0.3, '5 x 0.06 mm pixel pitch floors the contact at 0.30 mm');
    } finally {
        setActiveHardwareSizingContext(null);
    }
});

test('dynamic probe reach widens with larger contact ceilings', () => {
    const mesh = ribMesh(8);
    const sdf = sdfFor(mesh);
    const defaultWidth = localFreeWidthMm(sdf, 0, 0, 18, { x: 0, y: 0, z: -1 });
    const wideWidth = localFreeWidthMm(sdf, 0, 0, 18, { x: 0, y: 0, z: -1 }, { reachMm: 0.733 });
    assert.ok(wideWidth > defaultWidth + 0.3,
        `a wider reach reads a wider full span (default=${defaultWidth}, wide=${wideWidth})`);

    const wideBounds = {
        ...createDefaultAutoSupportSettings(),
        sizingBounds: { maxTipContactDiameterMm: 1.2 },
    };
    const candidate = makeCandidate({ tipDiameterMm: 1.2 });
    applyContactTipCap(candidate, sdf, undefined, wideBounds);
    assert.equal(candidate.tipDiameterMm, 1.2, 'wide rib still fits the 1.2 mm ceiling');
    assert.ok(candidate.freeWidthMm !== undefined && candidate.freeWidthMm > 1.05,
        `the wider probe cleared the default 1.0 mm span (got ${candidate.freeWidthMm})`);
});
