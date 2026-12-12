'use client';

import React, { useMemo, useState } from 'react';
import { ExternalLink, Filter, Search } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Input, Select } from '@/components/atoms';
import { buildSupportsFromPainter } from '../builder/painterSupportBuilder';
import type { ColorSlot, ColorSlotIndex, IsolationState, PaintRegion } from '../core/types';
import { focusPainterRoiInViewport, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { getTranslatedSlotName } from './ColorSlotBar';
import { RoiListItem } from './RoiListItem';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatSlotFilterOption(slotId: number, slotName: string, translate: TranslateFn): string {
  return translate(msg`Slot ${slotId}: ${slotName}`);
}

export interface RoiListTabProps {
  currentModelId: string | null;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  activeRegionId: string | null;
  isolation: IsolationState;
  onSelectRegion: (regionId: string) => void;
  onRenameRegion: (regionId: string, name: string) => void;
  onReassignRegionSlot: (regionId: string, slotId: ColorSlotIndex) => void;
  onDeleteRegion: (regionId: string) => void;
  onUpdateIsolation: (patch: Partial<IsolationState>) => void;
  onOpenSatelliteDock?: () => void;
}

export const RoiListTab: React.FC<RoiListTabProps> = ({
  currentModelId,
  regions,
  slots,
  activeRegionId,
  isolation,
  onSelectRegion,
  onRenameRegion,
  onReassignRegionSlot,
  onDeleteRegion,
  onUpdateIsolation,
  onOpenSatelliteDock,
}) => {
  const { _ } = useLingui();
  const [searchQuery, setSearchQuery] = useState('');
  const [slotFilter, setSlotFilter] = useState<string>('all');

  const filteredRegions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return regions.filter((r) => {
      if (slotFilter !== 'all' && String(r.slotId) !== slotFilter) return false;
      if (q && !r.name.toLowerCase().includes(q) && !r.id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [regions, searchQuery, slotFilter]);

  const handleFocus = (regionId: string) => {
    onSelectRegion(regionId);
    focusPainterRoiInViewport(regionId, regions, currentModelId);
  };

  const handleToggleIsolate = (regionId: string) => {
    if (isolation.isIsolated && isolation.isolatedRegionId === regionId) {
      onUpdateIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false });
    } else {
      onUpdateIsolation({ isIsolated: true, isolatedRegionId: regionId, isInverted: false });
    }
  };

  const handleRegenerateRegion = (regionId: string) => {
    if (!currentModelId) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (!ctx) return;
    buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: [regionId] });
  };

  return (
    <div className="flex flex-col gap-2" data-testid="roi-list-tab">
      {/* Search + Slot Filter + Pop-out */}
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1 min-w-0">
          <Search
            className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--text-muted)' }}
          />
          <Input
            aria-label={_(msg`Search painted regions`)}
            data-testid="roi-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={_(msg`Filter regions...`)}
            className="h-7 pl-7 text-[11px]"
          />
        </div>

        {onOpenSatelliteDock && (
          <IconButton
            variant="surface"
            size="xs"
            data-testid="open-satellite-roi-dock-btn"
            aria-label={_(msg`Open Satellite ROI Dock`)}
            title={_(msg`Open Satellite ROI Dock`)}
            onClick={onOpenSatelliteDock}
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </IconButton>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <Filter className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
        <Select
          aria-label={_(msg`Filter by slot`)}
          value={slotFilter}
          onChange={(e) => setSlotFilter(e.target.value)}
          className="h-6 flex-1 text-[10.5px]"
        >
          <option value="all">{_(msg`All Slots`)}</option>
          {slots.map((slot) => (
            <option key={slot.id} value={String(slot.id)}>
              {formatSlotFilterOption(slot.id, getTranslatedSlotName(slot, _), _)}
            </option>
          ))}
        </Select>
      </div>

      {/* Isolation Banner */}
      {isolation.isIsolated && (
        <div
          className="flex items-center justify-between gap-2 px-2 py-1 rounded border text-[10.5px]"
          style={{ background: 'var(--surface-2)', borderColor: 'var(--accent)' }}
        >
          <span style={{ color: 'var(--text-strong)' }}>
            {isolation.isInverted ? <Trans>Inverted Isolation</Trans> : <Trans>Region Isolated</Trans>}
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="secondary"
              size="xs"
              onClick={() => onUpdateIsolation({ isInverted: !isolation.isInverted })}
            >
              <Trans>Invert</Trans>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => onUpdateIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false })}
            >
              <Trans>Show All</Trans>
            </Button>
          </div>
        </div>
      )}

      {/* Region List */}
      {filteredRegions.length === 0 ? (
        <div
          className="rounded-md border border-dashed p-3 text-center text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <Trans>No painted regions yet. Paint on the model to create regions.</Trans>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {filteredRegions.map((region) => (
            <RoiListItem
              key={region.id}
              region={region}
              slots={slots}
              isSelected={region.id === activeRegionId}
              isIsolated={isolation.isIsolated && isolation.isolatedRegionId === region.id}
              onSelect={() => onSelectRegion(region.id)}
              onRename={(name) => onRenameRegion(region.id, name)}
              onReassignSlot={(slotId) => onReassignRegionSlot(region.id, slotId)}
              onFocus={() => handleFocus(region.id)}
              onToggleIsolate={() => handleToggleIsolate(region.id)}
              onRegenerate={() => handleRegenerateRegion(region.id)}
              onDelete={() => onDeleteRegion(region.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
};
