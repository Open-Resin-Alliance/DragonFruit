import * as THREE from 'three';
import { type DetectedIsland, type TipInfo, SUPPORTED_RADIUS_MM } from './types';
import { SpatialHashGrid2D } from './spatialHashGrid2D';

/**
 * Shared, default-ON island filter for BOTH detectors (voxel + minima).
 *
 * Dependency-injected and tab-agnostic: this module never imports `src/supports/*`.
 * The caller (page-level wiring) extracts existing support-tip world positions
 * from the supports store and passes them in via `supportTips`, so the Islands
 * module is equally usable with zero supports or on a branch without a Support tab.
 */

export interface IslandFilterInput {
  /** Existing support-tip world positions with diameters for the active model (world mm, Z-up). */
  supportTips: TipInfo[];
  /** Build-plate plane Z (world mm). Contacts at/below this (+eps) are "grounded". */
  plateZ: number;
  /** "Already supported" proximity radius (mm). Defaults to {@link SUPPORTED_RADIUS_MM}. */
  supportedRadiusMm?: number;
  /** Tolerance (mm) above `plateZ` still counted as plate-contact. */
  groundedEpsilonMm?: number;
  /** Layer height in mm for Z tolerance. */
  layerHeightMm?: number;
}

export interface IslandFilterToggles {
  /** Reveal islands already covered by a support tip. Default false (they are hidden). */
  showAlreadySupported: boolean;
  /** Reveal islands sitting on the build-plate plane. Default false (they are hidden). */
  showPlateContact: boolean;
}

/**
 * A mesh overhang patch whose top is this close above its plate contact is a
 * plate-contact patch: the part rests on it, even if the underside has a small
 * bevel or draft. A domed underside that only touches at one point climbs far
 * more and stays unsupported.
 */
export const PLATE_CONTACT_PATCH_MAX_RISE_MM = 2;

export const DEFAULT_FILTER_TOGGLES: IslandFilterToggles = {
  showAlreadySupported: false,
  showPlateContact: false,
};

/**
 * Annotate each island with `supported` / `grounded` flags. Mutates and returns
 * the same array.
 */
export function annotateFilterFlags(
  islands: DetectedIsland[],
  input: IslandFilterInput,
): DetectedIsland[] {
  const groundedEps = input.groundedEpsilonMm ?? 1e-3;
  const plateCeil = input.plateZ + groundedEps;
  const layerHeight = input.layerHeightMm ?? 0.25;
  const zTolerance = 2 * layerHeight;
  const maxTipAboveContactMm = Math.min(0.20, layerHeight);

  const discreteMinDz = -Math.max(zTolerance, 0.22);
  const discreteMaxDz = Math.max(maxTipAboveContactMm, 0.36);

  // Build grid over supportTips
  const grid = new SpatialHashGrid2D<TipInfo>(1.0);
  let maxRadius = input.supportedRadiusMm ?? SUPPORTED_RADIUS_MM;

  for (const tip of input.supportTips) {
    grid.insert(tip.pos.x, tip.pos.y, tip);
    const actualRadius = Math.max(tip.diameterMm / 2 + 0.15, tip.diameterMm * 1.55, 0.44);
    if (actualRadius > maxRadius) {
      maxRadius = actualRadius;
    }
  }

  for (const island of islands) {
    // Grounded means the surface this island asks support for already rests on
    // the plate. For a mesh patch the contact cannot answer that: an overhang
    // region's contact is its lowest footprint pixel, so a domed underside that
    // touches the plate at one point and climbs 20 mm was written off as "on the
    // plate" and the whole patch never reached placement — a part resting on the
    // plate got almost no supports while the same part lifted 5 mm got a full
    // forest. A patch that declares a top (`maxZ`) is only grounded when that top
    // is at the plate too; islands without one (voxel sections, minima) keep the
    // contact rule, where the contact *is* the base.
    const topZ = Number.isFinite(island.maxZ) ? (island.maxZ as number) : island.contact.z;
    const plateContactPatch = island.source === 'overhang'
      && topZ - island.contact.z <= PLATE_CONTACT_PATCH_MAX_RISE_MM;
    island.grounded = island.contact.z <= plateCeil
      && (topZ <= plateCeil + zTolerance || plateContactPatch);

    const isDiscrete = island.source !== 'overhang';
    const minDz = isDiscrete ? discreteMinDz : -zTolerance;
    const maxDz = isDiscrete ? discreteMaxDz : maxTipAboveContactMm;
    const queryPoints = isDiscrete && island.subApexes && island.subApexes.length > 0
      ? [island.contact, ...island.subApexes]
      : [island.contact];

    let isSupported = false;
    for (const pt of queryPoints) {
      const candidates = grid.query(pt.x, pt.y, maxRadius);
      for (const tip of candidates) {
        const baseRadius = tip.diameterMm / 2 + 0.15;
        const actualRadius = isDiscrete
          ? Math.max(baseRadius, tip.diameterMm * 1.55, 0.44)
          : baseRadius;
        const dz = tip.pos.z - pt.z;
        if (dz <= maxDz && dz >= minDz) {
          const dx = tip.pos.x - pt.x;
          const dy = tip.pos.y - pt.y;
          if (dx * dx + dy * dy <= actualRadius * actualRadius) {
            isSupported = true;
            break;
          }
        }
      }
      if (isSupported) break;
    }
    island.supported = isSupported;
  }
  return islands;
}

export const MULTI_SUPPORT_AREA_THRESHOLD_MM2 = 0.5;

export interface IslandFilterOptions {
  contouredIds?: ReadonlySet<string>;
  consolidateVoxel?: boolean;
  removeSupportedAreaClusters?: boolean;
}

export function isIslandEffectivelySupported(island: DetectedIsland): boolean {
  if ((island.areaMm2 ?? 0) > MULTI_SUPPORT_AREA_THRESHOLD_MM2) {
    return island.fullySupported ?? Boolean(island.supported);
  }
  return Boolean(island.supported);
}

export function isIslandHiddenBySupport(
  island: DetectedIsland,
  toggles: IslandFilterToggles,
  opts?: IslandFilterOptions,
): boolean {
  if (toggles.showAlreadySupported) return false;
  if (Boolean(opts?.consolidateVoxel) && Boolean(opts?.contouredIds?.has(island.id))) {
    return Boolean(opts?.removeSupportedAreaClusters) && Boolean(island.fullySupported ?? island.supported);
  }
  return isIslandEffectivelySupported(island);
}

/**
 * Apply the visibility toggles to produce the subset shown in 3D and in the
 * browser list. Default toggles hide both supported and plate-contact islands,
 * so ←/→ stepping skips them.
 */
export function applyFilter(
  islands: DetectedIsland[],
  toggles: IslandFilterToggles,
  opts?: IslandFilterOptions,
): DetectedIsland[] {
  return islands.filter((island) => {
    if (isIslandHiddenBySupport(island, toggles, opts)) return false;
    if (island.grounded && !toggles.showPlateContact) return false;
    return true;
  });
}
