import type {
  ColorSlot, ColorSlotIndex, InfillPatternType, ModifierOperationType, ModifierStageConfig,
  PerimeterPlacementMode, SlotPipelineConfig, SuppressionScope, TransferCurveType,
} from '../core/types';
import {
  cloneModifierStage,
  createBuiltInSlotOperations,
  createDefaultSlotPipelineConfig,
  createStageId,
  defaultAutoBraceForBuiltIn,
  defaultSupportPresetForBuiltIn,
  isBuiltInPresetId,
  slotBrushEquals,
} from './presetBrushes';

export {
  BUILT_IN_PAINTER_PRESETS,
  BUILT_IN_PRESET_IDS,
  DEFAULT_CUSTOM_SLOT_BRUSH,
  PRESET_BRUSHES,
  SLOT_DEFAULT_PRESET_MAP,
  brushMatchesSlotBrush,
  buildOperationWithId,
  buildSelectColorSlotPatch,
  buildSelectPresetBrushPatch,
  cloneModifierStage,
  createBuiltInSlotOperations,
  createDefaultOperation,
  createDefaultSlotConfigs,
  createDefaultSlotPipelineConfig,
  createStageId,
  defaultAutoBraceForBuiltIn,
  defaultSupportPresetForBuiltIn,
  findPresetBrushForSlot,
  getDefaultSlotBrush,
  getPresetBrushById,
  isBuiltInPresetId,
  normalizeSlotAssociatedBrush,
  resolveSlotAssociatedBrush,
  slotBrushEquals,
  type BuiltInPainterPresetId,
  type BuiltInPainterPresetSpec,
  type BuiltInStageSpec,
  type PresetBrushDefinition,
  type PresetBrushId,
  type SelectPresetBrushSlice,
} from './presetBrushes';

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

const VALID_OP_TYPES = new Set<ModifierOperationType>(['minima', 'perimeter', 'infill']);
const VALID_CURVE_TYPES = new Set<TransferCurveType>(['linear', 'sigmoid', 'parabolic', 'cubicBezier']);
const VALID_SCOPES = new Set<SuppressionScope>(['none', 'current', 'all']);
const VALID_PLACEMENT_MODES = new Set<PerimeterPlacementMode>(['boundary', 'midline', 'ridge']);
const VALID_INFILL_PATTERNS = new Set<InfillPatternType>(['poisson', 'grid', 'honeycomb', 'concentric']);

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
    (slot.sidebarVisible !== false) !== (defaultSlot.sidebarVisible !== false) ||
    Boolean(slot.stackConfigured) !== Boolean(defaultSlot.stackConfigured) ||
    slot.locked !== defaultSlot.locked || (slot.presetId ?? null) !== (defaultSlot.presetId ?? null) ||
    slot.blockerBufferMm !== defaultSlot.blockerBufferMm ||
    !slotBrushEquals(slot.associatedBrush, defaultSlot.associatedBrush) ||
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
