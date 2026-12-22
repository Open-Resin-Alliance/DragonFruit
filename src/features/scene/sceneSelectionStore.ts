'use client';

import type { SupportMode } from '@/supports/types';

export type SceneSelectionState = {
  selectedModelIds: string[];
  activeModelId: string | null;
  mode: SupportMode;
};

export const INITIAL_SCENE_SELECTION: SceneSelectionState = {
  selectedModelIds: [],
  activeModelId: null,
  mode: 'prepare',
};

let state: SceneSelectionState = INITIAL_SCENE_SELECTION;

const listeners = new Set<() => void>();

export function subscribeToSceneSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSceneSelectionSnapshot(): SceneSelectionState {
  return state;
}

/** Stable reference, so the hydration pass agrees with the server render. */
export function getSceneSelectionServerSnapshot(): SceneSelectionState {
  return INITIAL_SCENE_SELECTION;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Publishes a scene selection change. Only `useSceneCollectionManager` calls
 * this; every other writer goes through the manager's operations.
 */
export function setSceneSelection(next: Partial<SceneSelectionState>): void {
  const merged: SceneSelectionState = {
    selectedModelIds: next.selectedModelIds ?? state.selectedModelIds,
    activeModelId: next.activeModelId !== undefined ? next.activeModelId : state.activeModelId,
    mode: next.mode ?? state.mode,
  };

  const unchanged = merged.activeModelId === state.activeModelId
    && merged.mode === state.mode
    && sameIds(merged.selectedModelIds, state.selectedModelIds);
  if (unchanged) return;

  state = merged;
  listeners.forEach((listener) => listener());
}

/** Test seam: drops the module state back to its initial value. */
export function resetSceneSelectionForTest(): void {
  state = INITIAL_SCENE_SELECTION;
  listeners.forEach((listener) => listener());
}
