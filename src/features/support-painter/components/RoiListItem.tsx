'use client';

import React, { useState } from 'react';
import { Check, Crosshair, Eye, EyeOff, Pencil, RefreshCw, Trash2, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { IconButton, Input, Select } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import type { ColorSlot, ColorSlotIndex, PaintRegion } from '../core/types';
import { getTranslatedSlotName } from './ColorSlotBar';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const formatFallbackRoiName = (shortId: string, translate: TranslateFn) => translate(msg`ROI ${shortId}`);
const formatFacesCount = (countFormatted: string, translate: TranslateFn) => translate(msg`${countFormatted} faces`);
const formatSlotOption = (slotId: number, slotName: string, translate: TranslateFn) => translate(msg`[${slotId}] ${slotName}`);

export interface RoiListItemProps {
  region: PaintRegion;
  slots: readonly ColorSlot[];
  isSelected: boolean;
  isIsolated: boolean;
  onSelect: () => void;
  onRename: (name: string) => void;
  onReassignSlot: (slotId: ColorSlotIndex) => void;
  onFocus: () => void;
  onToggleIsolate: () => void;
  onRegenerate?: () => void;
  onDelete: () => void;
}

export const RoiListItem: React.FC<RoiListItemProps> = ({
  region, slots, isSelected, isIsolated, onSelect, onRename, onReassignSlot, onFocus, onToggleIsolate, onRegenerate, onDelete,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');

  const slot = slots.find((s) => s.id === region.slotId);
  const isBlocker = region.slotId === 0 || Boolean(slot?.isBlocker);
  const displayName = region.name || formatFallbackRoiName(region.id.slice(0, 6), _);

  const commitRename = () => {
    const trimmed = draftName.trim();
    if (trimmed) onRename(trimmed);
    setRenaming(false);
    setDraftName('');
  };

  return (
    <div
      data-testid={`roi-item-${region.id}`}
      className="flex flex-col gap-1.5 rounded-md border p-2 transition-colors"
      style={{
        background: isSelected ? 'var(--surface-2)' : 'var(--surface-0)',
        borderColor: isSelected ? 'var(--accent)' : 'var(--border-subtle)',
      }}
    >
      <div className="flex items-center justify-between gap-1.5">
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
            <button type="button" onClick={onSelect} className="text-left text-[11.5px] font-medium truncate flex-1" style={{ color: 'var(--text-strong)' }}>
              {displayName}
            </button>
          )}
        </div>

        {!renaming && (
          <div className="flex items-center gap-0.5 shrink-0">
            <IconButton variant="ghost" size="xs" aria-label={_(msg`Rename region`)} title={_(msg`Rename region`)} onClick={() => { setDraftName(displayName); setRenaming(true); }}>
              <Pencil className="w-3 h-3" />
            </IconButton>
            <IconButton variant="ghost" size="xs" data-testid={`roi-focus-${region.id}`} aria-label={_(msg`Focus camera on region`)} title={_(msg`Focus camera on region`)} onClick={onFocus}>
              <Crosshair className="w-3 h-3" />
            </IconButton>
            <IconButton variant="ghost" size="xs" data-testid={`roi-isolate-${region.id}`} aria-label={isIsolated ? _(msg`Show all regions`) : _(msg`Isolate region`)} title={isIsolated ? _(msg`Show all regions`) : _(msg`Isolate region`)} onClick={onToggleIsolate}>
              {isIsolated ? <EyeOff className="w-3 h-3" style={{ color: 'var(--accent)' }} /> : <Eye className="w-3 h-3" />}
            </IconButton>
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

      <div className="flex items-center justify-between gap-2 text-[10px]">
        <div className="flex items-center gap-2 font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
          <span>{formatFacesCount(fmt.number(region.faceIds.size), _)}</span>
          {region.surfaceAreaMm2 > 0 && <span>{fmt.quantity(region.surfaceAreaMm2, 1, 'mm2')}</span>}
        </div>
        <Select aria-label={_(msg`Assign region slot`)} value={String(region.slotId)} onChange={(e) => onReassignSlot(Number(e.target.value) as ColorSlotIndex)} className="h-6 w-32 text-[10px]">
          {slots.map((s) => (
            <option key={s.id} value={String(s.id)}>{formatSlotOption(s.id, getTranslatedSlotName(s, _), _)}</option>
          ))}
        </Select>
      </div>
    </div>
  );
};
