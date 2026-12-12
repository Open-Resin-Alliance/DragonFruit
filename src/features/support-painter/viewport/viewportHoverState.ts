import { useSyncExternalStore } from 'react';
import type * as THREE from 'three';
import type { Point2D } from '../brushes/pointPathLasso';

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
  roiDockOpen: boolean;
}

let snapshot: ViewportTransientSnapshot = { hover: null, lasso: null, roiDockOpen: false };
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

export function subscribeViewportTransientState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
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

export function getRoiDockOpen(): boolean {
  return snapshot.roiDockOpen;
}

export function setRoiDockOpen(open: boolean): void {
  if (snapshot.roiDockOpen === open) return;
  snapshot = { ...snapshot, roiDockOpen: open };
  emit();
}

export function toggleRoiDockOpen(): void {
  snapshot = { ...snapshot, roiDockOpen: !snapshot.roiDockOpen };
  emit();
}

export function clearViewportTransientState(modelId?: string): void {
  const clearHover = snapshot.hover !== null && (modelId === undefined || snapshot.hover.modelId === modelId);
  const clearLasso = snapshot.lasso !== null && (modelId === undefined || snapshot.lasso.modelId === modelId);
  if (!clearHover && !clearLasso) return;
  snapshot = {
    ...snapshot,
    hover: clearHover ? null : snapshot.hover,
    lasso: clearLasso ? null : snapshot.lasso,
  };
  emit();
}

export function usePainterHoverState(modelId: string): PainterHoverState | null {
  const current = useSyncExternalStore(
    subscribeViewportTransientState,
    getViewportTransientSnapshot,
    getViewportTransientSnapshot,
  );
  return current.hover && current.hover.modelId === modelId ? current.hover : null;
}

export function useLassoPreviewState(modelId: string): LassoPreviewState | null {
  const current = useSyncExternalStore(
    subscribeViewportTransientState,
    getViewportTransientSnapshot,
    getViewportTransientSnapshot,
  );
  return current.lasso && current.lasso.modelId === modelId ? current.lasso : null;
}

export function useAnyLassoPreviewState(): LassoPreviewState | null {
  const current = useSyncExternalStore(
    subscribeViewportTransientState,
    getViewportTransientSnapshot,
    getViewportTransientSnapshot,
  );
  return current.lasso;
}

export function useRoiDockOpen(): boolean {
  const current = useSyncExternalStore(
    subscribeViewportTransientState,
    getViewportTransientSnapshot,
    getViewportTransientSnapshot,
  );
  return current.roiDockOpen;
}
