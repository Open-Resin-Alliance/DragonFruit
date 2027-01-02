"use client";

import React from 'react';
import { Check } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import {
  DISABLED_STRUCTURE_STYLES,
  type AutoSupportSettings,
  type AutoSupportStructureStyle,
} from '@/supports/autoSupport/settings';
import { Tooltip } from '@/components/ui/Tooltip';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { StructureStyleSvg } from './AutoSupportDiagrams';
import { LOCKED_PROFILE_HINT, STRUCTURE_STYLE_FIELD } from './autoSupportPanelTabs';

type StyleOption = {
  value: AutoSupportStructureStyle;
  label: MessageDescriptor;
  description: MessageDescriptor;
};

const QUICK_LATTICE_SPACINGS_MM = [3, 5, 8, 10] as const;

const STYLE_OPTIONS: ReadonlyArray<StyleOption> = [
  {
    value: 'tree',
    label: msg`Organic Tree`,
    description: msg`Branching trunks that merge near the plate for low resin use and easy removal.`,
  },
  {
    value: 'hybrid',
    label: msg`Hybrid Lattice`,
    description: msg`Cross-braced lattice base topped with an organic branching canopy.`,
  },
  {
    value: 'lattice',
    label: msg`Full Lattice`,
    description: msg`Uniform world-grid columns with cross-bracing for maximum rigidity.`,
  },
];

export function AutoSupportStructureStyleField({
  draft,
  setDraft,
  disabled,
  latticeSpacingControl,
}: {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  disabled?: boolean;
  latticeSpacingControl?: React.ReactNode;
}) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const activeStyle: AutoSupportStructureStyle = DISABLED_STRUCTURE_STYLES[draft.structureStyle]
    ? 'tree'
    : draft.structureStyle;
  const group = (
    <div className="col-span-full space-y-3">
      <div
        role="radiogroup"
        aria-label={_(STRUCTURE_STYLE_FIELD.label)}
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
      >
        {STYLE_OPTIONS.map((option) => {
          const unavailable = DISABLED_STRUCTURE_STYLES[option.value];
          const selected = option.value === activeStyle;
          return (
            <div key={option.value} className="relative h-full">
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled || unavailable}
                onClick={() => setDraft((current) => ({ ...current, structureStyle: option.value }))}
                className={`flex h-full w-full flex-col gap-2.5 rounded-sm border p-2.5 text-left transition-all duration-150 ${
                  unavailable
                    ? 'cursor-not-allowed opacity-60 grayscale'
                    : 'disabled:cursor-not-allowed disabled:opacity-60'
                }`}
                style={selected && !unavailable
                  ? {
                      borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 35%)',
                      background: 'color-mix(in srgb, var(--accent), var(--surface-0) 84%)',
                      boxShadow: '0 0 0 1px color-mix(in srgb, var(--accent), transparent 76%) inset',
                    }
                  : {
                      borderColor: 'var(--border-subtle)',
                      background: 'var(--surface-1)',
                    }}
              >
                <StructureStyleSvg style={option.value} active={selected && !unavailable} latticeSpacingMm={draft.latticeSpacingMm} />
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}>
                      {_(option.label)}
                    </span>
                    {selected && !unavailable && (
                      <span
                        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full"
                        style={{
                          background: 'var(--accent)',
                          color: 'var(--surface-0)',
                        }}
                        aria-hidden="true"
                      >
                        <Check className="h-2.5 w-2.5" strokeWidth={3} />
                      </span>
                    )}
                  </div>
                  <div className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
                    {_(option.description)}
                  </div>
                </div>
              </button>
              {unavailable && (
                <span
                  className="pointer-events-none absolute right-2 top-2 inline-flex items-center rounded-full border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide"
                  style={{
                    borderColor: 'var(--border-strong)',
                    background: 'color-mix(in srgb, var(--surface-0), transparent 8%)',
                    color: 'var(--text-muted)',
                  }}
                >
                  {_(msg`Coming Soon!`)}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {latticeSpacingControl && activeStyle !== 'tree' && (
        <div
          className="grid grid-cols-1 gap-2.5 border-t pt-3 sm:grid-cols-3 sm:items-end"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="min-w-0 sm:col-span-1">{latticeSpacingControl}</div>
          <div className="space-y-1.5 sm:col-span-2">
            <span className="block text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
              {_(msg`Quick Spacing`)}
            </span>
            <div className="grid grid-cols-4 gap-1.5">
              {QUICK_LATTICE_SPACINGS_MM.map((value) => {
                const active = Math.abs(draft.latticeSpacingMm - value) < 1e-6;
                return (
                  <button
                    key={value}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    onClick={() => setDraft((current) => ({ ...current, latticeSpacingMm: value }))}
                    className="h-[36px] rounded-sm border text-xs font-medium tabular-nums transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-60"
                    style={active
                      ? {
                          borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 35%)',
                          background: 'color-mix(in srgb, var(--accent), var(--surface-0) 84%)',
                          color: 'var(--text-strong)',
                        }
                      : {
                          borderColor: 'var(--border-subtle)',
                          background: 'var(--surface-0)',
                          color: 'var(--text-muted)',
                        }}
                  >
                    {fmt.quantity(value, 0, 'mm')}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (!disabled) return group;
  return (
    <Tooltip content={_(LOCKED_PROFILE_HINT)} fullWidth wrapperClassName="col-span-full w-full [&>*]:w-full">
      {group}
    </Tooltip>
  );
}
