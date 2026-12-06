import { CONSERVATIVE_P_SIGMA } from '@/supports/autoSupport/poseStability';
import { annotateFilterFlags } from './filtering';
import { SpatialHashGrid2D } from './spatialHashGrid2D';
import { type DetectedIsland, type PoseStabilityWire, type TipInfo } from './types';
import { footprintX, footprintY, footprintZ } from './voxelFootprint';

/** Does this scan's pose need anti-topple contact? The same rule the placement
 *  asks (`needsToppleCoverage`), reduced to the wire shape the scan returns, so
 *  the overlay can show what will actually be covered rather than everything
 *  that was classified. */
export function scanNeedsCoverage(stability: PoseStabilityWire | null | undefined): boolean {
  if (!stability) return true;
  if (stability.bearingEdges === 0) return stability.dragMomentMm3 > 1e-9;
  if (stability.adhesionRatio == null || Number.isNaN(stability.adhesionRatio)) return false;
  return stability.adhesionRatio < CONSERVATIVE_P_SIGMA;
}

export interface IslandGridEntry {
  islandIndex: number;
  x: number;
  y: number;
  z: number;
  isDiscreteApex?: boolean;
}

function insertFinitePoint(
  grid: SpatialHashGrid2D<IslandGridEntry>,
  islandIndex: number,
  point: { x: number; y: number; z: number },
  isDiscreteApex = false,
): void {
  if (Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)) {
    grid.insert(point.x, point.y, {
      islandIndex,
      x: point.x,
      y: point.y,
      z: point.z,
      ...(isDiscreteApex ? { isDiscreteApex: true } : {}),
    });
  }
}

/**
 * Indexes every contact voxel of every island for tip proximity queries.
 *
 * Kept separate from {@link annotateAndCountSupports} because it depends only on
 * the islands: placing a single support changes the tips, not the geometry, and
 * rebuilding this grid over hundreds of thousands of voxels on every placement
 * was the bulk of the freeze after each click. Entry indices refer to positions
 * in `islands`, which `annotateAndCountSupports` preserves.
 */
export function buildIslandContactGrid(islands: DetectedIsland[]): SpatialHashGrid2D<IslandGridEntry> {
  const grid = new SpatialHashGrid2D<IslandGridEntry>(1.0);
  islands.forEach((island, islandIndex) => {
    const footprint = island.contactVoxels;
    if (footprint && footprint.count > 0) {
      for (let i = 0; i < footprint.count; i++) {
        const vx = footprintX(footprint, i);
        const vy = footprintY(footprint, i);
        const fz = footprintZ(footprint, i);
        const z = fz != null && Number.isFinite(fz) ? fz : island.contact.z;
        insertFinitePoint(grid, islandIndex, { x: vx, y: vy, z });
      }
    }
    const isDiscrete = island.source !== 'overhang';
    insertFinitePoint(grid, islandIndex, island.contact, isDiscrete);

    if (island.subApexes && island.subApexes.length > 0) {
      for (const apex of island.subApexes) {
        insertFinitePoint(grid, islandIndex, apex, isDiscrete);
      }
    }
  });
  return grid;
}

export function annotateAndCountSupports(
  islands: DetectedIsland[],
  grid: SpatialHashGrid2D<IslandGridEntry>,
  supportTips: TipInfo[],
  plateZ: number,
  areaPerSupport: number,
  layerHeightMm?: number,
): DetectedIsland[] {
  const annotated = annotateFilterFlags(islands.map((i) => ({ ...i })), { supportTips, plateZ, layerHeightMm });

  for (const island of annotated) {
    island.supportCount = 0;
  }

  const supportedIslandsThisTip = new Set<number>();
  const layerHeight = layerHeightMm ?? 0.25;
  const zTolerance = 2 * layerHeight;
  const maxTipAboveContactMm = Math.min(0.20, layerHeight);

  const discreteMinDz = -Math.max(zTolerance, 0.22);
  const discreteMaxDz = Math.max(maxTipAboveContactMm, 0.36);

  for (const tip of supportTips) {
    supportedIslandsThisTip.clear();
    const actualRadius = tip.diameterMm / 2 + 0.15;
    const actualRadiusSq = actualRadius * actualRadius;
    const discreteRadius = Math.max(actualRadius, tip.diameterMm * 1.55, 0.44);
    const discreteRadiusSq = discreteRadius * discreteRadius;

    const candidates = grid.query(tip.pos.x, tip.pos.y, discreteRadius);

    for (const cand of candidates) {
      if (supportedIslandsThisTip.has(cand.islandIndex)) continue;

      const dz = tip.pos.z - cand.z;
      const minDz = cand.isDiscreteApex ? discreteMinDz : -zTolerance;
      const maxDz = cand.isDiscreteApex ? discreteMaxDz : maxTipAboveContactMm;
      if (!Number.isFinite(dz) || dz > maxDz || dz < minDz) continue;

      const dx = tip.pos.x - cand.x;
      const dy = tip.pos.y - cand.y;
      const distSq = dx * dx + dy * dy;
      const rSq = cand.isDiscreteApex ? discreteRadiusSq : actualRadiusSq;
      if (distSq <= rSq) {
        supportedIslandsThisTip.add(cand.islandIndex);
      }
    }

    for (const idx of supportedIslandsThisTip) {
      annotated[idx].supportCount = (annotated[idx].supportCount ?? 0) + 1;
    }
  }

  for (const island of annotated) {
    const area = island.areaMm2 ?? 0;
    island.supported = (island.supportCount ?? 0) > 0;
    const requiredSupports = Math.max(1, Math.ceil(area / areaPerSupport));
    island.fullySupported = (island.supportCount ?? 0) >= requiredSupports;
  }

  return annotated;
}
