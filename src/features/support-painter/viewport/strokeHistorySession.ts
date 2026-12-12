import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { PaintRegion, SerializedPaintRegion } from '../core/types';
import { createRegionUuid, serializePaintRegions } from '../state/serialization';
import { useSupportPainterStore } from '../state/store';
import { pushSupportPainterStrokeHistory } from '../state/useSupportPainterHistoryHandlers';

export interface PendingStrokeSnapshot {
  modelId: string;
  beforeTree: string;
  beforeRegions: SerializedPaintRegion[];
  beforeActiveRegionId: string | null;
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

export function captureStrokeSnapshot(
  modelId: string,
  treeManager: OverlayTreeManager,
  triangleCount: number,
  regions: readonly PaintRegion[],
  activeRegionId: string | null,
): PendingStrokeSnapshot {
  return {
    modelId,
    beforeTree: treeManager.serialize(triangleCount),
    beforeRegions: serializePaintRegions(regions),
    beforeActiveRegionId: activeRegionId,
  };
}

export function hasStrokeSnapshotChanged(
  snapshot: PendingStrokeSnapshot,
  afterTree: string,
  afterRegions: readonly SerializedPaintRegion[],
  afterActiveRegionId: string | null,
): boolean {
  return (
    snapshot.beforeTree !== afterTree ||
    snapshot.beforeActiveRegionId !== afterActiveRegionId ||
    !areSerializedRegionsEqual(snapshot.beforeRegions, afterRegions)
  );
}

export function commitStrokeSnapshotIfChanged(
  snapshot: PendingStrokeSnapshot,
  treeManager: OverlayTreeManager,
  triangleCount: number,
  regions: readonly PaintRegion[],
  activeRegionId: string | null,
): boolean {
  const afterTree = treeManager.serialize(triangleCount);
  const afterRegions = serializePaintRegions(regions);
  if (!hasStrokeSnapshotChanged(snapshot, afterTree, afterRegions, activeRegionId)) return false;

  pushSupportPainterStrokeHistory({
    modelId: snapshot.modelId,
    beforeTree: snapshot.beforeTree,
    afterTree,
    beforeRegions: snapshot.beforeRegions,
    afterRegions,
    beforeActiveRegionId: snapshot.beforeActiveRegionId,
    afterActiveRegionId: activeRegionId,
  });
  return true;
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
  const created: PaintRegion = {
    id: createRegionUuid(),
    modelId,
    name: `${slot?.name ?? `Slot ${state.activeSlotId}`} #${slotCount}`,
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

/** Synchronizes macro face membership in store after a paint or erase mutation. */
export function syncRegionFacesInStore(
  treeManager: OverlayTreeManager,
  regionId: string,
  faceIds: Iterable<number>,
  mode: 'add' | 'erase',
): void {
  const state = useSupportPainterStore.getState();
  const touched = Array.from(faceIds);
  if (touched.length === 0) return;

  if (mode === 'add') {
    const target = state.regions.find((r) => r.id === regionId);
    if (!target) return;
    const nextFaces = new Set(target.faceIds);
    let changed = false;
    for (let i = 0; i < touched.length; i++) {
      if (!nextFaces.has(touched[i])) { nextFaces.add(touched[i]); changed = true; }
    }
    if (changed) state.updateRegion(regionId, { faceIds: nextFaces, subTriangleCount: nextFaces.size });
    return;
  }

  for (let r = 0; r < state.regions.length; r++) {
    const reg = state.regions[r];
    let nextFaces: Set<number> | null = null;
    for (let i = 0; i < touched.length; i++) {
      const f = touched[i];
      if (!reg.faceIds.has(f)) continue;
      if (!treeManager.getRegionsForFace(f).includes(reg.id)) {
        if (!nextFaces) nextFaces = new Set(reg.faceIds);
        nextFaces.delete(f);
      }
    }
    if (nextFaces) state.updateRegion(reg.id, { faceIds: nextFaces, subTriangleCount: nextFaces.size });
  }
}

/** Imperative session state machine for a single paint/chalk/lasso undo stroke. */
export class StrokeHistorySession {
  private pending: PendingStrokeSnapshot | null = null;

  public isActive(): boolean { return this.pending !== null; }

  public begin(
    modelId: string,
    treeManager: OverlayTreeManager,
    triangleCount: number,
    regions: readonly PaintRegion[],
    activeRegionId: string | null,
  ): void {
    this.pending = captureStrokeSnapshot(modelId, treeManager, triangleCount, regions, activeRegionId);
  }

  public commit(
    treeManager: OverlayTreeManager,
    triangleCount: number,
    regions: readonly PaintRegion[],
    activeRegionId: string | null,
  ): boolean {
    const snap = this.pending;
    if (!snap) return false;
    this.pending = null;
    return commitStrokeSnapshotIfChanged(snap, treeManager, triangleCount, regions, activeRegionId);
  }

  public discard(): void { this.pending = null; }
}
