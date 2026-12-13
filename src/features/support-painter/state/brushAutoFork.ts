import {
  BUILT_IN_SLOT_MAX_ID,
  FIRST_CUSTOM_SLOT_ID,
  type BrushSettings,
  type ColorSlot,
  type ColorSlotIndex,
  type PaintRegion,
  type SlotBrushConfig,
  type SlotPipelineConfig,
} from '../core/types';
import {
  cloneModifierStage,
  normalizeSlotAssociatedBrush,
  type PresetBrushId,
} from './presetBrushes';
import { cloneColorSlots, cloneSlotConfigs } from './serialization';

export const FORK_BRUSH_GEOMETRY_KEYS: ReadonlyArray<keyof BrushSettings> = [
  'shape',
  'radiusMm',
  'stampKind',
  'stampLengthMm',
  'stampWidthMm',
  'stampRotationDeg',
  'stampSides',
  'stampPoints',
  'stampInnerRatio',
  'smartFillMode',
  'dihedralAngleDeg',
  'ridgeAngleDeg',
  'ridgeConvexity',
];

const CUSTOM_SLOT_IDS: readonly ColorSlotIndex[] = [10, 11, 12, 13, 14, 15];

export interface BrushAutoForkStateSlice {
  currentModelId: string | null;
  activeSlotId: ColorSlotIndex;
  activePresetBrushId: PresetBrushId | null;
  activeBrushName: string | null;
  activeSlotIdByModel: Map<string, ColorSlotIndex>;
  brush: BrushSettings;
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  slotsByModel: Map<string, ColorSlot[]>;
  slotConfigsByModel: Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>;
  regions: PaintRegion[];
  overlayVersion: number;
}

export function extractSlotBrushFromSettings(
  brush: BrushSettings,
  patch?: Partial<BrushSettings>,
): SlotBrushConfig {
  let result: SlotBrushConfig;
  if (brush.shape === 'smartFill') {
    result = { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: brush.dihedralAngleDeg };
  } else if (brush.shape === 'extraFill') {
    result = {
      shape: 'extraFill',
      smartFillMode: brush.smartFillMode,
      dihedralAngleDeg: brush.dihedralAngleDeg,
      ...(brush.smartFillMode === 'ridge'
        ? { ridgeAngleDeg: brush.ridgeAngleDeg, ridgeConvexity: brush.ridgeConvexity }
        : {}),
    };
  } else if (brush.shape === 'circle' || brush.shape === 'sphere' || brush.shape === 'chalkLine') {
    result = { shape: brush.shape, radiusMm: brush.radiusMm };
  } else if (brush.shape === 'stamp2d') {
    result = {
      shape: 'stamp2d',
      stampKind: brush.stampKind,
      stampLengthMm: brush.stampLengthMm,
      stampWidthMm: brush.stampWidthMm,
      stampRotationDeg: brush.stampRotationDeg,
      stampSides: brush.stampSides,
      stampPoints: brush.stampPoints,
      stampInnerRatio: brush.stampInnerRatio,
    };
  } else {
    result = { shape: brush.shape };
  }

  if (patch) {
    for (let i = 0; i < FORK_BRUSH_GEOMETRY_KEYS.length; i++) {
      const key = FORK_BRUSH_GEOMETRY_KEYS[i];
      if (patch[key] !== undefined && (result as Record<string, unknown>)[key] === undefined) {
        (result as Record<string, unknown>)[key] = brush[key];
      }
    }
  }
  return result;
}

function pickNextCustomSlotId(
  slots: readonly ColorSlot[],
  regions: readonly PaintRegion[],
): ColorSlotIndex {
  const usedSlots = new Set<ColorSlotIndex>(regions.map((r) => r.slotId));
  const byId = new Map<ColorSlotIndex, ColorSlot>(slots.map((sl) => [sl.id, sl]));

  for (const id of CUSTOM_SLOT_IDS) {
    const sl = byId.get(id);
    if (sl && !sl.stackConfigured && !usedSlots.has(id) && !sl.associatedBrush && !sl.presetId) {
      return id;
    }
  }
  for (const id of CUSTOM_SLOT_IDS) {
    const sl = byId.get(id);
    if (sl && !sl.stackConfigured && !usedSlots.has(id)) return id;
  }
  for (const id of CUSTOM_SLOT_IDS) {
    if (!usedSlots.has(id)) return id;
  }
  return 15;
}

export function buildUpdateBrushWithAutoForkPatch(
  s: BrushAutoForkStateSlice,
  patch: Partial<BrushSettings>,
) {
  const nextBrush: BrushSettings = { ...s.brush, ...patch };
  const geometryChanged = FORK_BRUSH_GEOMETRY_KEYS.some(
    (k) => patch[k] !== undefined && patch[k] !== s.brush[k],
  );
  if (!geometryChanged) {
    return { brush: nextBrush };
  }

  const activeSlot = s.slots.find((sl) => sl.id === s.activeSlotId);
  if (s.activeSlotId === 0 || activeSlot?.isBlocker) {
    return { brush: nextBrush };
  }

  if (s.activeSlotId >= FIRST_CUSTOM_SLOT_ID) {
    const synced = normalizeSlotAssociatedBrush(
      s.activeSlotId,
      extractSlotBrushFromSettings(nextBrush, patch),
    );
    const nextSlots = s.slots.map((sl) =>
      sl.id === s.activeSlotId ? { ...sl, associatedBrush: synced } : sl,
    );
    const slotsByModel = s.currentModelId
      ? new Map(s.slotsByModel).set(s.currentModelId, cloneColorSlots(nextSlots))
      : s.slotsByModel;
    return { brush: nextBrush, slots: nextSlots, slotsByModel };
  }

  if (s.activeSlotId >= 1 && s.activeSlotId <= BUILT_IN_SLOT_MAX_ID) {
    const targetId = pickNextCustomSlotId(s.slots, s.regions);
    const srcCfg = s.slotConfigs[s.activeSlotId];
    const nextSlotConfigs: Record<ColorSlotIndex, SlotPipelineConfig> = {
      ...s.slotConfigs,
      [targetId]: {
        slotId: targetId,
        isBlocker: false,
        blockerBufferMm: srcCfg.blockerBufferMm,
        supportPresetId: srcCfg.supportPresetId,
        autoBrace: srcCfg.autoBrace,
        operations: srcCfg.operations.map(cloneModifierStage),
      },
    };
    const nextSlots = s.slots.map((sl) =>
      sl.id === targetId
        ? {
            ...sl,
            presetId: activeSlot?.presetId ?? null,
            associatedBrush: extractSlotBrushFromSettings(nextBrush, patch),
            stackConfigured: false,
          }
        : sl,
    );
    const activeSlotIdByModel = s.currentModelId
      ? new Map(s.activeSlotIdByModel).set(s.currentModelId, targetId)
      : s.activeSlotIdByModel;
    const slotsByModel = s.currentModelId
      ? new Map(s.slotsByModel).set(s.currentModelId, cloneColorSlots(nextSlots))
      : s.slotsByModel;
    const slotConfigsByModel = s.currentModelId
      ? new Map(s.slotConfigsByModel).set(s.currentModelId, cloneSlotConfigs(nextSlotConfigs))
      : s.slotConfigsByModel;

    return {
      brush: nextBrush,
      activeSlotId: targetId,
      activePresetBrushId: null,
      activeBrushName: null,
      slots: nextSlots,
      slotConfigs: nextSlotConfigs,
      activeSlotIdByModel,
      slotsByModel,
      slotConfigsByModel,
      overlayVersion: s.overlayVersion + 1,
    };
  }

  return { brush: nextBrush };
}
