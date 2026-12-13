'use client';

import React, { useState } from 'react';
import { Check, Crosshair, Pencil, RefreshCw, ScanEye, Trash2, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { IconButton, Input, Select } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import type { ColorSlot, ColorSlotIndex, PaintRegion } from '../core/types';
import { getTranslatedSlotName } from './ColorSlotBar';
import { painterLitChipStyle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const formatFallbackRoiName = (shortId: string, t: TranslateFn) => t(msg`ROI ${shortId}`);
const formatFacesCount = (countFormatted: string, t: TranslateFn) => t(msg`${countFormatted} faces`);
const formatSlotOption = (slotId: number, slotName: string, t: TranslateFn) => t(msg`[${slotId}] ${slotName}`);
const formatPtsBadge = (countFormatted: string, t: TranslateFn) => t(msg`${countFormatted} pts`);
const formatSupBadge = (countFormatted: string, t: TranslateFn) => t(msg`${countFormatted} sup`);

export interface RoiListItemProps {
  region: PaintRegion;
  slots: readonly ColorSlot[];
  isSelected: boolean;
  isIsolated: boolean;
  candidateCount?: number;
  supportCount?: number;
  onSelect: () => void;
  onRename: (name: string) => void;
  onReassignSlot: (slotId: ColorSlotIndex) => void;
  onFocus: () => void;
  onToggleIsolate: () => void;
  onRegenerate?: () => void;
  onDelete: () => void;
}

export const RoiListItem: React.FC<RoiListItemProps> = ({
  region, slots, isSelected, isIsolated, candidateCount = 0, supportCount = 0,
  onSelect, onRename, onReassignSlot, onFocus, onToggleIsolate, onRegenerate, onDelete,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');

  const slot = slots.find((s) => s.id === region.slotId);
  const isBlocker = region.slotId === 0 || Boolean(slot?.isBlocker);
  const displayName = region.name || formatFallbackRoiName(region.id.slice(0, 6), _);

  const startRename = () => {
    setDraftName(displayName);
    setRenaming(true);
  };

  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed) onRename(trimmed);
    setRenaming(false);
    setDraftName('');
  };

  return (
    <div
      data-testid={`roi-item-${region.id}`}
      className="flex flex-col gap-1 rounded-md border px-2 py-1.5 transition-colors"
      style={{
        background: isSelected ? 'var(--surface-2)' : 'var(--surface-0)',
        borderColor: isSelected ? 'var(--accent)' : 'var(--border-subtle)',
      }}
    >
      <div className="flex items-center justify-between gap-1">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <span
            className="w-2.5 h-2.5 rounded-full shrink-0 border"
            style={{ backgroundColor: slot?.color ?? 'var(--accent)', borderColor: 'var(--border-strong)' }}
          />
          {renaming ? (
            <div className="flex items-center gap-1 flex-1 min-w-0">
              <Input
                aria-label={_(msg`Region name`)}
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setRenaming(false); }}
                className="h-6 flex-1 text-[11px]"
                autoFocus
              />
              <IconButton variant="ghost" size="xs" aria-label={_(msg`Save name`)} onClick={commitRename}>
                <Check className="w-3 h-3" style={{ color: 'var(--success)' }} />
              </IconButton>
              <IconButton variant="ghost" size="xs" aria-label={_(msg`Cancel rename`)} onClick={() => setRenaming(false)}>
                <X className="w-3 h-3" />
              </IconButton>
            </div>
          ) : (
            <button
              type="button"
              onClick={onSelect}
              onDoubleClick={startRename}
              className="text-left text-[11px] font-medium truncate flex-1"
              style={{ color: 'var(--text-strong)' }}
            >
              {displayName}
            </button>
          )}
        </div>

        {!renaming && (
          <div className="flex items-center gap-0.5 shrink-0">
            <IconButton variant="ghost" size="xs" aria-label={_(msg`Rename region`)} title={_(msg`Rename region`)} onClick={startRename}>
              <Pencil className="w-3 h-3" />
            </IconButton>
            <IconButton variant="ghost" size="xs" data-testid={`roi-focus-${region.id}`} aria-label={_(msg`Focus camera on region`)} title={_(msg`Focus camera on region`)} onClick={onFocus}>
              <Crosshair className="w-3 h-3" />
            </IconButton>
            <button
              type="button"
              data-testid={`roi-isolate-${region.id}`}
              aria-pressed={isIsolated}
              aria-label={isIsolated ? _(msg`Exit solo region`) : _(msg`Solo region`)}
              title={isIsolated ? _(msg`Exit solo region`) : _(msg`Solo region`)}
              onClick={onToggleIsolate}
              className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors"
              style={painterLitChipStyle(isIsolated)}
            >
              <ScanEye className="w-3 h-3" />
            </button>
            {!isBlocker && onRegenerate && (
              <IconButton variant="ghost" size="xs" data-testid={`roi-regenerate-${region.id}`} aria-label={_(msg`Regenerate supports for region`)} title={_(msg`Regenerate supports for region`)} onClick={onRegenerate}>
                <RefreshCw className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              </IconButton>
            )}
            <IconButton variant="ghost" size="xs" data-testid={`roi-delete-${region.id}`} aria-label={_(msg`Delete region`)} title={_(msg`Delete region`)} onClick={onDelete}>
              <Trash2 className="w-3 h-3" style={{ color: 'var(--danger)' }} />
            </IconButton>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-1.5 text-[9.5px]">
        <div className="flex items-center gap-1.5 flex-wrap font-mono tabular-nums min-w-0" style={{ color: 'var(--text-muted)' }}>
          <span>{formatFacesCount(fmt.number(region.faceIds.size), _)}</span>
          {region.surfaceAreaMm2 > 0 && <span>{fmt.quantity(region.surfaceAreaMm2, 1, 'mm2')}</span>}
          {candidateCount > 0 && (
            <span data-testid={`roi-candidates-${region.id}`} className="px-1 rounded" style={{ background: 'var(--surface-2)', color: 'var(--accent)' }}>
              {formatPtsBadge(fmt.number(candidateCount), _)}
            </span>
          )}
          {supportCount > 0 && (
            <span data-testid={`roi-supports-${region.id}`} className="px-1 rounded" style={{ background: 'var(--surface-2)', color: 'var(--success)' }}>
              {formatSupBadge(fmt.number(supportCount), _)}
            </span>
          )}
        </div>
        <Select aria-label={_(msg`Assign region slot`)} value={String(region.slotId)} onChange={(e) => onReassignSlot(Number(e.target.value) as ColorSlotIndex)} className="h-5 w-28 text-[9.5px] shrink-0">
          {slots.map((s) => (
            <option key={s.id} value={String(s.id)}>{formatSlotOption(s.id, getTranslatedSlotName(s, _), _)}</option>
          ))}
        </Select>
      </div>
    </div>
  );
};
