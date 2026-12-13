'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import { Paintbrush } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { Card, CardHeader } from '@/components/atoms';
import { PanelCollapseToggle } from '@/components/atoms/PanelCollapseToggle';
import { useFloatingPanelCollapse } from '@/components/layout/FloatingPanelStack';
import { buildSupportsFromPainter, isEffectiveRegionVisible } from '../builder/painterSupportBuilder';
import type { ColorSlotIndex } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { ENABLE_SELECT_ENTITY_HUD } from '../viewport/roiMetrics';
import { assignRegionsStackAndSync } from '../viewport/strokeHistorySession';
import { openPlacementStackModal, useRoiListFocusSeq } from '../viewport/viewportHoverState';
import { BrushControlsSection } from './BrushControlsSection';
import { CandidateDiagnosticsBar } from './CandidateDiagnosticsBar';
import { ContextualEntityInfoHUD } from './ContextualEntityInfoHUD';
import { EyedropperLoupeHUD } from './EyedropperLoupeHUD';
import { PlacementStackModal } from './PlacementStackModal';
import { PresetBrushBar } from './PresetBrushBar';
import { RoiListTab } from './RoiListTab';
import { RoiManagerModal } from './RoiManagerModal';

export const SupportPainterPanel: React.FC = () => {
  const [expanded, setExpanded] = useFloatingPanelCollapse(true, { autoCollapse: false });
  const focusSeq = useRoiListFocusSeq();
  const prevFocusSeqRef = useRef(focusSeq);

  useEffect(() => {
    if (focusSeq > prevFocusSeqRef.current) {
      prevFocusSeqRef.current = focusSeq;
      setExpanded(true);
    }
  }, [focusSeq, setExpanded]);

  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const activeSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const activePresetBrushId = useSupportPainterStore((s) => s.activePresetBrushId);
  const activeRegionId = useSupportPainterStore((s) => s.activeRegionId);
  const selectedRegionIds = useSupportPainterStore((s) => s.selectedRegionIds);
  const brush = useSupportPainterStore((s) => s.brush);
  const slots = useSupportPainterStore((s) => s.slots);
  const slotConfigs = useSupportPainterStore((s) => s.slotConfigs);
  const savedPresets = useSupportPainterStore((s) => s.savedPresets);
  const regions = useSupportPainterStore((s) => s.regions);
  const isolation = useSupportPainterStore((s) => s.isolation);
  const lastPipelineResult = useSupportPainterStore((s) => s.lastPipelineResult);
  const failedCandidates = useSupportPainterStore((s) => s.failedCandidates);
  const activeFailureIndex = useSupportPainterStore((s) => s.activeFailureIndex);
  const isolatedStage = useSupportPainterStore((s) => s.isolatedStage);

  const setActiveSlotId = useSupportPainterStore((s) => s.setActiveSlotId);
  const selectPresetBrush = useSupportPainterStore((s) => s.selectPresetBrush);
  const selectRegion = useSupportPainterStore((s) => s.selectRegion);
  const updateBrush = useSupportPainterStore((s) => s.updateBrush);
  const updateSlot = useSupportPainterStore((s) => s.updateSlot);
  const updateRegion = useSupportPainterStore((s) => s.updateRegion);
  const setRegionsLocked = useSupportPainterStore((s) => s.setRegionsLocked);
  const setRegionsConsolidate = useSupportPainterStore((s) => s.setRegionsConsolidate);
  const removeRegionsWithSupports = useSupportPainterStore((s) => s.removeRegionsWithSupports);
  const clearSlotPaintWithSupports = useSupportPainterStore((s) => s.clearSlotPaintWithSupports);
  const clearAllPaintWithSupports = useSupportPainterStore((s) => s.clearAllPaintWithSupports);
  const setIsolation = useSupportPainterStore((s) => s.setIsolation);

  const slotStats = useMemo(() => {
    const map: Partial<Record<ColorSlotIndex, { faceCount: number; areaMm2: number }>> = {};
    for (const r of regions) {
      const cur = map[r.slotId] ?? { faceCount: 0, areaMm2: 0 };
      cur.faceCount += r.faceIds.size;
      cur.areaMm2 += r.surfaceAreaMm2;
      map[r.slotId] = cur;
    }
    return map;
  }, [regions]);

  const activeSlot = slots.find((s) => s.id === activeSlotId) ?? slots[0];
  const hasEnforcerRegions = regions.some(
    (r) => r.kind !== 'islands' && r.slotId !== 0 && !slotConfigs[r.slotId]?.isBlocker && isEffectiveRegionVisible(r, slots),
  );

  const handleUpdateBlockerBuffer = (bufferMm: number) => {
    updateSlot(0, { blockerBufferMm: bufferMm });
    updateBrush({ blockerBufferMm: bufferMm });
  };

  return (
    <>
      <div data-testid="support-painter-panel" className="w-[320px] select-none">
        <Card className="flex flex-col max-h-[calc(100dvh-var(--topbar-height,48px)-72px)] overflow-hidden">
          <CardHeader
            left={(
              <div className="flex items-center gap-2">
                <Paintbrush className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                <h2 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-strong)' }}>
                  <Trans>Support Painter</Trans>
                </h2>
              </div>
            )}
            right={(
              <PanelCollapseToggle
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            )}
          />

          {expanded && (
            <div className="flex flex-col flex-1 min-h-0">
              <div className="px-2 pb-2 pt-0.5 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                <PresetBrushBar
                  slots={slots}
                  activeSlotId={activeSlotId}
                  activePresetBrushId={activePresetBrushId}
                  slotStats={slotStats}
                  slotConfigs={slotConfigs}
                  onSelectPresetBrush={selectPresetBrush}
                  onSelectCustomSlot={setActiveSlotId}
                  onToggleVisible={(id) => {
                    const target = slots.find((s) => s.id === id);
                    if (target) updateSlot(id, { visible: !target.visible });
                  }}
                  onToggleLocked={(id) => {
                    const target = slots.find((s) => s.id === id);
                    if (target) updateSlot(id, { locked: !target.locked });
                  }}
                  onEditStack={(id) => openPlacementStackModal(id, 'slots')}
                />
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar p-2 flex flex-col gap-2">
                <BrushControlsSection
                  brush={brush}
                  activeSlot={activeSlot}
                  onUpdateBrush={updateBrush}
                  onUpdateBlockerBuffer={handleUpdateBlockerBuffer}
                />

                <RoiListTab
                  currentModelId={currentModelId}
                  regions={regions}
                  slots={slots}
                  slotConfigs={slotConfigs}
                  savedPresets={savedPresets}
                  activeRegionId={activeRegionId}
                  selectedRegionIds={selectedRegionIds}
                  activeSlotId={activeSlotId}
                  isolation={isolation}
                  onSelectRegion={selectRegion}
                  onRenameRegion={(id, name) => updateRegion(id, { name })}
                  onToggleLockRegions={(ids, locked) => setRegionsLocked(ids, locked)}
                  onToggleConsolidateRegions={(ids, enabled) => {
                    setRegionsConsolidate(ids, enabled);
                    if (useSupportPainterStore.getState().instantMode && currentModelId && ids.length > 0) {
                      const ctx = getPainterViewportContext(currentModelId);
                      if (ctx) buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: [...ids] });
                    }
                  }}
                  onAssignRegionStack={(id, optionValue) => {
                    const mesh = currentModelId ? (getPainterViewportContext(currentModelId)?.mesh ?? null) : null;
                    assignRegionsStackAndSync(currentModelId, [id], optionValue, mesh);
                  }}
                  onDeleteRegions={(ids) => removeRegionsWithSupports(ids)}
                  onUpdateIsolation={setIsolation}
                  onClearSlotPaint={() => clearSlotPaintWithSupports(activeSlotId)}
                  onClearModelPaint={() => clearAllPaintWithSupports()}
                />
              </div>

              <div
                className="p-2 border-t"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-0)' }}
              >
                <CandidateDiagnosticsBar
                  currentModelId={currentModelId}
                  hasEnforcerRegions={hasEnforcerRegions}
                  lastPipelineResult={lastPipelineResult}
                  failedCandidates={failedCandidates}
                  activeFailureIndex={activeFailureIndex}
                  isolatedStage={isolatedStage}
                />
              </div>
            </div>
          )}
        </Card>
      </div>

      <PlacementStackModal />
      <RoiManagerModal />
      {ENABLE_SELECT_ENTITY_HUD && <ContextualEntityInfoHUD />}
      <EyedropperLoupeHUD />
    </>
  );
};
