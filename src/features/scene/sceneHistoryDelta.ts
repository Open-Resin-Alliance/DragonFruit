/**
 * What one scene undo step changed, and how to apply it in either direction.
 * Pure: the scene manager owns the registry and the side effects.
 */
import type * as THREE from 'three';
import type { HistoryDirection } from '@/history/types';
import type { ModelTransform } from '@/hooks/useModelTransform';
import type { MirrorAxis } from '@/features/mirror/types';
import type { ModelMeshModifiers } from '@/features/mesh-modifiers/types';
import type { PlateOrdering } from '@/features/scene/plates/plateCascade';
import { diffSupportStates, SUPPORT_ENTITY_BYTES, type SupportEntityChange } from '@/supports/history/supportDelta';
import type { SupportState } from '@/supports/types';
import type { LoadedModel, ScenePlate, SupportTransformMove } from './useSceneCollectionManager';

export type SceneState = {
  models: readonly LoadedModel[];
  activeModelId: string | null;
  selectedModelIds: readonly string[];
  plates?: readonly ScenePlate[];
  activePlateId?: string;
  printerProfileId?: string | null;
  supportState?: SupportState;
};

export type ModelFieldChange = { id: string; before: Partial<LoadedModel>; after: Partial<LoadedModel> };
export type ModelPresenceChange = { model: LoadedModel; index: number };
export type SceneSettingChange =
  | { kind: 'buildVolume'; profileId: string; before: { widthMm: number; depthMm: number }; after: { widthMm: number; depthMm: number } }
  | { kind: 'plateOrdering'; before: PlateOrdering; after: PlateOrdering };
export type SceneMirrorOp = { modelId: string; axes: MirrorAxis[] };
type SceneSelection = { activeModelId: string | null; selectedModelIds: string[] };
type ScenePlates = { plates: ScenePlate[]; activePlateId?: string };

export type SceneDelta = {
  changed: ModelFieldChange[];
  added: ModelPresenceChange[];
  removed: ModelPresenceChange[];
  selection?: { before: SceneSelection; after: SceneSelection };
  plates?: { before: ScenePlates; after: ScenePlates };
  printer?: { before: string | null; after: string | null };
  support?: SupportEntityChange[];
  supportMoves?: SupportTransformMove[];
  modifiers?: { modelId: string; before: ModelMeshModifiers | undefined; after: ModelMeshModifiers | undefined };
  setting?: SceneSettingChange;
  mirror?: SceneMirrorOp;
};

/** Bytes charged per model a step records, beside its geometry. */
const MODEL_ENTRY_BYTES = 1024;

export function emptySceneDelta(): SceneDelta {
  return { changed: [], added: [], removed: [] };
}

export function cloneTransform(transform: ModelTransform): ModelTransform {
  return {
    position: transform.position.clone(),
    rotation: transform.rotation.clone(),
    scale: transform.scale.clone(),
  };
}

/**
 * Every geometry a model holds: its mesh and what is derived from it. History
 * retention, release and the byte budget all walk this one list, so a derived
 * geometry added to `GeometryWithBounds` is added here.
 */
export function modelGeometries(model: Pick<LoadedModel, 'geometry'>): THREE.BufferGeometry[] {
  const geometries: THREE.BufferGeometry[] = [model.geometry.geometry];
  const display = model.geometry.displayGeometry;
  if (display && display !== model.geometry.geometry) geometries.push(display);
  if (model.geometry.edgeGeometry) geometries.push(model.geometry.edgeGeometry);
  const defects = model.geometry.meshDefects;
  if (defects?.supportSectionGeometry) geometries.push(defects.supportSectionGeometry);
  if (defects?.modelSectionGeometry) geometries.push(defects.modelSectionGeometry);
  return geometries;
}

export function estimateGeometryBytes(geometry: THREE.BufferGeometry): number {
  let total = 0;
  for (const key in geometry.attributes) {
    const attribute = geometry.attributes[key];
    if (attribute?.array) total += (attribute.array as ArrayBufferView).byteLength;
  }
  if (geometry.index?.array) total += (geometry.index.array as ArrayBufferView).byteLength;
  return total;
}

function fieldDiffers(key: keyof LoadedModel, before: LoadedModel, after: LoadedModel): boolean {
  if (key === 'meshModifiers') return false;
  if (key !== 'transform') return !Object.is(before[key], after[key]);
  const a = before.transform;
  const b = after.transform;
  return a.position.x !== b.position.x || a.position.y !== b.position.y || a.position.z !== b.position.z
    || a.rotation.x !== b.rotation.x || a.rotation.y !== b.rotation.y || a.rotation.z !== b.rotation.z
    || a.scale.x !== b.scale.x || a.scale.y !== b.scale.y || a.scale.z !== b.scale.z;
}

function modelFieldChange(before: LoadedModel, after: LoadedModel): ModelFieldChange | null {
  const change: ModelFieldChange = { id: before.id, before: {}, after: {} };
  let changed = false;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof LoadedModel>;
  for (const key of keys) {
    if (!fieldDiffers(key, before, after)) continue;
    const isTransform = key === 'transform';
    (change.before as Record<string, unknown>)[key] = isTransform ? cloneTransform(before.transform) : before[key];
    (change.after as Record<string, unknown>)[key] = isTransform ? cloneTransform(after.transform) : after[key];
    changed = true;
  }
  return changed ? change : null;
}

/** What differs between two scene states, holding models and support entities by reference. */
export function diffSceneStates(before: SceneState, after: SceneState): SceneDelta {
  const delta = emptySceneDelta();
  const beforeIndex = new Map<string, number>();
  before.models.forEach((model, index) => beforeIndex.set(model.id, index));
  const afterIds = new Set<string>();
  after.models.forEach((model, index) => {
    afterIds.add(model.id);
    const at = beforeIndex.get(model.id);
    if (at === undefined) {
      delta.added.push({ model, index });
      return;
    }
    const previous = before.models[at];
    if (previous === model) return;
    const change = modelFieldChange(previous, model);
    if (change) delta.changed.push(change);
  });
  before.models.forEach((model, index) => {
    if (!afterIds.has(model.id)) delta.removed.push({ model, index });
  });

  const selectionChanged = before.activeModelId !== after.activeModelId
    || before.selectedModelIds.length !== after.selectedModelIds.length
    || before.selectedModelIds.some((id, i) => id !== after.selectedModelIds[i]);
  if (selectionChanged) {
    delta.selection = {
      before: { activeModelId: before.activeModelId, selectedModelIds: [...before.selectedModelIds] },
      after: { activeModelId: after.activeModelId, selectedModelIds: [...after.selectedModelIds] },
    };
  }
  const beforePlates = before.plates;
  const afterPlates = after.plates;
  const platesChanged = beforePlates && afterPlates && (
    before.activePlateId !== after.activePlateId
    || beforePlates.length !== afterPlates.length
    || beforePlates.some((plate, i) => plate.id !== afterPlates[i].id || plate.name !== afterPlates[i].name)
  );
  if (platesChanged) {
    delta.plates = {
      before: { plates: beforePlates.map((plate) => ({ ...plate })), activePlateId: before.activePlateId },
      after: { plates: afterPlates.map((plate) => ({ ...plate })), activePlateId: after.activePlateId },
    };
  }
  if (before.printerProfileId !== undefined && after.printerProfileId !== undefined
    && before.printerProfileId !== after.printerProfileId) {
    delta.printer = { before: before.printerProfileId, after: after.printerProfileId };
  }
  if (before.supportState && after.supportState) {
    const support = diffSupportStates(before.supportState, after.supportState);
    if (support.length > 0) delta.support = support;
  }
  return delta;
}

export function isEmptySceneDelta(delta: SceneDelta): boolean {
  return delta.changed.length === 0
    && delta.added.length === 0
    && delta.removed.length === 0
    && !delta.selection
    && !delta.plates
    && !delta.printer
    && !delta.support?.length
    && !delta.supportMoves?.length
    && !delta.modifiers
    && !delta.setting
    && !delta.mirror;
}

/** The model list with one side of `delta` applied to `current`. */
export function applyModelDelta(current: readonly LoadedModel[], delta: SceneDelta, direction: HistoryDirection): LoadedModel[] {
  const undo = direction === 'undo';
  const dropped = undo ? delta.added : delta.removed;
  const inserted = undo ? delta.removed : delta.added;
  const droppedIds = new Set(dropped.map((entry) => entry.model.id));
  const fieldsById = new Map(delta.changed.map((change) => [change.id, undo ? change.before : change.after]));

  const next: LoadedModel[] = [];
  for (const model of current) {
    if (droppedIds.has(model.id)) continue;
    const fields = fieldsById.get(model.id);
    next.push(fields
      ? { ...model, ...fields, ...(fields.transform ? { transform: cloneTransform(fields.transform) } : {}) }
      : model);
  }
  [...inserted]
    .sort((a, b) => a.index - b.index)
    .forEach(({ model, index }) => {
      next.splice(Math.min(index, next.length), 0, { ...model, transform: cloneTransform(model.transform) });
    });
  return next;
}

/** The geometries a step keeps reachable: the meshes of the models it adds, removes or swaps. */
export function deltaGeometries(delta: SceneDelta): THREE.BufferGeometry[] {
  const geometries = new Set<THREE.BufferGeometry>();
  const add = (geometry: LoadedModel['geometry'] | undefined) => {
    if (geometry) modelGeometries({ geometry }).forEach((entry) => geometries.add(entry));
  };
  for (const change of delta.changed) {
    add(change.before.geometry);
    add(change.after.geometry);
  }
  for (const entry of delta.added) add(entry.model.geometry);
  for (const entry of delta.removed) add(entry.model.geometry);
  return [...geometries];
}

/** Bytes a step retains: the geometry only it holds, its support entities and its model records. */
export function estimateSceneDeltaBytes(delta: SceneDelta, isLive: (geometry: THREE.BufferGeometry) => boolean): number {
  let total = 0;
  for (const geometry of deltaGeometries(delta)) {
    if (!isLive(geometry)) total += estimateGeometryBytes(geometry);
  }
  total += SUPPORT_ENTITY_BYTES * (delta.support?.length ?? 0);
  total += MODEL_ENTRY_BYTES * (delta.changed.length + delta.added.length + delta.removed.length);
  return total;
}
