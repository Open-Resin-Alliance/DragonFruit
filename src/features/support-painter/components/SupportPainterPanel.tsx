'use client';

import React, { useMemo, useRef, useState } from 'react';
import { Paintbrush, Trash2 } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, Card, CardHeader, SegmentedControl } from '@/components/atoms';
import { PanelCollapseToggle } from '@/components/atoms/PanelCollapseToggle';
import { useFloatingPanelCollapse } from '@/components/layout/FloatingPanelStack';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { isEffectiveRegionVisible } from '../builder/painterSupportBuilder';
import type { ColorSlotIndex } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { setRoiDockOpen, toggleRoiDockOpen, useRoiDockOpen } from '../viewport/viewportHoverState';
import { AdaptiveROIDock } from './AdaptiveROIDock';
import { BrushControlsSection } from './BrushControlsSection';
import { CandidateDiagnosticsBar } from './CandidateDiagnosticsBar';
import { ColorSlotBar } from './ColorSlotBar';
import { ContextualEntityInfoHUD } from './ContextualEntityInfoHUD';
import { EyedropperLoupeHUD } from './EyedropperLoupeHUD';
import { FloatingColorSlotDock } from './FloatingColorSlotDock';
import { RoiListTab } from './RoiListTab';
import { SlotModifierStackSection } from './SlotModifierStackSection';

type TranslateFn = (descriptor: MessageDescriptor) => string;
type PanelTab = 'paint' | 'regions';

function formatRegionsTabLabel(countFormatted: string, translate: TranslateFn): string {
  return translate(msg`Regions (${countFormatted})`);
}

export const SupportPainterPanel: React.FC = () => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [expanded, setExpanded] = useFloatingPanelCollapse();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [activeTab, setActiveTab] = useState<PanelTab>('paint');
  const isRoiDockOpen = useRoiDockOpen();

  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const activeSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const activeRegionId = useSupportPainterStore((s) => s.activeRegionId);
  const brush = useSupportPainterStore((s) => s.brush);
  const slots = useSupportPainterStore((s) => s.slots);
  const slotConfigs = useSupportPainterStore((s) => s.slotConfigs);
  const regions = useSupportPainterStore((s) => s.regions);
  const isolation = useSupportPainterStore((s) => s.isolation);
  const lastPipelineResult = useSupportPainterStore((s) => s.lastPipelineResult);
  const failedCandidates = useSupportPainterStore((s) => s.failedCandidates);
  const activeFailureIndex = useSupportPainterStore((s) => s.activeFailureIndex);
  const isolatedStage = useSupportPainterStore((s) => s.isolatedStage);
  const autoBraceGeneratedSupports = useSupportPainterStore((s) => s.autoBraceGeneratedSupports);
  const savedPresets = useSupportPainterStore((s) => s.savedPresets);

  const setActiveSlotId = useSupportPainterStore((s) => s.setActiveSlotId);
  const setActiveRegionId = useSupportPainterStore((s) => s.setActiveRegionId);
  const updateBrush = useSupportPainterStore((s) => s.updateBrush);
  const updateSlot = useSupportPainterStore((s) => s.updateSlot);
  const updateRegion = useSupportPainterStore((s) => s.updateRegion);
  const reassignRegionSlot = useSupportPainterStore((s) => s.reassignRegionSlot);
  const removeRegionWithSupports = useSupportPainterStore((s) => s.removeRegionWithSupports);
  const clearAllPaintWithSupports = useSupportPainterStore((s) => s.clearAllPaintWithSupports);
  const setIsolation = useSupportPainterStore((s) => s.setIsolation);
  const addSlotOperation = useSupportPainterStore((s) => s.addSlotOperation);
  const updateSlotOperation = useSupportPainterStore((s) => s.updateSlotOperation);
  const removeSlotOperation = useSupportPainterStore((s) => s.removeSlotOperation);
  const reorderSlotOperations = useSupportPainterStore((s) => s.reorderSlotOperations);
  const applyPipelinePresetToSlot = useSupportPainterStore((s) => s.applyPipelinePresetToSlot);
  const saveSlotAsCustomPreset = useSupportPainterStore((s) => s.saveSlotAsCustomPreset);
  const deleteCustomPreset = useSupportPainterStore((s) => s.deleteCustomPreset);
  const exportCustomPresetsJson = useSupportPainterStore((s) => s.exportCustomPresetsJson);
  const importCustomPresetsJson = useSupportPainterStore((s) => s.importCustomPresetsJson);
  const setAutoBraceGeneratedSupports = useSupportPainterStore((s) => s.setAutoBraceGeneratedSupports);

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
  const activeSlotConfig = slotConfigs[activeSlotId];
  const hasEnforcerRegions = regions.some((r) => r.slotId !== 0 && !slotConfigs[r.slotId]?.isBlocker && isEffectiveRegionVisible(r, slots));

  const handleUpdateBlockerBuffer = (bufferMm: number) => {
    updateSlot(0, { blockerBufferMm: bufferMm });
    updateBrush({ blockerBufferMm: bufferMm });
  };

  return (
    <>
      <div ref={panelRef} data-testid="support-painter-panel" className="w-[320px] select-none">
        <Card className="flex flex-col max-h-[calc(100vh-110px)] overflow-hidden">
          <CardHeader
            className="border-b"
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
              <div
                className="flex flex-col gap-2 p-2 border-b"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <SegmentedControl<PanelTab>
                  label={_(msg`Support Painter Tabs`)}
                  size="sm"
                  tone="accent-secondary"
                  fullWidth
                  value={activeTab}
                  onChange={setActiveTab}
                  options={[
                    { value: 'paint', label: _(msg`Paint & Rules`) },
                    { value: 'regions', label: formatRegionsTabLabel(fmt.number(regions.length), _) },
                  ]}
                />

                <ColorSlotBar
                  slots={slots}
                  activeSlotId={activeSlotId}
                  slotStats={slotStats}
                  onSelectSlot={setActiveSlotId}
                  onToggleVisible={(id) => {
                    const target = slots.find((s) => s.id === id);
                    if (target) updateSlot(id, { visible: !target.visible });
                  }}
                  onToggleLocked={(id) => {
                    const target = slots.find((s) => s.id === id);
                    if (target) updateSlot(id, { locked: !target.locked });
                  }}
                />
              </div>

              <div className="flex-1 overflow-y-auto custom-scrollbar p-2 flex flex-col gap-2">
                {activeTab === 'paint' ? (
                  <>
                    <BrushControlsSection
                      brush={brush}
                      activeSlot={activeSlot}
                      onUpdateBrush={updateBrush}
                      onUpdateBlockerBuffer={handleUpdateBlockerBuffer}
                    />

                    <SlotModifierStackSection
                      activeSlot={activeSlot}
                      slotConfig={activeSlotConfig}
                      savedPresets={savedPresets}
                      autoBraceGeneratedSupports={autoBraceGeneratedSupports}
                      onAddOperation={(type) => addSlotOperation(activeSlotId, type)}
                      onUpdateOperation={(stageId, patch) => updateSlotOperation(activeSlotId, stageId, patch)}
                      onRemoveOperation={(stageId) => removeSlotOperation(activeSlotId, stageId)}
                      onReorderOperation={(from, to) => reorderSlotOperations(activeSlotId, from, to)}
                      onUpdateBlockerBuffer={handleUpdateBlockerBuffer}
                      onApplyPreset={(presetId) => applyPipelinePresetToSlot(activeSlotId, presetId)}
                      onSavePreset={(name) => saveSlotAsCustomPreset(activeSlotId, name)}
                      onDeleteCustomPreset={deleteCustomPreset}
                      onExportPresetsJson={exportCustomPresetsJson}
                      onImportPresetsJson={importCustomPresetsJson}
                      onToggleAutoBrace={setAutoBraceGeneratedSupports}
                    />
                  </>
                ) : (
                  <RoiListTab
                    currentModelId={currentModelId}
                    regions={regions}
                    slots={slots}
                    activeRegionId={activeRegionId}
                    isolation={isolation}
                    onSelectRegion={setActiveRegionId}
                    onRenameRegion={(id, name) => updateRegion(id, { name })}
                    onReassignRegionSlot={reassignRegionSlot}
                    onDeleteRegion={(id) => removeRegionWithSupports(id)}
                    onUpdateIsolation={setIsolation}
                    onOpenSatelliteDock={() => setRoiDockOpen(true)}
                  />
                )}
              </div>

              <div
                className="flex flex-col gap-1.5 p-2 border-t"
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

                <Button
                  variant="tinted-danger"
                  size="xs"
                  data-testid="clear-model-paint-btn"
                  disabled={regions.length === 0}
                  onClick={() => clearAllPaintWithSupports()}
                  className="w-full gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  <Trans>Clear Model Paint</Trans>
                </Button>
              </div>
            </div>
          )}
        </Card>
      </div>

      <AdaptiveROIDock
        isOpen={isRoiDockOpen}
        onClose={() => setRoiDockOpen(false)}
        parentAnchorRef={panelRef}
      />
      <FloatingColorSlotDock
        isRoiDockOpen={isRoiDockOpen}
        onToggleRoiDock={toggleRoiDockOpen}
      />
      <ContextualEntityInfoHUD />
      <EyedropperLoupeHUD />
    </>
  );
};
