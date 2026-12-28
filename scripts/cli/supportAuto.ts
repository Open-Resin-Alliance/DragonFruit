/**
 * Auto-supports for `support auto`: the Auto Supports panel's run, headless.
 *
 * The stores are seeded the way the app holds them when a scene is open (the
 * scene's supports, the support settings with the chosen auto-support preset
 * applied, the model mesh), then each model goes through what the panel's
 * Generate does: an island scan, the island panel's filtering, and
 * `runAutoPlace`, the in-process run the worker client falls back to, which
 * commits through `commitAutoPlacePlan` as the worker path does. The result is
 * read back with `buildSupportExportFromStores`, the writer the app's VOXL save
 * uses.
 *
 * Islands come from the app's voxel detector, run in this process
 * (`bench-island-scan.ts`). Mesh minima and overhang regions are Tauri commands
 * over the Rust scanners, so they are not available here.
 *
 * Isolated from the CLI entry point because it pulls in THREE, the support
 * stores and the generated support registries.
 */
import * as THREE from 'three';
import { initializeBVH, accelerateGeometry } from '../../src/utils/bvh';
import { clearHistory } from '../../src/history/historyStore';
import { disposeEventLoopChannel } from '../../src/utils/yieldToEventLoop';
import { createDefaultSettings } from '../../src/supports/Settings/types';
import { getSettings, setSettings } from '../../src/supports/Settings/state';
import {
  getAutoSupportPreset,
  importAutoSupportPresetFromJson,
  setActiveAutoSupportPreset,
  type AutoSupportPreset,
} from '../../src/supports/Settings/autoSupportPresets';
import {
  getSnapshot,
  loadFromImportFormat,
  removeSupportEntitiesForModel,
  resetKickstandsInState,
  resetStore,
} from '../../src/supports/state';
import { modelCascadeSeeds } from '../../src/supports/PlacementLogic/SupportModelLinker';
import { registerSupportHistoryHandlers } from '../../src/supports/history/useSupportHistoryHandlers';
import { setModelMesh } from '../../src/supports/autoSupport/meshStore';
import { runAutoPlace } from '../../src/supports/autoSupport/autoPlace';
import type { AutoPlaceResult } from '../../src/supports/autoSupport/types';
import { buildSupportExportFromStores } from '../../src/features/scene/voxl/codec';
import { classifyIntersection } from '../../src/volumeAnalysis/Islands/intersection';
import { annotateFilterFlags, applyFilter, DEFAULT_FILTER_TOGGLES } from '../../src/volumeAnalysis/Islands/filtering';
import type { DragonfruitImportFormat } from '../../src/supports/types';
import { detectIslands, type DetectOptions } from '../bench-island-scan';

/**
 * The island panel's scan settings before a user changes them (`useIslands`),
 * at the print's layer height.
 */
function islandScanOptions(layerHeightMm: number): DetectOptions {
  return { pxMm: 0.05, layerHeightMm, supportBufferMm: 0.25, minAreaMm2: 0.02, connectivity: 4 };
}

/** One model to support: its triangles in world space, 9 floats per triangle. */
export type SupportAutoModelInput = {
  id: string;
  name: string;
  positions: Float32Array;
};

export type SupportAutoOptions = {
  supports: DragonfruitImportFormat;
  models: readonly SupportAutoModelInput[];
  /** A built-in or stored auto-support preset id, or the text of an exported preset file. */
  preset: { id: string } | { fileText: string };
  layerHeightMm: number;
  /** Remove a model's existing supports first, as the panel's "Replace all". */
  replace: boolean;
};

export type SupportAutoModelReport = {
  modelId: string;
  name: string;
  /** Voxel islands the scan found. */
  islandsDetected: number;
  /** What the island filter hands the run: not on the plate, not already supported. */
  islandsToSupport: number;
  /** Support entities removed by `replace`. */
  removed: number;
  result: AutoPlaceResult | null;
  ms: { islands: number; placement: number };
};

export type SupportAutoReport = {
  preset: { id: string; name: string };
  supports: DragonfruitImportFormat;
  models: SupportAutoModelReport[];
};

function applyPreset(preset: SupportAutoOptions['preset']): AutoSupportPreset {
  if ('fileText' in preset) return importAutoSupportPresetFromJson(preset.fileText);
  const found = getAutoSupportPreset(preset.id);
  if (!found) throw new Error(`--preset ${preset.id}: no such auto-support preset (built-ins: light, medium, heavy)`);
  setActiveAutoSupportPreset(found.id);
  return found;
}

function worldGeometry(positions: Float32Array): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  accelerateGeometry(geometry);
  return geometry;
}

async function supportModel(
  model: SupportAutoModelInput,
  layerHeightMm: number,
  replace: boolean,
): Promise<SupportAutoModelReport> {
  const hasSupports = modelCascadeSeeds({ collections: getSnapshot(), modelIds: [model.id] }).length > 0;
  if (hasSupports && !replace) {
    throw new Error(`model '${model.name}' (${model.id}) already has supports; pass --replace to replace them`);
  }
  const removed = hasSupports ? removeSupportEntitiesForModel(model.id) : 0;

  const geometry = worldGeometry(model.positions);
  const mesh = new THREE.Mesh(geometry);
  mesh.updateMatrixWorld(true);
  setModelMesh(model.id, mesh);
  try {
    const startedAt = performance.now();
    const voxel = await detectIslands(geometry, islandScanOptions(layerHeightMm));
    // The island panel's chain with no minima and no overhang regions: the
    // model's supports were removed above, so no tip marks an island supported.
    const classified = classifyIntersection(voxel, [], { xyToleranceMm: 0.5, zBandMm: layerHeightMm }).islands;
    const annotated = annotateFilterFlags(classified, { supportTips: [], plateZ: 0, layerHeightMm });
    const islands = applyFilter(annotated, DEFAULT_FILTER_TOGGLES);
    const scannedAt = performance.now();

    const autoSupport = getSettings().autoSupport;
    const result = islands.length > 0 && autoSupport.enabled
      ? runAutoPlace(islands, model.id, autoSupport)
      : null;
    return {
      modelId: model.id,
      name: model.name,
      islandsDetected: voxel.length,
      islandsToSupport: islands.length,
      removed,
      result,
      ms: { islands: scannedAt - startedAt, placement: performance.now() - scannedAt },
    };
  } finally {
    setModelMesh(model.id, null);
    geometry.dispose();
  }
}

/** Runs the auto-support pass on each model in turn and returns the scene's supports. */
export async function runSupportAuto(options: SupportAutoOptions): Promise<SupportAutoReport> {
  // The pipeline logs every phase on stdout; keep it off the `--json` channel.
  const origLog = console.log;
  console.log = console.error;
  resetStore();
  resetKickstandsInState();
  clearHistory();
  const disposeHistory = registerSupportHistoryHandlers();
  try {
    initializeBVH();
    setSettings(createDefaultSettings());
    const preset = applyPreset(options.preset);
    loadFromImportFormat(options.supports);

    const models: SupportAutoModelReport[] = [];
    for (const model of options.models) {
      models.push(await supportModel(model, options.layerHeightMm, options.replace));
    }
    return {
      preset: { id: preset.id, name: preset.name },
      supports: buildSupportExportFromStores(getSnapshot(), 'dragonfruit-ts-cli'),
      models,
    };
  } finally {
    disposeHistory();
    // The detector yields through a module-level MessageChannel, which would
    // hold the process open after the command is done.
    disposeEventLoopChannel();
    console.log = origLog;
  }
}
