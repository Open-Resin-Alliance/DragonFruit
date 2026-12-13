'use client';

import { useEffect } from 'react';
import { registerHistoryHandler } from '@/history/historyStore';
import { getModelMesh } from '@/supports/autoSupport/meshStore';
import { cloneSupportState, setSnapshot } from '@/supports/state';
import { cloneOverlayTreeNode } from '../core/overlayTreeUtils';
import {
  SUPPORT_PAINTER_STROKE_ACTION,
  SUPPORT_PAINTER_STROKE_MSG,
  pushPainterHistoryEntry,
} from './roiSupportSync';
import type { SupportPainterHistoryPayload } from './roiSupportSync';
import { clonePaintRegions, deserializePaintRegions } from './serialization';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from './store';
import { markModelDirtySinceBuild } from '../viewport/viewportHoverState';

export function pushSupportPainterStrokeHistory(payload: SupportPainterHistoryPayload): void {
  pushPainterHistoryEntry(payload, SUPPORT_PAINTER_STROKE_MSG);
}

export function registerSupportPainterHistoryHandlers(): () => void {
  return registerHistoryHandler(SUPPORT_PAINTER_STROKE_ACTION, (action, direction) => {
    const payload = action.payload as SupportPainterHistoryPayload | undefined;
    if (!payload || !payload.modelId) {
      return false;
    }

    const state = useSupportPainterStore.getState();
    const modelExists =
      state.currentModelId === payload.modelId ||
      state.overlayTreesByModel.has(payload.modelId) ||
      state.regionsByModel.has(payload.modelId) ||
      state.slotsByModel.has(payload.modelId) ||
      state.slotConfigsByModel.has(payload.modelId) ||
      state.activeRegionIdByModel.has(payload.modelId) ||
      getModelMesh(payload.modelId) !== null;

    if (!modelExists) {
      return false;
    }

    const targetRawRegions = direction === 'undo' ? payload.beforeRegions : payload.afterRegions;
    const targetActiveRegionId =
      direction === 'undo' ? payload.beforeActiveRegionId : payload.afterActiveRegionId;

    const treeManager = getOrCreateOverlayTreeManager(payload.modelId);
    if (payload.faceDeltas) {
      treeManager.applyFaceNodeBatch(
        payload.faceDeltas.map((delta) => ({
          faceId: delta.faceId,
          node: cloneOverlayTreeNode(direction === 'undo' ? delta.before : delta.after),
        })),
      );
    } else {
      const targetTreeJson = direction === 'undo' ? payload.beforeTree : payload.afterTree;
      if (targetTreeJson) {
        treeManager.deserialize(targetTreeJson);
      } else {
        treeManager.clearAll();
      }
    }
    treeManager.notify();

    const restoredRegions = deserializePaintRegions(targetRawRegions ?? [], payload.modelId);
    const resolvedActiveRegionId =
      targetActiveRegionId !== null && restoredRegions.some((r) => r.id === targetActiveRegionId)
        ? targetActiveRegionId
        : null;

    useSupportPainterStore.setState((prev) => {
      const regionsByModel = new Map(prev.regionsByModel);
      regionsByModel.set(payload.modelId, clonePaintRegions(restoredRegions));

      const activeRegionIdByModel = new Map(prev.activeRegionIdByModel);
      activeRegionIdByModel.set(payload.modelId, resolvedActiveRegionId);

      const isCurrent = prev.currentModelId === payload.modelId;
      return {
        regionsByModel,
        activeRegionIdByModel,
        ...(isCurrent
          ? {
              regions: restoredRegions,
              activeRegionId: resolvedActiveRegionId,
              selectedRegionIds: resolvedActiveRegionId ? [resolvedActiveRegionId] : [],
              selectionAnchorRegionId: resolvedActiveRegionId,
            }
          : {}),
        overlayVersion: prev.overlayVersion + 1,
      };
    });

    if (payload.supportReplace) {
      const nextSupports =
        direction === 'undo' ? payload.supportReplace.before : payload.supportReplace.after;
      setSnapshot(cloneSupportState(nextSupports));
    } else {
      markModelDirtySinceBuild(payload.modelId);
    }

    return true;
  });
}

export function useSupportPainterHistoryHandlers(): void {
  useEffect(() => registerSupportPainterHistoryHandlers(), []);
}
