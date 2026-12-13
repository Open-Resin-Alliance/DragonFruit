import type { ColorSlot, ModifierStageConfig } from '../core/types';
import {
  PRESET_BRUSHES,
  cloneModifierStage,
  createBuiltInSlotOperations,
  createDefaultOperation,
  defaultAutoBraceForBuiltIn,
  defaultSupportPresetForBuiltIn,
  type BuiltInPainterPresetId,
  type PresetBrushDefinition,
  type SavedPainterPipelinePreset,
} from './presetLibrary';
import { createRegionUuid } from './serialization';

export function cloneSavedPresets(
  presets: readonly SavedPainterPipelinePreset[],
): SavedPainterPipelinePreset[] {
  return presets.map((p) => ({
    ...p,
    operations: p.operations.map(cloneModifierStage),
  }));
}

export function dedupePresetName(
  presets: readonly SavedPainterPipelinePreset[],
  baseName: string,
): string {
  const trimmed = baseName.trim() || 'Custom Stack';
  const existing = new Set(presets.map((p) => p.name.toLowerCase()));
  if (!existing.has(trimmed.toLowerCase())) return trimmed;
  let suffix = 2;
  while (existing.has(`${trimmed} ${suffix}`.toLowerCase())) suffix += 1;
  return `${trimmed} ${suffix}`;
}

export function createNewDraftPreset(
  presets: readonly SavedPainterPipelinePreset[],
  baseName: string,
): SavedPainterPipelinePreset {
  return {
    id: `custom-${createRegionUuid()}`,
    name: dedupePresetName(presets, baseName),
    supportPresetId: 'structure',
    autoBrace: false,
    operations: [
      createDefaultOperation('minima'),
      createDefaultOperation('infill'),
    ],
    updatedAt: Date.now(),
  };
}

export function duplicateBuiltInDraftPreset(
  presets: readonly SavedPainterPipelinePreset[],
  builtInId: BuiltInPainterPresetId,
  baseName: string,
): SavedPainterPipelinePreset {
  return {
    id: `custom-${createRegionUuid()}`,
    name: dedupePresetName(presets, baseName),
    supportPresetId: defaultSupportPresetForBuiltIn(builtInId),
    autoBrace: defaultAutoBraceForBuiltIn(builtInId),
    operations: createBuiltInSlotOperations(builtInId),
    updatedAt: Date.now(),
  };
}

export function reorderModifierStages(
  ops: readonly ModifierStageConfig[],
  from: number,
  to: number,
): ModifierStageConfig[] {
  if (from < 0 || to < 0 || from >= ops.length || to >= ops.length || from === to) {
    return [...ops];
  }
  const next = [...ops];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function findFirstVisibleSidebarPreset(
  slots: readonly ColorSlot[],
): PresetBrushDefinition | undefined {
  return PRESET_BRUSHES.find((p) => {
    const sl = slots.find((s) => s.id === p.slotId);
    return sl?.sidebarVisible !== false;
  });
}
