import type { RaftBottomMode, RaftSettings } from '@/supports/Rafts/Crenelated/RaftTypes';
import type { DragonfruitImportFormat, Trunk } from '@/supports/types';
import { hasWindow } from '@/utils/dom';

export type StepQuality = 'fine' | 'standard' | 'coarse';

/**
 * Tessellation tolerance for STEP import, per quality level: the largest chord
 * distance (mm) and the largest angle between neighbouring edges (radians).
 * Angular deflection is what a curved face's facets come from, so it is the
 * one that decides whether a cylinder reads as round.
 */
export const STEP_QUALITY_TOLERANCE: Record<StepQuality, { linearMm: number; angularRad: number }> = {
  fine: { linearMm: 0.01, angularRad: 0.1 },
  standard: { linearMm: 0.02, angularRad: 0.2 },
  coarse: { linearMm: 0.05, angularRad: 0.5 },
};

export const DEFAULT_STEP_QUALITY: StepQuality = 'fine';

export type ImportDefaultsSettings = {
  raftBottomMode: RaftBottomMode;
  raftWallEnabled: boolean;
  rootsEnabled: boolean;
  autoRepair: boolean;
  autoRepairScenes: boolean;
  stepQuality: StepQuality;
};

export const IMPORT_DEFAULTS_STORAGE_KEY = 'import-defaults-v1';

export const DEFAULT_IMPORT_DEFAULTS_SETTINGS: ImportDefaultsSettings = {
  raftBottomMode: 'solid',
  raftWallEnabled: true,
  rootsEnabled: true,
  autoRepair: false,
  autoRepairScenes: false,
  stepQuality: DEFAULT_STEP_QUALITY,
};

function isRaftBottomMode(value: unknown): value is RaftBottomMode {
  return value === 'off' || value === 'solid' || value === 'line';
}

function isStepQuality(value: unknown): value is StepQuality {
  return value === 'fine' || value === 'standard' || value === 'coarse';
}

export function normalizeImportDefaultsSettings(value: unknown): ImportDefaultsSettings {
  if (!value || typeof value !== 'object') {
    return { ...DEFAULT_IMPORT_DEFAULTS_SETTINGS };
  }

  const raw = value as Partial<ImportDefaultsSettings>;
  const raftBottomMode = isRaftBottomMode(raw.raftBottomMode)
    ? raw.raftBottomMode
    : DEFAULT_IMPORT_DEFAULTS_SETTINGS.raftBottomMode;
  const rootsEnabled = raftBottomMode === 'line'
    ? true
    : (typeof raw.rootsEnabled === 'boolean'
      ? raw.rootsEnabled
      : DEFAULT_IMPORT_DEFAULTS_SETTINGS.rootsEnabled);

  return {
    raftBottomMode,
    raftWallEnabled: typeof raw.raftWallEnabled === 'boolean'
      ? raw.raftWallEnabled
      : DEFAULT_IMPORT_DEFAULTS_SETTINGS.raftWallEnabled,
    rootsEnabled,
    autoRepair: typeof raw.autoRepair === 'boolean'
      ? raw.autoRepair
      : DEFAULT_IMPORT_DEFAULTS_SETTINGS.autoRepair,
    autoRepairScenes: typeof raw.autoRepairScenes === 'boolean'
      ? raw.autoRepairScenes
      : DEFAULT_IMPORT_DEFAULTS_SETTINGS.autoRepairScenes,
    stepQuality: isStepQuality(raw.stepQuality)
      ? raw.stepQuality
      : DEFAULT_IMPORT_DEFAULTS_SETTINGS.stepQuality,
  };
}

export function getSavedImportDefaultsSettings(): ImportDefaultsSettings {
  if (!hasWindow()) {
    return { ...DEFAULT_IMPORT_DEFAULTS_SETTINGS };
  }

  try {
    const raw = window.localStorage.getItem(IMPORT_DEFAULTS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_IMPORT_DEFAULTS_SETTINGS };
    }
    return normalizeImportDefaultsSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_IMPORT_DEFAULTS_SETTINGS };
  }
}

export function saveImportDefaultsSettings(settings: ImportDefaultsSettings): void {
  if (!hasWindow()) return;
  try {
    const normalized = normalizeImportDefaultsSettings(settings);
    window.localStorage.setItem(IMPORT_DEFAULTS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Best effort persistence.
  }
}

function resolveTrunkDiameterMm(trunk: Trunk): number | null {
  if (typeof trunk.baseDiameterMm === 'number' && Number.isFinite(trunk.baseDiameterMm) && trunk.baseDiameterMm > 0) {
    return trunk.baseDiameterMm;
  }

  const firstSegmentDiameter = trunk.segments[0]?.diameter;
  if (typeof firstSegmentDiameter === 'number' && Number.isFinite(firstSegmentDiameter) && firstSegmentDiameter > 0) {
    return firstSegmentDiameter;
  }

  return null;
}

function resolveKickstandDiameterMm(
  build: NonNullable<DragonfruitImportFormat['kickstands']>[number],
): number | null {
  const firstSegmentDiameter = build.kickstand.segments[0]?.diameter;
  if (typeof firstSegmentDiameter === 'number' && Number.isFinite(firstSegmentDiameter) && firstSegmentDiameter > 0) {
    return firstSegmentDiameter;
  }

  const bodyDiameter = build.kickstand.profile.bodyDiameterMm;
  if (typeof bodyDiameter === 'number' && Number.isFinite(bodyDiameter) && bodyDiameter > 0) {
    return bodyDiameter;
  }

  return null;
}

export function applyImportDefaultsToSupportPayload(
  payload: DragonfruitImportFormat,
  defaults: ImportDefaultsSettings,
): DragonfruitImportFormat {
  const kickstandBuilds = payload.kickstands ?? [];

  if (defaults.rootsEnabled || (payload.roots.length === 0 && kickstandBuilds.length === 0)) {
    return payload;
  }

  const rootDiameterById = new Map<string, number>();
  for (const trunk of payload.trunks) {
    const diameter = resolveTrunkDiameterMm(trunk);
    if (diameter == null) continue;
    const existing = rootDiameterById.get(trunk.rootId);
    if (existing == null || diameter > existing) {
      rootDiameterById.set(trunk.rootId, diameter);
    }
  }

  for (const build of kickstandBuilds) {
    const diameter = resolveKickstandDiameterMm(build);
    if (diameter == null) continue;
    const existing = rootDiameterById.get(build.root.id);
    if (existing == null || diameter > existing) {
      rootDiameterById.set(build.root.id, diameter);
    }
  }

  if (rootDiameterById.size === 0) {
    return payload;
  }

  let changed = false;
  const nextRoots = payload.roots.map((root) => {
    const trunkDiameter = rootDiameterById.get(root.id);
    if (trunkDiameter == null || root.diameter === trunkDiameter) {
      return root;
    }

    changed = true;
    return {
      ...root,
      diameter: trunkDiameter,
    };
  });

  const nextKickstands = kickstandBuilds.map((build) => {
    const kickstandDiameter = rootDiameterById.get(build.root.id);
    if (kickstandDiameter == null || build.root.diameter === kickstandDiameter) {
      return build;
    }

    changed = true;
    return {
      ...build,
      root: {
        ...build.root,
        diameter: kickstandDiameter,
      },
    };
  });

  if (!changed) {
    return payload;
  }

  return {
    ...payload,
    roots: nextRoots,
    kickstands: nextKickstands,
  };
}

export function getImportDefaultsRaftPatch(settings: ImportDefaultsSettings): Pick<RaftSettings, 'bottomMode' | 'wallEnabled'> {
  const normalized = normalizeImportDefaultsSettings(settings);
  return {
    bottomMode: normalized.raftBottomMode,
    wallEnabled: normalized.raftBottomMode === 'solid' ? normalized.raftWallEnabled : false,
  };
}
