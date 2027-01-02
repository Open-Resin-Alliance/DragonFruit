import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';

import * as autoSupportSettingsMod from '../autoSupport/settings';
import {
    createDefaultAutoSupportSettings,
    normalizeAutoSupportSettings,
    migrateLegacySizingPreset,
    AUTO_SUPPORT_CONSTRAINTS,
    AUTO_SUPPORT_CATEGORY_CONSTRAINTS,
    SIZING_BANDS,
    SIZING_BAND_CONSTRAINTS,
    SIZING_BOUNDS_CONSTRAINTS,
    normalizeSizingBounds,
    applyAutoSupportSettingsPatch,
    settingsForSizingCategory,
    resolveIslandPlacementPolicy,
} from '../autoSupport/settings';
import { computeAutoSupportPlan, forestReportToText } from '../autoSupport/autoPlace';
import { getSettings, updateAutoSupportSettings } from '../Settings/state';
import { createPreset, deletePreset } from '../Settings/presets';
import { footprintFromPoints } from '@/volumeAnalysis/Islands/voxelFootprint';
import { accelerateGeometry, initializeBVH } from '../../utils/bvh';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';

test('normalize clamps the new knobs', () => {
    const normalized = normalizeAutoSupportSettings({
        sizeScale: 9,
        flatDensityBoost: 0.1,
        slopeRelaxFactor: 5,
        coverageTargetPercent: 50,
        leafFanRadiusMm: 100,
        leafFanMaxAngleDeg: 200,
    });
    assert.equal(normalized.sizeScale, AUTO_SUPPORT_CONSTRAINTS.sizeScale.max);
    assert.equal(normalized.flatDensityBoost, AUTO_SUPPORT_CONSTRAINTS.flatDensityBoost.min);
    assert.equal(normalized.slopeRelaxFactor, AUTO_SUPPORT_CONSTRAINTS.slopeRelaxFactor.max);
    assert.equal(normalized.coverageTargetPercent, AUTO_SUPPORT_CONSTRAINTS.coverageTargetPercent.min);
    assert.equal(normalized.leafFanRadiusMm, AUTO_SUPPORT_CONSTRAINTS.leafFanRadiusMm.max);
    assert.equal(normalized.leafFanMaxAngleDeg, AUTO_SUPPORT_CONSTRAINTS.leafFanMaxAngleDeg.max);
});

test('normalize clamps the calibration knobs', () => {
    const high = normalizeAutoSupportSettings({
        tipContactMarginScale: 9,
        memberHostShaftRatio: 9,
        modelSizeFactorCap: 9,
        modelLoadFactorCap: 9,
        heightFactorCap: 9,
    });
    assert.equal(high.tipContactMarginScale, AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.max);
    assert.equal(high.memberHostShaftRatio, AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.max);
    assert.equal(high.modelSizeFactorCap, AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap.max);
    assert.equal(high.modelLoadFactorCap, AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.max);
    assert.equal(high.heightFactorCap, AUTO_SUPPORT_CONSTRAINTS.heightFactorCap.max);

    const low = normalizeAutoSupportSettings({
        tipContactMarginScale: 0,
        memberHostShaftRatio: 0,
        modelSizeFactorCap: 0,
        modelLoadFactorCap: 0,
        heightFactorCap: 0,
    });
    assert.equal(low.tipContactMarginScale, AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.min);
    assert.equal(low.memberHostShaftRatio, AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.min);
    assert.equal(low.modelSizeFactorCap, AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap.min);
    assert.equal(low.modelLoadFactorCap, AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.min);
    assert.equal(low.heightFactorCap, AUTO_SUPPORT_CONSTRAINTS.heightFactorCap.min);
});

test('normalize clamps high values', () => {
    const normalized = normalizeAutoSupportSettings({
        minIslandAreaMm2: 999,
        maxAttachmentsPerTrunk: 999,
    });

    assert.equal(normalized.minIslandAreaMm2, AUTO_SUPPORT_CONSTRAINTS.minIslandAreaMm2.max);
    assert.equal(normalized.maxAttachmentsPerTrunk, AUTO_SUPPORT_CONSTRAINTS.maxAttachmentsPerTrunk.max);
});

test('normalize fills missing fields', () => {
    const normalized = normalizeAutoSupportSettings({});
    const defaults = createDefaultAutoSupportSettings();

    assert.equal(normalized.minIslandAreaMm2, defaults.minIslandAreaMm2);
    assert.equal(normalized.tipInfluenceRadiusMm, defaults.tipInfluenceRadiusMm);
    assert.equal(normalized.prioritizeIntersection, defaults.prioritizeIntersection);
    assert.equal(normalized.maxAttachmentsPerTrunk, defaults.maxAttachmentsPerTrunk);
    assert.equal(normalized.debugSkipAutoBracing, defaults.debugSkipAutoBracing);
});

test('normalize drops legacy dead keys', () => {
    // Settings saved before the dead-knob removal (clusterRadiusMm and friends)
    // must normalize cleanly to the live shape without errors. Cast through any
    // because the keys no longer exist on the type.
    const normalized = normalizeAutoSupportSettings({
        clusterRadiusMm: 30,
        debugClusterColorsEnabled: true,
        minIslandAreaMm2: 0.1,
    } as unknown as Parameters<typeof normalizeAutoSupportSettings>[0]);

    assert.equal(normalized.minIslandAreaMm2, 0.1);
    assert.equal(normalized.tipInfluenceRadiusMm, AUTO_SUPPORT_CONSTRAINTS.tipInfluenceRadiusMm.defaultValue);
});

test('normalize clamps the densification knobs', () => {
    const normalized = normalizeAutoSupportSettings({
        suctionAreaExponent: 9,
    });

    assert.equal(normalized.suctionAreaExponent, AUTO_SUPPORT_CONSTRAINTS.suctionAreaExponent.max);
});

test('sizingBand is normalized and clamped with the tip floor enforced', () => {
    const custom = normalizeAutoSupportSettings({
        sizingBand: {
            ...SIZING_BANDS.structure,
            shaftDiameterMm: 1.5,
            tipContactDiameterMm: 0.1,
        },
        structureStyle: 'hybrid',
        latticeSpacingMm: 6.5,
    });
    assert.equal(custom.sizingBand.shaftDiameterMm, 1.5);
    assert.equal(custom.sizingBand.tipContactDiameterMm, 0.26);
    assert.equal(custom.structureStyle, 'hybrid');
    assert.equal(custom.latticeSpacingMm, 6.5);

    const defaulted = normalizeAutoSupportSettings({
        structureStyle: 'invalid' as unknown as 'tree',
    });
    assert.deepEqual(defaulted.sizingBand, SIZING_BANDS.structure);
    assert.equal(defaulted.structureStyle, 'tree');
});

test('a legacy sizingPreset block migrates to a self-contained sizingBand', () => {
    const anchor = {
        areaPerSupportMm2: 5,
        sizingBand: { ...SIZING_BANDS.anchor },
    } as unknown as Parameters<typeof normalizeAutoSupportSettings>[0];
    const migrated = normalizeAutoSupportSettings(anchor);
    assert.deepEqual(migrated.sizingBand, SIZING_BANDS.anchor, 'the matching factory band');
    assert.equal(migrated.areaPerSupportMm2, 5, 'the rest of the block is untouched');
    assert.ok(!('sizingPreset' in migrated), 'the obsolete key is gone');

    // Explicit sizingBand wins if both are present.
    const merged = normalizeAutoSupportSettings({
        ...createDefaultAutoSupportSettings(),
        ...anchor,
        sizingBand: { ...SIZING_BANDS.detail },
    } as unknown as Parameters<typeof normalizeAutoSupportSettings>[0]);
    assert.deepEqual(merged.sizingBand, SIZING_BANDS.detail);
    assert.ok(!('sizingPreset' in merged));

    const detail = normalizeAutoSupportSettings({
        sizingPreset: 'detail',
    } as unknown as Parameters<typeof normalizeAutoSupportSettings>[0]);
    assert.deepEqual(detail.sizingBand, SIZING_BANDS.detail);

    // An unknown legacy preset id falls back to structure.
    const unknown = normalizeAutoSupportSettings({
        sizingPreset: 'custom-deleted-preset',
    } as unknown as Parameters<typeof normalizeAutoSupportSettings>[0]);
    assert.deepEqual(unknown.sizingBand, SIZING_BANDS.structure);
});

test("migrateLegacySizingPreset keeps a preset payload's unknown keys", () => {
    const payload = { areaPerSupportMm2: 7, sizingPreset: 'detail', futureKnobMm: 3 };
    assert.deepEqual(migrateLegacySizingPreset(payload), {
        areaPerSupportMm2: 7,
        sizingBand: { ...SIZING_BANDS.detail },
        futureKnobMm: 3,
    });

    const clean = { areaPerSupportMm2: 7 };
    assert.equal(migrateLegacySizingPreset(clean), clean);
});

test('category presets normalize density overrides, merge patches and clear only the selected category', () => {
    const normalized = normalizeAutoSupportSettings({
        categoryPresets: {
            island: { islandCoverageSlider: 2 },
            overhang: { areaPerSupportMm2: 100, overhangSelfSupportAngleDeg: 10 },
            reinforcement: { reinforcementRingRadiusMm: 0.1, reinforcementRingCount: 99 },
            stabilization: { stabilizationSpacingMm: 0.1, stabilizationButtressSpacingMm: 100 },
        },
    });
    assert.equal(normalized.categoryPresets.island?.islandCoverageSlider, AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider.max);
    assert.equal(normalized.categoryPresets.overhang?.areaPerSupportMm2, AUTO_SUPPORT_CONSTRAINTS.areaPerSupportMm2.max);
    assert.equal(normalized.categoryPresets.overhang?.overhangSelfSupportAngleDeg, AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg.min);
    assert.equal(normalized.categoryPresets.reinforcement?.reinforcementRingRadiusMm, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingRadiusMm.min);
    assert.equal(normalized.categoryPresets.reinforcement?.reinforcementRingCount, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingCount.max);
    assert.equal(normalized.categoryPresets.stabilization?.stabilizationSpacingMm, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.stabilizationSpacingMm.min);
    assert.equal(normalized.categoryPresets.stabilization?.stabilizationButtressSpacingMm, AUTO_SUPPORT_CATEGORY_CONSTRAINTS.stabilizationButtressSpacingMm.max);
    assert.deepEqual(normalizeAutoSupportSettings({}).categoryPresets, {});

    const current = createDefaultAutoSupportSettings();
    const patched = applyAutoSupportSettingsPatch(current, {
        categoryPresets: {
            island: { islandCoverageSlider: 0.8 },
            overhang: { areaPerSupportMm2: 20 },
        },
    });
    assert.equal(patched.categoryPresets.island?.islandCoverageSlider, 0.8);
    assert.equal(patched.categoryPresets.overhang?.areaPerSupportMm2, 20);

    const cleared = applyAutoSupportSettingsPatch(patched, { categoryPresets: { island: {} } });
    assert.equal(cleared.categoryPresets.island, undefined);
    assert.equal(cleared.categoryPresets.overhang?.areaPerSupportMm2, 20);

    const effective = settingsForSizingCategory('overhang', patched);
    assert.equal(effective.areaPerSupportMm2, 20);
    assert.equal(effective.categoryPresets.overhang?.areaPerSupportMm2, 20);

    const islandPolicy = resolveIslandPlacementPolicy(settingsForSizingCategory('island', patched));
    assert.equal(islandPolicy.s, 0.8, 'the island density override reaches the placement policy');
});

test('category sizingBand overrides normalize per field, deep merge, and stay out of the global band', () => {
    const normalized = normalizeAutoSupportSettings({
        sizingBand: { ...SIZING_BANDS.structure, shaftDiameterMm: 1.1 },
        categoryPresets: {
            overhang: {
                sizingPreset: 'detail',
                sizingBand: {
                    shaftDiameterMm: 99,
                    tipContactDiameterMm: 0.01,
                    tipLengthMm: 4,
                },
            },
            island: {
                areaPerSupportMm2: 18,
                sizingBand: { rootDiameterMm: 1.5 },
            },
            reinforcement: {
                sizingBand: { shaftDiameterMm: Number.NaN },
            },
        },
    });

    assert.equal(normalized.sizingBand.shaftDiameterMm, 1.1, 'global band keeps its own value');
    assert.equal(normalized.categoryPresets.overhang?.sizingPreset, 'detail', 'geometry preset reference survives');
    assert.equal(
        normalized.categoryPresets.overhang?.sizingBand?.shaftDiameterMm,
        SIZING_BAND_CONSTRAINTS.shaftDiameterMm.max,
        'present override fields clamp',
    );
    assert.equal(
        normalized.categoryPresets.overhang?.sizingBand?.tipContactDiameterMm,
        SIZING_BAND_CONSTRAINTS.tipContactDiameterMm.min,
        'tip contact override clamps to the floor',
    );
    assert.equal(normalized.categoryPresets.overhang?.sizingBand?.tipLengthMm, 4);
    assert.equal(normalized.categoryPresets.island?.sizingBand?.rootDiameterMm, 1.5);
    assert.equal(normalized.categoryPresets.island?.areaPerSupportMm2, 18, 'density overrides coexist');
    assert.equal(normalized.categoryPresets.reinforcement, undefined, 'empty or invalid bands drop');

    const patched = applyAutoSupportSettingsPatch(normalized, {
        categoryPresets: { overhang: { sizingBand: { tipLengthMm: 5 } } },
    });
    assert.equal(patched.categoryPresets.overhang?.sizingBand?.tipLengthMm, 5, 'nested patch applies');
    assert.equal(
        patched.categoryPresets.overhang?.sizingBand?.shaftDiameterMm,
        SIZING_BAND_CONSTRAINTS.shaftDiameterMm.max,
        'nested patch preserves other override fields',
    );
    assert.equal(
        patched.categoryPresets.overhang?.sizingBand?.tipContactDiameterMm,
        SIZING_BAND_CONSTRAINTS.tipContactDiameterMm.min,
        'nested patch preserves untouched overrides',
    );
    assert.equal(patched.sizingBand.shaftDiameterMm, 1.1, 'nested patch leaves the global band alone');

    const density = settingsForSizingCategory('overhang', patched);
    assert.equal(density.sizingBand.shaftDiameterMm, 1.1, 'category density patch does not overwrite the global band');
    assert.equal(
        density.categoryPresets.overhang?.sizingBand?.shaftDiameterMm,
        SIZING_BAND_CONSTRAINTS.shaftDiameterMm.max,
        'category band override survives the density patch',
    );
});

test('computeAutoSupportPlan merges settingsOverride undefined-safely over live store and threads overrides without store mutation', () => {
    initializeBVH();
    // Large (300mm long) narrow (0.52mm wide) rib at z=30:
    // - If modelScaleEnabled were true (live store), 300mm extent & z=30 would scale shaft > 0.8mm.
    // - If sizingPreset were 'anchor' (live store), shaft would be >= 1.4mm instead of 'detail' (0.8mm).
    // - On a 0.52mm rib: default margin 0.9 -> 0.468mm (uncapped vs detail 0.25mm, or on structure 0.28mm),
    //   whereas tipContactMarginScale: 0.5 -> 0.52 * 0.5 = 0.26mm (< structure 0.28mm & < detail 30%-floor 0.24mm? Wait: on detail band tip is 0.25mm, on 0.46mm rib 0.46 * 0.5 = 0.23mm < 0.25mm!).
    const ribGeo = new THREE.BoxGeometry(300, 0.46, 2).translate(0, 0, 31);
    ribGeo.computeVertexNormals();
    accelerateGeometry(ribGeo);
    const ribMesh = new THREE.Mesh(ribGeo, new THREE.MeshBasicMaterial());
    ribMesh.updateMatrixWorld(true);

    const prevAuto = getSettings().autoSupport;
    updateAutoSupportSettings({
        areaPerSupportMm2: 20,
        leafFanMaxAngleDeg: 20,
        memberHostShaftRatio: 0.65,
        sizingBand: { ...SIZING_BANDS.anchor },
        modelScaleEnabled: true,
        tipContactMarginScale: 0.95,
    });

    try {
        const islands: DetectedIsland[] = [
            {
                id: 'rib-v0',
                source: 'voxel',
                contact: new THREE.Vector3(0, 0, 30),
                baseZ: 30,
                areaMm2: 4,
                surfaceNormal: { x: 0, y: 0, z: -1 },
                contactVoxels: { xy: new Float32Array([0, 0]), z: new Float32Array([30]), count: 1 },
            },
            {
                id: 'rib-o1',
                source: 'overhang',
                contact: new THREE.Vector3(20, 0, 30),
                baseZ: 30,
                areaMm2: 4,
                surfaceNormal: { x: 0, y: 0, z: -1 },
                contactVoxels: { xy: new Float32Array([20, 0]), z: new Float32Array([30]), count: 1 },
            },
        ];

        const plan = computeAutoSupportPlan(
            islands,
            'model-override',
            {
                gridAreaThresholdMm2: 25,
                modelScaleEnabled: false,
                sizingBand: { ...SIZING_BANDS.detail },
                tipContactMarginScale: 0.5,
                leafFanMaxAngleDeg: undefined,
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                minimaReinforcementEnabled: false,
            },
            undefined,
            ribMesh,
        );

        assert.ok(plan, 'plan computed');
        // Global store was NOT mutated by overrides
        assert.deepEqual(getSettings().autoSupport.sizingBand, SIZING_BANDS.anchor);
        assert.equal(getSettings().autoSupport.modelScaleEnabled, true);
        assert.equal(getSettings().autoSupport.tipContactMarginScale, 0.95);
        assert.equal(getSettings().autoSupport.leafFanMaxAngleDeg, 20);

        // (1) Live-store areaPerSupportMm2 = 20 survived into loadBudget with concrete non-zero capacity (2x areaPerSupportMm2: 10)
        const planDefaultArea = computeAutoSupportPlan(
            islands,
            'model-override',
            {
                areaPerSupportMm2: 10,
                gridAreaThresholdMm2: 25,
                modelScaleEnabled: false,
                sizingBand: { ...SIZING_BANDS.detail },
                tipContactMarginScale: 0.5,
                leafFanMaxAngleDeg: undefined,
                debugSkipAutoBracing: true,
                stabilizationEnabled: false,
                minimaReinforcementEnabled: false,
            },
            undefined,
            ribMesh,
        );
        assert.ok(plan.analytics.forestReport?.loadBudget, 'loadBudget present');
        assert.ok(planDefaultArea?.analytics.forestReport?.loadBudget, 'reference loadBudget present');
        assert.ok(plan.analytics.forestReport!.loadBudget!.totalCapacityMm2 > 0, 'non-zero loadBudget capacity');
        assert.notEqual(
            plan.analytics.forestReport!.loadBudget!.totalCapacityMm2,
            planDefaultArea!.analytics.forestReport!.loadBudget!.totalCapacityMm2,
            'live-store areaPerSupportMm2=20 survived partial settingsOverride merge into loadBudget',
        );

        // (2) undefined leafFanMaxAngleDeg override did NOT clobber live-store 20 back to default 45 (capped at 30° by grid branch angle)
        const reportWithFanDiag = {
            ...plan.analytics.forestReport!,
            diagnostics: {
                ...plan.analytics.forestReport!.diagnostics!,
                fanRefusals: { angle: 1 },
            },
        };
        const text = forestReportToText(reportWithFanDiag);
        assert.match(text, /angle=>20°/, 'live-store leafFanMaxAngleDeg=20 survived undefined override');
        const textOverride = forestReportToText(reportWithFanDiag, { leafFanMaxAngleDeg: 25 });
        assert.match(textOverride, /angle=>25°/, 'forestReportToText honors explicit autoSettings override');

        // (3) sizingPreset: 'detail' (0.8mm), modelScaleEnabled: false (factors=1), and tipContactMarginScale: 0.5 (0.46 * 0.5 = 0.23mm) took effect
        assert.equal(plan.analytics.sizingDebug?.sizeFactor, 1, 'modelScaleEnabled: false pinned sizeFactor to 1');
        assert.equal(plan.analytics.sizingDebug?.loadFactor, 1, 'modelScaleEnabled: false pinned loadFactor to 1');
        const placedTrunks = Object.values(plan.support.trunks).filter((t) => t.modelId === 'model-override');
        assert.ok(placedTrunks.length > 0, 'placed at least one trunk');
        for (const trunk of placedTrunks) {
            assert.equal(trunk.segments[0].diameter, SIZING_BANDS.detail.shaftDiameterMm,
                'trunk shaft uses overridden detail band (0.8mm) with modelScaleEnabled=false');
            const tipDia = trunk.contactCone?.profile?.contactDiameterMm ?? 0;
            // Note: syncContactConeDiameters raises contact to 30% of shaft (0.8 * 0.3 = 0.24mm), whereas uncapped anchor/structure would be >= 0.30-0.42mm.
            // Wait: let's also check candidate tip cap before sync on a 0.50mm rib with structure preset (0.50 * 0.5 = 0.25mm < 0.30mm) or check sizingDebug!
            assert.ok(tipDia <= 0.26, `tip contact reflects detail band + 0.5 margin cap (got ${tipDia})`);
        }

        // Direct check that tipContactMarginScale: 0.5 caps candidate tips below 0.95 margin scale on a 0.56mm rib under structure band:
        // On a 0.56mm rib with anchor band (shaft 1.4mm, tipContact 0.40mm -> 30% floor 0.42mm):
        // With margin 0.95 -> 0.56 * 0.95 = 0.532 >= 0.40 (uncapped -> synced to 0.42mm);
        // With margin 0.5 -> 0.56 * 0.5 = 0.28mm (< 0.40mm, capped!). And sizingDebugSample / candidate pre-sync uses capped tip!
        const rib60Geo = new THREE.BoxGeometry(30, 0.60, 2).translate(0, 0, 16);
        rib60Geo.computeVertexNormals();
        accelerateGeometry(rib60Geo);
        const rib60Mesh = new THREE.Mesh(rib60Geo, new THREE.MeshBasicMaterial());
        rib60Mesh.updateMatrixWorld(true);
        const island60: DetectedIsland = {
            id: 'rib60',
            source: 'voxel',
            contact: new THREE.Vector3(0, 0, 15),
            baseZ: 15,
            areaMm2: 4,
            surfaceNormal: { x: 0, y: 0, z: -1 },
        };
        const planTightScaled = computeAutoSupportPlan(
            [island60],
            'm-tight-s',
            { sizingBand: { ...SIZING_BANDS.structure }, sizeScale: 0.75, modelScaleEnabled: false, tipContactMarginScale: 0.4, debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            undefined,
            rib60Mesh,
        );
        const planWideScaled = computeAutoSupportPlan(
            [island60],
            'm-wide-s',
            { sizingBand: { ...SIZING_BANDS.structure }, sizeScale: 0.75, modelScaleEnabled: false, tipContactMarginScale: 0.95, debugSkipAutoBracing: true, stabilizationEnabled: false, minimaReinforcementEnabled: false },
            undefined,
            rib60Mesh,
        );
        const tightTip = Object.values(planTightScaled!.support.trunks)[0]?.contactCone?.profile?.contactDiameterMm ?? 0;
        const wideTip = Object.values(planWideScaled!.support.trunks)[0]?.contactCone?.profile?.contactDiameterMm ?? 0;
        assert.ok(tightTip < wideTip, `overridden tipContactMarginScale=0.4 (${tightTip}) caps tighter than 0.95 (${wideTip})`);
    } finally {
        updateAutoSupportSettings({ ...prevAuto });
    }
});

test('reinforcementRingRadiusMm default matches INITIAL_ISLAND_RING_RADIUS_MM (1.25 mm) and effectiveOverhangSelfSupportAngleDeg honors category override', () => {
    assert.equal(
        AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingRadiusMm.defaultValue,
        1.25,
        'reinforcement ring radius UI/constraint default must match INITIAL_ISLAND_RING_RADIUS_MM (1.25 mm)',
    );
    const effectiveAngle = (autoSupportSettingsMod as Record<string, any>).effectiveOverhangSelfSupportAngleDeg;
    assert.equal(typeof effectiveAngle, 'function', 'effectiveOverhangSelfSupportAngleDeg exported');
    const defaults = createDefaultAutoSupportSettings();
    assert.equal(effectiveAngle(defaults), 45);
    assert.equal(
        effectiveAngle({
            ...defaults,
            overhangSelfSupportAngleDeg: 45,
            categoryPresets: { overhang: { overhangSelfSupportAngleDeg: 30 } },
        }),
        30,
    );
});

test('computeAutoSupportPlan preserves exact default output for empty categoryPresets and propagates category sizing, density, and angle overrides end-to-end', () => {
    initializeBVH();
    const plateGeo = new THREE.BoxGeometry(36, 20, 0.5).translate(0, 0, 10.25);
    plateGeo.computeVertexNormals();
    accelerateGeometry(plateGeo);
    const plateMesh = new THREE.Mesh(plateGeo, new THREE.MeshBasicMaterial());
    plateMesh.updateMatrixWorld(true);

    // Build overhang voxel footprint spanning x in [2, 16], y in [-7, 7] (14 x 14 = 196 mm²).
    const ovPts: { x: number; y: number; z: number }[] = [];
    for (let x = 2; x <= 16; x += 0.5) {
        for (let y = -7; y <= 7; y += 0.5) {
            ovPts.push({ x, y, z: 10 });
        }
    }

    // Two nearby voxel islands on the left (-12, 0) and (-10.2, 0) so the second fans onto the first as a hosted leaf,
    // plus the 196 mm² overhang ceiling on the right.
    const mixedIslands: DetectedIsland[] = [
        {
            id: 'isl-host',
            source: 'voxel',
            contact: new THREE.Vector3(-12, 0, 10),
            baseZ: 10,
            areaMm2: 1.5,
            surfaceNormal: { x: 0, y: 0, z: -1 },
        },
        {
            id: 'isl-leaf',
            source: 'voxel',
            contact: new THREE.Vector3(-10.2, 0, 10),
            baseZ: 10,
            areaMm2: 1.2,
            surfaceNormal: { x: 0, y: 0, z: -1 },
        },
        {
            id: 'ov-ceiling',
            source: 'overhang',
            contact: new THREE.Vector3(9, 0, 10),
            baseZ: 10,
            areaMm2: 196,
            overhangAngleDeg: 0,
            surfaceNormal: { x: 0, y: 0, z: -1 },
            contactVoxels: footprintFromPoints(ovPts),
        },
    ];

    const thickIslandPreset = createPreset('Thick Island Category');
    thickIslandPreset.settings.shaft.diameterMm = 1.4;
    thickIslandPreset.settings.tip.contactDiameterMm = 0.44;
    thickIslandPreset.settings.tip.penetrationMm = 0.2;
    thickIslandPreset.settings.roots.diameterMm = 2.4;

    const thinOverhangPreset = createPreset('Thin Overhang Category');
    thinOverhangPreset.settings.shaft.diameterMm = 0.5;
    thinOverhangPreset.settings.tip.contactDiameterMm = 0.26;
    thinOverhangPreset.settings.tip.penetrationMm = 0.15;
    thinOverhangPreset.settings.roots.diameterMm = 1.3;

    try {
        const baseOverrides = {
            modelScaleEnabled: false,
            debugSkipAutoBracing: true,
            stabilizationEnabled: false,
            minimaReinforcementEnabled: false,
            supportAllIslands: true,
        };

        // 1. Exact default invariance when categoryPresets is {}
        const planImplicit = computeAutoSupportPlan(mixedIslands, 'm-default', baseOverrides, undefined, plateMesh);
        const planExplicitEmpty = computeAutoSupportPlan(
            mixedIslands,
            'm-default',
            { ...baseOverrides, categoryPresets: {} },
            undefined,
            plateMesh,
        );
        assert.ok(planImplicit && planExplicitEmpty);
        assert.equal(
            Object.keys(planExplicitEmpty.support.trunks).length,
            Object.keys(planImplicit.support.trunks).length,
        );
        assert.equal(
            Object.keys(planExplicitEmpty.support.leaves).length,
            Object.keys(planImplicit.support.leaves).length,
        );
        assert.equal(
            Object.keys(planExplicitEmpty.support.branches).length,
            Object.keys(planImplicit.support.branches).length,
        );

        // 2. Per-category sizing applies to BOTH standalone trunks AND fanned/consolidated leaves
        const planCategorized = computeAutoSupportPlan(
            mixedIslands,
            'm-cat-size',
            {
                ...baseOverrides,
                sizingBand: { ...SIZING_BANDS.structure },
                categoryPresets: {
                    island: { sizingPreset: thickIslandPreset.id },
                    overhang: { sizingPreset: thinOverhangPreset.id },
                },
            },
            undefined,
            plateMesh,
        );
        assert.ok(planCategorized);

        const trunks = Object.values(planCategorized.support.trunks).filter((t) => t.modelId === 'm-cat-size');
        const leaves = Object.values(planCategorized.support.leaves).filter((l) => l.modelId === 'm-cat-size');

        const islandTrunks = trunks.filter((t) => t.origin === 'island');
        const overhangTrunks = trunks.filter((t) => t.origin === 'overhang' || t.origin === 'standalone');
        const islandLeaves = leaves.filter((l) => l.origin === 'island');
        const overhangLeaves = leaves.filter((l) => l.origin === 'overhang');
        assert.ok(islandTrunks.length >= 1, 'placed island trunk');
        assert.ok(overhangTrunks.length >= 1, 'placed overhang trunk');
        assert.ok(islandLeaves.length >= 1, 'placed fanned island leaf');
        assert.ok(overhangLeaves.length >= 1, 'placed fanned/consolidated overhang leaf');

        for (const t of islandTrunks) {
            assert.equal(t.segments[0].diameter, 1.4, 'island trunk uses thick category shaft');
        }
        for (const t of overhangTrunks) {
            assert.ok(
                t.segments[0].diameter >= 0.5 && t.segments[0].diameter <= 0.75,
                `overhang trunk uses thin category shaft with area tail (got ${t.segments[0].diameter})`,
            );
        }
        for (const l of islandLeaves) {
            assert.ok(
                Math.abs(l.contactCone.profile.bodyDiameterMm - 1.4) < 0.02,
                `fanned island leaf body uses thick island category band (got ${l.contactCone.profile.bodyDiameterMm})`,
            );
            assert.ok(
                l.contactCone.profile.contactDiameterMm >= 0.43,
                `fanned island leaf contact uses thick island category band (got ${l.contactCone.profile.contactDiameterMm})`,
            );
            assert.equal(l.contactCone.profile.penetrationMm, 0.2, 'fanned island leaf uses island category penetration');
        }
        for (const l of overhangLeaves) {
            assert.ok(
                l.contactCone.profile.bodyDiameterMm <= 0.5 + 0.02,
                `fanned/consolidated overhang leaf body uses thin overhang category band, not global 1.0 mm shaft (got ${l.contactCone.profile.bodyDiameterMm})`,
            );
            assert.equal(l.contactCone.profile.penetrationMm, 0.15, 'fanned overhang leaf uses overhang category penetration');
        }

        // 3. Overhang category areaPerSupportMm2 survives traction optimization and surplus culling
        const countOverhangContacts = (plan: NonNullable<ReturnType<typeof computeAutoSupportPlan>>, modelId: string) => (
            Object.values(plan.support.trunks).filter((t) => t.modelId === modelId && (t.origin === 'overhang' || t.origin === 'standalone')).length
            + Object.values(plan.support.leaves).filter((l) => l.modelId === modelId && l.origin === 'overhang').length
            + Object.values(plan.support.branches).filter((b) => b.modelId === modelId && b.origin === 'overhang').length
        );
        const sparseGlobalPlan = computeAutoSupportPlan(
            [mixedIslands[2]],
            'm-ov-sparse',
            { ...baseOverrides, areaPerSupportMm2: 25 },
            undefined,
            plateMesh,
        );
        const denseCategoryPlan = computeAutoSupportPlan(
            [mixedIslands[2]],
            'm-ov-dense',
            {
                ...baseOverrides,
                areaPerSupportMm2: 25,
                categoryPresets: { overhang: { areaPerSupportMm2: 4 } },
            },
            undefined,
            plateMesh,
        );
        assert.ok(sparseGlobalPlan && denseCategoryPlan);
        const sparseContacts = countOverhangContacts(sparseGlobalPlan, 'm-ov-sparse');
        const denseContacts = countOverhangContacts(denseCategoryPlan, 'm-ov-dense');
        assert.ok(
            denseContacts > sparseContacts,
            `dense overhang category override (4 mm² -> ${denseContacts}) must place more contacts than global 25 mm² (${sparseContacts})`,
        );
        const sparseTraction = sparseGlobalPlan.analytics.forestReport?.diagnostics?.tractionOptimization;
        const denseTraction = denseCategoryPlan.analytics.forestReport?.diagnostics?.tractionOptimization;
        assert.ok(sparseTraction && denseTraction, 'traction diagnostics recorded');
        assert.equal(sparseTraction.pruned, 0, 'sparse global contacts must not be pruned');
        assert.equal(denseTraction.pruned, 0, 'dense category contacts must not be pruned');
        assert.ok(
            denseTraction.added < sparseTraction.added,
            `dense overhang category layout needs fewer traction top-ups (${denseTraction.added} vs ${sparseTraction.added})`,
        );

        // 4. Overhang category overhangSelfSupportAngleDeg filters steeper overhangs in computeAutoSupportPlan
        const slopedOverhang: DetectedIsland = {
            id: 'ov-38deg',
            source: 'overhang',
            contact: new THREE.Vector3(0, 0, 10),
            baseZ: 10,
            areaMm2: 12,
            overhangAngleDeg: 38,
            surfaceNormal: { x: 0.6157, y: 0, z: -0.788 },
        };
        const default45Plan = computeAutoSupportPlan(
            [slopedOverhang],
            'm-angle-45',
            { ...baseOverrides, overhangSelfSupportAngleDeg: 45 },
            undefined,
            plateMesh,
        );
        const tighter30Plan = computeAutoSupportPlan(
            [slopedOverhang],
            'm-angle-30',
            {
                ...baseOverrides,
                overhangSelfSupportAngleDeg: 45,
                categoryPresets: { overhang: { overhangSelfSupportAngleDeg: 30 } },
            },
            undefined,
            plateMesh,
        );
        assert.ok(default45Plan && tighter30Plan);
        assert.ok(countOverhangContacts(default45Plan, 'm-angle-45') >= 1, '38° overhang supported under global 45° threshold');
        assert.equal(countOverhangContacts(tighter30Plan, 'm-angle-30'), 0, '38° overhang self-supporting under 30° category override');
    } finally {
        deletePreset(thickIslandPreset.id);
        deletePreset(thinOverhangPreset.id);
    }
});

test('sizingBounds defaults to empty and normalizes per field with min <= max', () => {
    const defaults = createDefaultAutoSupportSettings();
    assert.deepEqual(defaults.sizingBounds, {}, 'no bounds by default');
    assert.equal(normalizeAutoSupportSettings({}).sizingBounds && Object.keys(normalizeAutoSupportSettings({}).sizingBounds).length, 0);

    const normalized = normalizeAutoSupportSettings({
        sizingBounds: {
            minShaftDiameterMm: 0.8,
            maxTipContactDiameterMm: 0.5,
            minTipContactDiameterMm: Number.NaN,
            maxShaftDiameterMm: 9,
        },
    });
    assert.equal(normalized.sizingBounds.minShaftDiameterMm, 0.8);
    assert.equal(normalized.sizingBounds.maxTipContactDiameterMm, 0.5);
    assert.equal(normalized.sizingBounds.minTipContactDiameterMm, undefined, 'invalid fields drop');
    assert.equal(
        normalized.sizingBounds.maxShaftDiameterMm,
        SIZING_BOUNDS_CONSTRAINTS.maxShaftDiameterMm.max,
        'out-of-range max clamps to the constraint ceiling',
    );

    // An inverted pair keeps the minimum and lifts the maximum to match it.
    const inverted = normalizeSizingBounds({ minShaftDiameterMm: 3.0, maxShaftDiameterMm: 0.4 });
    assert.deepEqual(inverted, { minShaftDiameterMm: 3.0, maxShaftDiameterMm: 3.0 });
    const invertedTip = normalizeSizingBounds({ minTipContactDiameterMm: 1.5, maxTipContactDiameterMm: 0.26 });
    assert.deepEqual(invertedTip, { minTipContactDiameterMm: 1.5, maxTipContactDiameterMm: 1.5 });
    assert.equal(normalizeSizingBounds({ minShaftDiameterMm: Number.NaN }), undefined, 'no valid fields returns undefined');
    assert.equal(normalizeSizingBounds(null), undefined);
});

test('sizingBounds deep-merge globally and per category, and clear with an empty object', () => {
    const current = createDefaultAutoSupportSettings();
    const patched = applyAutoSupportSettingsPatch(current, {
        sizingBounds: { minShaftDiameterMm: 0.7, maxTipContactDiameterMm: 0.7 },
        categoryPresets: {
            overhang: { sizingBounds: { minTipContactDiameterMm: 0.3 } },
            island: { sizingBounds: { maxShaftDiameterMm: 1.1 } },
        },
    });
    assert.deepEqual(patched.sizingBounds, { minShaftDiameterMm: 0.7, maxTipContactDiameterMm: 0.7 });

    const patchedAgain = applyAutoSupportSettingsPatch(patched, {
        sizingBounds: { maxShaftDiameterMm: 1.5 },
        categoryPresets: {
            overhang: { sizingBounds: { maxTipContactDiameterMm: 0.8 } },
        },
    });
    assert.deepEqual(patchedAgain.sizingBounds, {
        minShaftDiameterMm: 0.7,
        maxTipContactDiameterMm: 0.7,
        maxShaftDiameterMm: 1.5,
    }, 'global patch merges into existing bounds');
    assert.deepEqual(patchedAgain.categoryPresets.overhang?.sizingBounds, {
        minTipContactDiameterMm: 0.3,
        maxTipContactDiameterMm: 0.8,
    }, 'category patch merges into existing category bounds');
    assert.deepEqual(patchedAgain.categoryPresets.island?.sizingBounds, { maxShaftDiameterMm: 1.1 }, 'other categories untouched');

    const clearedGlobal = applyAutoSupportSettingsPatch(patchedAgain, { sizingBounds: {} });
    assert.deepEqual(clearedGlobal.sizingBounds, {}, 'empty global patch clears bounds');
    const clearedCategory = applyAutoSupportSettingsPatch(patchedAgain, {
        categoryPresets: { overhang: { sizingBounds: {} } },
    });
    assert.equal(clearedCategory.categoryPresets.overhang?.sizingBounds, undefined, 'empty category patch clears category bounds');
});

test('category sizingBounds normalize and stay isolated from the global block in settingsForSizingCategory', () => {
    const normalized = normalizeAutoSupportSettings({
        sizingBounds: { minShaftDiameterMm: 0.65 },
        categoryPresets: {
            overhang: {
                sizingBounds: { minShaftDiameterMm: 0.9, maxTipContactDiameterMm: 0.6 },
                overhangSelfSupportAngleDeg: 30,
            },
        },
    });
    assert.deepEqual(normalized.sizingBounds, { minShaftDiameterMm: 0.65 });
    assert.deepEqual(normalized.categoryPresets.overhang?.sizingBounds, {
        minShaftDiameterMm: 0.9,
        maxTipContactDiameterMm: 0.6,
    });

    const density = settingsForSizingCategory('overhang', normalized);
    assert.deepEqual(density.sizingBounds, { minShaftDiameterMm: 0.65 }, 'category bounds do not overwrite global bounds');
    assert.equal(density.overhangSelfSupportAngleDeg, 30, 'density override still applies');
    assert.deepEqual(
        density.categoryPresets.overhang?.sizingBounds,
        { minShaftDiameterMm: 0.9, maxTipContactDiameterMm: 0.6 },
        'category bounds survive on the categoryPresets record',
    );
});
