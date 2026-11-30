"use client";

import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { SegmentedControl } from '@/components/atoms';

/**
 * Which half of Support Studio is showing: automatic generation, or the manual
 * parameter editor. One panel, one rail tool — the two used to be separate rail
 * modes, which made them read as separate features instead of two ways to work
 * on the same supports.
 */
export type SupportStudioMode = 'automatic' | 'manual';

/**
 * The switch at the top of Support Studio.
 *
 * Sits above both cards rather than inside either: the title bar belongs to the
 * card that happens to be showing, so a switch in the header would move as the
 * panel flips. Module-level labels keep the Lingui ids stable — React Compiler
 * rewrites locals inside components.
 */
export function SupportStudioModeSwitch({
  value,
  onChange,
}: {
  value: SupportStudioMode;
  onChange: (mode: SupportStudioMode) => void;
}) {
  const { _ } = useLingui();
  return (
    <div className="px-0.5">
      <SegmentedControl<SupportStudioMode>
        label={_(msg`Support mode`)}
        value={value}
        onChange={onChange}
        size="sm"
        tone="accent-secondary"
        fullWidth
        options={[
          {
            value: 'automatic',
            label: _(msg({
              message: 'Automatic',
              comment: 'Support Studio switch. Automatic generation: scan for islands and place supports for you.',
            })),
          },
          {
            value: 'manual',
            label: _(msg({
              message: 'Manual',
              comment: 'Support Studio switch. Manual: place and edit supports by hand, with these parameters.',
            })),
          },
        ]}
      />
    </div>
  );
}
