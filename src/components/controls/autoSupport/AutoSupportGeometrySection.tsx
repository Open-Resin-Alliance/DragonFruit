"use client";

import React from 'react';
import { Check, Copy } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import {
  MIN_CONTACT_TIP_DIAMETER_MM,
  SIZING_BAND_CONSTRAINTS,
  type AutoSupportSettings,
  type SizingBandFieldKey,
} from '@/supports/autoSupport/settings';
import { sizingBandFromSupportSettings } from '@/supports/autoSupport/parameterSizing';
import {
  getPresetById,
  getPresetListServerSnapshot,
  getPresetListSnapshot,
  subscribeToPresets,
} from '@/supports/Settings/presets';
import { LabeledNumberInput } from '@/components/settings/profileFormAtoms';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { Tooltip } from '@/components/ui/Tooltip';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { SupportGeometrySvg } from './AutoSupportDiagrams';
import { LOCKED_PROFILE_HINT } from './autoSupportPanelTabs';

type BandFieldDef = {
  key: SizingBandFieldKey;
  label: MessageDescriptor;
  hint: MessageDescriptor;
};

const TIP_FIELDS: ReadonlyArray<BandFieldDef> = [
  {
    key: 'tipContactDiameterMm',
    label: msg`Tip Contact`,
    hint: msg`Diameter of the tip where it meets the model surface.`,
  },
  {
    key: 'tipLengthMm',
    label: msg`Tip Length`,
    hint: msg`Length of the tapered cone from the shaft to the model contact.`,
  },
  {
    key: 'tipPenetrationMm',
    label: msg`Penetration`,
    hint: msg`How far the contact tip embeds into the model surface.`,
  },
];

const SHAFT_FIELDS: ReadonlyArray<BandFieldDef> = [
  {
    key: 'shaftDiameterMm',
    label: msg`Shaft Diameter`,
    hint: msg`Base diameter of the support column before height and load scaling.`,
  },
];

const ROOT_FIELDS: ReadonlyArray<BandFieldDef> = [
  {
    key: 'rootDiameterMm',
    label: msg`Root Diameter`,
    hint: msg`Outer diameter of the anchor disk resting on the build plate.`,
  },
  {
    key: 'rootDiskHeightMm',
    label: msg`Root Disk Height`,
    hint: msg`Thickness of the cylindrical base pad on the build plate.`,
  },
  {
    key: 'rootConeHeightMm',
    label: msg`Root Cone Height`,
    hint: msg`Height of the tapered collar joining the shaft to the root disk.`,
  },
];

function decimalsForStep(step: number): number {
  return step < 0.1 ? 2 : step < 1 ? 1 : 0;
}

function clampFieldValue(key: SizingBandFieldKey, raw: number): number {
  const c = SIZING_BAND_CONSTRAINTS[key];
  const clamped = Math.min(c.max, Math.max(c.min, raw));
  return Number(clamped.toFixed(decimalsForStep(c.step)));
}

export function CopyFromManualPresetControl({
  setDraft,
  disabled,
}: {
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  disabled?: boolean;
}) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [copied, setCopied] = React.useState(false);

  const manualPresets = React.useSyncExternalStore(
    subscribeToPresets,
    getPresetListSnapshot,
    getPresetListServerSnapshot,
  );

  React.useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  const triggerLabel = copied ? _(msg`Copied!`) : _(msg`Copy manual preset`);
  const options = React.useMemo(
    () => [
      { value: '', label: triggerLabel, disabled: true },
      ...manualPresets.map((preset) => ({
        value: preset.id,
        label: preset.name,
        action: true,
        rightContent: `${fmt.fixed(preset.settings.tip.contactDiameterMm, 2)}/${fmt.quantity(preset.settings.shaft.diameterMm, 2, 'mm')}`,
      })),
    ],
    [manualPresets, triggerLabel, fmt],
  );

  const control = (
    <SelectDropdown
      value=""
      ariaLabel={_(msg`Copy from manual preset`)}
      leadingDisplay={copied
        ? <Check className="h-3.5 w-3.5" style={{ color: 'var(--success)' }} />
        : <Copy className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />}
      options={options}
      disabled={disabled || manualPresets.length === 0}
      className="space-y-0"
      selectClassName="!h-8 pl-2.5 pr-8 text-xs font-medium"
      selectStyle={{ background: 'var(--surface-2)' }}
      menuClassName="min-w-[230px]"
      onChange={(presetId) => {
        if (!presetId) return;
        const preset = getPresetById(presetId);
        if (!preset) return;
        const band = sizingBandFromSupportSettings(preset.settings);
        setDraft((current) => ({ ...current, sizingBand: band }));
        setCopied(true);
      }}
    />
  );

  if (!disabled) return control;
  return (
    <Tooltip content={_(LOCKED_PROFILE_HINT)}>
      {control}
    </Tooltip>
  );
}

export function AutoSupportGeometrySection({
  draft,
  setDraft,
  disabled,
  sizeScaleControl,
}: {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  disabled?: boolean;
  sizeScaleControl?: React.ReactNode;
}) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [activeField, setActiveField] = React.useState<SizingBandFieldKey | 'sizeScale' | null>(null);

  const effTip = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, draft.sizingBand.tipContactDiameterMm * draft.sizeScale);
  const effShaft = draft.sizingBand.shaftDiameterMm * draft.sizeScale;
  const effRoot = draft.sizingBand.rootDiameterMm * draft.sizeScale;

  const renderBandField = (field: BandFieldDef) => {
    const c = SIZING_BAND_CONSTRAINTS[field.key];
    const help = disabled ? _(LOCKED_PROFILE_HINT) : _(field.hint);
    return (
      <div
        key={field.key}
        onMouseEnter={() => setActiveField(field.key)}
        onMouseLeave={() => setActiveField((curr) => (curr === field.key ? null : curr))}
        onFocusCapture={() => setActiveField(field.key)}
        onBlurCapture={() => setActiveField((curr) => (curr === field.key ? null : curr))}
      >
        <LabeledNumberInput
          label={_(field.label)}
          unit="mm"
          helpText={help}
          title={disabled ? undefined : _(field.hint)}
          disabled={disabled}
          value={draft.sizingBand[field.key]}
          step={c.step}
          onChange={(value) => setDraft((current) => ({
            ...current,
            sizingBand: {
              ...current.sizingBand,
              [field.key]: clampFieldValue(field.key, value),
            },
          }))}
        />
      </div>
    );
  };

  const content = (
    <div className="col-span-full grid grid-cols-1 gap-4 md:grid-cols-[204px_1fr] items-stretch">
      <div
        className="flex flex-col rounded-md border overflow-hidden"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)' }}
      >
        <div className="relative flex-1 min-h-[200px] md:min-h-0">
          <div className="md:absolute md:inset-0 h-full w-full">
            <SupportGeometrySvg
              band={draft.sizingBand}
              sizeScale={draft.sizeScale}
              activeField={activeField}
            />
          </div>
        </div>
        <div
          className="grid grid-cols-3 divide-x border-t text-center"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
        >
          <div className="px-1 py-1" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="text-[9px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              {_(msg`Tip`)}
            </div>
            <div className="text-[10px] font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
              {fmt.quantity(effTip, 2, 'mm')}
            </div>
          </div>
          <div className="px-1 py-1" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="text-[9px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              {_(msg`Shaft`)}
            </div>
            <div className="text-[10px] font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
              {fmt.quantity(effShaft, 2, 'mm')}
            </div>
          </div>
          <div className="px-1 py-1" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="text-[9px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
              {_(msg`Root`)}
            </div>
            <div className="text-[10px] font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
              {fmt.quantity(effRoot, 2, 'mm')}
            </div>
          </div>
        </div>
      </div>

      <div className="space-y-3 min-w-0">
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            {_(msg`Tip`)}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {TIP_FIELDS.map(renderBandField)}
          </div>
        </div>

        <div className="space-y-1 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            {_(msg`Shaft`)}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {SHAFT_FIELDS.map(renderBandField)}
            {sizeScaleControl && (
              <div
                onMouseEnter={() => setActiveField('sizeScale')}
                onMouseLeave={() => setActiveField((curr) => (curr === 'sizeScale' ? null : curr))}
                onFocusCapture={() => setActiveField('sizeScale')}
                onBlurCapture={() => setActiveField((curr) => (curr === 'sizeScale' ? null : curr))}
              >
                {sizeScaleControl}
              </div>
            )}
          </div>
        </div>

        <div className="space-y-1 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            {_(msg`Root`)}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {ROOT_FIELDS.map(renderBandField)}
          </div>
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
