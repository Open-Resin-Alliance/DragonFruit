import printerPresetsData from '../../../profiles/printers';
import materialTemplatesData from '../../../profiles/materials';
import {
    getPluginRegistryRevision,
    getProfileLocalMaterialSettingsAdapter,
    getInstalledProfilePlugins,
    getRuntimeMaterialTemplates,
    getRuntimePrinterPresets,
    hydratePluginRegistry,
    installExternalProfilePlugin,
    uninstallExternalProfilePlugin,
    type InstalledProfilePlugin,
    type PluginManifest,
} from '@/features/plugins/pluginRegistry';
import {
    normalizeOutputFormat,
    normalizeFormatVersion,
    normalizeSettingsMode,
    normalizeWebcamRotationDeg,
    DEFAULT_WEBCAM_ROTATION_DEG,
} from '@/features/profiles/outputFormatUtils';
import { isExperimentEnabled } from '@/features/experiments/experimentsRegistry';
import { hasWindow } from '@/utils/dom';

export type PrinterOutputFormat = string;
export type PrinterNetworkSupport = string;

export type PrinterNetworkSettings = {
    discoveryEnabled: boolean;
    ipAddress: string;
};

export type PrinterNetworkConnectionState = {
    mode: PrinterNetworkSupport;
    connected: boolean;
    hostName: string;
    ipAddress: string;
    port: number;
    lastCheckedAt: string;
    statusText?: string;
    selectedMaterialId?: string;
    selectedMaterialName?: string;
    selectedMaterialLayerHeightMm?: number;
    selectedMaterialNormalExposureSec?: number;
    selectedMaterialBottomExposureSec?: number;
    selectedMaterialBottomLayerCount?: number;
};

export type PrinterNetworkDevice = PrinterNetworkConnectionState & {
    id: string;
    displayName: string;
    imageDataUrl?: string;
};

export type PrinterPlatformBadge = {
    text: string;
    color?: string;
};

export type PrinterPixelSize = {
    x: number;
    y: number;
};

export type PrinterBitDepth = {
    bits: number;
    description?: string;
};

export type PrinterBuildDimensionMode = 'manual' | 'auto';

/**
 * How a machine handles materials. `single` is the default every printer had
 * before the field existed; `multiTank` marks a machine that carries more than one
 * tank and switches between them. The switching semantics are not defined yet, so
 * nothing but the profile field and its UI depend on this value.
 */
export type PrinterMaterialMode = 'single' | 'multiTank';
export type PrinterWebcamRotationDeg = 0 | 90 | 180 | 270;

export type PrinterPreset = {
    presetId: string;
    profileVersion?: number;
    manufacturer: string;
    name: string;
    family?: string;
    imageAssetPath?: string;
    antiAliasing?: boolean;
    networkSupport?: PrinterNetworkSupport;
    hasCamera?: boolean;
    networkFilter?: string;
    platformBadge?: PrinterPlatformBadge;
    pixelSize?: PrinterPixelSize;
    bitDepth?: PrinterBitDepth;
    buildDimensionMode?: PrinterBuildDimensionMode;
    /** A machine that ships with more than one tank declares it here. */
    materialMode?: PrinterMaterialMode;
    /** How many tanks a Multi-Tank machine carries. */
    tankCount?: number;
    /**
     * Whether the machine works with more than one build plate. Absent means true;
     * false hides the plate name and the plate's side buttons, which are the
     * multi-plate controls.
     */
    allowMultiPlate?: boolean;
    /** The build plate's silhouette: a rectangle (default) or a circle. */
    plateShape?: 'rectangle' | 'circle';
    /**
     * Concrete variant presetIds for a "family" preset (e.g. an Athena II 16K
     * entry that resolves to separate 3-bit / 8-bit variants). When set, the
     * library shows a single card that resolves to one variant on add.
     */
    modelVariants?: string[];
    /**
     * Optional cleaner display name shown on the library card for a family
     * preset, e.g. "Athena II 16K" when `name` is "Athena II 16K · 8-bit".
     * Variant contexts keep using `name`.
     */
    libraryDisplayName?: string;
    /**
     * Optional HTTP path a plugin network adapter can probe to auto-detect
     * which variant a physical printer is running. Absent when the preset has
     * no network-detectable variants.
     */
    modelVariantDetectPath?: string;
    /**
     * Marks a preset as a hidden variant of a family preset — not shown as a
     * standalone library card, but still addable via its presetId.
     */
    isModelVariant?: boolean;
    buildVolumeMm: {
        width: number;
        depth: number;
        height: number;
    };
    safetyMarginMm?: {
        front: number;
        back: number;
        left: number;
        right: number;
    };
    display: {
        resolutionX: number;
        resolutionY: number;
        outputFormat: PrinterOutputFormat;
        formatVersion?: string;
        settingsMode?: string;
        webcamRotationDeg?: PrinterWebcamRotationDeg;
        mirrorX?: boolean;
        mirrorY?: boolean;
    };
};

export type PrinterProfile = {
    id: string;
    name: string;
    manufacturer?: string;
    imageDataUrl?: string;
    antiAliasing?: boolean;
    networkSupport?: PrinterNetworkSupport;
    hasCamera?: boolean;
    networkFilter?: string;
    platformBadge?: PrinterPlatformBadge;
    pixelSize?: PrinterPixelSize;
    bitDepth?: PrinterBitDepth;
    buildDimensionMode?: PrinterBuildDimensionMode;
    materialMode?: PrinterMaterialMode;
    /** How many tanks a Multi-Tank machine carries (2..16). */
    tankCount?: number;
    /** Whether the machine works with more than one build plate. Defaults to true. */
    allowMultiPlate?: boolean;
    /** The build plate's silhouette: a rectangle (default) or a circle. */
    plateShape?: 'rectangle' | 'circle';
    /**
     * Which material sits in each tank, by index. `''` is an unassigned tank; the
     * array is trimmed to `tankCount` and entries are dropped if their material is.
     */
    tankMaterials?: string[];
    /** Free-text notes the user keeps with this machine; never part of a preset. */
    notes?: string;
    officialPresetId?: string;
    officialPresetVersion?: number;
    /** Set when the plugin that contributed this profile's preset was removed. */
    missingPlugin?: { id: string; name: string };
    /**
     * The user chose "None" for network support on a profile whose preset has one.
     * `networkSupport` alone cannot express that: an absent value means "inherit the
     * preset", so without this flag clearing the mode snapped back to the preset's.
     */
    networkSupportDisabled?: boolean;
    isOfficial?: boolean;
    isCustom?: boolean;
    safetyMarginMm?: {
        front: number;
        back: number;
        left: number;
        right: number;
    };
    buildVolumeMm: {
        width: number;
        depth: number;
        height: number;
    };
    display: {
        resolutionX: number;
        resolutionY: number;
        outputFormat: PrinterOutputFormat;
        formatVersion?: string;
        settingsMode?: string;
        webcamRotationDeg?: PrinterWebcamRotationDeg;
        mirrorX?: boolean;
        mirrorY?: boolean;
    };
    network?: PrinterNetworkSettings;
    networkFleet?: PrinterNetworkDevice[];
    activeNetworkDeviceId?: string;
    networkConnection?: PrinterNetworkConnectionState;
};

function normalizeNetworkSupport(value: unknown): PrinterNetworkSupport | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    if (!normalized) return undefined;
    // Keep this permissive so plugin-defined modes remain forward-compatible.
    // Legacy persisted values such as "nanodlp" are preserved.
    return normalized;
}

function sanitizePlatformBadge(input: unknown): PrinterPlatformBadge | undefined {
    const source = (input ?? {}) as any;
    const text = typeof source.text === 'string' ? source.text.trim() : '';
    if (!text) return undefined;

    const color = typeof source.color === 'string' ? source.color.trim() : '';
    return {
        text,
        color: color || undefined,
    };
}

function sanitizePixelSize(input: unknown): PrinterPixelSize | undefined {
    const source = (input ?? {}) as any;
    const x = Number(source.x);
    const y = Number(source.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x <= 0 || y <= 0) {
        return undefined;
    }

    return {
        x,
        y,
    };
}

function sanitizeBitDepth(input: unknown): PrinterBitDepth | undefined {
    const source = (input ?? {}) as any;
    const bits = Number(source.bits);
    if (!Number.isFinite(bits) || bits <= 0) {
        return undefined;
    }

    const description = typeof source.description === 'string' ? source.description.trim() : '';
    return {
        bits: Math.round(bits),
        description: description || undefined,
    };
}

export type LocalMaterialSettingsValue = string | number | boolean;
export type LocalMaterialSettingsMap = Record<string, LocalMaterialSettingsValue>;

export type MaterialAntiAliasingSettings = {
    enableCustomSettings: boolean;
    enableOverride: boolean;
    mode: 'Off' | 'Blur' | '3DAA';
    level: string;
    useCustomLevel: boolean;
    blurBrushRadiusPx: number;
    useCustomBlurBrushRadius: boolean;
    blurBrushKernel: 'box' | 'gaussian';
    blurBrushSigmaX: number;
    blurBrushSigmaY: number;
    zBlurRadiusLayers: number;
    useCustomZBlurRadius: boolean;
    zBlurKernel: 'box' | 'gaussian';
    zBlurSigma: number;
    zBlendLookBack: number;
    useCustomZBlendLookBack: boolean;
    zBlendAutoMode: boolean;
    zaaPattern: 'uniform' | 'halton' | 'base2';
    zaaDuplicateZ: boolean;
    blurGraySourceMode: 'minimum' | 'lut';
    zBlendResinType: 'opaque' | 'clear' | 'custom';
    selectedLutCurveId: string;
    aaOnSupports: boolean;
    aaPreserveMaterialBoundaries: boolean;
    ditherEnabled: boolean;
    ditherBitDepth: number;
    ditherDeviceGamma: number;
    tipOffsetMode: 'disabled' | 'auto' | 'manual';
    tipOffsetMm: number;
    tipOffsetDisplayInUi: boolean;
    supportTipShrinkPercent: number;
    supportHaloEnabled: boolean;
    supportHaloAuto: boolean;
    supportHaloRadiusMm: number;
    supportHaloInverseScalePercent: number;
    /** Optional legacy field migrated on read to `supportHaloRadiusMm`. */
    supportHaloRadiusPx?: number;
    supportHaloMaxIntensityPercent: number;
    supportHaloProfile: 'donut' | 'linear' | 'exponential' | 'gaussian';
    supportHaloScope: 'tips_only' | 'full_supports';
    supportHaloMaxTipDiameterMm: number;
};

export const DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS: MaterialAntiAliasingSettings = {
    enableCustomSettings: false,
    enableOverride: false,
    mode: 'Blur',
    level: '4x',
    useCustomLevel: false,
    blurBrushRadiusPx: 1,
    useCustomBlurBrushRadius: false,
    blurBrushKernel: 'gaussian',
    blurBrushSigmaX: 0.5,
    blurBrushSigmaY: 0.5,
    zBlurRadiusLayers: 0,
    useCustomZBlurRadius: false,
    zBlurKernel: 'box',
    zBlurSigma: 0.5,
    zBlendLookBack: 2,
    useCustomZBlendLookBack: false,
    zBlendAutoMode: true,
    zaaPattern: 'halton',
    zaaDuplicateZ: true,
    blurGraySourceMode: 'lut',
    zBlendResinType: 'opaque',
    selectedLutCurveId: 'default',
    aaOnSupports: false,
    aaPreserveMaterialBoundaries: true,
    ditherEnabled: false,
    ditherBitDepth: 8,
    ditherDeviceGamma: 2.2,
    tipOffsetMode: 'auto',
    tipOffsetMm: 0.05,
    tipOffsetDisplayInUi: false,
    supportTipShrinkPercent: 10,
    supportHaloEnabled: false,
    supportHaloAuto: true,
    supportHaloRadiusMm: 0.15,
    supportHaloInverseScalePercent: 100,
    supportHaloMaxIntensityPercent: 25,
    supportHaloProfile: 'donut',
    supportHaloScope: 'tips_only',
    supportHaloMaxTipDiameterMm: 0.8,
};

export function getAutoSupportHaloResetPatch(): Pick<
    MaterialAntiAliasingSettings,
    | 'supportHaloRadiusMm'
    | 'supportHaloInverseScalePercent'
    | 'supportHaloMaxIntensityPercent'
    | 'supportHaloProfile'
    | 'supportHaloScope'
    | 'supportHaloMaxTipDiameterMm'
> {
    return {
        supportHaloRadiusMm: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloRadiusMm,
        supportHaloInverseScalePercent: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloInverseScalePercent,
        supportHaloMaxIntensityPercent: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloMaxIntensityPercent,
        supportHaloProfile: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloProfile,
        supportHaloScope: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloScope,
        supportHaloMaxTipDiameterMm: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloMaxTipDiameterMm,
    };
}

export const buildAutoSupportHaloDefaults = getAutoSupportHaloResetPatch;

export type SupportHaloReferenceRow = {
    tipDiameterMm: number;
    haloRadiusMm: number;
    totalDiameterMm: number;
    pixelsX: number;
    pixelsY: number;
    peakIntensityPercent: number;
    peakPwmU8: number;
    radiusScale: number;
    gainScale: number;
    gatedOff: boolean;
};

/**
 * Computes the Option A preview row for a given 2D support blob diameter (mm)
 * and active printer XY pixel pitch (mm).
 */
export function computeSupportHaloReferenceRow(
    tipDiameterMm: number,
    settings: Partial<MaterialAntiAliasingSettings>,
    pitchXMm = 0.019,
    pitchYMm = 0.024,
): SupportHaloReferenceRow {
    const isAuto = settings.supportHaloAuto !== false;
    const refRadiusMm = isAuto
        ? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloRadiusMm
        : clampNumber(settings.supportHaloRadiusMm, DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloRadiusMm, 0.02, 0.50);
    const inverseScalePct = isAuto
        ? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloInverseScalePercent
        : clampNumber(settings.supportHaloInverseScalePercent, DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloInverseScalePercent, 0, 200);
    const maxIntensityPct = isAuto
        ? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloMaxIntensityPercent
        : clampNumber(settings.supportHaloMaxIntensityPercent, DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloMaxIntensityPercent, 0, 100);
    const scope = isAuto
        ? 'tips_only'
        : (settings.supportHaloScope === 'full_supports' ? 'full_supports' : 'tips_only');
    const dMaxMm = isAuto
        ? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloMaxTipDiameterMm
        : clampNumber(settings.supportHaloMaxTipDiameterMm, DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS.supportHaloMaxTipDiameterMm, 0.1, 5.0);

    const safePitchX = Math.max(0.0001, Number.isFinite(Number(pitchXMm)) && Number(pitchXMm) > 0 ? Number(pitchXMm) : 0.019);
    const safePitchY = Math.max(0.0001, Number.isFinite(Number(pitchYMm)) && Number(pitchYMm) > 0 ? Number(pitchYMm) : 0.024);

    if (scope === 'tips_only' && tipDiameterMm >= dMaxMm) {
        return {
            tipDiameterMm,
            haloRadiusMm: 0,
            totalDiameterMm: Number(tipDiameterMm.toFixed(4)),
            pixelsX: 0,
            pixelsY: 0,
            peakIntensityPercent: 0,
            peakPwmU8: 0,
            radiusScale: 0,
            gainScale: 0,
            gatedOff: true,
        };
    }

    let sRDyn = 1.0;
    let sEDyn = 1.0;
    if (tipDiameterMm <= 0.20) {
        sRDyn = 4 / 3;
        sEDyn = 1.0;
    } else if (tipDiameterMm <= 0.40) {
        const t = (tipDiameterMm - 0.20) / 0.20;
        sRDyn = (4 / 3) - (1 / 3) * t;
        sEDyn = 1.0;
    } else {
        const u = Math.max(0, Math.min(1, (tipDiameterMm - 0.40) / Math.max(0.01, dMaxMm - 0.40)));
        sRDyn = 1.0 - u;
        sEDyn = 1.0 - u;
    }

    const k = Math.max(0, Math.min(2, inverseScalePct / 100));
    const radiusScale = scope === 'full_supports' ? 1.0 : Math.max(0, Math.min(2.5, 1.0 + k * (sRDyn - 1.0)));
    const gainScale = scope === 'full_supports' ? 1.0 : Math.max(0, Math.min(1.5, 1.0 + k * (sEDyn - 1.0)));

    const haloRadiusMm = Number((refRadiusMm * radiusScale).toFixed(4));
    const totalDiameterMm = Number((tipDiameterMm + 2 * haloRadiusMm).toFixed(4));
    const pixelsX = haloRadiusMm > 0 ? Math.max(1, Math.round(haloRadiusMm / safePitchX)) : 0;
    const pixelsY = haloRadiusMm > 0 ? Math.max(1, Math.round(haloRadiusMm / safePitchY)) : 0;
    const peakIntensityPercent = Math.round(maxIntensityPct * gainScale);
    const quantizedE = Math.round(Math.max(0, Math.min(1, (maxIntensityPct * gainScale) / 100)) * 255);
    const peakPwmU8 = quantizedE <= 0
        ? 0
        : quantizedE >= 255
            ? 255
            : Math.max(1, Math.min(254, Math.round(255 * Math.pow(quantizedE / 255, 1 / 3.0))));

    return {
        tipDiameterMm,
        haloRadiusMm,
        totalDiameterMm,
        pixelsX,
        pixelsY,
        peakIntensityPercent,
        peakPwmU8,
        radiusScale,
        gainScale,
        gatedOff: false,
    };
}

const MATERIAL_PROFILE_LOCAL_OVERRIDE_KEYS = new Set<keyof MaterialProfile>([
    'layerHeightMm',
    'normalExposureSec',
    'bottomExposureSec',
    'bottomLayerCount',
    'liftDistanceMm',
    'liftSpeedMmMin',
    'retractSpeedMmMin',
    'minimumAaAlphaPercent',
]);

export type MaterialProfile = {
    id: string;
    printerProfileId: string;
    officialTemplateId?: string;
    officialTemplateVersion?: number;
    /**
     * User-applied lock on a non-official (custom) material profile. When true,
     * the profile is treated as read-only in the UI, mirroring official
     * profiles, but can be unlocked by the user. Official profiles are always
     * locked regardless of this flag.
     */
    locked?: boolean;
    name: string;
    brand: string;
    /** Swatch colour, `#rrggbb`. Optional: older profiles have none. */
    color?: string;
    currencyCode: string;
    bottlePrice: number;
    bottleCapacityMl: number;
    resinFamily: 'standard' | 'abs-like' | 'tough' | 'flexible' | 'engineering' | 'other';
    scaleCompensationPct: {
        x: number;
        y: number;
        z: number;
    };
    layerHeightMm: number;
    normalExposureSec: number;
    bottomExposureSec: number;
    bottomLayerCount: number;
    liftDistanceMm: number;
    liftSpeedMmMin: number;
    retractSpeedMmMin: number;
    minimumAaAlphaPercent: number;
    antiAliasingSettings: MaterialAntiAliasingSettings;
    localSettingsByOutput?: Record<string, LocalMaterialSettingsMap>;
    /** Other printers this profile is shared with. The owner remains `printerProfileId`. */
    compatiblePrinterProfileIds?: string[];
};

function sanitizeCompatiblePrinterIds(value: unknown, ownerPrinterId?: string): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const owner = ownerPrinterId?.trim();
    const ids = Array.from(new Set(value
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== owner)));
    return ids.length > 0 ? ids : undefined;
}

/** Whether a material profile is the owner's or explicitly shared with a printer. */
export function materialProfileIsAvailableForPrinter(profile: MaterialProfile, printerId: string): boolean {
    return profile.printerProfileId === printerId
        || (profile.compatiblePrinterProfileIds?.includes(printerId) ?? false);
}

function sanitizeMaterialColor(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function normalizeMinimumAaAlphaPercent(value: unknown, fallback = 35): number {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(0, Math.min(100, numeric));
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(min, Math.min(max, numeric));
}

export function sanitizeMaterialAntiAliasingSettings(input: unknown): MaterialAntiAliasingSettings {
    const source = (input && typeof input === 'object') ? input as Record<string, unknown> : {};
    const defaults = DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS;
    const mode = source.mode === 'Off' || source.mode === '3DAA' ? source.mode : defaults.mode;
    const blurBrushKernel = source.blurBrushKernel === 'box' ? 'box' : defaults.blurBrushKernel;
    const zBlurKernel = source.zBlurKernel === 'gaussian' ? 'gaussian' : defaults.zBlurKernel;
    const zaaPattern = source.zaaPattern === 'uniform' || source.zaaPattern === 'base2'
        ? source.zaaPattern
        : defaults.zaaPattern;
    const blurGraySourceMode = source.blurGraySourceMode === 'minimum' ? 'minimum' : defaults.blurGraySourceMode;
    const zBlendResinType = source.zBlendResinType === 'clear' || source.zBlendResinType === 'custom'
        ? source.zBlendResinType
        : defaults.zBlendResinType;
    const selectedLutCurveId = typeof source.selectedLutCurveId === 'string' && source.selectedLutCurveId.trim().length > 0
        ? source.selectedLutCurveId.trim()
        : defaults.selectedLutCurveId;
    const levelRaw = typeof source.level === 'string' ? source.level.trim().toLowerCase() : defaults.level;
    const levelSteps = Number(levelRaw.endsWith('x') ? levelRaw.slice(0, -1) : levelRaw);
    const level = `${Math.max(2, Math.min(64, Number.isFinite(levelSteps) ? Math.round(levelSteps) : 4))}x`;
    const tipOffsetMode = source.tipOffsetMode === 'auto' || source.tipOffsetMode === 'manual' || source.tipOffsetMode === 'disabled'
        ? source.tipOffsetMode
        : defaults.tipOffsetMode;
    const supportHaloAuto = typeof source.supportHaloAuto === 'boolean'
        ? source.supportHaloAuto
        : defaults.supportHaloAuto;
    const supportHaloProfile = supportHaloAuto
        ? defaults.supportHaloProfile
        : (source.supportHaloProfile === 'donut'
            || source.supportHaloProfile === 'linear'
            || source.supportHaloProfile === 'exponential'
            || source.supportHaloProfile === 'gaussian'
            ? source.supportHaloProfile
            : defaults.supportHaloProfile);
    const supportHaloScope = supportHaloAuto
        ? defaults.supportHaloScope
        : (source.supportHaloScope === 'full_supports'
            ? 'full_supports'
            : defaults.supportHaloScope);
    const rawSupportHaloRadiusMm = source.supportHaloRadiusMm != null
        ? source.supportHaloRadiusMm
        : (source.supportHaloRadiusPx != null && Number.isFinite(Number(source.supportHaloRadiusPx))
            ? Math.round(Number(source.supportHaloRadiusPx) * 0.025 * 100) / 100
            : null);

    const enableCustomSettings = typeof source.enableCustomSettings === 'boolean'
        ? source.enableCustomSettings
        : (typeof source.enableOverride === 'boolean' ? source.enableOverride : defaults.enableCustomSettings);
    const rawEnableOverride = typeof source.enableOverride === 'boolean' ? source.enableOverride : defaults.enableOverride;
    const enableOverride = enableCustomSettings ? rawEnableOverride : false;

    return {
        enableCustomSettings,
        enableOverride,
        mode,
        level,
        useCustomLevel: typeof source.useCustomLevel === 'boolean' ? source.useCustomLevel : defaults.useCustomLevel,
        blurBrushRadiusPx: Math.round(clampNumber(source.blurBrushRadiusPx, defaults.blurBrushRadiusPx, 0, 64)),
        useCustomBlurBrushRadius: typeof source.useCustomBlurBrushRadius === 'boolean' ? source.useCustomBlurBrushRadius : defaults.useCustomBlurBrushRadius,
        blurBrushKernel,
        blurBrushSigmaX: clampNumber(source.blurBrushSigmaX, defaults.blurBrushSigmaX, 0.05, 16),
        blurBrushSigmaY: clampNumber(source.blurBrushSigmaY, defaults.blurBrushSigmaY, 0.05, 16),
        zBlurRadiusLayers: Math.round(clampNumber(source.zBlurRadiusLayers, defaults.zBlurRadiusLayers, 0, 8)),
        useCustomZBlurRadius: typeof source.useCustomZBlurRadius === 'boolean' ? source.useCustomZBlurRadius : defaults.useCustomZBlurRadius,
        zBlurKernel,
        zBlurSigma: clampNumber(source.zBlurSigma, defaults.zBlurSigma, 0.05, 16),
        zBlendLookBack: Math.round(clampNumber(source.zBlendLookBack, defaults.zBlendLookBack, 1, 16)),
        useCustomZBlendLookBack: typeof source.useCustomZBlendLookBack === 'boolean' ? source.useCustomZBlendLookBack : defaults.useCustomZBlendLookBack,
        zBlendAutoMode: typeof source.zBlendAutoMode === 'boolean' ? source.zBlendAutoMode : defaults.zBlendAutoMode,
        zaaPattern,
        zaaDuplicateZ: typeof source.zaaDuplicateZ === 'boolean' ? source.zaaDuplicateZ : defaults.zaaDuplicateZ,
        blurGraySourceMode,
        zBlendResinType,
        selectedLutCurveId,
        aaOnSupports: typeof source.aaOnSupports === 'boolean' ? source.aaOnSupports : defaults.aaOnSupports,
        aaPreserveMaterialBoundaries: typeof source.aaPreserveMaterialBoundaries === 'boolean' ? source.aaPreserveMaterialBoundaries : defaults.aaPreserveMaterialBoundaries,
        ditherEnabled: typeof source.ditherEnabled === 'boolean' ? source.ditherEnabled : defaults.ditherEnabled,
        ditherBitDepth: Math.round(clampNumber(source.ditherBitDepth, defaults.ditherBitDepth, 2, 7)),
        ditherDeviceGamma: clampNumber(source.ditherDeviceGamma, defaults.ditherDeviceGamma, 0.5, 4.0),
        tipOffsetMode,
        tipOffsetMm: Number.isFinite(Number(source.tipOffsetMm)) ? Number(source.tipOffsetMm) : defaults.tipOffsetMm,
        tipOffsetDisplayInUi: Boolean(source.tipOffsetDisplayInUi ?? defaults.tipOffsetDisplayInUi),
        supportTipShrinkPercent: source.supportTipShrinkPercent == null
            ? defaults.supportTipShrinkPercent
            : Math.round(clampNumber(source.supportTipShrinkPercent, defaults.supportTipShrinkPercent, 0, 90)),
        supportHaloEnabled: typeof source.supportHaloEnabled === 'boolean'
            ? source.supportHaloEnabled
            : defaults.supportHaloEnabled,
        supportHaloAuto,
        supportHaloRadiusMm: supportHaloAuto || rawSupportHaloRadiusMm == null
            ? defaults.supportHaloRadiusMm
            : clampNumber(rawSupportHaloRadiusMm, defaults.supportHaloRadiusMm, 0.02, 0.50),
        supportHaloInverseScalePercent: supportHaloAuto || source.supportHaloInverseScalePercent == null
            ? defaults.supportHaloInverseScalePercent
            : Math.round(clampNumber(source.supportHaloInverseScalePercent, defaults.supportHaloInverseScalePercent, 0, 200)),
        supportHaloMaxIntensityPercent: supportHaloAuto || source.supportHaloMaxIntensityPercent == null
            ? defaults.supportHaloMaxIntensityPercent
            : clampNumber(source.supportHaloMaxIntensityPercent, defaults.supportHaloMaxIntensityPercent, 5, 100),
        supportHaloProfile,
        supportHaloScope,
        supportHaloMaxTipDiameterMm: supportHaloAuto || source.supportHaloMaxTipDiameterMm == null
            ? defaults.supportHaloMaxTipDiameterMm
            : clampNumber(source.supportHaloMaxTipDiameterMm, defaults.supportHaloMaxTipDiameterMm, 0.1, 5.0),
    };
}

function sanitizeLocalMaterialSettingsMap(input: unknown): LocalMaterialSettingsMap | undefined {
    if (!input || typeof input !== 'object') return undefined;
    const source = input as Record<string, unknown>;
    const next: LocalMaterialSettingsMap = {};

    Object.entries(source).forEach(([key, rawValue]) => {
        const normalizedKey = key.trim();
        if (!normalizedKey) return;

        if (typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean') {
            next[normalizedKey] = rawValue;
        }
    });

    return Object.keys(next).length > 0 ? next : undefined;
}

function sanitizeLocalSettingsByOutput(input: unknown): Record<string, LocalMaterialSettingsMap> | undefined {
    if (!input || typeof input !== 'object') return undefined;
    const source = input as Record<string, unknown>;
    const next: Record<string, LocalMaterialSettingsMap> = {};

    Object.entries(source).forEach(([outputFormatRaw, value]) => {
        const outputFormat = normalizeOutputFormat(outputFormatRaw);
        const sanitized = sanitizeLocalMaterialSettingsMap(value);
        // A key that is not a format has nothing to key settings by.
        if (!sanitized || !outputFormat) return;
        next[outputFormat] = sanitized;
    });

    return Object.keys(next).length > 0 ? next : undefined;
}

function resolveLocalMaterialOverrideTargetKey(
    field: { key: string; metadataPath?: string },
): keyof MaterialProfile | null {
    const candidates: string[] = [];
    const metadataPath = field.metadataPath?.trim() ?? '';

    if (metadataPath) {
        const segments = metadataPath
            .split('.')
            .map((segment) => segment.trim())
            .filter((segment) => segment.length > 0);

        if (segments.length >= 2) {
            const root = segments[0].toLowerCase();
            if (root === 'material' || root === 'dragonfruit') {
                candidates.push(segments[segments.length - 1]!);
            }
        }
    }

    candidates.push(field.key);

    for (const candidate of candidates) {
        if (MATERIAL_PROFILE_LOCAL_OVERRIDE_KEYS.has(candidate as keyof MaterialProfile)) {
            return candidate as keyof MaterialProfile;
        }
    }

    return null;
}

function coerceLocalMaterialOverrideValue(
    rawValue: LocalMaterialSettingsValue,
    kind: 'number' | 'integer' | 'text' | 'textfield' | 'boolean' | 'select',
): LocalMaterialSettingsValue | null {
    if (kind === 'boolean') {
        if (typeof rawValue === 'boolean') return rawValue;
        if (typeof rawValue === 'string') {
            const normalized = rawValue.trim().toLowerCase();
            if (normalized === 'true') return true;
            if (normalized === 'false') return false;
        }
        return Boolean(rawValue);
    }

    if (kind === 'number' || kind === 'integer') {
        const parsed = Number(rawValue);
        if (!Number.isFinite(parsed)) return null;
        return kind === 'integer' ? Math.round(parsed) : parsed;
    }

    return String(rawValue);
}

function resolveMaterialProfileWithLocalSettings(
    materialProfile: MaterialProfile,
    printerProfile: PrinterProfile | null | undefined,
): MaterialProfile {
    if (!printerProfile) return materialProfile;

    const normalizedOutput = normalizeOutputFormat(printerProfile.display.outputFormat);
    // A printer profile with no resolvable format has no plugin-owned material
    // settings to apply, so the material stays as it is.
    if (!normalizedOutput) return materialProfile;
    const outputWithoutDot = normalizedOutput.replace(/^\./, '');
    const adapter = getProfileLocalMaterialSettingsAdapter(
        normalizedOutput,
        printerProfile.display.settingsMode,
    );

    if (!adapter?.replacesDefaultMaterialSettings || adapter.fields.length === 0) {
        return materialProfile;
    }

    const localForOutput = materialProfile.localSettingsByOutput?.[normalizedOutput]
        ?? materialProfile.localSettingsByOutput?.[outputWithoutDot];

    if (!localForOutput) return materialProfile;

    let nextProfile: MaterialProfile | null = null;

    adapter.fields.forEach((field) => {
        if (field.kind === 'spacer') return;

        if (!Object.prototype.hasOwnProperty.call(localForOutput, field.key)) return;

        const targetKey = resolveLocalMaterialOverrideTargetKey(field);
        if (!targetKey) return;

        const coercedValue = coerceLocalMaterialOverrideValue(localForOutput[field.key]!, field.kind);
        if (coercedValue == null) return;

        if (materialProfile[targetKey] === coercedValue) return;

        if (!nextProfile) {
            nextProfile = { ...materialProfile };
        }

        (nextProfile as unknown as Record<string, LocalMaterialSettingsValue>)[targetKey] = coercedValue;
    });

    return nextProfile ?? materialProfile;
}

export type MaterialTemplate = Omit<MaterialProfile, 'id' | 'printerProfileId'> & {
    templateId?: string;
    profileVersion?: number;
};

export type MaterialPreset = MaterialTemplate & {
    /** presetId values (or glob patterns with `*`) that this preset applies to. */
    validForPresets?: string[];
};

export type OfficialPrinterProfileUpdateInfo = {
    printerProfileId: string;
    printerName: string;
    presetId: string;
    currentVersion: number;
    latestVersion: number;
};

export type OfficialMaterialProfileUpdateInfo = {
    materialProfileId: string;
    materialName: string;
    templateId: string;
    currentVersion: number;
    latestVersion: number;
};

export type ApplyOfficialProfileUpdateResult =
    | 'updated'
    | 'version-bumped-custom'
    | 'already-latest'
    | 'not-linked'
    | 'not-found';

export type ProfileStoreState = {
    printerProfiles: PrinterProfile[];
    materialProfiles: MaterialProfile[];
    activePrinterProfileId: string;
    activeMaterialProfileId: string;
    activeMaterialProfileIdByPrinterId: Record<string, string>;
};

type PersistedProfileStoreEnvelope = {
    version: number;
    state: Partial<ProfileStoreState>;
};

const STORAGE_KEY = 'dragonfruit-profiles-v1';
const STORAGE_BACKUP_KEY = 'dragonfruit-profiles-v1-backup';
const LEGACY_STORAGE_KEYS = ['dragonfruit-profiles'];
const PROFILE_STORE_SCHEMA_VERSION = 3;
const ACTIVE_MATERIAL_BY_PRINTER_PROFILE_STORAGE_KEY = 'dragonfruit.material.activeByPrinterProfile.v1';
let activeMaterialByPrinterProfileCache: Record<string, string> | null = null;

function readActiveMaterialByPrinterProfileFromStorage(): Record<string, string> {
    if (activeMaterialByPrinterProfileCache) {
        return { ...activeMaterialByPrinterProfileCache };
    }

    if (!hasWindow()) return {};

    const raw = window.localStorage.getItem(ACTIVE_MATERIAL_BY_PRINTER_PROFILE_STORAGE_KEY)
        ?? window.sessionStorage.getItem(ACTIVE_MATERIAL_BY_PRINTER_PROFILE_STORAGE_KEY);
    if (!raw) return {};

    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object') return {};

        const source = parsed as Record<string, unknown>;
        const next: Record<string, string> = {};
        Object.entries(source).forEach(([printerId, materialId]) => {
            const normalizedPrinterId = printerId.trim();
            if (!normalizedPrinterId) return;
            if (typeof materialId !== 'string') return;
            const normalizedMaterialId = materialId.trim();
            if (!normalizedMaterialId) return;
            next[normalizedPrinterId] = normalizedMaterialId;
        });
        activeMaterialByPrinterProfileCache = { ...next };
        return next;
    } catch {
        return {};
    }
}

function writeActiveMaterialByPrinterProfileToStorage(next: Record<string, string>): void {
    if (!hasWindow()) return;

    const sanitized: Record<string, string> = {};
    Object.entries(next).forEach(([printerId, materialId]) => {
        const normalizedPrinterId = printerId.trim();
        const normalizedMaterialId = materialId.trim();
        if (!normalizedPrinterId || !normalizedMaterialId) return;
        sanitized[normalizedPrinterId] = normalizedMaterialId;
    });

    activeMaterialByPrinterProfileCache = { ...sanitized };

    const serialized = JSON.stringify(sanitized);
    window.localStorage.setItem(ACTIVE_MATERIAL_BY_PRINTER_PROFILE_STORAGE_KEY, serialized);
    window.sessionStorage.setItem(ACTIVE_MATERIAL_BY_PRINTER_PROFILE_STORAGE_KEY, serialized);
}

const DEFAULT_PRINTER_NETWORK_SETTINGS: PrinterNetworkSettings = {
    discoveryEnabled: true,
    ipAddress: '',
};

function normalizeAntiAliasingSupport(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') return value;
    return undefined;
}

function normalizeMaterialMode(value: unknown): PrinterMaterialMode | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim();
    if (normalized === 'single' || normalized === 'multiTank') return normalized;
    return undefined;
}

function normalizeBuildDimensionMode(value: unknown): PrinterBuildDimensionMode | undefined {
    if (value === 'auto' || value === 'manual') return value;
    return undefined;
}

function normalizeCameraSupport(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') return value;
    return undefined;
}

function sanitizeNetworkFilter(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function createDefaultNetworkConnectionState(mode: PrinterNetworkSupport, ipAddress = ''): PrinterNetworkConnectionState {
    return {
        mode,
        connected: false,
        hostName: '',
        ipAddress: ipAddress.trim(),
        port: 80,
        lastCheckedAt: '',
        statusText: '',
        selectedMaterialId: '',
        selectedMaterialName: '',
        selectedMaterialLayerHeightMm: undefined,
        selectedMaterialNormalExposureSec: undefined,
        selectedMaterialBottomExposureSec: undefined,
        selectedMaterialBottomLayerCount: undefined,
    };
}

function createDefaultPrinterNetworkDevice(mode: PrinterNetworkSupport, ipAddress = ''): PrinterNetworkDevice {
    const base = createDefaultNetworkConnectionState(mode, ipAddress);
    return {
        id: createId('network-device'),
        displayName: ipAddress.trim() || 'Printer',
        ...base,
    };
}

function sanitizePrinterNetworkConnectionState(
    input: unknown,
    mode: PrinterNetworkSupport,
    fallbackIpAddress = '',
): PrinterNetworkConnectionState {
    const source = (input ?? {}) as any;

    return {
        mode,
        connected: source.connected === true,
        hostName: typeof source.hostName === 'string' ? source.hostName.trim() : '',
        ipAddress: typeof source.ipAddress === 'string'
            ? source.ipAddress.trim()
            : fallbackIpAddress.trim(),
        port: Number.isFinite(Number(source.port)) ? Math.max(1, Number(source.port)) : 80,
        lastCheckedAt: typeof source.lastCheckedAt === 'string' ? source.lastCheckedAt : '',
        statusText: typeof source.statusText === 'string' ? source.statusText : '',
        selectedMaterialId: typeof source.selectedMaterialId === 'string' ? source.selectedMaterialId.trim() : '',
        selectedMaterialName: typeof source.selectedMaterialName === 'string' ? source.selectedMaterialName.trim() : '',
        selectedMaterialLayerHeightMm: Number.isFinite(Number(source.selectedMaterialLayerHeightMm))
            ? Number(source.selectedMaterialLayerHeightMm)
            : undefined,
        selectedMaterialNormalExposureSec: Number.isFinite(Number(source.selectedMaterialNormalExposureSec))
            ? Number(source.selectedMaterialNormalExposureSec)
            : undefined,
        selectedMaterialBottomExposureSec: Number.isFinite(Number(source.selectedMaterialBottomExposureSec))
            ? Number(source.selectedMaterialBottomExposureSec)
            : undefined,
        selectedMaterialBottomLayerCount: Number.isFinite(Number(source.selectedMaterialBottomLayerCount))
            ? Number(source.selectedMaterialBottomLayerCount)
            : undefined,
    };
}

function sanitizePrinterNetworkDevice(
    input: unknown,
    mode: PrinterNetworkSupport,
    fallbackIpAddress = '',
): PrinterNetworkDevice {
    const source = (input ?? {}) as any;
    const connection = sanitizePrinterNetworkConnectionState(source, mode, fallbackIpAddress);
    const displayNameRaw = typeof source.displayName === 'string' ? source.displayName.trim() : '';

    return {
        id: typeof source.id === 'string' && source.id.trim().length > 0
            ? source.id.trim()
            : createId('network-device'),
        displayName: displayNameRaw || connection.hostName || connection.ipAddress || 'Printer',
        imageDataUrl: typeof source.imageDataUrl === 'string' && source.imageDataUrl.trim().length > 0
            ? source.imageDataUrl
            : undefined,
        ...connection,
    };
}

function hasMeaningfulPrinterNetworkConnection(value: PrinterNetworkConnectionState | null | undefined): boolean {
    if (!value) return false;
    return Boolean(
        value.connected
        || value.hostName.trim().length > 0
        || value.ipAddress.trim().length > 0
        || value.lastCheckedAt.trim().length > 0
        || (value.statusText ?? '').trim().length > 0
        || (value.selectedMaterialId ?? '').trim().length > 0,
    );
}

function sanitizePrinterNetworkFleet(
    input: unknown,
    mode: PrinterNetworkSupport,
    fallbackIpAddress = '',
): PrinterNetworkDevice[] {
    if (!Array.isArray(input)) return [];

    const byId = new Set<string>();
    const byAddress = new Set<string>();
    const fleet: PrinterNetworkDevice[] = [];

    for (const item of input) {
        const device = sanitizePrinterNetworkDevice(item, mode, fallbackIpAddress);
        if (!hasMeaningfulPrinterNetworkConnection(device)) continue;
        const normalizedAddress = device.ipAddress.trim().toLowerCase();
        if (byId.has(device.id)) continue;
        if (normalizedAddress && byAddress.has(normalizedAddress)) continue;
        byId.add(device.id);
        if (normalizedAddress) byAddress.add(normalizedAddress);
        fleet.push(device);
    }

    return fleet;
}

function resolveActivePrinterNetworkDevice(
    fleet: PrinterNetworkDevice[],
    requestedId?: string,
    fallbackIpAddress = '',
): PrinterNetworkDevice | null {
    if (fleet.length === 0) return null;

    const normalizedRequestedId = requestedId?.trim() || '';
    if (normalizedRequestedId) {
        const matched = fleet.find((device) => device.id === normalizedRequestedId);
        if (matched) return matched;
    }

    const normalizedFallbackIp = fallbackIpAddress.trim().toLowerCase();
    if (normalizedFallbackIp) {
        const matched = fleet.find((device) => device.ipAddress.trim().toLowerCase() === normalizedFallbackIp);
        if (matched) return matched;
    }

    return fleet.find((device) => device.connected) ?? fleet[0] ?? null;
}

function deriveNetworkProfileState(
    profile: Partial<PrinterProfile>,
    mode: PrinterNetworkSupport,
): Pick<PrinterProfile, 'network' | 'networkFleet' | 'activeNetworkDeviceId' | 'networkConnection'> {
    const network = sanitizePrinterNetworkSettings((profile as any).network);
    let networkFleet = sanitizePrinterNetworkFleet((profile as any).networkFleet, mode, network.ipAddress);

    if (networkFleet.length === 0) {
        const legacyConnection = sanitizePrinterNetworkConnectionState(
            (profile as any).networkConnection,
            mode,
            network.ipAddress,
        );
        if (hasMeaningfulPrinterNetworkConnection(legacyConnection)) {
            networkFleet = [{
                id: createId('network-device'),
                displayName: legacyConnection.hostName || legacyConnection.ipAddress || 'Printer',
                ...legacyConnection,
            }];
        }
    }

    const rawActiveDeviceId = typeof (profile as any).activeNetworkDeviceId === 'string'
        ? (profile as any).activeNetworkDeviceId.trim()
        : '';
    const activeDevice = resolveActivePrinterNetworkDevice(networkFleet, rawActiveDeviceId, network.ipAddress);
    const resolvedNetwork = activeDevice?.ipAddress
        ? { ...network, ipAddress: activeDevice.ipAddress }
        : network;

    return {
        network: resolvedNetwork,
        networkFleet,
        activeNetworkDeviceId: activeDevice?.id ?? undefined,
        networkConnection: activeDevice
            ? sanitizePrinterNetworkConnectionState(activeDevice, mode, resolvedNetwork.ipAddress)
            : createDefaultNetworkConnectionState(mode, resolvedNetwork.ipAddress),
    };
}

function sanitizePrinterNetworkSettings(input: unknown): PrinterNetworkSettings {
    const discoveryEnabled = typeof (input as any)?.discoveryEnabled === 'boolean'
        ? (input as any).discoveryEnabled
        : DEFAULT_PRINTER_NETWORK_SETTINGS.discoveryEnabled;

    const ipAddress = typeof (input as any)?.ipAddress === 'string'
        ? (input as any).ipAddress.trim()
        : DEFAULT_PRINTER_NETWORK_SETTINGS.ipAddress;

    return {
        discoveryEnabled,
        ipAddress,
    };
}

const BUILTIN_PRINTER_PRESETS: PrinterPreset[] = (printerPresetsData as PrinterPreset[]).map((preset) => ({
    ...preset,
    display: {
        ...preset.display,
        outputFormat: normalizeOutputFormat(preset.display?.outputFormat) ?? '',
        formatVersion: normalizeFormatVersion((preset.display as { formatVersion?: unknown } | undefined)?.formatVersion),
        settingsMode: normalizeSettingsMode((preset.display as { settingsMode?: unknown } | undefined)?.settingsMode),
        webcamRotationDeg: normalizeWebcamRotationDeg(
            (preset.display as { webcamRotationDeg?: unknown; webcamOrientation?: unknown } | undefined)?.webcamRotationDeg
            ?? (preset.display as { webcamRotationDeg?: unknown; webcamOrientation?: unknown } | undefined)?.webcamOrientation,
            DEFAULT_WEBCAM_ROTATION_DEG,
        ),
        mirrorX: normalizeMirrorFlag((preset.display as { mirrorX?: unknown } | undefined)?.mirrorX, false),
        mirrorY: normalizeMirrorFlag((preset.display as { mirrorY?: unknown } | undefined)?.mirrorY, false),
    },
}));

const BUILTIN_MATERIAL_TEMPLATES = materialTemplatesData as MaterialTemplate[];

function getAllPrinterPresets(): PrinterPreset[] {
    return getRuntimePrinterPresets(BUILTIN_PRINTER_PRESETS);
}

function getAllMaterialTemplates(): MaterialTemplate[] {
    return getRuntimeMaterialTemplates(BUILTIN_MATERIAL_TEMPLATES);
}

const DEFAULT_PRINTER_PROFILES: PrinterProfile[] = BUILTIN_PRINTER_PRESETS.map((preset) => ({
    id: `printer-default-${preset.presetId}`,
    name: preset.name,
    manufacturer: preset.manufacturer,
    imageDataUrl: preset.imageAssetPath,
    antiAliasing: normalizeAntiAliasingSupport((preset as any).antiAliasing),
    networkSupport: normalizeNetworkSupport(preset.networkSupport),
    hasCamera: normalizeCameraSupport((preset as any).hasCamera),
    networkFilter: sanitizeNetworkFilter((preset as any).networkFilter),
    platformBadge: sanitizePlatformBadge((preset as any).platformBadge),
    pixelSize: sanitizePixelSize((preset as any).pixelSize),
    bitDepth: sanitizeBitDepth((preset as any).bitDepth),
    buildDimensionMode: normalizeBuildDimensionMode((preset as any).buildDimensionMode),
    materialMode: normalizeMaterialMode((preset as any).materialMode),
    tankCount: sanitizeTankCount((preset as any).tankCount),
    allowMultiPlate: (preset as any).allowMultiPlate !== false,
    plateShape: (preset as any).plateShape === 'circle' ? 'circle' : 'rectangle',
    officialPresetId: preset.presetId,
    officialPresetVersion: normalizeProfileVersion((preset as any).profileVersion, 1),
    isOfficial: true,
    isCustom: false,
    buildVolumeMm: preset.buildVolumeMm,
    safetyMarginMm: sanitizeSafetyMarginMm((preset as any).safetyMarginMm),
    display: preset.display,
    network: sanitizePrinterNetworkSettings((preset as any).network),
}));

function sanitizeTankMaterials(value: unknown, tankCount: number | undefined, availableMaterialIds: ReadonlySet<string>): string[] | undefined {
    if (!Array.isArray(value) || !tankCount) return undefined;
    const entries = value.slice(0, tankCount).map((entry) => (
        typeof entry === 'string' && availableMaterialIds.has(entry) ? entry : ''
    ));
    while (entries.length < tankCount) entries.push('');
    return entries.some((entry) => entry.length > 0) ? entries : undefined;
}

function sanitizeTankCount(value: unknown): number | undefined {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.min(16, Math.max(2, Math.round(parsed)));
}

function sanitizePrinterNotes(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim().slice(0, 2000);
    return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeMissingPlugin(value: unknown): PrinterProfile['missingPlugin'] {
    if (!value || typeof value !== 'object') return undefined;
    const source = value as { id?: unknown; name?: unknown };
    const id = typeof source.id === 'string' ? source.id.trim() : '';
    if (!id) return undefined;
    const name = typeof source.name === 'string' ? source.name.trim() : '';
    return { id, name: name || id };
}

function resolveOfficialPresetId(profile: Partial<PrinterProfile>): string | undefined {
    if (typeof (profile as any).officialPresetId === 'string') {
        return ((profile as any).officialPresetId as string).trim() || undefined;
    }

    const name = typeof profile.name === 'string' ? profile.name.trim().toLowerCase() : '';
    const manufacturer = typeof profile.manufacturer === 'string' ? profile.manufacturer.trim().toLowerCase() : '';
    if (!name || !manufacturer) return undefined;

    const matchedPreset = getAllPrinterPresets().find((preset) => (
        preset.name.trim().toLowerCase() === name
        && preset.manufacturer.trim().toLowerCase() === manufacturer
    ));

    return matchedPreset?.presetId;
}

function resolveSafetyMarginForProfile(profile: Partial<PrinterProfile>): PrinterProfile['safetyMarginMm'] {
    const explicit = sanitizeSafetyMarginMm((profile as any).safetyMarginMm);
    if (explicit) return explicit;

    const presetId = resolveOfficialPresetId(profile);
    if (!presetId) return undefined;

    const preset = getAllPrinterPresets().find((item) => item.presetId === presetId);
    return sanitizeSafetyMarginMm((preset as any)?.safetyMarginMm);
}

function resolveNetworkSupport(profile: Partial<PrinterProfile>): PrinterNetworkSupport | undefined {
    if ((profile as any).networkSupportDisabled === true) return undefined;
    const explicit = normalizeNetworkSupport((profile as any).networkSupport);
    if (explicit) return explicit;

    const presetId = resolveOfficialPresetId(profile);
    if (!presetId) return undefined;

    const preset = getAllPrinterPresets().find((item) => item.presetId === presetId);
    return normalizeNetworkSupport(preset?.networkSupport);
}

function isOfficialProfileByHeuristic(profile: Partial<PrinterProfile>): boolean {
    if (typeof profile.id === 'string' && profile.id.startsWith('printer-default-')) return true;
    if (profile.isOfficial === true) return true;
    return false;
}

function normalizeMirrorFlag(value: unknown, fallback = false): boolean {
    if (typeof value === 'boolean') return value;
    return fallback;
}

function sanitizeSafetyMarginMm(input: unknown): PrinterProfile['safetyMarginMm'] {
    if (!input || typeof input !== 'object') return undefined;
    const src = input as Record<string, unknown>;
    const clampEdge = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    return {
        front: clampEdge(src.front),
        back: clampEdge(src.back),
        left: clampEdge(src.left),
        right: clampEdge(src.right),
    };
}

function normalizeProfileVersion(value: unknown, fallback = 1): number {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return Math.max(1, Math.round(fallback));
    return Math.max(1, Math.round(numeric));
}

function createDefaultMaterialIdFromTemplateName(name: string): string {
    return `material-default-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

function createDefaultMaterials(printerProfiles: PrinterProfile[]): MaterialProfile[] {
    const primaryPrinterId = printerProfiles[0]?.id;
    if (!primaryPrinterId) return [];

    return getAllMaterialTemplates().map((template) => ({
        ...template,
        color: sanitizeMaterialColor((template as any).color),
        currencyCode: typeof (template as any).currencyCode === 'string' ? (template as any).currencyCode : 'USD',
        minimumAaAlphaPercent: normalizeMinimumAaAlphaPercent((template as any).minimumAaAlphaPercent, 35),
        antiAliasingSettings: sanitizeMaterialAntiAliasingSettings((template as any).antiAliasingSettings),
        localSettingsByOutput: sanitizeLocalSettingsByOutput((template as any).localSettingsByOutput),
        id: createDefaultMaterialIdFromTemplateName(template.name),
        printerProfileId: primaryPrinterId,
        officialTemplateId: typeof (template as any).templateId === 'string' && (template as any).templateId.trim().length > 0
            ? (template as any).templateId.trim()
            : undefined,
        officialTemplateVersion: normalizeProfileVersion((template as any).profileVersion, 1),
    }));
}

function createDefaultState(): ProfileStoreState {
    const printerProfiles: PrinterProfile[] = [];
    const materialProfiles = createDefaultMaterials(printerProfiles);

    return {
        printerProfiles,
        materialProfiles,
        activePrinterProfileId: '',
        activeMaterialProfileId: '',
        activeMaterialProfileIdByPrinterId: {},
    };
}

let state: ProfileStoreState = createDefaultState();
let serverSnapshot: ProfileStoreState | null = null;
let isHydrated = false;

type Listener = () => void;
const listeners = new Set<Listener>();

function notify(): void {
    listeners.forEach((listener) => {
        try {
            listener();
        } catch (error) {
            console.error('[ProfileStore] listener error', error);
        }
    });
}

function sanitizeState(input: Partial<ProfileStoreState> | null | undefined): ProfileStoreState {
    const fallback = createDefaultState();
    // Tank assignments reference material profiles by id. A tank may only hold a
    // material this printer owns or one explicitly shared with it, so a stale id
    // from a deleted or unshared profile is cleared rather than left dangling.
    const materialAvailability = new Map<string, { ownerPrinterId: string; compatiblePrinterIds: Set<string> }>();
    for (const material of Array.isArray(input?.materialProfiles) ? input!.materialProfiles : []) {
        if (typeof material?.id !== 'string' || material.id.length === 0) continue;
        const ownerPrinterId = typeof material.printerProfileId === 'string' ? material.printerProfileId : '';
        const compatible = (material as any).compatiblePrinterProfileIds;
        materialAvailability.set(material.id, {
            ownerPrinterId,
            compatiblePrinterIds: new Set(
                Array.isArray(compatible)
                    ? compatible.filter((id): id is string => typeof id === 'string' && id.length > 0)
                    : [],
            ),
        });
    }
    const availableMaterialIdsForPrinter = (printerId: string): Set<string> => {
        const available = new Set<string>();
        for (const [materialId, availability] of materialAvailability) {
            if (availability.ownerPrinterId === printerId || availability.compatiblePrinterIds.has(printerId)) {
                available.add(materialId);
            }
        }
        return available;
    };

    const printerProfiles = Array.isArray(input?.printerProfiles)
        ? input!.printerProfiles
            .map((profile): PrinterProfile | null => {
                if (!profile || typeof profile.id !== 'string' || typeof profile.name !== 'string') {
                    return null;
                }

                const officialPresetId = resolveOfficialPresetId(profile);
                const matchedPreset = officialPresetId
                    ? getAllPrinterPresets().find((preset) => preset.presetId === officialPresetId)
                    : undefined;

                const rawBuildVolume = (profile as any).buildVolumeMm;
                const rawDisplay = (profile as any).display;

                const fallbackBuildVolume = matchedPreset?.buildVolumeMm;
                const fallbackDisplay = matchedPreset?.display;
                const fallbackOfficialPresetVersion = normalizeProfileVersion((matchedPreset as any)?.profileVersion, 1);
                const fallbackSafetyMargin = sanitizeSafetyMarginMm((matchedPreset as any)?.safetyMarginMm);
                const explicitSafetyMargin = sanitizeSafetyMarginMm((profile as any).safetyMarginMm);
                const resolvedPixelSize = sanitizePixelSize((profile as any).pixelSize) ?? sanitizePixelSize((matchedPreset as any)?.pixelSize);
                const explicitBuildDimensionMode = normalizeBuildDimensionMode((profile as any).buildDimensionMode)
                    ?? normalizeBuildDimensionMode((matchedPreset as any)?.buildDimensionMode);
                const inferAutoBuildDimensionMode = explicitBuildDimensionMode == null
                    && rawBuildVolume != null
                    && (rawBuildVolume as any).width == null
                    && (rawBuildVolume as any).depth == null
                    && resolvedPixelSize != null;
                const resolvedBuildDimensionMode: PrinterBuildDimensionMode = explicitBuildDimensionMode
                    ?? (inferAutoBuildDimensionMode ? 'auto' : 'manual');
                const resolvedMaterialMode = normalizeMaterialMode((profile as any).materialMode)
                    ?? normalizeMaterialMode((matchedPreset as any)?.materialMode);
                const resolvedTankCount = sanitizeTankCount((profile as any).tankCount)
                    ?? sanitizeTankCount((matchedPreset as any)?.tankCount)
                    ?? (resolvedMaterialMode === 'multiTank' ? 2 : undefined);
                const availableTankMaterialIds = availableMaterialIdsForPrinter(profile.id);
                const networkSupport = resolveNetworkSupport(profile);
                const networkProfileState = networkSupport
                    ? deriveNetworkProfileState(profile, networkSupport)
                    : {
                        network: sanitizePrinterNetworkSettings((profile as any).network),
                        networkFleet: undefined,
                        activeNetworkDeviceId: undefined,
                        networkConnection: undefined,
                    };

                return {
                    id: profile.id,
                    name: profile.name,
                    manufacturer: typeof profile.manufacturer === 'string' ? profile.manufacturer : undefined,
                    imageDataUrl: typeof profile.imageDataUrl === 'string' ? profile.imageDataUrl : undefined,
                    antiAliasing: normalizeAntiAliasingSupport((profile as any).antiAliasing)
                        ?? normalizeAntiAliasingSupport((matchedPreset as any)?.antiAliasing),
                    networkSupport,
                    networkSupportDisabled: networkSupport ? undefined : ((profile as any).networkSupportDisabled === true ? true : undefined),
                    hasCamera: normalizeCameraSupport((profile as any).hasCamera)
                        ?? normalizeCameraSupport((matchedPreset as any)?.hasCamera),
                    networkFilter: sanitizeNetworkFilter((profile as any).networkFilter) ?? sanitizeNetworkFilter((matchedPreset as any)?.networkFilter),
                    platformBadge: sanitizePlatformBadge((profile as any).platformBadge) ?? sanitizePlatformBadge((matchedPreset as any)?.platformBadge),
                    pixelSize: resolvedPixelSize,
                    bitDepth: sanitizeBitDepth((profile as any).bitDepth) ?? sanitizeBitDepth((matchedPreset as any)?.bitDepth),
                    buildDimensionMode: resolvedBuildDimensionMode,
                    materialMode: resolvedMaterialMode,
                    // A Multi-Tank machine has at least two by definition; the count is
                    // never left undefined in that mode, so nothing has to re-derive it.
                    tankCount: resolvedTankCount,
                    allowMultiPlate: (profile as any).allowMultiPlate !== false
                        && (matchedPreset as any)?.allowMultiPlate !== false,
                    plateShape: (profile as any).plateShape === 'circle'
                        || ((profile as any).plateShape == null && (matchedPreset as any)?.plateShape === 'circle')
                        ? 'circle'
                        : 'rectangle',
                    tankMaterials: resolvedMaterialMode === 'multiTank'
                        ? sanitizeTankMaterials((profile as any).tankMaterials, resolvedTankCount, availableTankMaterialIds)
                        : undefined,
                    notes: sanitizePrinterNotes((profile as any).notes),
                    officialPresetId,
                    officialPresetVersion: normalizeProfileVersion((profile as any).officialPresetVersion, fallbackOfficialPresetVersion),
                    missingPlugin: sanitizeMissingPlugin((profile as any).missingPlugin),
                    isOfficial: isOfficialProfileByHeuristic(profile),
                    isCustom: typeof profile.isCustom === 'boolean' ? profile.isCustom : !isOfficialProfileByHeuristic(profile),
                    buildVolumeMm: (() => {
                        // When buildDimensionMode is 'auto', compute width/depth from pixelSize × resolution
                        const toPositive = (v: unknown): number | undefined => {
                            const n = Number(v);
                            return Number.isFinite(n) && n > 0 ? n : undefined;
                        };
                        const rawW = toPositive((rawBuildVolume as any)?.width);
                        const rawD = toPositive((rawBuildVolume as any)?.depth);
                        const rawH = toPositive((rawBuildVolume as any)?.height)
                            ?? toPositive(fallbackBuildVolume?.height)
                            ?? 175;

                        if (resolvedBuildDimensionMode === 'auto' && resolvedPixelSize) {
                            const resX = Number(rawDisplay?.resolutionX) || fallbackDisplay?.resolutionX || 2560;
                            const resY = Number(rawDisplay?.resolutionY) || fallbackDisplay?.resolutionY || 1620;
                            const px = resolvedPixelSize;
                            return {
                                width: rawW ?? (resX * px.x) / 1000,
                                depth: rawD ?? (resY * px.y) / 1000,
                                height: rawH,
                            };
                        }

                        return {
                            width: rawW ?? fallbackBuildVolume?.width ?? 143,
                            depth: rawD ?? fallbackBuildVolume?.depth ?? 89,
                            height: rawH,
                        };
                    })(),
                    safetyMarginMm: explicitSafetyMargin ?? fallbackSafetyMargin,
                    display: {
                        resolutionX: Number(rawDisplay?.resolutionX) || fallbackDisplay?.resolutionX || 2560,
                        resolutionY: Number(rawDisplay?.resolutionY) || fallbackDisplay?.resolutionY || 1620,
                        outputFormat: normalizeOutputFormat(rawDisplay?.outputFormat)
                            ?? normalizeOutputFormat(fallbackDisplay?.outputFormat)
                            ?? '',
                        formatVersion: normalizeFormatVersion(rawDisplay?.formatVersion ?? fallbackDisplay?.formatVersion),
                        settingsMode: normalizeSettingsMode(rawDisplay?.settingsMode ?? fallbackDisplay?.settingsMode),
                        webcamRotationDeg: normalizeWebcamRotationDeg(
                            rawDisplay?.webcamRotationDeg
                            ?? rawDisplay?.webcamOrientation
                            ?? fallbackDisplay?.webcamRotationDeg
                            ?? (fallbackDisplay as { webcamOrientation?: unknown } | undefined)?.webcamOrientation,
                            DEFAULT_WEBCAM_ROTATION_DEG,
                        ),
                        mirrorX: normalizeMirrorFlag(rawDisplay?.mirrorX, normalizeMirrorFlag(fallbackDisplay?.mirrorX, false)),
                        mirrorY: normalizeMirrorFlag(rawDisplay?.mirrorY, normalizeMirrorFlag(fallbackDisplay?.mirrorY, false)),
                    },
                    network: networkProfileState.network,
                    networkFleet: networkProfileState.networkFleet,
                    activeNetworkDeviceId: networkProfileState.activeNetworkDeviceId,
                    networkConnection: networkProfileState.networkConnection,
                };
            })
            .filter((profile): profile is PrinterProfile => profile !== null)
        : fallback.printerProfiles;

    const fallbackPrinterId = printerProfiles[0]?.id ?? '';

    const materialProfiles = printerProfiles.length === 0
        ? []
        : Array.isArray(input?.materialProfiles) && input!.materialProfiles.length > 0
            ? input!.materialProfiles
                .map((profile): MaterialProfile | null => {
                    if (!profile || typeof profile.id !== 'string' || typeof profile.name !== 'string') {
                        return null;
                    }

                    const materialProfile = profile as any;
                    const availableTemplates = getAllMaterialTemplates();
                    const explicitTemplateId = typeof materialProfile.officialTemplateId === 'string'
                        ? materialProfile.officialTemplateId.trim()
                        : '';
                    const inferredTemplateId = explicitTemplateId || (
                        typeof materialProfile.id === 'string' && materialProfile.id.startsWith('material-default-')
                            ? availableTemplates.find((template) => createDefaultMaterialIdFromTemplateName(String((template as any).name ?? '')) === materialProfile.id)?.templateId ?? ''
                            : ''
                    );
                    const matchedTemplate = inferredTemplateId
                        ? availableTemplates.find((template) => (template.templateId ?? '').trim() === inferredTemplateId)
                        : undefined;

                    const rawPrinterId = (profile as any).printerProfileId;
                    const printerProfileId =
                        typeof rawPrinterId === 'string' && printerProfiles.some((printer) => printer.id === rawPrinterId)
                            ? rawPrinterId
                            : fallbackPrinterId;

                    return {
                        id: profile.id,
                        printerProfileId,
                        officialTemplateId: inferredTemplateId || undefined,
                        officialTemplateVersion: normalizeProfileVersion(materialProfile.officialTemplateVersion, normalizeProfileVersion((matchedTemplate as any)?.profileVersion, 1)),
                        locked: materialProfile.locked === true,
                        name: profile.name,
                        brand: typeof (profile as any).brand === 'string' ? (profile as any).brand : 'Default',
                        color: sanitizeMaterialColor((profile as any).color),
                        currencyCode: typeof (profile as any).currencyCode === 'string' ? (profile as any).currencyCode.toUpperCase() : 'USD',
                        bottlePrice: Number((profile as any).bottlePrice) || 0,
                        bottleCapacityMl: Number((profile as any).bottleCapacityMl) || 1000,
                        resinFamily: (profile.resinFamily ?? 'standard') as MaterialProfile['resinFamily'],
                        scaleCompensationPct: {
                            x: Number((profile as any).scaleCompensationPct?.x) || 0,
                            y: Number((profile as any).scaleCompensationPct?.y) || 0,
                            z: Number((profile as any).scaleCompensationPct?.z) || 0,
                        },
                        layerHeightMm: Number((profile as any).layerHeightMm) || 0.05,
                        normalExposureSec: Number((profile as any).normalExposureSec) || 2.5,
                        bottomExposureSec: Number((profile as any).bottomExposureSec) || 28,
                        bottomLayerCount: Number((profile as any).bottomLayerCount) || 5,
                        liftDistanceMm: Number((profile as any).liftDistanceMm) || 6,
                        liftSpeedMmMin: Number((profile as any).liftSpeedMmMin) || 60,
                        retractSpeedMmMin: Number((profile as any).retractSpeedMmMin) || 150,
                        minimumAaAlphaPercent: normalizeMinimumAaAlphaPercent((profile as any).minimumAaAlphaPercent, 35),
                        antiAliasingSettings: sanitizeMaterialAntiAliasingSettings((profile as any).antiAliasingSettings),
                        localSettingsByOutput: sanitizeLocalSettingsByOutput((profile as any).localSettingsByOutput),
                        compatiblePrinterProfileIds: sanitizeCompatiblePrinterIds((profile as any).compatiblePrinterProfileIds),
                    };
                })
                .filter((profile): profile is MaterialProfile => profile !== null)
            : createDefaultMaterials(printerProfiles);

    const ensuredMaterials = printerProfiles.length === 0
        ? []
        : materialProfiles.length > 0
            ? materialProfiles
            : createDefaultMaterials(printerProfiles);

    const requestedActivePrinterId =
        typeof input?.activePrinterProfileId === 'string'
            && printerProfiles.some((profile) => profile.id === input.activePrinterProfileId)
            ? input.activePrinterProfileId
            : printerProfiles[0]?.id ?? '';
    // A printer whose plugin is gone cannot print, so it must not stay the active
    // one: fall through to the next usable profile in the user's order. If every
    // profile is marked, the selection stays where it was rather than going blank.
    const requestedActiveIsUsable = requestedActivePrinterId.length > 0
        && !printerProfiles.find((profile) => profile.id === requestedActivePrinterId)?.missingPlugin;
    const activePrinterProfileId = requestedActiveIsUsable
        ? requestedActivePrinterId
        : (printerProfiles.find((profile) => !profile.missingPlugin)?.id ?? requestedActivePrinterId);

    const materialsForActivePrinter = ensuredMaterials.filter((profile) => profile.printerProfileId === activePrinterProfileId);
    const fallbackActiveMaterialId = materialsForActivePrinter[0]?.id ?? ensuredMaterials[0]?.id ?? '';

    const rawActiveMaterialByPrinter = (input as { activeMaterialProfileIdByPrinterId?: unknown } | null | undefined)
        ?.activeMaterialProfileIdByPrinterId;
    const rawMap = rawActiveMaterialByPrinter && typeof rawActiveMaterialByPrinter === 'object'
        ? rawActiveMaterialByPrinter as Record<string, unknown>
        : {};
    const rememberedMaterialByPrinter = readActiveMaterialByPrinterProfileFromStorage();
    const mappedActiveMaterialId = typeof rawMap[activePrinterProfileId] === 'string'
        ? String(rawMap[activePrinterProfileId]).trim()
        : '';
    const mappedActiveMaterialValid = mappedActiveMaterialId.length > 0
        && materialsForActivePrinter.some((profile) => profile.id === mappedActiveMaterialId);
    const rememberedActiveMaterialId = typeof rememberedMaterialByPrinter[activePrinterProfileId] === 'string'
        ? String(rememberedMaterialByPrinter[activePrinterProfileId]).trim()
        : '';
    const rememberedActiveMaterialValid = rememberedActiveMaterialId.length > 0
        && materialsForActivePrinter.some((profile) => profile.id === rememberedActiveMaterialId);

    const activeMaterialProfileId =
        rememberedActiveMaterialValid
            ? rememberedActiveMaterialId
            : mappedActiveMaterialValid
                ? mappedActiveMaterialId
                : (
                    typeof input?.activeMaterialProfileId === 'string'
                        && materialsForActivePrinter.some((profile) => profile.id === input.activeMaterialProfileId)
                        ? input.activeMaterialProfileId
                        : fallbackActiveMaterialId ?? ''
                );
    const activeMaterialProfileIdByPrinterId: Record<string, string> = {};

    printerProfiles.forEach((printer) => {
        const printerId = printer.id;
        const materialsForPrinter = ensuredMaterials.filter((profile) => profile.printerProfileId === printerId);
        if (materialsForPrinter.length === 0) return;

        const mappedId = typeof rawMap[printerId] === 'string' ? String(rawMap[printerId]).trim() : '';
        const mappedValid = mappedId.length > 0 && materialsForPrinter.some((profile) => profile.id === mappedId);
        const rememberedId = typeof rememberedMaterialByPrinter[printerId] === 'string'
            ? String(rememberedMaterialByPrinter[printerId]).trim()
            : '';
        const rememberedValid = rememberedId.length > 0 && materialsForPrinter.some((profile) => profile.id === rememberedId);
        const fallbackMaterialId = materialsForPrinter[0]!.id;
        activeMaterialProfileIdByPrinterId[printerId] = rememberedValid
            ? rememberedId
            : mappedValid
                ? mappedId
                : fallbackMaterialId;
    });

    if (activePrinterProfileId && activeMaterialProfileId) {
        activeMaterialProfileIdByPrinterId[activePrinterProfileId] = activeMaterialProfileId;
    }

    return {
        printerProfiles,
        materialProfiles: ensuredMaterials,
        activePrinterProfileId,
        activeMaterialProfileId,
        activeMaterialProfileIdByPrinterId,
    };
}

function persist(next: ProfileStoreState): void {
    if (!hasWindow()) return;
    try {
        const payload: PersistedProfileStoreEnvelope = {
            version: PROFILE_STORE_SCHEMA_VERSION,
            state: next,
        };

        const serialized = JSON.stringify(payload);
        window.localStorage.setItem(STORAGE_KEY, serialized);
        window.localStorage.setItem(STORAGE_BACKUP_KEY, serialized);
    } catch (error) {
        console.error('[ProfileStore] Failed to persist profile state', error);
    }
}

function parsePersistedState(raw: string | null): Partial<ProfileStoreState> | null {
    if (!raw) return null;

    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object') return null;

        const envelopeState = (parsed as any).state;
        if (envelopeState && typeof envelopeState === 'object') {
            return envelopeState as Partial<ProfileStoreState>;
        }

        return parsed as Partial<ProfileStoreState>;
    } catch {
        return null;
    }
}

function ensureHydrated(): void {
    if (!hasWindow()) return;
    if (isHydrated) return;
    hydratePluginRegistry();
    hydrateProfilesFromStorage();
}

export function hydrateProfilesFromStorage(): void {
    if (!hasWindow()) return;
    if (isHydrated) return;

    isHydrated = true;

    try {
        const candidateRawValues = [
            window.localStorage.getItem(STORAGE_KEY),
            window.localStorage.getItem(STORAGE_BACKUP_KEY),
            ...LEGACY_STORAGE_KEYS.map((key) => window.localStorage.getItem(key)),
        ];

        const parsed = candidateRawValues
            .map((raw) => parsePersistedState(raw))
            .find((candidate): candidate is Partial<ProfileStoreState> => candidate !== null);

        if (!parsed) {
            persist(state);
            return;
        }

        const sanitized = sanitizeState(parsed);
        const supportHaloExperimentOn = isExperimentEnabled('support-halo');
        state = supportHaloExperimentOn
            ? sanitized
            : {
                ...sanitized,
                materialProfiles: sanitized.materialProfiles.map((profile) => (
                    profile.antiAliasingSettings.supportHaloEnabled
                        ? {
                            ...profile,
                            antiAliasingSettings: {
                                ...profile.antiAliasingSettings,
                                supportHaloEnabled: false,
                            },
                        }
                        : profile
                )),
            };
        persist(state);
        notify();
    } catch (error) {
        console.error('[ProfileStore] Failed to hydrate profile state', error);
        state = createDefaultState();
        persist(state);
        notify();
    }
}

export function subscribeToProfileStore(listener: Listener): () => void {
    ensureHydrated();
    listeners.add(listener);
    return () => listeners.delete(listener);
}

let snapshot: ProfileStoreState | null = null;
let snapshotState: ProfileStoreState | null = null;
let snapshotRevision = -1;

/**
 * The snapshot changes identity when the state does *or* when the plugin
 * registry does. Presets and material templates are read out of the registry on
 * every call, so a snapshot that never moved would leave a freshly installed
 * plugin invisible until a reload: `useSyncExternalStore` compares by identity and
 * would skip the re-render that recomputes them.
 */
export function getProfileStoreSnapshot(): ProfileStoreState {
    ensureHydrated();
    const revision = getPluginRegistryRevision();
    if (!snapshot || snapshotState !== state || snapshotRevision !== revision) {
        snapshotState = state;
        snapshotRevision = revision;
        snapshot = { ...state };
    }
    return snapshot;
}

export function getProfileStoreServerSnapshot(): ProfileStoreState {
    if (!serverSnapshot) {
        serverSnapshot = createDefaultState();
    }
    return serverSnapshot;
}

function setState(next: ProfileStoreState): void {
    ensureHydrated();
    state = sanitizeState(next);
    persist(state);
    notify();
}

function getFirstMaterialForPrinter(printerId: string, sourceState: ProfileStoreState = state): MaterialProfile | null {
    return sourceState.materialProfiles.find((profile) => profile.printerProfileId === printerId) ?? null;
}

function ensureActiveMaterialForActivePrinter(nextState: ProfileStoreState): ProfileStoreState {
    if (!nextState.activePrinterProfileId) {
        return {
            ...nextState,
            materialProfiles: [],
            activeMaterialProfileId: '',
            activeMaterialProfileIdByPrinterId: {},
        };
    }

    const materialsForActivePrinter = nextState.materialProfiles.filter(
        (profile) => profile.printerProfileId === nextState.activePrinterProfileId,
    );
    const materialForActivePrinter = materialsForActivePrinter[0] ?? null;
    const activeMaterialByPrinter = {
        ...(nextState.activeMaterialProfileIdByPrinterId ?? {}),
    };

    if (!materialForActivePrinter) {
        const createdMaterial: MaterialProfile = {
            id: createId('material'),
            printerProfileId: nextState.activePrinterProfileId,
            officialTemplateId: undefined,
            officialTemplateVersion: undefined,
            name: 'Standard 405nm',
            brand: 'Default',
            currencyCode: 'USD',
            bottlePrice: 24.99,
            bottleCapacityMl: 1000,
            resinFamily: 'standard',
            scaleCompensationPct: { x: 0, y: 0, z: 0 },
            layerHeightMm: 0.05,
            normalExposureSec: 2.5,
            bottomExposureSec: 28,
            bottomLayerCount: 5,
            liftDistanceMm: 6,
            liftSpeedMmMin: 60,
            retractSpeedMmMin: 150,
            minimumAaAlphaPercent: 35,
            antiAliasingSettings: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
            localSettingsByOutput: undefined,
        };

        activeMaterialByPrinter[nextState.activePrinterProfileId] = createdMaterial.id;

        return {
            ...nextState,
            materialProfiles: [...nextState.materialProfiles, createdMaterial],
            activeMaterialProfileId: createdMaterial.id,
            activeMaterialProfileIdByPrinterId: activeMaterialByPrinter,
        };
    }

    const activeMaterialValid = nextState.materialProfiles.some(
        (profile) => profile.id === nextState.activeMaterialProfileId && profile.printerProfileId === nextState.activePrinterProfileId,
    );

    if (activeMaterialValid) {
        const rememberedMaterialByPrinter = readActiveMaterialByPrinterProfileFromStorage();
        const rememberedFromSidecar = typeof rememberedMaterialByPrinter[nextState.activePrinterProfileId] === 'string'
            ? rememberedMaterialByPrinter[nextState.activePrinterProfileId].trim()
            : '';
        const rememberedFromSidecarStillExists = rememberedFromSidecar.length > 0
            && materialsForActivePrinter.some((profile) => profile.id === rememberedFromSidecar);

        if (rememberedFromSidecarStillExists && rememberedFromSidecar !== nextState.activeMaterialProfileId) {
            activeMaterialByPrinter[nextState.activePrinterProfileId] = rememberedFromSidecar;
            return {
                ...nextState,
                activeMaterialProfileId: rememberedFromSidecar,
                activeMaterialProfileIdByPrinterId: activeMaterialByPrinter,
            };
        }

        const rememberedMaterialId = activeMaterialByPrinter[nextState.activePrinterProfileId];
        const rememberedMaterialStillExists = typeof rememberedMaterialId === 'string'
            && rememberedMaterialId.trim().length > 0
            && materialsForActivePrinter.some((profile) => profile.id === rememberedMaterialId);

        if (rememberedMaterialStillExists && rememberedMaterialId !== nextState.activeMaterialProfileId) {
            return {
                ...nextState,
                activeMaterialProfileId: rememberedMaterialId,
            };
        }

        if (activeMaterialByPrinter[nextState.activePrinterProfileId] === nextState.activeMaterialProfileId) {
            return nextState;
        }

        activeMaterialByPrinter[nextState.activePrinterProfileId] = nextState.activeMaterialProfileId;
        return {
            ...nextState,
            activeMaterialProfileIdByPrinterId: activeMaterialByPrinter,
        };
    }

    const rememberedMaterialId = activeMaterialByPrinter[nextState.activePrinterProfileId];
    const rememberedMaterialStillExists = typeof rememberedMaterialId === 'string'
        && rememberedMaterialId.trim().length > 0
        && materialsForActivePrinter.some((profile) => profile.id === rememberedMaterialId);
    const restoredMaterialId = rememberedMaterialStillExists ? rememberedMaterialId : materialForActivePrinter.id;
    activeMaterialByPrinter[nextState.activePrinterProfileId] = restoredMaterialId;

    return {
        ...nextState,
        activeMaterialProfileId: restoredMaterialId,
        activeMaterialProfileIdByPrinterId: activeMaterialByPrinter,
    };
}

function createId(prefix: 'printer' | 'material' | 'network-device'): string {
    const rand = Math.random().toString(36).slice(2, 9);
    return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function setActivePrinterProfile(id: string): void {
    ensureHydrated();
    if (!state.printerProfiles.some((profile) => profile.id === id)) return;
    if (state.activePrinterProfileId === id) return;

    const remembered = readActiveMaterialByPrinterProfileFromStorage();
    const rememberedMaterialId = typeof remembered[id] === 'string' ? remembered[id].trim() : '';
    const nextState = ensureActiveMaterialForActivePrinter({
        ...state,
        activePrinterProfileId: id,
    });

    const rememberedMaterialValid = rememberedMaterialId.length > 0
        && nextState.materialProfiles.some((profile) => profile.printerProfileId === id && profile.id === rememberedMaterialId);

    setState(rememberedMaterialValid
        ? {
            ...nextState,
            activeMaterialProfileId: rememberedMaterialId,
            activeMaterialProfileIdByPrinterId: {
                ...(nextState.activeMaterialProfileIdByPrinterId ?? {}),
                [id]: rememberedMaterialId,
            },
        }
        : nextState);
}

export function setActiveMaterialProfile(id: string): void {
    ensureHydrated();
    const match = state.materialProfiles.find((profile) => profile.id === id);
    if (!match) return;
    if (match.printerProfileId !== state.activePrinterProfileId) return;
    const currentMappedId = state.activeMaterialProfileIdByPrinterId?.[state.activePrinterProfileId] ?? '';
    const remembered = readActiveMaterialByPrinterProfileFromStorage();
    const rememberedMappedId = remembered[state.activePrinterProfileId] ?? '';
    if (state.activeMaterialProfileId === id && currentMappedId === id && rememberedMappedId === id) return;

    remembered[state.activePrinterProfileId] = id;
    writeActiveMaterialByPrinterProfileToStorage(remembered);

    setState({
        ...state,
        activeMaterialProfileId: id,
        activeMaterialProfileIdByPrinterId: {
            ...(state.activeMaterialProfileIdByPrinterId ?? {}),
            [state.activePrinterProfileId]: id,
        },
    });
}

export function addPrinterProfile(partial?: Partial<Omit<PrinterProfile, 'id'>>): string {
    ensureHydrated();
    const networkSupport = normalizeNetworkSupport(partial?.networkSupport);
    const networkSettings = sanitizePrinterNetworkSettings(partial?.network);

    const resolvedBuildDimensionMode = normalizeBuildDimensionMode((partial as any)?.buildDimensionMode) ?? 'manual';
    const resolvedPixelSize = sanitizePixelSize(partial?.pixelSize);
    let resolvedBuildVolumeMm = partial?.buildVolumeMm ?? { width: 143, depth: 89, height: 175 };

    // When auto mode is active and pixelSize is known, ensure build volume is computed
    // from pixelSize × resolution (not a stale fallback).
    if (resolvedBuildDimensionMode === 'auto' && resolvedPixelSize && partial?.display) {
        const resX = partial.display.resolutionX ?? 2560;
        const resY = partial.display.resolutionY ?? 1620;
        if (
            !resolvedBuildVolumeMm
            || (resolvedBuildVolumeMm.width === 143 && resolvedBuildVolumeMm.depth === 89)
        ) {
            resolvedBuildVolumeMm = {
                width: (resX * resolvedPixelSize.x) / 1000,
                depth: (resY * resolvedPixelSize.y) / 1000,
                height: resolvedBuildVolumeMm?.height ?? 175,
            };
        }
    }

    const profile: PrinterProfile = {
        id: createId('printer'),
        name: partial?.name?.trim() || `Printer ${state.printerProfiles.length + 1}`,
        manufacturer: partial?.manufacturer?.trim() || 'Generic',
        imageDataUrl: partial?.imageDataUrl,
        antiAliasing: normalizeAntiAliasingSupport(partial?.antiAliasing),
        networkSupport,
        hasCamera: normalizeCameraSupport(partial?.hasCamera),
        networkFilter: sanitizeNetworkFilter(partial?.networkFilter),
        platformBadge: sanitizePlatformBadge(partial?.platformBadge),
        pixelSize: resolvedPixelSize,
        bitDepth: sanitizeBitDepth(partial?.bitDepth),
        buildDimensionMode: resolvedBuildDimensionMode,
        officialPresetId: partial?.officialPresetId?.trim(),
        officialPresetVersion: Number.isFinite(Number((partial as any)?.officialPresetVersion))
            ? normalizeProfileVersion((partial as any).officialPresetVersion, 1)
            : undefined,
        isOfficial: partial?.isOfficial ?? false,
        isCustom: partial?.isCustom ?? true,
        buildVolumeMm: resolvedBuildVolumeMm,
        safetyMarginMm: sanitizeSafetyMarginMm(partial?.safetyMarginMm),
        display: {
            resolutionX: partial?.display?.resolutionX ?? 2560,
            resolutionY: partial?.display?.resolutionY ?? 1620,
            outputFormat: normalizeOutputFormat(partial?.display?.outputFormat) ?? '',
            formatVersion: normalizeFormatVersion(partial?.display?.formatVersion),
            settingsMode: normalizeSettingsMode(partial?.display?.settingsMode),
            webcamRotationDeg: normalizeWebcamRotationDeg(
                partial?.display?.webcamRotationDeg ?? (partial?.display as { webcamOrientation?: unknown } | undefined)?.webcamOrientation,
                DEFAULT_WEBCAM_ROTATION_DEG,
            ),
            mirrorX: normalizeMirrorFlag(partial?.display?.mirrorX, false),
            mirrorY: normalizeMirrorFlag(partial?.display?.mirrorY, false),
        },
        network: networkSettings,
        networkFleet: networkSupport ? sanitizePrinterNetworkFleet(partial?.networkFleet, networkSupport, networkSettings.ipAddress) : undefined,
        activeNetworkDeviceId: typeof partial?.activeNetworkDeviceId === 'string' ? partial.activeNetworkDeviceId.trim() || undefined : undefined,
        networkConnection: networkSupport
            ? sanitizePrinterNetworkConnectionState(partial?.networkConnection, networkSupport, networkSettings.ipAddress)
            : undefined,
    };

    const nextState = {
        ...state,
        printerProfiles: [...state.printerProfiles, profile],
        activePrinterProfileId: profile.id,
    };

    setState(ensureActiveMaterialForActivePrinter(nextState));

    return profile.id;
}

/**
 * Marks every profile whose preset came from `pluginId` as missing, which is what
 * the printer rail greys out. Profiles are matched by preset id, so profiles created
 * before the package ever recorded provenance are covered too.
 */
export function markPrinterProfilesMissingPlugin(
    pluginId: string,
    pluginName: string,
    presetIds: readonly string[],
): void {
    ensureHydrated();
    const ids = new Set(presetIds);
    if (ids.size === 0) return;
    let changed = false;
    const printerProfiles = state.printerProfiles.map((profile) => {
        const presetId = resolveOfficialPresetId(profile);
        if (!presetId || !ids.has(presetId)) return profile;
        if (profile.missingPlugin?.id === pluginId) return profile;
        changed = true;
        return { ...profile, missingPlugin: { id: pluginId, name: pluginName } };
    });
    if (!changed) return;
    setState({ ...state, printerProfiles });
}

/** Clears the mark once the plugin (and the presets behind those profiles) is back. */
export function clearPrinterProfilesMissingPlugin(pluginId: string, presetIds: readonly string[]): void {
    ensureHydrated();
    const ids = new Set(presetIds);
    let changed = false;
    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.missingPlugin?.id !== pluginId) return profile;
        const presetId = resolveOfficialPresetId(profile);
        if (ids.size > 0 && (!presetId || !ids.has(presetId))) return profile;
        changed = true;
        const { missingPlugin: _missing, ...rest } = profile;
        return rest;
    });
    if (!changed) return;
    setState({ ...state, printerProfiles });
}

export function getAvailablePrinterPresets(): PrinterPreset[] {
    ensureHydrated();
    return getAllPrinterPresets();
}

/**
 * Presets shown as standalone cards in the printer library: the full set minus
 * hidden variants (`isModelVariant`). Family presets that carry `modelVariants`
 * remain, and resolve to a concrete variant via {@link getPrinterPresetVariants}.
 */
export function getLibraryPrinterPresets(): PrinterPreset[] {
    ensureHydrated();
    return getAllPrinterPresets().filter((preset) => preset.isModelVariant !== true);
}

/**
 * Resolve the concrete variant presets of a family preset, ordered as declared
 * in its `modelVariants`. Returns [] for non-family presets or unknown ids.
 */
export function getPrinterPresetVariants(presetId: string): PrinterPreset[] {
    ensureHydrated();
    const presets = getAllPrinterPresets();
    const family = presets.find((preset) => preset.presetId === presetId);
    if (!family?.modelVariants?.length) return [];
    return family.modelVariants
        .map((variantId) => presets.find((preset) => preset.presetId === variantId))
        .filter((preset): preset is PrinterPreset => preset != null);
}

/**
 * Match a detected bit-depth (e.g. from a plugin `printerData` probe) to a
 * variant preset by comparing against each variant's declared `bitDepth.bits`.
 */
export function matchPrinterVariantByBitDepth(variants: PrinterPreset[], detectedBitDepth: number | null | undefined): PrinterPreset | null {
    if (!Number.isFinite(detectedBitDepth)) return null;
    return variants.find((variant) => variant.bitDepth?.bits === detectedBitDepth) ?? null;
}

/** Add an official profile from a preset when this build still has that preset. */
export function addPrinterProfileFromPresetIfAvailable(presetId: string | null | undefined): string | null {
    const id = typeof presetId === 'string' ? presetId.trim() : '';
    if (!id) return null;
    if (!getAllPrinterPresets().some((preset) => preset.presetId === id)) return null;
    return addPrinterProfileFromPreset(id);
}

export function addPrinterProfileFromPreset(presetId: string): string {
    ensureHydrated();
    const preset = getAllPrinterPresets().find((item) => item.presetId === presetId);
    if (!preset) {
        throw new Error(`[ProfileStore] Unknown printer preset id: ${presetId}`);
    }

    const existingOfficial = state.printerProfiles.find((profile) => (
        profile.isOfficial
        && resolveOfficialPresetId(profile) === presetId
    ));

    if (existingOfficial) {
        // Refresh the existing profile with current preset data — cached profiles
        // may have stale buildDimensionMode/buildVolumeMm from an older schema.
        const refinedBuildDimensionMode = normalizeBuildDimensionMode((preset as any).buildDimensionMode);
        const needsRefresh = (
            (existingOfficial.buildDimensionMode !== refinedBuildDimensionMode)
            || (refinedBuildDimensionMode === 'auto' && existingOfficial.pixelSize == null)
        );
        if (needsRefresh && refinedBuildDimensionMode != null) {
            const idx = state.printerProfiles.indexOf(existingOfficial);
            if (idx !== -1) {
                state.printerProfiles[idx] = {
                    ...existingOfficial,
                    buildDimensionMode: refinedBuildDimensionMode,
                    pixelSize: existingOfficial.pixelSize ?? preset.pixelSize,
                    buildVolumeMm: preset.buildVolumeMm,
                };
                persist(state);
                notify();
            }
        }
        return existingOfficial.id;
    }

    return addPrinterProfile({
        name: preset.name,
        manufacturer: preset.manufacturer,
        imageDataUrl: preset.imageAssetPath,
        antiAliasing: normalizeAntiAliasingSupport((preset as any).antiAliasing),
        networkSupport: normalizeNetworkSupport(preset.networkSupport),
        hasCamera: normalizeCameraSupport((preset as any).hasCamera),
        networkFilter: sanitizeNetworkFilter((preset as any).networkFilter),
        platformBadge: sanitizePlatformBadge((preset as any).platformBadge),
        pixelSize: sanitizePixelSize((preset as any).pixelSize),
        bitDepth: sanitizeBitDepth((preset as any).bitDepth),
        buildDimensionMode: normalizeBuildDimensionMode((preset as any).buildDimensionMode) ?? 'manual',
        officialPresetId: preset.presetId,
        officialPresetVersion: normalizeProfileVersion((preset as any).profileVersion, 1),
        isOfficial: true,
        isCustom: false,
        buildVolumeMm: preset.buildVolumeMm,
        safetyMarginMm: sanitizeSafetyMarginMm((preset as any).safetyMarginMm),
        display: {
            resolutionX: preset.display.resolutionX,
            resolutionY: preset.display.resolutionY,
            outputFormat: normalizeOutputFormat(preset.display.outputFormat) ?? '',
            formatVersion: normalizeFormatVersion((preset.display as { formatVersion?: unknown }).formatVersion),
            settingsMode: normalizeSettingsMode((preset.display as { settingsMode?: unknown }).settingsMode),
            webcamRotationDeg: normalizeWebcamRotationDeg(
                (preset.display as { webcamRotationDeg?: unknown; webcamOrientation?: unknown }).webcamRotationDeg
                ?? (preset.display as { webcamRotationDeg?: unknown; webcamOrientation?: unknown }).webcamOrientation,
                DEFAULT_WEBCAM_ROTATION_DEG,
            ),
            mirrorX: normalizeMirrorFlag((preset.display as { mirrorX?: unknown }).mirrorX, false),
            mirrorY: normalizeMirrorFlag((preset.display as { mirrorY?: unknown }).mirrorY, false),
        },
    });
}

export function addMaterialProfile(
    printerProfileId: string,
    partial?: Partial<Omit<MaterialProfile, 'id' | 'printerProfileId'>>,
): string {
    ensureHydrated();
    if (!state.printerProfiles.some((profile) => profile.id === printerProfileId)) {
        throw new Error(`[ProfileStore] Cannot add material. Unknown printer profile id: ${printerProfileId}`);
    }

    const profile: MaterialProfile = {
        id: createId('material'),
        printerProfileId,
        officialTemplateId: typeof (partial as any)?.officialTemplateId === 'string' && (partial as any).officialTemplateId.trim().length > 0
            ? (partial as any).officialTemplateId.trim()
            : undefined,
        officialTemplateVersion: Number.isFinite(Number((partial as any)?.officialTemplateVersion))
            ? normalizeProfileVersion((partial as any).officialTemplateVersion, 1)
            : undefined,
        locked: (partial as any)?.locked === true,
        name: partial?.name?.trim() || `Material ${state.materialProfiles.length + 1}`,
        brand: partial?.brand?.trim() || 'Default',
        color: sanitizeMaterialColor(partial?.color),
        currencyCode: partial?.currencyCode?.trim().toUpperCase() || 'USD',
        bottlePrice: partial?.bottlePrice ?? 0,
        bottleCapacityMl: partial?.bottleCapacityMl ?? 1000,
        resinFamily: partial?.resinFamily ?? 'standard',
        scaleCompensationPct: {
            x: partial?.scaleCompensationPct?.x ?? 0,
            y: partial?.scaleCompensationPct?.y ?? 0,
            z: partial?.scaleCompensationPct?.z ?? 0,
        },
        layerHeightMm: partial?.layerHeightMm ?? 0.05,
        normalExposureSec: partial?.normalExposureSec ?? 2.5,
        bottomExposureSec: partial?.bottomExposureSec ?? 28,
        bottomLayerCount: partial?.bottomLayerCount ?? 5,
        liftDistanceMm: partial?.liftDistanceMm ?? 6,
        liftSpeedMmMin: partial?.liftSpeedMmMin ?? 60,
        retractSpeedMmMin: partial?.retractSpeedMmMin ?? 150,
        minimumAaAlphaPercent: normalizeMinimumAaAlphaPercent(partial?.minimumAaAlphaPercent, 35),
        antiAliasingSettings: sanitizeMaterialAntiAliasingSettings(partial?.antiAliasingSettings),
        localSettingsByOutput: sanitizeLocalSettingsByOutput(partial?.localSettingsByOutput),
        compatiblePrinterProfileIds: sanitizeCompatiblePrinterIds(partial?.compatiblePrinterProfileIds, printerProfileId),
    };

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles: [...state.materialProfiles, profile],
        activePrinterProfileId: printerProfileId,
        activeMaterialProfileId: profile.id,
    }));

    return profile.id;
}

export function updatePrinterProfile(id: string, updates: Partial<Omit<PrinterProfile, 'id'>>): void {
    ensureHydrated();
    let changed = false;

    const filterOfficialPrinterProfileUpdates = (
        sourceUpdates: Partial<Omit<PrinterProfile, 'id'>>,
    ): Partial<Omit<PrinterProfile, 'id'>> => {
        const nextUpdates: Partial<Omit<PrinterProfile, 'id'>> = {};

        if (Object.prototype.hasOwnProperty.call(sourceUpdates, 'networkSupport')) {
            nextUpdates.networkSupport = sourceUpdates.networkSupport;
        }

        if (Object.prototype.hasOwnProperty.call(sourceUpdates, 'hasCamera')) {
            nextUpdates.hasCamera = sourceUpdates.hasCamera;
        }

        if (Object.prototype.hasOwnProperty.call(sourceUpdates, 'materialMode')) {
            nextUpdates.materialMode = sourceUpdates.materialMode;
        }

        if (Object.prototype.hasOwnProperty.call(sourceUpdates, 'notes')) {
            nextUpdates.notes = sourceUpdates.notes;
        }

        if (Object.prototype.hasOwnProperty.call(sourceUpdates, 'tankCount')) {
            nextUpdates.tankCount = sourceUpdates.tankCount;
        }

        if (Object.prototype.hasOwnProperty.call(sourceUpdates, 'tankMaterials')) {
            nextUpdates.tankMaterials = sourceUpdates.tankMaterials;
        }

        if (sourceUpdates.display) {
            const nextDisplay: Partial<PrinterProfile['display']> = {};
            if (Object.prototype.hasOwnProperty.call(sourceUpdates.display, 'outputFormat')) {
                nextDisplay.outputFormat = sourceUpdates.display.outputFormat;
            }
            if (Object.prototype.hasOwnProperty.call(sourceUpdates.display, 'formatVersion')) {
                nextDisplay.formatVersion = sourceUpdates.display.formatVersion;
            }
            // Which material-settings source a job uses is a user preference, not a
            // fact about the machine, so an official profile may change it.
            if (Object.prototype.hasOwnProperty.call(sourceUpdates.display, 'settingsMode')) {
                nextDisplay.settingsMode = sourceUpdates.display.settingsMode;
            }
            if (Object.prototype.hasOwnProperty.call(sourceUpdates.display, 'webcamRotationDeg')) {
                nextDisplay.webcamRotationDeg = sourceUpdates.display.webcamRotationDeg;
            }
            if (Object.prototype.hasOwnProperty.call(sourceUpdates.display as Record<string, unknown>, 'webcamOrientation')) {
                nextDisplay.webcamRotationDeg = (sourceUpdates.display as { webcamOrientation?: unknown }).webcamOrientation as PrinterWebcamRotationDeg;
            }
            if (Object.keys(nextDisplay).length > 0) {
                nextUpdates.display = nextDisplay as PrinterProfile['display'];
            }
        }

        return nextUpdates;
    };

    const targetProfile = state.printerProfiles.find((profile) => profile.id === id);
    const appliedUpdates = targetProfile?.isOfficial === true
        ? filterOfficialPrinterProfileUpdates(updates)
        : updates;
    const hasNetworkSupportUpdate = Object.prototype.hasOwnProperty.call(appliedUpdates, 'networkSupport');
    const hasBuildDimensionModeUpdate = Object.prototype.hasOwnProperty.call(appliedUpdates, 'buildDimensionMode');

    if (targetProfile?.isOfficial === true && Object.keys(appliedUpdates).length === 0) {
        return;
    }

    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.id !== id) return profile;
        changed = true;

        const nextNetworkSupport = hasNetworkSupportUpdate
            ? normalizeNetworkSupport(appliedUpdates.networkSupport)
            : profile.networkSupport;
        // An explicit "None" has to outlive the empty value, or hydration reads the
        // profile as "no choice made" and restores the preset's mode.
        const nextNetworkSupportDisabled = hasNetworkSupportUpdate
            ? !nextNetworkSupport
            : profile.networkSupportDisabled;
        const nextTankCount = appliedUpdates.tankCount !== undefined
            ? sanitizeTankCount(appliedUpdates.tankCount)
            : profile.tankCount;
        const nextNetwork = appliedUpdates.network !== undefined
            ? sanitizePrinterNetworkSettings(appliedUpdates.network)
            : sanitizePrinterNetworkSettings(profile.network);
        const nextNetworkConnection = appliedUpdates.networkConnection !== undefined
            ? (
                nextNetworkSupport
                    ? sanitizePrinterNetworkConnectionState(
                        appliedUpdates.networkConnection,
                        nextNetworkSupport,
                        nextNetwork.ipAddress,
                    )
                    : undefined
            )
            : profile.networkConnection;
        const nextNetworkProfileState = nextNetworkSupport
            ? deriveNetworkProfileState(
                {
                    ...profile,
                    networkSupport: nextNetworkSupport,
                    network: nextNetwork,
                    networkFleet: appliedUpdates.networkFleet !== undefined ? appliedUpdates.networkFleet : profile.networkFleet,
                    activeNetworkDeviceId: appliedUpdates.activeNetworkDeviceId !== undefined ? appliedUpdates.activeNetworkDeviceId : profile.activeNetworkDeviceId,
                    networkConnection: nextNetworkConnection,
                },
                nextNetworkSupport,
            )
            : {
                network: nextNetwork,
                networkFleet: undefined,
                activeNetworkDeviceId: undefined,
                networkConnection: undefined,
            };

        return {
            ...profile,
            ...appliedUpdates,
            networkSupportDisabled: nextNetworkSupportDisabled,
            name: appliedUpdates.name !== undefined ? appliedUpdates.name : profile.name,
            manufacturer: appliedUpdates.manufacturer !== undefined ? appliedUpdates.manufacturer : profile.manufacturer,
            antiAliasing: appliedUpdates.antiAliasing !== undefined
                ? normalizeAntiAliasingSupport(appliedUpdates.antiAliasing)
                : profile.antiAliasing,
            networkSupport: nextNetworkSupport,
            materialMode: appliedUpdates.materialMode !== undefined
                ? normalizeMaterialMode(appliedUpdates.materialMode)
                : profile.materialMode,
            tankCount: nextTankCount,
            // Resized to the tank count here; `sanitizeState` is what drops ids whose
            // material is gone, so it can see the material list this update produces.
            tankMaterials: nextTankCount
                ? Array.from({ length: nextTankCount }, (_, index) => (
                    (appliedUpdates.tankMaterials !== undefined
                        ? appliedUpdates.tankMaterials
                        : profile.tankMaterials)?.[index] ?? ''
                ))
                : undefined,
            notes: appliedUpdates.notes !== undefined
                ? sanitizePrinterNotes(appliedUpdates.notes)
                : profile.notes,
            hasCamera: appliedUpdates.hasCamera !== undefined
                ? normalizeCameraSupport(appliedUpdates.hasCamera)
                : profile.hasCamera,
            networkFilter: appliedUpdates.networkFilter !== undefined
                ? sanitizeNetworkFilter(appliedUpdates.networkFilter)
                : profile.networkFilter,
            platformBadge: appliedUpdates.platformBadge !== undefined
                ? sanitizePlatformBadge(appliedUpdates.platformBadge)
                : profile.platformBadge,
            pixelSize: appliedUpdates.pixelSize !== undefined
                ? sanitizePixelSize(appliedUpdates.pixelSize)
                : profile.pixelSize,
            bitDepth: appliedUpdates.bitDepth !== undefined
                ? sanitizeBitDepth(appliedUpdates.bitDepth)
                : profile.bitDepth,
            buildDimensionMode: hasBuildDimensionModeUpdate
                ? (normalizeBuildDimensionMode((appliedUpdates as any).buildDimensionMode) ?? 'manual')
                : (profile.buildDimensionMode ?? 'manual'),
            isOfficial: profile.isOfficial,
            isCustom: profile.isCustom,
            buildVolumeMm: appliedUpdates.buildVolumeMm ?? profile.buildVolumeMm,
            safetyMarginMm: appliedUpdates.safetyMarginMm !== undefined
                ? sanitizeSafetyMarginMm(appliedUpdates.safetyMarginMm)
                : profile.safetyMarginMm,
            display: appliedUpdates.display
                ? {
                    resolutionX: Number(appliedUpdates.display.resolutionX) || profile.display.resolutionX,
                    resolutionY: Number(appliedUpdates.display.resolutionY) || profile.display.resolutionY,
                    outputFormat: normalizeOutputFormat(appliedUpdates.display.outputFormat)
                        ?? normalizeOutputFormat(profile.display.outputFormat)
                        ?? profile.display.outputFormat,
                    formatVersion: normalizeFormatVersion(appliedUpdates.display.formatVersion ?? profile.display.formatVersion),
                    settingsMode: normalizeSettingsMode(appliedUpdates.display.settingsMode ?? profile.display.settingsMode),
                    webcamRotationDeg: normalizeWebcamRotationDeg(
                        appliedUpdates.display.webcamRotationDeg
                        ?? (appliedUpdates.display as { webcamOrientation?: unknown }).webcamOrientation
                        ?? profile.display.webcamRotationDeg
                        ?? (profile.display as { webcamOrientation?: unknown }).webcamOrientation,
                        DEFAULT_WEBCAM_ROTATION_DEG,
                    ),
                    mirrorX: normalizeMirrorFlag(appliedUpdates.display.mirrorX, profile.display.mirrorX === true),
                    mirrorY: normalizeMirrorFlag(appliedUpdates.display.mirrorY, profile.display.mirrorY === true),
                }
                : profile.display,
            network: nextNetworkProfileState.network,
            networkFleet: nextNetworkProfileState.networkFleet,
            activeNetworkDeviceId: nextNetworkProfileState.activeNetworkDeviceId,
            networkConnection: nextNetworkProfileState.networkConnection,
        };
    });

    if (!changed) return;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles,
    }));
}

export function updatePrinterNetworkSettings(id: string, updates: Partial<PrinterNetworkSettings>): void {
    ensureHydrated();
    let changed = false;

    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.id !== id) return profile;

        const current = sanitizePrinterNetworkSettings(profile.network);
        const next = sanitizePrinterNetworkSettings({
            ...current,
            ...updates,
        });

        if (
            next.discoveryEnabled === current.discoveryEnabled
            && next.ipAddress === current.ipAddress
        ) {
            return profile;
        }

        changed = true;

        return {
            ...profile,
            network: next,
        };
    });

    if (!changed) return;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles,
    }));
}

export function updatePrinterNetworkConnectionStatus(
    id: string,
    updates: Partial<PrinterNetworkConnectionState>,
): void {
    ensureHydrated();
    let changed = false;

    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.id !== id) return profile;
        if (!profile.networkSupport) return profile;

        const base = sanitizePrinterNetworkConnectionState(
            profile.networkConnection,
            profile.networkSupport,
            sanitizePrinterNetworkSettings(profile.network).ipAddress,
        );

        const next = sanitizePrinterNetworkConnectionState(
            {
                ...base,
                ...updates,
            },
            profile.networkSupport,
            sanitizePrinterNetworkSettings(profile.network).ipAddress,
        );

        if (
            next.mode === base.mode
            && next.connected === base.connected
            && next.hostName === base.hostName
            && next.ipAddress === base.ipAddress
            && next.port === base.port
            && next.lastCheckedAt === base.lastCheckedAt
            && next.statusText === base.statusText
            && next.selectedMaterialId === base.selectedMaterialId
            && next.selectedMaterialName === base.selectedMaterialName
            && next.selectedMaterialLayerHeightMm === base.selectedMaterialLayerHeightMm
            && next.selectedMaterialNormalExposureSec === base.selectedMaterialNormalExposureSec
            && next.selectedMaterialBottomExposureSec === base.selectedMaterialBottomExposureSec
            && next.selectedMaterialBottomLayerCount === base.selectedMaterialBottomLayerCount
        ) {
            return profile;
        }

        changed = true;
        const fleet = Array.isArray(profile.networkFleet) ? [...profile.networkFleet] : [];
        const activeDeviceId = profile.activeNetworkDeviceId?.trim() || '';
        const activeIndex = fleet.findIndex((device) => device.id === activeDeviceId);

        if (activeIndex >= 0) {
            const resolvedDisplayName = (
                next.connected && next.hostName.trim().length > 0
                    ? next.hostName
                    : fleet[activeIndex].displayName || next.hostName || next.ipAddress || 'Printer'
            );

            fleet[activeIndex] = {
                ...fleet[activeIndex],
                ...next,
                displayName: resolvedDisplayName,
            };
        } else if (hasMeaningfulPrinterNetworkConnection(next)) {
            fleet.push({
                id: createId('network-device'),
                displayName: next.hostName || next.ipAddress || 'Printer',
                ...next,
            });
        }

        return {
            ...profile,
            networkFleet: fleet,
            networkConnection: next,
        };
    });

    if (!changed) return;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles,
    }));
}

export function updateMaterialProfile(id: string, updates: Partial<Omit<MaterialProfile, 'id'>>): void {
    ensureHydrated();
    let changed = false;

    const materialProfiles = state.materialProfiles.map((profile) => {
        if (profile.id !== id) return profile;
        // Official template materials are read-only; only internal update paths (applyOfficialMaterialProfileUpdate) may change them.
        const isOfficial = typeof profile.officialTemplateId === 'string' && profile.officialTemplateId.trim().length > 0;
        // User-locked custom materials are read-only too; only setMaterialProfileLocked may change them.
        if (isOfficial || profile.locked === true) return profile;
        changed = true;
        return {
            ...profile,
            ...updates,
            printerProfileId: profile.printerProfileId,
            locked: profile.locked,
            brand: updates.brand !== undefined ? updates.brand : profile.brand,
            // An explicit `color: undefined` is "remove the colour", not "leave it".
            // The editor sends exactly that when the user picks None, and testing the
            // value instead of the key kept the old colour on save.
            color: Object.prototype.hasOwnProperty.call(updates, 'color')
                ? sanitizeMaterialColor(updates.color)
                : profile.color,
            currencyCode: updates.currencyCode !== undefined ? updates.currencyCode.toUpperCase() : profile.currencyCode,
            name: updates.name !== undefined ? updates.name : profile.name,
            localSettingsByOutput: updates.localSettingsByOutput !== undefined
                ? sanitizeLocalSettingsByOutput(updates.localSettingsByOutput)
                : profile.localSettingsByOutput,
            antiAliasingSettings: updates.antiAliasingSettings !== undefined
                ? sanitizeMaterialAntiAliasingSettings(updates.antiAliasingSettings)
                : profile.antiAliasingSettings,
            compatiblePrinterProfileIds: updates.compatiblePrinterProfileIds !== undefined
                ? sanitizeCompatiblePrinterIds(updates.compatiblePrinterProfileIds, profile.printerProfileId)
                : profile.compatiblePrinterProfileIds,
        };
    });

    if (!changed) return;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles,
    }));
}

/**
 * Synchronizes Support Contact Halo settings across all material profiles
 * (including official template and user-locked profiles) and any persisted
 * slicing session AA overrides when the `support-halo` experiment master
 * toggle is turned On or Off in Settings -> Experiments.
 */
export function applySupportHaloExperimentState(enabled: boolean): void {
    ensureHydrated();
    const haloPatch: Partial<MaterialAntiAliasingSettings> = enabled
        ? {
            supportHaloEnabled: true,
            supportHaloAuto: true,
            ...getAutoSupportHaloResetPatch(),
        }
        : {
            supportHaloEnabled: false,
        };

    const materialProfiles = state.materialProfiles.map((profile) => ({
        ...profile,
        antiAliasingSettings: sanitizeMaterialAntiAliasingSettings({
            ...(profile.antiAliasingSettings ?? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS),
            ...haloPatch,
        }),
    }));

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles,
    }));

    if (hasWindow()) {
        const sessionOverrideKey = 'dragonfruit.slicing.sessionAaOverrideByMaterial.v1';
        for (const storage of [window.sessionStorage, window.localStorage]) {
            try {
                const raw = storage?.getItem?.(sessionOverrideKey);
                if (!raw) continue;
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
                const next: Record<string, unknown> = {};
                for (const [materialId, entry] of Object.entries(parsed as Record<string, unknown>)) {
                    if (!entry || typeof entry !== 'object') {
                        next[materialId] = entry;
                        continue;
                    }
                    const record = entry as Record<string, unknown>;
                    const prevAa = (record.antiAliasingSettings && typeof record.antiAliasingSettings === 'object')
                        ? record.antiAliasingSettings as Record<string, unknown>
                        : {};
                    next[materialId] = {
                        ...record,
                        antiAliasingSettings: sanitizeMaterialAntiAliasingSettings({
                            ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
                            ...prevAa,
                            ...haloPatch,
                        }),
                    };
                }
                storage.setItem(sessionOverrideKey, JSON.stringify(next));
            } catch {
                // ignore storage errors
            }
        }
    }
}

/**
 * Lock or unlock a user-made (non-official) material profile. Official
 * profiles are always locked and cannot be toggled here.
 */
export function setMaterialProfileLocked(id: string, locked: boolean): void {
    ensureHydrated();
    let changed = false;

    const materialProfiles = state.materialProfiles.map((profile) => {
        if (profile.id !== id) return profile;
        const isOfficial = typeof profile.officialTemplateId === 'string' && profile.officialTemplateId.trim().length > 0;
        if (isOfficial) return profile;
        if (profile.locked === locked) return profile;
        changed = true;
        return {
            ...profile,
            locked,
        };
    });

    if (!changed) return;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles,
    }));
}

export function removePrinterProfile(id: string): void {
    ensureHydrated();
    if (!state.printerProfiles.some((profile) => profile.id === id)) return;

    const printerProfiles = state.printerProfiles.filter((profile) => profile.id !== id);
    const materialProfiles = state.materialProfiles
        .filter((profile) => profile.printerProfileId !== id)
        .map((profile) => {
            const shared = profile.compatiblePrinterProfileIds?.filter((printerId) => printerId !== id);
            if (!profile.compatiblePrinterProfileIds?.includes(id)) return profile;
            return {
                ...profile,
                compatiblePrinterProfileIds: shared && shared.length > 0 ? shared : undefined,
            };
        });
    const activePrinterProfileId =
        state.activePrinterProfileId === id
            ? printerProfiles[0]?.id ?? ''
            : state.activePrinterProfileId;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles,
        materialProfiles,
        activePrinterProfileId,
    }));
}

export function duplicatePrinterProfileAsCustom(id: string): string {
    ensureHydrated();
    const source = state.printerProfiles.find((profile) => profile.id === id);
    if (!source) {
        throw new Error(`[ProfileStore] Cannot duplicate unknown printer profile id: ${id}`);
    }

    const duplicateId = createId('printer');
    const baseName = source.name.includes('Custom') ? source.name : `${source.name} Custom`;
    const duplicateName = state.printerProfiles.some((profile) => profile.name === baseName)
        ? `${baseName} ${state.printerProfiles.length + 1}`
        : baseName;

    const duplicatedPrinter: PrinterProfile = {
        ...source,
        id: duplicateId,
        name: duplicateName,
        isOfficial: false,
        isCustom: true,
    };

    const sourceMaterials = state.materialProfiles.filter((material) => material.printerProfileId === source.id);
    const duplicatedMaterials: MaterialProfile[] = sourceMaterials.length > 0
        ? sourceMaterials.map((material) => ({
            ...material,
            id: createId('material'),
            printerProfileId: duplicateId,
            officialTemplateId: undefined,
            officialTemplateVersion: undefined,
        }))
        : [
            {
                id: createId('material'),
                printerProfileId: duplicateId,
                officialTemplateId: undefined,
                officialTemplateVersion: undefined,
                name: 'Standard 405nm',
                brand: 'Default',
                currencyCode: 'USD',
                bottlePrice: 24.99,
                bottleCapacityMl: 1000,
                resinFamily: 'standard',
                scaleCompensationPct: { x: 0, y: 0, z: 0 },
                layerHeightMm: 0.05,
                normalExposureSec: 2.5,
                bottomExposureSec: 28,
                bottomLayerCount: 5,
                liftDistanceMm: 6,
                liftSpeedMmMin: 60,
                retractSpeedMmMin: 150,
                minimumAaAlphaPercent: 35,
                antiAliasingSettings: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
                localSettingsByOutput: undefined,
            },
        ];

    setState({
        ...ensureActiveMaterialForActivePrinter({
            ...state,
            printerProfiles: [...state.printerProfiles, duplicatedPrinter],
            materialProfiles: [...state.materialProfiles, ...duplicatedMaterials],
            activePrinterProfileId: duplicateId,
            activeMaterialProfileId: duplicatedMaterials[0].id,
            activeMaterialProfileIdByPrinterId: {
                ...(state.activeMaterialProfileIdByPrinterId ?? {}),
                [duplicateId]: duplicatedMaterials[0].id,
            },
        }),
    });

    return duplicateId;
}

export function movePrinterProfile(id: string, beforeId?: string): void {
    ensureHydrated();
    const sourceIndex = state.printerProfiles.findIndex((profile) => profile.id === id);
    if (sourceIndex < 0) return;

    const nextPrinterProfiles = [...state.printerProfiles];
    const [movedPrinter] = nextPrinterProfiles.splice(sourceIndex, 1);
    if (!movedPrinter) return;

    const normalizedBeforeId = typeof beforeId === 'string' ? beforeId.trim() : '';
    if (!normalizedBeforeId) {
        nextPrinterProfiles.push(movedPrinter);
    } else {
        const targetIndex = nextPrinterProfiles.findIndex((profile) => profile.id === normalizedBeforeId);
        if (targetIndex < 0) {
            nextPrinterProfiles.push(movedPrinter);
        } else {
            nextPrinterProfiles.splice(targetIndex, 0, movedPrinter);
        }
    }

    setState({
        ...state,
        printerProfiles: nextPrinterProfiles,
    });
}

export type PrinterBundleExportPayload = {
    version: number;
    exportedAt: string;
    printer: PrinterProfile;
    materials: MaterialProfile[];
};

export function importPrinterBundle(payload: unknown): string {
    ensureHydrated();

    const bundle = payload as Partial<PrinterBundleExportPayload> & {
        printer?: Partial<PrinterProfile>;
        materials?: unknown;
    };

    const sourcePrinter = bundle?.printer;
    if (!sourcePrinter || typeof sourcePrinter !== 'object') {
        throw new Error('[ProfileStore] Invalid printer bundle payload');
    }

    const importedPrinterId = createId('printer');
    const importedNetworkSupport = normalizeNetworkSupport(sourcePrinter.networkSupport);
    const importedNetworkSettings = sanitizePrinterNetworkSettings(sourcePrinter.network);
    const importedPrinter: PrinterProfile = {
        id: importedPrinterId,
        name: typeof sourcePrinter.name === 'string' && sourcePrinter.name.trim().length > 0
            ? sourcePrinter.name.trim()
            : `Printer ${state.printerProfiles.length + 1}`,
        manufacturer: typeof sourcePrinter.manufacturer === 'string' && sourcePrinter.manufacturer.trim().length > 0
            ? sourcePrinter.manufacturer.trim()
            : 'Generic',
        imageDataUrl: typeof sourcePrinter.imageDataUrl === 'string' ? sourcePrinter.imageDataUrl : undefined,
        antiAliasing: normalizeAntiAliasingSupport(sourcePrinter.antiAliasing),
        networkSupport: importedNetworkSupport,
        hasCamera: normalizeCameraSupport(sourcePrinter.hasCamera),
        networkFilter: sanitizeNetworkFilter(sourcePrinter.networkFilter),
        platformBadge: sanitizePlatformBadge(sourcePrinter.platformBadge),
        pixelSize: sanitizePixelSize(sourcePrinter.pixelSize),
        bitDepth: sanitizeBitDepth(sourcePrinter.bitDepth),
        buildDimensionMode: normalizeBuildDimensionMode(sourcePrinter.buildDimensionMode) ?? 'manual',
        materialMode: normalizeMaterialMode(sourcePrinter.materialMode),
        tankCount: sanitizeTankCount(sourcePrinter.tankCount),
        allowMultiPlate: sourcePrinter.allowMultiPlate !== false,
        plateShape: sourcePrinter.plateShape === 'circle' ? 'circle' : 'rectangle',
        officialPresetId: undefined,
        officialPresetVersion: undefined,
        isOfficial: false,
        isCustom: true,
        buildVolumeMm: sourcePrinter.buildVolumeMm ?? { width: 143, depth: 89, height: 175 },
        safetyMarginMm: sanitizeSafetyMarginMm(sourcePrinter.safetyMarginMm),
        display: {
            resolutionX: sourcePrinter.display?.resolutionX ?? 2560,
            resolutionY: sourcePrinter.display?.resolutionY ?? 1620,
            outputFormat: normalizeOutputFormat(sourcePrinter.display?.outputFormat) ?? '',
            formatVersion: normalizeFormatVersion(sourcePrinter.display?.formatVersion),
            settingsMode: normalizeSettingsMode(sourcePrinter.display?.settingsMode),
            webcamRotationDeg: normalizeWebcamRotationDeg(
                sourcePrinter.display?.webcamRotationDeg ?? (sourcePrinter.display as { webcamOrientation?: unknown } | undefined)?.webcamOrientation,
                DEFAULT_WEBCAM_ROTATION_DEG,
            ),
            mirrorX: normalizeMirrorFlag(sourcePrinter.display?.mirrorX, false),
            mirrorY: normalizeMirrorFlag(sourcePrinter.display?.mirrorY, false),
        },
        network: importedNetworkSettings,
        networkFleet: importedNetworkSupport
            ? sanitizePrinterNetworkFleet(sourcePrinter.networkFleet, importedNetworkSupport, importedNetworkSettings.ipAddress)
            : undefined,
        activeNetworkDeviceId: typeof sourcePrinter.activeNetworkDeviceId === 'string' && sourcePrinter.activeNetworkDeviceId.trim().length > 0
            ? sourcePrinter.activeNetworkDeviceId.trim()
            : undefined,
        networkConnection: importedNetworkSupport
            ? sanitizePrinterNetworkConnectionState(sourcePrinter.networkConnection, importedNetworkSupport, importedNetworkSettings.ipAddress)
            : undefined,
    };

    const sourceMaterials = Array.isArray(bundle.materials) ? (bundle.materials as unknown[]) : [];
    const materialIdMap = new Map<string, string>();
    const importedMaterials: MaterialProfile[] = sourceMaterials
        .filter((item): item is MaterialProfile => Boolean(item) && typeof item === 'object')
        .map((material, index) => ({
            id: (() => {
                const id = createId('material');
                const sourceId = typeof material.id === 'string' ? material.id.trim() : '';
                if (sourceId) materialIdMap.set(sourceId, id);
                return id;
            })(),
            printerProfileId: importedPrinterId,
            officialTemplateId: typeof material.officialTemplateId === 'string' && material.officialTemplateId.trim().length > 0
                ? material.officialTemplateId.trim()
                : undefined,
            officialTemplateVersion: Number.isFinite(Number(material.officialTemplateVersion))
                ? normalizeProfileVersion(material.officialTemplateVersion, 1)
                : undefined,
            name: typeof material.name === 'string' && material.name.trim().length > 0
                ? material.name.trim()
                : `Material ${index + 1}`,
            brand: typeof material.brand === 'string' && material.brand.trim().length > 0
                ? material.brand.trim()
                : 'Default',
            color: sanitizeMaterialColor(material.color),
            currencyCode: typeof material.currencyCode === 'string' && material.currencyCode.trim().length > 0
                ? material.currencyCode.trim().toUpperCase()
                : 'USD',
            bottlePrice: Number.isFinite(Number(material.bottlePrice)) ? Number(material.bottlePrice) : 0,
            bottleCapacityMl: Number.isFinite(Number(material.bottleCapacityMl)) ? Number(material.bottleCapacityMl) : 1000,
            resinFamily: material.resinFamily ?? 'standard',
            scaleCompensationPct: {
                x: Number(material.scaleCompensationPct?.x ?? 0),
                y: Number(material.scaleCompensationPct?.y ?? 0),
                z: Number(material.scaleCompensationPct?.z ?? 0),
            },
            layerHeightMm: Number.isFinite(Number(material.layerHeightMm)) ? Number(material.layerHeightMm) : 0.05,
            normalExposureSec: Number.isFinite(Number(material.normalExposureSec)) ? Number(material.normalExposureSec) : 2.5,
            bottomExposureSec: Number.isFinite(Number(material.bottomExposureSec)) ? Number(material.bottomExposureSec) : 28,
            bottomLayerCount: Number.isFinite(Number(material.bottomLayerCount)) ? Math.max(1, Math.round(Number(material.bottomLayerCount))) : 5,
            liftDistanceMm: Number.isFinite(Number(material.liftDistanceMm)) ? Number(material.liftDistanceMm) : 6,
            liftSpeedMmMin: Number.isFinite(Number(material.liftSpeedMmMin)) ? Number(material.liftSpeedMmMin) : 60,
            retractSpeedMmMin: Number.isFinite(Number(material.retractSpeedMmMin)) ? Number(material.retractSpeedMmMin) : 150,
            minimumAaAlphaPercent: normalizeMinimumAaAlphaPercent(material.minimumAaAlphaPercent, 35),
            antiAliasingSettings: sanitizeMaterialAntiAliasingSettings(material.antiAliasingSettings),
            localSettingsByOutput: sanitizeLocalSettingsByOutput(material.localSettingsByOutput),
            compatiblePrinterProfileIds: sanitizeCompatiblePrinterIds(material.compatiblePrinterProfileIds),
        }));

    const sourceTankMaterials = Array.isArray(sourcePrinter.tankMaterials)
        ? sourcePrinter.tankMaterials
            .map((id) => (typeof id === 'string' ? materialIdMap.get(id) ?? id : ''))
            .filter((id) => id.length > 0)
        : [];
    if (sourceTankMaterials.length > 0) {
        importedPrinter.tankMaterials = sourceTankMaterials;
    }

    if (importedMaterials.length === 0) {
        importedMaterials.push({
            id: createId('material'),
            printerProfileId: importedPrinterId,
            officialTemplateId: undefined,
            officialTemplateVersion: undefined,
            name: 'Standard 405nm',
            brand: 'Default',
            currencyCode: 'USD',
            bottlePrice: 24.99,
            bottleCapacityMl: 1000,
            resinFamily: 'standard',
            scaleCompensationPct: { x: 0, y: 0, z: 0 },
            layerHeightMm: 0.05,
            normalExposureSec: 2.5,
            bottomExposureSec: 28,
            bottomLayerCount: 5,
            liftDistanceMm: 6,
            liftSpeedMmMin: 60,
            retractSpeedMmMin: 150,
            minimumAaAlphaPercent: 35,
            antiAliasingSettings: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
            localSettingsByOutput: undefined,
        });
    }

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles: [...state.printerProfiles, importedPrinter],
        materialProfiles: [...state.materialProfiles, ...importedMaterials],
        activePrinterProfileId: importedPrinterId,
        activeMaterialProfileId: importedMaterials[0].id,
    }));

    return importedPrinterId;
}

export function removeMaterialProfile(id: string): void {
    ensureHydrated();
    const target = state.materialProfiles.find((profile) => profile.id === id);
    if (!target) return;

    const boundMaterials = state.materialProfiles.filter((profile) => profile.printerProfileId === target.printerProfileId);
    if (boundMaterials.length <= 1) return;

    const materialProfiles = state.materialProfiles.filter((profile) => profile.id !== id);
    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles,
    }));
}

export function getPrinterNetworkFleet(printerProfileId: string, stateOverride?: ProfileStoreState): PrinterNetworkDevice[] {
    const snapshot = stateOverride ?? state;
    const profile = snapshot.printerProfiles.find((entry) => entry.id === printerProfileId);
    return Array.isArray(profile?.networkFleet) ? profile.networkFleet : [];
}

export function getConnectedPrinterNetworkFleet(printerProfileId: string, stateOverride?: ProfileStoreState): PrinterNetworkDevice[] {
    return getPrinterNetworkFleet(printerProfileId, stateOverride).filter((device) => device.connected);
}

export function upsertPrinterNetworkDevice(
    printerProfileId: string,
    deviceInput: Partial<PrinterNetworkDevice> & { ipAddress: string },
    options?: { select?: boolean },
): string {
    ensureHydrated();
    const profile = state.printerProfiles.find((entry) => entry.id === printerProfileId);
    if (!profile?.networkSupport) {
        throw new Error(`[ProfileStore] Cannot update network fleet for printer ${printerProfileId}`);
    }

    const normalizedIp = deviceInput.ipAddress.trim();
    if (!normalizedIp) {
        throw new Error('[ProfileStore] ipAddress is required for network fleet device upsert');
    }

    const currentFleet = Array.isArray(profile.networkFleet) ? [...profile.networkFleet] : [];
    const targetIndex = currentFleet.findIndex((device) => (
        (typeof deviceInput.id === 'string' && deviceInput.id.trim().length > 0 && device.id === deviceInput.id.trim())
        || device.ipAddress.trim().toLowerCase() === normalizedIp.toLowerCase()
    ));
    const existing = targetIndex >= 0 ? currentFleet[targetIndex] : createDefaultPrinterNetworkDevice(profile.networkSupport, normalizedIp);
    const nextConnection = sanitizePrinterNetworkConnectionState(
        {
            ...existing,
            ...deviceInput,
            ipAddress: normalizedIp,
        },
        profile.networkSupport,
        normalizedIp,
    );

    const hasImageDataUrlOverride = Object.prototype.hasOwnProperty.call(deviceInput, 'imageDataUrl');
    const nextImageDataUrl = hasImageDataUrlOverride
        ? (typeof deviceInput.imageDataUrl === 'string' && deviceInput.imageDataUrl.trim().length > 0
            ? deviceInput.imageDataUrl
            : undefined)
        : existing.imageDataUrl;

    const nextDevice: PrinterNetworkDevice = {
        id: existing.id,
        displayName: typeof deviceInput.displayName === 'string' && deviceInput.displayName.trim().length > 0
            ? deviceInput.displayName.trim()
            : existing.displayName || nextConnection.hostName || nextConnection.ipAddress || 'Printer',
        imageDataUrl: nextImageDataUrl,
        ...nextConnection,
    };

    if (targetIndex >= 0) {
        currentFleet[targetIndex] = nextDevice;
    } else {
        currentFleet.push(nextDevice);
    }

    const shouldSelect = options?.select === true || !profile.activeNetworkDeviceId;
    const nextActiveDeviceId = shouldSelect ? nextDevice.id : profile.activeNetworkDeviceId;

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles: state.printerProfiles.map((entry) => entry.id === printerProfileId
            ? {
                ...entry,
                network: {
                    ...sanitizePrinterNetworkSettings(entry.network),
                    ipAddress: shouldSelect ? nextDevice.ipAddress : sanitizePrinterNetworkSettings(entry.network).ipAddress,
                },
                networkFleet: currentFleet,
                activeNetworkDeviceId: nextActiveDeviceId,
                networkConnection: shouldSelect
                    ? sanitizePrinterNetworkConnectionState(nextDevice, entry.networkSupport!, nextDevice.ipAddress)
                    : entry.networkConnection,
            }
            : entry),
    }));

    return nextDevice.id;
}

export function selectPrinterNetworkDevice(printerProfileId: string, deviceId: string): void {
    ensureHydrated();
    const normalizedDeviceId = deviceId.trim();
    if (!normalizedDeviceId) return;

    let changed = false;
    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.id !== printerProfileId) return profile;
        const fleet = Array.isArray(profile.networkFleet) ? profile.networkFleet : [];
        const target = fleet.find((device) => device.id === normalizedDeviceId);
        if (!target) return profile;
        if (profile.activeNetworkDeviceId === normalizedDeviceId && sanitizePrinterNetworkSettings(profile.network).ipAddress === target.ipAddress) {
            return profile;
        }
        changed = true;
        return {
            ...profile,
            activeNetworkDeviceId: normalizedDeviceId,
            network: {
                ...sanitizePrinterNetworkSettings(profile.network),
                ipAddress: target.ipAddress,
            },
            networkConnection: sanitizePrinterNetworkConnectionState(target, profile.networkSupport!, target.ipAddress),
        };
    });

    if (!changed) return;
    setState(ensureActiveMaterialForActivePrinter({ ...state, printerProfiles }));
}

export function disconnectPrinterNetworkDevice(printerProfileId: string, deviceId: string): void {
    ensureHydrated();
    let changed = false;
    const now = new Date().toISOString();

    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.id !== printerProfileId) return profile;
        const fleet = Array.isArray(profile.networkFleet) ? profile.networkFleet : [];
        const nextFleet = fleet.map((device) => {
            if (device.id !== deviceId) return device;
            changed = true;
            return {
                ...device,
                connected: false,
                lastCheckedAt: now,
                statusText: 'Disconnected',
            };
        });
        if (!changed) return profile;
        const nextActive = nextFleet.find((device) => device.id === profile.activeNetworkDeviceId);
        return {
            ...profile,
            networkFleet: nextFleet,
            networkConnection: nextActive
                ? sanitizePrinterNetworkConnectionState(nextActive, profile.networkSupport!, nextActive.ipAddress)
                : profile.networkConnection,
        };
    });

    if (!changed) return;
    setState(ensureActiveMaterialForActivePrinter({ ...state, printerProfiles }));
}

export function removePrinterNetworkDevice(printerProfileId: string, deviceId: string): void {
    ensureHydrated();
    let changed = false;

    const printerProfiles = state.printerProfiles.map((profile) => {
        if (profile.id !== printerProfileId) return profile;
        const fleet = Array.isArray(profile.networkFleet) ? profile.networkFleet : [];
        const nextFleet = fleet.filter((device) => device.id !== deviceId);
        if (nextFleet.length === fleet.length) return profile;
        changed = true;
        const nextActive = profile.activeNetworkDeviceId === deviceId ? nextFleet[0]?.id : profile.activeNetworkDeviceId;
        return {
            ...profile,
            networkFleet: nextFleet,
            activeNetworkDeviceId: nextActive,
            network: {
                ...sanitizePrinterNetworkSettings(profile.network),
                ipAddress: profile.activeNetworkDeviceId === deviceId ? (nextFleet[0]?.ipAddress ?? '') : sanitizePrinterNetworkSettings(profile.network).ipAddress,
            },
            networkConnection: nextActive
                ? sanitizePrinterNetworkConnectionState(
                    nextFleet.find((device) => device.id === nextActive),
                    profile.networkSupport!,
                    nextFleet.find((device) => device.id === nextActive)?.ipAddress ?? '',
                )
                : createDefaultNetworkConnectionState(profile.networkSupport!, ''),
        };
    });

    if (!changed) return;
    setState(ensureActiveMaterialForActivePrinter({ ...state, printerProfiles }));
}

export function getActivePrinterProfile(stateOverride?: ProfileStoreState): PrinterProfile | null {
    const snapshot = stateOverride ?? state;
    const profile = (
        snapshot.printerProfiles.find((entry) => entry.id === snapshot.activePrinterProfileId)
        ?? snapshot.printerProfiles[0]
        ?? null
    );

    if (!profile) return null;

    return {
        ...profile,
        safetyMarginMm: resolveSafetyMarginForProfile(profile),
    };
}

export function getActiveMaterialProfile(stateOverride?: ProfileStoreState): MaterialProfile | null {
    const snapshot = stateOverride ?? state;
    const activePrinterId = snapshot.activePrinterProfileId;

    const activePrinterProfile = snapshot.printerProfiles.find((entry) => entry.id === activePrinterId)
        ?? snapshot.printerProfiles[0]
        ?? null;

    const mappedActiveMaterialId = typeof snapshot.activeMaterialProfileIdByPrinterId?.[activePrinterId] === 'string'
        ? snapshot.activeMaterialProfileIdByPrinterId[activePrinterId]!.trim()
        : '';

    const materialProfile = (
        snapshot.materialProfiles.find(
            (profile) => profile.id === mappedActiveMaterialId && materialProfileIsAvailableForPrinter(profile, activePrinterId),
        )
        ?? snapshot.materialProfiles.find(
            (profile) => profile.id === snapshot.activeMaterialProfileId && materialProfileIsAvailableForPrinter(profile, activePrinterId),
        )
        ?? snapshot.materialProfiles.find((profile) => materialProfileIsAvailableForPrinter(profile, activePrinterId))
        ?? snapshot.materialProfiles[0]
        ?? null
    );

    if (!materialProfile) return null;
    return resolveMaterialProfileWithLocalSettings(materialProfile, activePrinterProfile);
}

/**
 * Adopts the material profiles a scene carries (VOXL `MATP`), keeping their ids so
 * the models' `materialProfileId` / `bodyMaterialProfileIds` references still point
 * at them. They are attached to `printerProfileId`, which is the profile the scene
 * resolved to on this machine.
 *
 * A profile already present under that id is left alone: it is either the same
 * material on its original machine, or the local edit the user made to it.
 */
export function importSceneMaterials(printerProfileId: string, materials: unknown[]): Map<string, string> {
    ensureHydrated();
    const remap = new Map<string, string>();
    if (!Array.isArray(materials) || materials.length === 0) return remap;

    const byId = new Map(state.materialProfiles.map((profile) => [profile.id, profile]));
    const identity = (profile: Pick<MaterialProfile, 'brand' | 'resinFamily' | 'name'>): string => (
        `${profile.brand.trim().toLowerCase()}\u0000${profile.resinFamily}\u0000${profile.name.trim().toLowerCase()}`
    );
    const byTemplate = new Map<string, MaterialProfile>();
    const bySignature = new Map<string, MaterialProfile>();
    const index = (profile: MaterialProfile) => {
        if (profile.printerProfileId !== printerProfileId) return;
        const templateId = profile.officialTemplateId?.trim();
        if (templateId) byTemplate.set(templateId, profile);
        bySignature.set(identity(profile), profile);
    };
    for (const profile of byId.values()) index(profile);

    let changed = false;

    for (const raw of materials) {
        if (!raw || typeof raw !== 'object') continue;
        const source = raw as Partial<MaterialProfile>;
        const requestedId = typeof source.id === 'string' && source.id.trim().length > 0
            ? source.id.trim()
            : createId('material');
        const existingById = byId.get(requestedId);
        const sourceTemplateId = typeof source.officialTemplateId === 'string'
            ? source.officialTemplateId.trim()
            : '';
        const sourceSignature = identity({
            brand: typeof source.brand === 'string' && source.brand.trim().length > 0 ? source.brand : 'Default',
            resinFamily: source.resinFamily ?? 'standard',
            name: typeof source.name === 'string' && source.name.trim().length > 0 ? source.name.trim() : 'Imported material',
        });

        // The same material can carry a different local id on another machine or in
        // an older save. Match its template first, then its brand/type/name, before
        // adding a second copy beside the one already in this printer.
        const match = (existingById?.printerProfileId === printerProfileId ? existingById : undefined)
            ?? (sourceTemplateId ? byTemplate.get(sourceTemplateId) : undefined)
            ?? bySignature.get(sourceSignature);
        if (match && match.printerProfileId === printerProfileId) {
            remap.set(requestedId, match.id);
            continue;
        }

        // An id already owned by another printer cannot be moved here; give this
        // printer its own profile and leave the other profile alone.
        const id = existingById ? createId('material') : requestedId;
        const profile: MaterialProfile = {
            id,
            printerProfileId,
            officialTemplateId: typeof source.officialTemplateId === 'string' ? source.officialTemplateId : undefined,
            officialTemplateVersion: Number.isFinite(Number(source.officialTemplateVersion))
                ? normalizeProfileVersion(source.officialTemplateVersion, 1)
                : undefined,
            name: typeof source.name === 'string' && source.name.trim().length > 0 ? source.name.trim() : 'Imported material',
            brand: typeof source.brand === 'string' && source.brand.trim().length > 0 ? source.brand.trim() : 'Default',
            color: sanitizeMaterialColor(source.color),
            currencyCode: typeof source.currencyCode === 'string' && source.currencyCode.trim().length > 0
                ? source.currencyCode.trim().toUpperCase()
                : 'USD',
            bottlePrice: Number.isFinite(Number(source.bottlePrice)) ? Number(source.bottlePrice) : 0,
            bottleCapacityMl: Number.isFinite(Number(source.bottleCapacityMl)) ? Number(source.bottleCapacityMl) : 1000,
            resinFamily: source.resinFamily ?? 'standard',
            scaleCompensationPct: {
                x: Number(source.scaleCompensationPct?.x ?? 0),
                y: Number(source.scaleCompensationPct?.y ?? 0),
                z: Number(source.scaleCompensationPct?.z ?? 0),
            },
            layerHeightMm: Number.isFinite(Number(source.layerHeightMm)) ? Number(source.layerHeightMm) : 0.05,
            normalExposureSec: Number.isFinite(Number(source.normalExposureSec)) ? Number(source.normalExposureSec) : 2.5,
            bottomExposureSec: Number.isFinite(Number(source.bottomExposureSec)) ? Number(source.bottomExposureSec) : 28,
            bottomLayerCount: Math.max(1, Math.round(Number(source.bottomLayerCount ?? 5))),
            liftDistanceMm: Number.isFinite(Number(source.liftDistanceMm)) ? Number(source.liftDistanceMm) : 6,
            liftSpeedMmMin: Number.isFinite(Number(source.liftSpeedMmMin)) ? Number(source.liftSpeedMmMin) : 60,
            retractSpeedMmMin: Number.isFinite(Number(source.retractSpeedMmMin)) ? Number(source.retractSpeedMmMin) : 150,
            minimumAaAlphaPercent: normalizeMinimumAaAlphaPercent(source.minimumAaAlphaPercent, 35),
            antiAliasingSettings: sanitizeMaterialAntiAliasingSettings(source.antiAliasingSettings),
            localSettingsByOutput: sanitizeLocalSettingsByOutput(source.localSettingsByOutput),
            compatiblePrinterProfileIds: sanitizeCompatiblePrinterIds(source.compatiblePrinterProfileIds),
            locked: source.locked === true,
        };
        changed = true;
        byId.set(id, profile);
        index(profile);
        remap.set(requestedId, id);
    }

    if (!changed) return remap;
    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles: [...byId.values()],
    }));
    return remap;
}

export function getMaterialProfilesForPrinter(printerProfileId: string, stateOverride?: ProfileStoreState): MaterialProfile[] {
    const snapshot = stateOverride ?? state;
    const printerProfile = snapshot.printerProfiles.find((entry) => entry.id === printerProfileId) ?? null;
    return snapshot.materialProfiles
        .filter((profile) => materialProfileIsAvailableForPrinter(profile, printerProfileId))
        .map((profile) => resolveMaterialProfileWithLocalSettings(profile, printerProfile));
}

export function getOfficialPrinterProfileUpdates(stateOverride?: ProfileStoreState): OfficialPrinterProfileUpdateInfo[] {
    const snapshot = stateOverride ?? state;
    const presetsById = new Map(getAllPrinterPresets().map((preset) => [preset.presetId, preset] as const));

    return snapshot.printerProfiles
        .filter((profile) => profile.isOfficial === true && typeof profile.officialPresetId === 'string' && profile.officialPresetId.trim().length > 0)
        .map((profile) => {
            const presetId = profile.officialPresetId!.trim();
            const preset = presetsById.get(presetId);
            if (!preset) return null;

            const currentVersion = normalizeProfileVersion(profile.officialPresetVersion, 1);
            const latestVersion = normalizeProfileVersion((preset as any).profileVersion, 1);
            if (latestVersion <= currentVersion) return null;

            return {
                printerProfileId: profile.id,
                printerName: profile.name,
                presetId,
                currentVersion,
                latestVersion,
            } satisfies OfficialPrinterProfileUpdateInfo;
        })
        .filter((item): item is OfficialPrinterProfileUpdateInfo => item !== null);
}

export function getOfficialMaterialProfileUpdates(stateOverride?: ProfileStoreState): OfficialMaterialProfileUpdateInfo[] {
    const snapshot = stateOverride ?? state;
    const templatesById = new Map(
        getAllMaterialTemplates()
            .filter((template) => typeof template.templateId === 'string' && template.templateId.trim().length > 0)
            .map((template) => [template.templateId!.trim(), template] as const),
    );

    return snapshot.materialProfiles
        .filter((profile) => typeof profile.officialTemplateId === 'string' && profile.officialTemplateId.trim().length > 0)
        .map((profile) => {
            const templateId = profile.officialTemplateId!.trim();
            const template = templatesById.get(templateId);
            if (!template) return null;

            const currentVersion = normalizeProfileVersion(profile.officialTemplateVersion, 1);
            const latestVersion = normalizeProfileVersion((template as any).profileVersion, 1);
            if (latestVersion <= currentVersion) return null;

            return {
                materialProfileId: profile.id,
                materialName: profile.name,
                templateId,
                currentVersion,
                latestVersion,
            } satisfies OfficialMaterialProfileUpdateInfo;
        })
        .filter((item): item is OfficialMaterialProfileUpdateInfo => item !== null);
}

export function applyOfficialPrinterProfileUpdate(printerProfileId: string): ApplyOfficialProfileUpdateResult {
    ensureHydrated();

    const profile = state.printerProfiles.find((item) => item.id === printerProfileId);
    if (!profile) return 'not-found';

    const presetId = resolveOfficialPresetId(profile);
    if (!presetId) return 'not-linked';

    const preset = getAllPrinterPresets().find((item) => item.presetId === presetId);
    if (!preset) return 'not-linked';

    const latestVersion = normalizeProfileVersion((preset as any).profileVersion, 1);
    const currentVersion = normalizeProfileVersion(profile.officialPresetVersion, 1);
    if (latestVersion <= currentVersion) return 'already-latest';

    if (profile.isOfficial === true) {
        setState(ensureActiveMaterialForActivePrinter({
            ...state,
            printerProfiles: state.printerProfiles.map((item) => {
                if (item.id !== printerProfileId) return item;

                return {
                    ...item,
                    name: preset.name,
                    manufacturer: preset.manufacturer,
                    imageDataUrl: typeof preset.imageAssetPath === 'string' && preset.imageAssetPath.trim().length > 0
                        ? preset.imageAssetPath
                        : item.imageDataUrl,
                    antiAliasing: normalizeAntiAliasingSupport((preset as any).antiAliasing),
                    networkSupport: normalizeNetworkSupport(preset.networkSupport),
                    hasCamera: normalizeCameraSupport((preset as any).hasCamera),
                    networkFilter: sanitizeNetworkFilter((preset as any).networkFilter),
                    platformBadge: sanitizePlatformBadge((preset as any).platformBadge),
                    pixelSize: sanitizePixelSize((preset as any).pixelSize),
                    bitDepth: sanitizeBitDepth((preset as any).bitDepth),
                    buildDimensionMode: normalizeBuildDimensionMode((preset as any).buildDimensionMode) ?? 'manual',
                    officialPresetId: preset.presetId,
                    officialPresetVersion: latestVersion,
                    isOfficial: true,
                    isCustom: false,
                    buildVolumeMm: preset.buildVolumeMm,
                    safetyMarginMm: sanitizeSafetyMarginMm((preset as any).safetyMarginMm),
                    display: {
                        resolutionX: preset.display.resolutionX,
                        resolutionY: preset.display.resolutionY,
                        outputFormat: normalizeOutputFormat(preset.display.outputFormat)
                            ?? normalizeOutputFormat(item.display.outputFormat)
                            ?? item.display.outputFormat,
                        formatVersion: normalizeFormatVersion((preset.display as { formatVersion?: unknown }).formatVersion),
                        settingsMode: normalizeSettingsMode((preset.display as { settingsMode?: unknown }).settingsMode),
                        mirrorX: normalizeMirrorFlag((preset.display as { mirrorX?: unknown }).mirrorX, false),
                        mirrorY: normalizeMirrorFlag((preset.display as { mirrorY?: unknown }).mirrorY, false),
                    },
                    // Preserve user-managed connection/fleet state.
                    network: sanitizePrinterNetworkSettings(item.network),
                    networkFleet: item.networkFleet,
                    activeNetworkDeviceId: item.activeNetworkDeviceId,
                    networkConnection: item.networkConnection,
                };
            }),
        }));

        return 'updated';
    }

    // Custom profiles linked to official presets are not overwritten for safety.
    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        printerProfiles: state.printerProfiles.map((item) => item.id === printerProfileId
            ? {
                ...item,
                officialPresetId: preset.presetId,
                officialPresetVersion: latestVersion,
            }
            : item),
    }));

    return 'version-bumped-custom';
}

export function applyOfficialMaterialProfileUpdate(materialProfileId: string): ApplyOfficialProfileUpdateResult {
    ensureHydrated();

    const material = state.materialProfiles.find((item) => item.id === materialProfileId);
    if (!material) return 'not-found';

    const templateId = typeof material.officialTemplateId === 'string' ? material.officialTemplateId.trim() : '';
    if (!templateId) return 'not-linked';

    const template = getAllMaterialTemplates().find((item) => (item.templateId ?? '').trim() === templateId);
    if (!template) return 'not-linked';

    const latestVersion = normalizeProfileVersion((template as any).profileVersion, 1);
    const currentVersion = normalizeProfileVersion(material.officialTemplateVersion, 1);
    if (latestVersion <= currentVersion) return 'already-latest';

    const isOfficialMaterial = material.id.startsWith('material-default-');

    setState(ensureActiveMaterialForActivePrinter({
        ...state,
        materialProfiles: state.materialProfiles.map((item) => {
            if (item.id !== materialProfileId) return item;

            if (!isOfficialMaterial) {
                // Preserve custom values; only acknowledge latest baseline version.
                return {
                    ...item,
                    officialTemplateId: templateId,
                    officialTemplateVersion: latestVersion,
                };
            }

            return {
                ...item,
                name: template.name,
                brand: template.brand,
                currencyCode: typeof (template as any).currencyCode === 'string' ? (template as any).currencyCode : item.currencyCode,
                bottlePrice: Number((template as any).bottlePrice) || item.bottlePrice,
                bottleCapacityMl: Number((template as any).bottleCapacityMl) || item.bottleCapacityMl,
                resinFamily: (template.resinFamily ?? item.resinFamily) as MaterialProfile['resinFamily'],
                scaleCompensationPct: {
                    x: Number((template as any).scaleCompensationPct?.x) || 0,
                    y: Number((template as any).scaleCompensationPct?.y) || 0,
                    z: Number((template as any).scaleCompensationPct?.z) || 0,
                },
                layerHeightMm: Number((template as any).layerHeightMm) || item.layerHeightMm,
                normalExposureSec: Number((template as any).normalExposureSec) || item.normalExposureSec,
                bottomExposureSec: Number((template as any).bottomExposureSec) || item.bottomExposureSec,
                bottomLayerCount: Number((template as any).bottomLayerCount) || item.bottomLayerCount,
                liftDistanceMm: Number((template as any).liftDistanceMm) || item.liftDistanceMm,
                liftSpeedMmMin: Number((template as any).liftSpeedMmMin) || item.liftSpeedMmMin,
                retractSpeedMmMin: Number((template as any).retractSpeedMmMin) || item.retractSpeedMmMin,
                minimumAaAlphaPercent: normalizeMinimumAaAlphaPercent(
                    (template as any).minimumAaAlphaPercent,
                    item.minimumAaAlphaPercent,
                ),
                antiAliasingSettings: sanitizeMaterialAntiAliasingSettings(
                    (template as any).antiAliasingSettings ?? item.antiAliasingSettings,
                ),
                localSettingsByOutput: sanitizeLocalSettingsByOutput((template as any).localSettingsByOutput)
                    ?? item.localSettingsByOutput,
                officialTemplateId: templateId,
                officialTemplateVersion: latestVersion,
            };
        }),
    }));

    return isOfficialMaterial ? 'updated' : 'version-bumped-custom';
}

export function getInstalledPlugins(): InstalledProfilePlugin[] {
    ensureHydrated();
    return getInstalledProfilePlugins();
}

export function installPluginFromManifest(
    manifest: PluginManifest,
    sourceUrl?: string,
    options?: {
        manifestSha256?: string;
        installTrust?: 'allowlisted' | 'unverified-user-approved';
        liabilityAcceptedAt?: string;
    },
): InstalledProfilePlugin {
    ensureHydrated();
    const plugin = installExternalProfilePlugin(manifest, sourceUrl, options);
    notify();
    return plugin;
}

export function uninstallPlugin(pluginId: string): boolean {
    ensureHydrated();
    const removed = uninstallExternalProfilePlugin(pluginId);
    if (removed) notify();
    return removed;
}
