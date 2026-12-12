'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Filter, Layers, Search, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Card, CardHeader, IconButton, Input, Select } from '@/components/atoms';
import { buildSupportsFromPainter } from '../builder/painterSupportBuilder';
import { useSupportPainterStore } from '../state/store';
import { focusPainterRoiInViewport, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { getTranslatedSlotName } from './ColorSlotBar';
import { RoiListItem } from './RoiListItem';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatSlotFilterLabel(slotId: number, slotName: string, translate: TranslateFn): string {
  return translate(msg`Slot ${slotId}: ${slotName}`);
}

export interface AdaptiveROIDockProps {
  isOpen: boolean;
  onClose: () => void;
  parentAnchorRef?: React.RefObject<HTMLDivElement | null>;
}

export const AdaptiveROIDock: React.FC<AdaptiveROIDockProps> = ({
  isOpen,
  onClose,
  parentAnchorRef,
}) => {
  const { _ } = useLingui();
  const isActive = useSupportPainterStore((s) => s.isActive);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const regions = useSupportPainterStore((s) => s.regions);
  const slots = useSupportPainterStore((s) => s.slots);
  const activeRegionId = useSupportPainterStore((s) => s.activeRegionId);
  const isolation = useSupportPainterStore((s) => s.isolation);

  const setActiveRegionId = useSupportPainterStore((s) => s.setActiveRegionId);
  const updateRegion = useSupportPainterStore((s) => s.updateRegion);
  const reassignRegionSlot = useSupportPainterStore((s) => s.reassignRegionSlot);
  const removeRegionWithSupports = useSupportPainterStore((s) => s.removeRegionWithSupports);
  const setIsolation = useSupportPainterStore((s) => s.setIsolation);

  const [searchQuery, setSearchQuery] = useState('');
  const [slotFilter, setSlotFilter] = useState('all');
  const [dockSide, setDockSide] = useState<'left' | 'right' | 'bottom'>('left');

  useEffect(() => {
    if (!isOpen || !parentAnchorRef?.current) return;
    const rect = parentAnchorRef.current.getBoundingClientRect();
    const viewportW = window.innerWidth;
    if (rect.left >= 330) setDockSide('left');
    else if (viewportW - rect.right >= 330) setDockSide('right');
    else setDockSide('bottom');
  }, [isOpen, parentAnchorRef]);

  const filteredRegions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return regions.filter((r) => {
      if (slotFilter !== 'all' && String(r.slotId) !== slotFilter) return false;
      if (q && !r.name.toLowerCase().includes(q) && !r.id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [regions, searchQuery, slotFilter]);

  if (!isActive || !isOpen) return null;

  const positionClass =
    dockSide === 'left'
      ? 'top-16 right-[344px] bottom-16'
      : dockSide === 'right'
        ? 'top-16 right-4 bottom-16'
        : 'bottom-20 right-4 max-h-96';

  return (
    <div
      data-testid="adaptive-roi-dock"
      className={`fixed z-30 pointer-events-auto select-none w-80 ${positionClass}`}
    >
      <Card
        className="flex flex-col h-full max-h-full overflow-hidden shadow-2xl"
        style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)' }}
      >
        <CardHeader
          className="border-b"
          left={(
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <h3
                className="text-xs font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-strong)' }}
              >
                <Trans>ROI Manager</Trans>
              </h3>
            </div>
          )}
          right={(
            <IconButton
              variant="ghost"
              size="xs"
              aria-label={_(msg`Close ROI Manager`)}
              onClick={onClose}
            >
              <X className="w-3.5 h-3.5" />
            </IconButton>
          )}
        />

        <div
          className="flex flex-col gap-1.5 p-2 border-b"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
        >
          <div className="relative">
            <Search
              className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--text-muted)' }}
            />
            <Input
              aria-label={_(msg`Search regions`)}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={_(msg`Search regions...`)}
              className="h-7 pl-7 text-[11px]"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <Filter className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <Select
              aria-label={_(msg`Filter regions by slot`)}
              value={slotFilter}
              onChange={(e) => setSlotFilter(e.target.value)}
              className="h-6 flex-1 text-[10.5px]"
            >
              <option value="all">{_(msg`All Slots`)}</option>
              {slots.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {formatSlotFilterLabel(s.id, getTranslatedSlotName(s, _), _)}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto custom-scrollbar p-2 flex flex-col gap-1.5">
          {filteredRegions.length === 0 ? (
            <div className="text-center py-6 text-xs" style={{ color: 'var(--text-muted)' }}>
              <Trans>No matching painted regions.</Trans>
            </div>
          ) : (
            filteredRegions.map((region) => (
              <RoiListItem
                key={region.id}
                region={region}
                slots={slots}
                isSelected={region.id === activeRegionId}
                isIsolated={isolation.isIsolated && isolation.isolatedRegionId === region.id}
                onSelect={() => setActiveRegionId(region.id)}
                onRename={(name) => updateRegion(region.id, { name })}
                onReassignSlot={(slotId) => reassignRegionSlot(region.id, slotId)}
                onFocus={() => {
                  setActiveRegionId(region.id);
                  focusPainterRoiInViewport(region.id, regions, currentModelId);
                }}
                onToggleIsolate={() => {
                  const same = isolation.isIsolated && isolation.isolatedRegionId === region.id;
                  setIsolation({
                    isIsolated: !same,
                    isolatedRegionId: same ? null : region.id,
                    isInverted: false,
                  });
                }}
                onRegenerate={() => {
                  if (!currentModelId) return;
                  const ctx = getPainterViewportContext(currentModelId);
                  if (ctx) buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: [region.id] });
                }}
                onDelete={() => removeRegionWithSupports(region.id)}
              />
            ))
          )}
        </div>
      </Card>
    </div>
  );
};
