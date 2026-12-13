import type {
  BrushSettings, ColorSlot, ColorSlotIndex, ModifierOperationType, ModifierStageConfig,
  SlotBrushConfig, SlotPipelineConfig,
} from '../core/types';
import {
  BUILT_IN_PAINTER_PRESETS,
  BUILT_IN_PRESET_IDS,
  type BuiltInPainterPresetId,
  type BuiltInPainterPresetSpec,
  type BuiltInStageSpec,
} from './builtInStackPresets';

export {
  BUILT_IN_PAINTER_PRESETS,
  BUILT_IN_PRESET_IDS,
  type BuiltInPainterPresetId,
  type BuiltInPainterPresetSpec,
  type BuiltInStageSpec,
};

export const SLOT_DEFAULT_PRESET_MAP: Partial<Record<ColorSlotIndex, BuiltInPainterPresetId>> = {
  1: 'anchor',
  2: 'structure',
  3: 'detail',
  4: 'path-follow',
  5: 'contour',
  6: 'crevice',
  7: 'mixed-footing',
  8: 'path-follow',
  9: 'double-perimeter-demo',
};

export type PresetBrushId =
  | 'medium-foundation'
  | 'structure'
  | 'path-follow'
  | 'snap-line'
  | 'contour'
  | 'crevice'
  | 'perimeter-demo'
  | 'free-region'
  | 'heavy-anchor'
  | 'support-blocker';

export interface PresetBrushDefinition {
  id: PresetBrushId;
  name: string;
  slotId: ColorSlotIndex;
  stackPresetId: BuiltInPainterPresetId | null;
  supportPresetId: 'anchor' | 'structure' | 'detail' | null;
  brush: Pick<BrushSettings, 'shape'> & Partial<Pick<
    BrushSettings, 'radiusMm' | 'smartFillMode' | 'dihedralAngleDeg' | 'ridgeAngleDeg' | 'ridgeConvexity'
  >>;
}

export const PRESET_BRUSHES: readonly PresetBrushDefinition[] = [
  {
    id: 'medium-foundation', name: 'Medium Foundation', slotId: 7, stackPresetId: 'mixed-footing', supportPresetId: 'structure',
    brush: { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 },
  },
  {
    id: 'structure', name: 'Structure', slotId: 2, stackPresetId: 'structure', supportPresetId: 'structure',
    brush: { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 40 },
  },
  {
    id: 'path-follow', name: 'Path Follow', slotId: 4, stackPresetId: 'path-follow', supportPresetId: 'structure',
    brush: { shape: 'circle', radiusMm: 0.5 },
  },
  {
    id: 'snap-line', name: 'Snap Line', slotId: 8, stackPresetId: 'path-follow', supportPresetId: 'structure',
    brush: { shape: 'chalkLine', radiusMm: 0.3 },
  },
  {
    id: 'contour', name: 'Contour', slotId: 5, stackPresetId: 'contour', supportPresetId: 'detail',
    brush: { shape: 'extraFill', smartFillMode: 'ridge', ridgeAngleDeg: 10, ridgeConvexity: 'convex' },
  },
  {
    id: 'crevice', name: 'Crevice', slotId: 6, stackPresetId: 'crevice', supportPresetId: 'detail',
    brush: { shape: 'extraFill', smartFillMode: 'ridge', ridgeAngleDeg: 10, ridgeConvexity: 'concave' },
  },
  {
    id: 'perimeter-demo', name: 'Perimeter Demo', slotId: 9, stackPresetId: 'double-perimeter-demo', supportPresetId: 'detail',
    brush: { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 },
  },
  {
    id: 'free-region', name: 'Free Region', slotId: 3, stackPresetId: 'detail', supportPresetId: 'detail',
    brush: { shape: 'sphere', radiusMm: 0.5 },
  },
  {
    id: 'heavy-anchor', name: 'Heavy Anchor', slotId: 1, stackPresetId: 'anchor', supportPresetId: 'anchor',
    brush: { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 },
  },
  {
    id: 'support-blocker', name: 'Support Blocker', slotId: 0, stackPresetId: null, supportPresetId: null,
    brush: { shape: 'circle', radiusMm: 1.0 },
  },
];

const LEGACY_PRESET_BRUSH_ALIASES: Readonly<Record<string, PresetBrushId>> = {
  'base-anchor': 'heavy-anchor',
  detail: 'free-region',
};

export const getPresetBrushById = (id: PresetBrushId | string): PresetBrushDefinition | undefined => {
  const resolved = LEGACY_PRESET_BRUSH_ALIASES[id] ?? id;
  return PRESET_BRUSHES.find((p) => p.id === resolved);
};

export const findPresetBrushForSlot = (slotId: ColorSlotIndex): PresetBrushDefinition | undefined =>
  PRESET_BRUSHES.find((p) => p.slotId === slotId);

export const DEFAULT_CUSTOM_SLOT_BRUSH: SlotBrushConfig = {
  shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30,
};

export function getDefaultSlotBrush(slotId: ColorSlotIndex): SlotBrushConfig {
  const def = findPresetBrushForSlot(slotId);
  return def ? { ...def.brush } : { ...DEFAULT_CUSTOM_SLOT_BRUSH };
}

export function resolveSlotAssociatedBrush(
  slot: Pick<ColorSlot, 'id' | 'associatedBrush'> | undefined,
  slotId: ColorSlotIndex,
): SlotBrushConfig {
  return slot?.associatedBrush ? { ...slot.associatedBrush } : getDefaultSlotBrush(slotId);
}

const SLOT_BRUSH_COMPARE_KEYS: ReadonlyArray<keyof SlotBrushConfig> = [
  'shape', 'radiusMm', 'stampKind', 'stampLengthMm', 'stampWidthMm', 'stampRotationDeg',
  'stampSides', 'stampPoints', 'stampInnerRatio', 'smartFillMode', 'smartSurface',
  'useMacroNormals', 'dihedralAngleDeg', 'overhangOnly', 'overhangAngleDeg',
  'ridgeAngleDeg', 'ridgeConvexity', 'infillSlivers', 'infillHoles',
];

export function slotBrushEquals(a: SlotBrushConfig | undefined, b: SlotBrushConfig | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  for (let i = 0; i < SLOT_BRUSH_COMPARE_KEYS.length; i++) {
    const k = SLOT_BRUSH_COMPARE_KEYS[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export function normalizeSlotAssociatedBrush(
  slotId: ColorSlotIndex,
  brush: SlotBrushConfig | undefined,
): SlotBrushConfig | undefined {
  if (!brush) return undefined;
  const cleaned = {} as SlotBrushConfig;
  for (let i = 0; i < SLOT_BRUSH_COMPARE_KEYS.length; i++) {
    const k = SLOT_BRUSH_COMPARE_KEYS[i];
    if (brush[k] !== undefined) (cleaned as Record<string, unknown>)[k] = brush[k];
  }
  return slotBrushEquals(cleaned, getDefaultSlotBrush(slotId)) ? undefined : cleaned;
}

export function brushMatchesSlotBrush(current: BrushSettings, patch: SlotBrushConfig): boolean {
  for (let i = 0; i < SLOT_BRUSH_COMPARE_KEYS.length; i++) {
    const k = SLOT_BRUSH_COMPARE_KEYS[i];
    if (patch[k] !== undefined && current[k] !== patch[k]) return false;
  }
  return true;
}

const ALL_SLOT_INDICES: readonly ColorSlotIndex[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
let stageSeq = 1;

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

export function createStageId(type: ModifierOperationType, slotId?: ColorSlotIndex): string {
  const prefix = slotId !== undefined ? `slot-${slotId}-${type}` : `stage-${type}`;
  return `${prefix}-${(stageSeq++).toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function isBuiltInPresetId(id: string): id is BuiltInPainterPresetId {
  return (BUILT_IN_PRESET_IDS as readonly string[]).includes(id);
}

export function defaultSupportPresetForBuiltIn(presetId: BuiltInPainterPresetId): 'anchor' | 'structure' | 'detail' {
  return BUILT_IN_PAINTER_PRESETS[presetId].supportPresetId;
}

export function defaultAutoBraceForBuiltIn(presetId: BuiltInPainterPresetId): boolean {
  return BUILT_IN_PAINTER_PRESETS[presetId].autoBrace;
}

export function buildOperationWithId(type: ModifierOperationType, id: string): ModifierStageConfig {
  if (type === 'minima') {
    return {
      id, type: 'minima', enabled: true, label: 'Local Minima', presetId: null,
      transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 },
      suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 1.0 },
      branchConsolidation: { enabled: true, searchRadiusMm: 4.0, maxBranchAngleDeg: 45 },
      maxNormalZ: -0.15,
    };
  }
  if (type === 'perimeter') {
    return {
      id, type: 'perimeter', enabled: true, label: 'Perimeter Contour', presetId: null,
      transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 },
      suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.9 },
      placementMode: 'boundary', insetDistanceMm: 0.35, wrapFraction: 1.0, ridgeAngleThresholdDeg: 30, inflectionSensitivity: 0.5,
    };
  }
  return {
    id, type: 'infill', enabled: true, label: 'Surface Infill', presetId: null,
    transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 },
    suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.85 },
    infillPattern: 'poisson', insetMarginMm: 0.5, minOverhangNormalZ: -0.25,
  };
}

export function createDefaultOperation(type: ModifierOperationType, slotId?: ColorSlotIndex): ModifierStageConfig {
  return buildOperationWithId(type, createStageId(type, slotId));
}

function buildPresetOperations(
  presetId: BuiltInPainterPresetId, slotId: ColorSlotIndex | undefined, deterministicIds: boolean,
): ModifierStageConfig[] {
  const typeCounts: Record<string, number> = {};
  return BUILT_IN_PAINTER_PRESETS[presetId].stages.map((spec) => {
    const count = (typeCounts[spec.type] ?? 0) + 1;
    typeCounts[spec.type] = count;
    const id = deterministicIds && slotId !== undefined
      ? (count === 1 ? `slot-${slotId}-${spec.type}` : `slot-${slotId}-${spec.type}-${count}`)
      : createStageId(spec.type, slotId);
    const base = buildOperationWithId(spec.type, id);
    const hasSuppressionPatch = spec.suppressionScope !== undefined || spec.suppression !== undefined;
    return {
      ...base,
      enabled: spec.enabled ?? true,
      presetId: spec.presetId ?? null,
      transferCurve: {
        type: spec.curveType ?? 'linear',
        baseSpacingMm: spec.baseSpacingMm,
        endSpacingMm: spec.endSpacingMm ?? spec.baseSpacingMm,
      },
      ...(hasSuppressionPatch
        ? {
            suppression: {
              ...base.suppression,
              ...(spec.suppression ?? {}),
              ...(spec.suppressionScope !== undefined ? { scope: spec.suppressionScope } : {}),
            },
          }
        : {}),
      ...(spec.placementMode !== undefined ? { placementMode: spec.placementMode } : {}),
      ...(spec.insetDistanceMm !== undefined ? { insetDistanceMm: spec.insetDistanceMm } : {}),
      ...(spec.wrapFraction !== undefined ? { wrapFraction: spec.wrapFraction } : {}),
      ...(spec.infillPattern !== undefined ? { infillPattern: spec.infillPattern } : {}),
      ...(spec.insetMarginMm !== undefined ? { insetMarginMm: spec.insetMarginMm } : {}),
    };
  });
}

export function createBuiltInSlotOperations(presetId: BuiltInPainterPresetId, slotId?: ColorSlotIndex): ModifierStageConfig[] {
  return buildPresetOperations(presetId, slotId, false);
}

export function createDefaultSlotPipelineConfig(slotId: ColorSlotIndex): SlotPipelineConfig {
  if (slotId === 0) {
    return { slotId: 0, isBlocker: true, blockerBufferMm: 0.1, supportPresetId: null, autoBrace: false, operations: [] };
  }
  const presetId = SLOT_DEFAULT_PRESET_MAP[slotId];
  const operations = presetId
    ? buildPresetOperations(presetId, slotId, true)
    : [
        buildOperationWithId('minima', `slot-${slotId}-minima`),
        buildOperationWithId('perimeter', `slot-${slotId}-perimeter`),
        buildOperationWithId('infill', `slot-${slotId}-infill`),
      ];
  return {
    slotId, isBlocker: false, blockerBufferMm: 0.1,
    supportPresetId: presetId ? defaultSupportPresetForBuiltIn(presetId) : null,
    autoBrace: presetId ? defaultAutoBraceForBuiltIn(presetId) : false,
    operations,
  };
}

export function createDefaultSlotConfigs(): Record<ColorSlotIndex, SlotPipelineConfig> {
  const configs = {} as Record<ColorSlotIndex, SlotPipelineConfig>;
  for (const id of ALL_SLOT_INDICES) configs[id] = createDefaultSlotPipelineConfig(id);
  return configs;
}

export interface SelectPresetBrushSlice {
  currentModelId: string | null;
  activeSlotId: ColorSlotIndex;
  activeSlotIdByModel: Map<string, ColorSlotIndex>;
  brush: BrushSettings;
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  slotsByModel: Map<string, ColorSlot[]>;
  slotConfigsByModel: Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>;
}

export function buildSelectColorSlotPatch(
  s: Pick<SelectPresetBrushSlice, 'currentModelId' | 'activeSlotId' | 'activeSlotIdByModel' | 'brush' | 'slots'> & {
    activePresetBrushId: PresetBrushId | null;
  },
  activeSlotId: ColorSlotIndex,
) {
  const match = findPresetBrushForSlot(activeSlotId);
  const nextPresetId = match?.id ?? null;
  const nextBrushName = match?.name ?? null;
  const targetSlot = s.slots.find((sl) => sl.id === activeSlotId);
  const assocBrush = resolveSlotAssociatedBrush(targetSlot, activeSlotId);
  const brushSame = brushMatchesSlotBrush(s.brush, assocBrush);
  if (
    s.activeSlotId === activeSlotId &&
    s.activePresetBrushId === nextPresetId &&
    brushSame &&
    (!s.currentModelId || s.activeSlotIdByModel.get(s.currentModelId) === activeSlotId)
  ) {
    return s;
  }
  return {
    activeSlotId,
    activePresetBrushId: nextPresetId,
    activeBrushName: nextBrushName,
    ...(brushSame ? {} : { brush: { ...s.brush, ...assocBrush } }),
    activeSlotIdByModel: s.currentModelId ? new Map(s.activeSlotIdByModel).set(s.currentModelId, activeSlotId) : s.activeSlotIdByModel,
  };
}

export function buildSelectPresetBrushPatch(s: SelectPresetBrushSlice, presetBrushId: PresetBrushId) {
  const def = getPresetBrushById(presetBrushId);
  if (!def) return {};
  const curSlot = s.slots.find((sl) => sl.id === def.slotId);
  const slotBrush = resolveSlotAssociatedBrush(curSlot, def.slotId);
  const nextBrush: BrushSettings = {
    ...s.brush,
    ...slotBrush,
    toolMode: s.brush.toolMode === 'erase' ? 'erase' : 'paint',
  };
  const nextActiveSlotByModel = s.currentModelId
    ? new Map(s.activeSlotIdByModel).set(s.currentModelId, def.slotId)
    : s.activeSlotIdByModel;

  const curCfg = s.slotConfigs[def.slotId];
  const needsHydrate = def.stackPresetId !== null && (!curCfg || (curCfg.operations.length === 0 && !curSlot?.presetId));

  if (!needsHydrate || !def.stackPresetId) {
    return {
      activeSlotId: def.slotId, activeSlotIdByModel: nextActiveSlotByModel,
      activePresetBrushId: def.id, activeBrushName: def.name, brush: nextBrush,
    };
  }

  const nextSlots = s.slots.map((slot) => (slot.id === def.slotId ? { ...slot, presetId: def.stackPresetId } : slot));
  const nextSlotConfigs: Record<ColorSlotIndex, SlotPipelineConfig> = {
    ...s.slotConfigs,
    [def.slotId]: {
      ...curCfg, slotId: def.slotId, isBlocker: false, blockerBufferMm: curCfg?.blockerBufferMm ?? 0.1,
      supportPresetId: def.supportPresetId, autoBrace: defaultAutoBraceForBuiltIn(def.stackPresetId),
      operations: createBuiltInSlotOperations(def.stackPresetId, def.slotId),
    },
  };
  return {
    activeSlotId: def.slotId, activeSlotIdByModel: nextActiveSlotByModel,
    activePresetBrushId: def.id, activeBrushName: def.name, brush: nextBrush,
    slots: nextSlots, slotConfigs: nextSlotConfigs,
    slotsByModel: s.currentModelId ? new Map(s.slotsByModel).set(s.currentModelId, nextSlots) : s.slotsByModel,
    slotConfigsByModel: s.currentModelId ? new Map(s.slotConfigsByModel).set(s.currentModelId, nextSlotConfigs) : s.slotConfigsByModel,
  };
}
