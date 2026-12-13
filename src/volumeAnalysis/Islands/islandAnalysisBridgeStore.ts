import { create } from 'zustand';
import type { DetectedIsland, IslandTableStats } from './types';

export interface ModelIslandAnalysisSnapshot {
  modelId: string;
  hasScanned: boolean;
  scanning: boolean;
  minimaIslands: readonly DetectedIsland[];
  voxelIslands: readonly DetectedIsland[];
  overhangIslands: readonly DetectedIsland[];
  orderedIslands: readonly DetectedIsland[];
  coincidentIslands?: readonly DetectedIsland[];
  minimaOnlyIslands?: readonly DetectedIsland[];
  voxelOnlyIslands?: readonly DetectedIsland[];
  coincidentUnsupportedIslands?: readonly DetectedIsland[];
  minimaUnsupportedIslands?: readonly DetectedIsland[];
  voxelUnsupportedIslands?: readonly DetectedIsland[];
  tableStats: IslandTableStats;
  showVoxelOnly: boolean;
  showMinimaOnly: boolean;
  showIntersection: boolean;
  showOverhangs: boolean;
  setShowVoxelOnly: (v: boolean) => void;
  setShowMinimaOnly: (v: boolean) => void;
  setShowIntersection: (v: boolean) => void;
  setShowOverhangs: (v: boolean) => void;
  onRunScan: () => Promise<void> | void;
  selectNext: () => void;
  selectPrev: () => void;
  setSelectedMarkerId: (id: number | null) => void;
}

export interface IslandAnalysisBridgeState {
  byModel: Map<string, ModelIslandAnalysisSnapshot>;
  publish: (snapshot: ModelIslandAnalysisSnapshot) => void;
  clear: (modelId: string) => void;
}

export const useIslandAnalysisBridgeStore = create<IslandAnalysisBridgeState>((set) => ({
  byModel: new Map(),
  publish: (snapshot) =>
    set((state) => {
      const next = new Map(state.byModel);
      next.set(snapshot.modelId, snapshot);
      return { byModel: next };
    }),
  clear: (modelId) =>
    set((state) => {
      if (!state.byModel.has(modelId)) return state;
      const next = new Map(state.byModel);
      next.delete(modelId);
      return { byModel: next };
    }),
}));

export function publishIslandAnalysisSnapshot(snapshot: ModelIslandAnalysisSnapshot): void {
  useIslandAnalysisBridgeStore.getState().publish(snapshot);
}

export function clearIslandAnalysisSnapshot(modelId: string): void {
  useIslandAnalysisBridgeStore.getState().clear(modelId);
}

export function getIslandAnalysisSnapshot(
  modelId: string | null | undefined,
): ModelIslandAnalysisSnapshot | null {
  if (!modelId) return null;
  return useIslandAnalysisBridgeStore.getState().byModel.get(modelId) ?? null;
}

export function useIslandAnalysisSnapshot(
  modelId: string | null | undefined,
): ModelIslandAnalysisSnapshot | null {
  return useIslandAnalysisBridgeStore((state) =>
    modelId ? (state.byModel.get(modelId) ?? null) : null,
  );
}
