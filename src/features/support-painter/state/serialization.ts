import { DEFAULT_COLOR_SLOTS } from '../core/types';
import type {
  ColorSlot,
  ColorSlotIndex,
  EyedropperState,
  IsolationState,
  OverlayTreeNode,
  OverlayTreeSerializedV2,
  PaintRegion,
  RegionStackOverride,
  SerializedPaintRegion,
  SlotPipelineConfig,
  VirtualIslandRegionMeta,
} from '../core/types';
import {
  cloneModifierStage,
  createDefaultSlotConfigs,
  createDefaultSlotPipelineConfig,
  slotBrushEquals,
  slotPipelineConfigMatchesDefault,
} from './presetLibrary';
import { migrateLegacy10SlotSnapshot } from './slotMigration';

export { cloneModifierStage };

export const COLOR_SLOT_INDICES: readonly ColorSlotIndex[] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];

let fallbackUuidSeq = 1;

export function createRegionUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `roi-${Date.now().toString(36)}-${(fallbackUuidSeq++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isColorSlotIndex(value: unknown): value is ColorSlotIndex {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 15;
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

export interface ModelConsolidationSettings {
  ontoLockedRois: boolean;
  global: boolean;
}

export function createResetProjectionFields() {
  return {
    regions: [] as PaintRegion[],
    activeRegionId: null as string | null,
    selectedRegionIds: [] as string[],
    selectionAnchorRegionId: null as string | null,
    slots: cloneColorSlots(DEFAULT_COLOR_SLOTS),
    slotConfigs: createDefaultSlotConfigs(),
    activeSlotId: 7 as ColorSlotIndex,
    consolidateOntoLockedRois: false,
    globalLeafBranchConsolidation: false,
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
  const byId = new Map<ColorSlotIndex, ColorSlot>();
  for (const slot of slots) {
    if (slot && isColorSlotIndex(slot.id)) byId.set(slot.id, slot);
  }
  return DEFAULT_COLOR_SLOTS.map((def) => {
    const src = byId.get(def.id);
    const merged = src ? { ...def, ...src, id: def.id } : { ...def };
    return {
      ...merged,
      associatedBrush: merged.associatedBrush ? { ...merged.associatedBrush } : undefined,
      manualOverrides: merged.manualOverrides ? structuredClone(merged.manualOverrides) : undefined,
    };
  });
}

export function cloneSlotConfigs(
  configs: Partial<Record<ColorSlotIndex, SlotPipelineConfig>>,
): Record<ColorSlotIndex, SlotPipelineConfig> {
  const next = {} as Record<ColorSlotIndex, SlotPipelineConfig>;
  for (const id of COLOR_SLOT_INDICES) {
    const src = configs[id];
    const def = createDefaultSlotPipelineConfig(id);
    next[id] = src
      ? {
          slotId: id,
          isBlocker: Boolean(src.isBlocker),
          blockerBufferMm: typeof src.blockerBufferMm === 'number' ? src.blockerBufferMm : 0.1,
          supportPresetId: src.supportPresetId !== undefined ? src.supportPresetId : def.supportPresetId,
          autoBrace: typeof src.autoBrace === 'boolean' ? src.autoBrace : def.autoBrace,
          operations: Array.isArray(src.operations) ? src.operations.map(cloneModifierStage) : [],
        }
      : def;
  }
  return next;
}

export function cloneRegionStackOverride(
  override: RegionStackOverride | undefined,
): RegionStackOverride | undefined {
  if (!override || typeof override.presetId !== 'string' || !Array.isArray(override.operations)) return undefined;
  return {
    presetId: override.presetId,
    ...(typeof override.presetName === 'string' ? { presetName: override.presetName } : {}),
    ...(override.supportPresetId !== undefined ? { supportPresetId: override.supportPresetId } : {}),
    ...(typeof override.autoBrace === 'boolean' ? { autoBrace: override.autoBrace } : {}),
    operations: override.operations.map(cloneModifierStage),
  };
}

function cloneVirtualIslandMeta(
  meta: VirtualIslandRegionMeta | undefined,
): VirtualIslandRegionMeta | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  return {
    includeCoincident: Boolean(meta.includeCoincident),
    includeMinima: Boolean(meta.includeMinima),
    includeVoxel: Boolean(meta.includeVoxel),
    supportPresetId: typeof meta.supportPresetId === 'string' ? meta.supportPresetId : 'detail',
    suppressionMm: typeof meta.suppressionMm === 'number' && Number.isFinite(meta.suppressionMm) ? meta.suppressionMm : 0,
    tipCount: typeof meta.tipCount === 'number' && Number.isFinite(meta.tipCount) ? meta.tipCount : 0,
    ...(typeof meta.consolidateLeafBranch === 'boolean' ? { consolidateLeafBranch: meta.consolidateLeafBranch } : {}),
    ...(typeof meta.autoBrace === 'boolean' ? { autoBrace: meta.autoBrace } : {}),
  };
}

export function clonePaintRegion(region: PaintRegion): PaintRegion {
  return {
    ...region,
    faceIds: new Set<number>(region.faceIds),
    worldCenter: region.worldCenter ? ([...region.worldCenter] as [number, number, number]) : undefined,
    ...(region.kind ? { kind: region.kind } : {}),
    ...(region.virtualIslandMeta ? { virtualIslandMeta: cloneVirtualIslandMeta(region.virtualIslandMeta) } : {}),
    ...(region.stackOverride ? { stackOverride: cloneRegionStackOverride(region.stackOverride) } : {}),
    ...(typeof region.consolidateLeafBranch === 'boolean' ? { consolidateLeafBranch: region.consolidateLeafBranch } : {}),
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
    ...(region.kind ? { kind: region.kind } : {}),
    ...(region.virtualIslandMeta ? { virtualIslandMeta: cloneVirtualIslandMeta(region.virtualIslandMeta) } : {}),
    ...(region.stackOverride ? { stackOverride: cloneRegionStackOverride(region.stackOverride) } : {}),
    ...(typeof region.consolidateLeafBranch === 'boolean' ? { consolidateLeafBranch: region.consolidateLeafBranch } : {}),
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
    const worldCenter: [number, number, number] | undefined =
      Array.isArray(item.worldCenter) && item.worldCenter.length === 3
        ? [item.worldCenter[0], item.worldCenter[1], item.worldCenter[2]]
        : undefined;
    const kind = item.kind === 'islands' || item.kind === 'painted' ? item.kind : undefined;
    const virtualIslandMeta = cloneVirtualIslandMeta(item.virtualIslandMeta);
    result.push({
      id: item.id,
      modelId: typeof item.modelId === 'string' && item.modelId.length > 0 ? item.modelId : fallbackModelId,
      name: typeof item.name === 'string' ? item.name : item.id,
      slotId: isColorSlotIndex(item.slotId) ? item.slotId : 1,
      ...(kind ? { kind } : {}),
      ...(virtualIslandMeta ? { virtualIslandMeta } : {}),
      ...(item.stackOverride ? { stackOverride: cloneRegionStackOverride(item.stackOverride) } : {}),
      ...(typeof item.consolidateLeafBranch === 'boolean' ? { consolidateLeafBranch: item.consolidateLeafBranch } : {}),
      visible: item.visible !== false,
      locked: Boolean(item.locked),
      faceIds: new Set<number>(faceIds),
      subTriangleCount: typeof item.subTriangleCount === 'number' ? item.subTriangleCount : faceIds.length,
      surfaceAreaMm2: typeof item.surfaceAreaMm2 === 'number' ? item.surfaceAreaMm2 : 0,
      meanOverhangDeg: typeof item.meanOverhangDeg === 'number' ? item.meanOverhangDeg : undefined,
      worldCenter,
      boundingRadiusMm: typeof item.boundingRadiusMm === 'number' ? item.boundingRadiusMm : undefined,
      minZ: typeof item.minZ === 'number' && Number.isFinite(item.minZ) ? item.minZ : (worldCenter?.[2] ?? 0),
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
      a.isBlocker !== b.isBlocker || a.visible !== b.visible ||
      (a.sidebarVisible !== false) !== (b.sidebarVisible !== false) ||
      Boolean(a.stackConfigured) !== Boolean(b.stackConfigured) ||
      a.locked !== b.locked ||
      (a.presetId ?? null) !== (b.presetId ?? null) || a.blockerBufferMm !== b.blockerBufferMm ||
      !slotBrushEquals(a.associatedBrush, b.associatedBrush) ||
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
  return COLOR_SLOT_INDICES.every((id) => {
    const cfg = configs[id];
    return cfg !== undefined && cfg.slotId === id && slotPipelineConfigMatchesDefault(cfg);
  });
}

export interface SupportPainterModelSnapshot {
  treeJson: string;
  regions: SerializedPaintRegion[];
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  activeRegionId: string | null;
  consolidateOntoLockedRois?: boolean;
  globalLeafBranchConsolidation?: boolean;
}

export interface SupportPainterVoxlExtensionPayload {
  version: 1;
  slots: ColorSlot[];
  activeSlotId: ColorSlotIndex;
  slotConfigs?: Record<ColorSlotIndex, SlotPipelineConfig>;
  consolidateOntoLockedRois?: boolean;
  globalLeafBranchConsolidation?: boolean;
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
  const migrated = migrateLegacy10SlotSnapshot(snapshot);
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
    treeJson: remapSerializedTreeJson(migrated.treeJson, resolveId),
    regions: migrated.regions.map((region) => ({
      ...region,
      id: resolveId(region.id),
      modelId: newModelId,
      faceIds: [...region.faceIds],
      worldCenter: region.worldCenter ? ([...region.worldCenter] as [number, number, number]) : undefined,
      ...(region.kind ? { kind: region.kind } : {}),
      ...(region.virtualIslandMeta ? { virtualIslandMeta: cloneVirtualIslandMeta(region.virtualIslandMeta) } : {}),
      ...(region.stackOverride ? { stackOverride: cloneRegionStackOverride(region.stackOverride) } : {}),
      ...(typeof region.consolidateLeafBranch === 'boolean' ? { consolidateLeafBranch: region.consolidateLeafBranch } : {}),
    })),
    slots: cloneColorSlots(migrated.slots),
    slotConfigs: cloneSlotConfigs(migrated.slotConfigs),
    activeRegionId: migrated.activeRegionId !== null ? (mapping.get(migrated.activeRegionId) ?? null) : null,
    ...(migrated.consolidateOntoLockedRois ? { consolidateOntoLockedRois: true } : {}),
    ...(migrated.globalLeafBranchConsolidation ? { globalLeafBranchConsolidation: true } : {}),
  };
}

/** Resolves a region's lowest world-Z coordinate, falling back to `worldCenter[2]` for legacy regions. */
export function getRegionMinZ(region: Pick<PaintRegion, 'minZ' | 'worldCenter'>): number {
  return typeof region.minZ === 'number' && Number.isFinite(region.minZ)
    ? region.minZ
    : (region.worldCenter?.[2] ?? 0);
}

/** Pure Shift/Ctrl/Cmd multi-select reducer over the currently displayed ordered region IDs. */
export function computeNextRegionSelection(
  currentSelectedIds: readonly string[],
  anchorId: string | null,
  clickedId: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  orderedIds: readonly string[],
): { selectedRegionIds: string[]; activeRegionId: string | null; selectionAnchorRegionId: string | null } {
  const toggle = Boolean(modifiers.ctrlKey || modifiers.metaKey);
  if (modifiers.shiftKey) {
    const clickedIdx = orderedIds.indexOf(clickedId);
    const effAnchor = anchorId && orderedIds.includes(anchorId)
      ? anchorId
      : (currentSelectedIds[currentSelectedIds.length - 1] ?? clickedId);
    const anchorIdx = orderedIds.indexOf(effAnchor);
    if (clickedIdx >= 0 && anchorIdx >= 0) {
      const range = orderedIds.slice(Math.min(anchorIdx, clickedIdx), Math.max(anchorIdx, clickedIdx) + 1);
      const selectedRegionIds = toggle ? Array.from(new Set([...currentSelectedIds, ...range])) : range;
      return { selectedRegionIds, activeRegionId: clickedId, selectionAnchorRegionId: effAnchor };
    }
  }
  if (toggle) {
    const exists = currentSelectedIds.includes(clickedId);
    const selectedRegionIds = exists ? currentSelectedIds.filter((id) => id !== clickedId) : [...currentSelectedIds, clickedId];
    const activeRegionId = exists ? (selectedRegionIds[selectedRegionIds.length - 1] ?? null) : clickedId;
    const selectionAnchorRegionId = exists ? (anchorId === clickedId ? activeRegionId : anchorId) : clickedId;
    return { selectedRegionIds, activeRegionId, selectionAnchorRegionId };
  }
  return { selectedRegionIds: [clickedId], activeRegionId: clickedId, selectionAnchorRegionId: clickedId };
}

/** Prunes deleted region IDs from selection state while keeping anchor consistent with activeRegionId. */
export function pruneRegionSelection(
  selectedIds: readonly string[],
  anchorId: string | null,
  validRegions: readonly PaintRegion[],
  fallbackActiveId: string | null,
): { selectedRegionIds: string[]; selectionAnchorRegionId: string | null } {
  const valid = new Set(validRegions.map((r) => r.id));
  const kept = selectedIds.filter((id) => valid.has(id));
  const selectedRegionIds = kept.length > 0 ? kept : (fallbackActiveId && valid.has(fallbackActiveId) ? [fallbackActiveId] : []);
  return {
    selectedRegionIds,
    selectionAnchorRegionId: anchorId && valid.has(anchorId) ? anchorId : (selectedRegionIds[0] ?? null),
  };
}
