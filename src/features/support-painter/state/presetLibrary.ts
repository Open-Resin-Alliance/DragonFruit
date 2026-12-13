import type {
  ColorSlot, ColorSlotIndex, InfillPatternType, ModifierOperationType, ModifierStageConfig,
  PerimeterPlacementMode, SlotPipelineConfig, SuppressionScope, TransferCurveType,
} from '../core/types';

export type BuiltInPainterPresetId = 'anchor' | 'structure' | 'detail' | 'contour' | 'micro';
export const BUILT_IN_PRESET_IDS: readonly BuiltInPainterPresetId[] = ['anchor', 'structure', 'detail', 'contour', 'micro'];
export const SAVED_PAINTER_PRESETS_STORAGE_KEY = 'dragonfruit.supportPainter.presets.v1';

export interface SavedPainterPipelinePreset {
  id: string;
  name: string;
  supportPresetId?: string | null;
  autoBrace?: boolean;
  operations: ModifierStageConfig[];
  updatedAt: number;
}

export type CustomPainterPreset = SavedPainterPipelinePreset;

export type ImportPresetsResult =
  | { ok: true; presets: SavedPainterPipelinePreset[] }
  | { ok: false; error: string };

export interface BuiltInPainterPresetSpec {
  minima: { baseSpacingMm: number; endSpacingMm: number; enabled: boolean };
  perimeter: { baseSpacingMm: number; endSpacingMm: number; enabled: boolean; placementMode: PerimeterPlacementMode; insetDistanceMm: number };
  infill: { baseSpacingMm: number; endSpacingMm: number; enabled: boolean; infillPattern: InfillPatternType; insetMarginMm: number };
}

export const BUILT_IN_PAINTER_PRESETS: Readonly<Record<BuiltInPainterPresetId, BuiltInPainterPresetSpec>> = {
  anchor: {
    minima: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true },
    perimeter: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, placementMode: 'boundary', insetDistanceMm: 0.4 },
    infill: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, infillPattern: 'poisson', insetMarginMm: 0.5 },
  },
  structure: {
    minima: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true },
    perimeter: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, placementMode: 'boundary', insetDistanceMm: 0.35 },
    infill: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, infillPattern: 'poisson', insetMarginMm: 0.5 },
  },
  detail: {
    minima: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true },
    perimeter: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, placementMode: 'boundary', insetDistanceMm: 0.25 },
    infill: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, infillPattern: 'honeycomb', insetMarginMm: 0.5 },
  },
  contour: {
    minima: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: false },
    perimeter: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: true, placementMode: 'midline', insetDistanceMm: 0.25 },
    infill: { baseSpacingMm: 2.0, endSpacingMm: 2.0, enabled: false, infillPattern: 'poisson', insetMarginMm: 0.5 },
  },
  micro: {
    minima: { baseSpacingMm: 1.2, endSpacingMm: 1.2, enabled: true },
    perimeter: { baseSpacingMm: 1.2, endSpacingMm: 1.2, enabled: true, placementMode: 'boundary', insetDistanceMm: 0.18 },
    infill: { baseSpacingMm: 1.6, endSpacingMm: 1.6, enabled: true, infillPattern: 'grid', insetMarginMm: 0.35 },
  },
};

const SLOT_DEFAULT_PRESET_MAP: Partial<Record<ColorSlotIndex, BuiltInPainterPresetId>> = { 1: 'anchor', 2: 'structure', 3: 'detail', 4: 'contour' };

const ALL_SLOT_INDICES: readonly ColorSlotIndex[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const VALID_OP_TYPES = new Set<ModifierOperationType>(['minima', 'perimeter', 'infill']);
const VALID_CURVE_TYPES = new Set<TransferCurveType>(['linear', 'sigmoid', 'parabolic', 'cubicBezier']);
const VALID_SCOPES = new Set<SuppressionScope>(['none', 'current', 'all']);
const VALID_PLACEMENT_MODES = new Set<PerimeterPlacementMode>(['boundary', 'midline', 'ridge']);
const VALID_INFILL_PATTERNS = new Set<InfillPatternType>(['poisson', 'grid', 'honeycomb', 'concentric']);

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
  return presetId === 'anchor' ? 'anchor' : presetId === 'structure' ? 'structure' : 'detail';
}

export function defaultAutoBraceForBuiltIn(presetId: BuiltInPainterPresetId): boolean {
  return presetId === 'anchor' || presetId === 'structure';
}

function buildOperationWithId(type: ModifierOperationType, id: string): ModifierStageConfig {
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
  presetId: BuiltInPainterPresetId,
  slotId: ColorSlotIndex | undefined,
  deterministicIds: boolean,
): ModifierStageConfig[] {
  const { minima, perimeter, infill } = BUILT_IN_PAINTER_PRESETS[presetId];
  const makeId = (type: ModifierOperationType) =>
    deterministicIds && slotId !== undefined ? `slot-${slotId}-${type}` : createStageId(type, slotId);
  return [
    { ...buildOperationWithId('minima', makeId('minima')), enabled: minima.enabled, presetId: null, transferCurve: { type: 'linear', baseSpacingMm: minima.baseSpacingMm, endSpacingMm: minima.endSpacingMm } },
    { ...buildOperationWithId('perimeter', makeId('perimeter')), enabled: perimeter.enabled, presetId: null, placementMode: perimeter.placementMode, insetDistanceMm: perimeter.insetDistanceMm, transferCurve: { type: 'linear', baseSpacingMm: perimeter.baseSpacingMm, endSpacingMm: perimeter.endSpacingMm } },
    { ...buildOperationWithId('infill', makeId('infill')), enabled: infill.enabled, presetId: null, infillPattern: infill.infillPattern, insetMarginMm: infill.insetMarginMm, transferCurve: { type: 'linear', baseSpacingMm: infill.baseSpacingMm, endSpacingMm: infill.endSpacingMm } },
  ];
}

export function createBuiltInSlotOperations(
  presetId: BuiltInPainterPresetId,
  slotId?: ColorSlotIndex,
): ModifierStageConfig[] {
  return buildPresetOperations(presetId, slotId, false);
}

export function createDefaultSlotPipelineConfig(slotId: ColorSlotIndex): SlotPipelineConfig {
  if (slotId === 0) return { slotId: 0, isBlocker: true, blockerBufferMm: 0.1, supportPresetId: null, autoBrace: false, operations: [] };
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

function modifierStageStructurallyEqual(a: ModifierStageConfig, b: ModifierStageConfig): boolean {
  const tcA = a.transferCurve, tcB = b.transferCurve;
  const sA = a.suppression, sB = b.suppression;
  const bcA = a.branchConsolidation, bcB = b.branchConsolidation;
  if (
    a.type !== b.type || a.enabled !== b.enabled || a.label !== b.label ||
    (a.presetId ?? null) !== (b.presetId ?? null) || a.maxNormalZ !== b.maxNormalZ ||
    a.placementMode !== b.placementMode || a.insetDistanceMm !== b.insetDistanceMm ||
    a.wrapFraction !== b.wrapFraction || a.ridgeAngleThresholdDeg !== b.ridgeAngleThresholdDeg ||
    a.inflectionSensitivity !== b.inflectionSensitivity || a.infillPattern !== b.infillPattern ||
    a.insetMarginMm !== b.insetMarginMm || a.minOverhangNormalZ !== b.minOverhangNormalZ ||
    tcA.type !== tcB.type || tcA.baseSpacingMm !== tcB.baseSpacingMm || tcA.endSpacingMm !== tcB.endSpacingMm ||
    tcA.steepness !== tcB.steepness || tcA.exponent !== tcB.exponent ||
    tcA.zStartMm !== tcB.zStartMm || tcA.zEndMm !== tcB.zEndMm ||
    sA.scope !== sB.scope || sA.suppressMinima !== sB.suppressMinima ||
    sA.suppressPerimeter !== sB.suppressPerimeter || sA.suppressInfill !== sB.suppressInfill ||
    sA.radiusMultiplier !== sB.radiusMultiplier
  ) return false;
  if ((tcA.controlPoints === undefined) !== (tcB.controlPoints === undefined)) return false;
  if (tcA.controlPoints && tcB.controlPoints && tcA.controlPoints.some((v, i) => v !== tcB.controlPoints![i])) return false;
  if ((bcA === undefined) !== (bcB === undefined)) return false;
  return !bcA || !bcB || (bcA.enabled === bcB.enabled && bcA.searchRadiusMm === bcB.searchRadiusMm && bcA.maxBranchAngleDeg === bcB.maxBranchAngleDeg);
}

export function modifierStagesStructurallyEqual(
  a: readonly ModifierStageConfig[],
  b: readonly ModifierStageConfig[],
): boolean {
  return a.length === b.length && a.every((op, i) => modifierStageStructurallyEqual(op, b[i]));
}

export function slotPipelineConfigMatchesDefault(config: SlotPipelineConfig): boolean {
  const def = createDefaultSlotPipelineConfig(config.slotId);
  return (
    config.slotId === def.slotId && config.isBlocker === def.isBlocker &&
    config.blockerBufferMm === def.blockerBufferMm &&
    (config.supportPresetId ?? null) === (def.supportPresetId ?? null) &&
    Boolean(config.autoBrace) === Boolean(def.autoBrace) &&
    config.operations.length === def.operations.length &&
    def.operations.every((op, i) => modifierStageStructurallyEqual(config.operations[i], op))
  );
}

export function slotMatchesV4Default(
  slot: ColorSlot,
  config: SlotPipelineConfig,
  defaultSlot: ColorSlot,
): boolean {
  if (
    slot.id !== defaultSlot.id || slot.name !== defaultSlot.name || slot.color !== defaultSlot.color ||
    slot.isBlocker !== defaultSlot.isBlocker || slot.visible !== defaultSlot.visible ||
    slot.locked !== defaultSlot.locked || (slot.presetId ?? null) !== (defaultSlot.presetId ?? null) ||
    slot.blockerBufferMm !== defaultSlot.blockerBufferMm ||
    JSON.stringify(slot.manualOverrides ?? null) !== JSON.stringify(defaultSlot.manualOverrides ?? null)
  ) return false;
  return config.slotId === slot.id && slotPipelineConfigMatchesDefault(config);
}

export function renameCustomPreset(
  presets: readonly CustomPainterPreset[],
  presetId: string,
  nextName: string,
): CustomPainterPreset[] {
  const trimmed = nextName.trim();
  if (!trimmed) return [...presets];
  const target = presets.find((p) => p.id === presetId);
  if (!target || target.name === trimmed) return [...presets];
  if (presets.some((p) => p.id !== presetId && p.name.toLowerCase() === trimmed.toLowerCase())) {
    return [...presets];
  }
  const now = Date.now();
  return presets.map((p) => (p.id === presetId ? { ...p, name: trimmed, updatedAt: now } : p));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function validateModifierStage(raw: unknown): ModifierStageConfig | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.enabled !== 'boolean') return null;
  if (typeof raw.type !== 'string' || !VALID_OP_TYPES.has(raw.type as ModifierOperationType)) return null;

  if (!isRecord(raw.transferCurve)) return null;
  const tc = raw.transferCurve;
  if (typeof tc.type !== 'string' || !VALID_CURVE_TYPES.has(tc.type as TransferCurveType)) return null;
  if (!isPosNum(tc.baseSpacingMm) || !isPosNum(tc.endSpacingMm)) return null;
  if (tc.controlPoints !== undefined && (!Array.isArray(tc.controlPoints) || tc.controlPoints.length !== 4 || !tc.controlPoints.every((n) => typeof n === 'number' && Number.isFinite(n)))) {
    return null;
  }

  if (!isRecord(raw.suppression)) return null;
  const sup = raw.suppression;
  if (typeof sup.scope !== 'string' || !VALID_SCOPES.has(sup.scope as SuppressionScope)) return null;
  if (typeof sup.suppressMinima !== 'boolean' || typeof sup.suppressPerimeter !== 'boolean' || typeof sup.suppressInfill !== 'boolean') return null;

  if (raw.placementMode !== undefined && (typeof raw.placementMode !== 'string' || !VALID_PLACEMENT_MODES.has(raw.placementMode as PerimeterPlacementMode))) return null;
  if (raw.infillPattern !== undefined && (typeof raw.infillPattern !== 'string' || !VALID_INFILL_PATTERNS.has(raw.infillPattern as InfillPatternType))) return null;
  if (raw.branchConsolidation !== undefined) {
    const bc = raw.branchConsolidation;
    if (!isRecord(bc) || typeof bc.enabled !== 'boolean' || typeof bc.searchRadiusMm !== 'number' || !Number.isFinite(bc.searchRadiusMm) || typeof bc.maxBranchAngleDeg !== 'number' || !Number.isFinite(bc.maxBranchAngleDeg)) {
      return null;
    }
  }
  return cloneModifierStage(raw as unknown as ModifierStageConfig);
}

function validateSavedPreset(raw: unknown): SavedPainterPipelinePreset | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.name !== 'string' || !raw.name.trim()) return null;
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || !Array.isArray(raw.operations)) return null;
  const operations: ModifierStageConfig[] = [];
  for (const item of raw.operations) {
    const op = validateModifierStage(item);
    if (!op) return null;
    operations.push(op);
  }
  const supportPresetId = raw.supportPresetId === null || typeof raw.supportPresetId === 'string' ? raw.supportPresetId : undefined;
  const autoBrace = typeof raw.autoBrace === 'boolean' ? raw.autoBrace : undefined;
  return { id: raw.id.trim(), name: raw.name.trim(), ...(supportPresetId !== undefined ? { supportPresetId } : {}), ...(autoBrace !== undefined ? { autoBrace } : {}), operations, updatedAt: raw.updatedAt };
}

function getStorageSafe(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadSavedPresets(): SavedPainterPipelinePreset[] {
  const storage = getStorageSafe();
  if (!storage) return [];
  try {
    const raw = storage.getItem(SAVED_PAINTER_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = importPresetsFromJson(raw);
    return parsed.ok ? parsed.presets : [];
  } catch {
    return [];
  }
}

export function persistSavedPresets(presets: readonly SavedPainterPipelinePreset[]): boolean {
  const storage = getStorageSafe();
  if (!storage) return false;
  try {
    storage.setItem(SAVED_PAINTER_PRESETS_STORAGE_KEY, exportPresetsToJson(presets));
    return true;
  } catch {
    return false;
  }
}

export function exportPresetsToJson(presets: readonly SavedPainterPipelinePreset[]): string {
  const clean = presets.map((p) => ({
    id: p.id, name: p.name,
    ...(p.supportPresetId !== undefined ? { supportPresetId: p.supportPresetId } : {}),
    ...(p.autoBrace !== undefined ? { autoBrace: p.autoBrace } : {}),
    operations: p.operations.map(cloneModifierStage), updatedAt: p.updatedAt,
  }));
  return JSON.stringify({ version: 1, presets: clean }, null, 2);
}

export function importPresetsFromJson(rawJson: string): ImportPresetsResult {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) return { ok: false, error: 'Preset JSON input is empty.' };
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return { ok: false, error: 'Malformed JSON in preset payload.' }; }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.presets)) {
    return { ok: false, error: 'Preset payload must be a version 1 object with a presets array.' };
  }
  const presets: SavedPainterPipelinePreset[] = [];
  for (let i = 0; i < parsed.presets.length; i++) {
    const validated = validateSavedPreset(parsed.presets[i]);
    if (!validated) return { ok: false, error: `Invalid preset entry or operation structure at index ${i}.` };
    presets.push(validated);
  }
  return { ok: true, presets };
}

export function resolveStageIndex(ops: readonly ModifierStageConfig[], target: string | number): number {
  return typeof target === 'number' ? (target >= 0 && target < ops.length ? target : -1) : ops.findIndex((op) => op.id === target);
}

export function patchModifierStage(curr: ModifierStageConfig, patch: Partial<ModifierStageConfig>): ModifierStageConfig {
  return cloneModifierStage({
    ...curr, ...patch,
    transferCurve: patch.transferCurve ? { ...curr.transferCurve, ...patch.transferCurve } : curr.transferCurve,
    suppression: patch.suppression ? { ...curr.suppression, ...patch.suppression } : curr.suppression,
    branchConsolidation: patch.branchConsolidation
      ? { ...(curr.branchConsolidation ?? { enabled: false, searchRadiusMm: 4, maxBranchAngleDeg: 45 }), ...patch.branchConsolidation }
      : curr.branchConsolidation,
  });
}

export function resolvePresetOperations(slotId: ColorSlotIndex, presetId: string, savedPresets: readonly SavedPainterPipelinePreset[]): ModifierStageConfig[] | null {
  if (isBuiltInPresetId(presetId)) return createBuiltInSlotOperations(presetId, slotId);
  const custom = savedPresets.find((p) => p.id === presetId);
  return custom ? custom.operations.map((op) => ({ ...cloneModifierStage(op), id: createStageId(op.type, slotId) })) : null;
}

export function resolvePresetDefaults(presetId: string, savedPresets: readonly SavedPainterPipelinePreset[]): { supportPresetId: string | null; autoBrace: boolean } | null {
  if (isBuiltInPresetId(presetId)) return { supportPresetId: defaultSupportPresetForBuiltIn(presetId), autoBrace: defaultAutoBraceForBuiltIn(presetId) };
  const custom = savedPresets.find((p) => p.id === presetId);
  return custom ? { supportPresetId: custom.supportPresetId ?? null, autoBrace: custom.autoBrace ?? false } : null;
}

export function upsertCustomPreset(
  savedPresets: readonly SavedPainterPipelinePreset[],
  name: string,
  operations: readonly ModifierStageConfig[],
  createId: () => string,
  meta?: { supportPresetId?: string | null; autoBrace?: boolean },
): { preset: SavedPainterPipelinePreset; nextPresets: SavedPainterPipelinePreset[] } | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const existing = savedPresets.find((p) => p.name.toLowerCase() === trimmed.toLowerCase());
  const preset: SavedPainterPipelinePreset = {
    id: existing?.id ?? `custom-${createId()}`,
    name: trimmed,
    ...(meta?.supportPresetId !== undefined ? { supportPresetId: meta.supportPresetId } : {}),
    ...(meta?.autoBrace !== undefined ? { autoBrace: meta.autoBrace } : {}),
    operations: operations.map(cloneModifierStage),
    updatedAt: Date.now(),
  };
  const nextPresets = [...savedPresets.filter((p) => p.id !== preset.id), preset];
  persistSavedPresets(nextPresets);
  return { preset, nextPresets };
}

export function mergeImportedPresets(
  savedPresets: readonly SavedPainterPipelinePreset[],
  rawJson: string,
): { result: ImportPresetsResult; nextPresets?: SavedPainterPipelinePreset[] } {
  const result = importPresetsFromJson(rawJson);
  if (!result.ok) return { result };
  const usedIds = new Set(savedPresets.map((p) => p.id));
  const usedNames = new Set(savedPresets.map((p) => p.name.toLowerCase()));
  const nextPresets: SavedPainterPipelinePreset[] = [...savedPresets];
  const added: SavedPainterPipelinePreset[] = [];
  for (const p of result.presets) {
    let finalId = p.id;
    let finalName = p.name;
    if (usedIds.has(p.id) || usedNames.has(p.name.toLowerCase())) {
      let n = 1;
      do { finalName = n === 1 ? `${p.name} (Imported)` : `${p.name} (Imported ${n})`; n += 1; } while (usedNames.has(finalName.toLowerCase()));
      let k = 1;
      do { finalId = k === 1 ? `${p.id}-imported` : `${p.id}-imported-${k}`; k += 1; } while (usedIds.has(finalId));
    }
    usedIds.add(finalId);
    usedNames.add(finalName.toLowerCase());
    const entry = finalId === p.id && finalName === p.name ? p : { ...p, id: finalId, name: finalName };
    added.push(entry);
    nextPresets.push(entry);
  }
  persistSavedPresets(nextPresets);
  return { result: { ok: true, presets: added }, nextPresets };
}
