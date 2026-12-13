'use client';

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Filter, MoreHorizontal, Search, Trash2 } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Select } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getSnapshot as getSupportSnapshot, subscribe as subscribeSupports } from '@/supports/state';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import { buildSupportsFromPainter } from '../builder/painterSupportBuilder';
import type { ColorSlot, ColorSlotIndex, IsolationState, PaintRegion, PipelineExecutionResult } from '../core/types';
import { focusPainterRoiInViewport, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { useRoiListFocusSeq } from '../viewport/viewportHoverState';
import { AnalysisLayersSection } from './AnalysisLayersSection';
import { getTranslatedSlotName } from './ColorSlotBar';
import { painterLitChipStyle } from './PainterLitToggle';
import { RoiListItem } from './RoiListItem';

type TranslateFn = (descriptor: MessageDescriptor) => string;
type PendingClearAction = 'slot' | 'model' | null;
let lastConsumedFocusSeq = 0;

const formatSlotFilterOption = (slotId: number, slotName: string, t: TranslateFn) => t(msg`Slot ${slotId}: ${slotName}`);
const formatRegionsHeader = (countFormatted: string, t: TranslateFn) => t(msg`Regions (${countFormatted})`);
const formatClearSlotSubtitle = (slotId: number, slotName: string, t: TranslateFn) =>
  t(msg`Remove all unlocked painted regions and linked supports in Slot ${slotId} (${slotName})?`);

export interface RoiListTabProps {
  currentModelId: string | null;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  activeRegionId: string | null;
  activeSlotId: ColorSlotIndex;
  isolation: IsolationState;
  lastPipelineResult: PipelineExecutionResult | null;
  onSelectRegion: (regionId: string) => void;
  onRenameRegion: (regionId: string, name: string) => void;
  onReassignRegionSlot: (regionId: string, slotId: ColorSlotIndex) => void;
  onDeleteRegion: (regionId: string) => void;
  onUpdateIsolation: (patch: Partial<IsolationState>) => void;
  onClearSlotPaint: () => void;
  onClearModelPaint: () => void;
}

export const RoiListTab: React.FC<RoiListTabProps> = ({
  currentModelId, regions, slots, activeRegionId, activeSlotId, isolation, lastPipelineResult,
  onSelectRegion, onRenameRegion, onReassignRegionSlot, onDeleteRegion, onUpdateIsolation,
  onClearSlotPaint, onClearModelPaint,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const focusSeq = useRoiListFocusSeq();
  const supportState = useSyncExternalStore(subscribeSupports, getSupportSnapshot, getSupportSnapshot);

  const [searchQuery, setSearchQuery] = useState('');
  const [slotFilter, setSlotFilter] = useState<string>('all');
  const [filterOpen, setFilterOpen] = useState(() => focusSeq > lastConsumedFocusSeq);
  const [seenFocusSeq, setSeenFocusSeq] = useState(focusSeq);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingClear, setPendingClear] = useState<PendingClearAction>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  if (focusSeq !== seenFocusSeq) {
    setSeenFocusSeq(focusSeq);
    if (focusSeq > lastConsumedFocusSeq) setFilterOpen(true);
  }

  const showFilters = regions.length >= 6 || filterOpen;

  useEffect(() => {
    if (focusSeq > lastConsumedFocusSeq && showFilters) {
      lastConsumedFocusSeq = focusSeq;
      searchInputRef.current?.focus();
    }
  }, [focusSeq, showFilters]);

  const candidateCountByRoi = useMemo(() => {
    const map = new Map<string, number>();
    if (!lastPipelineResult) return map;
    for (const c of lastPipelineResult.acceptedCandidates) {
      if (c.regionId) map.set(c.regionId, (map.get(c.regionId) ?? 0) + 1);
    }
    return map;
  }, [lastPipelineResult]);

  const supportCountByRoi = useMemo(() => {
    const map = new Map<string, number>();
    for (const key of MODEL_ID_COLLECTION_KEYS) {
      if (key === 'roots' || key === 'braces') continue;
      const collection = supportState[key];
      if (!collection) continue;
      for (const entity of Object.values(collection)) {
        const tagged = entity as { roiId?: string; modelId?: string };
        if (!tagged.roiId) continue;
        if (currentModelId && tagged.modelId && tagged.modelId !== currentModelId) continue;
        map.set(tagged.roiId, (map.get(tagged.roiId) ?? 0) + 1);
      }
    }
    return map;
  }, [supportState, currentModelId]);

  const filteredRegions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return regions.filter((r) => {
      if (slotFilter !== 'all' && String(r.slotId) !== slotFilter) return false;
      if (q && !r.name.toLowerCase().includes(q) && !r.id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [regions, searchQuery, slotFilter]);

  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[0];
  const hasUnlockedInActiveSlot = Boolean(
    activeSlot && !activeSlot.locked && regions.some((r) => r.slotId === activeSlotId && !r.locked),
  );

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
    if (ctx) buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: [regionId] });
  };

  const handleConfirmClear = () => {
    if (pendingClear === 'slot') onClearSlotPaint();
    else if (pendingClear === 'model') onClearModelPaint();
    setPendingClear(null);
  };

  return (
    <div className="flex flex-col gap-2" data-testid="roi-list-tab">
      <AnalysisLayersSection currentModelId={currentModelId} />

      <div className="relative flex items-center justify-between gap-1.5 pt-0.5">
        <span className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
          {formatRegionsHeader(fmt.number(regions.length), _)}
        </span>
        <div className="flex items-center gap-1">
          <button type="button" data-testid="roi-filter-toggle-btn" aria-pressed={showFilters} aria-label={_(msg`Filter painted regions`)} title={_(msg`Filter painted regions`)} onClick={() => setFilterOpen((v) => !v)} className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors" style={painterLitChipStyle(showFilters)}>
            <Filter className="w-3 h-3" />
          </button>
          <IconButton variant="ghost" size="xs" data-testid="roi-actions-menu-btn" aria-expanded={menuOpen} aria-label={_(msg`Region actions`)} title={_(msg`Region actions`)} onClick={() => setMenuOpen((v) => !v)}>
            <MoreHorizontal className="w-3.5 h-3.5" />
          </IconButton>
        </div>

        {menuOpen && (
          <div data-testid="roi-actions-menu" className="absolute right-0 top-full mt-1 z-20 min-w-[168px] flex flex-col gap-0.5 rounded-md border p-1 shadow-lg" style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)' }}>
            <button type="button" data-testid="clear-slot-paint-btn" disabled={!hasUnlockedInActiveSlot} onClick={() => { setMenuOpen(false); setPendingClear('slot'); }} className="flex items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] transition-opacity disabled:opacity-40" style={{ color: 'var(--danger)' }}>
              <Trash2 className="w-3 h-3 shrink-0" /><Trans>Clear Slot Paint</Trans>
            </button>
            <button type="button" data-testid="clear-model-paint-btn" disabled={regions.length === 0} onClick={() => { setMenuOpen(false); setPendingClear('model'); }} className="flex items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] transition-opacity disabled:opacity-40" style={{ color: 'var(--danger)' }}>
              <Trash2 className="w-3 h-3 shrink-0" /><Trans>Clear Model Paint</Trans>
            </button>
          </div>
        )}
      </div>

      {showFilters && (
        <div className="flex flex-col gap-1.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
            <input ref={searchInputRef} aria-label={_(msg`Search painted regions`)} data-testid="roi-search-input" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={_(msg`Filter regions...`)} className="ui-input h-7 w-full pl-7 text-[11px]" />
          </div>
          <Select aria-label={_(msg`Filter by slot`)} value={slotFilter} onChange={(e) => setSlotFilter(e.target.value)} className="h-6 w-full text-[10.5px]">
            <option value="all">{_(msg`All Slots`)}</option>
            {slots.map((slot) => (
              <option key={slot.id} value={String(slot.id)}>{formatSlotFilterOption(slot.id, getTranslatedSlotName(slot, _), _)}</option>
            ))}
          </Select>
        </div>
      )}

      {isolation.isIsolated && (
        <div className="flex items-center justify-between gap-2 px-2 py-1 rounded border text-[10.5px]" style={{ background: 'var(--surface-2)', borderColor: 'var(--accent)' }}>
          <span style={{ color: 'var(--text-strong)' }}>{isolation.isInverted ? <Trans>Inverted Isolation</Trans> : <Trans>Region Isolated</Trans>}</span>
          <div className="flex items-center gap-1">
            <button type="button" aria-pressed={isolation.isInverted} onClick={() => onUpdateIsolation({ isInverted: !isolation.isInverted })} className="h-5 px-1.5 rounded border text-[10px] font-medium transition-colors" style={painterLitChipStyle(isolation.isInverted)}><Trans>Invert</Trans></button>
            <Button variant="secondary" size="xs" onClick={() => onUpdateIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false })}><Trans>Show All</Trans></Button>
          </div>
        </div>
      )}

      {filteredRegions.length === 0 ? (
        <div className="rounded-md border border-dashed p-3 text-center text-[11px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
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
              candidateCount={candidateCountByRoi.get(region.id) ?? 0}
              supportCount={supportCountByRoi.get(region.id) ?? 0}
              onSelect={() => onSelectRegion(region.id)}
              onRename={(name) => onRenameRegion(region.id, name)}
              onReassignSlot={(slotId) => onReassignRegionSlot(region.id, slotId)}
              onFocus={() => { onSelectRegion(region.id); focusPainterRoiInViewport(region.id, regions, currentModelId); }}
              onToggleIsolate={() => handleToggleIsolate(region.id)}
              onRegenerate={() => handleRegenerateRegion(region.id)}
              onDelete={() => onDeleteRegion(region.id)}
            />
          ))}
        </div>
      )}

      <StructuredDialogModal
        open={pendingClear !== null}
        zIndexClassName="z-[70]"
        iconTone="danger"
        icon={<Trash2 className="w-4 h-4" />}
        ariaLabel={pendingClear === 'slot' ? _(msg`Confirm Clear Slot Paint`) : _(msg`Confirm Clear Model Paint`)}
        title={pendingClear === 'slot' ? <Trans>Clear Slot Paint</Trans> : <Trans>Clear Model Paint</Trans>}
        subtitle={pendingClear === 'slot' && activeSlot ? formatClearSlotSubtitle(activeSlot.id, getTranslatedSlotName(activeSlot, _), _) : _(msg`Remove all painted regions and their linked supports on this model?`)}
        onClose={() => setPendingClear(null)}
        actions={(
          <>
            <Button variant="secondary" size="sm" onClick={() => setPendingClear(null)}><Trans>Cancel</Trans></Button>
            <Button variant="danger" size="sm" data-testid="confirm-clear-paint-btn" onClick={handleConfirmClear}>
              {pendingClear === 'slot' ? <Trans>Clear Slot</Trans> : <Trans>Clear All</Trans>}
            </Button>
          </>
        )}
      />
    </div>
  );
};
