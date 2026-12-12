'use client';

import React, { useMemo, useState } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, Eye, Hammer, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton, Toggle } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { buildSupportsFromPainter, previewSupportsFromPainter } from '../builder/painterSupportBuilder';
import type { FailedPlacementCandidate, ModifierOperationType, PipelineExecutionResult } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { animateFocusToWorldPoint, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { useModelDirtySinceBuild } from '../viewport/viewportHoverState';

type TranslateFn = (descriptor: MessageDescriptor) => string;

const STAGE_CHIPS: ReadonlyArray<{ key: ModifierOperationType; label: MessageDescriptor; color: string }> = [
  { key: 'minima', label: msg`Minima`, color: '#38BDF8' },
  { key: 'perimeter', label: msg`Perimeter`, color: '#34D399' },
  { key: 'infill', label: msg`Infill`, color: '#A78BFA' },
];

const chipStyle = (active: boolean): React.CSSProperties => ({
  background: active ? 'var(--surface-2)' : 'var(--surface-0)',
  borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
  color: active ? 'var(--text-strong)' : 'var(--text-muted)',
});

function formatFailedBadge(count: number, translate: TranslateFn): string {
  return translate(msg`${count} failed`);
}
function formatBuildSummary(placed: number, braces: number, failed: number, translate: TranslateFn): string {
  return failed > 0
    ? translate(msg`Built ${placed} supports (${braces} braces, ${failed} failed)`)
    : translate(msg`Built ${placed} supports (${braces} braces)`);
}
function formatDurationMs(ms: number, translate: TranslateFn): string {
  const rounded = Math.round(ms);
  return translate(msg`${rounded} ms`);
}
function formatBlockedSuppressed(suppressed: number, blocked: number, translate: TranslateFn): string {
  return translate(msg`${suppressed} suppressed · ${blocked} blocked`);
}

export interface CandidateDiagnosticsBarProps {
  currentModelId: string | null;
  hasEnforcerRegions: boolean;
  lastPipelineResult: PipelineExecutionResult | null;
  failedCandidates: readonly FailedPlacementCandidate[];
  activeFailureIndex: number | null;
  isolatedStage: string | null;
}

export const CandidateDiagnosticsBar: React.FC<CandidateDiagnosticsBarProps> = ({
  currentModelId, hasEnforcerRegions, lastPipelineResult, failedCandidates, activeFailureIndex, isolatedStage,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const isDirtySinceBuild = useModelDirtySinceBuild(currentModelId);

  const autoBraceGeneratedSupports = useSupportPainterStore((s) => s.autoBraceGeneratedSupports);
  const setAutoBraceGeneratedSupports = useSupportPainterStore((s) => s.setAutoBraceGeneratedSupports);
  const setIsolatedStage = useSupportPainterStore((s) => s.setIsolatedStage);
  const setActiveFailureIndex = useSupportPainterStore((s) => s.setActiveFailureIndex);
  const setFailedCandidates = useSupportPainterStore((s) => s.setFailedCandidates);
  const clearStagingPreview = useSupportPainterStore((s) => s.clearStagingPreview);

  const stageCounts = useMemo(() => {
    const counts: Record<ModifierOperationType, number> = { minima: 0, perimeter: 0, infill: 0 };
    if (lastPipelineResult) {
      for (const c of lastPipelineResult.acceptedCandidates) counts[c.stage] = (counts[c.stage] ?? 0) + 1;
    }
    return counts;
  }, [lastPipelineResult]);

  const handlePreview = () => {
    if (!currentModelId) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (!ctx) { setStatusMessage(_(msg`Viewport mesh unavailable for preview.`)); return; }
    previewSupportsFromPainter(currentModelId, ctx.mesh);
    setStatusMessage(null);
  };

  const handleBuild = () => {
    if (!currentModelId) return;
    const ctx = getPainterViewportContext(currentModelId);
    if (!ctx) { setStatusMessage(_(msg`Viewport mesh unavailable for build.`)); return; }
    const out = buildSupportsFromPainter(currentModelId, ctx.mesh);
    setStatusMessage(formatBuildSummary(out.placedCount, out.bracesAdded, out.failedCandidates.length, _));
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
      <div className="flex items-center justify-between gap-2 text-[10.5px]">
        <span style={{ color: 'var(--text-muted)' }}><Trans>Auto-Brace</Trans></span>
        <Toggle
          size="sm"
          data-testid="auto-brace-toggle"
          label={_(msg`Auto-Brace`)}
          checked={autoBraceGeneratedSupports}
          onChange={setAutoBraceGeneratedSupports}
        />
      </div>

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
          <IconButton variant="ghost" size="xs" data-testid="clear-staging-btn" aria-label={_(msg`Clear candidate preview`)} title={_(msg`Clear candidate preview`)} onClick={() => { clearStagingPreview(currentModelId ?? undefined); setStatusMessage(null); }}>
            <X className="w-3.5 h-3.5" />
          </IconButton>
        )}
      </div>

      {lastPipelineResult && (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1" data-testid="stage-breadcrumb-chips">
            <button type="button" data-testid="stage-chip-all" aria-pressed={isolatedStage === null} onClick={() => setIsolatedStage(null)} className="flex items-center gap-1 h-5 px-1.5 rounded border text-[10px] font-medium" style={chipStyle(isolatedStage === null)}>
              <span><Trans>All</Trans></span>
              <span className="font-mono tabular-nums">{fmt.number(lastPipelineResult.acceptedCandidates.length)}</span>
            </button>
            {STAGE_CHIPS.map((chip) => {
              const active = isolatedStage === chip.key;
              return (
                <button key={chip.key} type="button" data-testid={`stage-chip-${chip.key}`} aria-pressed={active} onClick={() => setIsolatedStage(active ? null : chip.key)} className="flex items-center gap-1 h-5 px-1.5 rounded border text-[10px] font-medium" style={chipStyle(active)}>
                  <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: chip.color }} />
                  <span>{_(chip.label)}</span>
                  <span className="font-mono tabular-nums">{fmt.number(stageCounts[chip.key])}</span>
                </button>
              );
            })}
            <span className="ml-auto font-mono tabular-nums text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
              {formatDurationMs(lastPipelineResult.totalDurationMs, _)}
            </span>
          </div>
          <div className="font-mono tabular-nums text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
            {formatBlockedSuppressed(lastPipelineResult.suppressedCandidates.length, lastPipelineResult.blockedCandidates.length, _)}
          </div>
        </div>
      )}

      {statusMessage && (
        <div data-testid="build-status-message" className="text-[10.5px] font-medium" style={{ color: 'var(--text-strong)' }}>
          {statusMessage}
        </div>
      )}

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
