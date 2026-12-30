/**
 * Support Halo settings: their calibrated defaults, their bounds, and the one
 * rule that turns whatever a profile, an override or a CLI file says into the
 * halo the slicer gets.
 *
 * The numbers live in `src/config/supportHalo.json`, which the slicing engine
 * embeds too, so the app, both CLIs and the engine agree on them by
 * construction rather than by keeping copies in step.
 */
import calibration from '@/config/supportHalo.json';

export const SUPPORT_HALO_PROFILES = ['donut', 'linear', 'exponential', 'gaussian'] as const;
export type SupportHaloProfile = (typeof SUPPORT_HALO_PROFILES)[number];

export const SUPPORT_HALO_SCOPES = ['tips_only', 'full_supports'] as const;
export type SupportHaloScope = (typeof SUPPORT_HALO_SCOPES)[number];

/** The halo fields, as a material profile, the slicing options and the job all name them. */
export type SupportHaloSettings = {
  supportHaloEnabled: boolean;
  /** Use the calibrated values below rather than the ones stored beside it. */
  supportHaloAuto: boolean;
  /** Reference outer radius, measured at a 0.40 mm tip. */
  supportHaloRadiusMm: number;
  /** How strongly the radius follows the tip size; 0 keeps it fixed. */
  supportHaloInverseScalePercent: number;
  supportHaloMaxIntensityPercent: number;
  supportHaloProfile: SupportHaloProfile;
  supportHaloScope: SupportHaloScope;
  /** In `tips_only` scope, the widest cross-section still treated as a tip. */
  supportHaloMaxTipDiameterMm: number;
};

type Bound = { default: number; min: number; max: number };

/** The bounds of each numeric halo field, from the calibration file. */
export const SUPPORT_HALO_BOUNDS = {
  supportHaloRadiusMm: calibration.radiusMm,
  supportHaloInverseScalePercent: calibration.inverseScalePercent,
  supportHaloMaxIntensityPercent: calibration.maxIntensityPercent,
  supportHaloMaxTipDiameterMm: calibration.maxTipDiameterMm,
} as const satisfies Record<string, Bound>;

export const SUPPORT_HALO_DEFAULTS: SupportHaloSettings = {
  supportHaloEnabled: false,
  supportHaloAuto: true,
  supportHaloRadiusMm: calibration.radiusMm.default,
  supportHaloInverseScalePercent: calibration.inverseScalePercent.default,
  supportHaloMaxIntensityPercent: calibration.maxIntensityPercent.default,
  supportHaloProfile: calibration.profile as SupportHaloProfile,
  supportHaloScope: calibration.scope as SupportHaloScope,
  supportHaloMaxTipDiameterMm: calibration.maxTipDiameterMm.default,
};

/** The calibrated values that Auto stands for: everything but the two switches. */
export function calibratedSupportHalo(): Omit<SupportHaloSettings, 'supportHaloEnabled' | 'supportHaloAuto'> {
  const defaults = SUPPORT_HALO_DEFAULTS;
  return {
    supportHaloRadiusMm: defaults.supportHaloRadiusMm,
    supportHaloInverseScalePercent: defaults.supportHaloInverseScalePercent,
    supportHaloMaxIntensityPercent: defaults.supportHaloMaxIntensityPercent,
    supportHaloProfile: defaults.supportHaloProfile,
    supportHaloScope: defaults.supportHaloScope,
    supportHaloMaxTipDiameterMm: defaults.supportHaloMaxTipDiameterMm,
  };
}

/** Hold a numeric halo field to its bounds; anything that is not a finite number takes the default. */
export function clampSupportHaloNumber(field: keyof typeof SUPPORT_HALO_BOUNDS, value: unknown): number {
  const bound: Bound = SUPPORT_HALO_BOUNDS[field];
  const numeric = value === null || value === undefined ? Number.NaN : Number(value);
  if (!Number.isFinite(numeric)) return bound.default;
  return Math.min(bound.max, Math.max(bound.min, numeric));
}

function oneOf<T extends string>(options: readonly T[], value: unknown, fallback: T): T {
  return options.includes(value as T) ? (value as T) : fallback;
}

/**
 * The halo a set of settings asks for. Auto (the default) means the calibrated
 * values whatever else is stored; otherwise each field is kept to its bounds and
 * its known values, with the default standing in for anything missing.
 */
export function resolveSupportHalo(source: Partial<Record<keyof SupportHaloSettings, unknown>> | null | undefined): SupportHaloSettings {
  const settings = source ?? {};
  const supportHaloEnabled = settings.supportHaloEnabled === true;
  const supportHaloAuto = settings.supportHaloAuto !== false;
  if (supportHaloAuto) return { ...SUPPORT_HALO_DEFAULTS, supportHaloEnabled, supportHaloAuto };

  const defaults = SUPPORT_HALO_DEFAULTS;
  return {
    supportHaloEnabled,
    supportHaloAuto,
    supportHaloRadiusMm: clampSupportHaloNumber('supportHaloRadiusMm', settings.supportHaloRadiusMm),
    supportHaloInverseScalePercent: Math.round(clampSupportHaloNumber('supportHaloInverseScalePercent', settings.supportHaloInverseScalePercent)),
    supportHaloMaxIntensityPercent: clampSupportHaloNumber('supportHaloMaxIntensityPercent', settings.supportHaloMaxIntensityPercent),
    supportHaloProfile: oneOf(SUPPORT_HALO_PROFILES, settings.supportHaloProfile, defaults.supportHaloProfile),
    supportHaloScope: oneOf(SUPPORT_HALO_SCOPES, settings.supportHaloScope, defaults.supportHaloScope),
    supportHaloMaxTipDiameterMm: clampSupportHaloNumber('supportHaloMaxTipDiameterMm', settings.supportHaloMaxTipDiameterMm),
  };
}
