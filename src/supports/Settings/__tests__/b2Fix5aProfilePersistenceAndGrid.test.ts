import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

import { DEFAULT_GRID_ENABLED, DEFAULT_GRID_SPACING_MM } from '../defaults';
import { ANCHOR_PRESET, DETAIL_PRESET, STRUCTURE_PRESET } from '../presets';
import {
    AUTO_SUPPORT_CONSTRAINTS,
    createDefaultAutoSupportSettings,
    normalizeAutoSupportSettings,
} from '../../autoSupport/settings';
import {
    getAutoBracingSettings,
    getAutoSupportSettings,
    getGridSettings,
    getSettings,
    loadSettingsFromLocalStorage,
    setSettings,
    updateAutoBracingSettings,
    updateAutoSupportDiagnostic,
    updateAutoSupportSettings,
    updateGridSettings,
} from '../state';
import { DEFAULT_RAFT_SETTINGS } from '../../Rafts/Crenelated/RaftDefaults';
import {
    seedRaftStateSnapshot,
    updateRaftSettings,
} from '../../Rafts/Crenelated/RaftState';
import { KNOBS_BY_SECTION, TOGGLES_BY_SECTION } from '../../../components/controls/autoSupport/autoSupportPanelTabs';
import type * as AutoSupportPresetStore from '../autoSupportPresets';
import type * as RaftStateModule from '../../Rafts/Crenelated/RaftState';

type PresetStore = typeof AutoSupportPresetStore;
type RaftModule = typeof RaftStateModule;

const require = createRequire(import.meta.url);
const AUTO_PRESETS_PATH = require.resolve('../autoSupportPresets.ts');
const RAFT_STATE_PATH = require.resolve('../../Rafts/Crenelated/RaftState.ts');

const SUPPORT_SETTINGS_KEY = 'support-settings';
const RAFT_SETTINGS_KEY = 'raft-settings';
const AUTO_PRESETS_KEY = 'auto-support-presets-v1';
const AUTO_ACTIVE_KEY = 'auto-support-active-preset-id-v1';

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

function reloadAutoPresetStore(): PresetStore {
    delete require.cache[AUTO_PRESETS_PATH];
    return require(AUTO_PRESETS_PATH) as PresetStore;
}

function reloadRaftStateModule(): RaftModule {
    delete require.cache[RAFT_STATE_PATH];
    return require(RAFT_STATE_PATH) as RaftModule;
}

test('B2-Fix5a: grid default spacing is 3.0 mm across defaults, built-in manual presets, and autoSupport settings', () => {
    assert.equal(DEFAULT_GRID_ENABLED, false);
    assert.equal(DEFAULT_GRID_SPACING_MM, 3.0);
    assert.equal(DETAIL_PRESET.settings.grid.spacingMm, 3.0);
    assert.equal(STRUCTURE_PRESET.settings.grid.spacingMm, 3.0);
    assert.equal(ANCHOR_PRESET.settings.grid.spacingMm, 3.0);

    const defaults = createDefaultAutoSupportSettings();
    assert.equal(defaults.gridSupportRoots, false);
    assert.equal(defaults.gridSpacingMm, 3.0);
    assert.deepEqual(
        AUTO_SUPPORT_CONSTRAINTS.gridSpacingMm,
        { min: 1, max: 10, step: 0.1, defaultValue: 3.0 },
    );

    const normalized = normalizeAutoSupportSettings({
        gridSupportRoots: true,
        gridSpacingMm: 15,
    });
    assert.equal(normalized.gridSupportRoots, true);
    assert.equal(normalized.gridSpacingMm, 10);
});

test('B2-Fix5a: legacy untouched support-settings {enabled:false, spacingMm:4} migrates to 3.0 while user overrides survive', () => {
    const storage = installMemoryLocalStorage({
        [SUPPORT_SETTINGS_KEY]: JSON.stringify({
            grid: { enabled: false, spacingMm: 4 },
            autoSupport: { areaPerSupportMm2: 10 },
        }),
    });

    assert.equal(loadSettingsFromLocalStorage(), true);
    assert.equal(getGridSettings().enabled, false);
    assert.equal(getGridSettings().spacingMm, 3.0);
    assert.equal(getAutoSupportSettings().gridSupportRoots, false);
    assert.equal(getAutoSupportSettings().gridSpacingMm, 3.0);

    // User had grid enabled at 4.0 mm in legacy storage: must NOT be clobbered to 3.0.
    storage.set(SUPPORT_SETTINGS_KEY, JSON.stringify({
        grid: { enabled: true, spacingMm: 4 },
        autoSupport: { areaPerSupportMm2: 10 },
    }));
    assert.equal(loadSettingsFromLocalStorage(), true);
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 4);
    assert.equal(getAutoSupportSettings().gridSupportRoots, true);
    assert.equal(getAutoSupportSettings().gridSpacingMm, 4);

    // New build explicitly saved gridSpacingMm: 4 with grid off: must NOT be migrated.
    storage.set(SUPPORT_SETTINGS_KEY, JSON.stringify({
        grid: { enabled: false, spacingMm: 4 },
        autoSupport: { areaPerSupportMm2: 10, gridSupportRoots: false, gridSpacingMm: 4 },
    }));
    assert.equal(loadSettingsFromLocalStorage(), true);
    assert.equal(getGridSettings().enabled, false);
    assert.equal(getGridSettings().spacingMm, 4);
    assert.equal(getAutoSupportSettings().gridSpacingMm, 4);
});

test('B2-Fix5a: two-way live mirror between updateGridSettings, updateAutoSupportSettings, setSettings + auto-persist', () => {
    const storage = installMemoryLocalStorage();

    updateGridSettings({ enabled: true, spacingMm: 2.5 });
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.5);
    assert.equal(getAutoSupportSettings().gridSupportRoots, true);
    assert.equal(getAutoSupportSettings().gridSpacingMm, 2.5);
    assert.ok(storage.get(SUPPORT_SETTINGS_KEY), 'updateGridSettings persists support-settings');

    updateAutoSupportSettings({
        gridSupportRoots: false,
        gridSpacingMm: 5.5,
    });
    assert.equal(getGridSettings().enabled, false);
    assert.equal(getGridSettings().spacingMm, 5.5);
    assert.equal(getAutoSupportSettings().gridSupportRoots, false);
    assert.equal(getAutoSupportSettings().gridSpacingMm, 5.5);

    const persistedAfterAuto = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(persistedAfterAuto.grid.enabled, false);
    assert.equal(persistedAfterAuto.grid.spacingMm, 5.5);
    assert.equal(persistedAfterAuto.autoSupport.gridSupportRoots, false);
    assert.equal(persistedAfterAuto.autoSupport.gridSpacingMm, 5.5);

    // setSettings mirrors changes cleanly
    setSettings({
        ...getSettings(),
        grid: { ...getGridSettings(), enabled: true, spacingMm: 3.5 },
    });
    assert.equal(getAutoSupportSettings().gridSupportRoots, true);
    assert.equal(getAutoSupportSettings().gridSpacingMm, 3.5);

    // updateAutoBracingSettings auto-persists
    storage.delete(SUPPORT_SETTINGS_KEY);
    const nextPatternInterval = getAutoBracingSettings().patternIntervalMm + 1;
    updateAutoBracingSettings({ patternIntervalMm: nextPatternInterval });
    const persistedAfterBracing = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(persistedAfterBracing.autoBracing.patternIntervalMm, nextPatternInterval);

    // updateRaftSettings auto-persists and RaftState init hydrates it
    seedRaftStateSnapshot({ global: DEFAULT_RAFT_SETTINGS, perModel: {} });
    updateRaftSettings({ thickness: 1.75 });
    assert.ok(storage.get(RAFT_SETTINGS_KEY), 'updateRaftSettings persists raft-settings');
    assert.equal(JSON.parse(storage.get(RAFT_SETTINGS_KEY)!).thickness, 1.75);

    const reloadedRaft = reloadRaftStateModule();
    assert.equal(reloadedRaft.getRaftSettings().thickness, 1.75);
});

test('B2-Fix5a: custom auto-support profile persists all detection, grid, and policy knobs across reopen without losing diagnostics', () => {
    const storage = installMemoryLocalStorage();
    updateAutoSupportSettings(createDefaultAutoSupportSettings());
    const store = reloadAutoPresetStore();

    const custom = store.createAutoSupportPreset('My Custom Profile');
    assert.ok(storage.get(SUPPORT_SETTINGS_KEY), 'createAutoSupportPreset flushes support-settings');

    const edited = {
        ...getAutoSupportSettings(),
        supportAllIslands: true,
        supportAllMinimaIslands: true,
        suppressTrivialOverhangLedges: false,
        islandCoverageSlider: 0.85,
        gridSupportRoots: true,
        gridSpacingMm: 2.2,
        areaPerSupportMm2: 7.5,
        sizeScale: 1.25,
        overhangSelfSupportAngleDeg: 55,
    };
    store.commitAutoSupportSettings(edited);

    assert.equal(store.isAutoSupportPresetDirty(), false);
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.2);
    const savedBlob = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(savedBlob.autoSupport.supportAllIslands, true);
    assert.equal(savedBlob.autoSupport.islandCoverageSlider, 0.85);
    assert.equal(savedBlob.autoSupport.gridSupportRoots, true);
    assert.equal(savedBlob.autoSupport.gridSpacingMm, 2.2);

    // Simulate stale support-settings + active diagnostic before app reopen
    storage.set(SUPPORT_SETTINGS_KEY, JSON.stringify({
        grid: { enabled: false, spacingMm: 3.0 },
        autoSupport: createDefaultAutoSupportSettings(),
    }));
    loadSettingsFromLocalStorage();
    updateAutoSupportDiagnostic('debugSupportOriginColors', true);
    assert.equal(getAutoSupportSettings().supportAllIslands, false, 'stale support-settings loaded before preset hydration');

    // Reopen: reloading autoSupportPresets hydrates active custom profile into live autoSupport + grid
    const reopened = reloadAutoPresetStore();
    assert.equal(reopened.getActiveAutoSupportPresetId(), custom.id);
    assert.equal(reopened.isAutoSupportPresetDirty(), false);

    const live = getAutoSupportSettings();
    assert.equal(live.supportAllIslands, true);
    assert.equal(live.supportAllMinimaIslands, true);
    assert.equal(live.suppressTrivialOverhangLedges, false);
    assert.equal(live.islandCoverageSlider, 0.85);
    assert.equal(live.gridSupportRoots, true);
    assert.equal(live.gridSpacingMm, 2.2);
    assert.equal(live.areaPerSupportMm2, 7.5);
    assert.equal(live.sizeScale, 1.25);
    assert.equal(live.overhangSelfSupportAngleDeg, 55);
    assert.equal(live.debugSupportOriginColors, true, 'diagnostic toggle preserved across hydration');
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.2);

    // Stored support-settings was also synced on reopen
    const syncedBlob = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(syncedBlob.autoSupport.supportAllIslands, true);
    assert.equal(syncedBlob.grid.enabled, true);
    assert.equal(syncedBlob.grid.spacingMm, 2.2);

    // Preset storage keys exist
    assert.ok(storage.get(AUTO_PRESETS_KEY));
    assert.equal(storage.get(AUTO_ACTIVE_KEY), custom.id);
});

test('B2-Fix5a: DISTRIBUTION catalogue includes gridSupportRoots and gridSpacingMm, SupportSidebar has no mount clobber, Backups include preset & raft keys', () => {
    const distToggles = TOGGLES_BY_SECTION.distribution.map((t) => t.key as string);
    const distKnobs = KNOBS_BY_SECTION.distribution.map((k) => k.key as string);
    assert.ok(distToggles.includes('gridSupportRoots'), 'DISTRIBUTION toggles include gridSupportRoots');
    assert.ok(distKnobs.includes('gridSpacingMm'), 'DISTRIBUTION knobs include gridSpacingMm');

    const root = path.resolve(path.dirname(AUTO_PRESETS_PATH), '../../..');
    const sidebarSource = fs.readFileSync(path.join(root, 'src/supports/Settings/SupportSidebar.tsx'), 'utf8');
    assert.equal(
        sidebarSource.includes('loadSettingsFromLocalStorage('),
        false,
        'SupportSidebar must not call loadSettingsFromLocalStorage() on mount',
    );

    const requiredBackupKeys = [
        'auto-support-presets-v1',
        'auto-support-active-preset-id-v1',
        'support-presets-v1',
        'support-active-preset-id-v1',
        'raft-settings',
    ];
    for (const rel of [
        'src/components/settings/BackupsSettingsTab.tsx',
        'src/components/settings/LocalBackupsSettingsTab.tsx',
    ]) {
        const src = fs.readFileSync(path.join(root, rel), 'utf8');
        for (const key of requiredBackupKeys) {
            assert.ok(src.includes(`'${key}'`), `${rel} KNOWN_LOCAL_STORAGE_KEYS must include '${key}'`);
        }
    }
});
