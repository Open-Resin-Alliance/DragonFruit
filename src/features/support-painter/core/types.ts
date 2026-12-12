import type * as THREE from 'three';
import type { TrunkBuildInput } from '@/supports/SupportTypes/Trunk/trunkBuilder';

export type ColorSlotIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface ColorSlot {
  id: ColorSlotIndex;
  name: string;
  color: string;
  isBlocker: boolean;
  visible: boolean;
  locked: boolean;
  presetId?: string | null;
  blockerBufferMm?: number;
  manualOverrides?: TrunkBuildInput['overrides'];
}

export const DEFAULT_COLOR_SLOTS: ColorSlot[] = [
  { id: 0, name: 'Support Blocker', color: '#EF4444', isBlocker: true, visible: true, locked: false, presetId: null, blockerBufferMm: 0.1 },
  { id: 1, name: 'Base & Anchor', color: '#38BDF8', isBlocker: false, visible: true, locked: false, presetId: 'anchor' },
  { id: 2, name: 'Structural', color: '#F97316', isBlocker: false, visible: true, locked: false, presetId: 'structure' },
  { id: 3, name: 'Detail', color: '#4ADE80', isBlocker: false, visible: true, locked: false, presetId: 'detail' },
  { id: 4, name: 'Fillet & Contour', color: '#A78BFA', isBlocker: false, visible: true, locked: false, presetId: null },
  { id: 5, name: 'Custom Slot 5', color: '#EC4899', isBlocker: false, visible: true, locked: false, presetId: null },
  { id: 6, name: 'Custom Slot 6', color: '#F59E0B', isBlocker: false, visible: true, locked: false, presetId: null },
  { id: 7, name: 'Custom Slot 7', color: '#06B6D4', isBlocker: false, visible: true, locked: false, presetId: null },
  { id: 8, name: 'Custom Slot 8', color: '#84CC16', isBlocker: false, visible: true, locked: false, presetId: null },
  { id: 9, name: 'Custom Slot 9', color: '#8B5CF6', isBlocker: false, visible: true, locked: false, presetId: null },
];

export type BrushShape = 'circle' | 'sphere' | 'facet' | 'smartFill' | 'chalkLine' | 'lasso';
export type SmartFillMode = 'planar' | 'smooth' | 'shell' | 'coplanar' | 'ridge';
export type PainterToolMode = 'paint' | 'erase' | 'select' | 'eyedropper';

export interface BrushSettings {
  shape: BrushShape;
  toolMode: PainterToolMode;
  radiusMm: number;
  smartFillMode: SmartFillMode;
  smartSurface: boolean;
  useMacroNormals?: boolean;
  dihedralAngleDeg: number;
  overhangOnly: boolean;
  overhangAngleDeg: number;
  ridgeAngleDeg?: number;
  ridgeConvexity?: 'convex' | 'concave' | 'both';
  infillSlivers: boolean;
  infillHoles: boolean;
  blockerBufferMm: number;
}

export const DEFAULT_BRUSH_SETTINGS: BrushSettings = {
  shape: 'smartFill',
  toolMode: 'paint',
  radiusMm: 2.0,
  smartFillMode: 'planar',
  smartSurface: true,
  useMacroNormals: false,
  dihedralAngleDeg: 40,
  overhangOnly: false,
  overhangAngleDeg: 45,
  ridgeAngleDeg: 30,
  ridgeConvexity: 'convex',
  infillSlivers: true,
  infillHoles: true,
  blockerBufferMm: 0.1,
};

export interface PaintRegion {
  id: string;
  modelId: string;
  name: string;
  slotId: ColorSlotIndex;
  visible: boolean;
  locked: boolean;
  faceIds: Set<number>;
  subTriangleCount: number;
  surfaceAreaMm2: number;
  meanOverhangDeg?: number;
  worldCenter?: [number, number, number];
  boundingRadiusMm?: number;
  seedFaceId?: number;
  createdAt: number;
}

export interface SerializedPaintRegion extends Omit<PaintRegion, 'faceIds'> {
  faceIds: number[];
}

export interface EntityHUDState {
  visible: boolean;
  screenPosition: { x: number; y: number };
  worldPoint?: THREE.Vector3;
  regionId?: string;
  slotId?: ColorSlotIndex;
  faceCount: number;
  surfaceAreaMm2: number;
  meanOverhangAngleDeg: number;
  presetLabel?: string;
}

export interface EyedropperState {
  active: boolean;
  isSpringLoaded: boolean;
  screenPosition: { x: number; y: number };
  hoveredColor: string | null;
  hoveredFaceIndex: number | null;
  hoveredRegionId: string | null;
  hoveredSlotId: ColorSlotIndex | null;
}

export interface IsolationState { isIsolated: boolean; isolatedRegionId: string | null; isInverted: boolean; }
export interface ChalkAnchor { point: THREE.Vector3; normal: THREE.Vector3; screenPos: THREE.Vector2; faceIndex?: number; }

// --- Candidate Generation & Modifier Stack Types ---

export type TransferCurveType = 'linear' | 'sigmoid' | 'parabolic' | 'cubicBezier';
export type SuppressionScope = 'none' | 'current' | 'all';
export type ModifierOperationType = 'minima' | 'perimeter' | 'infill';
export type PerimeterPlacementMode = 'boundary' | 'midline' | 'ridge';
export type InfillPatternType = 'poisson' | 'grid' | 'honeycomb' | 'concentric';

export interface TransferCurveConfig {
  type: TransferCurveType;
  baseSpacingMm: number;
  endSpacingMm: number;
  /** Cubic Bezier handles `[x1, y1, x2, y2]` in normalized `[0, 1]` space. */
  controlPoints?: [number, number, number, number];
  steepness?: number;
  exponent?: number;
  zStartMm?: number;
  zEndMm?: number;
}

export interface SuppressionMatrixConfig {
  scope: SuppressionScope;
  suppressMinima: boolean;
  suppressPerimeter: boolean;
  suppressInfill: boolean;
  radiusMultiplier?: number;
}

export interface BranchConsolidationConfig {
  enabled: boolean;
  searchRadiusMm: number;
  maxBranchAngleDeg: number;
}

export interface ModifierStageConfig {
  id: string;
  type: ModifierOperationType;
  enabled: boolean;
  label?: string;
  presetId?: string | null;
  transferCurve: TransferCurveConfig;
  suppression: SuppressionMatrixConfig;
  branchConsolidation?: BranchConsolidationConfig;
  maxNormalZ?: number;
  placementMode?: PerimeterPlacementMode;
  insetDistanceMm?: number;
  wrapFraction?: number;
  ridgeAngleThresholdDeg?: number;
  inflectionSensitivity?: number;
  infillPattern?: InfillPatternType;
  insetMarginMm?: number;
  minOverhangNormalZ?: number;
}

export interface SlotPipelineConfig {
  slotId: ColorSlotIndex;
  isBlocker: boolean;
  blockerBufferMm: number;
  operations: ModifierStageConfig[];
}

export function createDefaultSlotPipelineConfig(slotId: ColorSlotIndex): SlotPipelineConfig {
  if (slotId === 0) return { slotId: 0, isBlocker: true, blockerBufferMm: 0.1, operations: [] };
  const presets: Record<number, { base: number; end: number; preset: string | null }> = {
    1: { base: 1.5, end: 2.5, preset: 'anchor' },
    2: { base: 2.5, end: 4.0, preset: 'structure' },
    3: { base: 3.5, end: 5.5, preset: 'detail' },
  };
  const { base, end, preset } = presets[slotId] ?? { base: 2.5, end: 4.0, preset: null };
  return {
    slotId,
    isBlocker: false,
    blockerBufferMm: 0.1,
    operations: [
      {
        id: `slot-${slotId}-minima`, type: 'minima', enabled: true, label: 'Local Minima', presetId: preset,
        transferCurve: { type: 'linear', baseSpacingMm: base, endSpacingMm: end },
        suppression: { scope: 'all', suppressMinima: true, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 1.0 },
        branchConsolidation: { enabled: true, searchRadiusMm: 4.0, maxBranchAngleDeg: 45 },
        maxNormalZ: -0.15,
      },
      {
        id: `slot-${slotId}-perimeter`, type: 'perimeter', enabled: true, label: 'Perimeter Contour', presetId: preset,
        transferCurve: { type: 'linear', baseSpacingMm: base, endSpacingMm: end },
        suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 0.9 },
        placementMode: 'boundary', insetDistanceMm: 0.35, wrapFraction: 1.0, ridgeAngleThresholdDeg: 30, inflectionSensitivity: 0.5,
      },
      {
        id: `slot-${slotId}-infill`, type: 'infill', enabled: true, label: 'Surface Infill', presetId: preset,
        transferCurve: { type: 'linear', baseSpacingMm: base * 1.25, endSpacingMm: end * 1.25 },
        suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.85 },
        infillPattern: 'poisson', insetMarginMm: 0.5, minOverhangNormalZ: -0.25,
      },
    ],
  };
}

export function createDefaultSlotConfigs(): Record<ColorSlotIndex, SlotPipelineConfig> {
  const configs = {} as Record<ColorSlotIndex, SlotPipelineConfig>;
  for (const id of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const) configs[id] = createDefaultSlotPipelineConfig(id);
  return configs;
}

export interface SupportCandidate {
  id: string;
  position: THREE.Vector3;
  normal: THREE.Vector3;
  faceId: number;
  stage: ModifierOperationType;
  stageId: string;
  slotId: ColorSlotIndex;
  regionId?: string;
  spacingMm: number;
  priority: number;
  presetId?: string | null;
  branchToTrunkId?: string;
  branchTargetPoint?: THREE.Vector3;
  isInflection?: boolean;
  placementMode?: PerimeterPlacementMode;
}

export type CandidateRejectionReason = 'culled_by_blocker' | 'suppressed_by_priority' | 'outside_roi';

export interface RejectedCandidate {
  candidate: SupportCandidate;
  reason: CandidateRejectionReason;
  suppressingCandidateId?: string;
  blockerFaceId?: number;
  distanceMm?: number;
}

export interface FailedPlacementCandidate {
  candidate: SupportCandidate;
  reason: string;
  code?: string;
}

export interface StageExecutionMetric {
  stageId: string;
  type: ModifierOperationType;
  slotId: ColorSlotIndex;
  generatedCount: number;
  acceptedCount: number;
  suppressedCount: number;
  blockedCount: number;
  durationMs: number;
}

export interface PipelineExecutionResult {
  acceptedCandidates: SupportCandidate[];
  suppressedCandidates: RejectedCandidate[];
  blockedCandidates: RejectedCandidate[];
  stageMetrics: StageExecutionMetric[];
  totalDurationMs: number;
}

// --- Conforming Overlay Quadtree Types ---

export type BaryCoord = [number, number, number];
export type BoundaryEdgeFlags = [0 | 1, 0 | 1, 0 | 1];

/** Minimal half-edge adjacency lookup contract consumed by conforming quadtree traversal. */
export interface EdgeAdjacencyLookup {
  faceEdgeNeighbors: Int32Array;
  faceNeighborEdges: Int8Array;
  faceEdgeReversed: Uint8Array;
}

export interface OverlayTreeNode {
  splitEdge?: 0 | 1 | 2;
  splitRatio?: number;
  splitType?: 0 | 1 | 2 | 3;
  splitEdges?: [boolean, boolean, boolean];
  leftChild?: OverlayTreeNode;
  rightChild?: OverlayTreeNode;
  children?: OverlayTreeNode[];
  regionId?: string;
}

export interface OverlayTree {
  trees: Map<number, OverlayTreeNode>;
}

export interface OverlayTreeSerializedV2 {
  version: 2;
  totalTriangleCount: number;
  nodes: Array<{ faceId: number; node: OverlayTreeNode }>;
}

export interface SubTriangleLeaf {
  faceId: number;
  uvA: BaryCoord;
  uvB: BaryCoord;
  uvC: BaryCoord;
  regionId: string;
  boundaryEdges: BoundaryEdgeFlags;
}
