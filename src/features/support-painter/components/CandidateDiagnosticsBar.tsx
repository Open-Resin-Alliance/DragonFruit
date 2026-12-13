'use client';

import React from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Eye, Hammer, X, Zap } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton } from '@/components/atoms';
import { getSnapshot as getSupportSnapshot } from '@/supports/state';
import {
  buildSupportsFromPainter,
  isEffectiveRegionVisible,
  previewSupportsFromPainter,
} from '../builder/painterSupportBuilder';
import type { FailedPlacementCandidate, PipelineExecutionResult } from '../core/types';
import { countLinkedSupportsForRoi } from '../state/reconcileSupportGraph';
import { useSupportPainterStore } from '../state/store';
import { animateFocusToWorldPoint, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { isModelDirtySinceBuild, useModelDirtySinceBuild } from '../viewport/viewportHoverState';
import { PainterLitToggle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;

function formatFailedBadge(count: number, translate: TranslateFn): string {
  return translate(msg`${count} failed`);
}

export interface CandidateDiagnosticsBarProps {
  currentModelId: string | null;
  hasEnforcerRegions: boolean;
  lastPipelineResult: PipelineExecutionResult | null;
  failedCandidates: readonly FailedPlacementCandidate[];
  activeFailureIndex: number | null;
  isolatedStage?: string | null;
}

export const CandidateDiagnosticsBar: React.FC<CandidateDiagnosticsBarProps> = ({
  currentModelId, hasEnforcerRegions, lastPipelineResult, failedCandidates, activeFailureIndex,
}) => {
  const { _ } = useLingui();
  const isDirtySinceBuild = useModelDirtySinceBuild(currentModelId);

  const instantMode = useSupportPainterStore((s) => s.instantMode);
  const setInstantMode = useSupportPainterStore((s) => s.setInstantMode);
  const setActiveFailureIndex = useSupportPainterStore((s) => s.setActiveFailureIndex);
  const setFailedCandidates = useSupportPainterStore((s) => s.setFailedCandidates);
  const clearStagingPreview = useSupportPainterStore((s) => s.clearStagingPreview);

  const handlePreview = () => {
    if (!currentModelId) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (!ctx) return;
    previewSupportsFromPainter(currentModelId, ctx.mesh);
  };

  const handleBuild = () => {
    if (!currentModelId) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (!ctx) return;
    buildSupportsFromPainter(currentModelId, ctx.mesh);
  };

  const handleToggleInstantMode = (next: boolean) => {
    setInstantMode(next);
    if (!next || !currentModelId) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (!ctx) return;
    const s = useSupportPainterStore.getState();
    const modelRegions = s.currentModelId === currentModelId ? s.regions : (s.regionsByModel.get(currentModelId) ?? []);
    const modelSlots = s.currentModelId === currentModelId ? s.slots : (s.slotsByModel.get(currentModelId) ?? s.slots);
    const modelSlotConfigs = s.currentModelId === currentModelId ? s.slotConfigs : (s.slotConfigsByModel.get(currentModelId) ?? s.slotConfigs);
    const visibleEnforcers = modelRegions.filter(
      (r) => r.slotId !== 0 && !modelSlotConfigs[r.slotId]?.isBlocker && isEffectiveRegionVisible(r, modelSlots),
    );
    if (visibleEnforcers.length === 0) return;
    const supportSnap = getSupportSnapshot();
    const unbuiltIds = visibleEnforcers.filter((r) => countLinkedSupportsForRoi(supportSnap, r.id) === 0).map((r) => r.id);
    const targetIds = unbuiltIds.length > 0 ? unbuiltIds : (isModelDirtySinceBuild(currentModelId) ? visibleEnforcers.map((r) => r.id) : []);
    if (targetIds.length > 0) {
      buildSupportsFromPainter(currentModelId, ctx.mesh, { regionIds: targetIds, replaceExistingRoiSupports: true });
    }
  };

  const focusFailureAt = (nextIndex: number) => {
    if (failedCandidates.length === 0) return;
    const wrapped = (nextIndex + failedCandidates.length) % failedCandidates.length;
    setActiveFailureIndex(wrapped);
    const target = failedCandidates[wrapped];
    const ctx = getPainterViewportContext(currentModelId);
    if (target && ctx?.controls) {
      animateFocusToWorldPoint(target.candidate.position, ctx.camera, ctx.controls, { normal: target.candidate.normal });
    }
  };

  const currentFailureIdx = activeFailureIndex ?? 0;
  const activeFailure = failedCandidates[currentFailureIdx];

  return (
    <div
      data-testid="candidate-diagnostics-bar"
      className="flex flex-col gap-1.5 rounded-md border p-2"
      style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center gap-1.5">
        <Button variant="secondary" size="sm" data-testid="preview-candidates-btn" disabled={!currentModelId || !hasEnforcerRegions} onClick={handlePreview} className="flex-1 gap-1">
          <Eye className="w-3.5 h-3.5" />
          <Trans>Preview</Trans>
        </Button>
        <Button variant="primary" size="sm" data-testid="build-supports-btn" disabled={!currentModelId || !hasEnforcerRegions} onClick={handleBuild} className="flex-1 gap-1 relative">
          <Hammer className="w-3.5 h-3.5" />
          <Trans>Build Supports</Trans>
          {isDirtySinceBuild && (
            <span
              data-testid="build-dirty-dot"
              aria-hidden="true"
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ backgroundColor: 'var(--indicator)' }}
            />
          )}
        </Button>
        {lastPipelineResult && (
          <IconButton variant="ghost" size="xs" data-testid="clear-staging-btn" aria-label={_(msg`Clear candidate preview`)} title={_(msg`Clear candidate preview`)} onClick={() => clearStagingPreview(currentModelId ?? undefined)}>
            <X className="w-3.5 h-3.5" />
          </IconButton>
        )}
      </div>

      <PainterLitToggle
        data-testid="instant-mode-toggle"
        checked={instantMode}
        onChange={handleToggleInstantMode}
        size="sm"
        className="w-full justify-between"
        label={_(msg`Instant Mode`)}
        title={_(msg`Automatically build supports for each painted region`)}
      >
        <span className="inline-flex items-center gap-1">
          <Zap className="w-3 h-3" />
          <Trans>Instant Mode</Trans>
        </span>
        <span>{instantMode ? <Trans>On</Trans> : <Trans>Off</Trans>}</span>
      </PainterLitToggle>

      {failedCandidates.length > 0 && (
        <div data-testid="failure-diagnostics-strip" className="flex flex-col gap-1 rounded border p-1.5 text-[10.5px]" style={{ background: 'var(--surface-0)', borderColor: 'var(--danger)' }}>
          <div className="flex items-center justify-between gap-1">
            <span className="flex items-center gap-1 font-semibold" style={{ color: 'var(--danger)' }}>
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span className="font-mono tabular-nums">{formatFailedBadge(failedCandidates.length, _)}</span>
            </span>
            <div className="flex items-center gap-1">
              <span className="font-mono tabular-nums text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {currentFailureIdx + 1}/{failedCandidates.length}
              </span>
              <IconButton variant="ghost" size="xs" data-testid="failure-prev-btn" aria-label={_(msg`Previous failed candidate`)} onClick={() => focusFailureAt(currentFailureIdx - 1)}>
                <ChevronLeft className="w-3.5 h-3.5" />
              </IconButton>
              <IconButton variant="ghost" size="xs" data-testid="failure-next-btn" aria-label={_(msg`Next failed candidate`)} onClick={() => focusFailureAt(currentFailureIdx + 1)}>
                <ChevronRight className="w-3.5 h-3.5" />
              </IconButton>
              <Button variant="secondary" size="xs" data-testid="failure-clear-btn" onClick={() => setFailedCandidates([], currentModelId ?? undefined)}>
                <Trans>Clear</Trans>
              </Button>
            </div>
          </div>
          {activeFailure && (
            <div className="truncate text-[10px]" style={{ color: 'var(--text-muted)' }}>{activeFailure.reason}</div>
          )}
        </div>
      )}
    </div>
  );
};
