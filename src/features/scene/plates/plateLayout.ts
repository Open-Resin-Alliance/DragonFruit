/**
 * Where the plates are, and which plate a model stands on.
 *
 * Pure: the scene manager, the slice scopes and the CLI's `scene slice` all ask
 * here, so the three cannot disagree about where a bed is (ADR-0045). Inputs are
 * the narrowest shapes the rules read, which the app's `LoadedModel` and the
 * file's `VoxlModelEntry` both satisfy.
 */

import { plateCascadeOffsetMm, type PlateOrdering } from './plateCascade';

/** Where a plate's origin sits: its centre, or its front-left corner. */
export type PlateOriginMode = 'center' | 'front_left';

/** The printer's build footprint and the origin convention plates are drawn with. */
export interface PlateFootprint {
  widthMm: number;
  depthMm: number;
  originMode: PlateOriginMode;
}

/** A rect in the XY plane, in millimetres. */
export interface PlateRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type PlateFrame = PlateRect & {
  id: string;
  /** Position in the cascade, which is also its display order. */
  index: number;
  /** World offset from the first plate's frame. */
  dxMm: number;
  dyMm: number;
};

/** What the plate rules read from a model. */
export interface PlateMember {
  transform: { position: { x: number; y: number } };
  plateId?: string;
}

/**
 * One plate's build volume in its own frame, before the cascade offset: centred
 * on the origin, or starting at it for a front-left origin.
 */
export function plateLocalRect({ widthMm, depthMm, originMode }: PlateFootprint): PlateRect & { centerX: number; centerY: number } {
  const minX = originMode === 'front_left' ? 0 : -widthMm * 0.5;
  const minY = originMode === 'front_left' ? 0 : -depthMm * 0.5;
  return {
    minX,
    minY,
    maxX: minX + widthMm,
    maxY: minY + depthMm,
    centerX: minX + widthMm * 0.5,
    centerY: minY + depthMm * 0.5,
  };
}

/** How far in from each edge of a plate models are kept, in millimetres. */
export interface PlateSafetyMargin {
  front?: number;
  back?: number;
  left?: number;
  right?: number;
}

/**
 * Where models may go on one plate: its build volume, moved by `offsetMm` (a plate's
 * cascade offset, or none for the plate's own frame), less the safety margin on each
 * side. A negative margin keeps nothing clear.
 */
export function plateBuildArea({
  footprint,
  offsetMm,
  safetyMarginMm,
}: {
  footprint: PlateFootprint;
  offsetMm?: { dxMm: number; dyMm: number };
  safetyMarginMm?: PlateSafetyMargin;
}): PlateRect {
  const local = plateLocalRect(footprint);
  // Summed in this order on purpose: the packers' results are compared exactly, and this
  // is the order they were written with.
  const minX = local.minX + (offsetMm?.dxMm ?? 0);
  const minY = local.minY + (offsetMm?.dyMm ?? 0);
  return {
    minX: minX + Math.max(0, safetyMarginMm?.left ?? 0),
    maxX: minX + footprint.widthMm - Math.max(0, safetyMarginMm?.right ?? 0),
    minY: minY + Math.max(0, safetyMarginMm?.front ?? 0),
    maxY: minY + footprint.depthMm - Math.max(0, safetyMarginMm?.back ?? 0),
  };
}

/** Every plate's world rect and cascade offset, in display order. */
export function computePlateFrames({
  plates,
  footprint,
  ordering,
}: {
  plates: readonly { id: string }[];
  footprint: PlateFootprint;
  ordering: PlateOrdering;
}): PlateFrame[] {
  const local = plateLocalRect(footprint);
  return plates.map((plate, index) => ({
    id: plate.id,
    ...slotAt({ index, plateCount: plates.length, local, footprint, ordering }),
  }));
}

/** Where the plate at `index` sits in a grid of `plateCount` plates. */
function slotAt({
  index,
  plateCount,
  local,
  footprint,
  ordering,
}: {
  index: number;
  plateCount: number;
  local: PlateRect;
  footprint: PlateFootprint;
  ordering: PlateOrdering;
}): PlateSlot {
  const { dxMm, dyMm } = plateCascadeOffsetMm(index, footprint, plateCount, ordering);
  return {
    index,
    dxMm,
    dyMm,
    minX: local.minX + dxMm,
    minY: local.minY + dyMm,
    maxX: local.maxX + dxMm,
    maxY: local.maxY + dyMm,
  };
}

/** Where a plate that does not exist yet would sit: a frame with no id to name it. */
export type PlateSlot = Omit<PlateFrame, 'id'>;

/**
 * Where `count` beds added after `plates` would sit, once they are there.
 *
 * The grid is numbered against the grown plate count, because that is where the new
 * beds land. A preview of beds an action would add (the next-bed ghost, a duplicate
 * that overflows onto new beds) reads them here, so it shows them where adding them
 * puts them.
 */
export function appendedPlateSlots({
  plates,
  count,
  footprint,
  ordering,
}: {
  plates: readonly { id: string }[];
  count: number;
  footprint: PlateFootprint;
  ordering: PlateOrdering;
}): PlateSlot[] {
  const local = plateLocalRect(footprint);
  const plateCount = plates.length + Math.max(0, count);
  return Array.from({ length: Math.max(0, count) }, (_, offset) => (
    slotAt({ index: plates.length + offset, plateCount, local, footprint, ordering })
  ));
}

/**
 * The frame of the plate `plateId`, or the first plate's when no plate has that id:
 * new work goes to the first plate when the one it names is gone. Undefined only
 * when there are no frames.
 */
export function plateFrameFor({
  frames,
  plateId,
}: {
  frames: readonly PlateFrame[];
  plateId: string | null | undefined;
}): PlateFrame | undefined {
  return frames.find((frame) => frame.id === plateId) ?? frames[0];
}

/**
 * The middle of the plate `plateId` in world coordinates, or of the first plate when
 * the id is gone: where new work lands, and where centring a selection puts it.
 */
export function plateCenterFor({
  frames,
  plateId,
  footprint,
}: {
  frames: readonly PlateFrame[];
  plateId: string | null | undefined;
  footprint: PlateFootprint;
}): { x: number; y: number } {
  const { centerX, centerY } = plateLocalRect(footprint);
  const frame = plateFrameFor({ frames, plateId });
  return { x: centerX + (frame?.dxMm ?? 0), y: centerY + (frame?.dyMm ?? 0) };
}

/**
 * The plate a model stands on.
 *
 * Where it stands is what counts: every plate is a valid build volume, and a
 * model dragged from one bed to the next belongs to the bed it landed on. A
 * stored membership is only a hint, and it goes stale the moment a model is
 * moved, which is how a model sitting on plate two came to be reported as
 * outside the volume for not being on plate one.
 *
 * The hint is the fallback for a model that stands outside every plate, where
 * position cannot answer; then the first plate.
 */
export function resolveModelPlateId({
  model,
  frames,
}: {
  model: PlateMember;
  frames: readonly PlateFrame[];
}): string {
  const { x, y } = model.transform.position;
  const containing = frames.find(
    (frame) => x >= frame.minX && x <= frame.maxX && y >= frame.minY && y <= frame.maxY,
  );
  if (containing) return containing.id;
  if (model.plateId && frames.some((frame) => frame.id === model.plateId)) return model.plateId;
  return frames[0]?.id ?? '';
}

/**
 * `model` stamped with the plate it now stands on, or with `landedPlateId` when the
 * gesture already knows where it put it. Membership follows the model; with no
 * plate to name (no frames yet) it keeps the one it had.
 */
export function withPlateMembership<M extends PlateMember>({
  model,
  frames,
  landedPlateId,
}: {
  model: M;
  frames: readonly PlateFrame[];
  landedPlateId?: string;
}): M {
  const plateId = landedPlateId ?? resolveModelPlateId({ model, frames });
  return plateId ? { ...model, plateId } : model;
}

/**
 * Whether a plate can be deleted. Any plate can, the first one included, as long
 * as one is left to build on.
 */
export function plateCanBeRemoved({
  plates,
  plateId,
}: {
  plates: readonly { id: string }[];
  plateId: string;
}): boolean {
  return plates.length > 1 && plates.some((plate) => plate.id === plateId);
}

/** The models standing on a plate, in their original order. */
export function modelsOnPlate<M extends PlateMember>({
  models,
  plateId,
  frames,
}: {
  models: readonly M[];
  plateId: string;
  frames: readonly PlateFrame[];
}): M[] {
  return models.filter((model) => resolveModelPlateId({ model, frames }) === plateId);
}

/**
 * What the bin beside the build plate does: delete the bed, or clear what is on
 * it. `confirm` is false when nothing would be lost, and the caller acts at once.
 */
export interface PlateTrashAction {
  intent: 'delete' | 'clear';
  plateId: string;
  modelIds: string[];
  confirm: boolean;
}

/**
 * The bin's decision, taken once so the button and its confirmation cannot
 * disagree about which plate they act on. A plate that can go is deleted with
 * its models; the last one is cleared instead. An empty bed has nothing to
 * lose, so a delete takes it straight away and a clear has nothing to do.
 */
export function plateTrashAction<M extends PlateMember & { id: string }>({
  plates,
  plateId,
  models,
  frames,
}: {
  plates: readonly { id: string }[];
  plateId: string;
  models: readonly M[];
  frames: readonly PlateFrame[];
}): PlateTrashAction | null {
  const intent = plateCanBeRemoved({ plates, plateId }) ? 'delete' : 'clear';
  const modelIds = modelsOnPlate({ models, plateId, frames }).map((model) => model.id);

  if (modelIds.length === 0) {
    return intent === 'delete' ? { intent, plateId, modelIds, confirm: false } : null;
  }
  return { intent, plateId, modelIds, confirm: true };
}

/** What a slice of one plate covers: its models, its volume, and the shift that brings it to the origin. */
export interface PlateSliceScope {
  plateId: string;
  modelIds: string[];
  volumeBoundsMm: PlateRect;
  offsetMm: { dxMm: number; dyMm: number };
}

/**
 * The scope of a slice of one plate. A slice covers one plate, is judged against
 * that plate's volume and is shifted to the origin for the rasterizer.
 */
export function plateSliceScope<M extends PlateMember & { id: string }>({
  frame,
  models,
  frames,
}: {
  frame: PlateFrame;
  models: readonly M[];
  frames: readonly PlateFrame[];
}): PlateSliceScope {
  return {
    plateId: frame.id,
    modelIds: modelsOnPlate({ models, plateId: frame.id, frames }).map((model) => model.id),
    volumeBoundsMm: { minX: frame.minX, minY: frame.minY, maxX: frame.maxX, maxY: frame.maxY },
    offsetMm: { dxMm: frame.dxMm, dyMm: frame.dyMm },
  };
}

/** How far one model moves in a relayout, in millimetres. */
export interface PlateShift {
  dxMm: number;
  dyMm: number;
}

/**
 * How far every model moves when a scene laid out under one origin mode is opened under
 * another: by how far the middle of a bed moves between the two frames, so a model keeps
 * its place on its bed. Every bed's frame moves by the same amount, so one shift serves
 * every model, on every plate.
 *
 * `was` is the footprint and origin the file was laid out with, `now` the viewer's. With
 * the same origin there is nothing to do here: a change of build volume alone is
 * `relaidPlateShifts`'s, which keeps each model where it was from its plate's origin.
 */
export function originModeShift({
  was,
  now,
}: {
  was: PlateFootprint;
  now: PlateFootprint;
}): PlateShift {
  if (was.originMode === now.originMode) return { dxMm: 0, dyMm: 0 };
  const from = plateLocalRect(was);
  const to = plateLocalRect(now);
  return { dxMm: to.centerX - from.centerX, dyMm: to.centerY - from.centerY };
}

/**
 * How far each model moves when the beds are re-laid, by model id. Models that stay
 * put are left out, so an empty map means nothing moves.
 *
 * Plates are numbered by position, so adding or removing one can shuffle the plates
 * already placed. A model left where its bed used to be would quietly belong to
 * whichever plate now covers that spot, so each one moves by exactly how far its own
 * plate moved, matched by id: a bed taken out of the middle moves every one after it
 * a slot down. A bed that is gone takes its models with it, so they do not move. A
 * model on no plate stays where it was put: it was dragged off a bed deliberately.
 *
 * The beds are spaced by their own footprint, so the same shift applies when the
 * build volume or the ordering changes under them. `laidOut` and `wasOrdering` are
 * what the beds were placed with then, which is what the models' positions are
 * still measured against; each defaults to the current one.
 */
export function relaidPlateShifts({
  before,
  after,
  models,
  footprint,
  ordering,
  laidOut = footprint,
  wasOrdering = ordering,
}: {
  before: readonly { id: string }[];
  after: readonly { id: string }[];
  models: readonly (PlateMember & { id: string })[];
  footprint: PlateFootprint;
  ordering: PlateOrdering;
  laidOut?: PlateFootprint;
  wasOrdering?: PlateOrdering;
}): Map<string, PlateShift> {
  // No shortcut for a scene left with one bed: when the first plate is the one
  // deleted, the bed that is left moves into its slot and takes its models along.
  const shifts = new Map<string, PlateShift>();
  const wasFrames = computePlateFrames({ plates: before, footprint: laidOut, ordering: wasOrdering });
  const nowFrames = new Map(
    computePlateFrames({ plates: after, footprint, ordering }).map((frame) => [frame.id, frame]),
  );
  const plateShifts = new Map<string, PlateShift>();
  for (const was of wasFrames) {
    const now = nowFrames.get(was.id);
    if (!now || (now.dxMm === was.dxMm && now.dyMm === was.dyMm)) continue;
    plateShifts.set(was.id, { dxMm: now.dxMm - was.dxMm, dyMm: now.dyMm - was.dyMm });
  }
  if (plateShifts.size === 0) return shifts;

  for (const model of models) {
    const { x, y } = model.transform.position;
    const frame = wasFrames.find(
      (candidate) => x >= candidate.minX && x <= candidate.maxX && y >= candidate.minY && y <= candidate.maxY,
    );
    const shift = frame ? plateShifts.get(frame.id) : undefined;
    if (shift) shifts.set(model.id, shift);
  }
  return shifts;
}
