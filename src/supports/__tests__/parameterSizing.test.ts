import assert from 'node:assert/strict';
import test from 'node:test';

import * as THREE from 'three';
import { initializeBVH, accelerateGeometry } from '../../utils/bvh';
import {
    sizeParameters,
    presetForArea,
    activeSizingBand,
    modelSizingFactors,
    resolvedSizingBandsForRun,
    setResolvedSizingBands,
    HEIGHT_REFERENCE_MM,
    STRUCTURE_SHAFT_HEADROOM_MM,
    estimateHostCount,
} from '../autoSupport/parameterSizing';
import { computeAutoSupportPlan } from '../autoSupport/autoPlace';
import type { ModelSizingContext } from '../autoSupport/parameterSizing';
import { setSettings, getSettings, updateAutoSupportSettings } from '../Settings/state';
import { createPreset, deletePreset, getPresetById } from '../Settings/presets';
import { createDefaultSettings } from '../Settings/types';
import type { CandidatePoint } from '../autoSupport/types';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import { AUTO_SUPPORT_CONSTRAINTS, createDefaultAutoSupportSettings, SIZING_BANDS } from '../autoSupport/settings';
import type { AutoSupportSettings, SizingBand } from '../autoSupport/settings';

function makeCandidate(over: Partial<CandidatePoint> = {}): CandidatePoint {
    return {
        id: 'c',
        tipPos: { x: 0, y: 0, z: 10 },
        tipNormal: { x: 0, y: 0, z: -1 },
        modelId: 'm',
        source: 'voxel',
        islandAreaMm2: 0.1,
        zHeight: 10,
        priority: 0,
        ...over,
    };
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

function withBand<T>(band: SizingBand, fn: () => T): T {
    const prevAutoSupport = getSettings().autoSupport;
    updateAutoSupportSettings({ sizingBand: { ...band } });
    try {
        return fn();
    } finally {
        updateAutoSupportSettings({ ...prevAutoSupport });
    }
}

/** Apply one `autoSupport` patch for the duration of a case, restoring after. */
function withAutoSupport<T>(patch: Partial<AutoSupportSettings>, fn: () => T): T {
    const prev = getSettings().autoSupport;
    updateAutoSupportSettings(patch);
    try {
        return fn();
    } finally {
        updateAutoSupportSettings({ ...prev });
    }
}

test('presetForArea maps the empirical bands', () => {
    assert.equal(presetForArea(0.1), 'detail');
    assert.equal(presetForArea(0.15), 'detail');
    assert.equal(presetForArea(0.3), 'structure');
    assert.equal(presetForArea(0.5), 'structure');
    assert.equal(presetForArea(1), 'anchor');
    assert.equal(presetForArea(8), 'anchor');
});

test('density-grid cell sits FLAT at the active band', () => {
    withTier('anchor', () => {
        const s = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }));
        assert.equal(s.shaftDiameterMm, 1.4, 'a cell reads exactly the tier band — not the cell area');
        assert.equal(s.rootsDiameterMm, 2.3);
        // With the 20%-of-shaft floor (1.4 * 0.2 = 0.28 <= 0.40), flat ceiling reads the true anchor band contact.
        assert.ok(Math.abs(s.tipContactDiameterMm! - 0.4) < 1e-9,
            `flat ceiling contact reads true anchor band (${s.tipContactDiameterMm})`);
    });
});

test('the band follows the hardcoded factory bands (detail < structure < anchor)', () => {
    // The regression: the old area-derived curve sized a light 16 mm² cell
    // THICKER than a heavy 5 mm² cell. The band must come from the block.
    const shaftAt = (tier: string) => withTier(tier, () => (
        sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 })).shaftDiameterMm!
    ));
    assert.equal(shaftAt('detail'), 0.8, 'the factory detail preset');
    assert.equal(shaftAt('structure'), 1.0, 'the factory structure preset');
    assert.equal(shaftAt('anchor'), 1.4, 'the factory anchor preset');
});

test('a custom band sizes the run (the band is the block, not a tier lookup)', () => {
    // A band no factory preset ships. Nothing in the engine may fall back to a
    // tier's numbers, so the same candidate has to size from these seven.
    const thinBand: SizingBand = {
        ...SIZING_BANDS.structure,
        shaftDiameterMm: 0.45,
        tipContactDiameterMm: 0.12,
        rootDiameterMm: 1.2,
    };
    const fatBand: SizingBand = {
        ...SIZING_BANDS.structure,
        shaftDiameterMm: 1.8,
        tipContactDiameterMm: 0.7,
        rootDiameterMm: 2.6,
    };
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 10 });
    const at = (band: SizingBand) => withBand(band, () => sizeParameters(candidate)!);

    const defaulted = withTier('structure', () => sizeParameters(candidate)!);
    const thin = at(thinBand);
    const fat = at(fatBand);

    assert.equal(thin.shaftDiameterMm, 0.45, "the shaft is the block's own number");
    assert.equal(thin.rootsDiameterMm, 1.2, 'the pad too');
    // A 0.45 mm shaft's 30% floor would be 0.135, and the band's own contact
    // 0.12 — both below the 0.26 mm minimum a run may print, which binds here.
    assert.ok(Math.abs(thin.tipContactDiameterMm! - 0.26) < 1e-9,
        `tip floors at the 0.26 mm minimum on a thin custom shaft (${thin.tipContactDiameterMm})`);

    assert.ok(thin.shaftDiameterMm! < defaulted.shaftDiameterMm!, 'a smaller band sizes thinner');
    assert.ok(thin.tipContactDiameterMm! < defaulted.tipContactDiameterMm!, 'and with a smaller tip');
    assert.ok(fat.shaftDiameterMm! > defaulted.shaftDiameterMm!, 'a larger band sizes thicker');
    assert.equal(fat.tipContactDiameterMm, 0.7, 'a tip band above the 30% floor is taken as written');
    assert.ok(fat.rootsDiameterMm! > defaulted.rootsDiameterMm!, 'and the pad with it');
});

test('sizing ignores the global shaft/tip bands (trunk presets are manual-only)', () => {
    // Selecting a thin manual preset must not thin the next auto run.
    const prev = getSettings();
    const defaults = createDefaultSettings();
    setSettings({
        ...defaults,
        shaft: { ...defaults.shaft, diameterMm: 0.5 },
        tip: { ...defaults.tip, contactDiameterMm: 0.1 },
    });
    try {
        const s = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }));
        assert.equal(s.shaftDiameterMm, activeSizingBand().shaftDiameterMm,
            'sizing reads the auto-support band, not the global preset');
    } finally {
        setSettings(prev);
    }
});

test('shafts never go below the active band', () => {
    const s = sizeParameters(makeCandidate({ islandAreaMm2: 0.001, zHeight: 10 }));
    assert.equal(s.shaftDiameterMm, activeSizingBand().shaftDiameterMm, 'floor = the active (default) band');
});

test('big islands extend beyond the band on the log tail', () => {
    const shaftAt = (areaMm2: number) => sizeParameters(makeCandidate({ islandAreaMm2: areaMm2, zHeight: 10 })).shaftDiameterMm!;
    assert.ok(shaftAt(100) > 1.0, `100 mm² island is thicker than the band (${shaftAt(100)})`);
    assert.ok(Math.abs(shaftAt(100) - 1.152) < 0.01, `100 mm² → ~1.152 (${shaftAt(100)})`);
    // The halved slope keeps the tail below the anchor girth at realistic sizes:
    // 0.06·ln(area/8) crosses ×1.25 only beyond ~516 mm².
    assert.ok(shaftAt(100) < 1.25, 'tail stays under the anchor girth at 100 mm²');
    assert.ok(shaftAt(10000) <= 2.0, 'tail caps at 2.0');
});

test('taller supports are thicker, floored at the band and capped', () => {
    const band = activeSizingBand().shaftDiameterMm;
    const at = (zHeight: number) => sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight })).shaftDiameterMm!;
    // At or below the reference the support is exactly at its band — a short
    // support is never thinned by the height term.
    assert.equal(at(10), band, 'below the height reference: band');
    assert.equal(at(HEIGHT_REFERENCE_MM), band, 'at the height reference: band');
    assert.ok(at(90) > at(40), 'longer → thicker');
    assert.ok(at(90) <= band * AUTO_SUPPORT_CONSTRAINTS.heightFactorCap.defaultValue + 1e-9, 'height cap holds');
    assert.equal(at(90), at(400), 'saturates at the cap');
});

test('a bigger print gets thicker trunks than a small one', () => {
    const ctx = (modelSizeMm: number): ModelSizingContext => ({
        modelVolumeMm3: 27000, totalCandidates: 100, modelSizeMm,
    });
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 40 });
    const mini = sizeParameters(candidate, 1, ctx(40))!;
    const mid = sizeParameters(candidate, 1, ctx(150))!;
    const large = sizeParameters(candidate, 1, ctx(400))!;
    assert.deepEqual(mini, sizeParameters(candidate), 'a mini is the band, exactly');
    assert.ok(mid.shaftDiameterMm! > mini.shaftDiameterMm!, 'mid-size model is thicker');
    // The curve stops at the structure band + headroom; a larger model past
    // that point is not a fatter pole, it is more bracing (stress loop).
    assert.equal(large.shaftDiameterMm, mid.shaftDiameterMm, 'structure curve saturates at the headroom cap');
    assert.ok(large.shaftDiameterMm! <= activeSizingBand().shaftDiameterMm + STRUCTURE_SHAFT_HEADROOM_MM + 1e-9,
        'the structure shaft cap holds');
    assert.ok(large.rootsDiameterMm! > mini.rootsDiameterMm!, 'the pad scales with the trunk');
    assert.equal(large.tipContactDiameterMm, mini.tipContactDiameterMm, 'the tip stays at the band contact instead of riding the shaft');
});

test('a heavy share per support thickens, an easy one does not', () => {
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 10 });
    const share = (totalCandidates: number) => sizeParameters(candidate, 1, {
        modelVolumeMm3: 400000, totalCandidates, modelSizeMm: 60,
    })!;
    // 440 g over 4000 supports = 0.11 g each: below the reference, at band.
    assert.equal(share(4000).shaftDiameterMm, sizeParameters(candidate).shaftDiameterMm, 'easy share: band');
    assert.ok(share(400).shaftDiameterMm! > share(4000).shaftDiameterMm!, 'more mass each → thicker');
    assert.ok(share(20).shaftDiameterMm! <= 1.0 * AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.defaultValue + 1e-9, 'share cap holds');
});

test('sizing without a model context is exactly the band', () => {
    // Short support, no context: no height term, no model terms.
    const s = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }));
    assert.equal(s.shaftDiameterMm, activeSizingBand().shaftDiameterMm,
        'no context = no model factors: manual paths and existing callers are untouched');
    assert.equal(s.rootsDiameterMm, activeSizingBand().rootDiameterMm, 'roots too');
});

test('tip contact stays at band × angle without being inflated by shaft diameter', () => {
    const heavyShaftBand: SizingBand = {
        ...SIZING_BANDS.structure,
        shaftDiameterMm: 1.6,
        tipContactDiameterMm: 0.28,
    };
    withBand(heavyShaftBand, () => {
        const flat = sizeParameters(makeCandidate({ islandAreaMm2: 8, tipNormal: { x: 0, y: 0, z: -1 } }))!;
        const slope = sizeParameters(makeCandidate({
            islandAreaMm2: 8,
            tipNormal: { x: 0, y: -0.5, z: -0.866 }, // 30° from straight-down
        }))!;
        assert.ok(Math.abs(flat.tipContactDiameterMm! - 0.28) < 1e-9,
            `flat contact stays at band tip (${flat.tipContactDiameterMm})`);
        assert.ok(Math.abs(slope.tipContactDiameterMm! - 0.265) < 1e-9,
            `slope contact scales by angle down to the printable floor (${slope.tipContactDiameterMm})`);
    });
});

test('size scale multiplies the bands', () => {
    const base = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }))!;
    const scaled = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }), 1.5)!;
    assert.ok(Math.abs(scaled.shaftDiameterMm! - base.shaftDiameterMm! * 1.5) < 1e-9, 'shaft scales');
    assert.ok(Math.abs(scaled.rootsDiameterMm! - base.rootsDiameterMm! * 1.5) < 1e-9, 'roots scale');
});

test('sizing is deterministic', () => {
    const a = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 25, tipNormal: { x: 0.2, y: 0.3, z: -0.93 } }));
    const b = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 25, tipNormal: { x: 0.2, y: 0.3, z: -0.93 } }));
    assert.deepEqual(a, b);
});

test('per-point tip override stays inside the auto-scale bounds', () => {
    const low = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10, tipDiameterMm: 0.1 }));
    assert.equal(low.tipContactDiameterMm, 0.26, 'explicit tip cannot drop under the floor');
    const high = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10, tipDiameterMm: 2.0 }));
    assert.equal(high.tipContactDiameterMm, 0.9, 'explicit tip cannot exceed the auto ceiling');
    const mid = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10, tipDiameterMm: 0.4 }));
    assert.equal(mid.tipContactDiameterMm, 0.4, 'explicit tip between bounds wins over the band');
    const stressed = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10, tipDiameterMm: 0.85 }));
    assert.equal(stressed.tipContactDiameterMm, 0.85, 'a stress-reinforced tip can grow past the old 0.75 cap');
    assert.equal(mid.tipBodyDiameterMm, mid.shaftDiameterMm, 'shaft untouched by the tip override');
});

test('absent override keeps band × angle', () => {
    const s = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }));
    assert.ok(s.tipContactDiameterMm! <= activeSizingBand().tipContactDiameterMm + 1e-9, 'band tip is not inflated by shaft');
});

// ---------------------------------------------------------------------------
// The advanced-calibration keys are READ, not decorative: each test below
// changes exactly one `autoSupport` setting and shows the sized geometry move.
// ---------------------------------------------------------------------------

test('modelSizeFactorCap bounds the size factor', () => {
    // Big model, no load share, height at band: the only live factor is size,
    // which the default cap 1.45 pins; at cap 1.0 it collapses to the band.
    const ctx: ModelSizingContext = { modelVolumeMm3: 27000, totalCandidates: 100, modelSizeMm: 400 };
    const candidate = makeCandidate({ islandAreaMm2: 0.001, zHeight: 10 });
    const band = activeSizingBand().shaftDiameterMm;

    assert.equal(modelSizingFactors(ctx).sizeFactor, AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap.defaultValue,
        'default cap 1.45 is the size factor');
    const defaulted = sizeParameters(candidate, 1, ctx)!;
    // The factor is 1.45 but the structure shaft curve stops at band+0.4;
    // the cap is still visible on the factor and on a larger band.
    assert.equal(defaulted.shaftDiameterMm, band + STRUCTURE_SHAFT_HEADROOM_MM,
        'structure curve caps at band + headroom');

    const capped = withAutoSupport({ modelSizeFactorCap: 1.0 }, () => sizeParameters(candidate, 1, ctx)!);
    assert.equal(capped.shaftDiameterMm, band, 'cap 1.0 removes the size factor entirely');
    assert.ok(capped.shaftDiameterMm! < defaulted.shaftDiameterMm!, 'lowering the cap thins the trunk');
});

test('modelLoadFactorCap bounds the load factor', () => {
    // Model at the size reference (size factor ×1) but a heavy load share:
    // the default cap 1.3 pins the load factor; at cap 1.0 it collapses.
    const ctx: ModelSizingContext = { modelVolumeMm3: 400000, totalCandidates: 20, modelSizeMm: 60 };
    const candidate = makeCandidate({ islandAreaMm2: 0.001, zHeight: 10 });
    const band = activeSizingBand().shaftDiameterMm;

    const defaulted = sizeParameters(candidate, 1, ctx)!;
    assert.ok(Math.abs(defaulted.shaftDiameterMm! - band * AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.defaultValue) < 1e-9,
        'default cap 1.3 is the sized load factor');

    const capped = withAutoSupport({ modelLoadFactorCap: 1.0 }, () => sizeParameters(candidate, 1, ctx)!);
    assert.equal(capped.shaftDiameterMm, band, 'cap 1.0 removes the load factor entirely');
    assert.ok(capped.shaftDiameterMm! < defaulted.shaftDiameterMm!, 'lowering the cap thins the trunk');
});

test('heightFactorCap bounds the height factor', () => {
    // A tall support saturates the height term; cap 1.0 pins it to the band.
    const candidate = makeCandidate({ islandAreaMm2: 0.001, zHeight: 400 });
    const band = activeSizingBand().shaftDiameterMm;

    const defaulted = sizeParameters(candidate)!;
    assert.equal(defaulted.shaftDiameterMm, band + STRUCTURE_SHAFT_HEADROOM_MM,
        'the structure headroom caps the saturated height factor');

    const capped = withAutoSupport({ heightFactorCap: 1.0 }, () => sizeParameters(candidate)!);
    assert.equal(capped.shaftDiameterMm, band, 'cap 1.0 removes the height factor entirely');
    assert.ok(capped.shaftDiameterMm! < defaulted.shaftDiameterMm!, 'lowering the cap thins the trunk');
});

test('modelScaleEnabled off pins every model factor to ×1', () => {
    // Every input is past its reference, so an enabled run would scale both
    // the trunk (size × load) and the pad, and thicken on height.
    const ctx: ModelSizingContext = { modelVolumeMm3: 400000, totalCandidates: 20, modelSizeMm: 400 };
    const candidate = makeCandidate({ islandAreaMm2: 0.001, zHeight: 400 });
    const band = activeSizingBand();

    const enabled = sizeParameters(candidate, 1, ctx)!;
    assert.ok(enabled.shaftDiameterMm! > band.shaftDiameterMm, 'enabled run scales past the band');
    assert.ok(enabled.rootsDiameterMm! > band.rootDiameterMm, 'enabled run scales the pad');

    const disabled = withAutoSupport({ modelScaleEnabled: false }, () => sizeParameters(candidate, 1, ctx)!);
    assert.equal(disabled.shaftDiameterMm, band.shaftDiameterMm, 'off = height × size × load all ×1');
    assert.equal(disabled.rootsDiameterMm, band.rootDiameterMm, 'off leaves the pad at band too');
});

test('a run naming a custom Support Studio preset sizes with its numbers, not the fallback', () => {
    // The shape of a worker run: the main thread can reach the preset table and
    // resolves every band the run may name; the worker has no storage at all, so
    // the id resolves to nothing there. The handed band has to win.
    const custom: SizingBand = {
        ...SIZING_BANDS.structure,
        shaftDiameterMm: 0.45,
        tipContactDiameterMm: 0.12,
        rootDiameterMm: 1.2,
    };
    const handed = resolvedSizingBandsForRun();
    assert.ok(handed.detail && handed.structure && handed.anchor);

    withBand(custom, () => {
        assert.equal(activeSizingBand().shaftDiameterMm, 0.45, 'self-contained band shaft');
        const sized = sizeParameters(makeCandidate({ islandAreaMm2: 8, zHeight: 10 }))!;
        assert.equal(sized.shaftDiameterMm, 0.45, 'the run sizes with the self-contained band');
        assert.equal(sized.rootsDiameterMm, 1.2, 'and its roots');
        assert.ok(Math.abs(sized.tipContactDiameterMm! - 0.26) < 1e-9,
            `and its tip, floored at the 0.26 mm minimum (${sized.tipContactDiameterMm})`);
    });
});

test('the run factors stay individually capped and the shaft curve stops at the headroom', () => {
    const band = activeSizingBand().shaftDiameterMm;
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 100 });
    // Large part (size cap 1.45), heavy share (load cap 1.3) and a tall
    // support (height cap 1.35): 2.54 if multiplied freely; band + headroom caps it.
    const ctx: ModelSizingContext = { modelVolumeMm3: 400000, totalCandidates: 20, modelSizeMm: 400 };
    // Each run-level factor keeps its own cap; the shaft curve then stops at
    // band + headroom, so the product can never club a structure pole.
    const factors = modelSizingFactors(ctx);
    assert.ok(factors.sizeFactor <= AUTO_SUPPORT_CONSTRAINTS.modelSizeFactorCap.defaultValue + 1e-9, 'size factor capped');
    assert.ok(factors.loadFactor <= AUTO_SUPPORT_CONSTRAINTS.modelLoadFactorCap.defaultValue + 1e-9, 'load factor capped');
    const sized = sizeParameters(candidate, 1, ctx)!;
    assert.ok(sized.shaftDiameterMm! <= band + STRUCTURE_SHAFT_HEADROOM_MM + 1e-9,
        `structure shaft cap (got ${sized.shaftDiameterMm})`);
    assert.ok(sized.shaftDiameterMm! > band * 1.2, 'and the scaled end still grows');
});

test('the structure headroom caps tall/large trunks, and sizeScale is the explicit escape', () => {
    const ctx: ModelSizingContext = { modelVolumeMm3: 400000, totalCandidates: 20, modelSizeMm: 400 };
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 100 });
    const band = activeSizingBand().shaftDiameterMm;

    const sized = sizeParameters(candidate, 1, ctx)!;
    assert.equal(sized.shaftDiameterMm, band + STRUCTURE_SHAFT_HEADROOM_MM,
        'the height/load curve cannot club a structure trunk past band + headroom');

    const explicit = sizeParameters(candidate, 1.2, ctx)!;
    assert.ok(explicit.shaftDiameterMm! > sized.shaftDiameterMm!, 'sizeScale is an instruction, not a curve');
    assert.ok(explicit.shaftDiameterMm! <= 2.0, 'but still bounded by the absolute shaft ceiling');
});

test('the anchor band keeps the full shaft ceiling (its job is anchoring)', () => {
    const ctx: ModelSizingContext = { modelVolumeMm3: 400000, totalCandidates: 20, modelSizeMm: 400 };
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 100 });
    withTier('anchor', () => {
        const sized = sizeParameters(candidate, 1, ctx)!;
        assert.ok(sized.shaftDiameterMm! > SIZING_BANDS.structure.shaftDiameterMm + STRUCTURE_SHAFT_HEADROOM_MM,
            'anchor can grow past the structure headroom');
        assert.ok(sized.shaftDiameterMm! <= 2.0, 'but not past the absolute ceiling');
    });
});

test('sizeParameters honors sizeScale in slot 2 and customAutoSettings in slot 4 without mutating global store', () => {
    const storeBefore = structuredClone(getSettings().autoSupport);
    const ctx: ModelSizingContext = { modelVolumeMm3: 400000, totalCandidates: 20, modelSizeMm: 400 };
    const candidate = makeCandidate({ islandAreaMm2: 8, zHeight: 100 });

    const customDetailOff: AutoSupportSettings = {
        ...createDefaultAutoSupportSettings(),
        sizingBand: { ...SIZING_BANDS.detail },
        modelScaleEnabled: false,
    };

    const sized = sizeParameters(candidate, 1.25, ctx, customDetailOff);
    // Detail shaft is 0.8mm; modelScaleEnabled=false pins model/height factors to 1; sizeScale=1.25 -> 1.0mm
    assert.equal(sized.shaftDiameterMm, 1.0, '0.8mm detail band × 1.25 sizeScale with modelScaleEnabled=false');
    assert.equal(sized.rootsDiameterMm, SIZING_BANDS.detail.rootDiameterMm * 1.25, 'detail roots × 1.25 sizeScale');
    assert.equal(activeSizingBand(customDetailOff).shaftDiameterMm, SIZING_BANDS.detail.shaftDiameterMm);
    assert.equal(modelSizingFactors(ctx, customDetailOff).trunkScale, 1);

    assert.deepEqual(getSettings().autoSupport, storeBefore, 'global store untouched');
});

test('MED-01: factory structure and anchor presets produce strictly smaller tipContactDiameterMm on steep slopes than flat ceilings', () => {
    for (const tier of ['structure', 'anchor'] as const) {
        withTier(tier, () => {
            const flat = sizeParameters(makeCandidate({
                islandAreaMm2: 8,
                zHeight: 10,
                tipNormal: { x: 0, y: 0, z: -1 },
            }));
            const steep = sizeParameters(makeCandidate({
                islandAreaMm2: 8,
                zHeight: 10,
                tipNormal: { x: 0.9798, y: 0, z: -0.2 },
            }));
            assert.ok(
                steep.tipContactDiameterMm! < flat.tipContactDiameterMm!,
                `${tier}: steep slope contact (${steep.tipContactDiameterMm}) must be strictly smaller than flat ceiling (${flat.tipContactDiameterMm})`,
            );
        });
    }
});

test('MINOR-03: estimateHostCount is deterministic and order-invariant across candidate permutations', () => {
    assert.equal(estimateHostCount([]), 0);
    const pts: Array<Pick<CandidatePoint, 'tipPos'>> = [
        { tipPos: { x: 0.2, y: 0.3, z: 10 } },
        { tipPos: { x: 1.5, y: 1.1, z: 12 } }, // same 4mm cell (0,0) when grid disabled
        { tipPos: { x: 5.0, y: 0.5, z: 14 } }, // cell (1,0)
        { tipPos: { x: 5.2, y: 6.8, z: 16 } }, // cell (1,1)
        { tipPos: { x: -1.2, y: -0.4, z: 8 } }, // cell (-1,-1)
    ];
    const reversed = [...pts].reverse();
    const shuffled = [pts[2], pts[4], pts[0], pts[3], pts[1]];

    const countA = estimateHostCount(pts, { enabled: false, spacingMm: 4 });
    const countB = estimateHostCount(reversed, { enabled: false, spacingMm: 4 });
    const countC = estimateHostCount(shuffled, { enabled: false, spacingMm: 4 });
    assert.equal(countA, 4, '4 unique 4mm XY cells');
    assert.equal(countB, countA, 'reverse order identical');
    assert.equal(countC, countA, 'arbitrary permutation identical');

    const gridCount = estimateHostCount(pts, { enabled: true, spacingMm: 1.0 });
    assert.equal(gridCount, 5, '1mm grid spacing separates (0.2,0.3) and (1.5,1.1)');
    assert.equal(estimateHostCount(shuffled, { enabled: true, spacingMm: 1.0 }), gridCount);
});

test('category Support Studio presets size matching candidates and leave other categories on the global band', () => {
    const baseline = createDefaultAutoSupportSettings();
    const preset = createPreset('Category geometry');
    preset.settings.shaft.diameterMm = 0.45;
    preset.settings.tip.contactDiameterMm = 0.3;
    preset.settings.roots.diameterMm = 1.2;
    const settings: AutoSupportSettings = {
        ...baseline,
        categoryPresets: {
            overhang: { sizingPreset: preset.id },
        },
    };
    try {
        const sized = sizeParameters(makeCandidate({ source: 'overhang' }), 1, undefined, settings);
        assert.equal(sized.shaftDiameterMm, 0.45);
        assert.equal(sized.rootsDiameterMm, 1.2);

        const island = sizeParameters(makeCandidate({ source: 'voxel' }), 1, undefined, settings);
        assert.equal(island.shaftDiameterMm, baseline.sizingBand.shaftDiameterMm);

        const bands = resolvedSizingBandsForRun({ categoryPresets: settings.categoryPresets });
        assert.equal(bands[preset.id]?.shaftDiameterMm, 0.45);
    } finally {
        deletePreset(preset.id);
    }
});

test('HIGH-05: computeAutoSupportPlan computes world-scaled volume minus hollowed cavityMesh volume', () => {
    initializeBVH();
    // Raw 10×10×10 box (1000 mm³) scaled 2× uniformly -> world outer volume = 8000 mm³.
    // Bottom is at z = 10 in world space: local box z ∈ [-5, 5], translate(0, 0, 10) -> [5, 15], scale 2× -> [10, 30].
    const outerGeo = new THREE.BoxGeometry(10, 10, 10).translate(0, 0, 10);
    outerGeo.computeVertexNormals();
    accelerateGeometry(outerGeo);
    const outerMesh = new THREE.Mesh(outerGeo, new THREE.MeshBasicMaterial());
    outerMesh.scale.set(2, 2, 2);
    outerMesh.updateMatrixWorld(true);

    // Cavity 6×6×6 box in local space (216 mm³) scaled 2× uniformly -> world cavity volume = 1728 mm³.
    // Net world volume = 8000 - 1728 = 6272 mm³.
    const cavityGeo = new THREE.BoxGeometry(6, 6, 6).translate(0, 0, 10);
    cavityGeo.computeVertexNormals();
    accelerateGeometry(cavityGeo);
    const cavityMesh = new THREE.Mesh(cavityGeo, new THREE.MeshBasicMaterial());
    cavityMesh.scale.set(2, 2, 2);
    cavityMesh.updateMatrixWorld(true);

    const islands: DetectedIsland[] = [
        {
            id: 'sole-1',
            source: 'voxel',
            contact: new THREE.Vector3(0, 0, 10),
            baseZ: 10,
            areaMm2: 4.0,
        },
    ];

    const prev = getSettings();
    setSettings({
        ...prev,
        autoSupport: {
            ...prev.autoSupport,
            minimaReinforcementEnabled: false,
            debugSkipAutoBracing: true,
        },
    });
    try {
        const plan = computeAutoSupportPlan(islands, 'scaled-hollow-model', undefined, undefined, outerMesh, undefined, cavityMesh);
        assert.ok(plan, 'plan succeeds');
        const reportedVol = plan.analytics.sizingDebug?.modelVolumeMm3 ?? 0;
        const expectedVol = 8 * 1000 - 8 * 216; // 6272 mm³
        assert.ok(
            Math.abs(reportedVol - expectedVol) <= 2,
            `expected hollowed world volume ~${expectedVol} mm³, got ${reportedVol} mm³`,
        );
    } finally {
        setSettings(prev);
    }
});

