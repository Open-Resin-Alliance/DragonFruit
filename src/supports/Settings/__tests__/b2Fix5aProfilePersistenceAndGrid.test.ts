import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

import { DEFAULT_GRID_ENABLED, DEFAULT_GRID_SPACING_MM } from '../defaults';
import { ANCHOR_PRESET, DETAIL_PRESET, STRUCTURE_PRESET, applyPresetToSettings } from '../presets';
import {
    createDefaultAutoSupportSettings,
    normalizeAutoSupportSettings,
} from '../../autoSupport/settings';
import {
    getAutoBracingSettings,
    getAutoSupportSettings,
    getGridSettings,
    getSettings,
    loadSettingsFromLocalStorage,
    restorePreEditGeometrySettings,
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

test('Manual Support Studio grid defaults remain 4.0 mm and AutoSupportSettings omits grid controls', () => {
    assert.equal(DEFAULT_GRID_ENABLED, false);
    assert.equal(DEFAULT_GRID_SPACING_MM, 4.0);
    assert.equal(DETAIL_PRESET.settings.grid.spacingMm, 4.0);
    assert.equal(STRUCTURE_PRESET.settings.grid.spacingMm, 4.0);
    assert.equal(ANCHOR_PRESET.settings.grid.spacingMm, 4.0);

    const defaults = createDefaultAutoSupportSettings() as unknown as Record<string, unknown>;
    assert.equal('gridSupportRoots' in defaults, false);
    assert.equal('gridSpacingMm' in defaults, false);

    // Unknown legacy grid keys on autoSupport payloads are ignored by normalization.
    const normalized = normalizeAutoSupportSettings({
        areaPerSupportMm2: 12,
        ...({ gridSupportRoots: true, gridSpacingMm: 2.5 } as Record<string, unknown>),
    }) as unknown as Record<string, unknown>;
    assert.equal(normalized.areaPerSupportMm2, 12);
    assert.equal('gridSupportRoots' in normalized, false);
    assert.equal('gridSpacingMm' in normalized, false);

    const distToggles = TOGGLES_BY_SECTION.distribution.map((t) => t.key as string);
    const distKnobs = KNOBS_BY_SECTION.distribution.map((k) => k.key as string);
    assert.equal(distToggles.includes('gridSupportRoots'), false);
    assert.equal(distKnobs.includes('gridSpacingMm'), false);
});

test('loadSettingsFromLocalStorage preserves saved grid settings verbatim without migration overwrite', () => {
    const storage = installMemoryLocalStorage({
        [SUPPORT_SETTINGS_KEY]: JSON.stringify({
            grid: { enabled: false, spacingMm: 4 },
            autoSupport: { areaPerSupportMm2: 10 },
        }),
    });

    assert.equal(loadSettingsFromLocalStorage(), true);
    assert.equal(getGridSettings().enabled, false);
    assert.equal(getGridSettings().spacingMm, 4);

    storage.set(SUPPORT_SETTINGS_KEY, JSON.stringify({
        grid: { enabled: true, spacingMm: 2.7 },
        autoSupport: { areaPerSupportMm2: 10 },
    }));
    assert.equal(loadSettingsFromLocalStorage(), true);
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.7);
});

test('Support Studio grid persists in-session without clobber across auto-support presets, manual presets, and selection restore', () => {
    const storage = installMemoryLocalStorage();
    updateAutoSupportSettings(createDefaultAutoSupportSettings());
    const store = reloadAutoPresetStore();

    // User enables grid in Manual Support Studio and adjusts spacing.
    updateGridSettings({ enabled: true, spacingMm: 2.7 });
    assert.equal(getSettings().grid.enabled, true);
    assert.equal(getSettings().grid.spacingMm, 2.7);
    assert.ok(storage.get(SUPPORT_SETTINGS_KEY), 'updateGridSettings persists support-settings');

    // Switching built-in auto-support presets, committing settings, resetting, and hydrating must NOT clobber Studio grid.
    store.setActiveAutoSupportPreset('light');
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.7);

    store.setActiveAutoSupportPreset('heavy');
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.7);

    const custom = store.createAutoSupportPreset('Grid Non-Clobber Custom');
    store.commitAutoSupportSettings({
        ...getAutoSupportSettings(),
        areaPerSupportMm2: 8.5,
        supportAllIslands: true,
    });
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.7);

    store.resetToActivePreset();
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.7);

    store.hydrateActiveAutoSupportPreset();
    assert.equal(getGridSettings().enabled, true);
    assert.equal(getGridSettings().spacingMm, 2.7);

    // Switching Manual Support presets and restoring pre-edit geometry must also preserve in-session grid.
    const savedBeforeEdit = getSettings();
    for (const preset of [DETAIL_PRESET, STRUCTURE_PRESET, ANCHOR_PRESET]) {
        const applied = applyPresetToSettings(preset.settings, getSettings());
        setSettings(applied);
        assert.equal(getGridSettings().enabled, true);
        assert.equal(getGridSettings().spacingMm, 2.7);
    }
    const restored = restorePreEditGeometrySettings(savedBeforeEdit, getSettings());
    assert.equal(restored.grid.enabled, true);
    assert.equal(restored.grid.spacingMm, 2.7);
    assert.equal(store.getActiveAutoSupportPresetId(), custom.id);

    // updateAutoBracingSettings and updateRaftSettings auto-persist as before.
    storage.delete(SUPPORT_SETTINGS_KEY);
    const nextPatternInterval = getAutoBracingSettings().patternIntervalMm + 1;
    updateAutoBracingSettings({ patternIntervalMm: nextPatternInterval });
    const persistedAfterBracing = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(persistedAfterBracing.autoBracing.patternIntervalMm, nextPatternInterval);

    seedRaftStateSnapshot({ global: DEFAULT_RAFT_SETTINGS, perModel: {} });
    updateRaftSettings({ thickness: 1.75 });
    assert.ok(storage.get(RAFT_SETTINGS_KEY), 'updateRaftSettings persists raft-settings');
    assert.equal(JSON.parse(storage.get(RAFT_SETTINGS_KEY)!).thickness, 1.75);

    const reloadedRaft = reloadRaftStateModule();
    assert.equal(reloadedRaft.getRaftSettings().thickness, 1.75);
});

test('B2-Fix5a: custom auto-support profile persists all detection and policy knobs across reopen without losing diagnostics or clobbering grid', () => {
    const storage = installMemoryLocalStorage();
    updateAutoSupportSettings(createDefaultAutoSupportSettings());
    const store = reloadAutoPresetStore();

    const custom = store.createAutoSupportPreset('My Custom Profile');
    assert.ok(storage.get(SUPPORT_SETTINGS_KEY), 'createAutoSupportPreset flushes support-settings');

    const edited = {
        ...getAutoSupportSettings(),
        supportAllIslands: true,
        supportAllMinimaIslands: false,
        suppressTrivialOverhangLedges: false,
        islandCoverageSlider: 0.85,
        areaPerSupportMm2: 7.5,
        sizeScale: 1.25,
        overhangSelfSupportAngleDeg: 55,
    };
    store.commitAutoSupportSettings(edited);

    assert.equal(store.isAutoSupportPresetDirty(), false);
    const savedBlob = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(savedBlob.autoSupport.supportAllIslands, true);
    assert.equal(savedBlob.autoSupport.supportAllMinimaIslands, false);
    assert.equal(savedBlob.autoSupport.islandCoverageSlider, 0.85);

    // Simulate stale autoSupport + user-configured grid + active diagnostic before app reopen
    storage.set(SUPPORT_SETTINGS_KEY, JSON.stringify({
        grid: { enabled: true, spacingMm: 3.2 },
        autoSupport: createDefaultAutoSupportSettings(),
    }));
    loadSettingsFromLocalStorage();
    updateAutoSupportDiagnostic('debugSupportOriginColors', true);
    assert.equal(getAutoSupportSettings().supportAllIslands, false, 'stale support-settings loaded before preset hydration');

    // Reopen: reloading autoSupportPresets hydrates active custom profile into live autoSupport without touching grid
    const reopened = reloadAutoPresetStore();
    assert.equal(reopened.getActiveAutoSupportPresetId(), custom.id);
    assert.equal(reopened.isAutoSupportPresetDirty(), false);

    const live = getAutoSupportSettings();
    assert.equal(live.supportAllIslands, true);
    assert.equal(live.supportAllMinimaIslands, false);
    assert.equal(live.suppressTrivialOverhangLedges, false);
    assert.equal(live.islandCoverageSlider, 0.85);
    assert.equal(live.areaPerSupportMm2, 7.5);
    assert.equal(live.sizeScale, 1.25);
    assert.equal(live.overhangSelfSupportAngleDeg, 55);
    assert.equal(live.debugSupportOriginColors, true, 'diagnostic toggle preserved across hydration');
    assert.equal(getGridSettings().enabled, true, 'Support Studio grid enabled preserved across auto-support hydration');
    assert.equal(getGridSettings().spacingMm, 3.2, 'Support Studio grid spacing preserved across auto-support hydration');

    // Stored support-settings was also synced on reopen while preserving grid
    const syncedBlob = JSON.parse(storage.get(SUPPORT_SETTINGS_KEY)!);
    assert.equal(syncedBlob.autoSupport.supportAllIslands, true);
    assert.equal(syncedBlob.autoSupport.supportAllMinimaIslands, false);
    assert.equal(syncedBlob.grid.enabled, true);
    assert.equal(syncedBlob.grid.spacingMm, 3.2);

    // Preset storage keys exist
    assert.ok(storage.get(AUTO_PRESETS_KEY));
    assert.equal(storage.get(AUTO_ACTIVE_KEY), custom.id);
});

test('B2-Fix5a: SupportSidebar has no mount clobber and Backups include preset & raft keys', () => {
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
