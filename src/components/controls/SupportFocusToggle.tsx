'use client';

import React from 'react';
import { Focus } from 'lucide-react';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { useHotkeyConfig } from '@/hotkeys/HotkeyContext';
import { getBindingTokens } from '@/hotkeys/hotkeyLabels';
import { usePlatformModifier } from '@/hooks/usePlatformModifier';
import {
  getSupportSingleObjectFocus,
  getSupportSingleObjectFocusServerSnapshot,
  subscribeSupportSingleObjectFocus,
} from '@/supports/Settings/supportFocusState';

type Translate = (descriptor: MessageDescriptor) => string;

const FOCUS_LABEL = msg`Single object focus`;
const ON_LABEL = msg({ message: 'On', context: 'Toggle state' });
const OFF_LABEL = msg({ message: 'Off', context: 'Toggle state' });

function formatFocusTooltip(translate: Translate, keycap: string): string {
  return translate(msg`Toggle single object focus (${keycap})`);
}

export function SupportFocusToggleView({
  enabled,
  keycap,
  onToggle,
}: {
  enabled: boolean;
  keycap: string;
  onToggle: () => void;
}) {
  const { _ } = useLingui();
  const activeColor = enabled ? 'var(--accent)' : 'var(--text-muted)';
  return (
    <div className="pointer-events-auto absolute bottom-3 left-1/2 z-30 -translate-x-1/2">
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={enabled}
        title={formatFocusTooltip(_, keycap)}
        className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg transition-colors"
        style={{
          background: 'var(--surface-0)',
          borderColor: enabled
            ? 'color-mix(in srgb, var(--accent), var(--border-subtle) 40%)'
            : 'var(--border-subtle)',
          color: 'var(--text-strong)',
        }}
      >
        <Focus className="h-3.5 w-3.5" style={{ color: activeColor }} aria-hidden="true" />
        <span>{_(FOCUS_LABEL)}</span>
        <span
          className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
          style={{
            background: enabled
              ? 'color-mix(in srgb, var(--accent), var(--surface-1) 84%)'
              : 'var(--surface-1)',
            color: activeColor,
          }}
        >
          {_(enabled ? ON_LABEL : OFF_LABEL)}
        </span>
        <kbd
          className="rounded border px-1.5 py-0.5 text-[10px] font-medium"
          style={{
            background: 'var(--surface-1)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-muted)',
          }}
        >
          {keycap}
        </kbd>
      </button>
    </div>
  );
}

export function SupportFocusToggle({ onToggle }: { onToggle: () => void }) {
  const enabled = React.useSyncExternalStore(
    subscribeSupportSingleObjectFocus,
    getSupportSingleObjectFocus,
    getSupportSingleObjectFocusServerSnapshot,
  );
  const { getHotkey } = useHotkeyConfig();
  const primaryModifierLabel = usePlatformModifier();
  const keycap = getBindingTokens(
    getHotkey('SUPPORTS', 'TOGGLE_SINGLE_OBJECT_FOCUS'),
    primaryModifierLabel,
  ).join('+');
  return (
    <SupportFocusToggleView
      enabled={enabled}
      keycap={keycap}
      onToggle={onToggle}
    />
  );
}
