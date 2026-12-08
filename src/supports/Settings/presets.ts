/**
 * Support Presets
 * 
 * Built-in presets + dynamically created custom presets.
 */

import {
    SupportPreset,
    PresetCollection,
    SupportSettings,
    createDefaultSettings,
    normalizeDevToolsSettings,
} from './types';
import { getSettings, setSettings, saveSettingsToLocalStorage } from './state';
import { createDefaultAutoBracingSettings } from '../autoBracing/settings';
import { createDefaultAutoSupportSettings, migrateLegacySizingPreset } from '../autoSupport/settings';
import type { AutoSupportSettings } from '../autoSupport/settings';
import {
    CURRENT_AUTO_SUPPORT_DEFAULTS_VERSION,
    SUPPORT_DEFAULTS_VERSION_KEY,
    applyAutoSupportDefaultMigrations,
    readWrittenDefaultsVersion,
} from './defaultMigrations';

function normalizePresetSettings(
    settings: Partial<SupportSettings> | undefined,
    fallback: SupportSettings,
): SupportSettings {
    const defaults = createDefaultSettings();
    const source = settings ?? {};

    return {
        ...defaults,
        ...fallback,
        ...source,
        tip: {
            ...defaults.tip,
            ...fallback.tip,
            ...(source.tip ?? {}),
        },
        shaft: {
            ...defaults.shaft,
            ...fallback.shaft,
            ...(source.shaft ?? {}),
        },
        roots: {
            ...defaults.roots,
            ...fallback.roots,
            ...(source.roots ?? {}),
        },
        baseFlare: {
            ...defaults.baseFlare,
            ...fallback.baseFlare,
            ...(source.baseFlare ?? {}),
        },
        joint: {
            ...defaults.joint,
            ...fallback.joint,
            ...(source.joint ?? {}),
        },
        grid: {
            ...defaults.grid,
            ...fallback.grid,
            ...(source.grid ?? {}),
        },
        meshToMesh: {
            ...defaults.meshToMesh,
            ...fallback.meshToMesh,
            ...(source.meshToMesh ?? {}),
        },
        autoBracing: {
            ...defaults.autoBracing,
            ...fallback.autoBracing,
            ...(source.autoBracing ?? {}),
        },
        autoSupport: {
            ...defaults.autoSupport,
            ...fallback.autoSupport,
            // A stored preset written before the band became data names a tier:
            // migrate it here so the preset record carries a band, not the
            // obsolete key (and so `migrateLegacyPresetAutoSupport`'s
            // comparison below compares like with like).
            ...migrateLegacySizingPreset(source.autoSupport ?? {}),
        },
        devTools: normalizeDevToolsSettings(
            source.devTools,
            normalizeDevToolsSettings(fallback.devTools, defaults.devTools),
        ),
    };
}

// --- Built-in Presets ---

/**
 * Migration: the built-in presets now carry per-preset auto-support density
 * (detail 12 / structure 8 / anchor 5 mm² per support). Presets persisted
 * before that change stored the old flat default autoSupport block, which
 * would silently override the new per-preset values on load — reapply the
 * built-in block when the stored one is exactly the legacy default. A
 * customized (non-default) autoSupport block is preserved as-is.
 */
function migrateLegacyPresetAutoSupport(
    parsedSettings: SupportSettings,
    fallbackSettings: SupportSettings,
): SupportSettings {
    const normalized = normalizePresetSettings(parsedSettings, fallbackSettings);
    if (normalized.autoSupport
        && JSON.stringify(normalized.autoSupport) === JSON.stringify(createDefaultAutoSupportSettings())) {
        return { ...normalized, autoSupport: fallbackSettings.autoSupport };
    }
    return normalized;
}

/**
 * The `autoSupport` keys a preset *states* itself, rather than inheriting from
 * the code defaults. A shipped preset writes its own density (detail 16, anchor
 * 5) and inherits the rest, so a stated value is a design decision: the
 * default-migration table must not move it, even when its value happens to equal
 * an old default. Everything else in the preset came from the defaults and
 * follows them.
 */
function designedAutoSupportKeysOf(presetSettings: SupportSettings): Set<string> {
    const defaults = createDefaultSettings();
    const keys = new Set<string>();

    for (const key of Object.keys(presetSettings.autoSupport) as Array<keyof AutoSupportSettings>) {
        if (presetSettings.autoSupport[key] !== defaults.autoSupport[key]) keys.add(key);
    }
    return keys;
}

/**
 * The auto-support block of a *factory* preset, migrated against the batch the
 * blob was written at. Nothing else in the block is touched: the studio's own
 * sections are the user's configuration, and a preset the user made is theirs
 * outright (see defaultMigrations).
 */
function migrateFactoryPresetAutoSupport(
    presetSettings: SupportSettings,
    fallbackPreset: SupportSettings,
    writtenAtVersion: number,
): SupportSettings {
    return {
        ...presetSettings,
        autoSupport: {
            ...presetSettings.autoSupport,
            ...applyAutoSupportDefaultMigrations(
                presetSettings.autoSupport,
                writtenAtVersion,
                { skip: designedAutoSupportKeysOf(fallbackPreset) },
            ),
        },
    };
}

const DETAIL_PRESET: SupportPreset = {
    id: 'detail',
    name: 'Detail',
    description: 'Fine supports for delicate features',
    hotkey: '1',
    icon: '🔬',
    isBuiltIn: false,
    pinnedSlot: 1,
    settings: {
        tip: {
            shape: 'cone',
            contactDiameterMm: 0.22,
            bodyDiameterMm: 0.8,
            lengthMm: 2.5,
            penetrationMm: 0,
            coneAngleMode: 'adaptive',
            adaptiveConeAngleOffsetDeg: 60,
            coneAngleDeg: 100,
            breakpointMm: 0,
        },
        shaft: {
            shape: 'cylinder',
            diameterMm: 0.8,
            secondaryDiameterMm: 0.8,
            isStraight: true,
            maxAngleDeg: 80,
        },
        roots: {
            shape: 'cylinder',
            diameterMm: 2.0,
            diskHeightMm: 0.5,
            coneHeightMm: 1.0,
            neckDiameterMm: 0.8,
            neckBlend: 0.7,
        },
        baseFlare: {
            enabled: true,
            diameterMm: 2.5,
            heightMm: 1.2,
        },
        joint: {
            ballDiameterMm: 1.2,
            maxRotationDeg: 45,
            maxSlideMm: 5,
        },
        grid: {
            enabled: false,
            spacingMm: 3.0,
            minBranchAngleDeg: 60,
            attachSearchStepMm: 2.0,
            minRoutedTrunkAngleDeg: 60,
        },
        meshToMesh: {
            stickVsTwigCutoffMm: 5.0,
        },
        autoBracing: createDefaultAutoBracingSettings(),
        autoSupport: {
            ...createDefaultAutoSupportSettings(),
            areaPerSupportMm2: 16,
            sizingPreset: 'detail',
            islandCoverageSlider: 0.30,
            supportAllIslands: false,
            supportAllMinimaIslands: false,
            suppressTrivialOverhangLedges: true,
        },
        devToolsEnabled: false,
        devTools: createDefaultSettings().devTools,
        debugSimpleSupportRender: false,
        navigationDiscsOnly: false,
    },
};

const STRUCTURE_PRESET: SupportPreset = {
    id: 'structure',
    name: 'Structure',
    description: 'Balanced supports for general use',
    hotkey: '2',
    icon: '🏗️',
    isBuiltIn: false,
    pinnedSlot: 2,
    settings: {
        ...createDefaultSettings(),
        tip: {
            ...createDefaultSettings().tip,
            contactDiameterMm: 0.28,
            lengthMm: 2.5,
        },
        shaft: {
            ...createDefaultSettings().shaft,
            diameterMm: 1.0,
            secondaryDiameterMm: 1.0,
        },
        roots: {
            ...createDefaultSettings().roots,
            diameterMm: 2.0,
            diskHeightMm: 0.5,
            coneHeightMm: 1.0,
        },
        autoSupport: {
            ...createDefaultAutoSupportSettings(),
            islandCoverageSlider: 0.30,
            supportAllIslands: false,
            supportAllMinimaIslands: false,
            suppressTrivialOverhangLedges: true,
        },
    },
};

const ANCHOR_PRESET: SupportPreset = {
    id: 'anchor',
    name: 'Anchor',
    description: 'Heavy supports for large overhangs',
    hotkey: '3',
    icon: '⚓',
    isBuiltIn: false,
    pinnedSlot: 3,
    settings: {
        tip: {
            shape: 'cone',
            contactDiameterMm: 0.4,
            bodyDiameterMm: 1.4,
            lengthMm: 2.5,
            penetrationMm: 0,
            coneAngleMode: 'adaptive',
            adaptiveConeAngleOffsetDeg: 60,
            coneAngleDeg: 100,
            breakpointMm: 0,
        },
        shaft: {
            shape: 'cylinder',
            diameterMm: 1.4,
            secondaryDiameterMm: 1.4,
            isStraight: true,
            maxAngleDeg: 80,
        },
        roots: {
            shape: 'cylinder',
            diameterMm: 2.3,
            diskHeightMm: 0.5,
            coneHeightMm: 1.0,
            neckDiameterMm: 1.5,
            neckBlend: 0.7,
        },
        baseFlare: {
            enabled: true,
            diameterMm: 4.5,
            heightMm: 2.0,
        },
        joint: {
            ballDiameterMm: 2.2,
            maxRotationDeg: 45,
            maxSlideMm: 5,
        },
        grid: {
            enabled: false,
            spacingMm: 3.0,
            minBranchAngleDeg: 60,
            attachSearchStepMm: 2.0,
            minRoutedTrunkAngleDeg: 60,
        },
        meshToMesh: {
            stickVsTwigCutoffMm: 5.0,
        },
        autoBracing: createDefaultAutoBracingSettings(),
        autoSupport: {
            ...createDefaultAutoSupportSettings(),
            areaPerSupportMm2: 5,
            sizingPreset: 'anchor',
            islandCoverageSlider: 0.30,
            supportAllIslands: false,
            supportAllMinimaIslands: false,
            suppressTrivialOverhangLedges: true,
        },
        devToolsEnabled: false,
        devTools: createDefaultSettings().devTools,
        debugSimpleSupportRender: false,
        navigationDiscsOnly: false,
    },
};

// --- Store ---

// --- Store ---

/** Built-in preset definitions — the canonical default detail/structure/
 *  anchor values (auto-support sizing derives its bands from these). */
export { DETAIL_PRESET, STRUCTURE_PRESET, ANCHOR_PRESET };

const PRESET_STORAGE_KEY = 'support-presets-v1';
const ACTIVE_PRESET_STORAGE_KEY = 'support-active-preset-id-v1';
const SUPPORT_SETTINGS_STORAGE_KEY = 'support-settings';
const LEGACY_CUSTOM_IDS = new Set(['custom1', 'custom2', 'custom3']);

const presets: PresetCollection = loadPresetsFromStorage();

function loadPresetsFromStorage(): PresetCollection {
    const defaults: PresetCollection = {
        byId: {
            detail: DETAIL_PRESET,
            structure: STRUCTURE_PRESET,
            anchor: ANCHOR_PRESET,
        },
        allIds: ['detail', 'structure', 'anchor'],
        activePresetId: 'structure',
    };

    if (typeof window === 'undefined') return defaults;

    try {
        let resolvedActiveFromStorage = false;
        const stored = localStorage.getItem(PRESET_STORAGE_KEY);
        if (stored) {
            const parsed = JSON.parse(stored);
            // A factory preset's auto-support block pins defaults the same way the
            // code defaults do, so it carries the batch it was written at: a
            // preset saved since the last migration keeps whatever it holds.
            const writtenAtVersion = readWrittenDefaultsVersion(parsed);

            // Merge stored presets into defaults (preserves new structure if code updates)
            // But allows stored names/settings to win.
            defaults.allIds.forEach(id => {
                if (parsed.byId && parsed.byId[id]) {
                    const parsedPreset = parsed.byId[id];
                    const fallbackPreset = defaults.byId[id];
                    defaults.byId[id] = {
                        ...fallbackPreset,
                        name: parsedPreset.name || fallbackPreset.name,
                        // A stored `null` means the user unpinned it; a missing
                        // key is a record from before slots existed, where the
                        // factory slot still applies.
                        pinnedSlot: parsedPreset.pinnedSlot === undefined
                            ? fallbackPreset.pinnedSlot
                            : parsedPreset.pinnedSlot,
                        settings: migrateFactoryPresetAutoSupport(
                            migrateLegacyPresetAutoSupport(
                                parsedPreset.settings,
                                fallbackPreset.settings,
                            ),
                            fallbackPreset.settings,
                            writtenAtVersion,
                        ),
                        updatedAt: parsedPreset.updatedAt,
                    };
                }
            });

            // Recover dynamically-created custom presets from storage.
            if (parsed.byId && typeof parsed.byId === 'object') {
                Object.entries(parsed.byId as Record<string, SupportPreset>).forEach(([id, parsedPreset]) => {
                    if (LEGACY_CUSTOM_IDS.has(id)) return;
                    if (!parsedPreset || defaults.byId[id] || parsedPreset.isBuiltIn) return;

                    defaults.byId[id] = {
                        ...parsedPreset,
                        id,
                        name: parsedPreset.name || 'Custom Preset',
                        description: parsedPreset.description || 'User custom preset',
                        icon: parsedPreset.icon || '👤',
                        isBuiltIn: false,
                        pinnedSlot: parsedPreset.pinnedSlot ?? undefined,
                        // A user's own preset is their artifact: its block is what
                        // they made, not a copy of a shipped default, so the
                        // default-migration table does not touch it. Only the
                        // factory presets above follow the code.
                        settings: normalizePresetSettings(
                            parsedPreset.settings,
                            createDefaultSettings(),
                        ),
                        updatedAt: parsedPreset.updatedAt,
                    };

                    if (!defaults.allIds.includes(id)) {
                        defaults.allIds.push(id);
                    }
                });
            }

            // The stored order is the rail's order, and a reorder is only a
            // preference if it survives a reload. The recovery loop above
            // appends custom ids in `byId` order, which is creation order, not
            // the order the user arranged them in.
            if (Array.isArray(parsed.allIds)) {
                const ordered = (parsed.allIds as string[]).filter((id) => Boolean(defaults.byId[id]));
                const rest = defaults.allIds.filter((id) => !ordered.includes(id));
                defaults.allIds = [...ordered, ...rest];
            }

            // One preset per slot. A stored record can claim the slot a factory
            // preset just re-took, and the rail reads the first claimant, so the
            // loser leaves the rail rather than sharing it.
            const claimedSlots = new Set<number>();
            defaults.allIds.forEach((id) => {
                const preset = defaults.byId[id];
                if (!preset || preset.pinnedSlot == null) return;
                if (claimedSlots.has(preset.pinnedSlot)) {
                    defaults.byId[id] = { ...preset, pinnedSlot: null };
                    return;
                }
                claimedSlots.add(preset.pinnedSlot);
            });

            // Restore active ID if valid
            if (parsed.activePresetId && defaults.byId[parsed.activePresetId]) {
                defaults.activePresetId = parsed.activePresetId;
                resolvedActiveFromStorage = true;
            } else {
                const storedActivePresetId = localStorage.getItem(ACTIVE_PRESET_STORAGE_KEY);
                if (storedActivePresetId && defaults.byId[storedActivePresetId]) {
                    defaults.activePresetId = storedActivePresetId;
                    resolvedActiveFromStorage = true;
                }
            }
        }

        // Fallback: infer active preset from persisted settings when explicit active id
        // is missing/invalid (older or stale localStorage cases).
        if (!resolvedActiveFromStorage) {
            const storedSettingsRaw = localStorage.getItem(SUPPORT_SETTINGS_STORAGE_KEY);
            if (storedSettingsRaw) {
                const parsedSettings = JSON.parse(storedSettingsRaw) as Partial<SupportSettings>;
                const normalizedCurrent = normalizePresetSettings(parsedSettings, createDefaultSettings());
                for (const id of defaults.allIds) {
                    const preset = defaults.byId[id];
                    if (!preset) continue;
                    if (doesPresetMatchSettings(preset.settings, normalizedCurrent, {
                        includeCustomProfileFields: !isFactoryPresetId(id),
                    })) {
                        defaults.activePresetId = id;
                        break;
                    }
                }
            }
        }
    } catch (err) {
        console.error('[PresetStore] Failed to load presets:', err);
    }

    return defaults;
}

function savePresetsToStorage() {
    if (typeof window === 'undefined') return;
    try {
        localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify({
            ...presets,
            // The batch this blob was written at, so a later auto-support default
            // change knows which stored factory presets are still ours (see
            // defaultMigrations). The live `support-settings` blob carries no
            // such field: the studio's settings are never migrated.
            [SUPPORT_DEFAULTS_VERSION_KEY]: CURRENT_AUTO_SUPPORT_DEFAULTS_VERSION,
        }));
        if (presets.activePresetId) {
            localStorage.setItem(ACTIVE_PRESET_STORAGE_KEY, presets.activePresetId);
        } else {
            localStorage.removeItem(ACTIVE_PRESET_STORAGE_KEY);
        }
    } catch (err) {
        console.error('[PresetStore] Failed to save presets:', err);
    }
}

type PresetListener = () => void;
const listeners = new Set<PresetListener>();

function notify() {
    listeners.forEach((listener) => {
        try {
            listener();
        } catch (err) {
            console.error('[PresetStore] listener error', err);
        }
    });
}

// --- Getters ---

export function getActivePreset(): SupportPreset | null {
    if (!presets.activePresetId) return null;
    return presets.byId[presets.activePresetId] || null;
}

export function getPresetList(): SupportPreset[] {
    return presets.allIds.map((id) => presets.byId[id]).filter(Boolean);
}

export function getPinnedPresets(): SupportPreset[] {
    return presets.allIds
        .map((id) => presets.byId[id])
        .filter((p): p is SupportPreset => Boolean(p && p.pinnedSlot != null))
        .sort((a, b) => (a.pinnedSlot ?? 99) - (b.pinnedSlot ?? 99));
}

export function getUnpinnedPresets(): SupportPreset[] {
    return presets.allIds
        .map((id) => presets.byId[id])
        .filter((p): p is SupportPreset => Boolean(p && p.pinnedSlot == null));
}

export function getPresetForPinnedSlot(slot: number): SupportPreset | null {
    for (const preset of Object.values(presets.byId)) {
        if (preset.pinnedSlot === slot) return preset;
    }
    return null;
}

export function setPresetPinnedSlot(id: string, slot: number | null): void {
    if (!presets.byId[id]) {
        console.warn('[PresetStore] Cannot pin, preset not found:', id);
        return;
    }

    // If assigning a slot, unassign any other preset that currently has it
    if (slot != null) {
        for (const other of Object.values(presets.byId)) {
            if (other.id !== id && other.pinnedSlot === slot) {
                other.pinnedSlot = null;
            }
        }
    }

    presets.byId[id] = {
        ...presets.byId[id],
        // `null`, not `undefined`: the storage round trip drops an absent key,
        // and the loader cannot then tell "unpinned" from "written before
        // slots existed", so unpinning a factory preset came back on reload.
        pinnedSlot: slot,
    };

    savePresetsToStorage();
    notify();
}

/**
 * Moves a preset in front of `beforeId`, or to the end of the rail when that is
 * null. Slot order comes from the slot number, so this only orders the list of
 * unpinned presets.
 */
export function movePresetBefore(id: string, beforeId: string | null): void {
    if (id === beforeId || !presets.byId[id]) return;
    if (beforeId != null && !presets.byId[beforeId]) return;

    const rest = presets.allIds.filter((presetId) => presetId !== id);
    const at = beforeId == null ? rest.length : rest.indexOf(beforeId);
    if (at < 0) return;

    rest.splice(at, 0, id);
    presets.allIds = rest;

    savePresetsToStorage();
    notify();
}

export function getPresetById(id: string): SupportPreset | undefined {
    return presets.byId[id];
}

function isFactoryPresetId(id: string): boolean {
    return id === 'detail' || id === 'structure' || id === 'anchor';
}

function doesPresetMatchSettings(
    presetSettings: SupportSettings,
    current: SupportSettings,
    options?: { includeCustomProfileFields?: boolean },
): boolean {
    const baseMatch = (
        current.tip.shape === presetSettings.tip.shape
        && current.tip.contactDiameterMm === presetSettings.tip.contactDiameterMm
        && current.tip.bodyDiameterMm === presetSettings.tip.bodyDiameterMm
        && current.tip.lengthMm === presetSettings.tip.lengthMm
        && current.tip.penetrationMm === presetSettings.tip.penetrationMm
        && (current.tip.breakpointMm ?? 0) === (presetSettings.tip.breakpointMm ?? 0)
        && JSON.stringify(current.shaft) === JSON.stringify(presetSettings.shaft)
        && JSON.stringify(current.roots) === JSON.stringify(presetSettings.roots)
        && JSON.stringify(current.baseFlare) === JSON.stringify(presetSettings.baseFlare)
    );
    if (!baseMatch) return false;
    if (options?.includeCustomProfileFields) {
        return (
            current.tip.coneAngleMode === presetSettings.tip.coneAngleMode
            && current.tip.adaptiveConeAngleOffsetDeg === presetSettings.tip.adaptiveConeAngleOffsetDeg
            && current.tip.coneAngleDeg === presetSettings.tip.coneAngleDeg
            && JSON.stringify(current.joint) === JSON.stringify(presetSettings.joint)
            && JSON.stringify(current.meshToMesh) === JSON.stringify(presetSettings.meshToMesh)
        );
    }
    return true;
}

export function isPresetDirtyForSettings(presetId: string | null | undefined, current: SupportSettings): boolean {
    if (!presetId) return false;
    const preset = presets.byId[presetId];
    if (!preset) return false;
    return !doesPresetMatchSettings(preset.settings, current, {
        includeCustomProfileFields: !isFactoryPresetId(presetId),
    });
}

export function findMatchingPresetIdForSettings(current: SupportSettings): string | null {
    for (const id of presets.allIds) {
        const preset = presets.byId[id];
        if (!preset) continue;
        if (doesPresetMatchSettings(preset.settings, current, {
            includeCustomProfileFields: !isFactoryPresetId(id),
        })) {
            return id;
        }
    }
    return null;
}

// --- Setters ---

// Fields to EXCLUDE from being overwritten by a preset application
// and EXCLUDE from being saved into a preset from current settings.
// - Grid: User wants this independent.
// - Cone Control Angle: User wants this independent.
// - (Raft is managed separately, so not an issue here)

export function checkPresetDrift(current: SupportSettings): void {
    const activeId = presets.activePresetId;
    if (!activeId || !presets.byId[activeId]) return; // No preset active

    const presetSettings = presets.byId[activeId].settings;

    // Deep compare ESSENTIAL fields only.
    // Exclude: grid (And raft is separate)

    const isDifferent =
        // Tip
        current.tip.shape !== presetSettings.tip.shape ||
        current.tip.contactDiameterMm !== presetSettings.tip.contactDiameterMm ||
        current.tip.bodyDiameterMm !== presetSettings.tip.bodyDiameterMm ||
        current.tip.lengthMm !== presetSettings.tip.lengthMm ||
        current.tip.penetrationMm !== presetSettings.tip.penetrationMm ||
        current.tip.breakpointMm !== presetSettings.tip.breakpointMm ||
        current.tip.coneAngleMode !== presetSettings.tip.coneAngleMode ||
        current.tip.adaptiveConeAngleOffsetDeg !== presetSettings.tip.adaptiveConeAngleOffsetDeg ||
        current.tip.coneAngleDeg !== presetSettings.tip.coneAngleDeg ||
        // Shaft
        JSON.stringify(current.shaft) !== JSON.stringify(presetSettings.shaft) ||
        // Roots
        JSON.stringify(current.roots) !== JSON.stringify(presetSettings.roots) ||
        // Base Flare
        JSON.stringify(current.baseFlare) !== JSON.stringify(presetSettings.baseFlare) ||
        // Joint
        JSON.stringify(current.joint) !== JSON.stringify(presetSettings.joint) ||
        // Mesh to Mesh
        JSON.stringify(current.meshToMesh) !== JSON.stringify(presetSettings.meshToMesh);

    if (isDifferent) {
        // Keep the current preset selected even when values drift.
        // UX requirement: no "unselected" preset state in the trunk preset dropdown.
        return;
    }
}

export function applyPresetToSettings(
    presetSettings: SupportSettings,
    current: SupportSettings,
    options?: { restoreCustomProfileFields?: boolean },
): SupportSettings {
    const restoreCustom = options?.restoreCustomProfileFields === true;
    return {
        ...presetSettings,
        tip: restoreCustom
            ? { ...presetSettings.tip }
            : {
                ...presetSettings.tip,
                coneAngleMode: current.tip.coneAngleMode,
                adaptiveConeAngleOffsetDeg: current.tip.adaptiveConeAngleOffsetDeg,
                coneAngleDeg: current.tip.coneAngleDeg,
            },
        // Preserve current Grid settings
        grid: {
            ...current.grid, // Use current, ignore preset
        },
        meshToMesh: restoreCustom
            ? { ...presetSettings.meshToMesh }
            : { ...current.meshToMesh },
        // Preserve current Auto Bracing settings
        autoBracing: {
            ...current.autoBracing,
        },
        // Preserve current Auto Supports settings. Trunk presets are sizing/
        // geometry profiles; auto-support density is owned by the Auto
        // Support panel (whose light/medium/heavy quick-select writes it via
        // updateAutoSupportSettings before calling this), never by the
        // trunk-preset dropdown.
        autoSupport: {
            ...current.autoSupport,
        },
        devToolsEnabled: current.devToolsEnabled,
        devTools: {
            ...current.devTools,
        },
        // Preserve the navigation view across trunk preset switches (dropdown
        // clicks and hotkeys 1/2/3).
        navigationDiscsOnly: current.navigationDiscsOnly,
        debugSimpleSupportRender: current.debugSimpleSupportRender,
    };
}

export function setActivePreset(id: string | null): void {
    if (id === null) {
        presets.activePresetId = 'structure';
        savePresetsToStorage();
        notify();
        return;
    }

    if (!presets.byId[id]) {
        console.warn('[PresetStore] Preset not found:', id);
        return;
    }
    presets.activePresetId = id;

    // Apply preset settings to current settings
    // BUT preserve specific "excluded" fields from the CURRENT settings
    const preset = presets.byId[id];
    const current = getSettings();

    setSettings(applyPresetToSettings(preset.settings, current, {
        restoreCustomProfileFields: !isFactoryPresetId(id),
    }));

    // Keep selected preset + persisted settings in sync across app restarts.
    // Without this, active preset can persist while support-settings storage
    // still holds older values, which produces a false "dirty" state on load.
    saveSettingsToLocalStorage();

    savePresetsToStorage();
    notify();
    console.log('[PresetStore] Active preset:', id);
}

export function savePreset(id: string): void {
    if (!presets.byId[id]) {
        console.warn('[PresetStore] Cannot save, preset not found:', id);
        return;
    }

    const current = getSettings();
    const existingPreset = presets.byId[id];

    // Create new settings object from current
    // BUT restore the "excluded" fields from the EXISTING preset (or defaults)
    // so that saving current settings doesn't pollute the preset with grid/cone values.
    const newSettings: SupportSettings = {
        ...current,
        grid: {
            ...existingPreset.settings.grid, // Keep what was in the preset
        },
        autoBracing: {
            ...existingPreset.settings.autoBracing,
        },
        autoSupport: {
            ...existingPreset.settings.autoSupport,
        },
    };

    presets.byId[id] = {
        ...existingPreset,
        settings: newSettings,
        updatedAt: Date.now(),
    };

    if (presets.activePresetId === id) {
        saveSettingsToLocalStorage();
    }
    savePresetsToStorage();
    notify();
    console.log('[PresetStore] Saved settings to preset:', id);
}

/**
 * Deletes several presets in one write, so a multi-selection delete persists
 * and notifies once.
 */
export function deletePresets(ids: readonly string[]): void {
    const present = ids.filter((id) => Boolean(presets.byId[id]));
    if (present.length === 0) return;

    present.forEach((id) => { delete presets.byId[id]; });
    const removed = new Set(present);
    presets.allIds = presets.allIds.filter((id) => !removed.has(id));
    if (presets.activePresetId && removed.has(presets.activePresetId)) {
        presets.activePresetId = presets.allIds[0] ?? null;
    }

    savePresetsToStorage();
    notify();
    console.log('[PresetStore] Deleted presets:', present.join(', '));
}

export function renamePreset(id: string, newName: string): void {
    if (!presets.byId[id]) {
        console.warn('[PresetStore] Cannot rename, preset not found:', id);
        return;
    }

    const uniqueName = ensureUniqueName(newName, id);

    presets.byId[id] = {
        ...presets.byId[id],
        name: uniqueName,
    };

    savePresetsToStorage();
    notify();
}

export function updateCustomPresetMetadata(id: string, name: string, description: string): void {
    if (!presets.byId[id]) {
        console.warn('[PresetStore] Cannot update preset metadata, preset not found:', id);
        return;
    }

    // All presets are now editable (no built-in lock)

    const uniqueName = ensureUniqueName(name, id);
    const sanitizedDescription = sanitizePresetDescription(description);

    presets.byId[id] = {
        ...presets.byId[id],
        name: uniqueName,
        description: sanitizedDescription,
    };

    savePresetsToStorage();
    notify();
}

function sanitizePresetName(name: string): string {
    const trimmed = name.trim();
    return trimmed.length > 0 ? trimmed : 'Custom Preset';
}

function sanitizePresetDescription(description: string): string {
    const trimmed = description.trim();
    return trimmed.length > 0 ? trimmed : 'User custom preset';
}

function ensureUniqueName(desiredName: string, excludeId?: string): string {
    const base = desiredName.trim().length > 0 ? desiredName.trim() : 'Custom Preset';
    let name = base;
    let counter = 1;

    const exists = (candidate: string) => {
        const lower = candidate.toLowerCase();
        return Object.values(presets.byId).some((p) => p.id !== excludeId && p.name.toLowerCase() === lower);
    };

    while (exists(name)) {
        counter += 1;
        name = `${base} (${counter})`;
    }

    return name;
}

function makeCustomPresetId(): string {
    return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createPreset(name: string): SupportPreset {
    const id = makeCustomPresetId();
    const current = getSettings();

    const sanitized = sanitizePresetName(name);
    const uniqueName = ensureUniqueName(sanitized);

    const preset: SupportPreset = {
        id,
        name: uniqueName,
        description: 'User custom preset',
        icon: '👤',
        isBuiltIn: false,
        settings: normalizePresetSettings(current, createDefaultSettings()),
        updatedAt: Date.now(),
    };

    presets.byId[id] = preset;
    presets.allIds = [...presets.allIds, id];
    presets.activePresetId = id;

    saveSettingsToLocalStorage();
    savePresetsToStorage();
    notify();
    return preset;
}

export function restoreFactoryDefaults(): void {
    // Reset factory presets to their original definitions and re-pin to slots 1-3
    const factoryPresets: Record<string, SupportPreset> = {
        detail: { ...DETAIL_PRESET, pinnedSlot: 1 },
        structure: { ...STRUCTURE_PRESET, pinnedSlot: 2 },
        anchor: { ...ANCHOR_PRESET, pinnedSlot: 3 },
    };

    (['detail', 'structure', 'anchor'] as const).forEach((id) => {
        presets.byId[id] = {
            ...factoryPresets[id],
            settings: normalizePresetSettings(
                factoryPresets[id].settings,
                createDefaultSettings(),
            ),
        };
    });

    // Unpin all user-created presets (anything that isn't detail/structure/anchor)
    presets.allIds.forEach((id) => {
        if (id === 'detail' || id === 'structure' || id === 'anchor') return;
        const preset = presets.byId[id];
        if (preset) {
            presets.byId[id] = { ...preset, pinnedSlot: null };
        }
    });

    // Ensure factory IDs are first in the ordering
    const factoryIds = ['detail', 'structure', 'anchor'];
    const userIds = presets.allIds.filter((id) => !factoryIds.includes(id));
    presets.allIds = [...factoryIds, ...userIds];

    savePresetsToStorage();
    notify();
    console.log('[PresetStore] Restored factory defaults, unpinned user presets');
}

export function deletePreset(id: string): void {
    if (!presets.byId[id]) {
        console.warn('[PresetStore] Cannot delete, preset not found:', id);
        return;
    }

    // All presets are now deletable (no built-in lock)

    // Remove from byId and allIds
    delete presets.byId[id];
    presets.allIds = presets.allIds.filter((pid) => pid !== id);

    // If deleted preset was active, fall back to first available
    if (presets.activePresetId === id) {
        presets.activePresetId = presets.allIds[0] ?? null;
    }

    savePresetsToStorage();
    notify();
    console.log('[PresetStore] Deleted preset:', id);
}

// --- Subscription ---

export function subscribeToPresets(listener: PresetListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
