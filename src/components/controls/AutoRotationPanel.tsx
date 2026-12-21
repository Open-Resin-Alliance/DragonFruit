"use client";

import React from 'react';
import * as THREE from 'three';
import { useLingui } from '@lingui/react';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Button, Card, CardHeader, Select } from '@/components/atoms';
import { PanelCollapseToggle } from '@/components/atoms/PanelCollapseToggle';
import { useFloatingPanelCollapse } from '@/components/layout/FloatingPanelStack';
import { getModelSourceMesh } from '@/supports/autoSupport/meshStore';
import {
  suggestOrientationForGeometry,
  composeOrientationDelta,
  summarizeOrientationSuggestion,
  type OrientationObjective,
  type OrientationPreviewMetric,
  type OrientationSuggestion,
} from '@/supports/autoSupport/orientationAdvisor';
import type { OrientationToastReport } from '@/features/notifications/useEditorToasts';
import {
  clearSupportBlockers,
  getSupportBlockedTriangles,
  setSupportBlockerBrushSizeMm,
  SUPPORT_BLOCKER_BRUSH_MIN_MM,
  SUPPORT_BLOCKER_BRUSH_MAX_MM,
} from '@/supports/autoSupport/supportBlockers';
import { useSupportBlockerView } from '@/features/support-blockers/useSupportBlockerView';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getRaftSettingsForModel } from '@/supports/Rafts/Crenelated/RaftState';
import { withCleanup } from '@/utils/compilerControlFlow';

/** Set while an orient sweep runs. Page-level overlay reads this to show the
 *  "Orienting Model" modal. Module-level (not state) so the panel can flip it
 *  around the synchronous sweep; the page subscribes via the stable getter.
 *  Mirrors the auto-support busy chain in AutoSupportPanel. */
let _orientationBusy = false;
const _orientationBusyListeners = new Set<() => void>();

export function getOrientationBusy(): boolean { return _orientationBusy; }
export function subscribeOrientationBusy(fn: () => void): () => void {
  _orientationBusyListeners.add(fn);
  return () => _orientationBusyListeners.delete(fn);
}
function setOrientationBusy(v: boolean): void {
  if (_orientationBusy !== v) {
    _orientationBusy = v;
    for (const fn of _orientationBusyListeners) fn();
  }
}

/** Elapsed timer for the orient busy modal. Mounts with the modal so the
 *  interval lifetime matches visibility exactly (same shape as the islands
 *  timer: 250 ms ticks, m:ss label). */
export function OrientElapsed() {
  const [sec, setSec] = React.useState(0);
  React.useEffect(() => {
    const startedAt = Date.now();
    const id = window.setInterval(() => setSec(Math.floor((Date.now() - startedAt) / 1000)), 250);
    return () => window.clearInterval(id);
  }, []);
  const minutes = Math.floor(sec / 60);
  const seconds = sec % 60;
  const elapsed = `${minutes}:${seconds.toString().padStart(2, '0')}`;
  return <Trans>Elapsed: {elapsed}</Trans>;
}

/** Module-level labels (React Compiler must not rename Lingui locals). */
const TITLE = msg`Auto Orientation (Beta)`;
const ORIENT = msg`Orient Model`;
const OPT_SUPPORTS = msg`Fewest Supports`;
const OPT_HEIGHT = msg`Shortest Print Time`;
const OPT_SCARRING = msg`Least Scarring`;
const NO_MODEL = msg`Load a model to get an orientation suggestion.`;
const NO_GEOMETRY = msg`Active model has no readable geometry.`;
const BLOCKERS = msg`Blockers`;
const CLEAR_BLOCKERS = msg`Clear`;
const DONE_BLOCKERS = msg`Done`;
const PAINT_LEAD = msg`Paint areas to keep support-free. Orientation avoids them.`;
const BLOCKERS_HINT = msg`Paint nogo areas for supports. Blocked contact is refused when generating supports and avoided when orienting.`;
const PAINT_TITLE = msg`Blocker Painting Mode`;
const BLOCKER_ACTION_TEXT = { color: 'var(--accent-secondary-action-color)', fontWeight: 600 } as const;
const BRUSH_SIZE = msg`Brush Size`;
const ESTIMATED_ORIENTATION = msg`Estimated orientation`;
const ESTIMATED_IMPROVEMENT = msg`Estimated improvement`;
const LARGEST_TRADEOFF = msg`Largest trade-off`;
const ESTIMATE_ONLY = msg`Estimate only — supports are generated after applying.`;
const APPLY_ORIENTATION = msg`Apply`;
const KEEP_CURRENT_ORIENTATION = msg`Keep current`;
const ORIENTATION_METRIC_LABELS: Record<OrientationPreviewMetric, MessageDescriptor> = {
  overhangAreaMm2: msg`Contact-area proxy`,
  scarAreaMm2: msg`Scar-weighted contact proxy`,
  cupAreaMm2: msg`Suction-cup area proxy`,
  blockedAreaMm2: msg`Blocked contact area proxy`,
  heightMm: msg`Print height`,
  footprintMm2: msg`Footprint area`,
};

export interface AutoRotationPanelProps {
  activeModelId?: string;
  /** Live scene rotation (world frame the suggestion is computed in). */
  currentRotation?: THREE.Euler;
  /** Scene-owned apply: moves the model AND its supports, with history. */
  onApplyRotation?: (modelId: string, rotation: THREE.Euler) => void;
  /** Display name for the toast receipt; falls back to the model id. */
  activeModelName?: string;
  /** Shell-toast receipt for the orient run (data only — the stack renders it). */
  onOrientationReport?: (report: Omit<OrientationToastReport, 'id'>) => void;
  /**
   * Gate before a destructive apply: receives the apply continuation. Returns
   * true when the apply may run immediately (no dialog); false means the gate
   * kept the continuation and will run it after confirm. Absent → apply directly.
   */
  onBeforeOrientApply?: (continueApply: () => void) => boolean;
  /** Whether the scene is in support-blocker paint mode. */
  blockersActive?: boolean;
  /** Toggles support-blocker paint mode in the scene. */
  onToggleBlockers?: () => void;
}
export function AutoRotationPanel({ activeModelId, activeModelName, currentRotation, onApplyRotation, onOrientationReport, onBeforeOrientApply, blockersActive, onToggleBlockers }: AutoRotationPanelProps) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  // Named exactly as the ICU placeholders in the blocker hint below: the Trans
  // macro takes the placeholder names from these identifiers.
  const clearLabel = _(CLEAR_BLOCKERS);
  const doneLabel = _(DONE_BLOCKERS);
  const [expanded, setExpanded] = useFloatingPanelCollapse(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [pendingSuggestion, setPendingSuggestion] = React.useState<OrientationSuggestion | null>(null);
  const [objective, setObjective] = React.useState<OrientationObjective>('supports');
  // The active model's blocked-triangle count drives Clear.
  const blockerView = useSupportBlockerView();
  const brushSizeMm = blockerView.brushSizeMm;
  const blockedCount = activeModelId ? blockerView.masks.get(activeModelId)?.count ?? 0 : 0;

  // A new model or goal clears a stale error.
  React.useEffect(() => {
    setError(null);
    setPendingSuggestion(null);
  }, [activeModelId, objective]);

  const handleOrient = React.useCallback(() => {
    setError(null);
    setPendingSuggestion(null);
    if (!activeModelId) {
      setError(_(NO_MODEL));
      return;
    }
    if (!onApplyRotation) return;
    setBusy(true);
    setOrientationBusy(true);
    // Let the modal paint before the synchronous sweep blocks the thread.
    requestAnimationFrame(() => {
      setTimeout(() => {
        return withCleanup(() => {
          const mesh = getModelSourceMesh(activeModelId);
          const position = mesh?.geometry?.attributes?.position;
          if (!mesh || !position) {
            setError(_(NO_GEOMETRY));
            return;
          }
          // Orient in world frame: bake the model's live scene rotation into a
          // throwaway copy (never mutate the live geometry).
          const baked = new Float32Array(position.array as ArrayLike<number>);
          if (currentRotation) {
            const v = new THREE.Vector3();
            for (let i = 0; i < baked.length; i += 3) {
              v.set(baked[i], baked[i + 1], baked[i + 2]).applyEuler(currentRotation);
              baked[i] = v.x;
              baked[i + 1] = v.y;
              baked[i + 2] = v.z;
            }
          }
          const index = (mesh.geometry.index?.array as ArrayLike<number> | undefined) ?? null;
          const blocked = getSupportBlockedTriangles(activeModelId);
          const hasRaft = getRaftSettingsForModel(activeModelId).bottomMode !== 'off';
          const result = suggestOrientationForGeometry(
            { attributes: { position: { array: baked } }, index },
            { objective, hasRaft, ...(blocked.size > 0 ? { blockedTriangleIndices: blocked } : {}) },
          );
          if (!result) {
            setError(_(NO_GEOMETRY));
            return;
          }
          // The scene apply path records history unconditionally, so only
          // offer a strict improvement — never a no-op rotation.
          const improved =
            objective === 'height'
              ? result.suggested.heightMm < result.baseline.heightMm
              : result.suggested.cost < result.baseline.cost;
          if (!improved) {
            onOrientationReport?.({
              status: 'already-optimal',
              modelName: activeModelName ?? activeModelId,
            });
            return;
          }
          // Preview first: moving the model and its supports stays an explicit
          // Apply after the user compares the estimate with its trade-off.
          setPendingSuggestion(result);
        }, () => {
          setBusy(false);
          setOrientationBusy(false);
        });
      }, 0);
    });
  }, [activeModelId, activeModelName, currentRotation, objective, onApplyRotation, onOrientationReport, onBeforeOrientApply, _]);

  const applyPendingSuggestion = React.useCallback(() => {
    if (!pendingSuggestion || !activeModelId || !onApplyRotation) return;
    // Compose in the canonical frame (see composeOrientationDelta) so
    // the scene path moves supports along and records history.
    const doApply = () => {
      onApplyRotation(activeModelId, composeOrientationDelta(currentRotation, pendingSuggestion.rotXDeg, pendingSuggestion.rotYDeg));
      onOrientationReport?.({
        status: 'applied',
        modelName: activeModelName ?? activeModelId,
      });
      setPendingSuggestion(null);
    };
    if (!onBeforeOrientApply || onBeforeOrientApply(doApply)) doApply();
  }, [pendingSuggestion, activeModelId, currentRotation, onApplyRotation, onOrientationReport, activeModelName, onBeforeOrientApply]);

  const pendingPreview = pendingSuggestion
    ? summarizeOrientationSuggestion(pendingSuggestion, objective)
    : null;

  return (
    <Card>
      <CardHeader
        left={(
          <>
            <PanelCollapseToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} />
            <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>{_(TITLE)}</h3>
          </>
        )}
      />

      {expanded && (
        <div className="px-2.5 pb-3 space-y-2.5">
          {blockersActive ? (
            <div
              className="rounded-md border p-2 space-y-1.5 text-center min-h-[4.5rem] box-border"
              style={{
                borderColor: 'var(--accent-secondary-action-border)',
                background: 'var(--accent-secondary-action-bg-92)',
              }}
            >
              <div className="ui-meta font-semibold" style={BLOCKER_ACTION_TEXT}>{_(PAINT_TITLE)}</div>
              <div className="flex items-start justify-center min-h-8">
                <p className="text-[10px] leading-snug line-clamp-2" style={{ color: 'var(--text-muted)' }}>
                  {_(PAINT_LEAD)}<br />
                  <Trans comment="Sits under the Blocker Painting Mode heading. {clearLabel} and {doneLabel} are the Clear and Done button labels; keep them as placeholders so the two always match the buttons.">
                    Press <span style={BLOCKER_ACTION_TEXT}>{clearLabel}</span> to reset all, or <span style={BLOCKER_ACTION_TEXT}>{doneLabel}</span> to apply.
                  </Trans>
                </p>
              </div>
            </div>
          ) : (
            <div className="flex gap-1.5">
              <Button
                type="button"
                onClick={() => { void handleOrient(); }}
                disabled={busy || !activeModelId}
                size="auto"
                className="flex-1 !h-8 text-[11px] disabled:opacity-50"
                style={{
                  borderColor: 'var(--accent)',
                  background: 'color-mix(in srgb, var(--accent), var(--surface-0) 86%)',
                  color: 'var(--accent)',
                }}
              >
                {busy ? _(msg`Analyzing…`) : _(ORIENT)}
              </Button>
              <Button
                type="button"
                onClick={() => { onToggleBlockers?.(); }}
                disabled={busy || !activeModelId || !onToggleBlockers}
                variant="secondary"
                size="auto"
                className="flex-1 !h-8 text-[11px] disabled:opacity-50"
                title={_(BLOCKERS_HINT)}
              >
                {_(BLOCKERS)}
              </Button>
            </div>
          )}
          {blockersActive ? (
            <div className="flex flex-col gap-1">
              <label className="ui-meta flex justify-between">
                <span>{_(BRUSH_SIZE)}</span>
                <span>{fmt.quantity(brushSizeMm, 1, 'mm')}</span>
              </label>
              <input
                type="range"
                min={SUPPORT_BLOCKER_BRUSH_MIN_MM}
                max={SUPPORT_BLOCKER_BRUSH_MAX_MM}
                step={0.5}
                value={brushSizeMm}
                onChange={(e) => setSupportBlockerBrushSizeMm(parseFloat(e.target.value))}
                disabled={busy || !activeModelId}
                className="ui-range"
              />
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <Select
                style={{ textAlign: 'center', background: 'var(--surface-1)' }}
                value={objective}
                onChange={(e) => setObjective(e.target.value as OrientationObjective)}
                disabled={busy || !activeModelId}
              >
                <option value="supports">{_(OPT_SUPPORTS)}</option>
                <option value="height">{_(OPT_HEIGHT)}</option>
                <option value="scarring">{_(OPT_SCARRING)}</option>
              </Select>
            </div>
          )}
          {blockersActive && (
            <div className="flex gap-1.5">
              <Button
                type="button"
                onClick={() => { if (activeModelId) clearSupportBlockers(activeModelId); }}
                disabled={busy || blockedCount === 0}
                variant="secondary"
                size="auto"
                className="flex-1 !h-8 text-[11px] disabled:opacity-50"
              >
                {_(CLEAR_BLOCKERS)}
              </Button>
              <Button
                type="button"
                onClick={() => { onToggleBlockers?.(); }}
                disabled={busy}
                variant="accent"
                size="auto"
                className="flex-1 !h-8 text-[11px] disabled:opacity-50"
              >
                {_(DONE_BLOCKERS)}
              </Button>
            </div>
          )}

          {!blockersActive && pendingPreview && pendingSuggestion && (
            <div
              className="rounded-md border p-2 space-y-1.5 text-[10px] leading-snug"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-muted)' }}
            >
              <div className="ui-meta font-semibold" style={{ color: 'var(--text-strong)' }}>
                {_(ESTIMATED_ORIENTATION)}
              </div>
              <div className="flex justify-between gap-1.5">
                <span>{_(ESTIMATED_IMPROVEMENT)} · {_(ORIENTATION_METRIC_LABELS[pendingPreview.primary.metric])}</span>
                <span style={{ color: 'var(--text-strong)' }}>
                  {fmt.quantity(pendingPreview.primary.before, pendingPreview.primary.unit === 'mm' ? 1 : 1, pendingPreview.primary.unit)}
                  {' → '}
                  {fmt.quantity(pendingPreview.primary.after, pendingPreview.primary.unit === 'mm' ? 1 : 1, pendingPreview.primary.unit)}
                </span>
              </div>
              {pendingPreview.tradeoff && (
                <div className="flex justify-between gap-1.5">
                  <span>{_(LARGEST_TRADEOFF)} · {_(ORIENTATION_METRIC_LABELS[pendingPreview.tradeoff.metric])}</span>
                  <span style={{ color: 'var(--text-strong)' }}>
                    {fmt.quantity(pendingPreview.tradeoff.before, 1, pendingPreview.tradeoff.unit)}
                    {' → '}
                    {fmt.quantity(pendingPreview.tradeoff.after, 1, pendingPreview.tradeoff.unit)}
                  </span>
                </div>
              )}
              <p>{_(ESTIMATE_ONLY)}</p>
              <div className="flex gap-1.5">
                <Button
                  type="button"
                  onClick={applyPendingSuggestion}
                  size="auto"
                  className="flex-1 !h-7 text-[10px]"
                >
                  {_(APPLY_ORIENTATION)}
                </Button>
                <Button
                  type="button"
                  onClick={() => setPendingSuggestion(null)}
                  variant="secondary"
                  size="auto"
                  className="flex-1 !h-7 text-[10px]"
                >
                  {_(KEEP_CURRENT_ORIENTATION)}
                </Button>
              </div>
            </div>
          )}

          {error && (
            <p className="text-[11px]" style={{ color: '#f87171' }}>{error}</p>
          )}
        </div>
      )}
    </Card>
  );
}
