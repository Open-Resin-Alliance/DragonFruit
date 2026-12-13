import type {
  BrushSettings, ColorSlot, ColorSlotIndex, InfillPatternType, ModifierOperationType, ModifierStageConfig,
  PerimeterPlacementMode, SlotBrushConfig, SlotPipelineConfig, SuppressionScope, TransferCurveType,
} from '../core/types';

export type BuiltInPainterPresetId =
  | 'anchor' | 'structure' | 'detail' | 'path-follow' | 'contour' | 'crevice' | 'micro'
  | 'dense-infill' | 'gradient-infill' | 'chunky-solid';

export const BUILT_IN_PRESET_IDS: readonly BuiltInPainterPresetId[] = [
  'anchor', 'structure', 'detail', 'path-follow', 'contour', 'crevice', 'micro',
  'dense-infill', 'gradient-infill', 'chunky-solid',
];

export interface BuiltInStageSpec {
  type: ModifierOperationType;
  enabled?: boolean;
  presetId?: string | null;
  baseSpacingMm: number;
  endSpacingMm?: number;
  curveType?: TransferCurveType;
  placementMode?: PerimeterPlacementMode;
  insetDistanceMm?: number;
  infillPattern?: InfillPatternType;
  insetMarginMm?: number;
  suppressionScope?: SuppressionScope;
}

export interface BuiltInPainterPresetSpec {
  supportPresetId: 'anchor' | 'structure' | 'detail';
  autoBrace: boolean;
  stages: readonly BuiltInStageSpec[];
}

export const BUILT_IN_PAINTER_PRESETS: Readonly<Record<BuiltInPainterPresetId, BuiltInPainterPresetSpec>> = {
  anchor: {
    supportPresetId: 'anchor', autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'perimeter', baseSpacingMm: 2.0, placementMode: 'boundary', insetDistanceMm: 0.4 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'poisson', insetMarginMm: 0.5 },
    ],
  },
  structure: {
    supportPresetId: 'structure', autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'poisson', insetMarginMm: 0.5 },
    ],
  },
  detail: {
    supportPresetId: 'detail', autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'honeycomb', insetMarginMm: 0.5 },
    ],
  },
  'path-follow': {
    supportPresetId: 'structure', autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'perimeter', baseSpacingMm: 2.0, placementMode: 'midline', insetDistanceMm: 0.25 },
    ],
  },
  contour: {
    supportPresetId: 'detail', autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'perimeter', baseSpacingMm: 2.0, placementMode: 'midline', insetDistanceMm: 0.25 },
    ],
  },
  crevice: {
    supportPresetId: 'detail', autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0 },
      { type: 'infill', baseSpacingMm: 2.0, infillPattern: 'honeycomb', insetMarginMm: 0.5 },
    ],
  },
  micro: {
    supportPresetId: 'detail', autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 1.2 },
      { type: 'perimeter', baseSpacingMm: 1.2, placementMode: 'boundary', insetDistanceMm: 0.18 },
      { type: 'infill', baseSpacingMm: 1.6, infillPattern: 'grid', insetMarginMm: 0.35 },
    ],
  },
  'dense-infill': {
    supportPresetId: 'detail', autoBrace: false,
    stages: [
      { type: 'minima', baseSpacingMm: 1.0, endSpacingMm: 1.0, presetId: null },
      { type: 'infill', baseSpacingMm: 1.0, endSpacingMm: 1.0, infillPattern: 'poisson', insetMarginMm: 0.5, presetId: null },
    ],
  },
  'gradient-infill': {
    supportPresetId: 'structure', autoBrace: true,
    stages: [
      { type: 'minima', baseSpacingMm: 2.0, endSpacingMm: 2.0, presetId: null },
      { type: 'infill', baseSpacingMm: 2.0, endSpacingMm: 5.0, curveType: 'linear', infillPattern: 'poisson', insetMarginMm: 0.5, presetId: null },
    ],
  },
  'chunky-solid': {
    supportPresetId: 'structure', autoBrace: true,
    stages: [
      { type: 'perimeter', baseSpacingMm: 2.0, endSpacingMm: 2.0, placementMode: 'boundary', insetDistanceMm: 0.4, presetId: 'anchor' },
      { type: 'infill', baseSpacingMm: 1.0, endSpacingMm: 3.0, curveType: 'linear', infillPattern: 'poisson', insetMarginMm: 0.5, presetId: 'structure' },
      { type: 'minima', baseSpacingMm: 2.0, endSpacingMm: 2.0, suppressionScope: 'none', presetId: 'detail' },
    ],
  },
};

export const SLOT_DEFAULT_PRESET_MAP: Partial<Record<ColorSlotIndex, BuiltInPainterPresetId>> = {
  1: 'anchor', 2: 'structure', 3: 'detail', 4: 'path-follow', 5: 'contour', 6: 'crevice',
};

export type PresetBrushId =
  | 'base-anchor' | 'structure' | 'detail' | 'path-follow' | 'contour' | 'crevice' | 'support-blocker';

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
    id: 'base-anchor', name: 'Base & Anchor', slotId: 1, stackPresetId: 'anchor', supportPresetId: 'anchor',
    brush: { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 30 },
  },
  {
    id: 'structure', name: 'Structure', slotId: 2, stackPresetId: 'structure', supportPresetId: 'structure',
    brush: { shape: 'smartFill', smartFillMode: 'planar', dihedralAngleDeg: 40 },
  },
  {
    id: 'detail', name: 'Detail', slotId: 3, stackPresetId: 'detail', supportPresetId: 'detail',
    brush: { shape: 'sphere', radiusMm: 0.5 },
  },
  {
    id: 'path-follow', name: 'Path Follow', slotId: 4, stackPresetId: 'path-follow', supportPresetId: 'structure',
    brush: { shape: 'circle', radiusMm: 0.5 },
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
    id: 'support-blocker', name: 'Support Blocker', slotId: 0, stackPresetId: null, supportPresetId: null,
    brush: { shape: 'circle', radiusMm: 1.0 },
  },
];

export const getPresetBrushById = (id: PresetBrushId): PresetBrushDefinition | undefined =>
  PRESET_BRUSHES.find((p) => p.id === id);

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

const ALL_SLOT_INDICES: readonly ColorSlotIndex[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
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
      suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 1.0 },
      branchConsolidation: { enabled: true, searchRadiusMm: 4.0, maxBranchAngleDeg: 45 },
      maxNormalZ: -0.15,
    };
  }
  if (type === 'perimeter') {
    return {
      id, type: 'perimeter', enabled: true, label: 'Perimeter Contour', presetId: null,
      transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 2.0 },
      suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 0.9 },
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
  return BUILT_IN_PAINTER_PRESETS[presetId].stages.map((spec) => {
    const id = deterministicIds && slotId !== undefined ? `slot-${slotId}-${spec.type}` : createStageId(spec.type, slotId);
    const base = buildOperationWithId(spec.type, id);
    return {
      ...base,
      enabled: spec.enabled ?? true,
      presetId: spec.presetId ?? null,
      transferCurve: {
        type: spec.curveType ?? 'linear',
        baseSpacingMm: spec.baseSpacingMm,
        endSpacingMm: spec.endSpacingMm ?? spec.baseSpacingMm,
      },
      ...(spec.suppressionScope !== undefined ? { suppression: { ...base.suppression, scope: spec.suppressionScope } } : {}),
      ...(spec.placementMode !== undefined ? { placementMode: spec.placementMode } : {}),
      ...(spec.insetDistanceMm !== undefined ? { insetDistanceMm: spec.insetDistanceMm } : {}),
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
