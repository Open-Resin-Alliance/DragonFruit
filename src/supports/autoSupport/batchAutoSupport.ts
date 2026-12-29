import type * as THREE from 'three';
import { SUPPORT_AUTO_PLACE } from '../history/actionTypes';
import { pushSupportDelta } from '../history/supportDelta';
import {
  beginSupportStateBatch,
  cloneSupportState,
  endSupportStateBatch,
  getSnapshot,
  removeSupportEntitiesForModel,
  setSnapshot,
} from '../state';
import type { AutoPlaceResult } from './types';
import type { DetectedIsland, SubVolumeBranch } from '@/volumeAnalysis/Islands/types';
import {
  clearModelFrameStress,
  clearModelPrintability,
  clearModelToppleRisk,
  setModelAnalysisReports,
  setModelFrameStress,
  setModelToppleRisk,
} from './frameStressState';

export type BatchScanProgress = {
  done: number;
  total: number;
  phase?: string;
  phaseNumber?: number;
  phaseCount?: number;
};

export type AutoSupportBatchStatus = {
  currentIndex: number;
  totalCount: number;
  modelId: string;
  modelName: string;
  stage: 'scanning' | 'placing';
};

export type BatchAutoSupportTarget = {
  id: string;
  name: string;
};

export type BatchAutoSupportFailure = {
  id: string;
  name: string;
  error: string;
};

export type BatchAutoSupportSummary = {
  cancelled: boolean;
  changedCount: number;
  processedCount: number;
  totalCount: number;
  failedModels: BatchAutoSupportFailure[];
  skippedModels: string[];
};

export type BatchAutoSupportArgs = {
  targets: BatchAutoSupportTarget[];
  replace?: boolean;
  scanModel: (
    target: BatchAutoSupportTarget,
    onProgress: (progress: BatchScanProgress | null) => void,
    isCancelled: () => boolean,
  ) => Promise<{ structuralIslands: DetectedIsland[]; subVolumeBranches?: SubVolumeBranch[] } | null>;
  placeModel: (
    islands: DetectedIsland[],
    modelId: string,
    onProgress: (progress: BatchScanProgress | null) => void,
    cavityGeometry: THREE.BufferGeometry | null,
    subVolumeBranches?: SubVolumeBranch[],
  ) => Promise<AutoPlaceResult>;
  getCavityGeometry?: (modelId: string) => THREE.BufferGeometry | null;
  onStatus?: (status: AutoSupportBatchStatus | null) => void;
  onProgress?: (progress: BatchScanProgress | null) => void;
  isCancelled?: () => boolean;
  onModelResult?: (modelId: string, result: AutoPlaceResult) => void;
};

function applyModelAnalysisReports(modelId: string, result: AutoPlaceResult): void {
  const forestReport = result.analytics?.forestReport;
  if (!forestReport) return;
  if ((forestReport.sliceVerification?.closedCount ?? 0) > 0) {
    clearModelFrameStress(modelId);
    clearModelPrintability(modelId);
    clearModelToppleRisk(modelId);
    return;
  }
  if (forestReport.frameStress && forestReport.printability) {
    setModelAnalysisReports(modelId, {
      frame: forestReport.frameStress,
      printability: forestReport.printability,
      topple: forestReport.toppleRisk ?? null,
    });
    return;
  }
  if (forestReport.frameStress) setModelFrameStress(modelId, forestReport.frameStress);
  else clearModelFrameStress(modelId);
  if (forestReport.toppleRisk) setModelToppleRisk(modelId, forestReport.toppleRisk);
  else clearModelToppleRisk(modelId);
}

export async function runBatchAutoSupports(args: BatchAutoSupportArgs): Promise<BatchAutoSupportSummary> {
  const {
    targets,
    replace = false,
    scanModel,
    placeModel,
    getCavityGeometry,
    onStatus,
    onProgress,
    isCancelled = () => false,
    onModelResult,
  } = args;
  const batchBefore = cloneSupportState(getSnapshot());
  const failedModels: BatchAutoSupportFailure[] = [];
  const skippedModels: string[] = [];
  const emitProgress = onProgress ?? (() => {});
  let changedCount = 0;
  let processedCount = 0;

  const cancelledSummary = (): BatchAutoSupportSummary => {
    setSnapshot(batchBefore);
    onProgress?.(null);
    onStatus?.(null);
    return {
      cancelled: true,
      changedCount: 0,
      processedCount,
      totalCount: targets.length,
      failedModels,
      skippedModels,
    };
  };

  if (replace) {
    beginSupportStateBatch();
    try {
      for (const target of targets) {
        removeSupportEntitiesForModel(target.id);
      }
    } finally {
      endSupportStateBatch();
    }
  }

  for (let index = 0; index < targets.length; index++) {
    const target = targets[index];
    if (isCancelled()) return cancelledSummary();
    onStatus?.({
      currentIndex: index + 1,
      totalCount: targets.length,
      modelId: target.id,
      modelName: target.name,
      stage: 'scanning',
    });
    onProgress?.({ done: 0, total: 100 });
    try {
      const scanned = await scanModel(target, emitProgress, isCancelled);
      if (isCancelled() || !scanned) return cancelledSummary();
      const branches = scanned.subVolumeBranches;
      if (scanned.structuralIslands.length === 0 && branches?.length === 0 && branches !== undefined) {
        skippedModels.push(target.id);
        processedCount++;
        continue;
      }
      onStatus?.({
        currentIndex: index + 1,
        totalCount: targets.length,
        modelId: target.id,
        modelName: target.name,
        stage: 'placing',
      });
      const result = await placeModel(
        scanned.structuralIslands,
        target.id,
        emitProgress,
        getCavityGeometry?.(target.id) ?? null,
        branches,
      );
      processedCount++;
      if (result.status === 'cancelled' || isCancelled()) return cancelledSummary();
      if (result.changed) {
        changedCount++;
        applyModelAnalysisReports(target.id, result);
      }
      onModelResult?.(target.id, result);
    } catch (error) {
      processedCount++;
      failedModels.push({
        id: target.id,
        name: target.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  onProgress?.(null);
  onStatus?.(null);

  if (changedCount > 0) {
    pushSupportDelta(SUPPORT_AUTO_PLACE, batchBefore, getSnapshot());
  } else if (replace) {
    setSnapshot(batchBefore);
  }

  return {
    cancelled: false,
    changedCount,
    processedCount,
    totalCount: targets.length,
    failedModels,
    skippedModels,
  };
}
