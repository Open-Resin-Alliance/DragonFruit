import type * as THREE from 'three';
import type { TrunkBuildInput } from '@/supports/SupportTypes/Trunk/trunkBuilder';

export type ColorSlotIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;

export const BUILT_IN_SLOT_MAX_ID = 9;
export const FIRST_CUSTOM_SLOT_ID = 10;
export const isBuiltInColorSlotId = (id: ColorSlotIndex): boolean => id >= 0 && id <= BUILT_IN_SLOT_MAX_ID;

export interface ColorSlot {
  id: ColorSlotIndex;
  name: string;
  color: string;
  isBlocker: boolean;
  visible: boolean;
  sidebarVisible?: boolean;
  stackConfigured?: boolean;
  locked: boolean;
  presetId?: string | null;
  blockerBufferMm?: number;
  associatedBrush?: SlotBrushConfig;
  manualOverrides?: TrunkBuildInput['overrides'];
}

export const DEFAULT_COLOR_SLOTS: ColorSlot[] = [
  { id: 0, name: 'Support Blocker', color: '#EF4444', isBlocker: true, visible: true, sidebarVisible: true, locked: false, presetId: null, blockerBufferMm: 0.1 },
  { id: 1, name: 'Heavy Anchor', color: '#3B82F6', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'anchor' },
  { id: 2, name: 'Structure', color: '#10B981', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'structure' },
  { id: 3, name: 'Free Region', color: '#F59E0B', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'detail' },
  { id: 4, name: 'Path Follow', color: '#8B5CF6', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'path-follow' },
  { id: 5, name: 'Contour', color: '#EC4899', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'contour' },
  { id: 6, name: 'Crevice', color: '#14B8A6', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'crevice' },
  { id: 7, name: 'Medium Foundation', color: '#0EA5E9', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'mixed-footing' },
  { id: 8, name: 'Snap Line', color: '#A855F7', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'path-follow' },
  { id: 9, name: 'Perimeter Demo', color: '#06B6D4', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: 'double-perimeter-demo' },
  { id: 10, name: 'Custom Slot 1', color: '#6366F1', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: null, stackConfigured: false },
  { id: 11, name: 'Custom Slot 2', color: '#84CC16', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: null, stackConfigured: false },
  { id: 12, name: 'Custom Slot 3', color: '#F97316', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: null, stackConfigured: false },
  { id: 13, name: 'Custom Slot 4', color: '#EAB308', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: null, stackConfigured: false },
  { id: 14, name: 'Custom Slot 5', color: '#F43F5E', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: null, stackConfigured: false },
  { id: 15, name: 'Custom Slot 6', color: '#22D3EE', isBlocker: false, visible: true, sidebarVisible: true, locked: false, presetId: null, stackConfigured: false },
];

export type BrushShape = 'circle' | 'sphere' | 'stamp2d' | 'facet' | 'smartFill' | 'extraFill' | 'chalkLine' | 'lasso';
export const isSmartFillBrushShape = (shape: BrushShape): boolean => shape === 'smartFill' || shape === 'extraFill';
export type Stamp2DKind = 'rectangle' | 'oval' | 'ngon' | 'star';
export type SmartFillMode = 'planar' | 'smooth' | 'shell' | 'coplanar' | 'ridge';
export type PainterToolMode = 'paint' | 'erase' | 'select' | 'eyedropper';

export interface BrushSettings {
  shape: BrushShape;
  toolMode: PainterToolMode;
  radiusMm: number;
  stampKind: Stamp2DKind;
  stampLengthMm: number;
  stampWidthMm: number;
  stampRotationDeg: number;
  stampSides: number;
  stampPoints: number;
  stampInnerRatio: number;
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

export type SlotBrushConfig = Partial<Omit<BrushSettings, 'toolMode' | 'blockerBufferMm'>> & {
  shape: BrushShape;
};

export const DEFAULT_BRUSH_SETTINGS: BrushSettings = {
  shape: 'smartFill',
  toolMode: 'paint',
  radiusMm: 0.5,
  stampKind: 'rectangle',
  stampLengthMm: 2.0,
  stampWidthMm: 1.0,
  stampRotationDeg: 0,
  stampSides: 6,
  stampPoints: 5,
  stampInnerRatio: 0.45,
  smartFillMode: 'planar',
  smartSurface: true,
  useMacroNormals: false,
  dihedralAngleDeg: 30,
  overhangOnly: false,
  overhangAngleDeg: 45,
  ridgeAngleDeg: 30,
  ridgeConvexity: 'convex',
  infillSlivers: true,
  infillHoles: true,
  blockerBufferMm: 0.1,
};

export interface RegionStackOverride {
  presetId: string;
  presetName?: string;
  supportPresetId?: string | null;
  autoBrace?: boolean;
  operations: ModifierStageConfig[];
}

export interface VirtualIslandRegionMeta {
  includeCoincident: boolean;
  includeMinima: boolean;
  includeVoxel: boolean;
  supportPresetId: string;
  suppressionMm: number;
  tipCount: number;
  consolidateLeafBranch?: boolean;
  autoBrace?: boolean;
}

export interface PaintRegion {
  id: string;
  modelId: string;
  name: string;
  slotId: ColorSlotIndex;
  kind?: 'painted' | 'islands';
  virtualIslandMeta?: VirtualIslandRegionMeta;
  stackOverride?: RegionStackOverride;
  consolidateLeafBranch?: boolean;
  visible: boolean;
  locked: boolean;
  faceIds: Set<number>;
  subTriangleCount: number;
  surfaceAreaMm2: number;
  meanOverhangDeg?: number;
  worldCenter?: [number, number, number];
  boundingRadiusMm?: number;
  minZ?: number;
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

export const STAGE_COLORS: Record<ModifierOperationType, string> = {
  minima: '#00FF00',
  perimeter: '#1D4ED8',
  infill: '#00E5FF',
};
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
  supportPresetId?: string | null;
  autoBrace?: boolean;
  operations: ModifierStageConfig[];
}

export {
  createDefaultOperation,
  createDefaultSlotConfigs,
  createDefaultSlotPipelineConfig,
  type BuiltInPainterPresetId,
} from '../state/presetLibrary';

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

export interface OverlayFaceDelta {
  faceId: number;
  before: OverlayTreeNode | null;
  after: OverlayTreeNode | null;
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
