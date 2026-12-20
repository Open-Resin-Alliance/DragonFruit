"use client";

import React from 'react';
import { Check } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import type { AutoSupportSettings, AutoSupportStructureStyle } from '@/supports/autoSupport/settings';
import { Tooltip } from '@/components/ui/Tooltip';
import { StructureStyleSvg } from './AutoSupportDiagrams';
import { LOCKED_PROFILE_HINT, STRUCTURE_STYLE_FIELD } from './autoSupportPanelTabs';

type StyleOption = {
  value: AutoSupportStructureStyle;
  label: MessageDescriptor;
  description: MessageDescriptor;
};

const STYLE_OPTIONS: ReadonlyArray<StyleOption> = [
  {
    value: 'tree',
    label: msg`Organic Tree`,
    description: msg`Branching trunks that merge near the plate for low resin use and easy removal.`,
  },
  {
    value: 'hybrid',
    label: msg`Hybrid Lattice`,
    description: msg`Cross-braced lattice base transitioning into an organic branching canopy near the model.`,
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
  const group = (
    <div className="col-span-full space-y-3">
      <div
        role="radiogroup"
        aria-label={_(STRUCTURE_STYLE_FIELD.label)}
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
      >
        {STYLE_OPTIONS.map((option) => {
          const selected = draft.structureStyle === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => setDraft((current) => ({ ...current, structureStyle: option.value }))}
              className="flex flex-col gap-2.5 rounded-sm border p-2.5 text-left transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-60"
              style={selected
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
              <StructureStyleSvg style={option.value} active={selected} />
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}>
                    {_(option.label)}
                  </span>
                  {selected && (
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
          );
        })}
      </div>

      {latticeSpacingControl && (
        <div
          className="flex flex-col gap-2 border-t pt-2.5 sm:flex-row sm:items-end sm:justify-between"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="w-full sm:w-[200px]">{latticeSpacingControl}</div>
          <p className="text-[11px] leading-snug sm:pb-2 sm:text-right" style={{ color: 'var(--text-muted)' }}>
            {_(msg`Column spacing applies to Hybrid Lattice and Full Lattice modes.`)}
          </p>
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
