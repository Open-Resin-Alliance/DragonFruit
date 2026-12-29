"use client";

import React from 'react';
import type * as THREE from 'three';
import { createPortal } from 'react-dom';
import { Pencil, Settings2, X } from 'lucide-react';
import { useLingui } from '@lingui/react';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Button, Card, CardHeader, IconButton } from '@/components/atoms';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { PanelCollapseToggle } from '@/components/atoms/PanelCollapseToggle';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { useFloatingPanelCollapse } from '@/components/layout/FloatingPanelStack';
import type { UseIslandsReturn } from '@/volumeAnalysis/Islands/useIslands';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { clearModelFrameStress, clearModelPrintability, clearModelToppleRisk, effectiveOverhangSelfSupportAngleDeg, forestReportToText, runAutoPlaceInWorker, setModelAnalysisReports, setModelFrameStress, setModelToppleRisk } from '@/supports/autoSupport';
import type { AutoPlaceProgress } from '@/supports/autoSupport/autoPlaceProgress';
import type { AutoPlaceStatus, SizingDebugInfo, ForestReport } from '@/supports/autoSupport';
import { getSettings, subscribeToSettings, updateAutoSupportDiagnostic, updateDebugSimpleSupportRender } from '@/supports/Settings/state';
import { withAvailableStructureStyle } from '@/supports/autoSupport/settings';
import {
  getActiveAutoSupportPresetId,
  getAutoSupportPresetsServerSnapshot,
  getAutoSupportPresetsSnapshot,
  subscribeToAutoSupportPresets,
} from '@/supports/Settings/autoSupportPresets';
import { cloneSupportState, getSnapshot, getSupportCollectionsSnapshot, removeSupportEntitiesForModel, setSnapshot, type SupportCollections } from '@/supports/state';
import { SUPPORT_STATE_TYPES, type SupportCollectionKey } from '@/supports/supportTypeRegistry';
import type { SupportState } from '@/supports/types';
import { AutoSupportSettingsBody } from './autoSupport/AutoSupportSettingsBody';
import { AutoSupportRunDiagnostics } from './autoSupport/AutoSupportRunDiagnostics';
import { AutoSupportPresetSelect } from './autoSupport/AutoSupportPresetSelect';
import { AutoSupportActionsRow } from './autoSupport/AutoSupportActionsRow';
import { cancelAutoSupportRun as cancelWorkerAutoSupportRun, warmAutoPlaceWorker } from '@/supports/autoSupport/autoPlaceWorkerClient';
import {
  autoSupportNativePrecomputeOptions,
  prepareNativeAutoSupportPrecompute,
} from '@/supports/autoSupport/nativePrecompute';
import { getModelMesh } from '@/supports/autoSupport/meshStore';
import { runBatchAutoSupports, type AutoSupportBatchStatus } from '@/supports/autoSupport/batchAutoSupport';
import { scanModelStructuralIslands } from '@/volumeAnalysis/Islands/modelIslandScan';
import {
  getSupportSingleObjectFocus,
  getSupportSingleObjectFocusServerSnapshot,
  resolveSupportBatchTargetModelIds,
  subscribeSupportSingleObjectFocus,
} from '@/supports/Settings/supportFocusState';
import { isTauriRuntime } from '@/utils/tauriRuntime';
import { selectAutoSupportPreset, useAutoSupportDialogChanges } from './autoSupport/AutoSupportPresets';
import { AUTO_SUPPORT_SECTION_CARD, TIER_HINTS } from './autoSupport/autoSupportPanelTabs';
/** Set to true while auto-support is busy (scanning or placing).
 *  Page-level overlay reads this to show the "Generating Supports"
 *  full-screen modal, matching the native island-scan modal style. */
let _autoSupportBusy = false;
const _busyListeners = new Set<() => void>();

let _autoSupportBatchStatus: AutoSupportBatchStatus | null = null;
const _batchStatusListeners = new Set<() => void>();
let _autoSupportBatchActive = false;
let _autoSupportBatchCancelled = false;

export function getAutoSupportBatchStatus(): AutoSupportBatchStatus | null {
  return _autoSupportBatchStatus;
}
export function subscribeAutoSupportBatchStatus(fn: () => void): () => void {
  _batchStatusListeners.add(fn);
  return () => _batchStatusListeners.delete(fn);
}
function setAutoSupportBatchStatus(status: AutoSupportBatchStatus | null) {
  _autoSupportBatchStatus = status;
  for (const fn of _batchStatusListeners) fn();
}

export function getAutoSupportBusy(): boolean { return _autoSupportBusy; }
export function subscribeAutoSupportBusy(fn: () => void): () => void {
  _busyListeners.add(fn);
  return () => _busyListeners.delete(fn);
}
function setAutoSupportBusy(v: boolean) {
  if (_autoSupportBusy !== v) {
    _autoSupportBusy = v;
    // The progress belongs to the run, so it goes when the run does.
    if (!v) {
      setAutoSupportProgress(null);
      setAutoSupportBatchStatus(null);
    }
    for (const fn of _busyListeners) fn();
  }
}

/** What the worker last reported, for the modal's progress bar. `null` while
 *  nothing is known (before the run starts, or after it ends). */
let _autoSupportProgress: AutoPlaceProgress | null = null;
const _progressListeners = new Set<() => void>();

export function getAutoSupportProgress(): AutoPlaceProgress | null { return _autoSupportProgress; }
export function cancelAutoSupportRun(): boolean {
  let cancelled = cancelWorkerAutoSupportRun();
  if (_autoSupportBatchActive) {
    _autoSupportBatchCancelled = true;
    cancelled = true;
  }
  if (cancelled) setAutoSupportBusy(false);
  return cancelled;
}
export function subscribeAutoSupportProgress(fn: () => void): () => void {
  _progressListeners.add(fn);
  return () => _progressListeners.delete(fn);
}
export function setAutoSupportProgress(p: AutoPlaceProgress | null) {
  _autoSupportProgress = p;
  for (const fn of _progressListeners) fn();
}

/** Set to true while auto-support is driving its own scan, so the
 *  native island-scan overlay can be suppressed. */
export let autoSupportDrivingScan = false;

/**
 * Returns true if the model has any existing supports across all support types
 * (trunks, branches, leaves, sticks, twigs, stumps, braces, kickstands),
 * checking either the entity's modelId or its referenced root's modelId.
 */
export function modelHasExistingSupports(snap: SupportState, modelId: string): boolean {
  for (const descriptor of SUPPORT_STATE_TYPES) {
    const collection = snap[descriptor.location.key as SupportCollectionKey];
    if (!collection) continue;
    for (const entity of Object.values(collection)) {
      const e = entity as unknown as { modelId?: string; rootId?: string };
      if (e.modelId === modelId || (e.rootId && snap.roots?.[e.rootId]?.modelId === modelId)) {
        return true;
      }
    }
  }
  return false;
}

export function prepareReplaceSupports(modelId: string): { replaceBefore: SupportState; removedCount: number } {
  const replaceBefore = cloneSupportState(getSnapshot());
  const removedCount = removeSupportEntitiesForModel(modelId);
  return { replaceBefore, removedCount };
}

export function handleReplaceSupportsOutcome(
  replaceBefore: SupportState | null,
  result?: { changed: boolean } | null,
): void {
  if (!replaceBefore || result?.changed) return;
  // Replace placed nothing. Keep the supports that were already there instead
  // of leaving the model stripped; the user can still clear them explicitly.
  setSnapshot(replaceBefore);
  console.warn('[AutoSupport] Replacement placed no supports; kept the previous supports.');
}

export function handleReplaceSupportsError(
  replaceBefore: SupportState | null,
  _error: unknown,
  expectedCollections?: SupportCollections,
): void {
  if (!replaceBefore) return;
  if (expectedCollections && getSupportCollectionsSnapshot() !== expectedCollections) {
    console.warn('[AutoSupport] Keeping newer support edits instead of restoring the pre-replace state.');
    return;
  }
  setSnapshot(replaceBefore);
}

export function computeAutoSupportIslandSummary(
  islands: readonly DetectedIsland[] | undefined,
): { voxel: number; minima: number; total: number } {
  if (!islands || islands.length === 0) return { voxel: 0, minima: 0, total: 0 };
  let voxel = 0;
  let minima = 0;
  for (const i of islands) {
    if (i.source === 'voxel') {
      voxel++;
    } else if (i.source === 'minima' && i.class !== 'intersection') {
      minima++;
    }
  }
  return { voxel, minima, total: voxel + minima };
}

interface AutoSupportPanelProps {
  islands: UseIslandsReturn;
  hasGeometry: boolean;
  activeModelId?: string;
  /** Auto-lift: the app's one flag for holding the model clear of the plate, so a
   *  support can stand under it. Owned by the transform manager and shared with
   *  the Prepare panel's own toggle (see `useTransformManager`). */
  autoLift: boolean;
  onAutoLiftChange: (enabled: boolean) => void;
  /** Resolve unapplied hollowing / hole punches before generating. Resolves
   *  false when the user went off to apply them first — the run is abandoned. */
  onBeforeRun?: () => Promise<boolean>;
  /** Resolve the model's cavity (void boundary) at run time. Read after
   *  `onBeforeRun` has applied any pending hollowing, so it must be a getter
   *  rather than a prop value captured when the panel rendered. */
  getCavityGeometry?: (modelId: string) => THREE.BufferGeometry | null;
  /** Every loaded model, so a multi-selection can be supported in one run. */
  models?: LoadedModel[];
  selectedModelIds?: string[];
  /** Per-model raft flag, matching the island scan the hook runs. */
  getModelHasRaft?: (modelId: string) => boolean;
  /**
   * Render as the body of another card: no header, no card chrome, always
   * expanded. Support Studio hosts this inside its own card when Automatic is
   * selected, and moves the settings button beside Generate.
   */
  bare?: boolean;
}

type AutoPlaceArgs = Parameters<typeof runAutoPlaceInWorker>;

const RUN_FAILED_HINT = msg`Support generation failed. Existing supports were kept. Check the log and try again.`;
const RUN_STALE_HINT = msg`Supports changed while generation ran; the result was discarded. Try again.`;
const RUN_NO_CANDIDATES_HINT = msg`No unsupported islands need supports.`;
const RUN_ALREADY_SUPPORTED_HINT = msg`Every unsupported area is already supported.`;
const RUN_DEDUP_HINT = msg`No distinct support positions remained to place.`;
const RUN_DISABLED_HINT = msg`Automatic supports are disabled in the current settings.`;
const RUN_NO_CHANGE_HINT = msg`No supports were added.`;
const RUN_REPLACE_EMPTY_HINT = msg`Replacement found no supports to place; existing supports were kept.`;
const RUN_CANCELLED_HINT = msg`Support generation was cancelled.`;
const RUN_BATCH_PARTIAL_HINT = msg`Some models could not be supported.`;
const RUN_BATCH_EMPTY_HINT = msg`No models needed supports.`;

type Translate = (descriptor: MessageDescriptor) => string;

function formatBatchRunTitle(translate: Translate, count: number): string {
  return translate(msg`Scan for islands if needed, then place automatic supports on ${count} models`);
}

export function formatBatchReplaceSubtitle(translate: Translate, existingCount: number, totalCount: number): string {
  return translate(msg`${existingCount} of ${plural(totalCount, { one: '# selected model', other: '# selected models' })} already ${plural(existingCount, { one: 'has', other: 'have' })} supports. How would you like to proceed?`);
}

function formatBatchAddTitle(translate: Translate, count: number): string {
  return translate(msg`Keep existing supports and place new ones around them on ${count} models`);
}

function formatBatchReplaceTitle(translate: Translate, count: number): string {
  return translate(msg`Delete existing supports on ${count} models and place new ones`);
}

export function autoPlaceNoopMessage(status: AutoPlaceStatus, changed: boolean): MessageDescriptor | null {
    if (changed) return null;
    switch (status) {
        case 'no-candidates':
            return RUN_NO_CANDIDATES_HINT;
        case 'already-supported':
            return RUN_ALREADY_SUPPORTED_HINT;
        case 'all-deduplicated':
            return RUN_DEDUP_HINT;
        case 'disabled':
            return RUN_DISABLED_HINT;
        case 'stale':
            return RUN_STALE_HINT;
        case 'cancelled':
            return RUN_CANCELLED_HINT;
        default:
            return RUN_NO_CHANGE_HINT;
    }
}

type SupportRunFeedback = {
    tone: 'error' | 'info';
    message: MessageDescriptor;
    detail?: string;
};

type PlannedAutoSupports =
    | { result: Awaited<ReturnType<typeof runAutoPlaceInWorker>>; error?: undefined }
    | { result: null; error: unknown };

/** Plans auto supports on the worker; returns the error with replace rollback on failure. */
async function planAutoSupports(
    list: AutoPlaceArgs[0],
    modelId: AutoPlaceArgs[1],
    onProgress: AutoPlaceArgs[3],
    cavity: AutoPlaceArgs[4],
    replaceBefore: SupportState | null,
    subVolumeBranches: AutoPlaceArgs[6],
): Promise<PlannedAutoSupports> {
  const plannedCollections = getSupportCollectionsSnapshot();
  try {
    const result = await runAutoPlaceInWorker(
      list,
      modelId,
      withAvailableStructureStyle(getSettings().autoSupport),
      onProgress,
      cavity,
      replaceBefore ?? undefined,
      subVolumeBranches,
    );
    if (result.status === 'stale') {
      console.warn('[AutoSupport] Discarding the auto-support result: supports changed while it ran.');
      return { result };
    }
    if (result.status === 'cancelled') {
      handleReplaceSupportsError(replaceBefore, new Error('cancelled'), plannedCollections);
      return { result };
    }
    handleReplaceSupportsOutcome(replaceBefore, result);
    return { result };
  } catch (e) {
    handleReplaceSupportsError(replaceBefore, e, plannedCollections);
    console.error('[AutoSupport] runAutoPlace failed:', e);
    return { result: null, error: e };
  }
}

async function executeBatchAutoSupport(params: {
  replace: boolean;
  targets: LoadedModel[];
  islands: UseIslandsReturn;
  activeModelIdRef: { current: string | undefined };
  getCavityGeometry?: (modelId: string) => THREE.BufferGeometry | null;
  getModelHasRaft?: (modelId: string) => boolean;
  isCancelled: () => boolean;
  setRunFeedback: React.Dispatch<React.SetStateAction<SupportRunFeedback | null>>;
  setSizingDebugState: React.Dispatch<React.SetStateAction<SizingDebugInfo | null>>;
  setForestReportState: React.Dispatch<React.SetStateAction<ForestReport | null>>;
}): Promise<void> {
  const { replace, targets, islands, activeModelIdRef, setRunFeedback } = params;
  const modelsById = new Map(targets.map((model) => [model.id, model]));
  try {
    const summary = await runBatchAutoSupports({
      targets: targets.map((model) => ({ id: model.id, name: model.name })),
      replace,
      scanModel: async (target, onProgress, isCancelled) => {
        const model = modelsById.get(target.id);
        if (!model) throw new Error(`Missing model ${target.id}`);
        const autoSupport = getSettings().autoSupport;
        return scanModelStructuralIslands({
          model,
          layerHeightMm: islands.layerHeightMm,
          pxMm: islands.pxMm,
          supportBufMm: islands.supportBufMm,
          connectivity: islands.connectivity,
          minimaK: islands.minimaK,
          minAreaMm2: islands.minAreaMm2,
          hasRaft: params.getModelHasRaft?.(model.id) ?? false,
          overhangSelfSupportAngleDeg: effectiveOverhangSelfSupportAngleDeg(autoSupport),
          areaPerSupport: islands.areaPerSupport,
          onProgress,
          isCancelled,
        });
      },
      placeModel: (list, modelId, onProgress, cavityGeometry, subVolumeBranches) => (
        runAutoPlaceInWorker(
          list,
          modelId,
          withAvailableStructureStyle(getSettings().autoSupport),
          (progress) => onProgress(progress),
          cavityGeometry,
          undefined,
          subVolumeBranches,
          { recordHistory: false },
        )
      ),
      getCavityGeometry: params.getCavityGeometry,
      onStatus: setAutoSupportBatchStatus,
      onProgress: (progress) => {
        if (!progress) {
          setAutoSupportProgress(null);
          return;
        }
        setAutoSupportProgress({
          phase: progress.phase ?? 'Scanning islands',
          done: progress.done,
          total: progress.total,
          phaseNumber: progress.phaseNumber,
          phaseCount: progress.phaseCount,
        });
      },
      isCancelled: params.isCancelled,
      onModelResult: (modelId, result) => {
        if (modelId !== activeModelIdRef.current) return;
        if (result.analytics?.sizingDebug) params.setSizingDebugState(result.analytics.sizingDebug);
        if (result.analytics?.forestReport) params.setForestReportState(result.analytics.forestReport);
      },
    });
    if (summary.cancelled) {
      setRunFeedback({ tone: 'info', message: RUN_CANCELLED_HINT });
      return;
    }
    if (summary.failedModels.length > 0) {
      setRunFeedback({
        tone: 'error',
        message: RUN_BATCH_PARTIAL_HINT,
        detail: summary.failedModels.map((model) => model.name).join(', '),
      });
      return;
    }
    if (summary.changedCount === 0) {
      const message = replace
        ? RUN_REPLACE_EMPTY_HINT
        : summary.skippedModels.length === summary.totalCount
          ? RUN_BATCH_EMPTY_HINT
          : RUN_NO_CHANGE_HINT;
      setRunFeedback({ tone: 'info', message });
    }
  } catch (error) {
    setRunFeedback({
      tone: 'error',
      message: RUN_FAILED_HINT,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

export function AutoSupportPanel({ islands, hasGeometry, activeModelId, autoLift, onAutoLiftChange, onBeforeRun, getCavityGeometry, models, selectedModelIds, getModelHasRaft, bare = false }: AutoSupportPanelProps) {
  const { _ } = useLingui();
  const singleObjectFocus = React.useSyncExternalStore(
    subscribeSupportSingleObjectFocus,
    getSupportSingleObjectFocus,
    getSupportSingleObjectFocusServerSnapshot,
  );
  const targetModels = React.useMemo(() => {
    const allModels = models ?? [];
    const byId = new Map(allModels.map((model) => [model.id, model]));
    return resolveSupportBatchTargetModelIds(
      allModels,
      selectedModelIds ?? [],
      activeModelId ?? null,
      singleObjectFocus,
    )
      .map((id) => byId.get(id))
      .filter((model): model is LoadedModel => Boolean(model));
  }, [models, selectedModelIds, activeModelId, singleObjectFocus]);
  const batchMode = targetModels.length > 1;
  const [expanded, setExpanded] = useFloatingPanelCollapse(true);
  const [busy, setBusy] = React.useState(false);
  const [showSettings, setShowSettings] = React.useState(false);
  const [showDiscardSettingsDialog, setShowDiscardSettingsDialog] = React.useState(false);
  const [showReplaceDialog, setShowReplaceDialog] = React.useState(false);
  const [replaceExistingModelCount, setReplaceExistingModelCount] = React.useState(0);
  const closeReplaceDialog = React.useCallback(() => {
    setShowReplaceDialog(false);
    setReplaceExistingModelCount(0);
  }, []);
  // The last run's diagnostics are a view switch, not a setting: Debug mode in
  // the settings dialog is what shows them here, where a run is started. Panel
  // state, like the Debug button that used to sit in the debug row.
  const [debugMode, setDebugMode] = React.useState(false);
  const [sizingDebug, setSizingDebugState] = React.useState<SizingDebugInfo | null>(null);
  const [showForestReport, setShowForestReport] = React.useState(false);
  const [forestReport, setForestReportState] = React.useState<ForestReport | null>(null);
  const [runFeedback, setRunFeedback] = React.useState<SupportRunFeedback | null>(null);
  // The active preset is the store's fact, not one derived from the settings: a
  // block that happens to equal a built-in's is not a preset the user picked, and
  // guessing it was would put a name on settings nobody tied to it.
  //
  // Both facts are subscribed rather than read once: React Compiler treats a bare
  // call to an imported function as pure and evaluates it once, which would freeze
  // the selector at whatever the store held when the panel mounted.
  const presets = React.useSyncExternalStore(
    subscribeToAutoSupportPresets,
    getAutoSupportPresetsSnapshot,
    getAutoSupportPresetsServerSnapshot,
  );
  const activePresetId = React.useSyncExternalStore(
    subscribeToAutoSupportPresets,
    getActiveAutoSupportPresetId,
    getActiveAutoSupportPresetId,
  );
  // Whether the selection is a built-in — the dialog locks its policy fields for one,
  // because the store refuses to save over a built-in, so an edit made on it could
  // never be kept. Derived from the subscribed snapshot, not read once, so it follows
  // a selection the way the selector does.
  const presetLocked = presets.find((preset) => preset.id === activePresetId)?.isBuiltIn === true;
  const supportSettings = React.useSyncExternalStore(subscribeToSettings, getSettings, getSettings);
  const debugSimpleRender = supportSettings.debugSimpleSupportRender;

  const [draft, setDraft] = React.useState(supportSettings.autoSupport);

  const openSettings = React.useCallback(() => {
    setDraft(withAvailableStructureStyle(getSettings().autoSupport));
    setShowSettings(true);
  }, []);

  // Closing the dialog throws the draft away, so a dirty one asks first — the
  // same fact the footer's Save and Reset key off. The footer's Save does not come
  // through here: it does not close at all (the preset list behind the dialog is
  // where a save shows), so Escape, the backdrop and the ✕ are the whole of the
  // ask-first path.
  const settingsHaveChanges = useAutoSupportDialogChanges(draft);
  const closeSettings = React.useCallback(() => {
    if (settingsHaveChanges) {
      setShowDiscardSettingsDialog(true);
      return;
    }
    setShowSettings(false);
  }, [settingsHaveChanges]);
  // The dialog is the panel's own overlay, so it registers for Escape itself.
  useEscapeToClose(showSettings, closeSettings);


  const pendingRef = React.useRef(false);
  const activeModelIdRef = React.useRef(activeModelId);
  const pendingReplaceBeforeRef = React.useRef<SupportState | null>(null);
  React.useEffect(() => {
    activeModelIdRef.current = activeModelId;
    pendingReplaceBeforeRef.current = null;
    setSizingDebugState(null);
    setForestReportState(null);
    setShowForestReport(false);
    setRunFeedback(null);
    setReplaceExistingModelCount(0);
  }, [activeModelId]);

  // Warm the native geometry precompute while the user is still setting up
  // the run. Generate then finds the SDF grid/column maps already cached.
  React.useEffect(() => {
    if (!activeModelId || !hasGeometry || !isTauriRuntime()) return;
    let cancelled = false;
    const warm = () => {
      if (cancelled) return;
      const mesh = getModelMesh(activeModelId);
      if (!mesh) return;
      void prepareNativeAutoSupportPrecompute(
        activeModelId,
        mesh,
        autoSupportNativePrecomputeOptions(),
      );
      // The worker owns its own JS caches (mesh BVH, pose stability, topple
      // profile, stabilization anchors, slender branches). Warm them while
      // the user is still setting up so Generate hits the same cached mesh.
      void warmAutoPlaceWorker(activeModelId, getCavityGeometry?.(activeModelId) ?? null);
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(warm, { timeout: 250 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(id);
      };
    }
    const id = window.setTimeout(warm, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [activeModelId, hasGeometry]);

  const islandsRef = React.useRef(islands);
  React.useLayoutEffect(() => {
    islandsRef.current = islands;
  });

  // Runs on a worker thread: the plan is seconds of work on a big model, and
  // the panel used to block the main thread (and the modal) for all of it.
  const runAutoSupports = React.useCallback(async (list: UseIslandsReturn['structuralIslands']) => {
    if (!activeModelId) return;
    const replaceBefore = pendingReplaceBeforeRef.current;
    pendingReplaceBeforeRef.current = null;
    setRunFeedback(null);
    const planned = await planAutoSupports(
      list,
      activeModelId,
      setAutoSupportProgress,
      getCavityGeometry?.(activeModelId) ?? null,
      replaceBefore,
      islandsRef.current.subVolumeBranches,
    );
    if (activeModelIdRef.current === activeModelId) {
      if (planned.error !== undefined) {
        setRunFeedback({
          tone: 'error',
          message: RUN_FAILED_HINT,
          detail: planned.error instanceof Error ? planned.error.message : String(planned.error),
        });
      } else if (planned.result && !planned.result.changed) {
        const message = planned.result.status === 'stale'
          ? RUN_STALE_HINT
          : planned.result.status === 'cancelled'
            ? RUN_CANCELLED_HINT
            : replaceBefore
              ? RUN_REPLACE_EMPTY_HINT
              : autoPlaceNoopMessage(planned.result.status, false) ?? RUN_NO_CHANGE_HINT;
        setRunFeedback({ tone: 'info', message });
      }
    }
    if (!planned.result) return;
    const result = planned.result;
    if (!result.changed) return;
    const runModelId = activeModelId;
    if (result.analytics?.sizingDebug && activeModelIdRef.current === runModelId) {
      setSizingDebugState(result.analytics.sizingDebug);
    }
    if (result.analytics?.forestReport) {
      if (activeModelIdRef.current === runModelId) {
        setForestReportState(result.analytics.forestReport);
      }
      const fr = result.analytics.forestReport;
      if ((fr.sliceVerification?.closedCount ?? 0) > 0) {
        clearModelFrameStress(activeModelId);
        clearModelPrintability(activeModelId);
        clearModelToppleRisk(activeModelId);
      } else if (fr.frameStress && fr.printability) {
        setModelAnalysisReports(activeModelId, {
          frame: fr.frameStress,
          printability: fr.printability,
          topple: fr.toppleRisk ?? null,
        });
      } else {
        if (fr.frameStress) {
          setModelFrameStress(activeModelId, fr.frameStress);
        } else {
          clearModelFrameStress(activeModelId);
        }
        if (fr.toppleRisk) {
          setModelToppleRisk(activeModelId, fr.toppleRisk);
        } else {
          clearModelToppleRisk(activeModelId);
        }
      }
    }
  }, [activeModelId, getCavityGeometry]);

  // Deferred run: fires after React flushes state changes (scan complete
  // or snapshot clear).  Incrementing deferredRunRef triggers a re-render,
  // which gives us fresh islands.filteredIslands.
  React.useEffect(() => {
    if (!pendingRef.current) return;
    if (islands.scanning) return;
    pendingRef.current = false;
    autoSupportDrivingScan = false;
    const list = islands.structuralIslands ?? islands.filteredIslands;
    const canRunAutoSupports =
      list.length > 0 ||
      (islands.subVolumeBranches?.length ?? 0) > 0 ||
      islands.subVolumeBranches === undefined;
    if (canRunAutoSupports) {
      void runAutoSupports(list).finally(() => {
        setAutoSupportBusy(false);
        setBusy(false);
      });
    } else {
      const replaceBefore = pendingReplaceBeforeRef.current;
      pendingReplaceBeforeRef.current = null;
      handleReplaceSupportsOutcome(replaceBefore, null);
      setAutoSupportBusy(false);
      setBusy(false);
    }
  }, [islands.scanning, islands.structuralIslands, islands.filteredIslands, islands.subVolumeBranches, activeModelId, runAutoSupports]);

  const runIslandScan = islands.onRunScan;
  const doRun = React.useCallback((replace: boolean) => {
    if (!activeModelId) return;
    if (replace) {
      let replaceBefore: SupportState | null = null;
      try {
        const prep = prepareReplaceSupports(activeModelId);
        if (prep.removedCount > 0) {
          replaceBefore = prep.replaceBefore;
          pendingReplaceBeforeRef.current = replaceBefore;
        } else {
          pendingReplaceBeforeRef.current = null;
        }
      } catch (err) {
        if (replaceBefore) {
          setSnapshot(replaceBefore);
        }
        pendingReplaceBeforeRef.current = null;
        throw err;
      }
      // rAF fires after React flushes the snapshot, giving us
      // fresh structural islands with updated supported flags.
      requestAnimationFrame(() => {
        setBusy(true);
        setAutoSupportBusy(true);
        requestAnimationFrame(() => {
          // Declared outside the try: the compiler rejects branching inside one.
          const runOnFreshIslands = () => {
            const list = islandsRef.current.structuralIslands ?? islandsRef.current.filteredIslands;
            const cur = islandsRef.current;
            if (!cur.hasScanned && list.length === 0 && cur.voxelIslands.length === 0 && cur.minimaIslands.length === 0 && (cur.overhangIslands?.length ?? 0) === 0) {
              pendingRef.current = true;
              autoSupportDrivingScan = true;
              void cur.onRunScan();
              return;
            }
            const canRunAutoSupports =
              list.length > 0 ||
              (cur.subVolumeBranches?.length ?? 0) > 0 ||
              cur.subVolumeBranches === undefined;
            if (canRunAutoSupports) {
              void runAutoSupports(list).finally(() => {
                if (!pendingRef.current) {
                  setAutoSupportBusy(false);
                  setBusy(false);
                }
              });
            } else {
              const replaceBeforeCurrent = pendingReplaceBeforeRef.current;
              pendingReplaceBeforeRef.current = null;
              handleReplaceSupportsOutcome(replaceBeforeCurrent, null);
              setAutoSupportBusy(false);
              setBusy(false);
            }
          };
          setTimeout(() => {
            try {
              runOnFreshIslands();
            } catch (e) {
              console.error('[AutoSupport] run failed:', e);
              const replaceBeforeCurrent = pendingReplaceBeforeRef.current;
              pendingReplaceBeforeRef.current = null;
              handleReplaceSupportsError(replaceBeforeCurrent, e);
              setAutoSupportBusy(false);
              setBusy(false);
            }
          }, 0);
        });
      });
      return;
    }
    pendingReplaceBeforeRef.current = null;
    setBusy(true);
    setAutoSupportBusy(true);
    const list = islands.structuralIslands ?? islands.filteredIslands;
    // Need to scan first?
    if (!islands.hasScanned && list.length === 0 && islands.voxelIslands.length === 0 && islands.minimaIslands.length === 0 && (islands.overhangIslands?.length ?? 0) === 0) {
      pendingRef.current = true;
      autoSupportDrivingScan = true;
      void runIslandScan();
      return;
    }
    // Let React flush the busy state and the browser paint the modal
    // before the heavy synchronous work blocks the main thread.
    requestAnimationFrame(() => {
      setTimeout(() => {
        const canRunAutoSupports =
          list.length > 0 ||
          (islands.subVolumeBranches?.length ?? 0) > 0 ||
          islands.subVolumeBranches === undefined;
        if (canRunAutoSupports) {
          void runAutoSupports(list).finally(() => {
            setAutoSupportBusy(false);
            setBusy(false);
          });
        } else {
          setAutoSupportBusy(false);
          setBusy(false);
        }
      }, 0);
    });
  }, [activeModelId, islands.hasScanned, islands.structuralIslands, islands.filteredIslands, islands.voxelIslands.length, islands.minimaIslands.length, islands.overhangIslands?.length, islands.subVolumeBranches, runAutoSupports, runIslandScan]);

  const doBatchRun = React.useCallback((replace: boolean) => {
    if (!batchMode || busy) return;
    pendingReplaceBeforeRef.current = null;
    setRunFeedback(null);
    setBusy(true);
    setAutoSupportBusy(true);
    _autoSupportBatchCancelled = false;
    _autoSupportBatchActive = true;
    void executeBatchAutoSupport({
      replace,
      targets: targetModels,
      islands,
      activeModelIdRef,
      getCavityGeometry,
      getModelHasRaft,
      isCancelled: () => _autoSupportBatchCancelled,
      setRunFeedback,
      setSizingDebugState,
      setForestReportState,
    }).finally(() => {
      _autoSupportBatchActive = false;
      _autoSupportBatchCancelled = false;
      setAutoSupportBusy(false);
      setBusy(false);
    });
  }, [batchMode, busy, targetModels, islands, getCavityGeometry, getModelHasRaft]);

  const handleRun = React.useCallback(() => {
    if (busy) return;
    if (batchMode) {
      void (async () => {
        if (onBeforeRun && !(await onBeforeRun())) return;
        const existingCount = targetModels
          .filter((model) => modelHasExistingSupports(getSnapshot(), model.id))
          .length;
        if (existingCount > 0) {
          setReplaceExistingModelCount(existingCount);
          setShowReplaceDialog(true);
          return;
        }
        doBatchRun(false);
      })();
      return;
    }
    if (!activeModelId) return;
    void (async () => {
      // Unapplied holes / hollowing change the mesh a support run is about to
      // be placed against — ask before generating, not after.
      if (onBeforeRun && !(await onBeforeRun())) return;
      // Check for existing supports.
      if (modelHasExistingSupports(getSnapshot(), activeModelId)) {
        setShowReplaceDialog(true);
        return;
      }
      doRun(false);
    })();
  }, [activeModelId, busy, batchMode, targetModels, doBatchRun, doRun, onBeforeRun]);

  const canRun = batchMode
    ? targetModels.length > 0 && !busy && !islands.scanning
    : hasGeometry && !!activeModelId && !busy && !islands.scanning;

  return (
    <>
      <Card className={bare ? '!border-0 !bg-transparent !shadow-none !rounded-none' : undefined}>
        {!bare && (
          <CardHeader
            left={(
              <>
                <PanelCollapseToggle expanded={expanded} onToggle={() => setExpanded(!expanded)} />
                <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>{_(msg`Auto Supports`)}</h3>
              </>
            )}
            right={(
              <IconButton onClick={openSettings} className="!p-1.5" title={_(msg`Edit auto-support settings`)}>
                <Pencil className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
              </IconButton>
            )}
          />
        )}


        {(bare || expanded) && (
          <div className="px-2.5 pb-3 space-y-2.5">
            {/* Run policy: every preset the store holds, built-in and custom
                alike, so a profile a user saved is pickable from the panel rather
                than only from the dialog. Selecting one applies the whole block
                (the store's contract) and copies it into the dialog's draft; the
                trunk preset (manual placement) is deliberately not touched. The
                settings button opens the dialog that edits that policy. */}
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                <AutoSupportPresetSelect
                  presets={presets}
                  activeId={activePresetId}
                  onSelect={(id) => selectAutoSupportPreset(id, setDraft)}
                  activeHint={activePresetId ? TIER_HINTS[activePresetId] : undefined}
                />
              </div>
              {bare && (
                <IconButton onClick={openSettings} className="!p-1.5 shrink-0" title={_(msg`Edit auto-support settings`)}>
                  <Pencil className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
                </IconButton>
              )}
            </div>

            {/* The two actions a run needs, in the order they are used: hold the
                models clear of the plate, then generate into that gap. */}
            <AutoSupportActionsRow
              autoLift={autoLift}
              onAutoLiftChange={onAutoLiftChange}
              busy={busy}
              canRun={canRun}
              onRun={() => { void handleRun(); }}
              runTitle={batchMode
                ? formatBatchRunTitle(_, targetModels.length)
                : _(msg`Scan for islands if needed, then place automatic supports on this model`)}
            />

            {runFeedback && (
              <div
                role={runFeedback.tone === 'error' ? 'alert' : 'status'}
                className="rounded-md border px-2 py-1.5 text-[10px] leading-snug"
                style={runFeedback.tone === 'error'
                  ? {
                      borderColor: 'color-mix(in srgb, var(--danger), var(--border-subtle) 55%)',
                      background: 'color-mix(in srgb, var(--danger), var(--surface-1) 90%)',
                      color: 'var(--text-strong)',
                    }
                  : { ...AUTO_SUPPORT_SECTION_CARD, color: 'var(--text-muted)' }}
                title={runFeedback.detail}
              >
                {_(runFeedback.message)}
                {runFeedback.detail && (
                  <span style={{ color: 'var(--text-muted)' }}>{` — ${runFeedback.detail.slice(0, 160)}`}</span>
                )}
              </div>
            )}

            {/* The last run's diagnostics, behind Debug mode in the settings
                dialog: the panel is where a run is started, so it is where its
                report is read. */}
            {debugMode && (
              <AutoSupportRunDiagnostics
                sizingDebug={sizingDebug}
                forestReport={forestReport}
                onShowForestReport={() => setShowForestReport(true)}
              />
            )}

            {!hasGeometry && (
              <div className="text-[10px] italic text-center" style={{ color: 'var(--text-muted)' }}>
                {_(msg`Load a model and scan for islands.`)}
              </div>
            )}
          </div>
        )}
      </Card>

      <StructuredDialogModal
        open={showForestReport}
        ariaLabel={_(msg`Forest Report`)}
        title={_(msg`Forest Report`)}
        subtitle={_(msg`Every placed support with its size and fan-out groups`)}
        iconTone="neutral"
        maxWidthClassName="max-w-[72rem]"
        onClose={() => setShowForestReport(false)}
        onBackdropClick={() => setShowForestReport(false)}
        actions={
          <>
            <Button
              onClick={() => {
                if (forestReport) {
                  void navigator.clipboard?.writeText(forestReportToText(forestReport));
                }
              }}
              variant="secondary"
              size="md"
              title={_(msg`Copy the whole report to the clipboard`)}
            >
              {_(msg`Copy`)}
            </Button>
            <Button
              onClick={() => setShowForestReport(false)}
              variant="secondary"
              size="md"
              title={_(msg`Close the report`)}
            >
              {_(msg`Close`)}
            </Button>
          </>
        }
      >
        {forestReport && (
          <div className="rounded-md border overflow-hidden" style={AUTO_SUPPORT_SECTION_CARD}>
            <pre
              className="px-3 py-2 text-[10px] leading-relaxed whitespace-pre-wrap break-words tabular-nums overflow-y-auto"
              style={{ color: 'var(--text-muted)', maxHeight: '70vh' }}
            >
              {forestReportToText(forestReport)}
            </pre>
          </div>
        )}
      </StructuredDialogModal>

      {showSettings && createPortal(
        <div
          className="fixed inset-0 z-[60] flex items-stretch justify-center bg-black/60 backdrop-blur-sm p-5 ui-modal-backdrop-enter"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeSettings();
          }}
        >
          <div
            className="w-full max-w-[72rem] h-full flex flex-col rounded-2xl border shadow-2xl overflow-hidden ui-modal-panel-enter"
            style={{
              background: 'var(--surface-0)',
              borderColor: 'var(--border-strong)',
              boxShadow: '0 26px 64px rgba(0, 0, 0, 0.46)',
            }}
            role="dialog"
            aria-modal="true"
            aria-label={_(msg`Auto-support settings`)}
          >
            <div
              className="flex items-center justify-between px-4 py-3 shrink-0"
              style={{ borderBottom: '1px solid var(--border-subtle)' }}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent), var(--surface-1) 84%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%))',
                  }}
                >
                  <Settings2 className="h-4.5 w-4.5" style={{ color: 'var(--accent)' }} />
                </span>
                <div className="min-w-0">
                  <h2 className="text-base font-semibold" style={{ color: 'var(--text-strong)' }}>
                    {_(msg`Auto Supports Settings`)}
                  </h2>
                  <p className="mt-0.5 text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
                    {_(msg`Structure style, support geometry, overhang density, stability, and saved presets`)}
                  </p>
                </div>
              </div>
              <IconButton
                variant="solid"
                size="sm"
                onClick={closeSettings}
                className="inline-flex shrink-0 items-center justify-center leading-none !p-0"
                aria-label={_(msg`Close dialog`)}
                title={_(msg`Close without applying the edits made in this dialog`)}
              >
                <X className="h-4 w-4" />
              </IconButton>
            </div>

            <AutoSupportSettingsBody
              draft={draft}
              setDraft={setDraft}
              debugSimpleRender={debugSimpleRender}
              onToggleDebugSimpleRender={() => updateDebugSimpleSupportRender(!debugSimpleRender)}
              diagnostics={{
                debugSupportOriginColors: supportSettings.autoSupport.debugSupportOriginColors,
                debugSkipAutoBracing: supportSettings.autoSupport.debugSkipAutoBracing,
                debugConsolidatedIslandTint: supportSettings.autoSupport.debugConsolidatedIslandTint,
                debugSlenderProtrusionOverlay: supportSettings.autoSupport.debugSlenderProtrusionOverlay,
              }}
              onToggleDiagnostic={(key, enabled) => {
                // Applied at once, so closing the dialog does not ask whether to
                // discard a view switch. The draft follows, or a later Save would
                // write the value the toggle just replaced.
                updateAutoSupportDiagnostic(key, enabled);
                setDraft((current) => ({ ...current, [key]: enabled }));
              }}
              debugMode={debugMode}
              onToggleDebugMode={() => setDebugMode((current) => !current)}
              presetLocked={presetLocked}
            />
          </div>
        </div>,
        document.body,
      )}

      <StructuredDialogModal
        open={showDiscardSettingsDialog}
        ariaLabel={_(msg`Discard auto-support settings changes`)}
        title={_(msg`Discard Changes?`)}
        subtitle={_(msg`The edits made in this dialog have not been saved.`)}
        iconTone="warning"
        zIndexClassName="z-[120]"
        onClose={() => setShowDiscardSettingsDialog(false)}
        onBackdropClick={() => setShowDiscardSettingsDialog(false)}
        actions={
          <>
            <Button
              onClick={() => setShowDiscardSettingsDialog(false)}
              variant="secondary"
              size="md"
              title={_(msg`Go back to the settings dialog`)}
            >
              {_(msg`Keep Editing`)}
            </Button>
            <Button
              onClick={() => {
                setShowDiscardSettingsDialog(false);
                setDraft(withAvailableStructureStyle(getSettings().autoSupport));
                setShowSettings(false);
              }}
              size="md"
              style={{
                borderColor: 'color-mix(in srgb, var(--danger), var(--border-subtle) 45%)',
                background: 'color-mix(in srgb, var(--danger), var(--surface-1) 88%)',
                color: 'var(--danger)',
              }}
              title={_(msg`Close the dialog and discard the edits`)}
            >
              {_(msg`Discard`)}
            </Button>
          </>
        }
      >
        <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {_(msg`Closing now leaves the auto-support settings as they are. Save in the dialog's footer writes them.`)}
        </p>
      </StructuredDialogModal>

      <StructuredDialogModal
        open={showReplaceDialog}
        ariaLabel={_(msg`Existing Supports Detected`)}
        title={_(msg`Existing Supports Detected`)}
        subtitle={batchMode
          ? formatBatchReplaceSubtitle(_, replaceExistingModelCount, targetModels.length)
          : _(msg`This model already has supports. How would you like to proceed?`)}
        iconTone="neutral"
        onClose={closeReplaceDialog}
        onBackdropClick={closeReplaceDialog}
        actions={
          <>
            <Button
              onClick={closeReplaceDialog}
              variant="secondary"
              size="md"
              title={_(msg`Keep the existing supports and do nothing`)}
            >
              {_(msg`Cancel`)}
            </Button>
            <Button
              onClick={() => { closeReplaceDialog(); batchMode ? doBatchRun(false) : doRun(false); }}
              variant="secondary"
              size="md"
              title={batchMode
                ? formatBatchAddTitle(_, targetModels.length)
                : _(msg`Keep the existing supports and place the new ones around them`)}
            >
              {_(msg`Add to existing`)}
            </Button>
            <Button
              onClick={() => { closeReplaceDialog(); batchMode ? doBatchRun(true) : doRun(true); }}
              variant="tinted-accent"
              size="md"
              className="inline-flex items-center justify-center gap-1.5"
              title={batchMode
                ? formatBatchReplaceTitle(_, targetModels.length)
                : _(msg`Delete this model's existing supports and place the new ones`)}
            >
              {_(msg`Replace all`)}
            </Button>
          </>
        }
      >
        <div className="rounded-md border p-3" style={AUTO_SUPPORT_SECTION_CARD}>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {_(msg`You can replace all existing supports with auto-placed ones, or incorporate your existing supports and fill in the gaps.`)}
          </p>
        </div>
      </StructuredDialogModal>
    </>
  );
}
