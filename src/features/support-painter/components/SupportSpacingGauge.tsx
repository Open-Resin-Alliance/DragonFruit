'use client';

import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatTipLabel(tipFormatted: string, translate: TranslateFn): string {
  return translate(msg`Tip ${tipFormatted}`);
}

export interface SupportSpacingGaugeProps {
  spacingMm: number;
  tipDiameterMm: number;
  accentColor?: string;
  className?: string;
}

export const SupportSpacingGauge: React.FC<SupportSpacingGaugeProps> = ({
  spacingMm,
  tipDiameterMm,
  accentColor,
  className = '',
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const tip = Number.isFinite(tipDiameterMm) ? Math.max(0.1, tipDiameterMm) : 0.35;
  const spacing = Number.isFinite(spacingMm) ? Math.max(0.1, spacingMm) : 2.0;
  const isTight = spacing < tip * 1.2;
  const strokeColor = isTight ? 'var(--danger)' : (accentColor ?? 'var(--accent)');

  const count = spacing <= 1.6 ? 4 : spacing <= 3.5 ? 3 : 2;
  const totalMm = (count - 1) * spacing + tip * 2;
  const pxPerMm = Math.min(36, 176 / Math.max(totalMm, 1.2));
  const stepPx = spacing * pxPerMm;
  const tipR = Math.max(3, Math.min(10, tip * 0.5 * pxPerMm));
  const centers = Array.from({ length: count }, (_, i) => 110 + (i - (count - 1) / 2) * stepPx);
  const dimLeft = centers[0];
  const dimRight = centers[1] ?? centers[0];
  const spacingText = fmt.quantity(spacing, 2, 'mm');
  const tipText = fmt.quantity(tip, 2, 'mm');

  return (
    <div
      data-testid="support-spacing-gauge"
      data-tight={isTight ? 'true' : 'false'}
      className={`flex flex-col gap-1 rounded border px-2 py-1.5 ${className}`}
      style={{
        background: 'var(--surface-1)',
        borderColor: isTight ? 'var(--danger)' : 'var(--border-subtle)',
      }}
    >
      <div className="flex items-center justify-between gap-2 text-[10px]">
        <span className="font-mono tabular-nums font-medium" style={{ color: 'var(--text-strong)' }}>
          {spacingText}
        </span>
        <div className="flex items-center gap-1.5">
          {isTight && (
            <span
              data-testid="spacing-gauge-tight-warning"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[9.5px] font-semibold"
              style={{
                color: 'var(--danger)',
                background: 'color-mix(in srgb, var(--danger), var(--surface-0) 86%)',
              }}
            >
              <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
              <Trans>Tight spacing</Trans>
            </span>
          )}
          <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
            {formatTipLabel(tipText, _)}
          </span>
        </div>
      </div>

      <svg
        viewBox="0 0 220 44"
        className="w-full h-11 select-none"
        role="img"
        aria-label={_(msg`Support tip spacing gauge`)}
      >
        <line x1={12} y1={24} x2={208} y2={24} stroke="var(--border-subtle)" strokeWidth={1.5} strokeDasharray="3 2" />
        <line x1={dimLeft} y1={10} x2={dimRight} y2={10} stroke={strokeColor} strokeWidth={1.25} />
        <line x1={dimLeft} y1={7} x2={dimLeft} y2={13} stroke={strokeColor} strokeWidth={1.25} />
        <line x1={dimRight} y1={7} x2={dimRight} y2={13} stroke={strokeColor} strokeWidth={1.25} />
        {centers.map((cx, idx) => (
          <g key={idx}>
            <polygon
              points={`${(cx - tipR * 0.55).toFixed(1)},24 ${(cx + tipR * 0.55).toFixed(1)},24 ${(cx + tipR * 1.15).toFixed(1)},39 ${(cx - tipR * 1.15).toFixed(1)},39`}
              fill={strokeColor}
              fillOpacity={0.28}
              stroke={strokeColor}
              strokeWidth={1}
            />
            <circle
              cx={cx}
              cy={24}
              r={tipR}
              fill={strokeColor}
              fillOpacity={0.85}
              stroke="var(--surface-0)"
              strokeWidth={1}
            />
          </g>
        ))}
      </svg>
    </div>
  );
};
