'use client';

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowDownUp, Crosshair, ExternalLink, GitMerge, Lock, MoreHorizontal, Pencil, RefreshCw, ScanEye, Search, Trash2, Unlock, X,
} from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getPresetList, subscribeToPresets } from '@/supports/Settings/presets';
import type { SupportPreset } from '@/supports/Settings/types';
import { getSnapshot as getSupportSnapshot, subscribe as subscribeSupports } from '@/supports/state';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import { buildSupportsFromPainter } from '../builder/painterSupportBuilder';
import type {
  ColorSlot, ColorSlotIndex, IsolationState, PaintRegion, SlotPipelineConfig,
} from '../core/types';
import type { SavedPainterPipelinePreset } from '../state/presetLibrary';
import { getRegionMinZ } from '../state/serialization';
import { focusPainterRoiInViewport, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { openRoiManagerModal, useRoiListFocusSeq } from '../viewport/viewportHoverState';
import { AnalysisLayersSection } from './AnalysisLayersSection';
import { getTranslatedSlotName } from './ColorSlotBar';
import { painterLitChipStyle } from './PainterLitToggle';
import { RoiListItem } from './RoiListItem';

type TranslateFn = (descriptor: MessageDescriptor) => string;
type PendingClearAction = 'slot' | 'model' | null;
type ZSortMode = 'default' | 'z-asc' | 'z-desc';
let lastConsumedFocusSeq = 0;

const formatRegionsHeader = (countFormatted: string, t: TranslateFn) => t(msg`Regions (${countFormatted})`);
const formatSelectedCount = (countFormatted: string, t: TranslateFn) => t(msg`${countFormatted} sel`);
const formatClearSlotSubtitle = (slotId: number, slotName: string, t: TranslateFn) =>
  t(msg`Remove all unlocked painted regions and linked supports in Slot ${slotId} (${slotName})?`);
const formatDeleteSelectedLabel = (countFormatted: string, t: TranslateFn) =>
  t(msg`Delete ${countFormatted} selected regions`);

export interface RoiListTabProps {
  currentModelId: string | null;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  savedPresets: readonly SavedPainterPipelinePreset[];
  activeRegionId: string | null;
  selectedRegionIds: readonly string[];
  activeSlotId: ColorSlotIndex;
  isolation: IsolationState;
  onSelectRegion: (
    regionId: string,
    opts?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; orderedIds?: readonly string[] },
  ) => void;
  onRenameRegion: (regionId: string, name: string) => void;
  onToggleLockRegions?: (regionIds: readonly string[], locked: boolean) => void;
  onToggleConsolidateRegions?: (regionIds: readonly string[], enabled: boolean) => void;
  onAssignRegionStack: (regionId: string, optionValue: string) => void;
  onDeleteRegions: (regionIds: readonly string[]) => void;
  onUpdateIsolation: (patch: Partial<IsolationState>) => void;
  onClearSlotPaint: () => void;
  onClearModelPaint: () => void;
}

export const RoiListTab: React.FC<RoiListTabProps> = ({
  currentModelId, regions, slots, slotConfigs, savedPresets, activeRegionId, selectedRegionIds, activeSlotId, isolation,
  onSelectRegion, onRenameRegion, onToggleLockRegions, onToggleConsolidateRegions, onAssignRegionStack, onDeleteRegions,
  onUpdateIsolation, onClearSlotPaint, onClearModelPaint,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const focusSeq = useRoiListFocusSeq();
  const supportState = useSyncExternalStore(subscribeSupports, getSupportSnapshot, getSupportSnapshot);
  const [studioPresets, setStudioPresets] = useState<SupportPreset[]>(() => getPresetList());

  const [zSort, setZSort] = useState<ZSortMode>('default');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(() => focusSeq > lastConsumedFocusSeq);
  const [seenFocusSeq, setSeenFocusSeq] = useState(focusSeq);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingClear, setPendingClear] = useState<PendingClearAction>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => subscribeToPresets(() => setStudioPresets(getPresetList())), []);

  if (focusSeq !== seenFocusSeq) {
    setSeenFocusSeq(focusSeq);
    if (focusSeq > lastConsumedFocusSeq) setSearchOpen(true);
  }

  useEffect(() => {
    if (focusSeq > lastConsumedFocusSeq && searchOpen) {
      lastConsumedFocusSeq = focusSeq;
      searchInputRef.current?.focus();
    }
  }, [focusSeq, searchOpen]);

  const displayedRegions = useMemo(() => {
    const q = searchOpen ? searchQuery.trim().toLowerCase() : '';
    const list = q
      ? regions.filter((r) => r.name.toLowerCase().includes(q) || r.id.toLowerCase().includes(q))
      : [...regions];
    if (zSort === 'z-asc') list.sort((a, b) => getRegionMinZ(a) - getRegionMinZ(b) || a.createdAt - b.createdAt);
    else if (zSort === 'z-desc') list.sort((a, b) => getRegionMinZ(b) - getRegionMinZ(a) || a.createdAt - b.createdAt);
    return list;
  }, [regions, searchOpen, searchQuery, zSort]);

  const orderedIds = useMemo(() => displayedRegions.map((r) => r.id), [displayedRegions]);
  const effectiveSelectedIds = useMemo(() => {
    if (selectedRegionIds.length > 0) return selectedRegionIds;
    return activeRegionId && regions.some((r) => r.id === activeRegionId) ? [activeRegionId] : [];
  }, [activeRegionId, regions, selectedRegionIds]);
  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);

  const primaryRegionId = activeRegionId && selectedSet.has(activeRegionId)
    ? activeRegionId
    : (effectiveSelectedIds[0] ?? null);
  const selectedRegions = useMemo(
    () => regions.filter((r) => selectedSet.has(r.id)),
    [regions, selectedSet],
  );
  const primarySelectedRegion = primaryRegionId ? (regions.find((r) => r.id === primaryRegionId) ?? null) : null;
  const allSelectedLocked = selectedRegions.length > 0 && selectedRegions.every((r) => r.locked);
  const unlockedSelectedIds = useMemo(
    () => selectedRegions.filter((r) => !r.locked).map((r) => r.id),
    [selectedRegions],
  );
  const enforcerSelectedIds = useMemo(() => {
    const blockerSlotIds = new Set<number>([0, ...slots.filter((s) => s.isBlocker).map((s) => s.id)]);
    return effectiveSelectedIds.filter((id) => {
      const reg = regions.find((r) => r.id === id);
      return Boolean(reg && !reg.locked && reg.kind !== 'islands' && !blockerSlotIds.has(reg.slotId));
    });
  }, [effectiveSelectedIds, regions, slots]);
  const allEnforcerSelectedConsolidated = enforcerSelectedIds.length > 0 && enforcerSelectedIds.every((id) => {
    const reg = regions.find((r) => r.id === id);
    return Boolean(reg?.consolidateLeafBranch);
  });

  const isPrimaryIsolated = Boolean(primaryRegionId && isolation.isIsolated && isolation.isolatedRegionId === primaryRegionId);
  const isPrimaryVirtualIslands = primarySelectedRegion?.kind === 'islands';
  const virtualIslandSupportCounts = useMemo(() => {
    const map = new Map<string, number>();
    const islandIds = new Set(regions.filter((r) => r.kind === 'islands').map((r) => r.id));
    if (islandIds.size === 0) return map;
    for (const key of MODEL_ID_COLLECTION_KEYS) {
      if (key === 'roots' || key === 'braces' || key === 'kickstands') continue;
      const collection = supportState[key];
      if (!collection) continue;
      for (const entity of Object.values(collection)) {
        const tagged = entity as { roiId?: string; modelId?: string };
        if (!tagged.roiId || !islandIds.has(tagged.roiId)) continue;
        if (currentModelId && tagged.modelId && tagged.modelId !== currentModelId) continue;
        map.set(tagged.roiId, (map.get(tagged.roiId) ?? 0) + 1);
      }
    }
    return map;
  }, [regions, supportState, currentModelId]);
  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[0];
  const hasUnlockedInActiveSlot = Boolean(
    activeSlot && !activeSlot.locked && regions.some((r) => r.slotId === activeSlotId && !r.locked && r.kind !== 'islands'),
  );
  const hasUnlockedRegions = regions.some((r) => !r.locked);

  const cycleZSort = () => setZSort((cur) => (cur === 'default' ? 'z-asc' : cur === 'z-asc' ? 'z-desc' : 'default'));

  const handleToggleSolo = () => {
    if (!primaryRegionId || isPrimaryVirtualIslands) return;
    if (isPrimaryIsolated) onUpdateIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false });
    else onUpdateIsolation({ isIsolated: true, isolatedRegionId: primaryRegionId, isInverted: false });
  };

  const handleRebuildSelected = () => {
    if (!currentModelId || enforcerSelectedIds.length === 0) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (ctx) buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: enforcerSelectedIds });
  };

  const handleConfirmClear = () => {
    if (pendingClear === 'slot') onClearSlotPaint();
    else if (pendingClear === 'model') onClearModelPaint();
    setPendingClear(null);
  };

  const sortTitle = zSort === 'z-asc'
    ? _(msg`Sorted by Min Z (Low to High)`)
    : zSort === 'z-desc'
      ? _(msg`Sorted by Min Z (High to Low)`)
      : _(msg`Sort by Z`);

  return (
    <div className="flex flex-col gap-1.5" data-testid="roi-list-tab">
      <AnalysisLayersSection currentModelId={currentModelId} />

      <div className="relative flex items-center justify-between gap-1 pt-0.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
            {formatRegionsHeader(fmt.number(regions.length), _)}
          </span>
          {effectiveSelectedIds.length > 1 && (
            <span data-testid="roi-selection-count" className="text-[9.5px] font-mono tabular-nums px-1 rounded" style={{ background: 'var(--surface-2)', color: 'var(--accent)' }}>
              {formatSelectedCount(fmt.number(effectiveSelectedIds.length), _)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="roi-sort-z-btn"
            data-sort={zSort}
            aria-pressed={zSort !== 'default'}
            aria-label={sortTitle}
            title={sortTitle}
            onClick={cycleZSort}
            className="inline-flex items-center gap-0.5 h-5 px-1.5 rounded border text-[9.5px] font-medium transition-colors"
            style={painterLitChipStyle(zSort !== 'default')}
          >
            <ArrowDownUp className="w-2.5 h-2.5" />
            <span>{zSort === 'z-asc' ? <Trans>Z ↑</Trans> : zSort === 'z-desc' ? <Trans>Z ↓</Trans> : <Trans>Z</Trans>}</span>
          </button>
          <button
            type="button"
            data-testid="open-roi-manager-modal-btn"
            aria-label={_(msg`Manage ROIs`)}
            title={_(msg`Manage ROIs`)}
            onClick={() => openRoiManagerModal()}
            className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors"
            style={painterLitChipStyle(false)}
          >
            <ExternalLink className="w-3 h-3" />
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
            <button type="button" data-testid="clear-model-paint-btn" disabled={!hasUnlockedRegions} onClick={() => { setMenuOpen(false); setPendingClear('model'); }} className="flex items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] transition-opacity disabled:opacity-40" style={{ color: 'var(--danger)' }}>
              <Trash2 className="w-3 h-3 shrink-0" /><Trans>Clear Model Paint</Trans>
            </button>
          </div>
        )}
      </div>

      {/* Single shared ROI action toolbar */}
      <div
        data-testid="roi-list-toolbar"
        className="flex items-center justify-between gap-1 rounded-md border px-1.5 py-1"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1">
          <IconButton variant="ghost" size="xs" data-testid="roi-toolbar-rename-btn" disabled={effectiveSelectedIds.length !== 1 || !primaryRegionId || Boolean(primarySelectedRegion?.locked)} aria-label={_(msg`Rename region`)} title={_(msg`Rename region`)} onClick={() => { if (primaryRegionId && !primarySelectedRegion?.locked) setRenamingId(primaryRegionId); }}>
            <Pencil className="w-3 h-3" />
          </IconButton>
          <button
            type="button"
            data-testid="roi-toolbar-lock-btn"
            disabled={effectiveSelectedIds.length === 0}
            aria-pressed={allSelectedLocked}
            aria-label={allSelectedLocked ? _(msg`Unlock selected regions`) : _(msg`Lock selected regions`)}
            title={allSelectedLocked ? _(msg`Unlock selected regions`) : _(msg`Lock selected regions`)}
            onClick={() => onToggleLockRegions?.(effectiveSelectedIds, !allSelectedLocked)}
            className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors disabled:opacity-40"
            style={painterLitChipStyle(allSelectedLocked)}
          >
            {allSelectedLocked ? <Unlock className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
          </button>
          <IconButton variant="ghost" size="xs" data-testid="roi-toolbar-focus-btn" disabled={!primaryRegionId} aria-label={_(msg`Focus camera on region`)} title={_(msg`Focus camera on region`)} onClick={() => { if (primaryRegionId) focusPainterRoiInViewport(primaryRegionId, regions, currentModelId); }}>
            <Crosshair className="w-3 h-3" />
          </IconButton>
          <button
            type="button"
            data-testid="roi-toolbar-solo-btn"
            disabled={!primaryRegionId || isPrimaryVirtualIslands}
            aria-pressed={isPrimaryIsolated}
            aria-label={isPrimaryIsolated ? _(msg`Exit solo region`) : _(msg`Solo region`)}
            title={isPrimaryIsolated ? _(msg`Exit solo region`) : _(msg`Solo region`)}
            onClick={handleToggleSolo}
            className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors disabled:opacity-40"
            style={painterLitChipStyle(isPrimaryIsolated)}
          >
            <ScanEye className="w-3 h-3" />
          </button>
          <button
            type="button"
            data-testid="roi-toolbar-consolidate-btn"
            disabled={enforcerSelectedIds.length === 0}
            aria-pressed={allEnforcerSelectedConsolidated}
            aria-label={_(msg`Toggle Leaf + Branch consolidation for selected regions`)}
            title={_(msg`Toggle Leaf + Branch consolidation for selected regions`)}
            onClick={() => onToggleConsolidateRegions?.(enforcerSelectedIds, !allEnforcerSelectedConsolidated)}
            className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors disabled:opacity-40"
            style={painterLitChipStyle(allEnforcerSelectedConsolidated)}
          >
            <GitMerge className="w-3 h-3" />
          </button>
          <IconButton variant="ghost" size="xs" data-testid="roi-toolbar-rebuild-btn" disabled={!currentModelId || enforcerSelectedIds.length === 0} aria-label={_(msg`Rebuild supports for selected regions`)} title={_(msg`Rebuild supports for selected regions`)} onClick={handleRebuildSelected}>
            <RefreshCw className="w-3 h-3" style={{ color: 'var(--accent)' }} />
          </IconButton>
        </div>

        <button
          type="button"
          data-testid="roi-toolbar-delete-btn"
          disabled={unlockedSelectedIds.length === 0}
          aria-label={unlockedSelectedIds.length > 1 ? formatDeleteSelectedLabel(fmt.number(unlockedSelectedIds.length), _) : _(msg`Delete selected region`)}
          title={unlockedSelectedIds.length > 1 ? formatDeleteSelectedLabel(fmt.number(unlockedSelectedIds.length), _) : _(msg`Delete selected region`)}
          onClick={() => onDeleteRegions(unlockedSelectedIds)}
          className="inline-flex items-center gap-1 h-5 px-1.5 rounded border text-[9.5px] font-medium transition-opacity disabled:opacity-40"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)', color: 'var(--danger)' }}
        >
          <Trash2 className="w-3 h-3" />
          {unlockedSelectedIds.length > 1 && (
            <span className="font-mono tabular-nums">{fmt.number(unlockedSelectedIds.length)}</span>
          )}
        </button>
      </div>

      {searchOpen && (
        <div className="relative flex items-center gap-1">
          <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
          <input ref={searchInputRef} aria-label={_(msg`Search painted regions`)} data-testid="roi-search-input" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={_(msg`Filter regions...`)} className="ui-input h-7 flex-1 pl-7 pr-6 text-[11px]" />
          <IconButton variant="ghost" size="xs" aria-label={_(msg`Close search`)} onClick={() => { setSearchQuery(''); setSearchOpen(false); }}>
            <X className="w-3 h-3" />
          </IconButton>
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

      {displayedRegions.length === 0 ? (
        <div className="rounded-md border border-dashed p-3 text-center text-[11px]" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
          <Trans>No painted regions yet. Paint on the model to create regions.</Trans>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {displayedRegions.map((region) => (
            <RoiListItem
              key={region.id}
              region={region}
              slots={slots}
              slotConfigs={slotConfigs}
              savedPresets={savedPresets}
              studioPresets={studioPresets}
              supportCount={region.kind === 'islands' ? (virtualIslandSupportCounts.get(region.id) ?? region.virtualIslandMeta?.tipCount ?? 0) : undefined}
              isSelected={selectedSet.has(region.id)}
              isIsolated={isolation.isIsolated && isolation.isolatedRegionId === region.id}
              isRenaming={renamingId === region.id}
              onSelect={(e) => onSelectRegion(region.id, { ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, orderedIds })}
              onStartRename={() => { if (!region.locked) setRenamingId(region.id); }}
              onCancelRename={() => setRenamingId(null)}
              onRename={(name) => onRenameRegion(region.id, name)}
              onAssignStack={(optionValue) => onAssignRegionStack(region.id, optionValue)}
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
