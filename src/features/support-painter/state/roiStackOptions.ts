import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  DEFAULT_COLOR_SLOTS,
  type ColorSlot,
  type ColorSlotIndex,
  type FailedPlacementCandidate,
  type PaintRegion,
  type PipelineExecutionResult,
  type RegionStackOverride,
  type SlotPipelineConfig,
} from '../core/types';
import { buildPrunedModelStagingPatch } from './modelSnapshotSync';
import {
  BUILT_IN_PRESET_IDS,
  isBuiltInPresetId,
  modifierStagesStructurallyEqual,
  resolvePresetDefaults,
  resolvePresetOperations,
  slotMatchesV4Default,
  type BuiltInPainterPresetId,
  type SavedPainterPipelinePreset,
} from './presetLibrary';
import {
  cloneColorSlots,
  clonePaintRegions,
  cloneSlotConfigs,
  isColorSlotIndex,
  pruneRegionSelection,
  type ModelConsolidationSettings,
} from './serialization';

export type RoiStackTranslateFn = (descriptor: MessageDescriptor) => string;

export const BUILT_IN_PRESET_LABELS: Record<BuiltInPainterPresetId, MessageDescriptor> = {
  anchor: msg`Anchor`,
  structure: msg`Structure`,
  detail: msg`Detail`,
  'path-follow': msg`Path Follow`,
  contour: msg`Contour`,
  crevice: msg`Crevice`,
  micro: msg`Micro`,
  'dense-infill': msg`Dense Infill (Detail)`,
  'gradient-infill': msg`Gradient Infill (Structure)`,
  'chunky-solid': msg`Chunky Solid (Mixed)`,
  'mixed-footing': msg`Mixed Footing`,
  'double-perimeter-demo': msg`Double Perimeter Demo`,
};

const DEFAULT_SLOT_LABEL_MAP: Record<ColorSlotIndex, MessageDescriptor> = {
  0: msg({ message: 'Support Blocker', comment: 'Support Painter Slot 0 default name' }),
  1: msg({ message: 'Heavy Anchor', comment: 'Support Painter Slot 1 default name' }),
  2: msg({ message: 'Structure', comment: 'Support Painter Slot 2 default name' }),
  3: msg({ message: 'Free Region', comment: 'Support Painter Slot 3 default name' }),
  4: msg({ message: 'Path Follow', comment: 'Support Painter Slot 4 default name' }),
  5: msg({ message: 'Contour', comment: 'Support Painter Slot 5 default name' }),
  6: msg({ message: 'Crevice', comment: 'Support Painter Slot 6 default name' }),
  7: msg({ message: 'Medium Foundation', comment: 'Support Painter Slot 7 default name' }),
  8: msg({ message: 'Snap Line', comment: 'Support Painter Slot 8 default name' }),
  9: msg({ message: 'Perimeter Demo', comment: 'Support Painter Slot 9 default name' }),
  10: msg({ message: 'Custom Slot 1', comment: 'Support Painter Custom Slot 1 default name' }),
  11: msg({ message: 'Custom Slot 2', comment: 'Support Painter Custom Slot 2 default name' }),
  12: msg({ message: 'Custom Slot 3', comment: 'Support Painter Custom Slot 3 default name' }),
  13: msg({ message: 'Custom Slot 4', comment: 'Support Painter Custom Slot 4 default name' }),
  14: msg({ message: 'Custom Slot 5', comment: 'Support Painter Custom Slot 5 default name' }),
  15: msg({ message: 'Custom Slot 6', comment: 'Support Painter Custom Slot 6 default name' }),
};

const formatModifiedSlotLabel = (name: string, t: RoiStackTranslateFn) => t(msg`${name} (Modified)`);

function translateSlotName(slot: ColorSlot, t: RoiStackTranslateFn): string {
  const def = DEFAULT_COLOR_SLOTS.find((d) => d.id === slot.id);
  const desc = DEFAULT_SLOT_LABEL_MAP[slot.id];
  if (desc && def && slot.name === def.name) return t(desc);
  return slot.name;
}

export interface RoiStackDropdownOption {
  value: string;
  label: string;
  group: 'builtin' | 'custom' | 'slot' | 'blocker';
}

function slotConfigMatchesPreset(
  slot: ColorSlot,
  slotConfig: SlotPipelineConfig | undefined,
  presetId: string,
  savedPresets: readonly SavedPainterPipelinePreset[],
): boolean {
  if (!slotConfig || slot.id === 0 || slot.isBlocker) return false;
  const baseOps = resolvePresetOperations(slot.id, presetId, savedPresets);
  if (!baseOps || !modifierStagesStructurallyEqual(slotConfig.operations, baseOps)) return false;
  const meta = resolvePresetDefaults(presetId, savedPresets);
  if (!meta) return false;
  return (
    (slotConfig.supportPresetId ?? null) === (meta.supportPresetId ?? null) &&
    Boolean(slotConfig.autoBrace) === meta.autoBrace
  );
}

/**
 * Builds the unified ROI stack dropdown option list:
 * 10 built-in Stack Presets -> saved custom presets -> imported override (if absent locally)
 * -> active unsaved/modified custom slots -> Support Blocker always at the very bottom.
 * Contains zero `[#]` bracket prefixes.
 */
export function buildRoiStackDropdownOptions(
  slots: readonly ColorSlot[],
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>,
  savedPresets: readonly SavedPainterPipelinePreset[],
  currentRegion: PaintRegion | undefined,
  translate: RoiStackTranslateFn,
): RoiStackDropdownOption[] {
  const options: RoiStackDropdownOption[] = [];
  const seenPresetIds = new Set<string>();

  for (const id of BUILT_IN_PRESET_IDS) {
    seenPresetIds.add(id);
    options.push({ value: `preset:${id}`, label: translate(BUILT_IN_PRESET_LABELS[id]), group: 'builtin' });
  }
  for (const preset of savedPresets) {
    if (seenPresetIds.has(preset.id)) continue;
    seenPresetIds.add(preset.id);
    options.push({ value: `preset:${preset.id}`, label: preset.name, group: 'custom' });
  }
  if (currentRegion?.stackOverride && !seenPresetIds.has(currentRegion.stackOverride.presetId)) {
    const ov = currentRegion.stackOverride;
    options.push({
      value: `preset:${ov.presetId}`,
      label: ov.presetName?.trim() || ov.presetId,
      group: 'custom',
    });
  }

  for (const slot of slots) {
    if (slot.id === 0 || slot.isBlocker) continue;
    const cfg = slotConfigs[slot.id];
    const isCurrentUnoverridden = Boolean(currentRegion && !currentRegion.stackOverride && currentRegion.slotId === slot.id);
    if (slot.presetId && seenPresetIds.has(slot.presetId)) {
      if (!slotConfigMatchesPreset(slot, cfg, slot.presetId, savedPresets)) {
        options.push({
          value: `slot:${slot.id}`,
          label: formatModifiedSlotLabel(translateSlotName(slot, translate), translate),
          group: 'slot',
        });
      }
      continue;
    }
    const defSlot = DEFAULT_COLOR_SLOTS[slot.id];
    const isCustomized = Boolean(defSlot && cfg && !slotMatchesV4Default(slot, cfg, defSlot));
    if (isCurrentUnoverridden || isCustomized) {
      options.push({ value: `slot:${slot.id}`, label: translateSlotName(slot, translate), group: 'slot' });
    }
  }

  options.push({ value: 'blocker', label: translate(msg`Support Blocker`), group: 'blocker' });
  return options;
}

/** Resolves the current dropdown option value for a given PaintRegion. */
export function getRegionStackOptionValue(
  region: PaintRegion,
  slots: readonly ColorSlot[],
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>,
  savedPresets: readonly SavedPainterPipelinePreset[],
): string {
  const slot = slots.find((s) => s.id === region.slotId);
  if (region.slotId === 0 || slot?.isBlocker) return 'blocker';
  if (region.stackOverride) return `preset:${region.stackOverride.presetId}`;
  if (slot?.presetId) {
    const known = isBuiltInPresetId(slot.presetId) || savedPresets.some((p) => p.id === slot.presetId);
    if (known && slotConfigMatchesPreset(slot, slotConfigs[slot.id], slot.presetId, savedPresets)) {
      return `preset:${slot.presetId}`;
    }
  }
  return `slot:${region.slotId}`;
}

/** Resolves the effective SlotPipelineConfig for a region, honoring per-ROI `stackOverride`. */
export function resolveEffectiveRegionSlotConfig(
  region: Pick<PaintRegion, 'slotId' | 'stackOverride'>,
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>,
): SlotPipelineConfig {
  const base = slotConfigs[region.slotId];
  const ov = region.stackOverride;
  if (!ov || region.slotId === 0 || base?.isBlocker) return base;
  return {
    ...base,
    supportPresetId: ov.supportPresetId !== undefined ? ov.supportPresetId : base.supportPresetId,
    autoBrace: ov.autoBrace !== undefined ? ov.autoBrace : base.autoBrace,
    operations: ov.operations,
  };
}

export interface AssignRegionStackStateSlice {
  currentModelId: string | null;
  regions: PaintRegion[];
  regionsByModel: Map<string, PaintRegion[]>;
  slots: ColorSlot[];
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
  savedPresets: SavedPainterPipelinePreset[];
  overlayVersion: number;
}

/** Builds a store patch assigning one or more ROIs to a preset, slot, or Support Blocker. */
export function buildAssignRegionStackPatch(
  s: AssignRegionStackStateSlice,
  regionIds: readonly string[],
  optionValue: string,
) {
  const targetSet = new Set(regionIds);
  if (targetSet.size === 0 || !optionValue) return s;

  const firstEnforcerSlot = (s.slots.find((sl) => sl.id >= 1 && !sl.isBlocker)?.id ?? 1) as ColorSlotIndex;

  const resolveForRegion = (r: PaintRegion): PaintRegion => {
    if (!targetSet.has(r.id) || r.locked || r.kind === 'islands') return r;
    if (optionValue === 'blocker' || optionValue === '0') {
      return { ...r, slotId: 0, stackOverride: undefined };
    }
    const slotMatch = /^slot:(\d{1,2})$/.exec(optionValue) ?? /^([1-9]\d?)$/.exec(optionValue);
    if (slotMatch) {
      const parsed = Number(slotMatch[1]);
      if (isColorSlotIndex(parsed)) return { ...r, slotId: parsed, stackOverride: undefined };
    }
    if (optionValue.startsWith('preset:')) {
      const presetId = optionValue.slice('preset:'.length);
      const matchingSlot = s.slots.find(
        (sl) =>
          sl.id >= 1 && !sl.isBlocker && sl.presetId === presetId &&
          slotConfigMatchesPreset(sl, s.slotConfigs[sl.id], presetId, s.savedPresets),
      );
      if (matchingSlot) return { ...r, slotId: matchingSlot.id, stackOverride: undefined };

      const hostSlotId: ColorSlotIndex =
        r.slotId !== 0 && !s.slots.find((sl) => sl.id === r.slotId)?.isBlocker ? r.slotId : firstEnforcerSlot;
      const ops = resolvePresetOperations(hostSlotId, presetId, s.savedPresets);
      if (!ops) return r;
      const meta = resolvePresetDefaults(presetId, s.savedPresets);
      const customName = s.savedPresets.find((p) => p.id === presetId)?.name;
      const stackOverride: RegionStackOverride = {
        presetId,
        ...(customName ? { presetName: customName } : {}),
        supportPresetId: meta ? meta.supportPresetId : null,
        autoBrace: meta ? meta.autoBrace : false,
        operations: ops,
      };
      return { ...r, slotId: hostSlotId, stackOverride };
    }
    return r;
  };

  let changed = false;
  const nextRegions = s.regions.map((r) => {
    const next = resolveForRegion(r);
    if (next !== r) changed = true;
    return next;
  });
  if (!changed) return s;

  const regionsByModel = s.currentModelId
    ? new Map(s.regionsByModel).set(s.currentModelId, clonePaintRegions(nextRegions))
    : s.regionsByModel;
  return { regions: nextRegions, regionsByModel, overlayVersion: s.overlayVersion + 1 };
}

/** Builds a store patch setting `locked` on one or more ROIs across active and per-model state. */
export function buildSetRegionsLockedPatch(
  s: Pick<AssignRegionStackStateSlice, 'currentModelId' | 'regions' | 'regionsByModel' | 'overlayVersion'>,
  regionIds: readonly string[],
  locked: boolean,
) {
  const targetSet = new Set(regionIds);
  if (targetSet.size === 0) return s;

  let changed = false;
  const nextRegions = s.regions.map((r) => {
    if (!targetSet.has(r.id) || r.locked === locked) return r;
    changed = true;
    return { ...r, locked };
  });
  if (!changed) return s;

  const regionsByModel = s.currentModelId
    ? new Map(s.regionsByModel).set(s.currentModelId, clonePaintRegions(nextRegions))
    : s.regionsByModel;
  return { regions: nextRegions, regionsByModel, overlayVersion: s.overlayVersion + 1 };
}

/** Builds a store patch toggling `consolidateLeafBranch` on unlocked, non-blocker, painted ROIs. */
export function buildSetRegionsConsolidatePatch(
  s: Pick<AssignRegionStackStateSlice, 'currentModelId' | 'regions' | 'regionsByModel' | 'slots' | 'overlayVersion'>,
  regionIds: readonly string[],
  enabled: boolean,
) {
  const targetSet = new Set(regionIds);
  if (targetSet.size === 0) return s;
  const blockerSlotIds = new Set<number>([0, ...s.slots.filter((sl) => sl.isBlocker).map((sl) => sl.id)]);

  let changed = false;
  const nextRegions = s.regions.map((r) => {
    if (!targetSet.has(r.id) || r.locked || r.kind === 'islands' || blockerSlotIds.has(r.slotId)) return r;
    if (Boolean(r.consolidateLeafBranch) === enabled) return r;
    changed = true;
    return { ...r, consolidateLeafBranch: enabled };
  });
  if (!changed) return s;

  const regionsByModel = s.currentModelId
    ? new Map(s.regionsByModel).set(s.currentModelId, clonePaintRegions(nextRegions))
    : s.regionsByModel;
  return { regions: nextRegions, regionsByModel, overlayVersion: s.overlayVersion + 1 };
}

/** Builds a store patch updating per-model Leaf + Branch consolidation scope flags. */
export function buildSetConsolidationSettingsPatch(
  s: {
    currentModelId: string | null;
    consolidateOntoLockedRois: boolean;
    globalLeafBranchConsolidation: boolean;
    consolidationByModel: Map<string, ModelConsolidationSettings>;
  },
  patch: { consolidateOntoLockedRois?: boolean; globalLeafBranchConsolidation?: boolean },
) {
  const ontoLockedRois = patch.consolidateOntoLockedRois ?? s.consolidateOntoLockedRois;
  const global = patch.globalLeafBranchConsolidation ?? s.globalLeafBranchConsolidation;
  if (ontoLockedRois === s.consolidateOntoLockedRois && global === s.globalLeafBranchConsolidation) return s;
  const consolidationByModel = s.currentModelId
    ? new Map(s.consolidationByModel).set(s.currentModelId, { ontoLockedRois, global })
    : s.consolidationByModel;
  return {
    consolidateOntoLockedRois: ontoLockedRois,
    globalLeafBranchConsolidation: global,
    consolidationByModel,
  };
}

/** Builds a store patch updating a single ColorSlot and syncing its blocker settings into slotConfigs. */
export function buildUpdateSlotPatch(
  s: {
    currentModelId: string | null;
    slots: ColorSlot[];
    slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig>;
    slotsByModel: Map<string, ColorSlot[]>;
    slotConfigsByModel: Map<string, Record<ColorSlotIndex, SlotPipelineConfig>>;
    overlayVersion: number;
  },
  slotId: ColorSlotIndex,
  patch: Partial<ColorSlot>,
) {
  const slots = s.slots.map((slot) => (slot.id === slotId ? { ...slot, ...patch } : slot));
  const prev = s.slotConfigs[slotId];
  const slotConfigs = {
    ...s.slotConfigs,
    [slotId]: {
      ...prev,
      isBlocker: patch.isBlocker ?? prev.isBlocker,
      blockerBufferMm: patch.blockerBufferMm ?? prev.blockerBufferMm,
    },
  };
  return {
    slots,
    slotConfigs,
    slotsByModel: s.currentModelId ? new Map(s.slotsByModel).set(s.currentModelId, cloneColorSlots(slots)) : s.slotsByModel,
    slotConfigsByModel: s.currentModelId
      ? new Map(s.slotConfigsByModel).set(s.currentModelId, cloneSlotConfigs(slotConfigs))
      : s.slotConfigsByModel,
    overlayVersion: s.overlayVersion + 1,
  };
}

/** Builds a guarded single-region update patch for `store.updateRegion`. */
export function buildUpdateRegionPatch(
  s: Pick<AssignRegionStackStateSlice, 'currentModelId' | 'regions' | 'regionsByModel' | 'overlayVersion'>,
  regionId: string,
  patch: Partial<PaintRegion>,
) {
  let changed = false;
  const regions = s.regions.map((r) => {
    if (r.id !== regionId) return r;
    const next = applyGuardedRegionUpdate(r, patch);
    if (next !== r) changed = true;
    return next;
  });
  if (!changed) return s;
  return {
    regions,
    regionsByModel: s.currentModelId ? new Map(s.regionsByModel).set(s.currentModelId, clonePaintRegions(regions)) : s.regionsByModel,
    overlayVersion: s.overlayVersion + 1,
  };
}

/**
 * Applies a partial PaintRegion patch while blocking mutations to name, slotId,
 * stackOverride, and faceIds when the region is locked (unless unlocking via `locked: false`).
 */
export function applyGuardedRegionUpdate(region: PaintRegion, patch: Partial<PaintRegion>): PaintRegion {
  if (region.locked && patch.locked !== false) {
    if (patch.visible !== undefined && patch.visible !== region.visible) {
      return { ...region, visible: patch.visible };
    }
    return region;
  }
  return {
    ...region,
    ...patch,
    faceIds: patch.faceIds ? new Set(patch.faceIds) : region.faceIds,
  };
}

/** Shared store patch helper for committing updated per-model regions & pruned selection. */
export function buildModelRegionsUpdatePatch(
  s: {
    currentModelId: string | null;
    regionsByModel: Map<string, PaintRegion[]>;
    activeRegionIdByModel: Map<string, string | null>;
    pipelineResultsByModel?: Map<string, PipelineExecutionResult | null>;
    failedCandidatesByModel?: Map<string, FailedPlacementCandidate[]>;
    lastPipelineResult?: PipelineExecutionResult | null;
    failedCandidates?: FailedPlacementCandidate[];
    activeFailureIndex?: number | null;
    selectedRegionIds: string[];
    selectionAnchorRegionId: string | null;
    overlayVersion: number;
  },
  targetId: string,
  nextRegions: PaintRegion[],
  nextActiveRegionId: string | null,
) {
  const isCurrent = s.currentModelId === targetId;
  const regionsByModel = new Map(s.regionsByModel).set(targetId, clonePaintRegions(nextRegions));
  const activeRegionIdByModel = new Map(s.activeRegionIdByModel).set(targetId, nextActiveRegionId);
  return {
    regionsByModel,
    activeRegionIdByModel,
    ...buildPrunedModelStagingPatch(s, targetId, nextRegions),
    ...(isCurrent
      ? {
          regions: nextRegions,
          activeRegionId: nextActiveRegionId,
          ...pruneRegionSelection(s.selectedRegionIds, s.selectionAnchorRegionId, nextRegions, nextActiveRegionId),
        }
      : {}),
    overlayVersion: s.overlayVersion + 1,
  };
}
