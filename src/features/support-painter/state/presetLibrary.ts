import type {
  ColorSlotIndex,
  InfillPatternType,
  ModifierOperationType,
  ModifierStageConfig,
  PerimeterPlacementMode,
  SuppressionScope,
  TransferCurveType,
} from '../core/types';
import { cloneModifierStage } from './serialization';

export type BuiltInPainterPresetId = 'anchor' | 'structure' | 'detail' | 'micro';
export const BUILT_IN_PRESET_IDS: readonly BuiltInPainterPresetId[] = ['anchor', 'structure', 'detail', 'micro'];
export const SAVED_PAINTER_PRESETS_STORAGE_KEY = 'dragonfruit.supportPainter.presets.v1';

export interface SavedPainterPipelinePreset {
  id: string;
  name: string;
  operations: ModifierStageConfig[];
  updatedAt: number;
}

export type ImportPresetsResult =
  | { ok: true; presets: SavedPainterPipelinePreset[] }
  | { ok: false; error: string };

const VALID_OP_TYPES = new Set<ModifierOperationType>(['minima', 'perimeter', 'infill']);
const VALID_CURVE_TYPES = new Set<TransferCurveType>(['linear', 'sigmoid', 'parabolic', 'cubicBezier']);
const VALID_SCOPES = new Set<SuppressionScope>(['none', 'current', 'all']);
const VALID_PLACEMENT_MODES = new Set<PerimeterPlacementMode>(['boundary', 'midline', 'ridge']);
const VALID_INFILL_PATTERNS = new Set<InfillPatternType>(['poisson', 'grid', 'honeycomb', 'concentric']);

let stageSeq = 1;

export function createStageId(type: ModifierOperationType, slotId?: ColorSlotIndex): string {
  const prefix = slotId !== undefined ? `slot-${slotId}-${type}` : `stage-${type}`;
  return `${prefix}-${(stageSeq++).toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function isBuiltInPresetId(id: string): id is BuiltInPainterPresetId {
  return (BUILT_IN_PRESET_IDS as readonly string[]).includes(id);
}

export function createDefaultOperation(type: ModifierOperationType, slotId?: ColorSlotIndex): ModifierStageConfig {
  const id = createStageId(type, slotId);
  if (type === 'minima') {
    return {
      id, type: 'minima', enabled: true, label: 'Local Minima',
      transferCurve: { type: 'linear', baseSpacingMm: 2.0, endSpacingMm: 3.5 },
      suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 1.0 },
      branchConsolidation: { enabled: true, searchRadiusMm: 4.0, maxBranchAngleDeg: 45 },
      maxNormalZ: -0.15,
    };
  }
  if (type === 'perimeter') {
    return {
      id, type: 'perimeter', enabled: true, label: 'Perimeter Contour',
      transferCurve: { type: 'linear', baseSpacingMm: 2.5, endSpacingMm: 4.0 },
      suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 0.9 },
      placementMode: 'boundary', insetDistanceMm: 0.35, wrapFraction: 1.0, ridgeAngleThresholdDeg: 30, inflectionSensitivity: 0.5,
    };
  }
  return {
    id, type: 'infill', enabled: true, label: 'Surface Infill',
    transferCurve: { type: 'linear', baseSpacingMm: 3.0, endSpacingMm: 5.0 },
    suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.85 },
    infillPattern: 'poisson', insetMarginMm: 0.5, minOverhangNormalZ: -0.25,
  };
}

interface PresetTuning {
  minima: [number, number];
  perimeter: [number, number, number];
  infill: [number, number, InfillPatternType];
}

const BUILT_IN_TUNING: Record<BuiltInPainterPresetId, PresetTuning> = {
  anchor: { minima: [1.4, 2.4], perimeter: [1.6, 2.8, 0.4], infill: [2.2, 3.5, 'poisson'] },
  structure: { minima: [2.2, 3.8], perimeter: [2.5, 4.2, 0.35], infill: [3.2, 5.0, 'poisson'] },
  detail: { minima: [1.1, 2.0], perimeter: [1.5, 2.8, 0.25], infill: [2.4, 3.8, 'honeycomb'] },
  micro: { minima: [0.75, 1.4], perimeter: [1.0, 1.8, 0.18], infill: [1.6, 2.6, 'grid'] },
};

export function createBuiltInSlotOperations(
  presetId: BuiltInPainterPresetId,
  slotId?: ColorSlotIndex,
): ModifierStageConfig[] {
  const { minima, perimeter, infill } = BUILT_IN_TUNING[presetId];
  return [
    { ...createDefaultOperation('minima', slotId), presetId, transferCurve: { type: 'linear', baseSpacingMm: minima[0], endSpacingMm: minima[1] } },
    { ...createDefaultOperation('perimeter', slotId), presetId, insetDistanceMm: perimeter[2], transferCurve: { type: 'linear', baseSpacingMm: perimeter[0], endSpacingMm: perimeter[1] } },
    { ...createDefaultOperation('infill', slotId), presetId, infillPattern: infill[2], transferCurve: { type: 'linear', baseSpacingMm: infill[0], endSpacingMm: infill[1] } },
  ];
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
  return { id: raw.id.trim(), name: raw.name.trim(), operations, updatedAt: raw.updatedAt };
}

function getStorageSafe(): Storage | null {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? (globalThis.localStorage ?? null) : null;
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
    id: p.id, name: p.name, operations: p.operations.map(cloneModifierStage), updatedAt: p.updatedAt,
  }));
  return JSON.stringify({ version: 1, presets: clean }, null, 2);
}

export function importPresetsFromJson(rawJson: string): ImportPresetsResult {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return { ok: false, error: 'Preset JSON input is empty.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Malformed JSON in preset payload.' };
  }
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
  return typeof target === 'number'
    ? (target >= 0 && target < ops.length ? target : -1)
    : ops.findIndex((op) => op.id === target);
}

export function patchModifierStage(curr: ModifierStageConfig, patch: Partial<ModifierStageConfig>): ModifierStageConfig {
  return cloneModifierStage({
    ...curr,
    ...patch,
    transferCurve: patch.transferCurve ? { ...curr.transferCurve, ...patch.transferCurve } : curr.transferCurve,
    suppression: patch.suppression ? { ...curr.suppression, ...patch.suppression } : curr.suppression,
    branchConsolidation: patch.branchConsolidation
      ? { ...(curr.branchConsolidation ?? { enabled: false, searchRadiusMm: 4, maxBranchAngleDeg: 45 }), ...patch.branchConsolidation }
      : curr.branchConsolidation,
  });
}

export function resolvePresetOperations(
  slotId: ColorSlotIndex,
  presetId: string,
  savedPresets: readonly SavedPainterPipelinePreset[],
): ModifierStageConfig[] | null {
  if (isBuiltInPresetId(presetId)) return createBuiltInSlotOperations(presetId, slotId);
  const custom = savedPresets.find((p) => p.id === presetId);
  return custom ? custom.operations.map((op) => ({ ...cloneModifierStage(op), id: createStageId(op.type, slotId) })) : null;
}

export function upsertCustomPreset(
  savedPresets: readonly SavedPainterPipelinePreset[],
  name: string,
  operations: readonly ModifierStageConfig[],
  createId: () => string,
): { preset: SavedPainterPipelinePreset; nextPresets: SavedPainterPipelinePreset[] } | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const existing = savedPresets.find((p) => p.name.toLowerCase() === trimmed.toLowerCase());
  const preset: SavedPainterPipelinePreset = {
    id: existing?.id ?? `custom-${createId()}`,
    name: trimmed,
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
  const merged = new Map(savedPresets.map((p) => [p.id, p]));
  for (const p of result.presets) merged.set(p.id, p);
  const nextPresets = Array.from(merged.values());
  persistSavedPresets(nextPresets);
  return { result, nextPresets };
}
