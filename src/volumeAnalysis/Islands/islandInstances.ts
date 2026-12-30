import { footprintX, footprintY, footprintZ, type VoxelFootprint } from './voxelFootprint';

/**
 * One visible island: the point selection and camera focus key on, plus the
 * contact footprint the overlay draws.
 *
 * Coordinates are world / build-plate millimeters — the frame the island
 * detectors emit and `StlMesh` places the model in — so the overlay is mounted
 * with an identity transform at the scene root, not inside the model group.
 */
export interface IslandVisual {
  /** Numeric marker id, as produced by `markerIdFor`. */
  markerId: number;
  /** Owning scene model id when visuals are aggregated across multiple models. */
  modelId?: string;
  /** Render type: 0 voxel, 1 minima, 2 intersection, 3 consolidated voxel (+8 when Stage-B-suppressed). */
  type: number;
  centerX: number;
  centerY: number;
  baseZ: number;
  /** Disc radius (mm) for islands that carry no footprint. */
  radius: number;
  /** Contact footprint at the base layer, or null to draw a single disc. */
  footprint: VoxelFootprint | null;
}

/**
 * Per-instance buffers for the island overlay.
 *
 * One instance per contact voxel, so the drawn area is the island's real
 * detected footprint instead of a dot cloud, and the instance count is a
 * buffer size rather than a shader constant. Nothing here is capped: the old
 * surface-dot decal dropped every marker past the 80th in a Z band and kept at
 * most four islands per fragment.
 */
export interface IslandInstances {
  /** `(x, y, z, radius)` per instance, world mm. */
  centerRadius: Float32Array;
  /** `(markerId, type)` per instance. */
  meta: Float32Array;
  count: number;
  layerHeightMm?: number;
}

export const EMPTY_ISLAND_INSTANCES: IslandInstances = {
  centerRadius: new Float32Array(0),
  meta: new Float32Array(0),
  count: 0,
};

/**
 * Per-hook identity cache for the visual list.
 *
 * `useIslands` re-derives the visuals on every support placement (the annotated
 * islands are new objects each time), while the consumer of this list allocates
 * and uploads an instance buffer sized to the total contact-voxel count.
 * Handing back the previous list when nothing visible actually moved keeps that
 * buffer — and its GPU upload — intact.
 *
 * The comparison is a signature string over the per-island scalars plus a token
 * for each footprint's identity (footprint buffers are shared by reference
 * across annotation passes), so it is O(islands), never O(contact voxels). The
 * cache lives in a `useState` value and is mutated by these helpers, which is
 * why the mutation is not visible to the React Compiler inside the hook.
 */
export interface VisualIdentityCache {
  signature: string | null;
  visuals: readonly IslandVisual[] | null;
}

export function createVisualIdentityCache(): VisualIdentityCache {
  return { signature: null, visuals: null };
}

const footprintTokens = new WeakMap<object, number>();
let nextFootprintToken = 1;

function footprintToken(footprint: VoxelFootprint | null): number {
  if (!footprint) return 0;
  let token = footprintTokens.get(footprint);
  if (token === undefined) {
    token = nextFootprintToken++;
    footprintTokens.set(footprint, token);
  }
  return token;
}

/** Identity of everything {@link buildIslandInstances} reads off the visuals. */
export function islandVisualsSignature(visuals: readonly IslandVisual[]): string {
  let signature = `${visuals.length}`;
  for (const visual of visuals) {
    signature += `|${visual.markerId},${visual.type},${visual.centerX},${visual.centerY},${visual.baseZ},${visual.radius},${footprintToken(visual.footprint)}`;
  }
  return signature;
}

export function stabilizeIslandVisuals(
  cache: VisualIdentityCache,
  visuals: readonly IslandVisual[],
): readonly IslandVisual[] {
  const signature = islandVisualsSignature(visuals);
  if (cache.visuals && cache.signature === signature) return cache.visuals;
  cache.signature = signature;
  cache.visuals = visuals;
  return visuals;
}

/** Per-hook identity cache for the Stage-B-suppressed id set. */
export interface IdSetIdentityCache {
  ids: ReadonlySet<string> | null;
}

export function createIdSetIdentityCache(): IdSetIdentityCache {
  return { ids: null };
}

/**
 * Hand back the previous set when `ids` holds exactly the same members.
 * `filteredIslands` is a fresh array on every support placement, so the policy
 * that derives this set re-runs constantly while its result rarely changes.
 */
export function stabilizeIslandIdSet(cache: IdSetIdentityCache, ids: ReadonlySet<string>): ReadonlySet<string> {
  const previous = cache.ids;
  if (previous) {
    if (previous.size === ids.size) {
      let same = true;
      for (const id of ids) {
        if (!previous.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return previous;
    }
  }
  cache.ids = ids;
  return ids;
}

/**
 * Fraction of the scan pixel size a footprint disc is drawn at. A disc of half
 * the cell diagonal (1/√2 ≈ 0.707) would just touch its neighbours; 0.75
 * overlaps them slightly so a filled footprint has no seam between discs.
 */
export const VOXEL_DISC_RADIUS_FACTOR = 0.75;

/**
 * Type offset added to `IslandVisual.type` (`0..3` -> `8..11`) when an island
 * is suppressed by Stage B placement policy, so the 3D overlay can dim it
 * non-destructively without adding a new vertex attribute.
 */
export const SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET = 8;

export function encodeIslandVisualType(baseType: number, suppressed: boolean): number {
  return suppressed ? baseType + SUPPRESSED_ISLAND_VISUAL_TYPE_OFFSET : baseType;
}

/**
 * Packs visible islands into one instance buffer.
 *
 * `voxelRadiusMm` is the disc radius that tiles the scan grid (see
 * {@link VOXEL_DISC_RADIUS_FACTOR}); islands without a footprint fall back to
 * their own `radius` at their contact point.
 */
export function buildIslandInstances(
  visuals: readonly IslandVisual[],
  voxelRadiusMm: number,
  layerHeightMm?: number,
): IslandInstances {
  let count = 0;
  for (const visual of visuals) {
    const footprint = visual.footprint;
    count += footprint && footprint.count > 0 ? footprint.count : 1;
  }
  if (count === 0) return EMPTY_ISLAND_INSTANCES;

  const centerRadius = new Float32Array(count * 4);
  const meta = new Float32Array(count * 2);
  let i = 0;

  for (const visual of visuals) {
    const footprint = visual.footprint;
    if (footprint && footprint.count > 0) {
      for (let voxel = 0; voxel < footprint.count; voxel++, i++) {
        centerRadius[i * 4] = footprintX(footprint, voxel);
        centerRadius[i * 4 + 1] = footprintY(footprint, voxel);
        centerRadius[i * 4 + 2] = footprintZ(footprint, voxel) ?? visual.baseZ;
        centerRadius[i * 4 + 3] = voxelRadiusMm;
        meta[i * 2] = visual.markerId;
        meta[i * 2 + 1] = visual.type;
      }
    } else {
      centerRadius[i * 4] = visual.centerX;
      centerRadius[i * 4 + 1] = visual.centerY;
      centerRadius[i * 4 + 2] = visual.baseZ;
      centerRadius[i * 4 + 3] = visual.radius;
      meta[i * 2] = visual.markerId;
      meta[i * 2 + 1] = visual.type;
      i++;
    }
  }

  return layerHeightMm !== undefined && Number.isFinite(layerHeightMm) && layerHeightMm > 0
    ? { centerRadius, meta, count, layerHeightMm }
    : { centerRadius, meta, count };
}

/**
 * Keep only the instances whose world-space centre satisfies `predicate`.
 * Used by interior view: the scan is one set of buffers, and the cavity
 * overlay needs the subset that lies on the inner wall without rebuilding the
 * whole scan.
 */
export function filterIslandInstances(
  instances: IslandInstances,
  predicate: (x: number, y: number, z: number) => boolean,
): IslandInstances {
  if (!instances || instances.count === 0) return EMPTY_ISLAND_INSTANCES;
  const centers = instances.centerRadius;
  const meta = instances.meta;
  let keep = 0;
  for (let i = 0; i < instances.count; i++) {
    if (predicate(centers[i * 4], centers[i * 4 + 1], centers[i * 4 + 2])) keep++;
  }
  if (keep === 0) return EMPTY_ISLAND_INSTANCES;
  if (keep === instances.count) return instances;
  const centerRadius = new Float32Array(keep * 4);
  const keptMeta = new Float32Array(keep * 2);
  let out = 0;
  for (let i = 0; i < instances.count; i++) {
    if (!predicate(centers[i * 4], centers[i * 4 + 1], centers[i * 4 + 2])) continue;
    centerRadius[out * 4] = centers[i * 4];
    centerRadius[out * 4 + 1] = centers[i * 4 + 1];
    centerRadius[out * 4 + 2] = centers[i * 4 + 2];
    centerRadius[out * 4 + 3] = centers[i * 4 + 3];
    keptMeta[out * 2] = meta[i * 2];
    keptMeta[out * 2 + 1] = meta[i * 2 + 1];
    out++;
  }
  return instances.layerHeightMm !== undefined && Number.isFinite(instances.layerHeightMm) && instances.layerHeightMm > 0
    ? { centerRadius, meta: keptMeta, count: keep, layerHeightMm: instances.layerHeightMm }
    : { centerRadius, meta: keptMeta, count: keep };
}
