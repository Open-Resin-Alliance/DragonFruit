import type * as THREE from 'three';
import { cloneSupportState, getSnapshot } from '@/supports/state';
import type { SupportState } from '@/supports/types';
import type { ClientAdjacencyMap } from '../brushes/meshAdjacency';
import {
  buildSupportsFromPainter,
  isEffectiveRegionVisible,
  previewSupportsFromPainter,
} from '../builder/painterSupportBuilder';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { BrushShape, ColorSlot, ColorSlotIndex, PaintRegion, SerializedPaintRegion } from '../core/types';
import type { SupportReplaceSnapshot } from '../state/roiSupportSync';
import { createRegionUuid, serializePaintRegions } from '../state/serialization';
import { useSupportPainterStore } from '../state/store';
import { makeTransientStrokeId, reconcilePaintTopology } from '../state/topologyReconciler';
import { pushSupportPainterStrokeHistory } from '../state/useSupportPainterHistoryHandlers';
import {
  clearModelDirtySinceBuild,
  isModelDirtySinceBuild,
  markModelDirtySinceBuild,
} from './viewportHoverState';

export interface BeginStrokeSessionInput {
  modelId: string;
  treeManager: OverlayTreeManager;
  mode: 'paint' | 'erase';
  brushShape?: BrushShape;
  strokeSlotId: ColorSlotIndex;
  newSeamLock: boolean;
  regions: readonly PaintRegion[];
  slots: readonly ColorSlot[];
  activeRegionId: string | null;
  activeBrushName?: string | null;
}

export interface ActiveStrokeContext {
  strokeRegionId: string;
  mode: 'paint' | 'erase';
  lockedRegionIds: Set<string>;
  touchedFaces: Set<number>;
}

interface PendingDeltaStroke {
  modelId: string;
  mode: 'paint' | 'erase';
  brushShape?: BrushShape;
  strokeSlotId: ColorSlotIndex;
  strokeRegionId: string;
  newSeamLock: boolean;
  lockedRegionIds: Set<string>;
  touchedFaces: Set<number>;
  slots: readonly ColorSlot[];
  beforeRegionsRaw: readonly PaintRegion[];
  beforeRegions: SerializedPaintRegion[];
  beforeActiveRegionId: string | null;
  activeBrushName?: string | null;
}

export function computeLockedRegionIds(
  regions: readonly PaintRegion[],
  slots: readonly ColorSlot[],
): Set<string> {
  const lockedSlots = new Set<number>();
  for (let i = 0; i < slots.length; i++) if (slots[i].locked) lockedSlots.add(slots[i].id);
  const locked = new Set<string>();
  for (let i = 0; i < regions.length; i++) {
    if (regions[i].locked || lockedSlots.has(regions[i].slotId)) locked.add(regions[i].id);
  }
  return locked;
}

export function areSerializedRegionsEqual(
  a: readonly SerializedPaintRegion[],
  b: readonly SerializedPaintRegion[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const rA = a[i];
    const rB = b[i];
    if (
      rA.id !== rB.id ||
      rA.slotId !== rB.slotId ||
      rA.visible !== rB.visible ||
      rA.locked !== rB.locked ||
      (rA.stackOverride?.presetId ?? null) !== (rB.stackOverride?.presetId ?? null) ||
      rA.faceIds.length !== rB.faceIds.length
    ) {
      return false;
    }
    for (let j = 0; j < rA.faceIds.length; j++) {
      if (rA.faceIds[j] !== rB.faceIds[j]) return false;
    }
  }
  return true;
}

/** Runs Instant Mode auto-build for affected visible enforcer ROIs and updates dirty flag + compound supportReplace. */
export function applyInstantModeAfterStroke(
  modelId: string,
  mesh: THREE.Mesh,
  nextRegions: readonly PaintRegion[],
  affectedRegionIds: readonly string[],
  beforeSupports: SupportState,
  wasDirtyBeforeStroke: boolean,
  existingSupportReplace?: SupportReplaceSnapshot,
): SupportReplaceSnapshot | undefined {
  const s = useSupportPainterStore.getState();
  if (!s.instantMode) {
    markModelDirtySinceBuild(modelId);
    return existingSupportReplace;
  }
  const modelSlots = s.currentModelId === modelId ? s.slots : (s.slotsByModel.get(modelId) ?? s.slots);
  const modelSlotConfigs = s.currentModelId === modelId ? s.slotConfigs : (s.slotConfigsByModel.get(modelId) ?? s.slotConfigs);
  const byId = new Map(nextRegions.map((r) => [r.id, r]));
  const enforcerIds = affectedRegionIds.filter((id) => {
    const r = byId.get(id);
    return Boolean(r && !r.locked && r.kind !== 'islands' && r.slotId !== 0 && !modelSlotConfigs[r.slotId]?.isBlocker && isEffectiveRegionVisible(r, modelSlots));
  });
  let supportReplace = existingSupportReplace;
  if (enforcerIds.length > 0) {
    const outcome = buildSupportsFromPainter(modelId, mesh, {
      regionIds: enforcerIds,
      replaceExistingRoiSupports: true,
      skipHistory: true,
    });
    if (outcome.placedCount > 0 || outcome.purgedCount > 0 || supportReplace) {
      supportReplace = { before: beforeSupports, after: cloneSupportState(getSnapshot()) };
    }
    if (!wasDirtyBeforeStroke) clearModelDirtySinceBuild(modelId);
    else markModelDirtySinceBuild(modelId);
  } else if (supportReplace && !wasDirtyBeforeStroke) {
    clearModelDirtySinceBuild(modelId);
  } else {
    markModelDirtySinceBuild(modelId);
  }
  return supportReplace;
}

/** Assigns stack option(s) to ROI(s) and refreshes viewport preview or rebuilds in Instant Mode. */
export function assignRegionsStackAndSync(
  modelId: string | null,
  regionIds: readonly string[],
  optionValue: string,
  mesh: THREE.Mesh | null,
): void {
  if (regionIds.length === 0 || !optionValue) return;
  useSupportPainterStore.getState().assignRegionsStack(regionIds, optionValue);
  if (!modelId || !mesh) return;
  const s = useSupportPainterStore.getState();
  if (s.instantMode) {
    const regs = s.currentModelId === modelId ? s.regions : (s.regionsByModel.get(modelId) ?? []);
    const slots = s.currentModelId === modelId ? s.slots : (s.slotsByModel.get(modelId) ?? s.slots);
    const configs = s.currentModelId === modelId ? s.slotConfigs : (s.slotConfigsByModel.get(modelId) ?? s.slotConfigs);
    const byId = new Map(regs.map((r) => [r.id, r]));
    const enforcerIds = regionIds.filter((id) => {
      const r = byId.get(id);
      return Boolean(r && !r.locked && r.kind !== 'islands' && r.slotId !== 0 && !configs[r.slotId]?.isBlocker && isEffectiveRegionVisible(r, slots));
    });
    if (enforcerIds.length > 0) {
      buildSupportsFromPainter(modelId, mesh, { regionIds: enforcerIds, replaceExistingRoiSupports: true });
    }
  } else {
    previewSupportsFromPainter(modelId, mesh);
  }
}

/** Resolves the active unlocked ROI for the current slot, or creates one in store. */
export function resolveOrCreateTargetRegion(modelId: string): string {
  const state = useSupportPainterStore.getState();
  if (state.brush.toolMode === 'erase') return 'erase';

  const existing = state.activeRegionId
    ? state.regions.find((r) => r.id === state.activeRegionId)
    : undefined;
  if (existing && existing.slotId === state.activeSlotId && !existing.locked) return existing.id;

  const slot = state.slots.find((s) => s.id === state.activeSlotId);
  const slotCount = state.regions.filter((r) => r.slotId === state.activeSlotId).length + 1;
  const prefix = state.activeBrushName?.trim() || slot?.name || `Slot ${state.activeSlotId}`;
  const created: PaintRegion = {
    id: createRegionUuid(),
    modelId,
    name: `${prefix} #${slotCount}`,
    slotId: state.activeSlotId,
    visible: true,
    locked: false,
    faceIds: new Set<number>(),
    subTriangleCount: 0,
    surfaceAreaMm2: 0,
    createdAt: Date.now(),
  };
  state.addRegion(created);
  return created.id;
}

/**
 * Imperative session state machine for a single paint/erase/chalk/lasso stroke.
 * Uses per-face delta capture (zero `JSON.stringify` on pointerdown/pointerup) and
 * commits incremental sub-triangle connected-component reconciliation on stroke end.
 */
export class StrokeHistorySession {
  private pending: PendingDeltaStroke | null = null;

  public isActive(): boolean { return this.pending !== null; }

  public getActiveContext(): ActiveStrokeContext | null {
    if (!this.pending) return null;
    return {
      strokeRegionId: this.pending.strokeRegionId,
      mode: this.pending.mode,
      lockedRegionIds: this.pending.lockedRegionIds,
      touchedFaces: this.pending.touchedFaces,
    };
  }

  public begin(input: BeginStrokeSessionInput): ActiveStrokeContext {
    const { modelId, treeManager, mode, brushShape, strokeSlotId, newSeamLock, regions, slots, activeRegionId, activeBrushName } = input;
    treeManager.beginDeltaCapture();
    const strokeRegionId = mode === 'erase' ? 'erase' : makeTransientStrokeId(strokeSlotId);
    const lockedRegionIds = computeLockedRegionIds(regions, slots);
    const touchedFaces = new Set<number>();

    this.pending = {
      modelId,
      mode,
      brushShape,
      strokeSlotId,
      strokeRegionId,
      newSeamLock,
      lockedRegionIds,
      touchedFaces,
      slots,
      beforeRegionsRaw: regions,
      beforeRegions: serializePaintRegions(regions),
      beforeActiveRegionId: activeRegionId,
      activeBrushName,
    };
    return { strokeRegionId, mode, lockedRegionIds, touchedFaces };
  }

  public commit(
    treeManager: OverlayTreeManager,
    mesh: THREE.Mesh,
    adjacencyMap: ClientAdjacencyMap,
  ): boolean {
    const snap = this.pending;
    if (!snap) return false;
    this.pending = null;

    if (snap.touchedFaces.size === 0) {
      treeManager.discardDeltaCapture();
      return false;
    }

    const wasDirtyBeforeStroke = isModelDirtySinceBuild(snap.modelId);
    const beforeSupports = cloneSupportState(getSnapshot());

    const reconciled = reconcilePaintTopology({
      modelId: snap.modelId,
      mesh,
      treeManager,
      adjacencyMap,
      touchedFaces: snap.touchedFaces,
      strokeRegionId: snap.strokeRegionId,
      strokeSlotId: snap.strokeSlotId,
      mode: snap.mode,
      brushShape: snap.brushShape,
      newSeamLock: snap.newSeamLock,
      regions: snap.beforeRegionsRaw,
      slots: snap.slots,
      lockedRegionIds: snap.lockedRegionIds,
      activeRegionId: snap.beforeActiveRegionId,
      activeBrushName: snap.activeBrushName,
    });

    const faceDeltas = treeManager.endDeltaCapture();
    const afterRegions = serializePaintRegions(reconciled.nextRegions);
    const changed =
      faceDeltas.length > 0 ||
      Boolean(reconciled.supportReplace) ||
      snap.beforeActiveRegionId !== reconciled.nextActiveRegionId ||
      !areSerializedRegionsEqual(snap.beforeRegions, afterRegions);

    if (!changed) return false;

    useSupportPainterStore
      .getState()
      .applyReconciledRegions(snap.modelId, reconciled.nextRegions, reconciled.nextActiveRegionId);
    treeManager.notify();
    const supportReplace = applyInstantModeAfterStroke(
      snap.modelId,
      mesh,
      reconciled.nextRegions,
      reconciled.affectedRegionIds,
      beforeSupports,
      wasDirtyBeforeStroke,
      reconciled.supportReplace,
    );

    pushSupportPainterStrokeHistory({
      modelId: snap.modelId,
      faceDeltas,
      beforeRegions: snap.beforeRegions,
      afterRegions,
      beforeActiveRegionId: snap.beforeActiveRegionId,
      afterActiveRegionId: reconciled.nextActiveRegionId,
      ...(supportReplace ? { supportReplace } : {}),
    });
    return true;
  }

  public discard(treeManager?: OverlayTreeManager): void {
    treeManager?.discardDeltaCapture();
    this.pending = null;
  }
}
