import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type * as THREE from 'three';
import type { Point2D } from '../brushes/pointPathLasso';
import type { GeometryTopologyStamp } from '../core/geometryUtils';
import type { ColorSlotIndex } from '../core/types';

export type PlacementStackModalTab = 'slots' | 'presets';

export interface PlacementStackModalState {
  open: boolean;
  initialSlotId: ColorSlotIndex | null;
  initialTab: PlacementStackModalTab;
}

export interface PainterHoverState {
  modelId: string;
  faceIds: number[];
  point: THREE.Vector3;
  normal?: THREE.Vector3;
  faceIndex?: number;
  truncated?: boolean;
  topologyStamp?: GeometryTopologyStamp | null;
  brushSignature?: string;
}

export interface LassoPreviewState {
  modelId: string;
  localPoints: THREE.Vector3[];
  ndcPoints: Point2D[];
  seedFaceId?: number;
}

export interface HudScreenPos {
  x: number;
  y: number;
}

export interface LiveClientPointer {
  x: number;
  y: number;
  onCanvas: boolean;
}

export interface OverhangHighlightPulseState {
  modelId: string;
  faceIds: readonly number[];
  mode: 'hover' | 'pulse';
  startedAtMs: number;
}

export interface ViewportTransientSnapshot {
  lasso: LassoPreviewState | null;
  roiListFocusSeq: number;
  stackModal: PlacementStackModalState;
  roiManagerModalOpen: boolean;
  newSeamLock: boolean;
  ephemeralEraseHeld: boolean;
  overhangPromoteMode: boolean;
  modalPeeking: boolean;
  dirtySinceBuildVersion: number;
}

const DEFAULT_STACK_MODAL: PlacementStackModalState = { open: false, initialSlotId: null, initialTab: 'slots' };

const dirtySinceBuildByModel = new Set<string>();
let snapshot: ViewportTransientSnapshot = {
  lasso: null,
  roiListFocusSeq: 0,
  stackModal: DEFAULT_STACK_MODAL,
  roiManagerModalOpen: false,
  newSeamLock: false,
  ephemeralEraseHeld: false,
  overhangPromoteMode: false,
  modalPeeking: false,
  dirtySinceBuildVersion: 0,
};
const listeners = new Set<() => void>();

// Imperative 60 Hz hover channel (never triggers React transient snapshot notifications)
let painterHover: PainterHoverState | null = null;
let painterHoverSeq = 0;
const hoverListeners = new Set<() => void>();

// Imperative overhang highlight pulse channel (200ms hover / click burst)
let overhangHighlightPulse: OverhangHighlightPulseState | null = null;
let overhangHighlightPulseSeq = 0;

// Imperative 60 Hz HUD screen position channel (DOM-ref translate3d only)
let hudScreenPos: HudScreenPos = { x: 0, y: 0 };
const hudScreenPosListeners = new Set<(pos: HudScreenPos) => void>();

// Module-level live canvas client pointer (<50 ns write, 0 React subscriptions)
const liveClientPointer: LiveClientPointer = { x: 0, y: 0, onCanvas: false };
const livePointerOnCanvasListeners = new Set<(onCanvas: boolean, x: number, y: number) => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

export function subscribeViewportTransientState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getViewportTransientSnapshot(): ViewportTransientSnapshot {
  return snapshot;
}

export function subscribeTransientSelector<T>(
  selector: (snap: ViewportTransientSnapshot) => T,
  onChange: (next: T, prev: T) => void,
  isEqual: (a: T, b: T) => boolean = Object.is,
): () => void {
  let current = selector(snapshot);
  return subscribeViewportTransientState(() => {
    const next = selector(snapshot);
    if (!isEqual(current, next)) {
      const prev = current;
      current = next;
      onChange(next, prev);
    }
  });
}

function makeStableSnapshotGetter<T>(
  selector: (snap: ViewportTransientSnapshot) => T,
  isEqual: (a: T, b: T) => boolean,
): () => T {
  let hasValue = false;
  let lastSnap: ViewportTransientSnapshot | null = null;
  let lastValue!: T;
  return () => {
    const currentSnap = snapshot;
    if (hasValue && lastSnap === currentSnap) return lastValue;
    const nextValue = selector(currentSnap);
    lastSnap = currentSnap;
    if (hasValue && isEqual(lastValue, nextValue)) return lastValue;
    hasValue = true;
    lastValue = nextValue;
    return nextValue;
  };
}

export function useTransientSelector<T>(
  selector: (snap: ViewportTransientSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const getSnapshot = useMemo(() => makeStableSnapshotGetter(selector, isEqual), [isEqual, selector]);
  const subscribe = useCallback((onStoreChange: () => void) => {
    let prev = getSnapshot();
    return subscribeViewportTransientState(() => {
      const next = getSnapshot();
      if (!isEqual(prev, next)) {
        prev = next;
        onStoreChange();
      }
    });
  }, [getSnapshot, isEqual]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// --- Imperative hover channel ---

export function getPainterHoverState(modelId?: string): PainterHoverState | null {
  if (!painterHover) return null;
  if (modelId !== undefined && painterHover.modelId !== modelId) return null;
  return painterHover;
}

export function getPainterHoverSnapshot(modelId?: string): PainterHoverState | null {
  return getPainterHoverState(modelId);
}

export function getPainterHoverSeq(): number {
  return painterHoverSeq;
}

export function subscribePainterHover(listener: () => void): () => void {
  hoverListeners.add(listener);
  return () => { hoverListeners.delete(listener); };
}

export function setPainterHoverState(next: PainterHoverState | null): void {
  if (next === null && painterHover === null) return;
  painterHover = next;
  painterHoverSeq += 1;
  hoverListeners.forEach((listener) => listener());
}

export function getOverhangHighlightPulse(modelId?: string): OverhangHighlightPulseState | null {
  if (!overhangHighlightPulse) return null;
  if (modelId !== undefined && overhangHighlightPulse.modelId !== modelId) return null;
  return overhangHighlightPulse;
}

export function getOverhangHighlightPulseSeq(): number { return overhangHighlightPulseSeq; }

export function setOverhangHighlightPulse(
  next: (Omit<OverhangHighlightPulseState, 'startedAtMs'> & { startedAtMs?: number }) | null,
): void {
  if (next === null && overhangHighlightPulse === null) return;
  overhangHighlightPulse = next ? { ...next, startedAtMs: next.startedAtMs ?? performance.now() } : null;
  overhangHighlightPulseSeq += 1;
}

// --- Imperative HUD screen position channel ---

export function getPainterHudScreenPos(): HudScreenPos {
  return hudScreenPos;
}

export function setPainterHudScreenPos(x: number, y: number): void {
  if (hudScreenPos.x === x && hudScreenPos.y === y) return;
  hudScreenPos = { x, y };
  hudScreenPosListeners.forEach((listener) => listener(hudScreenPos));
}

export function subscribePainterHudScreenPos(listener: (pos: HudScreenPos) => void): () => void {
  hudScreenPosListeners.add(listener);
  return () => { hudScreenPosListeners.delete(listener); };
}

export function setPainterLiveClientPointer(x: number, y: number, onCanvas: boolean): void {
  const prevOnCanvas = liveClientPointer.onCanvas;
  liveClientPointer.x = x;
  liveClientPointer.y = y;
  liveClientPointer.onCanvas = onCanvas;
  if (prevOnCanvas !== onCanvas) {
    livePointerOnCanvasListeners.forEach((listener) => listener(onCanvas, x, y));
  }
}

export function getPainterLiveClientPointer(): LiveClientPointer {
  return liveClientPointer;
}

export function subscribePainterLivePointerOnCanvas(
  listener: (onCanvas: boolean, x: number, y: number) => void,
): () => void {
  livePointerOnCanvasListeners.add(listener);
  return () => { livePointerOnCanvasListeners.delete(listener); };
}

// --- Transient React-subscribed mode/session fields ---

export function getLassoPreviewState(modelId?: string): LassoPreviewState | null {
  if (!snapshot.lasso) return null;
  if (modelId !== undefined && snapshot.lasso.modelId !== modelId) return null;
  return snapshot.lasso;
}

export function setLassoPreviewState(next: LassoPreviewState | null): void {
  if (next === null && snapshot.lasso === null) return;
  snapshot = { ...snapshot, lasso: next };
  emit();
}

export function requestRoiListFocus(): void {
  snapshot = { ...snapshot, roiListFocusSeq: snapshot.roiListFocusSeq + 1 };
  emit();
}

export function resetTransientPainterModes(): void {
  if (!snapshot.stackModal.open && !snapshot.roiManagerModalOpen && !snapshot.overhangPromoteMode && !snapshot.ephemeralEraseHeld && !snapshot.modalPeeking) return;
  snapshot = { ...snapshot, stackModal: DEFAULT_STACK_MODAL, roiManagerModalOpen: false, overhangPromoteMode: false, ephemeralEraseHeld: false, modalPeeking: false };
  emit();
}

export function getPlacementStackModalState(): PlacementStackModalState { return snapshot.stackModal; }

export function openPlacementStackModal(
  slotId: ColorSlotIndex | null = null,
  tab: PlacementStackModalTab = 'slots',
): void {
  snapshot = { ...snapshot, stackModal: { open: true, initialSlotId: slotId, initialTab: tab } };
  emit();
}

export function closePlacementStackModal(): void {
  if (!snapshot.stackModal.open) return;
  snapshot = { ...snapshot, stackModal: DEFAULT_STACK_MODAL };
  emit();
}

export function openRoiManagerModal(): void {
  if (snapshot.roiManagerModalOpen) return;
  snapshot = { ...snapshot, roiManagerModalOpen: true };
  emit();
}

export function closeRoiManagerModal(): void {
  if (!snapshot.roiManagerModalOpen) return;
  snapshot = { ...snapshot, roiManagerModalOpen: false };
  emit();
}

export function getNewSeamLock(): boolean { return snapshot.newSeamLock; }

export function setNewSeamLock(locked: boolean): void {
  if (snapshot.newSeamLock === locked) return;
  snapshot = { ...snapshot, newSeamLock: locked };
  emit();
}

export function toggleNewSeamLock(): void {
  snapshot = { ...snapshot, newSeamLock: !snapshot.newSeamLock };
  emit();
}

export function getEphemeralEraseHeld(): boolean { return snapshot.ephemeralEraseHeld; }

export function setEphemeralEraseHeld(held: boolean): void {
  if (snapshot.ephemeralEraseHeld === held) return;
  snapshot = { ...snapshot, ephemeralEraseHeld: held };
  emit();
}

export function getOverhangPromoteMode(): boolean { return snapshot.overhangPromoteMode; }

export function setOverhangPromoteMode(active: boolean): void {
  if (snapshot.overhangPromoteMode === active) return;
  snapshot = { ...snapshot, overhangPromoteMode: active };
  emit();
}

export function getModalPeeking(): boolean { return snapshot.modalPeeking; }

export function setModalPeeking(active: boolean): void {
  if (snapshot.modalPeeking === active) return;
  snapshot = { ...snapshot, modalPeeking: active };
  emit();
}

export function isModelDirtySinceBuild(modelId: string | null | undefined): boolean {
  return Boolean(modelId && dirtySinceBuildByModel.has(modelId));
}

export function markModelDirtySinceBuild(modelId: string | null | undefined): void {
  if (!modelId || dirtySinceBuildByModel.has(modelId)) return;
  dirtySinceBuildByModel.add(modelId);
  snapshot = { ...snapshot, dirtySinceBuildVersion: snapshot.dirtySinceBuildVersion + 1 };
  emit();
}

export function clearModelDirtySinceBuild(modelId: string | null | undefined): void {
  if (!modelId || !dirtySinceBuildByModel.has(modelId)) return;
  dirtySinceBuildByModel.delete(modelId);
  snapshot = { ...snapshot, dirtySinceBuildVersion: snapshot.dirtySinceBuildVersion + 1 };
  emit();
}

export function clearViewportTransientState(modelId?: string): void {
  if (painterHover !== null && (modelId === undefined || painterHover.modelId === modelId)) {
    setPainterHoverState(null);
  }
  if (overhangHighlightPulse !== null && (modelId === undefined || overhangHighlightPulse.modelId === modelId)) {
    setOverhangHighlightPulse(null);
  }
  const clearLasso = snapshot.lasso !== null && (modelId === undefined || snapshot.lasso.modelId === modelId);
  const clearErase = snapshot.ephemeralEraseHeld;
  const clearPromote = snapshot.overhangPromoteMode;
  const clearPeek = snapshot.modalPeeking;
  if (!clearLasso && !clearErase && !clearPromote && !clearPeek) return;
  snapshot = {
    ...snapshot,
    lasso: clearLasso ? null : snapshot.lasso,
    ephemeralEraseHeld: false,
    overhangPromoteMode: false,
    modalPeeking: false,
  };
  emit();
}

// --- Field-scoped selector hooks ---

const selectAnyLasso = (s: ViewportTransientSnapshot) => s.lasso;
const selectHasAnyLasso = (s: ViewportTransientSnapshot) => s.lasso !== null;
const selectRoiListFocusSeq = (s: ViewportTransientSnapshot) => s.roiListFocusSeq;
const selectStackModal = (s: ViewportTransientSnapshot) => s.stackModal;
const selectRoiManagerModalOpen = (s: ViewportTransientSnapshot) => s.roiManagerModalOpen;
const selectNewSeamLock = (s: ViewportTransientSnapshot) => s.newSeamLock;
const selectEphemeralEraseHeld = (s: ViewportTransientSnapshot) => s.ephemeralEraseHeld;
const selectOverhangPromoteMode = (s: ViewportTransientSnapshot) => s.overhangPromoteMode;
const selectModalPeeking = (s: ViewportTransientSnapshot) => s.modalPeeking;

export function usePainterHoverState(modelId: string): PainterHoverState | null {
  const getSnapshot = useCallback(() => getPainterHoverState(modelId), [modelId]);
  return useSyncExternalStore(subscribePainterHover, getSnapshot, getSnapshot);
}

export function useLassoPreviewState(modelId: string): LassoPreviewState | null {
  const selector = useCallback(
    (s: ViewportTransientSnapshot) => (s.lasso && s.lasso.modelId === modelId ? s.lasso : null),
    [modelId],
  );
  return useTransientSelector(selector);
}

export function useAnyLassoPreviewState(): LassoPreviewState | null {
  return useTransientSelector(selectAnyLasso);
}

export function useHasAnyLassoPreview(): boolean {
  return useTransientSelector(selectHasAnyLasso);
}

export function useRoiListFocusSeq(): number { return useTransientSelector(selectRoiListFocusSeq); }
export function usePlacementStackModal(): PlacementStackModalState { return useTransientSelector(selectStackModal); }
export function usePlacementStackModalState(): PlacementStackModalState { return useTransientSelector(selectStackModal); }
export function useRoiManagerModalOpen(): boolean { return useTransientSelector(selectRoiManagerModalOpen); }
export function useNewSeamLock(): boolean { return useTransientSelector(selectNewSeamLock); }
export function useEphemeralEraseHeld(): boolean { return useTransientSelector(selectEphemeralEraseHeld); }
export function useOverhangPromoteMode(): boolean { return useTransientSelector(selectOverhangPromoteMode); }
export function useModalPeeking(): boolean { return useTransientSelector(selectModalPeeking); }

export function useModelDirtySinceBuild(modelId: string | null | undefined): boolean {
  const selector = useCallback(
    (s: ViewportTransientSnapshot) => (void s.dirtySinceBuildVersion, isModelDirtySinceBuild(modelId)),
    [modelId],
  );
  return useTransientSelector(selector);
}
