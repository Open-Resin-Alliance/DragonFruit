"use client";

import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import {
  AUTO_SUPPORT_CATEGORY_CONSTRAINTS,
  AUTO_SUPPORT_CONSTRAINTS,
  AUTO_SUPPORT_SIZING_CATEGORIES,
  SIZING_BOUNDS_CONSTRAINTS,
  normalizeSizingBounds,
  type AutoSupportCategoryPreset,
  type AutoSupportSizingCategory,
  type AutoSupportSettings,
  type NumericConstraint,
  type SizingBand,
  type SizingBandFieldKey,
  type SizingBounds,
  type SizingBoundsFieldKey,
} from '@/supports/autoSupport/settings';
import {
  activeSizingBandForCategory,
  resolveEffectiveSizingBounds,
  type ResolvedSizingBounds,
} from '@/supports/autoSupport/parameterSizing';
import {
  AUTO_SUPPORT_CATEGORY_COLORS,
  colorForManualSupportPresetId,
} from '@/supports/autoSupport/categoryColors';
import {
  getPresetListServerSnapshot,
  getPresetListSnapshot,
  subscribeToPresets,
} from '@/supports/Settings/presets';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import { LabeledNumberInput } from '@/components/settings/profileFormAtoms';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { Tooltip } from '@/components/ui/Tooltip';
import { LOCKED_PROFILE_HINT } from './autoSupportPanelTabs';
import { AutoSupportGeometrySection, CopyFromManualPresetControl } from './AutoSupportGeometrySection';

type DensityFieldKey = Exclude<keyof AutoSupportCategoryPreset, 'sizingPreset' | 'sizingBand'>;

type DensityFieldDef = {
  key: DensityFieldKey;
  label: MessageDescriptor;
  hint: MessageDescriptor;
  constraint: NumericConstraint;
  unit?: MessageDescriptor;
};

const CATEGORY_LABELS: Record<AutoSupportSizingCategory, MessageDescriptor> = {
  island: msg`Islands / first layer`,
  reinforcement: msg`Reinforcements`,
  overhang: msg`Overhangs`,
  stabilization: msg`Stabilization`,
};

const DENSITY_FIELDS: Record<AutoSupportSizingCategory, ReadonlyArray<DensityFieldDef>> = {
  island: [
    {
      key: 'islandCoverageSlider',
      label: msg`Island Coverage`,
      hint: msg`0 = conservative, 1 = support all. Leave unchanged to inherit the global value.`,
      constraint: AUTO_SUPPORT_CONSTRAINTS.islandCoverageSlider,
    },
  ],
  reinforcement: [
    {
      key: 'reinforcementRingRadiusMm',
      label: msg`Reinforcement Ring Radius`,
      hint: msg`Radius of the reinforcement contact ring. Leave unchanged to use the engine default.`,
      constraint: AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingRadiusMm,
      unit: msg`mm`,
    },
    {
      key: 'reinforcementRingCount',
      label: msg`Reinforcement Ring Count`,
      hint: msg`Number of contacts in the reinforcement ring.`,
      constraint: AUTO_SUPPORT_CATEGORY_CONSTRAINTS.reinforcementRingCount,
    },
  ],
  overhang: [
    {
      key: 'areaPerSupportMm2',
      label: msg`Area per Support`,
      hint: msg`Projected surface area each overhang support carries. Leave unchanged to inherit the global value.`,
      constraint: AUTO_SUPPORT_CONSTRAINTS.areaPerSupportMm2,
      unit: msg`mm²`,
    },
    {
      key: 'overhangSelfSupportAngleDeg',
      label: msg`Self-Support Angle`,
      hint: msg`Surface angle from horizontal at and below which a face counts as an overhang.`,
      constraint: AUTO_SUPPORT_CONSTRAINTS.overhangSelfSupportAngleDeg,
      unit: msg`degree`,
    },
  ],
  stabilization: [
    {
      key: 'stabilizationSpacingMm',
      label: msg`Stabilization Tooth Spacing`,
      hint: msg`Spacing between stabilization teeth along the low edge. Leave unchanged to use the engine default.`,
      constraint: AUTO_SUPPORT_CATEGORY_CONSTRAINTS.stabilizationSpacingMm,
      unit: msg`mm`,
    },
    {
      key: 'stabilizationButtressSpacingMm',
      label: msg`Buttress Tooth Spacing`,
      hint: msg`Spacing between buttress teeth up the adjacent faces. Leave unchanged to use the engine default.`,
      constraint: AUTO_SUPPORT_CATEGORY_CONSTRAINTS.stabilizationButtressSpacingMm,
      unit: msg`mm`,
    },
  ],
};

function decimalsForStep(step: number): number {
  return step < 0.1 ? 2 : step < 1 ? 1 : 0;
}

function clampDensityValue(constraint: NumericConstraint, raw: number): number {
  const clamped = Math.min(constraint.max, Math.max(constraint.min, raw));
  return Number(clamped.toFixed(decimalsForStep(constraint.step)));
}

export function categoryGeometryOptions(
  presets: ReadonlyArray<{ id: string; name: string }>,
  currentId: string | undefined,
  translate: (descriptor: MessageDescriptor) => string,
): Array<{ value: string; label: string; disabled?: boolean; icon?: React.ReactNode }> {
  const rows: Array<{ value: string; label: string; disabled?: boolean; icon?: React.ReactNode }> = [
    {
      value: '',
      label: translate(msg`Use fallback sizing band`),
      icon: React.createElement(SwatchDot, { color: 'var(--text-muted)', hollow: true }),
    },
    ...presets.map((preset) => ({
      value: preset.id,
      label: translatePresetName(preset, translate),
      icon: React.createElement(SwatchDot, { color: colorForManualSupportPresetId(preset.id) }),
    })),
  ];
  if (currentId && !presets.some((preset) => preset.id === currentId)) {
    rows.unshift({
      value: currentId,
      label: currentId,
      disabled: true,
      icon: React.createElement(SwatchDot, { color: 'var(--text-muted)', hollow: true }),
    });
  }
  return rows;
}

function SwatchDot({ color, hollow = false }: { color: string; hollow?: boolean }) {
  if (hollow) {
    return (
      <span
        aria-hidden="true"
        className="inline-block h-2.5 w-2.5 rounded-full shrink-0 border"
        style={{ borderColor: color }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block h-2.5 w-2.5 rounded-full shrink-0"
      style={{ backgroundColor: color, boxShadow: '0 0 0 1px rgba(255,255,255,0.16) inset' }}
    />
  );
}

export function updateCategoryGeometry(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  presetId: string,
): AutoSupportSettings {
  const next = { ...current.categoryPresets[category] };
  if (presetId) next.sizingPreset = presetId;
  else delete next.sizingPreset;
  const categoryPresets = { ...current.categoryPresets };
  if (Object.keys(next).length === 0) delete categoryPresets[category];
  else categoryPresets[category] = next;
  return { ...current, categoryPresets };
}

export function updateCategorySizingBandField(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  key: SizingBandFieldKey,
  value: number,
): AutoSupportSettings {
  const next = { ...current.categoryPresets[category] };
  next.sizingBand = { ...next.sizingBand, [key]: value };
  return {
    ...current,
    categoryPresets: { ...current.categoryPresets, [category]: next },
  };
}

/**
 * Enforce `min <= max` on the edited pair, moving the peer only when typing
 * past it would otherwise invert the range.
 */
export function adjustSizingBoundsPair(
  base: SizingBounds | undefined,
  key: SizingBoundsFieldKey,
  value: number,
  effective: ResolvedSizingBounds,
): SizingBounds {
  const next: SizingBounds = { ...base, [key]: value };
  if (key === 'minShaftDiameterMm') {
    if (value > (next.maxShaftDiameterMm ?? effective.maxShaftDiameterMm)) next.maxShaftDiameterMm = value;
  } else if (key === 'maxShaftDiameterMm') {
    if (value < (next.minShaftDiameterMm ?? effective.minShaftDiameterMm)) next.minShaftDiameterMm = value;
  } else if (key === 'minTipContactDiameterMm') {
    if (value > (next.maxTipContactDiameterMm ?? effective.maxTipContactDiameterMm)) next.maxTipContactDiameterMm = value;
  } else if (value < (next.minTipContactDiameterMm ?? effective.minTipContactDiameterMm)) {
    next.minTipContactDiameterMm = value;
  }
  return next;
}

export function updateCategorySizingBoundsField(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  key: SizingBoundsFieldKey,
  value: number,
): AutoSupportSettings {
  const clamped = clampDensityValue(SIZING_BOUNDS_CONSTRAINTS[key], value);
  const effectiveBefore = resolveEffectiveSizingBounds(category, current);
  const nextBounds = adjustSizingBoundsPair(
    current.categoryPresets[category]?.sizingBounds,
    key,
    clamped,
    effectiveBefore,
  );
  const normalized = normalizeSizingBounds(nextBounds);
  const next = { ...current.categoryPresets[category] };
  if (normalized) next.sizingBounds = normalized;
  else delete next.sizingBounds;
  return {
    ...current,
    categoryPresets: { ...current.categoryPresets, [category]: next },
  };
}

export function copyCategorySizingBand(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  band: SizingBand,
): AutoSupportSettings {
  const next = { ...current.categoryPresets[category] };
  next.sizingBand = { ...band };
  return {
    ...current,
    categoryPresets: { ...current.categoryPresets, [category]: next },
  };
}

function sizingBoundsOverrideFlags(
  bounds: SizingBounds | undefined,
): Partial<Record<SizingBoundsFieldKey, boolean>> {
  return {
    minShaftDiameterMm: bounds?.minShaftDiameterMm !== undefined,
    maxShaftDiameterMm: bounds?.maxShaftDiameterMm !== undefined,
    minTipContactDiameterMm: bounds?.minTipContactDiameterMm !== undefined,
    maxTipContactDiameterMm: bounds?.maxTipContactDiameterMm !== undefined,
  };
}

function sizingBandOverrideFlags(
  preset: AutoSupportCategoryPreset | undefined,
): Partial<Record<SizingBandFieldKey, boolean>> {
  const band = preset?.sizingBand;
  return {
    shaftDiameterMm: band?.shaftDiameterMm !== undefined,
    tipContactDiameterMm: band?.tipContactDiameterMm !== undefined,
    tipLengthMm: band?.tipLengthMm !== undefined,
    tipPenetrationMm: band?.tipPenetrationMm !== undefined,
    rootDiameterMm: band?.rootDiameterMm !== undefined,
    rootDiskHeightMm: band?.rootDiskHeightMm !== undefined,
    rootConeHeightMm: band?.rootConeHeightMm !== undefined,
  };
}

export function updateCategoryDensity(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  key: DensityFieldKey,
  value: number,
  constraint?: NumericConstraint,
): AutoSupportSettings {
  const existing = current.categoryPresets[category]?.[key];
  if (existing === undefined) {
    const fieldConstraint = constraint ?? DENSITY_FIELDS[category].find((field) => field.key === key)?.constraint;
    const global = (current as unknown as Record<string, unknown>)[key];
    const inherited = typeof global === 'number' && Number.isFinite(global)
      ? global
      : fieldConstraint?.defaultValue;
    if (inherited !== undefined && value === inherited) return current;
  }
  const next = { ...current.categoryPresets[category] };
  Object.assign(next, { [key]: value });
  const categoryPresets = { ...current.categoryPresets };
  categoryPresets[category] = next;
  return { ...current, categoryPresets };
}

export function clearCategory(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
): AutoSupportSettings {
  const categoryPresets = { ...current.categoryPresets };
  delete categoryPresets[category];
  return { ...current, categoryPresets };
}

function effectiveDensityValue(
  draft: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  key: DensityFieldKey,
  constraint: NumericConstraint,
): number {
  const preset = draft.categoryPresets[category] as unknown as Record<string, unknown> | undefined;
  const overridden = preset?.[key];
  if (typeof overridden === 'number' && Number.isFinite(overridden)) return overridden;
  const global = (draft as unknown as Record<string, unknown>)[key];
  if (typeof global === 'number' && Number.isFinite(global)) return global;
  return constraint.defaultValue;
}

export function AutoSupportCategoryPresetsSection({
  draft,
  setDraft,
  disabled,
  initialCategory,
}: {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  disabled?: boolean;
  initialCategory?: AutoSupportSizingCategory;
}) {
  const { _ } = useLingui();
  const [category, setCategory] = React.useState<AutoSupportSizingCategory>(initialCategory ?? 'island');
  const manualPresets = React.useSyncExternalStore(
    subscribeToPresets,
    getPresetListSnapshot,
    getPresetListServerSnapshot,
  );

  const categoryOptions = React.useMemo(
    () => AUTO_SUPPORT_SIZING_CATEGORIES.map((value) => ({
      value,
      label: _(CATEGORY_LABELS[value]),
      icon: <SwatchDot color={AUTO_SUPPORT_CATEGORY_COLORS[value]} />,
      rightContent: Object.keys(draft.categoryPresets[value] ?? {}).length > 0 ? _(msg`Customized`) : undefined,
    })),
    [_, draft.categoryPresets],
  );
  const geometryOptions = React.useMemo(
    () => categoryGeometryOptions(
      manualPresets,
      draft.categoryPresets[category]?.sizingPreset,
      _,
    ),
    [draft.categoryPresets, category, manualPresets, _],
  );
  const effectiveBand = React.useMemo(
    () => activeSizingBandForCategory(category, draft, manualPresets),
    [category, draft, manualPresets],
  );
  const effectiveBounds = React.useMemo(
    () => resolveEffectiveSizingBounds(category, draft, manualPresets),
    [category, draft, manualPresets],
  );
  const sizingOverrides = sizingBandOverrideFlags(draft.categoryPresets[category]);
  const boundsOverrides = sizingBoundsOverrideFlags(draft.categoryPresets[category]?.sizingBounds);

  const fields = DENSITY_FIELDS[category];
  const content = (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <SelectDropdown
          value={category}
          options={categoryOptions}
          onChange={(value) => setCategory(value as AutoSupportSizingCategory)}
          ariaLabel={_(msg`Support category`)}
          title={_(msg`Choose which support category these presets tune`)}
          disabled={disabled}
          className="space-y-0"
          selectClassName="w-full !h-8 pl-2.5 pr-10 leading-tight text-[12px]"
          selectStyle={{ borderColor: `color-mix(in srgb, ${AUTO_SUPPORT_CATEGORY_COLORS[category]}, var(--border-subtle) 55%)` }}
          menuFooterAction={{
            label: _(msg`Clear category overrides`),
            onClick: () => setDraft((current) => clearCategory(current, category)),
            tone: 'default',
          }}
        />
        <SelectDropdown
          value={draft.categoryPresets[category]?.sizingPreset ?? ''}
          options={geometryOptions}
          onChange={(presetId) => setDraft((current) => updateCategoryGeometry(current, category, presetId))}
          ariaLabel={_(msg`Category geometry preset`)}
          title={_(msg`Support Studio preset used as this category's base for tip, shaft and roots`)}
          disabled={disabled}
          className="space-y-0"
          selectClassName="w-full !h-8 pl-2.5 pr-10 leading-tight text-[12px]"
        />
      </div>

      <div className="space-y-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              {_(msg`Category sizing overrides`)}
            </div>
            <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {_(msg`These tip, shaft, and root values apply only to the selected support category. Unset fields inherit the category geometry preset, then the fallback band.`)}
            </p>
          </div>
          <CopyFromManualPresetControl
            onCopy={(band) => setDraft((current) => copyCategorySizingBand(current, category, band))}
            disabled={disabled}
            label={msg`Copy into category`}
            ariaLabel={msg`Copy a manual preset into this category`}
          />
        </div>
        <AutoSupportGeometrySection
          band={effectiveBand}
          sizeScale={draft.sizeScale}
          onFieldChange={(key, value) => setDraft((current) => updateCategorySizingBandField(current, category, key, value))}
          overriddenFields={sizingOverrides}
          disabled={disabled}
          bounds={effectiveBounds}
          onBoundsFieldChange={(key, value) => setDraft((current) => updateCategorySizingBoundsField(current, category, key, value))}
          overriddenBoundsFields={boundsOverrides}
        />
      </div>

      <div className="space-y-1 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          {_(msg`Category density`)}
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {fields.map((field) => {
            const value = effectiveDensityValue(draft, category, field.key, field.constraint);
            return (
              <LabeledNumberInput
                key={field.key}
                label={_(field.label)}
                unit={field.unit ? _(field.unit) : undefined}
                helpText={disabled ? _(LOCKED_PROFILE_HINT) : _(field.hint)}
                title={disabled ? undefined : _(field.hint)}
                disabled={disabled}
                value={value}
                step={field.constraint.step}
                min={field.constraint.min}
                max={field.constraint.max}
                highlight={draft.categoryPresets[category]?.[field.key] !== undefined}
                onChange={(raw) => setDraft((current) => updateCategoryDensity(
                  current,
                  category,
                  field.key,
                  clampDensityValue(field.constraint, raw),
                  field.constraint,
                ))}
              />
            );
          })}
        </div>
      </div>
    </div>
  );

  if (!disabled) return content;
  return (
    <Tooltip content={_(LOCKED_PROFILE_HINT)} fullWidth wrapperClassName="col-span-full w-full [&>*]:w-full">
      {content}
    </Tooltip>
  );
}
