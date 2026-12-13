'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Check, Crosshair, Eye, GitMerge, Layers, Lock, Pencil, ScanEye, Search, Trash2, Unlock, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Input } from '@/components/atoms';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getPresetList, subscribeToPresets } from '@/supports/Settings/presets';
import type { SupportPreset } from '@/supports/Settings/types';
import { getSnapshot as getSupportSnapshot, subscribe as subscribeSupports } from '@/supports/state';
import { buildSupportsFromPainter, previewSupportsFromPainter } from '../builder/painterSupportBuilder';
import type { PipelineExecutionResult } from '../core/types';
import {
  buildRoiStackDropdownOptions, getRegionStackOptionValue, resolveEffectiveRegionSlotConfig,
} from '../state/roiStackOptions';
import { getRegionMinZ } from '../state/serialization';
import { useSupportPainterStore } from '../state/store';
import { focusPainterRoiInViewport, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { assignRegionsStackAndSync } from '../viewport/strokeHistorySession';
import {
  closeRoiManagerModal, isModelDirtySinceBuild, setModalPeeking, useRoiManagerModalOpen,
} from '../viewport/viewportHoverState';
import { getTranslatedSlotName } from './ColorSlotBar';
import { painterLitChipStyle } from './PainterLitToggle';
import {
  RoiConsolidationBar, countSupportsByRoi, filterAndSortRoiRegions, type RoiSortKey,
} from './RoiConsolidationBar';
import { formatIslandsBadge, formatStackSummaryTooltip, resolveSizeLabel } from './RoiListItem';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const formatSlotFilterOption = (id: number, name: string, t: TranslateFn) => t(msg`Slot ${id}: ${name}`);
const formatCountSummary = (shown: string, total: string, selected: string, t: TranslateFn) =>
  t(msg`Showing ${shown} of ${total} regions · ${selected} selected`);
const formatDeleteSelectedBtn = (count: string, t: TranslateFn) => t(msg`Delete Selected (${count})`);
const formatDeleteFilteredBtn = (count: string, t: TranslateFn) => t(msg`Delete Filtered (${count})`);

export const RoiManagerModal: React.FC = () => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const open = useRoiManagerModalOpen();

  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const regions = useSupportPainterStore((s) => s.regions);
  const slots = useSupportPainterStore((s) => s.slots);
  const slotConfigs = useSupportPainterStore((s) => s.slotConfigs);
  const savedPresets = useSupportPainterStore((s) => s.savedPresets);
  const activeRegionId = useSupportPainterStore((s) => s.activeRegionId);
  const selectedRegionIds = useSupportPainterStore((s) => s.selectedRegionIds);
  const isolation = useSupportPainterStore((s) => s.isolation);
  const lastPipelineResult = useSupportPainterStore((s) => s.lastPipelineResult);
  const consolidateOntoLockedRois = useSupportPainterStore((s) => s.consolidateOntoLockedRois);
  const globalLeafBranchConsolidation = useSupportPainterStore((s) => s.globalLeafBranchConsolidation);
  const selectRegion = useSupportPainterStore((s) => s.selectRegion);
  const setSelectedRegionIds = useSupportPainterStore((s) => s.setSelectedRegionIds);
  const updateRegion = useSupportPainterStore((s) => s.updateRegion);
  const setRegionsLocked = useSupportPainterStore((s) => s.setRegionsLocked);
  const setRegionsConsolidate = useSupportPainterStore((s) => s.setRegionsConsolidate);
  const setConsolidationSettings = useSupportPainterStore((s) => s.setConsolidationSettings);
  const removeRegionsWithSupports = useSupportPainterStore((s) => s.removeRegionsWithSupports);
  const setIsolation = useSupportPainterStore((s) => s.setIsolation);
  const supportState = useSyncExternalStore(subscribeSupports, getSupportSnapshot, getSupportSnapshot);
  const [studioPresets, setStudioPresets] = useState<SupportPreset[]>(() => getPresetList());
  const [searchQuery, setSearchQuery] = useState('');
  const [slotFilter, setSlotFilter] = useState('all');
  const [sortKey, setSortKey] = useState<RoiSortKey>('created');
  const [isPeeking, setIsPeeking] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const peekSnapRef = useRef<{ prevPipelineResult: PipelineExecutionResult | null; prevShowPreview: boolean; ranPeekPreview: boolean } | null>(null);
  const restorePeekPreview = useCallback(() => {
    const snap = peekSnapRef.current;
    peekSnapRef.current = null;
    if (snap?.ranPeekPreview && !snap.prevShowPreview) {
      const s = useSupportPainterStore.getState();
      s.setPipelineResult(snap.prevPipelineResult, currentModelId ?? undefined);
      s.setShowCandidatePreview(false);
    }
  }, [currentModelId]);
  useEffect(() => subscribeToPresets(() => setStudioPresets(getPresetList())), []);
  useEffect(() => {
    if (!isPeeking) return;
    const stop = () => { setIsPeeking(false); setModalPeeking(false); restorePeekPreview(); };
    const events = ['pointerup', 'pointercancel', 'blur'] as const;
    events.forEach((ev) => window.addEventListener(ev, stop));
    return () => { events.forEach((ev) => window.removeEventListener(ev, stop)); setModalPeeking(false); restorePeekPreview(); };
  }, [isPeeking, restorePeekPreview]);

  const handleClose = () => { setIsPeeking(false); setModalPeeking(false); restorePeekPreview(); setRenamingId(null); closeRoiManagerModal(); };
  useEscapeToClose(open, handleClose);

  const candidateCountByRoi = useMemo(() => {
    const map = new Map<string, number>();
    if (!lastPipelineResult) return map;
    for (const c of lastPipelineResult.acceptedCandidates) {
      if (c.regionId) map.set(c.regionId, (map.get(c.regionId) ?? 0) + 1);
    }
    return map;
  }, [lastPipelineResult]);

  const supportCountByRoi = useMemo(
    () => countSupportsByRoi(supportState, currentModelId),
    [supportState, currentModelId],
  );

  const slotNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const slot of slots) map.set(slot.id, getTranslatedSlotName(slot, _));
    return map;
  }, [slots, _]);

  const filteredRegions = useMemo(
    () => filterAndSortRoiRegions(regions, searchQuery, slotFilter, slotNameById, sortKey),
    [regions, searchQuery, slotFilter, slotNameById, sortKey],
  );

  const orderedIds = useMemo(() => filteredRegions.map((r) => r.id), [filteredRegions]);
  const selectedSet = useMemo(() => new Set(selectedRegionIds), [selectedRegionIds]);
  const primaryRegionId = activeRegionId && selectedSet.has(activeRegionId)
    ? activeRegionId
    : (selectedRegionIds[0] ?? null);
  const selectedRegions = useMemo(
    () => regions.filter((r) => selectedSet.has(r.id)),
    [regions, selectedSet],
  );
  const primarySelectedRegion = primaryRegionId ? (regions.find((r) => r.id === primaryRegionId) ?? null) : null;
  const allSelectedLocked = selectedRegions.length > 0 && selectedRegions.every((r) => r.locked);
  const allRegionsLocked = regions.length > 0 && regions.every((r) => r.locked);
  const unlockedSelectedIds = useMemo(() => selectedRegions.filter((r) => !r.locked).map((r) => r.id), [selectedRegions]);
  const unlockedReassignableIds = useMemo(
    () => selectedRegions.filter((r) => !r.locked && r.kind !== 'islands').map((r) => r.id),
    [selectedRegions],
  );
  const enforcerSelectedIds = useMemo(() => {
    const blockerIds = new Set<number>([0, ...slots.filter((s) => s.isBlocker).map((s) => s.id)]);
    return selectedRegions.filter((r) => !r.locked && r.kind !== 'islands' && !blockerIds.has(r.slotId)).map((r) => r.id);
  }, [selectedRegions, slots]);
  const allSelectedConsolidated = enforcerSelectedIds.length > 0 && enforcerSelectedIds.every((id) => Boolean(regions.find((r) => r.id === id)?.consolidateLeafBranch));
  const unlockedFilteredIds = useMemo(() => filteredRegions.filter((r) => !r.locked).map((r) => r.id), [filteredRegions]);
  const isPrimaryIsolated = Boolean(primaryRegionId && isolation.isIsolated && isolation.isolatedRegionId === primaryRegionId);
  const isPrimaryVirtualIslands = primarySelectedRegion?.kind === 'islands';
  const bulkStackOptions = useMemo(
    () => buildRoiStackDropdownOptions(slots, slotConfigs, savedPresets, undefined, _),
    [slots, slotConfigs, savedPresets, _],
  );

  if (!open || typeof document === 'undefined') return null;

  const commitRename = (id: string) => {
    const trimmed = draftName.trim();
    if (trimmed) updateRegion(id, { name: trimmed });
    setRenamingId(null);
    setDraftName('');
  };

  const handleToggleSolo = () => {
    if (!primaryRegionId || isPrimaryVirtualIslands) return;
    if (isPrimaryIsolated) setIsolation({ isIsolated: false, isolatedRegionId: null, isInverted: false });
    else setIsolation({ isIsolated: true, isolatedRegionId: primaryRegionId, isInverted: false });
  };

  const handleAssignStack = (regionIds: readonly string[], optionValue: string) => {
    if (!optionValue || regionIds.length === 0) return;
    const mesh = currentModelId ? (getPainterViewportContext(currentModelId)?.mesh ?? null) : null;
    assignRegionsStackAndSync(currentModelId, regionIds, optionValue, mesh);
  };

  const handleToggleSelectedConsolidate = () => {
    if (enforcerSelectedIds.length === 0) return;
    setRegionsConsolidate(enforcerSelectedIds, !allSelectedConsolidated);
    if (useSupportPainterStore.getState().instantMode && currentModelId) {
      const ctx = getPainterViewportContext(currentModelId);
      if (ctx) buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: enforcerSelectedIds });
    }
  };

  const handleStartPeek = (e: React.PointerEvent) => {
    e.preventDefault();
    setIsPeeking(true);
    setModalPeeking(true);
    const s = useSupportPainterStore.getState();
    const ctx = currentModelId ? getPainterViewportContext(currentModelId) : null;
    const needsPreview = Boolean(currentModelId && ctx && (!s.showCandidatePreview || !s.lastPipelineResult || isModelDirtySinceBuild(currentModelId)));
    peekSnapRef.current = { prevPipelineResult: s.lastPipelineResult, prevShowPreview: s.showCandidatePreview, ranPeekPreview: needsPreview };
    if (needsPreview && currentModelId && ctx) {
      previewSupportsFromPainter(currentModelId, ctx.mesh);
    }
  };

  return createPortal(
    <div
      data-testid="roi-manager-modal"
      data-peeking={isPeeking ? 'true' : 'false'}
      role="dialog"
      aria-modal="true"
      aria-label={_(msg`Painted ROI Manager`)}
      className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/60 backdrop-blur-sm p-5 ui-modal-backdrop-enter transition-opacity"
      style={isPeeking ? { opacity: 0.08, pointerEvents: 'none' } : undefined}
      onMouseDown={(e) => { if (e.target === e.currentTarget) handleClose(); }}
    >
      <div
        className="w-full max-w-[66rem] h-full max-h-[86vh] self-center flex flex-col rounded-2xl shadow-2xl border overflow-hidden ui-modal-panel-enter"
        style={{ background: 'var(--surface-0)', borderColor: 'var(--border-strong)' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border" style={{ borderColor: 'var(--border-subtle)', background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent), var(--surface-1) 84%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%))' }}>
              <Layers className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}><Trans>Painted ROI Manager</Trans></h2>
              <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                {formatCountSummary(fmt.number(filteredRegions.length), fmt.number(regions.length), fmt.number(selectedRegionIds.length), _)}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="secondary" size="xs" data-testid="roi-manager-hold-peek-btn" title={_(msg`Hold to peek at 3D viewport`)} onPointerDown={handleStartPeek} className="gap-1.5">
              <Eye className="w-3.5 h-3.5" /><Trans>Hold to Peek</Trans>
            </Button>
            <IconButton variant="surface" size="sm" aria-label={_(msg`Close`)} onClick={handleClose}><X className="w-4 h-4" /></IconButton>
          </div>
        </div>

        {/* Filter & Sort Controls */}
        <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 border-b" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}>
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
            <input
              data-testid="roi-manager-search-input"
              aria-label={_(msg`Search painted regions`)}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={_(msg`Search by ROI or stack name...`)}
              className="ui-input h-7 w-full pl-8 text-xs"
            />
          </div>
          <select data-testid="roi-manager-slot-filter" aria-label={_(msg`Filter by slot`)} value={slotFilter} onChange={(e) => setSlotFilter(e.target.value)} className="ui-select h-7 w-44 text-xs">
            <option value="all">{_(msg`All Slots`)}</option>
            {slots.map((slot) => (
              <option key={slot.id} value={String(slot.id)}>{formatSlotFilterOption(slot.id, getTranslatedSlotName(slot, _), _)}</option>
            ))}
          </select>
          <select data-testid="roi-manager-sort-select" aria-label={_(msg`Sort regions`)} value={sortKey} onChange={(e) => setSortKey(e.target.value as RoiSortKey)} className="ui-select h-7 w-44 text-xs">
            <option value="created">{_(msg`Sort: Created`)}</option>
            <option value="z-asc">{_(msg`Min Z (Low→High)`)}</option>
            <option value="z-desc">{_(msg`Min Z (High→Low)`)}</option>
            <option value="area-desc">{_(msg`Sort: Area`)}</option>
            <option value="tris-desc">{_(msg`Sort: Triangles`)}</option>
            <option value="name-asc">{_(msg`Sort: Name`)}</option>
          </select>
        </div>

        {/* Selection-set & Bulk Action Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)' }}>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="secondary" size="xs" data-testid="roi-select-all-btn" disabled={filteredRegions.length === 0} onClick={() => setSelectedRegionIds(orderedIds)}><Trans>Select All</Trans></Button>
            <Button variant="secondary" size="xs" data-testid="roi-select-invert-btn" disabled={filteredRegions.length === 0} onClick={() => setSelectedRegionIds(orderedIds.filter((id) => !selectedSet.has(id)))}><Trans>Invert</Trans></Button>
            <Button variant="secondary" size="xs" data-testid="roi-select-clear-btn" disabled={selectedRegionIds.length === 0} onClick={() => setSelectedRegionIds([])}><Trans>Clear</Trans></Button>
            <span className="h-4 w-px mx-0.5" style={{ background: 'var(--border-subtle)' }} />
            <IconButton variant="ghost" size="xs" data-testid="roi-modal-rename-btn" disabled={selectedRegionIds.length !== 1 || !primaryRegionId || Boolean(primarySelectedRegion?.locked)} aria-label={_(msg`Rename region`)} title={_(msg`Rename region`)} onClick={() => { const reg = regions.find((r) => r.id === primaryRegionId); if (reg && !reg.locked) { setRenamingId(reg.id); setDraftName(reg.name); } }}>
              <Pencil className="w-3.5 h-3.5" />
            </IconButton>
            <button
              type="button"
              data-testid="roi-modal-lock-btn"
              disabled={selectedRegionIds.length === 0}
              aria-pressed={allSelectedLocked}
              aria-label={allSelectedLocked ? _(msg`Unlock selected regions`) : _(msg`Lock selected regions`)}
              title={allSelectedLocked ? _(msg`Unlock selected regions`) : _(msg`Lock selected regions`)}
              onClick={() => setRegionsLocked(selectedRegionIds, !allSelectedLocked)}
              className="inline-flex items-center justify-center h-6 w-6 rounded border transition-colors disabled:opacity-40"
              style={painterLitChipStyle(allSelectedLocked)}
            >
              {allSelectedLocked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              data-testid="roi-modal-lock-all-btn"
              disabled={regions.length === 0}
              aria-pressed={allRegionsLocked}
              aria-label={allRegionsLocked ? _(msg`Unlock all regions`) : _(msg`Lock all regions`)}
              title={allRegionsLocked ? _(msg`Unlock all regions`) : _(msg`Lock all regions`)}
              onClick={() => setRegionsLocked(regions.map((r) => r.id), !allRegionsLocked)}
              className="inline-flex items-center gap-1 h-6 px-2 rounded border text-[10px] font-semibold transition-colors disabled:opacity-40"
              style={painterLitChipStyle(allRegionsLocked)}
            >
              {allRegionsLocked ? <Unlock className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
              <span>{allRegionsLocked ? <Trans>Unlock All</Trans> : <Trans>Lock All</Trans>}</span>
            </button>
            <IconButton variant="ghost" size="xs" data-testid="roi-modal-focus-btn" disabled={!primaryRegionId} aria-label={_(msg`Focus camera on region`)} title={_(msg`Focus camera on region`)} onClick={() => { if (primaryRegionId) focusPainterRoiInViewport(primaryRegionId, regions, currentModelId); }}>
              <Crosshair className="w-3.5 h-3.5" />
            </IconButton>
            <button type="button" data-testid="roi-modal-solo-btn" disabled={!primaryRegionId || isPrimaryVirtualIslands} aria-pressed={isPrimaryIsolated} aria-label={isPrimaryIsolated ? _(msg`Exit solo region`) : _(msg`Solo region`)} title={isPrimaryIsolated ? _(msg`Exit solo region`) : _(msg`Solo region`)} onClick={handleToggleSolo} className="inline-flex items-center justify-center h-6 w-6 rounded border transition-colors disabled:opacity-40" style={painterLitChipStyle(isPrimaryIsolated)}>
              <ScanEye className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select data-testid="roi-bulk-reassign-select" aria-label={_(msg`Bulk reassign stack`)} disabled={unlockedReassignableIds.length === 0} value="" onChange={(e) => handleAssignStack(unlockedReassignableIds, e.target.value)} className="ui-select h-7 w-44 text-xs">
              <option value="">{_(msg`Reassign Stack...`)}</option>
              {bulkStackOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <Button variant="danger" size="xs" data-testid="roi-delete-selected-btn" disabled={unlockedSelectedIds.length === 0} onClick={() => removeRegionsWithSupports(unlockedSelectedIds)} className="gap-1">
              <Trash2 className="w-3 h-3" />
              {formatDeleteSelectedBtn(fmt.number(unlockedSelectedIds.length), _)}
            </Button>
            <Button variant="secondary" size="xs" data-testid="roi-delete-filtered-btn" disabled={unlockedFilteredIds.length === 0} onClick={() => removeRegionsWithSupports(unlockedFilteredIds)} className="gap-1" style={{ color: 'var(--danger)' }}>
              <Trash2 className="w-3 h-3" />
              {formatDeleteFilteredBtn(fmt.number(unlockedFilteredIds.length), _)}
            </Button>
          </div>
        </div>

        <RoiConsolidationBar
          enforcerSelectedIds={enforcerSelectedIds}
          allSelectedConsolidated={allSelectedConsolidated}
          consolidateOntoLockedRois={consolidateOntoLockedRois}
          globalLeafBranchConsolidation={globalLeafBranchConsolidation}
          onToggleSelectedConsolidate={handleToggleSelectedConsolidate}
          onToggleOntoLocked={(v) => setConsolidationSettings({ consolidateOntoLockedRois: v })}
          onToggleGlobal={(v) => setConsolidationSettings({ globalLeafBranchConsolidation: v })}
        />

        {/* Multi-select Table */}
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          {filteredRegions.length === 0 ? (
            <div className="p-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              <Trans>No painted regions match the current filters.</Trans>
            </div>
          ) : (
            <table className="w-full border-collapse text-xs">
              <thead className="sticky top-0 z-10 border-b" style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
                <tr className="text-left text-[10.5px] uppercase tracking-wider">
                  <th className="py-2 pl-4 pr-2 font-semibold"><Trans>Region</Trans></th>
                  <th className="py-2 px-2 font-semibold text-right"><Trans>Min Z</Trans></th>
                  <th className="py-2 px-2 font-semibold text-right"><Trans>Triangles</Trans></th>
                  <th className="py-2 px-2 font-semibold text-right"><Trans>Area</Trans></th>
                  <th className="py-2 px-2 font-semibold text-right"><Trans>Overhang</Trans></th>
                  <th className="py-2 px-2 font-semibold text-right"><Trans>Pts / Sup</Trans></th>
                  <th className="py-2 pl-2 pr-4 font-semibold"><Trans>Stack</Trans></th>
                </tr>
              </thead>
              <tbody>
                {filteredRegions.map((region) => {
                  const slot = slots.find((s) => s.id === region.slotId);
                  const isSelected = selectedSet.has(region.id);
                  const effCfg = resolveEffectiveRegionSlotConfig(region, slotConfigs);
                  const stackTooltip = formatStackSummaryTooltip(slot, effCfg, studioPresets, _, region.stackOverride?.presetId ?? slot?.presetId);
                  const rowOptions = buildRoiStackDropdownOptions(slots, slotConfigs, savedPresets, region, _);
                  const rowOptionValue = getRegionStackOptionValue(region, slots, slotConfigs, savedPresets);
                  const pts = candidateCountByRoi.get(region.id) ?? 0;
                  const sup = supportCountByRoi.get(region.id) ?? 0;
                  return (
                    <tr
                      key={region.id}
                      data-testid={`roi-modal-row-${region.id}`}
                      data-selected={isSelected ? 'true' : 'false'}
                      data-locked={region.locked ? 'true' : 'false'}
                      aria-selected={isSelected}
                      onClick={(e) => selectRegion(region.id, { ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, orderedIds })}
                      className="border-b cursor-pointer select-none transition-colors"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        background: isSelected ? 'color-mix(in srgb, var(--accent), var(--surface-0) 86%)' : 'transparent',
                        opacity: region.locked ? 0.58 : undefined,
                      }}
                    >
                      <td className="py-1.5 pl-4 pr-2 max-w-[220px]">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="w-2.5 h-2.5 rounded-full shrink-0 border" style={{ backgroundColor: region.kind === 'islands' ? '#ff0000' : (slot?.color ?? 'var(--accent)'), borderColor: 'var(--border-strong)' }} />
                          {renamingId === region.id && !region.locked ? (
                            <div className="flex items-center gap-1 flex-1 min-w-0" onClick={(e) => e.stopPropagation()}>
                              <Input value={draftName} onChange={(e) => setDraftName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') commitRename(region.id); if (e.key === 'Escape') setRenamingId(null); }} className="h-6 flex-1 text-xs" autoFocus />
                              <IconButton variant="ghost" size="xs" aria-label={_(msg`Save name`)} onClick={() => commitRename(region.id)}><Check className="w-3 h-3" style={{ color: 'var(--success)' }} /></IconButton>
                              <IconButton variant="ghost" size="xs" aria-label={_(msg`Cancel rename`)} onClick={() => setRenamingId(null)}><X className="w-3 h-3" /></IconButton>
                            </div>
                          ) : (
                            <>
                              <span onDoubleClick={(e) => { e.stopPropagation(); if (region.locked) return; setRenamingId(region.id); setDraftName(region.name); }} className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>{region.name}</span>
                              {region.consolidateLeafBranch && (
                                <GitMerge data-testid={`roi-consolidated-badge-${region.id}`} className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
                              )}
                              {region.locked && (
                                <Lock data-testid={`roi-locked-badge-${region.id}`} className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                              )}
                            </>
                          )}
                        </div>
                      </td>
                      <td className="py-1.5 px-2 text-right font-mono tabular-nums" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(getRegionMinZ(region), 1, 'mm')}</td>
                      <td className="py-1.5 px-2 text-right font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>{fmt.number(region.faceIds.size)}</td>
                      <td className="py-1.5 px-2 text-right font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>{fmt.quantity(region.surfaceAreaMm2, 1, 'mm2')}</td>
                      <td className="py-1.5 px-2 text-right font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>{region.meanOverhangDeg !== undefined ? fmt.quantity(region.meanOverhangDeg, 0, 'degree') : '—'}</td>
                      <td className="py-1.5 px-2 text-right font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>{`${fmt.number(pts)} / ${fmt.number(sup)}`}</td>
                      <td className="py-1.5 pl-2 pr-4" onClick={(e) => e.stopPropagation()}>
                        {region.kind === 'islands' ? (
                          <span
                            data-testid={`roi-islands-badge-${region.id}`}
                            className="inline-block truncate rounded border px-2 py-0.5 text-[11px] font-medium"
                            style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                          >
                            {formatIslandsBadge(resolveSizeLabel(region.virtualIslandMeta?.supportPresetId ?? 'detail', studioPresets, _), _)}
                          </span>
                        ) : (
                          <select data-testid={`roi-modal-stack-select-${region.id}`} aria-label={_(msg`Assign region stack`)} title={stackTooltip} disabled={region.locked} value={rowOptionValue} onChange={(e) => handleAssignStack([region.id], e.target.value)} className="ui-select ui-select-filled !h-6 !min-h-0 !py-0 !pl-2 !pr-6 w-44 text-[11px]">
                            {rowOptions.map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}>
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <Trans>Tip: Shift-click for ranges, Ctrl/Cmd-click to toggle selection. Deletions undo in one step.</Trans>
          </span>
          <Button variant="primary" size="sm" data-testid="roi-manager-close-btn" onClick={handleClose}><Trans>Done</Trans></Button>
        </div>
      </div>
    </div>,
    document.body,
  );
};
