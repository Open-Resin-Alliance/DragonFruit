"use client";

import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Tooltip } from '@/components/ui/Tooltip';
import { FieldHelpTooltip } from '@/components/settings/profileFormAtoms';
import type { AutoSupportSettings } from '@/supports/autoSupport';
import { ISLAND_COVERAGE_FIELD, LOCKED_PROFILE_HINT } from './autoSupportPanelTabs';

type AutoSupportIslandCoverageFieldProps = {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  presetLocked?: boolean;
};

/** Maps a clamped `[0, 1]` coverage value to its human-readable regime label. */
export function islandCoverageRegimeLabel(value: number): MessageDescriptor {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  if (pct <= 0) return msg`Necessary Only`;
  if (pct <= 35) return msg`Balanced`;
  if (pct <= 60) return msg`High Detail`;
  if (pct < 100) return msg`Dense Micro`;
  return msg`All Islands`;
}

function clampSliderStep(raw: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(raw) ? raw : 0.3));
  return Number((Math.round(clamped / 0.05) * 0.05).toFixed(2));
}

export function AutoSupportIslandCoverageField({
  draft,
  setDraft,
  presetLocked = false,
}: AutoSupportIslandCoverageFieldProps) {
  const { _ } = useLingui();

  const overridden = draft.supportAllIslands === true;
  const effectiveValue = overridden ? 1 : clampSliderStep(draft.islandCoverageSlider);
  const disabled = presetLocked || overridden;
  const label = _(ISLAND_COVERAGE_FIELD.label);
  const hint = _(ISLAND_COVERAGE_FIELD.hint);
  const help = presetLocked
    ? _(LOCKED_PROFILE_HINT)
    : overridden
      ? _(msg`Support All Islands is enabled — uncheck it to adjust the coverage slider.`)
      : hint;
  const pct = Math.round(effectiveValue * 100);
  const regime = _(islandCoverageRegimeLabel(effectiveValue));

  const field = (
    <div className="col-span-2 space-y-1 min-w-0">
      <div className="flex items-center justify-between gap-2">
        <span className="ui-label font-medium inline-flex items-center gap-1.5">
          {label}
          <FieldHelpTooltip label={label} help={help} />
        </span>
        <span className="text-[11px] font-medium tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {`${pct}% · ${regime}`}
        </span>
      </div>
      <div
        className="rounded-lg border px-2.5 py-2 space-y-1"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--surface-1)',
        }}
      >
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={effectiveValue}
          disabled={disabled}
          aria-label={label}
          title={presetLocked ? undefined : help}
          style={{ accentColor: 'var(--accent)' }}
          className="w-full h-1.5 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
          onChange={(e) => {
            const next = clampSliderStep(Number(e.target.value));
            setDraft((current) => ({ ...current, islandCoverageSlider: next }));
          }}
        />
        <div
          className="flex items-center justify-between text-[10px] leading-none"
          style={{ color: 'var(--text-muted)' }}
        >
          <span>{_(msg`Necessary`)}</span>
          <span>{_(msg`All Islands`)}</span>
        </div>
      </div>
    </div>
  );

  if (!presetLocked) return field;
  return (
    <Tooltip content={help} fullWidth wrapperClassName="w-full [&>*]:w-full col-span-2">
      {field}
    </Tooltip>
  );
}
