import {
  DEFAULT_COLOR_SLOTS,
  createDefaultSlotConfigs,
  createDefaultSlotPipelineConfig,
} from '../core/types';
import type {
  ColorSlot,
  ColorSlotIndex,
  EyedropperState,
  IsolationState,
  ModifierStageConfig,
  OverlayTreeNode,
  OverlayTreeSerializedV2,
  PaintRegion,
  SerializedPaintRegion,
  SlotPipelineConfig,
} from '../core/types';

export const COLOR_SLOT_INDICES: readonly ColorSlotIndex[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

let fallbackUuidSeq = 1;

export function createRegionUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `roi-${Date.now().toString(36)}-${(fallbackUuidSeq++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isColorSlotIndex(value: unknown): value is ColorSlotIndex {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9;
}

export function createInitialEyedropperState(): EyedropperState {
  return {
    active: false,
    isSpringLoaded: false,
    screenPosition: { x: 0, y: 0 },
    hoveredColor: null,
    hoveredFaceIndex: null,
    hoveredRegionId: null,
    hoveredSlotId: null,
  };
}

export function createInitialIsolationState(): IsolationState {
  return { isIsolated: false, isolatedRegionId: null, isInverted: false };
}

export function createResetProjectionFields() {
  return {
    regions: [] as PaintRegion[],
    activeRegionId: null as string | null,
    slots: cloneColorSlots(DEFAULT_COLOR_SLOTS),
    slotConfigs: createDefaultSlotConfigs(),
    activeSlotId: 1 as ColorSlotIndex,
    lastPipelineResult: null,
    failedCandidates: [],
    activeFailureIndex: null as number | null,
    isolatedStage: null as string | null,
    entityHud: null,
    chalkAnchor: null,
    isolation: createInitialIsolationState(),
  };
}

export function cloneColorSlots(slots: readonly ColorSlot[]): ColorSlot[] {
  return slots.map((slot) => ({
    ...slot,
    manualOverrides: slot.manualOverrides ? structuredClone(slot.manualOverrides) : undefined,
  }));
}

export function cloneModifierStage(stage: ModifierStageConfig): ModifierStageConfig {
  return {
    ...stage,
    transferCurve: {
      ...stage.transferCurve,
      controlPoints: stage.transferCurve.controlPoints
        ? ([...stage.transferCurve.controlPoints] as [number, number, number, number])
        : undefined,
    },
    suppression: { ...stage.suppression },
    branchConsolidation: stage.branchConsolidation ? { ...stage.branchConsolidation } : undefined,
  };
}

export function cloneSlotConfigs(
  configs: Partial<Record<ColorSlotIndex, SlotPipelineConfig>>,
): Record<ColorSlotIndex, SlotPipelineConfig> {
  const next = {} as Record<ColorSlotIndex, SlotPipelineConfig>;
  for (const id of COLOR_SLOT_INDICES) {
    const src = configs[id];
    next[id] = src
      ? {
          slotId: id,
          isBlocker: Boolean(src.isBlocker),
          blockerBufferMm: typeof src.blockerBufferMm === 'number' ? src.blockerBufferMm : 0.1,
          operations: Array.isArray(src.operations) ? src.operations.map(cloneModifierStage) : [],
        }
      : createDefaultSlotPipelineConfig(id);
  }
  return next;
}

export function clonePaintRegion(region: PaintRegion): PaintRegion {
  return {
    ...region,
    faceIds: new Set<number>(region.faceIds),
    worldCenter: region.worldCenter ? ([...region.worldCenter] as [number, number, number]) : undefined,
  };
}

export function clonePaintRegions(regions: readonly PaintRegion[]): PaintRegion[] {
  return regions.map(clonePaintRegion);
}

export function serializePaintRegions(regions: readonly PaintRegion[]): SerializedPaintRegion[] {
  return regions.map((region) => ({
    ...region,
    faceIds: Array.from(region.faceIds),
    worldCenter: region.worldCenter ? ([...region.worldCenter] as [number, number, number]) : undefined,
  }));
}

export function deserializePaintRegions(
  serialized: readonly SerializedPaintRegion[],
  fallbackModelId = '',
): PaintRegion[] {
  const result: PaintRegion[] = [];
  for (const item of serialized) {
    if (!item || typeof item.id !== 'string' || item.id.length === 0) continue;
    const faceIds = Array.isArray(item.faceIds)
      ? item.faceIds.filter((fid) => typeof fid === 'number' && Number.isInteger(fid) && fid >= 0)
      : [];
    result.push({
      id: item.id,
      modelId: typeof item.modelId === 'string' && item.modelId.length > 0 ? item.modelId : fallbackModelId,
      name: typeof item.name === 'string' ? item.name : item.id,
      slotId: isColorSlotIndex(item.slotId) ? item.slotId : 1,
      visible: item.visible !== false,
      locked: Boolean(item.locked),
      faceIds: new Set<number>(faceIds),
      subTriangleCount: typeof item.subTriangleCount === 'number' ? item.subTriangleCount : faceIds.length,
      surfaceAreaMm2: typeof item.surfaceAreaMm2 === 'number' ? item.surfaceAreaMm2 : 0,
      meanOverhangDeg: typeof item.meanOverhangDeg === 'number' ? item.meanOverhangDeg : undefined,
      worldCenter:
        Array.isArray(item.worldCenter) && item.worldCenter.length === 3
          ? [item.worldCenter[0], item.worldCenter[1], item.worldCenter[2]]
          : undefined,
      boundingRadiusMm: typeof item.boundingRadiusMm === 'number' ? item.boundingRadiusMm : undefined,
      seedFaceId: typeof item.seedFaceId === 'number' ? item.seedFaceId : undefined,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
    });
  }
  return result;
}

export function painterSlotsMatchDefault(slots: readonly ColorSlot[]): boolean {
  if (slots.length !== DEFAULT_COLOR_SLOTS.length) return false;
  for (let i = 0; i < DEFAULT_COLOR_SLOTS.length; i++) {
    const a = slots[i];
    const b = DEFAULT_COLOR_SLOTS[i];
    if (
      a.id !== b.id || a.name !== b.name || a.color !== b.color ||
      a.isBlocker !== b.isBlocker || a.visible !== b.visible || a.locked !== b.locked ||
      (a.presetId ?? null) !== (b.presetId ?? null) || a.blockerBufferMm !== b.blockerBufferMm ||
      JSON.stringify(a.manualOverrides ?? null) !== JSON.stringify(b.manualOverrides ?? null)
    ) {
      return false;
    }
  }
  return true;
}

export function painterSlotConfigsMatchDefault(
  configs: Record<ColorSlotIndex, SlotPipelineConfig>,
): boolean {
  const defaults = createDefaultSlotConfigs();
  return COLOR_SLOT_INDICES.every((id) => JSON.stringify(configs[id]) === JSON.stringify(defaults[id]));
}

export interface SupportPainterModelSnapshot {
  treeJson: string;
  regions: SerializedPaintRegion[];
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  activeRegionId: string | null;
}

export interface SupportPainterVoxlExtensionPayload {
  version: 1;
  slots: ColorSlot[];
  activeSlotId: ColorSlotIndex;
  slotConfigs?: Record<ColorSlotIndex, SlotPipelineConfig>;
}

function remapOverlayTreeNode(node: OverlayTreeNode, resolveId: (oldId: string) => string): OverlayTreeNode {
  const next: OverlayTreeNode = {};
  if (node.splitEdge !== undefined) next.splitEdge = node.splitEdge;
  if (node.splitRatio !== undefined) next.splitRatio = node.splitRatio;
  if (node.splitType !== undefined) next.splitType = node.splitType;
  if (node.splitEdges !== undefined) next.splitEdges = [...node.splitEdges];
  if (node.regionId !== undefined) next.regionId = node.regionId === 'erase' ? 'erase' : resolveId(node.regionId);
  if (node.leftChild) next.leftChild = remapOverlayTreeNode(node.leftChild, resolveId);
  if (node.rightChild) next.rightChild = remapOverlayTreeNode(node.rightChild, resolveId);
  if (node.children) next.children = node.children.map((child) => remapOverlayTreeNode(child, resolveId));
  return next;
}

function remapSerializedTreeJson(treeJson: string, resolveId: (oldId: string) => string): string {
  if (!treeJson || treeJson.trim().length === 0) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(treeJson);
  } catch {
    return treeJson;
  }
  if (
    typeof parsed !== 'object' || parsed === null ||
    (parsed as OverlayTreeSerializedV2).version !== 2 ||
    !Array.isArray((parsed as OverlayTreeSerializedV2).nodes)
  ) {
    return treeJson;
  }
  const source = parsed as OverlayTreeSerializedV2;
  const remapped: OverlayTreeSerializedV2 = {
    version: 2,
    totalTriangleCount: source.totalTriangleCount,
    nodes: source.nodes.map((entry) => ({ faceId: entry.faceId, node: remapOverlayTreeNode(entry.node, resolveId) })),
  };
  return JSON.stringify(remapped);
}

/**
 * Deep-clones a model snapshot with fresh ROI UUIDs across `regions`,
 * `OverlayTreeSerializedV2` leaves, and `activeRegionId` so duplicating a model
 * never aliases ROI identifiers across sibling models.
 */
export function cloneModelSnapshotWithIdRemap(
  snapshot: SupportPainterModelSnapshot,
  newModelId: string,
  idMap?: Map<string, string>,
): SupportPainterModelSnapshot {
  const mapping = idMap ?? new Map<string, string>();
  const resolveId = (oldId: string): string => {
    const existing = mapping.get(oldId);
    if (existing) return existing;
    let fresh = createRegionUuid();
    while (fresh === oldId) fresh = createRegionUuid();
    mapping.set(oldId, fresh);
    return fresh;
  };

  return {
    treeJson: remapSerializedTreeJson(snapshot.treeJson, resolveId),
    regions: snapshot.regions.map((region) => ({
      ...region,
      id: resolveId(region.id),
      modelId: newModelId,
      faceIds: [...region.faceIds],
      worldCenter: region.worldCenter ? ([...region.worldCenter] as [number, number, number]) : undefined,
    })),
    slots: cloneColorSlots(snapshot.slots),
    slotConfigs: cloneSlotConfigs(snapshot.slotConfigs),
    activeRegionId: snapshot.activeRegionId !== null ? (mapping.get(snapshot.activeRegionId) ?? null) : null,
  };
}
