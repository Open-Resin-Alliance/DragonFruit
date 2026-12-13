'use client';

import React from 'react';
import { Trans } from '@lingui/react/macro';

/** DF lit vs unlit accent-wash button style using CSS theme tokens only. */
export function painterLitChipStyle(active: boolean, tone = 'var(--accent)'): React.CSSProperties {
  if (active) {
    return {
      borderColor: `color-mix(in srgb, ${tone}, white 10%)`,
      background: `color-mix(in srgb, ${tone}, var(--surface-0) 76%)`,
      color: 'var(--text-strong)',
    };
  }
  return {
    borderColor: 'var(--border-subtle)',
    background: 'var(--surface-1)',
    color: 'var(--text-muted)',
  };
}

export interface PainterLitToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  title?: string;
  tone?: string;
  size?: 'xs' | 'sm';
  disabled?: boolean;
  className?: string;
  children?: React.ReactNode;
  'data-testid'?: string;
}

export const PainterLitToggle: React.FC<PainterLitToggleProps> = ({
  checked,
  onChange,
  label,
  title,
  tone = 'var(--accent)',
  size = 'xs',
  disabled = false,
  className = '',
  children,
  'data-testid': testId,
}) => {
  const heightCls = size === 'sm' ? 'h-6 px-2 text-[10px]' : 'h-5 px-1.5 text-[9.5px]';
  return (
    <button
      type="button"
      data-testid={testId}
      data-active={checked ? 'true' : 'false'}
      aria-pressed={checked}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`inline-flex items-center justify-center gap-1 rounded border font-semibold uppercase tracking-wide transition-colors disabled:opacity-40 ${heightCls} ${className}`}
      style={painterLitChipStyle(checked, tone)}
    >
      {children ?? (checked ? <Trans>On</Trans> : <Trans>Off</Trans>)}
    </button>
  );
};
