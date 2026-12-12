import { useSyncExternalStore } from 'react';
import type * as THREE from 'three';
import type { Point2D } from '../brushes/pointPathLasso';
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
}

export interface LassoPreviewState {
  modelId: string;
  localPoints: THREE.Vector3[];
  ndcPoints: Point2D[];
  seedFaceId?: number;
}

interface ViewportTransientSnapshot {
  hover: PainterHoverState | null;
  lasso: LassoPreviewState | null;
  roiListFocusSeq: number;
  stackModal: PlacementStackModalState;
  newSeamLock: boolean;
  ephemeralEraseHeld: boolean;
  overhangPromoteMode: boolean;
  dirtySinceBuildVersion: number;
}

const DEFAULT_STACK_MODAL: PlacementStackModalState = { open: false, initialSlotId: null, initialTab: 'slots' };

const dirtySinceBuildByModel = new Set<string>();
let snapshot: ViewportTransientSnapshot = {
  hover: null,
  lasso: null,
  roiListFocusSeq: 0,
  stackModal: DEFAULT_STACK_MODAL,
  newSeamLock: false,
  ephemeralEraseHeld: false,
  overhangPromoteMode: false,
  dirtySinceBuildVersion: 0,
};
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

function useTransientSnapshot(): ViewportTransientSnapshot {
  return useSyncExternalStore(
    subscribeViewportTransientState,
    getViewportTransientSnapshot,
    getViewportTransientSnapshot,
  );
}

export function subscribeViewportTransientState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getViewportTransientSnapshot(): ViewportTransientSnapshot {
  return snapshot;
}

export function getPainterHoverState(modelId?: string): PainterHoverState | null {
  if (!snapshot.hover) return null;
  if (modelId !== undefined && snapshot.hover.modelId !== modelId) return null;
  return snapshot.hover;
}

export function setPainterHoverState(next: PainterHoverState | null): void {
  if (next === null && snapshot.hover === null) return;
  snapshot = { ...snapshot, hover: next };
  emit();
}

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
  if (!snapshot.stackModal.open && !snapshot.overhangPromoteMode && !snapshot.ephemeralEraseHeld) return;
  snapshot = { ...snapshot, stackModal: DEFAULT_STACK_MODAL, overhangPromoteMode: false, ephemeralEraseHeld: false };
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
  const clearHover = snapshot.hover !== null && (modelId === undefined || snapshot.hover.modelId === modelId);
  const clearLasso = snapshot.lasso !== null && (modelId === undefined || snapshot.lasso.modelId === modelId);
  const clearErase = snapshot.ephemeralEraseHeld;
  const clearPromote = snapshot.overhangPromoteMode;
  if (!clearHover && !clearLasso && !clearErase && !clearPromote) return;
  snapshot = {
    ...snapshot,
    hover: clearHover ? null : snapshot.hover,
    lasso: clearLasso ? null : snapshot.lasso,
    ephemeralEraseHeld: false,
    overhangPromoteMode: false,
  };
  emit();
}

export function usePainterHoverState(modelId: string): PainterHoverState | null {
  const current = useTransientSnapshot();
  return current.hover && current.hover.modelId === modelId ? current.hover : null;
}

export function useLassoPreviewState(modelId: string): LassoPreviewState | null {
  const current = useTransientSnapshot();
  return current.lasso && current.lasso.modelId === modelId ? current.lasso : null;
}

export function useAnyLassoPreviewState(): LassoPreviewState | null {
  return useTransientSnapshot().lasso;
}

export function useRoiListFocusSeq(): number { return useTransientSnapshot().roiListFocusSeq; }
export function usePlacementStackModal(): PlacementStackModalState { return useTransientSnapshot().stackModal; }
export function useNewSeamLock(): boolean { return useTransientSnapshot().newSeamLock; }
export function useEphemeralEraseHeld(): boolean { return useTransientSnapshot().ephemeralEraseHeld; }
export function useOverhangPromoteMode(): boolean { return useTransientSnapshot().overhangPromoteMode; }
export function useModelDirtySinceBuild(modelId: string | null | undefined): boolean {
  useTransientSnapshot();
  return isModelDirtySinceBuild(modelId);
}
