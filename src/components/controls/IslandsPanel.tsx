"use client";

import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Download, Settings, RotateCcw } from 'lucide-react';
import type { MessageDescriptor } from '@lingui/core';
import { Button, Card, CardHeader, IconButton, Spinner } from '@/components/atoms';
import { PanelCollapseToggle } from '@/components/atoms/PanelCollapseToggle';
import { NumberInput } from '@/components/ui/NumberInput';
import { Tooltip } from '@/components/ui/Tooltip';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useFloatingPanelCollapse } from '@/components/layout/FloatingPanelStack';
import type { UseIslandsReturn } from '@/volumeAnalysis/Islands/useIslands';
import { ISLAND_LAYER_COLORS, markerIdFor } from '@/volumeAnalysis/Islands/islandPuckMarkers';
import { Trans } from '@lingui/react/macro';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { exportIslandsToJson } from '@/volumeAnalysis/Islands/exportIslands';

const SECTION_CARD: React.CSSProperties = {
  borderColor: 'var(--border-subtle)',
  background: 'var(--surface-1)',
};

function SectionHeader({ title }: { title: string }) {
  return (
    <div className="pb-1.5 text-[10px] font-semibold uppercase tracking-wide text-center" style={{ color: 'var(--text-strong)' }}>
      {title}
    </div>
  );
}

function ToggleBtn({ label, checked, color, hint, onChange }: {
  label: string;
  checked: boolean;
  color: string;
  hint: string;
  onChange: (v: boolean) => void;
}) {
  return (
    <Tooltip content={hint}>
      <button
        type="button"
        onClick={() => onChange(!checked)}
        className="min-h-[36px] w-full rounded-md border px-2 text-[11px] font-semibold uppercase tracking-wide transition-colors flex items-center justify-center gap-1.5"
        style={checked
          ? {
              borderColor: `color-mix(in srgb, ${color}, white 10%)`,
              background: `color-mix(in srgb, ${color}, var(--surface-1) 84%)`,
              color: `color-mix(in srgb, ${color}, var(--text-strong) 25%)`,
            }
          : {
              borderColor: 'var(--border-subtle)',
              background: 'var(--surface-1)',
              color: 'var(--text-muted)',
            }}
      >
        {label}
      </button>
    </Tooltip>
  );
}

type Translate = (descriptor: MessageDescriptor) => string;

function formatMultiScanButtonLabel(translate: Translate, count: number): string {
  return translate(msg`Scan Islands (${count})`);
}

function formatMultiScannedProgressLabel(translate: Translate, scannedCount: number, totalCount: number): string {
  return translate(msg`${scannedCount} of ${totalCount} models scanned`);
}

interface IslandsPanelProps {
  islands: UseIslandsReturn;
  hasGeometry: boolean;
  /** Suggested file stem for the island JSON export. */
  modelName?: string;
  bottomClearancePx?: number;
  targetModelCount?: number;
  scannedModelCount?: number;
  selectedIslandModelName?: string | null;
}

export function IslandsPanel({
  islands,
  hasGeometry,
  modelName,
  bottomClearancePx = 88,
  targetModelCount = 1,
  scannedModelCount,
  selectedIslandModelName,
}: IslandsPanelProps) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [expanded, setExpanded] = useFloatingPanelCollapse(true);
  const [showSettings, setShowSettings] = React.useState(false);

  const {
    scanning,
    showVoxelOnly,
    setShowVoxelOnly,
    showMinimaOnly,
    setShowMinimaOnly,
    showIntersection,
    setShowIntersection,
    advancedMode,
    setAdvancedMode,
    filterToggles,
    setFilterToggles,
    orderedIslands,
    selectedMarkerId,
    selectPrev,
    selectNext,
    tableStats,
    showOverhangs,
    setShowOverhangs,
    draftPxMm,
    setDraftPxMm,
    draftSupportBufMm,
    setDraftSupportBufMm,
    draftConsolidateVoxel,
    setDraftConsolidateVoxel,
    draftConsolidationDistance,
    setDraftConsolidationDistance,
    draftScaleMarkersWithArea,
    setDraftScaleMarkersWithArea,
    draftEnableContourRegions,
    setDraftEnableContourRegions,
    draftMaxContourRegions,
    setDraftMaxContourRegions,
    draftRemoveSupportedAreaClusters,
    setDraftRemoveSupportedAreaClusters,
    draftAreaPerSupport,
    setDraftAreaPerSupport,
    applySettings,
    resetSettings,
    applyingSettings,
  } = islands;

  const selectedIndex = React.useMemo(() => {
    if (selectedMarkerId === null) return -1;
    return orderedIslands.findIndex((i) => markerIdFor(i) === selectedMarkerId);
  }, [orderedIslands, selectedMarkerId]);
  const currentIslandNumber = selectedIndex >= 0 ? selectedIndex + 1 : null;

  const computedBottomClearance = Math.max(140, Math.round(bottomClearancePx));

  const hasData = (tableStats?.allTotal ?? 0) > 0 || (tableStats?.overhangTotal ?? 0) > 0;
  const exportIslands = () => {
    const exportSet = islands.structuralIslands ?? islands.filteredIslands;
    void exportIslandsToJson(exportSet, modelName).catch((error) => {
      console.error('[Islands] island export failed', error);
    });
  };

  return (
    <>
      <Card>
        <CardHeader
          left={(
            <>
              <PanelCollapseToggle expanded={expanded} onToggle={() => setExpanded(!expanded)} />
              <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>{_(msg`Islands`)}</h3>
            </>
          )}
          right={(
            <div className="flex items-center gap-1">
              <IconButton
                onClick={exportIslands}
                disabled={!hasData}
                className="!p-0.5 disabled:opacity-40"
                title={_(msg`Export islands as JSON`)}
              >
                <Download className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
              </IconButton>
              <IconButton
                onClick={() => setShowSettings(true)}
                className="!p-0.5"
                title={_(msg`Scan settings`)}
              >
                <Settings className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
              </IconButton>
            </div>
          )}
        />

        {expanded && (
          <div className="px-2.5 pt-1 pb-3 space-y-2.5 overflow-y-auto custom-scrollbar" style={{ maxHeight: `calc(100vh - var(--topbar-height) - ${computedBottomClearance}px)` }}>
            {applyingSettings && (
              <div
                className="absolute inset-0 flex flex-col items-center justify-center z-50 rounded-md"
                style={{
                  background: 'color-mix(in srgb, var(--surface-0) 60%, transparent)',
                  backdropFilter: 'blur(1px)',
                }}
              >
                <div className="flex items-center gap-2 px-3 py-2 border rounded-md shadow-md" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}>
                  <Spinner size="md" style={{ color: 'var(--accent)' }} />
                  <span className="text-[11px] font-semibold" style={{ color: 'var(--text-strong)' }}>{_(msg`Recalculating…`)}</span>
                </div>
              </div>
            )}

            {/* Scan button */}
            <Button
              type="button"
              onClick={() => { void islands.onRunScan(); }}
              disabled={!hasGeometry || scanning}
              size="auto"
              className="w-full !h-8 text-[11px] disabled:opacity-50"
              style={{
                borderColor: 'var(--accent)',
                background: 'color-mix(in srgb, var(--accent), var(--surface-0) 86%)',
                color: 'var(--accent)',
              }}
            >
              {scanning
                ? <Trans>Scanning…</Trans>
                : targetModelCount > 1
                  ? formatMultiScanButtonLabel(_, targetModelCount)
                  : <Trans>Scan Islands</Trans>}
            </Button>

            {!scanning && targetModelCount > 1 && scannedModelCount != null && scannedModelCount > 0 && scannedModelCount < targetModelCount && (
              <div className="text-center text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {formatMultiScannedProgressLabel(_, scannedModelCount, targetModelCount)}
              </div>
            )}


            {/* --- Post-scan content --- */}
            {hasData && !scanning && (
              <>
                {/* Breakdown by type */}
                <div className="rounded-md border p-2" style={SECTION_CARD}>
                  <div className="grid grid-cols-3 gap-2">
                    {([
                      { label: _(msg`Voxels`), key: 'voxel', color: ISLAND_LAYER_COLORS.voxel, unsupported: tableStats?.voxelUnsupported ?? 0, total: tableStats?.voxelTotal ?? 0 },
                      { label: _(msg`Minima`), key: 'geom', color: ISLAND_LAYER_COLORS.minima, unsupported: tableStats?.geomUnsupported ?? 0, total: tableStats?.geomTotal ?? 0 },
                      { label: _(msg`Coincident`), key: 'coincident', color: ISLAND_LAYER_COLORS.intersection, unsupported: tableStats?.coincidentUnsupported ?? 0, total: tableStats?.coincidentTotal ?? 0 },
                    ] as const).map(s => (
                      <div key={s.key} className="text-center min-w-0">
                        <div className="flex items-center justify-center gap-1 mb-0.5">
                          <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: s.color }} />
                          <span className="text-[9px] font-semibold uppercase tracking-wide truncate" style={{ color: 'var(--text-muted)' }}>{s.label}</span>
                        </div>
                        <div className="text-[13px] font-bold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                          {s.unsupported}
                          {s.unsupported !== s.total && (
                            <span className="text-[10px] font-normal ml-0.5" style={{ color: 'var(--text-muted)' }}>
                              /{s.total}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Navigation (no header label — arrows + counter are self-explanatory) */}
                <div className="rounded-md border p-2" style={SECTION_CARD}>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={selectPrev}
                      disabled={orderedIslands.length === 0 || selectedIndex <= 0}
                      className="flex-1 h-8 rounded border flex items-center justify-center transition-colors disabled:opacity-40"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)', color: 'var(--text-strong)' }}
                      title={_(msg`Previous (B)`)}
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                      </svg>
                    </button>

                    <div className="flex-1 text-center min-w-0">
                      <span className="text-[13px] font-bold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                        {currentIslandNumber ?? orderedIslands.length}
                      </span>
                      {selectedIndex >= 0 && (
                        <span className="text-[10px] ml-1" style={{ color: 'var(--text-muted)' }}>
                          / {orderedIslands.length}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={selectNext}
                      disabled={orderedIslands.length === 0 || selectedIndex >= orderedIslands.length - 1}
                      className="flex-1 h-8 rounded border flex items-center justify-center transition-colors disabled:opacity-40"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)', color: 'var(--text-strong)' }}
                      title={_(msg`Next (N)`)}
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                      </svg>
                    </button>
                  </div>
                  {targetModelCount > 1 && selectedIndex >= 0 && selectedIslandModelName && (
                    <div
                      className="mt-1.5 text-center text-[10px] truncate"
                      style={{ color: 'var(--text-muted)' }}
                      title={selectedIslandModelName}
                    >
                      {selectedIslandModelName}
                    </div>
                  )}
                </div>
                {/* Display toggles (advanced only — the chips are self-explanatory) */}
                {advancedMode && (
                <div className="rounded-md border p-2" style={SECTION_CARD}>
                  <div className="grid grid-cols-2 gap-1.5">
                    <ToggleBtn label={_(msg`Voxels`)} checked={showVoxelOnly} onChange={setShowVoxelOnly} color={ISLAND_LAYER_COLORS.voxel} hint={_(msg`Slicing islands and suspended areas detected from layer contours`)} />
                    <ToggleBtn label={_(msg`Minima`)} checked={showMinimaOnly} onChange={setShowMinimaOnly} color={ISLAND_LAYER_COLORS.minima} hint={_(msg`Individual lowest-vertex triangles on the mesh surface`)} />
                    <ToggleBtn label={_(msg`Coincident`)} checked={showIntersection} onChange={setShowIntersection} color={ISLAND_LAYER_COLORS.intersection} hint={_(msg`Regions where both voxel and geometric islands overlap`)} />
                    <ToggleBtn label={_(msg`Overhangs`)} checked={showOverhangs} onChange={setShowOverhangs} color="#ffa500" hint={_(msg`Shallow surfaces detected by the mesh-normal classifier (the surfaces auto-supports grid)`)} />
                  </div>
                </div>
                )}

                {/* Filter toggles live in Scan Settings (supported + plate) */}

              </>
            )}

            {/* Empty state */}
            {!hasData && !scanning && hasGeometry && (
              <div
                className="rounded-md border px-3 py-3 text-center text-[11px] leading-snug"
                style={{
                  color: 'var(--text-muted)',
                  borderColor: 'var(--border-subtle)',
                  background: 'color-mix(in srgb, var(--surface-1), transparent 8%)',
                }}
              >
                {targetModelCount > 1
                  ? _(msg`Scan the selected models to detect unsupported islands`)
                  : _(msg`Scan the model to detect unsupported islands`)}
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Settings Modal */}
      <StructuredDialogModal
        open={showSettings}
        ariaLabel={_(msg`Scan Settings`)}
        title={_(msg`Scan Settings`)}
        subtitle={_(msg`Configure island detection parameters`)}
        iconTone="neutral"
        onClose={() => setShowSettings(false)}
        onBackdropClick={() => setShowSettings(false)}
        actions={
          <>
            <Button
              type="button"
              onClick={() => setShowSettings(false)}
              variant="secondary"
              size="md"
            >
              {_(msg`Cancel`)}
            </Button>
            <Button
              type="button"
              onClick={() => { applySettings(); setShowSettings(false); }}
              variant="tinted-accent"
              size="md"
              className="inline-flex items-center justify-center gap-1.5"
            >
              {_(msg`Apply`)}
            </Button>
          </>
        }
      >
        <div className="space-y-3">

          {/* Display section */}
          <div className="rounded-md border p-2.5" style={SECTION_CARD}>
            <SectionHeader title={_(msg`Display`)} />
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={advancedMode}
                onChange={(e) => setAdvancedMode(e.target.checked)}
                className="ui-checkbox !w-4 !h-4"
              />
              <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Advanced mode`)}</span>
            </label>
            <p className="text-[10px] mt-1" style={{ color: 'var(--text-muted)' }}>{_(msg`Shows the Voxels, Minima, Coincident, and Overhangs layer toggles.`)}</p>
          </div>

          {/* Scan section */}
          <div className="rounded-md border p-2.5" style={SECTION_CARD}>
            <SectionHeader title={_(msg`Scan`)} />
            <div className="space-y-3">
              {/* Resolution */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{_(msg`Resolution`)}</span>
                  <span className="text-[11px] tabular-nums font-semibold" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(draftPxMm, 2, 'mmPerPx')}</span>
                </div>
                <input type="range" min="0.03" max="0.5" step="0.01" value={draftPxMm} onChange={(e) => setDraftPxMm(parseFloat(e.target.value))} disabled={scanning} className="ui-range w-full" />
              </div>

              {/* Support Buffer */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{_(msg`Support buffer`)}</span>
                  <span className="text-[11px] tabular-nums font-semibold" style={{ color: 'var(--text-strong)' }}>{fmt.quantity(draftSupportBufMm, 2, 'mm')}</span>
                </div>
                <input type="range" min="0" max="1" step="0.05" value={draftSupportBufMm} onChange={(e) => setDraftSupportBufMm(parseFloat(e.target.value))} disabled={scanning} className="ui-range w-full" />
              </div>
            </div>
          </div>

          {/* Filters section */}
          <div className="rounded-md border p-2.5" style={SECTION_CARD}>
            <SectionHeader title={_(msg`Filters`)} />
            <div className="space-y-3">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={filterToggles.showAlreadySupported}
                  onChange={(e) => setFilterToggles({ ...filterToggles, showAlreadySupported: e.target.checked })}
                  className="ui-checkbox !w-4 !h-4"
                />
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Show already-supported islands`)}</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={filterToggles.showPlateContact}
                  onChange={(e) => setFilterToggles({ ...filterToggles, showPlateContact: e.target.checked })}
                  className="ui-checkbox !w-4 !h-4"
                />
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Show plate-contact islands`)}</span>
              </label>
            </div>
          </div>

          {/* Clustering section */}
          <div className="rounded-md border p-2.5" style={SECTION_CARD}>
            <SectionHeader title={_(msg`Clustering`)} />
            <div className="space-y-3">

              {/* Scale markers with area */}
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input type="checkbox" checked={draftScaleMarkersWithArea} onChange={(e) => setDraftScaleMarkersWithArea(e.target.checked)} className="ui-checkbox !w-4 !h-4" />
                <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Scale markers with area`)}</span>
              </label>

              {/* Consolidate — indented under scale */}
              <div className="space-y-1.5 pl-5">
                <label className={`flex items-center gap-2 select-none ${!draftScaleMarkersWithArea ? 'opacity-50 pointer-events-none' : 'cursor-pointer'}`}>
                  <input
                    type="checkbox"
                    checked={draftConsolidateVoxel}
                    onChange={(e) => setDraftConsolidateVoxel(e.target.checked)}
                    disabled={!draftScaleMarkersWithArea}
                    className="ui-checkbox !w-4 !h-4"
                  />
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Consolidate`)}</span>
                </label>
                {draftScaleMarkersWithArea && draftConsolidateVoxel && (
                  <div className="relative">
                    <NumberInput
                      value={draftConsolidationDistance}
                      onChange={(v) => setDraftConsolidationDistance(Math.max(0.1, Math.min(5.0, v)))}
                      className="ui-input h-8 w-full px-2.5 text-xs sm:text-sm text-center no-spinners tabular-nums"
                      step={0.1}
                      min={0.1}
                      max={5.0}
                      showStepper={false}
                    />
                    <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-semibold" style={{ color: 'var(--text-muted)' }}>mm</span>
                  </div>
                )}
              </div>

              {/* Contoured regions */}
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input type="checkbox" checked={draftEnableContourRegions} onChange={(e) => setDraftEnableContourRegions(e.target.checked)} className="ui-checkbox !w-4 !h-4" />
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Contoured regions`)}</span>
                </label>
                {draftEnableContourRegions && (
                  <div className="relative">
                    <NumberInput
                      value={draftMaxContourRegions}
                      onChange={(v) => setDraftMaxContourRegions(Math.max(1, Math.min(50, Math.round(v))))}
                      className="ui-input h-8 w-full px-2.5 text-xs sm:text-sm text-center no-spinners tabular-nums"
                      step={1}
                      min={1}
                      max={50}
                      showStepper={false}
                    />
                    <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-semibold" style={{ color: 'var(--text-muted)' }}>max</span>
                  </div>
                )}
              </div>

              {/* Remove supported clusters */}
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input type="checkbox" checked={draftRemoveSupportedAreaClusters} onChange={(e) => setDraftRemoveSupportedAreaClusters(e.target.checked)} className="ui-checkbox !w-4 !h-4" />
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-strong)' }}>{_(msg`Remove supported clusters`)}</span>
                </label>
                {draftRemoveSupportedAreaClusters && (
                  <div className="relative">
                    <NumberInput
                      value={draftAreaPerSupport}
                      onChange={(v) => setDraftAreaPerSupport(Math.max(1.0, Math.min(10.0, v)))}
                      className="ui-input h-8 w-full px-2.5 text-xs sm:text-sm text-center no-spinners tabular-nums"
                      step={0.5}
                      min={1.0}
                      max={10.0}
                      showStepper={false}
                    />
                    <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-semibold" style={{ color: 'var(--text-muted)' }}>{/* i18n-ignore: unit */}mm²</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          <Button
            type="button"
            onClick={resetSettings}
            variant="secondary"
            size="auto"
            className="w-full !h-8 px-3 text-xs inline-flex items-center justify-center gap-1.5"
          >
            <RotateCcw className="w-3 h-3" />
            {_(msg`Reset defaults`)}
          </Button>
        </div>
      </StructuredDialogModal>
    </>
  );
}