import type { Vec3 } from '../../types';

export type LatticeStructureMode = 'hybrid' | 'lattice';

export interface LatticeParams {
    /** Horizontal grid spacing for columns (mm). */
    spacingXYMm: number;
    /** Maximum build height of one truss bay (mm). */
    spacingZMm: number;
    /** Column diameter at the root end (mm). */
    pillarBottomDiameterMm: number;
    /** Base disk diameter under every grid column (mm). */
    rootDiameterMm: number;
    rootDiskHeightMm: number;
    rootConeHeightMm: number;
    /** Overhang tip length reserved above the scaffold (mm). */
    tipLengthMm: number;
    /** Fraction of clear headroom the scaffold may fill (0..1). */
    heightFraction: number;
}

export interface LatticeColumn {
    /** Plate-anchored grid coordinates. */
    i: number;
    j: number;
    x: number;
    y: number;
    tiers: number;
    topZ: number;
}

export interface LatticeScaffold {
    id: string;
    modelId: string;
    mode: LatticeStructureMode;
    params: LatticeParams;
    /** Effective cell height after fitting global tiers under the footprint. */
    cellHeightMm: number;
    columns: LatticeColumn[];
    /** Internal scaffold plan bounds; never persisted as support geometry. */
    gridOrigin: Vec3;
    bounds: { minX: number; minY: number; maxX: number; maxY: number; maxZ: number };
}

export interface LatticeFootprintSample {
    x: number;
    y: number;
    z: number;
}

export interface LatticeGenerationInput {
    id: string;
    modelId: string;
    mode: LatticeStructureMode;
    params: LatticeParams;
    samples: readonly LatticeFootprintSample[];
    /** Optional collision test for a vertical column span [z0, z1]. */
    columnBlocked?: (x: number, y: number, z0: number, z1: number) => boolean;
    coverageFlags?: { minHeadroomMm?: number };
}
