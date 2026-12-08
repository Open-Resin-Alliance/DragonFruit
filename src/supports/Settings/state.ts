/**
 * Support Settings State
 * 
 * Centralized store for current support settings.
 * Uses a simple subscription pattern for React integration.
 */

import {
    SupportSettings,
    createDefaultSettings,
    normalizeDevToolsSettings,
} from './types';
import {
    DEFAULT_GRID_SPACING_MM,
    DEFAULT_ROOTS_CONE_HEIGHT_MM,
    DEFAULT_ROOTS_DIAMETER_MM,
    DEFAULT_ROOTS_DISK_HEIGHT_MM,
    DEFAULT_SHAFT_DIAMETER_MM,
    DEFAULT_TIP_CONTACT_DIAMETER_MM,
    DEFAULT_TIP_LENGTH_MM,
    SUPPORT_PROFILE_LIMITS,
} from './defaults';
import {
    applyAutoBracingSettingsPatch,
    normalizeAutoBracingSettings,
} from '../autoBracing/settings';
import {
    applyAutoSupportSettingsPatch,
    normalizeAutoSupportSettings,
    type AutoSupportDiagnosticKey,
} from '../autoSupport/settings';
import { SUPPORT_DEFAULTS_VERSION_KEY } from './defaultMigrations';


// --- Store ---

let currentSettings: SupportSettings = createDefaultSettings();

function coerceNumber(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function coerceBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

/** Clamp a field to its `SUPPORT_PROFILE_LIMITS` range; non-finite falls back. */
function clampToRange(value: unknown, fallback: number, range: { min: number; max: number }): number {
    return Math.min(range.max, Math.max(range.min, coerceNumber(value, fallback)));
}

/**
 * Apply the General tab's field limits to a profile set. Runs on every write —
 * including presets, imported scenes and plugin calls — so no path can hand a
 * negative diameter or length to the geometry builders.
 */
function clampProfileFields(settings: SupportSettings): SupportSettings {
    return {
        ...settings,
        tip: {
            ...settings.tip,
            contactDiameterMm: clampToRange(settings.tip.contactDiameterMm, DEFAULT_TIP_CONTACT_DIAMETER_MM, SUPPORT_PROFILE_LIMITS.tip.contactDiameterMm),
            lengthMm: clampToRange(settings.tip.lengthMm, DEFAULT_TIP_LENGTH_MM, SUPPORT_PROFILE_LIMITS.tip.lengthMm),
            // 30 mirrors the fallback the General tab uses when the offset is unset.
            adaptiveConeAngleOffsetDeg: clampToRange(settings.tip.adaptiveConeAngleOffsetDeg, 30, SUPPORT_PROFILE_LIMITS.tip.adaptiveConeAngleOffsetDeg),
        },
        shaft: {
            ...settings.shaft,
            diameterMm: clampToRange(settings.shaft.diameterMm, DEFAULT_SHAFT_DIAMETER_MM, SUPPORT_PROFILE_LIMITS.shaft.diameterMm),
        },
        roots: {
            ...settings.roots,
            diameterMm: clampToRange(settings.roots.diameterMm, DEFAULT_ROOTS_DIAMETER_MM, SUPPORT_PROFILE_LIMITS.roots.diameterMm),
            diskHeightMm: clampToRange(settings.roots.diskHeightMm, DEFAULT_ROOTS_DISK_HEIGHT_MM, SUPPORT_PROFILE_LIMITS.roots.diskHeightMm),
            coneHeightMm: clampToRange(settings.roots.coneHeightMm, DEFAULT_ROOTS_CONE_HEIGHT_MM, SUPPORT_PROFILE_LIMITS.roots.coneHeightMm),
        },
    };
}

function mergeWithDefaults(settings: SupportSettings): SupportSettings {
    const defaults = createDefaultSettings();
    const legacyForceConeAngleEnabled = (settings as any)?.tip?.forceConeAngleEnabled;

    const mergedTip: SupportSettings['tip'] = { ...defaults.tip, ...settings.tip };
    if (mergedTip.coneAngleMode == null && legacyForceConeAngleEnabled === true) {
        mergedTip.coneAngleMode = 'locked';
    }

    const rawGrid = settings.grid as Partial<SupportSettings['grid']> | undefined;
    const rawAutoSupport = settings.autoSupport as Partial<SupportSettings['autoSupport']> | undefined;
    const mergedGridRaw: SupportSettings['grid'] = { ...defaults.grid, ...rawGrid };
    const normalizedGridEnabled = coerceBoolean(mergedGridRaw.enabled, defaults.grid.enabled);
    const normalizedGridSpacingMm = clampToRange(mergedGridRaw.spacingMm, defaults.grid.spacingMm, { min: 1, max: 10 });

    const autoSupportHasGridEnabled = typeof rawAutoSupport?.gridSupportRoots === 'boolean';
    const autoSupportHasGridSpacing = typeof rawAutoSupport?.gridSpacingMm === 'number' && Number.isFinite(rawAutoSupport.gridSpacingMm);

    const mergedAutoSupport = normalizeAutoSupportSettings({
        ...defaults.autoSupport,
        ...(rawAutoSupport ?? {}),
        gridSupportRoots: autoSupportHasGridEnabled ? rawAutoSupport.gridSupportRoots : normalizedGridEnabled,
        gridSpacingMm: autoSupportHasGridSpacing ? rawAutoSupport.gridSpacingMm : normalizedGridSpacingMm,
    });

    const mergedGrid: SupportSettings['grid'] = {
        enabled: mergedAutoSupport.gridSupportRoots,
        spacingMm: mergedAutoSupport.gridSpacingMm,
        minBranchAngleDeg: coerceNumber(mergedGridRaw.minBranchAngleDeg, defaults.grid.minBranchAngleDeg),
        attachSearchStepMm: coerceNumber(mergedGridRaw.attachSearchStepMm, defaults.grid.attachSearchStepMm),
        minRoutedTrunkAngleDeg: coerceNumber(mergedGridRaw.minRoutedTrunkAngleDeg, defaults.grid.minRoutedTrunkAngleDeg),
    };

    const mergedAutoBracing = normalizeAutoBracingSettings({
        ...defaults.autoBracing,
        ...((settings as any).autoBracing ?? {}),
    });

    return clampProfileFields({
        ...defaults,
        ...settings,
        tip: mergedTip,
        shaft: {
            ...defaults.shaft,
            ...settings.shaft,
            routingAlgorithm: (settings.shaft?.routingAlgorithm === 'astar') ? 'astar' : 'potential',
        },
        roots: { ...defaults.roots, ...settings.roots },
        baseFlare: { ...defaults.baseFlare, ...settings.baseFlare },
        joint: { ...defaults.joint, ...settings.joint },
        grid: mergedGrid,
        meshToMesh: { ...defaults.meshToMesh, ...(settings as any).meshToMesh },
        autoBracing: mergedAutoBracing,
        autoSupport: mergedAutoSupport,
        devToolsEnabled: coerceBoolean(settings.devToolsEnabled, defaults.devToolsEnabled),
        devTools: normalizeDevToolsSettings(settings.devTools, defaults.devTools),
        debugSimpleSupportRender: typeof settings.debugSimpleSupportRender === 'boolean' ? settings.debugSimpleSupportRender : defaults.debugSimpleSupportRender,
        navigationDiscsOnly: typeof settings.navigationDiscsOnly === 'boolean' ? settings.navigationDiscsOnly : defaults.navigationDiscsOnly,
    });
}

type SettingsListener = () => void;
const listeners = new Set<SettingsListener>();

function notify() {
    listeners.forEach((listener) => {
        try {
            listener();
        } catch (err) {
            console.error('[SettingsStore] listener error', err);
        }
    });
}

// --- Getters ---

export function getSettings(): SupportSettings {
    return currentSettings;
}

export function getTipProfile() {
    return currentSettings.tip;
}

export function getShaftProfile() {
    return currentSettings.shaft;
}

export function getRootsProfile() {
    return currentSettings.roots;
}

export function getBaseFlareProfile() {
    return currentSettings.baseFlare;
}

export function getJointProfile() {
    return currentSettings.joint;
}

export function getGridSettings() {
    return currentSettings.grid;
}

export function getMeshToMeshSettings() {
    return currentSettings.meshToMesh;
}

export function getAutoBracingSettings() {
    return currentSettings.autoBracing;
}

export function getAutoSupportSettings() {
    return currentSettings.autoSupport;
}

export interface ScopedTipConeOverrides {
    minAllowedSurfaceAngleFromUpDeg?: number;
    maxConeAxisDeviationDeg?: number;
}

let scopedTipConeOverrides: ScopedTipConeOverrides | undefined;

export function getScopedTipConeOverrides(): ScopedTipConeOverrides | undefined {
    return scopedTipConeOverrides;
}

export function withScopedTipConePolicy<T>(
    coneAngleMode: 'normal' | 'adaptive' | 'locked',
    adaptiveConeAngleOffsetDeg: number,
    fn: () => T,
    overrides?: ScopedTipConeOverrides,
): T {
    const prev = currentSettings;
    const prevOverrides = scopedTipConeOverrides;
    currentSettings = {
        ...prev,
        tip: {
            ...prev.tip,
            coneAngleMode,
            adaptiveConeAngleOffsetDeg: Math.max(
                prev.tip.adaptiveConeAngleOffsetDeg ?? 30,
                adaptiveConeAngleOffsetDeg,
            ),
        },
    };
    scopedTipConeOverrides = overrides;
    try {
        return fn();
    } finally {
        currentSettings = prev;
        scopedTipConeOverrides = prevOverrides;
    }
}

// --- Setters ---

export function setSettings(settings: SupportSettings): void {
    const gridChanged =
        settings.grid?.enabled !== currentSettings.grid.enabled
        || settings.grid?.spacingMm !== currentSettings.grid.spacingMm;
    const autoGridChanged =
        settings.autoSupport?.gridSupportRoots !== currentSettings.autoSupport.gridSupportRoots
        || settings.autoSupport?.gridSpacingMm !== currentSettings.autoSupport.gridSpacingMm;
    const reconciled: SupportSettings = gridChanged && !autoGridChanged
        ? {
            ...settings,
            autoSupport: {
                ...settings.autoSupport,
                gridSupportRoots: settings.grid.enabled,
                gridSpacingMm: settings.grid.spacingMm,
            },
        }
        : settings;
    const merged = mergeWithDefaults(reconciled);
    // Clamp contact cone body diameter so it never exceeds the trunk diameter
    if (merged.tip.bodyDiameterMm > merged.shaft.diameterMm) {
        merged.tip.bodyDiameterMm = merged.shaft.diameterMm;
    }
    currentSettings = merged;
    notify();
}

export function updateTipProfile(tip: Partial<SupportSettings['tip']>): void {
    const mergedTip = { ...currentSettings.tip, ...tip };
    // Clamp contact cone body diameter so it never exceeds the trunk diameter
    if (mergedTip.bodyDiameterMm > currentSettings.shaft.diameterMm) {
        mergedTip.bodyDiameterMm = currentSettings.shaft.diameterMm;
    }
    currentSettings = clampProfileFields({
        ...currentSettings,
        tip: mergedTip,
    });
    notify();
}

export function updateShaftProfile(shaft: Partial<SupportSettings['shaft']>): void {
    // Clamp first, then mirror the accepted diameter onto the cone body: clamping
    // after the sync would leave a body diameter wider than the trunk.
    const next = clampProfileFields({
        ...currentSettings,
        shaft: { ...currentSettings.shaft, ...shaft },
    });
    const shouldSyncTipBodyDiameter = typeof shaft.diameterMm === 'number' && Number.isFinite(shaft.diameterMm) && shaft.diameterMm > 0;

    currentSettings = shouldSyncTipBodyDiameter
        ? { ...next, tip: { ...next.tip, bodyDiameterMm: next.shaft.diameterMm } }
        : next;
    notify();
}

export function updateRootsProfile(roots: Partial<SupportSettings['roots']>): void {
    currentSettings = clampProfileFields({
        ...currentSettings,
        roots: { ...currentSettings.roots, ...roots },
    });
    notify();
}

export function updateBaseFlareProfile(baseFlare: Partial<SupportSettings['baseFlare']>): void {
    currentSettings = {
        ...currentSettings,
        baseFlare: { ...currentSettings.baseFlare, ...baseFlare },
    };
    notify();
}

export function updateJointProfile(joint: Partial<SupportSettings['joint']>): void {
    currentSettings = {
        ...currentSettings,
        joint: { ...currentSettings.joint, ...joint },
    };
    notify();
}

export function updateGridSettings(grid: Partial<SupportSettings['grid']>): void {
    const nextGrid = { ...currentSettings.grid, ...grid };
    const autoSupportGridPatch: Partial<SupportSettings['autoSupport']> = {};
    if (grid.enabled !== undefined) autoSupportGridPatch.gridSupportRoots = nextGrid.enabled;
    if (grid.spacingMm !== undefined) autoSupportGridPatch.gridSpacingMm = nextGrid.spacingMm;
    currentSettings = mergeWithDefaults({
        ...currentSettings,
        grid: nextGrid,
        autoSupport: {
            ...currentSettings.autoSupport,
            ...autoSupportGridPatch,
        },
    });
    saveSettingsToLocalStorage();
    notify();
}

export function updateMeshToMeshSettings(meshToMesh: Partial<SupportSettings['meshToMesh']>): void {
    currentSettings = {
        ...currentSettings,
        meshToMesh: { ...currentSettings.meshToMesh, ...meshToMesh },
    };
    notify();
}

export function updateAutoBracingSettings(autoBracing: Partial<SupportSettings['autoBracing']>): void {
    currentSettings = {
        ...currentSettings,
        autoBracing: applyAutoBracingSettingsPatch(currentSettings.autoBracing, autoBracing),
    };
    saveSettingsToLocalStorage();
    notify();
}

export function restorePreEditGeometrySettings(
    saved: SupportSettings,
    live: SupportSettings,
): SupportSettings {
    return {
        ...live,
        tip: { ...saved.tip },
        shaft: { ...saved.shaft },
        roots: { ...saved.roots },
        baseFlare: { ...saved.baseFlare },
        joint: { ...saved.joint },
    };
}

export function updateAutoSupportSettings(autoSupport: Partial<SupportSettings['autoSupport']>): void {
    const nextAutoSupport = applyAutoSupportSettingsPatch(currentSettings.autoSupport, autoSupport);
    const shouldMirrorGrid =
        autoSupport.gridSupportRoots !== undefined
        || autoSupport.gridSpacingMm !== undefined;
    currentSettings = {
        ...currentSettings,
        autoSupport: nextAutoSupport,
        ...(shouldMirrorGrid
            ? {
                grid: {
                    ...currentSettings.grid,
                    enabled: nextAutoSupport.gridSupportRoots,
                    spacingMm: nextAutoSupport.gridSpacingMm,
                },
            }
            : {}),
    };
    saveSettingsToLocalStorage();
    notify();
}

export function updateDevToolsSettings(devTools: Partial<SupportSettings['devTools']>): void {
    currentSettings = {
        ...currentSettings,
        devTools: normalizeDevToolsSettings({ ...currentSettings.devTools, ...devTools }, currentSettings.devTools),
    };
    notify();
}

export function updateDevToolsEnabled(enabled: boolean): void {
    currentSettings = {
        ...currentSettings,
        devToolsEnabled: enabled,
    };
    notify();
}

export function updateDebugSimpleSupportRender(enabled: boolean): void {
    currentSettings = {
        ...currentSettings,
        debugSimpleSupportRender: enabled,
    };
    notify();
}

/**
 * A diagnostic switch from the auto-support settings dialog. Applied the moment
 * it is toggled, not staged for `Save`: it exists to be flipped while reading the
 * scene, and the dialog's dirty state ignores it (see
 * `DIAGNOSTIC_AUTO_SUPPORT_KEYS`). Like `debugSimpleSupportRender` it is not
 * written to storage by itself; the next full save carries it.
 */
export function updateAutoSupportDiagnostic(key: AutoSupportDiagnosticKey, enabled: boolean): void {
    currentSettings = {
        ...currentSettings,
        autoSupport: {
            ...currentSettings.autoSupport,
            [key]: enabled,
        },
    };
    notify();
}

/** The eye button in the Support Studio header: contact discs only, lines for the rest. */
export function updateNavigationDiscsOnly(enabled: boolean): void {
    currentSettings = {
        ...currentSettings,
        navigationDiscsOnly: enabled,
    };
    notify();
}
// --- Subscription ---

export function subscribeToSettings(listener: SettingsListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

// --- React Hook Helper ---

/**
 * For use with useSyncExternalStore:
 * const settings = useSyncExternalStore(subscribeToSettings, getSettings, getSettings);
 */
export function getSettingsSnapshot(): SupportSettings {
    return currentSettings;
}

// --- Persistence ---

const STORAGE_KEY = 'support-settings';

/**
 * Whether this context has the storage the settings persist to. The worker
 * loads this module and has none; tested directly rather than through `window`.
 */
function hasLocalStorageRead(): boolean {
    return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function';
}

function hasLocalStorageWrite(): boolean {
    return typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function';
}

export function saveSettingsToLocalStorage(): void {
    if (!hasLocalStorageWrite()) return;
    try {
        // Exclude dev tools settings from saved state to reset on next app startup
        const toSave = {
            ...currentSettings,
            devToolsEnabled: false,
            devTools: createDefaultSettings().devTools,
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
        console.log('[SettingsStore] Saved to localStorage (DevTools reset)');
    } catch (err) {
        console.error('[SettingsStore] Failed to save:', err);
    }
}

export function loadSettingsFromLocalStorage(): boolean {
    if (!hasLocalStorageRead()) return false;
    try {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (!stored) return false;
        const parsed = JSON.parse(stored) as SupportSettings;
        // An install that ran a build carrying the auto-support defaults table
        // stamped its batch into this blob. The studio's own settings are the
        // user's and are never migrated (see defaultMigrations), so the field is
        // only dropped here: `mergeWithDefaults` spreads what it loads, so a
        // stray key would ride into the live block and back out to storage on the
        // next save.
        delete (parsed as Partial<Record<typeof SUPPORT_DEFAULTS_VERSION_KEY, unknown>>)[SUPPORT_DEFAULTS_VERSION_KEY];
        // Migrate untouched legacy grid default (4.0 mm with grid off) -> 3.0 mm.
        if (
            parsed?.autoSupport?.gridSpacingMm === undefined
            && parsed?.grid?.enabled === false
            && parsed?.grid?.spacingMm === 4
        ) {
            parsed.grid.spacingMm = DEFAULT_GRID_SPACING_MM;
        }
        // Force reset dev tools on load
        parsed.devToolsEnabled = false;
        parsed.devTools = createDefaultSettings().devTools;
        // Force reset routingAlgorithm to potential on launch
        if (parsed.shaft) {
            parsed.shaft.routingAlgorithm = 'potential';
        }
        currentSettings = mergeWithDefaults(parsed);
        notify();
        console.log('[SettingsStore] Loaded from localStorage (DevTools reset)');
        return true;
    } catch (err) {
        console.error('[SettingsStore] Failed to load:', err);
        return false;
    }
}

// --- Initialize ---

loadSettingsFromLocalStorage();
