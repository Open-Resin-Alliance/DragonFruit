import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createDefaultSettings,
    mergeSettingsWithDefaults,
    type SupportSettings,
} from '../Settings/types';
import {
    getSettings,
    loadSettingsFromLocalStorage,
    restorePreEditGeometrySettings,
    saveSettingsToLocalStorage,
    setSettings,
    updateDevToolsEnabled,
    updateDevToolsSettings,
    updateGridSettings,
} from '../Settings/state';
import {
    createDefaultAutoSupportSettings,
    resolveEffectiveAutoNormalSynthesis,
} from '../autoSupport/settings';
import { computeNormalSynthesisMetrics } from '../autoSupport/normalSynthesisTelemetry';
import type { SupportState, Vec3 } from '../types';

function installMemoryLocalStorage(seed: Record<string, string> = {}): Map<string, string> {
    const store = new Map<string, string>(Object.entries(seed));
    const stub: Storage = {
        get length() {
            return store.size;
        },
        key: (index: number) => [...store.keys()][index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
            store.set(key, String(value));
        },
        removeItem: (key: string) => {
            store.delete(key);
        },
        clear: () => {
            store.clear();
        },
    };
    Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true, writable: true });
    return store;
}

function removeMemoryLocalStorage(): void {
    delete (globalThis as { localStorage?: unknown }).localStorage;
}

test('partial stored DevTools settings merge with defaults and ignore the stale synthesis switch', () => {
    const defaults = createDefaultSettings();
    const partialBase = {
        ...defaults,
        // A stored profile from before the switch was removed.
        smoothContactNormals: undefined,
        devTools: {
            normalFlatThresholdDeg: 8,
            leafRimSlackDeg: 3,
        },
    } as unknown as SupportSettings;

    const normalized = mergeSettingsWithDefaults(partialBase);
    // The switch is gone from the type; a profile stored before that may still
    // carry the key. Nothing may read it again — resolution ignores it (see the
    // resolveEffectiveAutoNormalSynthesis test).
    assert.equal(normalized.devTools.normalFlatThresholdDeg, 8);
    assert.equal(normalized.devTools.leafRimSlackDeg, 3);
    assert.equal(normalized.devTools.normalSampleRadiusScale, 1.0);
    assert.equal(normalized.devTools.normalCreaseThresholdDeg, 0);
    assert.equal(normalized.devTools.normalDeadbandScale, 1.0);
    assert.equal(normalized.devTools.clearanceMm, defaults.devTools.clearanceMm);
});

test('loading persisted settings fills missing DevTools fields and resets DevTools overrides on reload', () => {
    const prev = getSettings();
    installMemoryLocalStorage();
    try {
        const legacy = {
            ...createDefaultSettings(),
            smoothContactNormals: 'yes',
            devTools: {
                normalSampleRadiusScale: 1.75,
                normalCreaseThresholdDeg: 65,
            },
        } as unknown as SupportSettings;

        setSettings(legacy);
        const merged = getSettings();
        assert.equal(merged.devTools.normalSampleRadiusScale, 1.75);
        assert.equal(merged.devTools.normalCreaseThresholdDeg, 65);
        assert.equal(merged.devTools.normalFlatThresholdDeg, 5);
        assert.equal(merged.devTools.normalDeadbandScale, 1.0);
        assert.equal(merged.devTools.leafRimSlackDeg, 0);

        updateDevToolsEnabled(true);
        updateDevToolsSettings({ normalDeadbandScale: 1.5 });
        assert.equal(getSettings().devToolsEnabled, true);
        assert.equal(getSettings().devTools.normalDeadbandScale, 1.5);

        saveSettingsToLocalStorage();
        setSettings(createDefaultSettings());
        assert.equal(loadSettingsFromLocalStorage(), true);

        const reloaded = getSettings();
        assert.equal(reloaded.devToolsEnabled, false, 'devToolsEnabled still resets on load');
        assert.equal(reloaded.devTools.normalDeadbandScale, 1.0, 'devTools values still reset on load');
    } finally {
        setSettings(prev);
        removeMemoryLocalStorage();
    }
});

test('resolveEffectiveAutoNormalSynthesis fixes bisector, honours the CLI mode override, edgeSafeguards, and devTools.leafRimSlackDeg gating', () => {
    assert.deepEqual(resolveEffectiveAutoNormalSynthesis(undefined), {
        mode: 'bisector',
        leafCapOrbit: true,
        leafRimSlackDeg: 0,
        edgeSafeguards: true,
    });
    assert.deepEqual(resolveEffectiveAutoNormalSynthesis(null), {
        mode: 'bisector',
        leafCapOrbit: true,
        leafRimSlackDeg: 0,
        edgeSafeguards: true,
    });
    assert.deepEqual(resolveEffectiveAutoNormalSynthesis({}), {
        mode: 'bisector',
        leafCapOrbit: true,
        leafRimSlackDeg: 0,
        edgeSafeguards: true,
    });

    // Leaf Cap Orbiting follows knotWeightedLeafNormals until it is set explicitly.
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({ knotWeightedLeafNormals: false }),
        { mode: 'bisector', leafCapOrbit: false, leafRimSlackDeg: 0, edgeSafeguards: true },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({ knotWeightedLeafNormals: true }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: true },
    );

    // A profile stored before the switch was removed still carries
    // `smoothContactNormals: false`. Synthesis is not optional, so it is ignored.
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({ smoothContactNormals: false } as Partial<ReturnType<typeof createDefaultAutoSupportSettings>>),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: true },
    );

    // The mode is bisector regardless of anything else; only the internal A/B
    // override (bench, tests) may select another one.
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({
            normalSynthesisMode: 'crease-lock',
            knotWeightedLeafNormals: false,
            leafCapOrbit: true,
            leafRimSlackDeg: 18,
        }),
        { mode: 'crease-lock', leafCapOrbit: true, leafRimSlackDeg: 18, edgeSafeguards: true },
    );

    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({
            normalSynthesisMode: 'raw',
            knotWeightedLeafNormals: true,
            leafCapOrbit: false,
            leafRimSlackDeg: 50,
        }),
        { mode: 'raw', leafCapOrbit: false, leafRimSlackDeg: 35, edgeSafeguards: false },
    );

    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({ edgeSafeguards: false } as Partial<ReturnType<typeof createDefaultAutoSupportSettings>> & { edgeSafeguards?: boolean }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: false },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({
            normalSynthesisMode: 'raw',
            edgeSafeguards: true,
        } as Partial<ReturnType<typeof createDefaultAutoSupportSettings>> & { edgeSafeguards?: boolean }),
        { mode: 'raw', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: false },
    );

    // devTools.leafRimSlackDeg gating
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({}, { enabled: false, leafRimSlackDeg: 20 }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: true },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({}, { enabled: true, leafRimSlackDeg: 20 }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 20, edgeSafeguards: true },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({}, { enabled: true, leafRimSlackDeg: 50 }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 35, edgeSafeguards: true },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({}, { enabled: true, leafRimSlackDeg: -4 }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: true },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({ leafRimSlackDeg: 7 }, { enabled: true, leafRimSlackDeg: 20 }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 7, edgeSafeguards: true },
    );
    assert.deepEqual(
        resolveEffectiveAutoNormalSynthesis({ leafRimSlackDeg: 0 }, { enabled: true, leafRimSlackDeg: 20 }),
        { mode: 'bisector', leafCapOrbit: true, leafRimSlackDeg: 0, edgeSafeguards: true },
    );
});

test('computeNormalSynthesisMetrics omits capSplit when leafCapOrbit is false and no capAnchor exists, and populates H1-H2 capSplit otherwise', () => {
    const vecFromDown = (deg: number, azDeg = 0): Vec3 => {
        const r = (deg * Math.PI) / 180;
        const a = (azDeg * Math.PI) / 180;
        return { x: Math.sin(r) * Math.cos(a), y: Math.sin(r) * Math.sin(a), z: -Math.cos(r) };
    };
    const diskProfile = {
        type: 'disk' as const,
        contactDiameterMm: 0.2,
        bodyDiameterMm: 0.5,
        lengthMm: 1.2,
        penetrationMm: 0.05,
        diskThicknessMm: 0.1,
        maxStandoffMm: 0.35,
        standoffAngleThreshold: Math.PI / 4,
    };
    const baseState: SupportState = {
        roots: {},
        trunks: {},
        branches: {},
        leaves: {
            'l-plain': {
                id: 'l-plain',
                modelId: 'm1',
                parentKnotId: 'k1',
                contactCone: {
                    id: 'c-plain',
                    pos: { x: 0, y: 0, z: 10 },
                    normal: vecFromDown(0),
                    surfaceNormal: vecFromDown(0),
                    profile: diskProfile,
                },
            },
            'l-other-cap': {
                id: 'l-other-cap',
                modelId: 'other-model',
                parentKnotId: 'k2',
                contactCone: {
                    id: 'c-other',
                    pos: { x: 0, y: 0, z: 10 },
                    normal: vecFromDown(0),
                    surfaceNormal: vecFromDown(0),
                    profile: diskProfile,
                    capAnchor: {
                        nMean: vecFromDown(0),
                        baseNormal: vecFromDown(0),
                        thetaSpreadRad: (25 * Math.PI) / 180,
                        thetaCapRad: (25 * Math.PI) / 180,
                        isConcave: false,
                    },
                } as unknown as SupportState['leaves'][string]['contactCone'],
            },
        },
        twigs: {},
        sticks: {},
        braces: {},
        stumps: {},
        kickstands: {},
        knots: {},
        selectedId: null,
        hoveredId: null,
    };

    const arm0Off = computeNormalSynthesisMetrics(baseState, 'm1', { mode: 'raw', leafCapOrbit: false });
    assert.equal(arm0Off.capSplit, undefined);
    assert.equal('capSplit' in arm0Off, false);

    const orbitEnabledNoAnchor = computeNormalSynthesisMetrics(baseState, 'm1', { mode: 'bisector', leafCapOrbit: true });
    assert.ok(orbitEnabledNoAnchor.capSplit);
    assert.deepEqual(orbitEnabledNoAnchor.capSplit.flatOrSmooth, {
        count: 1,
        flushCount: 1,
        angleDrivenCount: 0,
        collisionDrivenCount: 0,
        capReachableCount: 0,
        orbitedCount: 0,
        concaveCount: 0,
        meanOrbitShiftDeg: 0,
        maxOrbitShiftDeg: 0,
    });
    assert.equal(orbitEnabledNoAnchor.capSplit.ridgeOrCorner.count, 0);

    const anchoredState: SupportState = {
        ...baseState,
        leaves: {
            ...baseState.leaves,
            // flatOrSmooth (< 15°): thetaSpread = 10°, orbited 4°, reachable, angle-driven (sn vs cn = 60°)
            'l-flat-cap': {
                id: 'l-flat-cap',
                modelId: 'm1',
                parentKnotId: 'k1',
                contactCone: {
                    id: 'c-flat',
                    pos: { x: 0, y: 0, z: 10 },
                    normal: vecFromDown(60),
                    surfaceNormal: vecFromDown(4),
                    profile: diskProfile,
                    capAnchor: {
                        nMean: vecFromDown(0),
                        baseNormal: vecFromDown(0),
                        thetaSpreadRad: (10 * Math.PI) / 180,
                        thetaCapRad: (15 * Math.PI) / 180, // 45 + 15 = 60° (reachable!)
                        isConcave: false,
                    },
                } as unknown as SupportState['leaves'][string]['contactCone'],
            },
            // ridgeOrCorner (>= 15° boundary): thetaSpread = 15°, orbited 12°, concave, collision-driven, unreachable (nMean vs cn = 65° > 45 + 15)
            'l-ridge-1': {
                id: 'l-ridge-1',
                modelId: 'm1',
                parentKnotId: 'k1',
                contactCone: {
                    id: 'c-r1',
                    pos: { x: 0, y: 0, z: 10 },
                    normal: vecFromDown(65),
                    surfaceNormal: vecFromDown(12),
                    diskLengthOverride: 0.34,
                    profile: diskProfile,
                    capAnchor: {
                        nMean: vecFromDown(0),
                        baseNormal: vecFromDown(0),
                        thetaSpreadRad: (15 * Math.PI) / 180,
                        thetaCapRad: (15 * Math.PI) / 180,
                        isConcave: true,
                    },
                } as unknown as SupportState['leaves'][string]['contactCone'],
            },
            // ridgeOrCorner: thetaSpread = 25°, shift 0.2° (<= 0.5, not orbited), flush, reachable
            'l-ridge-2': {
                id: 'l-ridge-2',
                modelId: 'm1',
                parentKnotId: 'k1',
                contactCone: {
                    id: 'c-r2',
                    pos: { x: 0, y: 0, z: 10 },
                    normal: vecFromDown(0.2),
                    surfaceNormal: vecFromDown(0.2),
                    profile: diskProfile,
                    capAnchor: {
                        nMean: vecFromDown(0),
                        baseNormal: vecFromDown(0),
                        thetaSpreadRad: (25 * Math.PI) / 180,
                        thetaCapRad: (25 * Math.PI) / 180,
                        isConcave: false,
                    },
                } as unknown as SupportState['leaves'][string]['contactCone'],
            },
        },
    };

    // Even when leafCapOrbit option is false, presence of capAnchor on modelId populates capSplit
    const withAnchors = computeNormalSynthesisMetrics(anchoredState, 'm1', { mode: 'bisector', leafCapOrbit: false });
    assert.ok(withAnchors.capSplit);
    assert.deepEqual(withAnchors.capSplit.flatOrSmooth, {
        count: 2,
        flushCount: 1,
        angleDrivenCount: 1,
        collisionDrivenCount: 0,
        capReachableCount: 1,
        orbitedCount: 1,
        concaveCount: 0,
        meanOrbitShiftDeg: 2,
        maxOrbitShiftDeg: 4,
    });
    assert.deepEqual(withAnchors.capSplit.ridgeOrCorner, {
        count: 2,
        flushCount: 1,
        angleDrivenCount: 0,
        collisionDrivenCount: 1,
        capReachableCount: 1,
        orbitedCount: 1,
        concaveCount: 1,
        meanOrbitShiftDeg: 6.1,
        maxOrbitShiftDeg: 12,
    });
});

test('4R-1: grid spacing clamps [1, 10] and restorePreEditGeometrySettings preserves global settings', () => {
    const prev = getSettings();
    try {
        setSettings(createDefaultSettings());

        updateGridSettings({ enabled: true, spacingMm: 0.25 });
        assert.equal(getSettings().grid.spacingMm, 1);
        updateGridSettings({ spacingMm: 18 });
        assert.equal(getSettings().grid.spacingMm, 10);

        const preEdit = createDefaultSettings();
        preEdit.tip.contactDiameterMm = 0.22;
        preEdit.shaft.diameterMm = 0.9;
        preEdit.grid.enabled = false;
        preEdit.grid.spacingMm = 4;

        const live = createDefaultSettings();
        live.tip.contactDiameterMm = 0.45;
        live.grid.enabled = true;
        live.grid.spacingMm = 2.0;
        live.autoSupport.areaPerSupportMm2 = 5;
        live.navigationDiscsOnly = true;

        const restored = restorePreEditGeometrySettings(preEdit, live);
        assert.equal(restored.tip.contactDiameterMm, 0.22);
        assert.equal(restored.shaft.diameterMm, 0.9);
        assert.equal(restored.grid.enabled, true);
        assert.equal(restored.grid.spacingMm, 2.0);
        assert.equal(restored.autoSupport.areaPerSupportMm2, 5);
        assert.equal(restored.navigationDiscsOnly, true);
    } finally {
        setSettings(prev);
    }
});
