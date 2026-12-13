import { DEFAULT_COLOR_SLOTS } from '../core/types';
import type { ColorSlot, ColorSlotIndex, PaintRegion, SlotPipelineConfig } from '../core/types';
import { createDefaultSlotPipelineConfig, modifierStagesStructurallyEqual } from './presetLibrary';
import type { SupportPainterModelSnapshot, SupportPainterVoxlExtensionPayload } from './serialization';

const LEGACY_CUSTOM_SLOT_IDS = [7, 8, 9] as const;
const LEGACY_CUSTOM_SLOT_COLORS: Readonly<Record<7 | 8 | 9, string>> = {
  7: '#6366F1',
  8: '#84CC16',
  9: '#F97316',
};

export function isLegacy10SlotArray(slots: readonly ColorSlot[] | undefined): boolean {
  return (
    Array.isArray(slots) &&
    slots.length > 0 &&
    slots.length <= 10 &&
    slots.every((s) => typeof s?.id === 'number' && s.id >= 0 && s.id <= 9)
  );
}

function legacyCustomSlotConfigMatchesDefault(cfg: SlotPipelineConfig | undefined): boolean {
  if (!cfg) return true;
  const def = createDefaultSlotPipelineConfig(10);
  return (
    cfg.isBlocker === def.isBlocker &&
    cfg.blockerBufferMm === def.blockerBufferMm &&
    (cfg.supportPresetId ?? null) === (def.supportPresetId ?? null) &&
    Boolean(cfg.autoBrace) === Boolean(def.autoBrace) &&
    Array.isArray(cfg.operations) &&
    modifierStagesStructurallyEqual(cfg.operations, def.operations)
  );
}

function upgradeLegacyBuiltInSlot(slot: ColorSlot): ColorSlot {
  if (slot.id === 1 && slot.name === 'Base & Anchor') return { ...slot, name: 'Heavy Anchor' };
  if (slot.id === 3 && slot.name === 'Detail') return { ...slot, name: 'Free Region' };
  return slot;
}

function isLegacyCustomSlotCustomized(
  id: 7 | 8 | 9,
  slot: ColorSlot | undefined,
  cfg: SlotPipelineConfig | undefined,
): boolean {
  if (cfg && !legacyCustomSlotConfigMatchesDefault(cfg)) return true;
  if (!slot) return false;
  return (
    slot.name !== `Custom Slot ${id}` ||
    (slot.presetId ?? null) !== null ||
    slot.associatedBrush !== undefined ||
    slot.manualOverrides !== undefined ||
    slot.color !== LEGACY_CUSTOM_SLOT_COLORS[id] ||
    slot.visible === false ||
    slot.locked === true ||
    slot.isBlocker === true
  );
}

function buildLegacyRemapPlan(
  rawSlots: readonly ColorSlot[],
  rawConfigs: Partial<Record<ColorSlotIndex, SlotPipelineConfig>> | undefined,
  usedSlotIds: ReadonlySet<number>,
  includeAlreadyMigratedSlots: boolean,
): {
  remapIds: Map<ColorSlotIndex, ColorSlotIndex>;
  nextSlots: ColorSlot[];
  nextSlotConfigs: Partial<Record<ColorSlotIndex, SlotPipelineConfig>>;
} {
  const byId = new Map<number, ColorSlot>();
  for (const slot of rawSlots) {
    if (slot && typeof slot.id === 'number') byId.set(slot.id, slot);
  }

  const remapIds = new Map<ColorSlotIndex, ColorSlotIndex>();
  const customizedIds = new Set<number>();
  for (const id of LEGACY_CUSTOM_SLOT_IDS) {
    const slot = byId.get(id);
    const cfg = rawConfigs?.[id];
    const targetId = (id + 3) as ColorSlotIndex;
    const isCustomized = isLegacyCustomSlotCustomized(id, slot, cfg);
    const isUsed = usedSlotIds.has(id) || (includeAlreadyMigratedSlots && usedSlotIds.has(targetId));
    if (isUsed || isCustomized) {
      remapIds.set(id, targetId);
      if (isCustomized || isUsed) customizedIds.add(id);
    }
  }

  const nextSlots: ColorSlot[] = [];
  for (const slot of rawSlots) {
    if (slot.id <= 6) nextSlots.push(upgradeLegacyBuiltInSlot(slot));
  }
  for (const id of LEGACY_CUSTOM_SLOT_IDS) {
    const targetId = remapIds.get(id);
    if (targetId === undefined) continue;
    const src = byId.get(id);
    const defTarget = DEFAULT_COLOR_SLOTS[targetId];
    if (src) {
      nextSlots.push({
        ...src,
        id: targetId,
        name: src.name === `Custom Slot ${id}` ? defTarget.name : src.name,
        stackConfigured: customizedIds.has(id) ? true : src.stackConfigured,
      });
    } else {
      nextSlots.push({ ...defTarget, stackConfigured: true });
    }
  }

  const nextSlotConfigs: Partial<Record<ColorSlotIndex, SlotPipelineConfig>> = {};
  if (rawConfigs) {
    for (let i = 0; i <= 6; i++) {
      const cfg = rawConfigs[i as ColorSlotIndex];
      if (cfg) nextSlotConfigs[i as ColorSlotIndex] = cfg;
    }
    for (const id of LEGACY_CUSTOM_SLOT_IDS) {
      const targetId = remapIds.get(id);
      const cfg = rawConfigs[id];
      if (targetId !== undefined && cfg) {
        nextSlotConfigs[targetId] = { ...cfg, slotId: targetId };
      }
    }
  }

  return { remapIds, nextSlots, nextSlotConfigs };
}

/**
 * Migrates a legacy 10-slot (V4.0–V4.2) model snapshot to V4.3's 16-slot schema:
 * upgrades untouched built-in renames (Slot 1 & Slot 3), drops untouched legacy
 * custom placeholders 7..9 so V4.3 built-in slots hydrate, and moves any painted
 * or customized legacy slots 7..9 to custom slots 10..12.
 */
export function migrateLegacy10SlotSnapshot(
  snapshot: SupportPainterModelSnapshot,
): SupportPainterModelSnapshot {
  if (!isLegacy10SlotArray(snapshot.slots)) return snapshot;
  const usedSlotIds = new Set<number>(snapshot.regions.map((r) => r.slotId));
  const { remapIds, nextSlots, nextSlotConfigs } = buildLegacyRemapPlan(
    snapshot.slots,
    snapshot.slotConfigs,
    usedSlotIds,
    false,
  );
  const nextRegions = remapIds.size > 0
    ? snapshot.regions.map((r) => {
        const mapped = remapIds.get(r.slotId);
        return mapped !== undefined ? { ...r, slotId: mapped } : r;
      })
    : snapshot.regions;
  return {
    ...snapshot,
    regions: nextRegions,
    slots: nextSlots,
    slotConfigs: nextSlotConfigs as Record<ColorSlotIndex, SlotPipelineConfig>,
  };
}

/**
 * Migrates a legacy 10-slot VOXL `dragonfruit.roi` extension payload to V4.3's
 * 16-slot schema, returning remapped `existingRegions` whenever legacy regions
 * were not yet migrated by an earlier `restoreModelData` call.
 */
export function migrateLegacy10SlotVoxlPayload(
  payload: SupportPainterVoxlExtensionPayload,
  existingRegions: readonly PaintRegion[],
): { payload: SupportPainterVoxlExtensionPayload; remappedRegions: PaintRegion[] | null } {
  if (!isLegacy10SlotArray(payload.slots)) return { payload, remappedRegions: null };
  const usedSlotIds = new Set<number>(existingRegions.map((r) => r.slotId));
  const { remapIds, nextSlots, nextSlotConfigs } = buildLegacyRemapPlan(
    payload.slots,
    payload.slotConfigs,
    usedSlotIds,
    true,
  );
  const nextActiveSlotId = remapIds.get(payload.activeSlotId) ?? payload.activeSlotId;
  let regionsChanged = false;
  const remapped = existingRegions.map((r) => {
    const mapped = remapIds.get(r.slotId);
    if (mapped === undefined) return r;
    regionsChanged = true;
    return { ...r, slotId: mapped };
  });
  return {
    payload: {
      ...payload,
      slots: nextSlots,
      activeSlotId: nextActiveSlotId,
      ...(payload.slotConfigs ? { slotConfigs: nextSlotConfigs as Record<ColorSlotIndex, SlotPipelineConfig> } : {}),
    },
    remappedRegions: regionsChanged ? remapped : null,
  };
}
