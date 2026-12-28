"use client";

import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import {
  AUTO_SUPPORT_CATEGORY_CONSTRAINTS,
  AUTO_SUPPORT_CONSTRAINTS,
  AUTO_SUPPORT_SIZING_CATEGORIES,
  type AutoSupportCategoryPreset,
  type AutoSupportSizingCategory,
  type AutoSupportSettings,
  type NumericConstraint,
} from '@/supports/autoSupport/settings';
import {
  getPresetListServerSnapshot,
  getPresetListSnapshot,
  subscribeToPresets,
} from '@/supports/Settings/presets';
import { LabeledNumberInput } from '@/components/settings/profileFormAtoms';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { Tooltip } from '@/components/ui/Tooltip';
import { LOCKED_PROFILE_HINT } from './autoSupportPanelTabs';

type DensityFieldKey = Exclude<keyof AutoSupportCategoryPreset, 'sizingPreset'>;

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

function updateCategoryGeometry(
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

function updateCategoryDensity(
  current: AutoSupportSettings,
  category: AutoSupportSizingCategory,
  key: DensityFieldKey,
  value: number,
): AutoSupportSettings {
  const next = { ...current.categoryPresets[category] };
  Object.assign(next, { [key]: value });
  const categoryPresets = { ...current.categoryPresets };
  categoryPresets[category] = next;
  return { ...current, categoryPresets };
}

function clearCategory(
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
    })),
    [_],
  );
  const geometryOptions = React.useMemo(() => {
    const currentId = draft.categoryPresets[category]?.sizingPreset;
    const rows = [
      { value: '', label: _(msg`Use global sizing band`), disabled: true },
      ...manualPresets.map((preset) => ({
        value: preset.id,
        label: preset.name,
      })),
    ];
    if (currentId && !manualPresets.some((preset) => preset.id === currentId)) {
      rows.unshift({ value: currentId, label: currentId, disabled: true });
    }
    return rows;
  }, [draft.categoryPresets, category, manualPresets, _]);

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
          title={_(msg`Support Studio preset used for this category's tip, shaft and roots`)}
          disabled={disabled}
          className="space-y-0"
          selectClassName="w-full !h-8 pl-2.5 pr-10 leading-tight text-[12px]"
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
                onChange={(raw) => setDraft((current) => updateCategoryDensity(
                  current,
                  category,
                  field.key,
                  clampDensityValue(field.constraint, raw),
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
