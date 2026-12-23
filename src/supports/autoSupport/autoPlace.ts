import {
    buildContactOverride,
    contactBridgeTypes,
    contactEndpointsFor,
    getSupportTypeDescriptor,
    GRID_HOST_TYPES,
    isOriginConvertibleToTree,
    resolveSupportTypeIdOf,
    selectTypeForPlacement,
    SHAFT_HOSTED_MEMBER_TYPES,
    SUPPORT_STATE_TYPES,
    SUPPORT_TYPES,
    NEAR_PLATE_ORIGIN,
    parsePrefixedSegmentId,
} from '../supportTypeRegistry';
import type { SupportCollectionKey, ShaftHostedMemberType, ShaftHostedMemberTypeId } from '../supportTypeRegistry';
import type { SupportTypeId } from '../supportTypeRegistry';
import { footprintX, footprintY, footprintZ } from '@/volumeAnalysis/Islands/voxelFootprint';
import { memberShaftDiameterMm } from '../constants';
import * as THREE from 'three';
import { quantizeToScale } from '@/utils/math';

/**
 * Diagnostics to 2dp. NOT interchangeable with `round(v, 2)`: that rounds the
 * decimal representation, and the two disagree on exact halfway values.
 */
const round2Mm = (v: number): number => quantizeToScale(v, 100);
import type { ContactCone, LeafCapAnchor } from '../SupportPrimitives/ContactCone/types';
import type { AttachmentKind, CandidatePoint, AutoPlaceResult, AutoPlaceStatus, AutoPlaceAnalytics, PlacementNormalRegime, PlacementNormalSynthesisMode, RejectReason, AutoSupportPlan, PlacementDiagnostics, FanLeafRefusal, ForestLedgerEntry, ForestReport, ForestTree, OrphanInfo, PlacementOutcomeKind } from './types';
import { isLedgerKind } from './types';
import { computeNormalSynthesisMetrics } from './normalSynthesisTelemetry';
import type { Branch, ContactDisk, Leaf, Roots, Segment, Stick, SupportEntity, SupportOrigin, SupportState, Trunk, Twig, Vec3 } from '../types';
import type { AutoSupportSettings, SizingPreset } from './settings';
import type { AutoPlaceTimings } from './types';
import {
    isMinimaFamilyIsland,
    isPolicyProtectedIsland,
    normalizeAutoSupportSettings,
    resolveEffectiveAutoNormalSynthesis,
    resolveIslandPlacementPolicy,
    toAutoBracingSettings,
    selectIslandsForPlacement,
    AUTO_SUPPORT_CONSTRAINTS,
    MIN_CONTACT_TIP_DIAMETER_MM,
    type ResolvedIslandPlacementPolicy,
} from './settings';
import { activeSizingBand, applySizingOverridesToSettings, estimateHostCount, TIP_CONTACT_MIN_SHAFT_RATIO } from './parameterSizing';
import { attachModelSupportsToLattice, createLatticeScaffoldForModel, type LatticeStructureMode } from './lattice';
import {
    candidateFromIsland,
    generateCandidates,
    deduplicateCandidates,
    isLowZNoiseMicroTextureIsland,
    isPolicyProtectedCandidate,
    isTrivialWallBackedOverhangLedge,
    measureCandidateCantileverStandoffMm,
} from './candidateGeneration';
import { generateDiskCoveringPerturbations } from './contactPerturbation';
import { applyContactTipCap, applyContactTipCaps } from './contactTipCap';
import { getSupportBlockedCount, getSupportBlockedTriangles, isSupportBlockedContactPoint } from './supportBlockers';
import { describeMemberEvaluation } from './supportStressReport';
import { baseOverhangWindowMm, buildPlacementNormalSynthesisOptions, generateGridCandidates, meshWorldZBounds, shouldUseDensityGrid } from './gridPlacement';
import { computeStabilizationAnchors } from './stabilization';
import { meshGeometryPoseKey } from './meshAnalysisKey';
import { computeMinimaReinforcementPoints } from './minimaReinforcement';
import { autoPlaceProgress, type AutoPlaceProgress } from './autoPlaceProgress';
import {
    getCachedPoseStability,
    isSlenderPart,
    needsToppleCoverage,
    STEEP_FLAT_ANCHOR_MIN_AREA_MM2,
    steepFlatNeedsCoverage,
    plateContactsFromStability,
} from './poseStability';
import { getRaftSettingsForModel } from '../Rafts/Crenelated/RaftState';
import { perfEndFrame, perfMark, perfMeasure, type PerfFrame } from '../PlacementLogic/Pathfinding/pathfindingPerf';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { COLUMN_MAP_CELL_MM, columnClearanceMm, getRouterStats, resetRouterStats } from '../PlacementLogicV3/SmartPlacementV3';
import {
    MAX_GAP_FILL_PASSES,
    anyTipNearRegionBounds,
    buildGapFillCandidates,
    collectSupportTips,
    computeRegionCoverage,
    coverageRadiusForRegion,
    hasSolidSurfaceBridge,
    TIP_COVERAGE_RADIUS_MM,
    TipIndex,
    withSolidSurfaceBridgeCache,
    withCoverageResultCache,
    prefetchCoverageBatch,
    REGION_COVERAGE_TARGET,
} from './coverage';
import { sizeParameters, smallIslandTipDiameterMm, presetForArea, modelSizingFactors, RESIN_DENSITY_G_PER_MM3 } from './parameterSizing';
import { computeLoadBudget, type PlacedContact } from './loadBudget';
import { forceDrivenContactCount, selectForceCoveragePoints } from './tractionCovering';
import {
    START_SUPPORT_CONSTANTS,
    assessStartSupport,
    countIslandContacts,
    markStartIslands,
    resolveStartContactWidthPolicy,
    sameLayerStartTips,
    startAssessmentCoverageQuery,
    startDirectAssessmentTips,
    startFootprintAreaMm2,
    startRecipeForArea,
} from './startIslands';
import {
    PlacedTipSpatialIndex,
    canSupersedeOverhangLeaf,
    isKnotReferenced,
    registerEntityTips,
    removeLeafAndUnusedKnot,
    seedTipIndexFromSupportState,
    unregisterEntityTips,
    type PlacedTipEntry,
} from './placedTipSpatialIndex';
import {
    collectContinuousAndKnottedCandidates,
    isKnotReferencedInDraft,
    leafConeCrossesSupports,
    rehostLongLeavesToCloserHosts,
    resolveCrossOrphansUncapped,
} from './leafConsolidation';
import type { ModelSizingContext } from './parameterSizing';
import { getSettings, withScopedGridSettings, withScopedTipConePolicy } from '../Settings/state';
import { decodeSupportSettingsHex, encodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import { memberDepartureAngleFromVerticalDeg } from '../PlacementLogic/smartPlacementSearchUtils';

/**
 * Steepest lean from vertical a contact's rendered cone may take. Past this the
 * cone lies within 15° of flat: it pushes the model sideways rather than holding
 * it up, and it reads as a near-horizontal whisker off the model.
 */
import {
    coneKeepsContactHighest,
    isRenderedConeSideWall,
    isSideWallContact,
    maxConeBodyDiameterForContact,
    MAX_SIDE_WALL_CONTACT_LEAN_DEG,
    resolveConeAxisPolicy,
} from '../PlacementLogic/ConeAxisPolicy';
import { DEFAULT_GRID_MIN_BRANCH_ANGLE_DEG } from '../Settings/defaults';
import { cloneSupportState, getSnapshot, setSnapshot } from '../state';
import {
    applyPlacementDelta,
    buildDraftSnapshotDto,
    createNativePlacementSession,
    destroyNativePlacementSession,
    isNativePlacementSessionAvailable,
    nativeFanPlaceBatch,
    nativeRootMerge,
    resolveNativeSurfaceNormalsBatch,
    syncNativePlacementDraft,
    type PlacementSessionFanPlaceJob,
    type PlacementSessionFanPlaceResult,
    type PlacementSessionHandle,
    type PlacementSessionSettings,
    type ResolveNormalQueryDto,
} from './nativePlacementSession';
import { getNativeRunDiagnostics } from './nativeDiagnostics';
import { createOwnedDraft, draftAddEntity, draftAdditionsSince, draftAddPrimitive, draftCommitSupport, draftMutationsSince, draftRemoveEntity, draftRemovePrimitive, draftReplaceEntity, draftVersion, bumpDraftVersion, isDraftCacheSafe, isOwnedDraft, sealOwnedDraft, type DraftAdditiveMutation, type DraftMutationLogEntry } from './supportDraft';
import type { DetectedIsland, SubVolumeBranch } from '../../volumeAnalysis/Islands/types';
import { detectSlenderSubVolumes } from './slenderSubVolume';
import {
    computeSlenderCantileverQuota,
    isSheetCrossSection,
    visitCausalSlenderStabilizerRungs,
} from './slenderStabilizer';
import { buildStick } from '../SupportTypes/Stick/stickBuilder';
import { buildTrunkData, buildTrunkDataFromPlacement } from '../SupportTypes/Trunk/trunkBuilder';
import { getFinalSocketPosition, getSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import { recomputeContactConeForMovedDisk } from '../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { calculateDiskThickness } from '../SupportPrimitives/ContactDisk/contactDiskUtils';
import {
    synthesizeTreeClusters,
    findOffsetSilhouetteRoute,
    TWO_LEVEL_BRANCH_REACH_MM,
    MAX_UNBRACED_BRANCH_SPAN_MM,
    maxEulerBucklingSpanMm,
    maxStableAngleForSpanDeg,
    trunkHasUnstableDiagonal,
    type TreeSynthesisGridConfig,
} from './treeSynthesis';
import {
    isCavityBakedInMesh,
    optimizeContactsByTraction,
    type RepresentativeLayerProfile,
    type TractionOptimizationStats,
} from './tractionOptimization';
import {
    buildSupportGraph,
    computeCuredDeadWeightN,
    computeLayerPeelForceAndCop,
    reinforceOverloadedFrameMembers,
    reinforcementDiameterCapMm,
    solveSupportFrameStress,
} from './supportGraphStress';
import {
    computeCausalComponentDeficits,
    computeForceBudgetFromGraph,
    collectForceBudgetSurfaces,
    VON_MISES_SHEAR_FACTOR,
} from './forceBudget';
import {
    DEFAULT_RESIN_TENSILE_STRENGTH_MPA,
    DEFAULT_SUPPORT_BREAK_STRENGTH_MPA,
    supportBreakStrengthMpa,
} from './greenMaterialCalibration';
import { buildCavityBridge } from '../SupportTypes/Trunk/useTrunkPlacement';
import { geometryCentroidMm } from '@/features/printing/modelResinVolume';
import { evaluateToppleRisk, ROCKING_THRESHOLD_MM, toppleRiskNeedsCoverage, type ToppleRiskReport } from './toppleRisk';
import { evaluatePrintability } from './printability';
import { planStressActions } from './stressActions';
import { getCachedRepresentativeLayers } from './frameStressState';
import { createCavityTester, crossesCavityBoundary, type CavityTester } from '../interiorSupportGeometry';
import { closestSurfaceNormal } from './closestSurfaceNormal';
import { computeForestDiameterProfile, memberDiameterOf } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { buildBranchData, prefetchBranchConePlacements, resolveBranchConePlacement, type BranchConePlacementResult } from '../SupportTypes/Branch/branchBuilder';
import type { BranchBuildInput, BranchBuildResult } from '../SupportTypes/Branch/branchBuilder';
import type { SupportSettings } from '../Settings/types';
import { buildLeafData } from '../SupportTypes/Leaf/leafBuilder';
import { buildTwig } from '../SupportTypes/Twig/twigBuilder';
import { probeAngledShortBridge, type ProbeAngledShortBridgeResult } from '../PlacementLogic/shortBridgeProbe';
import { classifyAndRouteSpikeTwig } from './spikeTwigRouter';
import { decideGridPlacement } from '../PlacementLogic/Grid/gridPlacement';
import type { GridPlacementDecision } from '../PlacementLogic/Grid/types';
import { gridNodeKeyFromXY } from '../PlacementLogic/Grid/gridMath';
import { calculateRawWorldNormal } from '../PlacementLogic/PlacementUtils';
import {
    buildLeafCapAnchor,
    computeThinWallMaxSafePenetrationMm,
    extractSphericalCapDescriptor,
    orbitLeafCapAnchorTowardKnot,
    resolvePlacementNormalAndCap,
    synthesizePlacementNormal,
    type PlacementNormalSynthesisOptions,
    type PlacementNormalSynthesisResult,
    type SphericalCapDescriptor,
} from '../PlacementLogic/PlacementNormalSynthesis';
import { getOrCreateCollisionSdf, isShaftBlocked } from '../PlacementLogic/CollisionAvoidance';
import {
    contactConeSweepOf,
    isContactConeFrustumClearOnMesh,
    isSurfaceContactValid,
    maxClearConeBodyRadiusMm,
} from '../PlacementLogic/contactConeInvariant';
import { addTargetedStressBraces, buildAutoBracedSnapshot, BRACE_CANOPY_KEEP_OUT_MM, type StressBraceRequest } from '../autoBracing/autoBrace';
import { buildKickstandData } from '../SupportTypes/Kickstand/kickstandBuilder';
import { pushSupportHistory } from '../history/supportHistory';
import { SUPPORT_AUTO_PLACE } from '../history/actionTypes';
import { getModelSourceMesh } from './meshStore';
import {
    ALREADY_SUPPORTED_RADIUS_MM,
    GRIDLESS_MERGE_RADIUS_MM,
    LEAF_FAN_RADIUS_MM,
    MIN_LEAF_FAN_RADIUS_MM,
    GRID_HOST_FAN_RADIUS_MM,
    LEAF_FAN_MAX_ANGLE_DEG,
    CONSOLIDATION_FAN_RADIUS_MM,
    CAVITY_FAN_RADIUS_MM,
    FAN_LINK_TIP_INSET_MM,
    CONSOLIDATION_BRANCH_MIN_HEIGHT_MM,
    ANCHOR_HEIGHT_THRESHOLD_MM,
    MAX_LEAF_SPAN_BEFORE_BRANCH_MM,
    MAX_LEAF_FALLBACK_SPAN_MM,
    MERGE_HOST_LOAD_WEIGHT,
    MAX_CAVITY_BRIDGE_MM,
    maxCavityBridgeMm,
    MAX_CONSOLIDATION_CONTACTS_PER_CHUNK,
    MIN_TRUNK_SPACING_MM,
} from './constants';

const LOG_PREFIX = '[AutoSupport]';

/** Up to three batched action passes, each followed by a verification solve.
 *  The first pass applies every action it can from one solve; later passes only
 *  run when the verification still reports overload. Converged models stay at
 *  two solves, a residual member gets one more thickening/brace round instead
 *  of being left over the limit. */
const MAX_STRESS_REINFORCE_PASSES = 3;
/** Stress-driven braces a single feedback pass may add. The action list is
 *  severity-ordered; a cap keeps a rocking model from being wrapped at once. */
const MAX_STRESS_BRACES_PER_PASS = 4;
/** Plate buttresses a single feedback pass may add for shafts with no host in
 *  brace reach. A kickstand is the answer for a lone tall spire: it cannot be
 *  braced to a neighbour that does not exist, and it must not be clubbed. */
const MAX_STRESS_KICKSTANDS_PER_PASS = 2;
/** Last-resort cap lift for a capped member with no brace, plate strut or
 *  model-coupled bridge. Bounded: a trunk may reach 1.6 mm only in this case;
 *  the normal structure cap stays 1.4 mm. */
const MAX_CAPPED_EXCEPTION_DIA_MM = 1.8;
/** Uncapped search radius (mm) for Phase 4 active cross repair. */
const CROSS_REHOST_RADIUS_MM = 8;
/** Overloaded leaves/branches a single feedback pass may promote. */
const MAX_STRESS_LEAF_PROMOTIONS_PER_PASS = 3;
/** Most trunk-build failures retried as wide fans after gap-fill. The retry is
 *  a rescue, not a second placement pass; a run with dozens of blocked pillars
 *  should not spend its budget here. */
const MAX_TRUNK_ERROR_RETRIES = 48;
/** Add→re-evaluate rounds for the per-support force budget after gap-fill. */
/** Contacts a single force-budget round may add, worst-utilization first. */
const MAX_FORCE_BUDGET_ADDS_PER_PASS = 32;
/** Minimum plan distance between a budget addition and an existing contact. */
const MIN_FORCE_BUDGET_ADD_SPACING_MM = 1.2;

/**
 * The steepest angle from vertical an auto member or chunk link may lean —
 * derived from the user's branch-angle rule (`grid.minBranchAngleDeg`, 60°
 * above the horizontal), the same rule the grid engine and the trunk
 * promotion path already enforce on manual branches. Auto members used to
 * ignore it (fan 45°, merge 45° rise, consolidation 75°), which is where the
 * near-level bars came from: a member at 45° from vertical carries almost
 * nothing along its axis and reads as a stray branch off the host.
 */
/** Physical self-supporting photopolymer printability ceiling when grid mode
 *  is off: every member must rise at least 45° above horizontal (≤45° from
 *  vertical), preventing sagging 75° consolidation leaves and overly shallow
 *  off-grid branches while still honoring `leafFanMaxAngleDeg` (45°). */
const OFF_GRID_MAX_MEMBER_ANGLE_FROM_VERTICAL_DEG = 45;

function memberMaxAngleFromVerticalDeg(gridEnabled: boolean = Boolean(getSettings().grid?.enabled)): number {
    if (!gridEnabled) return OFF_GRID_MAX_MEMBER_ANGLE_FROM_VERTICAL_DEG;
    const minRiseDeg = getSettings().grid?.minBranchAngleDeg ?? DEFAULT_GRID_MIN_BRANCH_ANGLE_DEG;
    return Math.max(0, Math.min(90, 90 - minRiseDeg));
}

/** True once a shaft kind is at the diameter the reinforcement pass may reach.
 *  Past it the answer is a shorter span (brace) or a plate buttress (kickstand),
 *  not a fatter pole. */
function memberAtReinforcementCap(draft: SupportState, kind: SupportTypeId, entityId: string): boolean {
    const cap = reinforcementDiameterCapMm(kind);
    if (!(cap > 0)) return false;
    const collection = draft[getSupportTypeDescriptor(kind).location.key] as unknown as
        | Record<string, { segments?: Array<{ diameter?: number }>; contactCone?: { profile?: { bodyDiameterMm?: number } } }>
        | undefined;
    const entity = collection?.[entityId];
    if (!entity) return false;
    if (entity.segments && entity.segments.length > 0) {
        return entity.segments.some((seg) => (seg.diameter ?? 0) >= cap - 1e-3);
    }
    const body = entity.contactCone?.profile?.bodyDiameterMm;
    return typeof body === 'number' && body >= cap - 1e-3;
}

/**
 * Where a BRANCH actually leaves its host, as an angle from vertical.
 *
 * The contact cone is clamped toward the surface normal, so a branch can pass
 * the knot→tip gate and still run out of the host nearly level, only bending
 * into a steep cone at the tip — measured on a speck field: every branch chord
 * read 30° while every shaft left the host at 42°. Gate the shaft, not the
 * chord.
 */
/** The angle and length of a branch's shaft leaving its host knot. */
function branchDepartureShaftExceedsStability(
    branch: Branch,
    knotPos: { x: number; y: number; z: number },
    baseMaxAngleDeg: number,
    shaftDiameterMm: number,
): boolean {
    const firstJoint = branch.segments[0]?.topJoint?.pos;
    if (!firstJoint) return false;
    const shaftLenMm = Math.hypot(
        firstJoint.x - knotPos.x,
        firstJoint.y - knotPos.y,
        firstJoint.z - knotPos.z,
    );
    const depAngleDeg = memberDepartureAngleFromVerticalDeg(knotPos, firstJoint);
    return depAngleDeg > maxStableAngleForSpanDeg(shaftLenMm, baseMaxAngleDeg, shaftDiameterMm);
}

/** The angle this branch's shaft leaves its host at. 0 when it has no joints yet. */
function branchDepartureAngleDeg(
    branch: Branch,
    knotPos: { x: number; y: number; z: number },
): number {
    const firstJoint = branch.segments[0]?.topJoint?.pos;
    if (!firstJoint) return 0;
    return memberDepartureAngleFromVerticalDeg(knotPos, firstJoint);
}

// Per-entity placement logging (Trunk/Leaf/Merge lines) is OFF by default —
// the Forest Report at the end of each run replaces the per-support spam.
// Re-enable via setAutoSupportVerboseLogging(true) for debugging.
let verboseLogging = false;

export function setAutoSupportVerboseLogging(enabled: boolean): void {
    verboseLogging = enabled;
}

function logPlacement(message: string): void {
    if (verboseLogging) console.log(LOG_PREFIX, message);
}

// ---------------------------------------------------------------------------
// Knot identity
// ---------------------------------------------------------------------------

/**
 * Allocate a knot id that is free in the draft. Auto knot ids are built from
 * candidate ids, which repeat across scans, and `draftAddPrimitive` replaces a
 * knot on collision rather than failing.
 */
function freeKnotId(draft: SupportState, baseId: string): string {
    if (!draft.knots[baseId]) return baseId;
    let n = 2;
    while (draft.knots[`${baseId}-${n}`]) n++;
    return `${baseId}-${n}`;
}


// ---------------------------------------------------------------------------
// Mesh volume helper
// ---------------------------------------------------------------------------

/**
 * Exact volume (mm³) of a closed mesh via the signed tetrahedron sum around
 * the origin. Used for physics-informed sizing — replaces the bounding-box
 * volume, which wildly overestimates non-cubic models.
 */
const meshVolumeCache = new WeakMap<THREE.Mesh, { key: string; volume: number }>();

function computeMeshVolumeMm3(mesh: THREE.Mesh): number {
    const key = meshGeometryPoseKey(mesh);
    const cached = meshVolumeCache.get(mesh);
    if (cached && cached.key === key) return cached.volume;
    const geo = mesh.geometry;
    const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos) return 0;
    mesh.updateMatrixWorld();
    const index = geo.index;
    let vol = 0;
    const addTri = (i0: number, i1: number, i2: number) => {
        const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
        const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
        const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
        vol += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    };
    if (index) {
        for (let i = 0; i < index.count; i += 3) addTri(index.getX(i), index.getX(i + 1), index.getX(i + 2));
    } else {
        for (let i = 0; i < pos.count; i += 3) addTri(i, i + 1, i + 2);
    }
    const volume = Math.abs(vol) * Math.abs(mesh.matrixWorld.determinant());
    meshVolumeCache.set(mesh, { key, volume });
    return volume;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Stamp an explicit per-point tip diameter ceiling (`maxContactDiameterMm`) onto a
 * contact cone ONLY when `tipDiameterMm !== undefined`. Uncapped cones leave
 * `maxContactDiameterMm` undefined so `syncContactConeDiameters` may raise them
 * to the 20%-of-shaft floor.
 */
function applyExplicitTipCapToCone(
    cone: ContactCone | undefined,
    tipDiameterMm: number | undefined,
): ContactCone | undefined {
    if (!cone || tipDiameterMm === undefined) return cone;
    const capped = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, tipDiameterMm);
    return {
        ...cone,
        profile: {
            ...cone.profile,
            contactDiameterMm: Math.min(cone.profile.contactDiameterMm ?? capped, capped),
            maxContactDiameterMm: capped,
        },
    };
}

/** The registry's walk entry per shaft-hosted member type. */
const SHAFT_HOSTED_MEMBER_TYPE_BY_ID: ReadonlyMap<SupportTypeId, ShaftHostedMemberType> = new Map(
    SHAFT_HOSTED_MEMBER_TYPES.map((memberType) => [memberType.typeId as SupportTypeId, memberType]),
);

/**
 * The type a member this file just built belongs to, read off the `typeId` its
 * builder stamped. A member the shaft-hosted walk does not visit is refused.
 */
function builtMemberTypeId(member: { id: string; typeId?: SupportTypeId }): ShaftHostedMemberTypeId {
    const typeId = resolveSupportTypeIdOf(member);
    const memberType = typeId ? SHAFT_HOSTED_MEMBER_TYPE_BY_ID.get(typeId) : undefined;
    if (!memberType) {
        throw new Error(`built member ${member.id} is not a shaft-hosted member type (${typeId ?? 'no typeId'})`);
    }
    return memberType.typeId;
}

/** One counter per support type, so no placement path can go uncounted. */
function emptyPlacedCounts(): Record<SupportTypeId, number> {
    const counts = {} as Record<SupportTypeId, number>;
    for (const descriptor of SUPPORT_TYPES) counts[descriptor.id] = 0;
    return counts;
}

/** A type's shafted entity, as far as host resolution reads it. */
interface HostEntity {
    id: string;
    modelId?: string;
    origin?: SupportOrigin;
    generatedBy?: string;
    /** Set for a type that owns a plate root; hostSegmentSpan reads it. */
    rootId?: string;
    segments: Segment[];
    contactCone?: { pos: Vec3; normal?: Vec3; profile?: { maxContactDiameterMm?: number } };
}

/** One host entity in the draft, with the type that owns it. */
interface HostRef {
    hostTypeId: SupportTypeId;
    hostId: string;
    entity: HostEntity;
}

/** Every host entity in the draft, in registry order. */
function collectHostEntities(draft: SupportState): HostRef[] {
    const hosts: HostRef[] = [];
    for (const descriptor of GRID_HOST_TYPES) {
        const collection = draft[descriptor.location.key] as unknown as
            Record<string, HostEntity> | undefined;
        for (const [hostId, entity] of Object.entries(collection ?? {})) {
            hosts.push({ hostTypeId: descriptor.id, hostId, entity });
        }
    }
    return hosts;
}

/** The host entity `(hostTypeId, hostId)` names, or undefined. */
function hostEntityOf(
    draft: SupportState,
    hostTypeId: SupportTypeId,
    hostId: string,
): HostEntity | undefined {
    const collection = draft[getSupportTypeDescriptor(hostTypeId).location.key] as unknown as
        Record<string, HostEntity> | undefined;
    return collection?.[hostId];
}

/** A type's own name for a log line: the declared singular, capitalised. */
function typeWord(typeId: SupportTypeId): string {
    const singular = getSupportTypeDescriptor(typeId).singular;
    return singular.charAt(0).toUpperCase() + singular.slice(1);
}

/**
 * Drop the pillar a chunk-consolidation link replaced, plus its root.
 *
 * The link was built against a draft in which the pillar still stood (it is
 * excluded from the search by id), so the removal happens here, once the build
 * has succeeded. Deleting from the owned draft keeps the collection's key order
 * for every other host, which a copy-then-delete shuffle would not.
 */
function removeConvertedHost(
    draft: SupportState,
    hostTypeId: SupportTypeId,
    hostId: string,
    rootId: string | undefined,
): SupportState {
    let next = draftRemoveEntity(draft, hostTypeId, hostId);
    if (rootId) next = draftRemovePrimitive(next, 'roots', rootId);
    return next;
}

function makeResult(
    placed: Record<SupportTypeId, number>,
    rejected: number,
    changed: boolean,
    status: AutoPlaceStatus,
): AutoPlaceResult {
    return {
        placed,
        rejectedCandidates: rejected,
        changed,
        status,
    };
}

// ---------------------------------------------------------------------------
// Normal resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the real surface normal at a candidate's tip position by
 * raycasting against the model mesh — exactly the same way manual
 * placement obtains a surface normal from a click intersection.
 *
 * Primary ray goes UPWARD from just below the tip: a support contact sits on
 * the underside of an overhang, so the first surface hit is the contact face
 * itself, whose normal (pointing away from the model interior, i.e. downward)
 * is what the support tip must align with. A downward ray from above would hit
 * the model's TOP surface first, which is the wrong face for a support.
 *
 * Falls back to a downward ray (normal flipped) for top-surface contacts, and
 * finally to the candidate's placeholder normal when the mesh is unavailable
 * or both rays miss.
 *
 * Both rays walk a small DISC of offsets before giving up (radii 0, 0.75,
 * 1.5, 2.25 mm): a punched drain hole or a gap directly above/below the tip
 * swallows the single straight ray, and the contact then resolved to the far
 * side of the wall — the interior ceiling of a cavity lost every support the
 * moment a hole was punched through it, because the upward ray escaped and
 * the downward fallback landed on the cavity floor with a flipped normal.
 */
const _surfaceSynthResult: PlacementNormalSynthesisResult = {
    normal: new THREE.Vector3(),
    regime: 'raw',
    acceptedSphereTris: 0,
};

const _surfaceCapDescriptor: SphericalCapDescriptor = {
    nMean: new THREE.Vector3(),
    thetaSpreadRad: 0,
    rimSlackRad: 0,
    thetaCapRad: 0,
    coneAngleLimitRad: Math.PI / 4,
    concavityRatio: 0,
    isConcave: false,
    capRadiusMm: 0,
    downwardTriCount: 0,
};

const LEAF_CAP_DOWNWARD_NZ_LIMIT = Math.sin(THREE.MathUtils.degToRad(5));
const DOUBLE_RAY_MISS_CLOSEST_MM = 0.75;

// Scratch objects for resolveSurfaceNormal. It runs thousands of times per
// plan; a fresh Raycaster plus two Vector3s per probe ring drove noticeable GC.
const _resolveRaycaster = new THREE.Raycaster();
const _resolveRayOrigin = new THREE.Vector3();
const _resolveRayDirection = new THREE.Vector3();
const _resolveInvMat = new THREE.Matrix4();
const _resolveTipWorld = new THREE.Vector3();
const _resolveLocalTip = new THREE.Vector3();
const _resolveWorldPt = new THREE.Vector3();
const _resolveWA = new THREE.Vector3();
const _resolveWB = new THREE.Vector3();
const _resolveWC = new THREE.Vector3();
const _resolveTriN = new THREE.Vector3();
const _resolveCpTarget = { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 };

type ResolveSurfaceBvh = {
    closestPointToPoint?: (
        point: THREE.Vector3,
        target: { point: THREE.Vector3; distance: number; faceIndex: number },
        minThreshold?: number,
        maxThreshold?: number,
    ) => { point: THREE.Vector3; distance: number; faceIndex: number } | null;
};

function bvhGeometryOf(mesh: THREE.Mesh): THREE.BufferGeometry {
    const rawGeom = (mesh.userData?.modelGeometry as THREE.BufferGeometry | undefined) ?? mesh.geometry;
    return (rawGeom as THREE.BufferGeometry & { boundsTree?: unknown })?.boundsTree
        ? rawGeom
        : mesh.geometry;
}

const surfaceNormalResolveCache = new WeakMap<THREE.Mesh, Map<string, ReturnType<typeof resolveSurfaceNormalUncached>>>();

function synthesisOptionsCacheKey(opts?: PlacementNormalSynthesisOptions): string {
    if (!opts) return '';
    const pn = opts.prevNormal;
    const pp = opts.prevPoint;
    return [
        opts.mode,
        opts.contactRadiusMm,
        pn ? `${pn.x},${pn.y},${pn.z}` : '',
        pp ? `${pp.x},${pp.y},${pp.z}` : '',
        opts.isDiskHudDrag ? 1 : 0,
        opts.maxDragStepDeg ?? '',
        opts.sampleRadiusScale ?? '',
        opts.flatThresholdDeg ?? '',
        opts.creaseThresholdDeg ?? '',
        opts.deadbandScale ?? '',
    ].join('|');
}

type ResolvedSurfaceNormal = {
    point: { x: number; y: number; z: number };
    normal: { x: number; y: number; z: number };
    rawNormal?: { x: number; y: number; z: number };
    synthesisRegime?: PlacementNormalRegime;
    hit: boolean;
    capAnchor?: LeafCapAnchor;
    faceIndex?: number;
};

function readNativeVec3(value: unknown): Vec3 | null {
    if (Array.isArray(value)) {
        const x = value[0];
        const y = value[1];
        const z = value[2];
        if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number'
            && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            return { x, y, z };
        }
        return null;
    }
    if (value && typeof value === 'object') {
        const v = value as { x?: unknown; y?: unknown; z?: unknown };
        if (typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number'
            && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)) {
            return { x: v.x, y: v.y, z: v.z };
        }
    }
    return null;
}

function prefetchSurfaceNormalsForTips(
    mesh: THREE.Mesh | undefined,
    autoSettings: Partial<AutoSupportSettings> | undefined,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    synthesisOptions?: PlacementNormalSynthesisOptions,
    capOptions?: { extractCap?: boolean; leafRimSlackDeg?: number; anchorAtRadiusZero?: boolean },
): void {
    if (!mesh || tips.length < 8 || synthesisOptions?.prevNormal || synthesisOptions?.prevPoint) {
        return;
    }
    if (!isNativePlacementSessionAvailable(mesh)) return;
    const band = activeSizingBand(autoSettings);
    const mode = synthesisOptions?.mode ?? 'raw';
    const contactRadiusMm = synthesisOptions?.contactRadiusMm ?? (band.tipContactDiameterMm * 0.5);
    const meshKey = meshGeometryPoseKey(mesh);
    const synthKey = synthesisOptionsCacheKey(synthesisOptions);
    const extractCap = capOptions?.extractCap === true;
    const leafRimSlackDeg = capOptions?.leafRimSlackDeg ?? 0;
    const anchorAtRadiusZero = capOptions?.anchorAtRadiusZero === true;
    const suffix = `${synthKey}|${extractCap ? 1 : 0}|${capOptions?.leafRimSlackDeg ?? ''}|${anchorAtRadiusZero ? 1 : 0}`;
    let bucket = surfaceNormalResolveCache.get(mesh);
    const uncachedKeys: string[] = [];
    const seenKeys = new Set<string>();
    const queries: ResolveNormalQueryDto[] = [];
    for (let i = 0; i < tips.length; i++) {
        const tip = tips[i];
        const key = `${meshKey}|${tip.x}|${tip.y}|${tip.z}|${suffix}`;
        if (seenKeys.has(key) || bucket?.has(key)) continue;
        seenKeys.add(key);
        uncachedKeys.push(key);
        queries.push({
            target: [tip.x, tip.y, tip.z],
            normalSynthesisMode: mode,
            contactRadiusMm,
            extractCap,
            leafRimSlackDeg,
            anchorAtRadiusZero,
        });
    }
    if (queries.length < 8) return;
    const appSettings = getSettings();
    const devTools = appSettings.devTools;
    const results = resolveNativeSurfaceNormalsBatch(
        mesh,
        {
            shaftDiameterMm: band.shaftDiameterMm,
            tipContactDiameterMm: band.tipContactDiameterMm,
            tipBodyDiameterMm: appSettings.tip.bodyDiameterMm,
            tipLengthMm: band.tipLengthMm,
            tipPenetrationMm: band.tipPenetrationMm,
            rootsDiameterMm: band.rootDiameterMm,
            rootsDiskHeightMm: band.rootDiskHeightMm,
            rootsConeHeightMm: band.rootConeHeightMm,
            tipConeAngleMode: appSettings.tip.coneAngleMode ?? 'normal',
            tipAdaptiveConeAngleOffsetDeg: appSettings.tip.adaptiveConeAngleOffsetDeg ?? 30,
            memberHostShaftRatio: autoSettings?.memberHostShaftRatio ?? 1,
            normalSynthesisMode: mode,
            leafCapOrbit: extractCap,
            leafRimSlackDeg,
            edgeSafeguards: true,
            gridEnabled: Boolean(appSettings.grid?.enabled),
            gridMinBranchAngleDeg: appSettings.grid?.minBranchAngleDeg ?? DEFAULT_GRID_MIN_BRANCH_ANGLE_DEG,
            maxMemberAngleFromVerticalDeg: memberMaxAngleFromVerticalDeg(false),
            normalSampleRadiusScale: devTools?.normalSampleRadiusScale ?? null,
            normalFlatThresholdDeg: devTools?.normalFlatThresholdDeg ?? null,
            normalCreaseThresholdDeg: devTools?.normalCreaseThresholdDeg ?? null,
            normalDeadbandScale: devTools?.normalDeadbandScale ?? null,
            blockedTriangleIndices: [],
        },
        queries,
    );
    if (!results || results.length !== uncachedKeys.length) return;
    if (!bucket || bucket.size + results.length >= 16384) {
        bucket = new Map();
        surfaceNormalResolveCache.set(mesh, bucket);
    }
    for (let i = 0; i < results.length; i++) {
        const r = results[i];
        const point = readNativeVec3(r.point);
        const normal = readNativeVec3(r.normal);
        if (!point || !normal) continue;
        const rawNormal = r.rawNormal !== undefined ? readNativeVec3(r.rawNormal) : null;
        let capAnchor: LeafCapAnchor | undefined;
        if (r.capAnchor) {
            const nMean = readNativeVec3(r.capAnchor.nMean);
            const baseNormal = readNativeVec3(r.capAnchor.baseNormal);
            const tipPos = readNativeVec3(r.capAnchor.tipPos);
            if (
                nMean
                && baseNormal
                && tipPos
                && Number.isFinite(r.capAnchor.thetaSpreadRad)
                && Number.isFinite(r.capAnchor.rimSlackRad)
                && Number.isFinite(r.capAnchor.thetaCapRad)
                && Number.isFinite(r.capAnchor.coneAngleLimitRad)
                && Number.isFinite(r.capAnchor.downwardTriCount)
            ) {
                capAnchor = {
                    nMean,
                    baseNormal,
                    thetaSpreadRad: r.capAnchor.thetaSpreadRad,
                    rimSlackRad: r.capAnchor.rimSlackRad,
                    thetaCapRad: r.capAnchor.thetaCapRad,
                    coneAngleLimitRad: r.capAnchor.coneAngleLimitRad,
                    isConcave: r.capAnchor.isConcave,
                    downwardTriCount: r.capAnchor.downwardTriCount,
                    tipPos,
                };
            }
        }
        const entry: ResolvedSurfaceNormal = {
            point,
            normal,
            hit: r.hit,
            ...(rawNormal ? { rawNormal } : {}),
            ...(r.synthesisRegime ? { synthesisRegime: r.synthesisRegime as PlacementNormalRegime } : {}),
            ...(capAnchor ? { capAnchor } : {}),
            ...(r.faceIndex !== undefined ? { faceIndex: r.faceIndex } : {}),
        };
        bucket.set(uncachedKeys[i], entry);
    }
}

function resolveSurfaceNormal(
    tipPos: CandidatePoint['tipPos'],
    mesh: THREE.Mesh | undefined,
    synthesisOptions?: PlacementNormalSynthesisOptions,
    capOptions?: { extractCap?: boolean; leafRimSlackDeg?: number; anchorAtRadiusZero?: boolean },
): ResolvedSurfaceNormal {
    if (!mesh) return resolveSurfaceNormalUncached(tipPos, mesh, synthesisOptions, capOptions);
    const key = [
        meshGeometryPoseKey(mesh),
        tipPos.x, tipPos.y, tipPos.z,
        synthesisOptionsCacheKey(synthesisOptions),
        capOptions?.extractCap ? 1 : 0,
        capOptions?.leafRimSlackDeg ?? '',
        capOptions?.anchorAtRadiusZero ? 1 : 0,
    ].join('|');
    let bucket = surfaceNormalResolveCache.get(mesh);
    const cached = bucket?.get(key);
    if (cached) return cached;
    const result = resolveSurfaceNormalUncached(tipPos, mesh, synthesisOptions, capOptions);
    if (!bucket || bucket.size >= 16384) {
        bucket = new Map();
        surfaceNormalResolveCache.set(mesh, bucket);
    }
    bucket.set(key, result);
    return result;
}

function resolveSurfaceNormalUncached(
    tipPos: CandidatePoint['tipPos'],
    mesh: THREE.Mesh | undefined,
    synthesisOptions?: PlacementNormalSynthesisOptions,
    capOptions?: { extractCap?: boolean; leafRimSlackDeg?: number; anchorAtRadiusZero?: boolean },
): ResolvedSurfaceNormal {
    if (!mesh) {
        return { point: tipPos, normal: { x: 0, y: 0, z: -1 }, hit: false };
    }

    const anchorAtRadiusZero = capOptions?.anchorAtRadiusZero === true;
    // A contact never sits BELOW its own candidate: a hit further down than
    // this came through a hole or gap, not from the surface being supported.
    const SAME_SIDE_TOLERANCE_MM = 0.5;
    const maxUpZ = tipPos.z + (anchorAtRadiusZero ? 0.25 : 1.50);

    /**
     * Cast `direction` from the tip's height (±2 mm) at tight sub-tip offsets first,
     * falling back to wider radii with bounded upward drift only when needed.
     */
    const castFromDisc = (directionZ: 1 | -1): { hit: THREE.Intersection; radiusMm: number } | null => {
        const seedZ = directionZ === 1 ? tipPos.z - 2 : tipPos.z + 2;
        const maxZ = directionZ === 1
            ? maxUpZ
            : (anchorAtRadiusZero ? tipPos.z + 0.25 : Number.POSITIVE_INFINITY);
        const probeRing = (
            radii: readonly number[],
            accept: (hz: number) => boolean,
        ): { hit: THREE.Intersection; radiusMm: number } | null => {
            for (const radiusMm of radii) {
                const steps = radiusMm === 0 ? 1 : 8;
                for (let i = 0; i < steps; i++) {
                    const angle = (i / steps) * Math.PI * 2;
                    _resolveRayOrigin.set(
                        tipPos.x + Math.cos(angle) * radiusMm,
                        tipPos.y + Math.sin(angle) * radiusMm,
                        seedZ,
                    );
                    _resolveRayDirection.set(0, 0, directionZ);
                    _resolveRaycaster.set(_resolveRayOrigin, _resolveRayDirection);
                    let bestHit: THREE.Intersection | null = null;
                    let bestDz = Infinity;
                    let bestNz = directionZ === 1 ? Infinity : -Infinity;
                    for (const h of _resolveRaycaster.intersectObject(mesh, false)) {
                        if (!accept(h.point.z)) continue;
                        const nz = calculateRawWorldNormal(h).z;
                        if (directionZ === 1 ? nz > 0.05 : nz < -0.05) continue;
                        const dz = Math.abs(h.point.z - tipPos.z);
                        const betterZ = dz < bestDz - 1e-4;
                        const tieBetterNormal = Math.abs(dz - bestDz) <= 1e-4
                            && (directionZ === 1 ? nz < bestNz : nz > bestNz);
                        if (!bestHit || betterZ || tieBetterNormal) {
                            bestHit = h;
                            bestDz = dz;
                            bestNz = nz;
                        }
                    }
                    if (bestHit) return { hit: bestHit, radiusMm };
                }
            }
            return null;
        };
        if (anchorAtRadiusZero) {
            return probeRing([0, 0.03], (hz) => hz >= tipPos.z - SAME_SIDE_TOLERANCE_MM && hz <= maxZ);
        }
        return (
            probeRing([0, 0.05, 0.12, 0.25], (hz) => hz >= tipPos.z - SAME_SIDE_TOLERANCE_MM && Math.abs(hz - tipPos.z) <= 0.35)
            ?? probeRing([0, 0.05, 0.12, 0.25], (hz) => hz >= tipPos.z - SAME_SIDE_TOLERANCE_MM && hz <= maxZ)
            ?? probeRing([0.75, 1.5, 2.25], (hz) => hz >= tipPos.z - SAME_SIDE_TOLERANCE_MM && hz <= maxZ)
        );
    };

    const resolveAtHit = (
        pointWorld: THREE.Vector3,
        raw: { x: number; y: number; z: number },
    ): { normal: { x: number; y: number; z: number }; synthesisRegime: PlacementNormalRegime; capAnchor?: LeafCapAnchor } => {
        let normal = raw;
        let synthesisRegime: PlacementNormalRegime = 'raw';
        let capAnchor: LeafCapAnchor | undefined;
        if (capOptions?.extractCap) {
            const { synthesis, cap } = resolvePlacementNormalAndCap(
                mesh,
                pointWorld,
                raw,
                {
                    ...(synthesisOptions ?? { mode: 'raw', contactRadiusMm: 0.14 }),
                    leafRimSlackDeg: capOptions.leafRimSlackDeg ?? 0,
                },
                _surfaceSynthResult,
                _surfaceCapDescriptor,
            );
            normal = { x: synthesis.normal.x, y: synthesis.normal.y, z: synthesis.normal.z };
            synthesisRegime = synthesis.regime;
            if (cap.downwardTriCount > 0) {
                capAnchor = buildLeafCapAnchor(pointWorld, cap, normal);
            }
        } else if (synthesisOptions && synthesisOptions.mode !== 'raw') {
            const synth = synthesizePlacementNormal(mesh, pointWorld, raw, synthesisOptions, _surfaceSynthResult);
            normal = { x: synth.normal.x, y: synth.normal.y, z: synth.normal.z };
            synthesisRegime = synth.regime;
        }
        return { normal, synthesisRegime, capAnchor };
    };

    // Primary: upward ray from just below the tip (underside contact).
    const upHitResult = castFromDisc(1);
    if (upHitResult) {
        const { hit: upHit, radiusMm: hitRadiusMm } = upHitResult;
        const raw = calculateRawWorldNormal(upHit);
        const { normal, synthesisRegime, capAnchor } = resolveAtHit(upHit.point, raw);
        let anchorZ = upHit.point.z;
        if (anchorAtRadiusZero && hitRadiusMm > 0 && upHit.point.z > tipPos.z + 0.02) {
            const geom = bvhGeometryOf(mesh);
            const bvh = (geom as THREE.BufferGeometry & { boundsTree?: ResolveSurfaceBvh })?.boundsTree;
            const det = mesh.matrixWorld.determinant();
            if (bvh && typeof bvh.closestPointToPoint === 'function' && Number.isFinite(det) && Math.abs(det) >= 1e-18) {
                _resolveTipWorld.set(tipPos.x, tipPos.y, tipPos.z);
                _resolveInvMat.copy(mesh.matrixWorld).invert();
                _resolveLocalTip.copy(_resolveTipWorld).applyMatrix4(_resolveInvMat);
                _resolveCpTarget.point.set(0, 0, 0);
                _resolveCpTarget.distance = Infinity;
                _resolveCpTarget.faceIndex = -1;
                const cpHit = bvh.closestPointToPoint(_resolveLocalTip, _resolveCpTarget);
                if (
                    cpHit
                    && _resolveWorldPt.copy(cpHit.point).applyMatrix4(mesh.matrixWorld)
                        .distanceTo(_resolveTipWorld) <= 0.035
                ) {
                    anchorZ = tipPos.z;
                }
            }
        }
        return {
            point: anchorAtRadiusZero
                ? { x: tipPos.x, y: tipPos.y, z: anchorZ }
                : { x: upHit.point.x, y: upHit.point.y, z: upHit.point.z },
            normal,
            rawNormal: raw,
            synthesisRegime,
            hit: true,
            ...(capAnchor ? { capAnchor } : {}),
            ...(upHit.faceIndex != null ? { faceIndex: upHit.faceIndex } : {}),
        };
    }

    // Fallback: downward ray from above (top-surface contact), normal flipped
    // only for steep/side faces (raw.z <= 0.10); upward top skins (raw.z > 0.10)
    // are rejected unconditionally so supports never negate through solid fins.
    const downHitResult = castFromDisc(-1);
    if (downHitResult) {
        const { hit: downHit } = downHitResult;
        const raw = calculateRawWorldNormal(downHit);
        if (raw.z <= 0.10) {
            // Synthesize on the outward normal BEFORE negating inward.
            const synth = (synthesisOptions && synthesisOptions.mode !== 'raw')
                ? synthesizePlacementNormal(mesh, downHit.point, raw, synthesisOptions, _surfaceSynthResult)
                : null;
            const outward = synth ? synth.normal : raw;
            return {
                point: anchorAtRadiusZero
                    ? { x: tipPos.x, y: tipPos.y, z: downHit.point.z }
                    : { x: downHit.point.x, y: downHit.point.y, z: downHit.point.z },
                normal: { x: -outward.x, y: -outward.y, z: -outward.z },
                rawNormal: { x: -raw.x, y: -raw.y, z: -raw.z },
                synthesisRegime: synth ? synth.regime : 'raw',
                hit: true,
                capAnchor: undefined,
                ...(downHit.faceIndex != null ? { faceIndex: downHit.faceIndex } : {}),
            };
        }
    }

    // Double-ray miss fallback: bounded BVH closestPointToPoint (<= 0.75 mm)
    // accepting only downward/side-wall triangles (n_tri.z <= sin(5 deg)).
    const cpGeom = bvhGeometryOf(mesh);
    const cpBvh = (cpGeom as THREE.BufferGeometry & { boundsTree?: ResolveSurfaceBvh })?.boundsTree;
    const det = mesh.matrixWorld.determinant();
    if (
        cpBvh
        && typeof cpBvh.closestPointToPoint === 'function'
        && Number.isFinite(det)
        && Math.abs(det) >= 1e-18
    ) {
        const posAttr = cpGeom.getAttribute('position');
        const idxAttr = cpGeom.getIndex();
        if (posAttr && posAttr.count > 0) {
            _resolveInvMat.copy(mesh.matrixWorld).invert();
            const e = _resolveInvMat.elements;
            const invScaleBound = Math.hypot(e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]);
            if (Number.isFinite(invScaleBound) && invScaleBound > 0) {
                _resolveTipWorld.set(tipPos.x, tipPos.y, tipPos.z);
                _resolveLocalTip.copy(_resolveTipWorld).applyMatrix4(_resolveInvMat);
                _resolveCpTarget.point.set(0, 0, 0);
                _resolveCpTarget.distance = Infinity;
                _resolveCpTarget.faceIndex = -1;
                const cpHit = cpBvh.closestPointToPoint(
                    _resolveLocalTip,
                    _resolveCpTarget,
                    0,
                    DOUBLE_RAY_MISS_CLOSEST_MM * invScaleBound,
                );
                if (cpHit && cpHit.faceIndex >= 0) {
                    const fi = cpHit.faceIndex;
                    const i0 = idxAttr ? idxAttr.getX(fi * 3) : fi * 3;
                    const i1 = idxAttr ? idxAttr.getX(fi * 3 + 1) : fi * 3 + 1;
                    const i2 = idxAttr ? idxAttr.getX(fi * 3 + 2) : fi * 3 + 2;
                    if (i2 < posAttr.count) {
                        _resolveWA.fromBufferAttribute(posAttr, i0).applyMatrix4(mesh.matrixWorld);
                        _resolveWB.fromBufferAttribute(posAttr, i1).applyMatrix4(mesh.matrixWorld);
                        _resolveWC.fromBufferAttribute(posAttr, i2).applyMatrix4(mesh.matrixWorld);
                        _resolveTriN.crossVectors(_resolveWB.sub(_resolveWA), _resolveWC.sub(_resolveWA));
                        const lenSq = _resolveTriN.lengthSq();
                        if (Number.isFinite(lenSq) && lenSq > 1e-24) {
                            _resolveTriN.multiplyScalar((det < 0 ? -1 : 1) / Math.sqrt(lenSq));
                            _resolveWorldPt.copy(cpHit.point).applyMatrix4(mesh.matrixWorld);
                            const worldDist = _resolveWorldPt.distanceTo(_resolveTipWorld);
                            if (worldDist <= DOUBLE_RAY_MISS_CLOSEST_MM && _resolveTriN.z <= LEAF_CAP_DOWNWARD_NZ_LIMIT) {
                                const raw = { x: _resolveTriN.x, y: _resolveTriN.y, z: _resolveTriN.z };
                                const { normal, synthesisRegime, capAnchor } = resolveAtHit(_resolveWorldPt, raw);
                                return {
                                    point: anchorAtRadiusZero && worldDist <= 0.035
                                        ? { x: tipPos.x, y: tipPos.y, z: tipPos.z }
                                        : { x: _resolveWorldPt.x, y: _resolveWorldPt.y, z: _resolveWorldPt.z },
                                    normal,
                                    rawNormal: raw,
                                    synthesisRegime,
                                    hit: true,
                                    ...(capAnchor ? { capAnchor } : {}),
                                    faceIndex: fi,
                                };
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback: keep the existing normal. `hit` says so, so callers can reject
    // interior points via SDF or widen disc search as appropriate.
    return { point: tipPos, normal: { x: 0, y: 0, z: -1 }, hit: false };
}

function isDiscreteIslandHit(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    xyRadiusMm = 0.29,
    zTolMm = 0.10,
    tipIndex?: TipIndex,
): boolean {
    const r2 = xyRadiusMm * xyRadiusMm;
    const hitPoint = (px: number, py: number, pz: number): boolean => {
        if (tipIndex) {
            let hit = false;
            tipIndex.forEachNear(px, py, (tip) => {
                if (Math.abs(tip.z - pz) > zTolMm) return false;
                const dx = tip.x - px;
                const dy = tip.y - py;
                if (dx * dx + dy * dy <= r2) {
                    hit = true;
                    return true;
                }
                return false;
            });
            return hit;
        }
        for (const tip of tips) {
            if (Math.abs(tip.z - pz) > zTolMm) continue;
            const dx = tip.x - px;
            const dy = tip.y - py;
            if (dx * dx + dy * dy <= r2) return true;
        }
        return false;
    };
    if (hitPoint(island.contact.x, island.contact.y, island.contact.z)) return true;
    if (island.subApexes) {
        for (const ap of island.subApexes) {
            if (hitPoint(ap.x, ap.y, ap.z)) return true;
        }
    }
    const fp = island.contactVoxels;
    if (fp && fp.count > 0) {
        const stride = fp.count > 200 ? Math.floor(fp.count / 100) : 1;
        for (let i = 0; i < fp.count; i += stride) {
            const vz = footprintZ(fp, i) ?? island.contact.z;
            if (hitPoint(footprintX(fp, i), footprintY(fp, i), vz)) return true;
        }
    }
    return false;
}

// ---------------------------------------------------------------------------
// Already-supported filter
// ---------------------------------------------------------------------------

/**
 * Where every support currently touches the model.
 *
 * Both callers -- "is this candidate already supported" and "how much of this
 * island is covered" -- want the same answer, and each collected it from four
 * types by hand: trunk, branch, leaf, anchor. Twig and stick declare contacts
 * too, so a point held by one of those read as unsupported.
 */
export function collectContactPositions(
    snapshot: SupportState,
    modelId?: string,
    options?: { excludeEntityIds?: ReadonlySet<string>; includeNonBridgingTwigs?: boolean },
): Array<{ x: number; y: number; z: number }> {
    const positions: Array<{ x: number; y: number; z: number }> = [];
    const excludeIds = options?.excludeEntityIds;
    const includeNonBridgingTwigs = options?.includeNonBridgingTwigs === true;

    for (const descriptor of SUPPORT_TYPES) {
        const collection = snapshot[descriptor.location.key] as unknown as Record<string, Record<string, unknown>>;
        for (const entity of Object.values(collection ?? {})) {
            if (modelId !== undefined && entity.modelId !== modelId) continue;
            if (excludeIds && typeof entity.id === 'string' && excludeIds.has(entity.id)) continue;
            if (!includeNonBridgingTwigs && descriptor.id === 'twig' && (entity.origin === 'spike' || entity.origin === 'stabilizer')) {
                continue;
            }
            for (const contact of contactEndpointsFor(descriptor.id)) {
                const pos = (entity[contact.field] as { pos?: { x: number; y: number; z: number } } | undefined)?.pos;
                if (pos) positions.push(pos);
            }
        }
    }

    return positions;
}

/**
 * Remove candidates whose tip position is already covered by an existing
 * support contact. Prevents stacking duplicate supports on repeated runs.
 */
export function filterAlreadySupported(
    candidates: CandidatePoint[],
    draft: SupportState,
    modelId?: string,
    mesh?: THREE.Mesh,
): CandidatePoint[] {
    const snapshot = draft;
    const existingTips: Array<{ x: number; y: number; z: number }> = [];

    existingTips.push(...collectContactPositions(snapshot, modelId));

    if (existingTips.length === 0) return candidates;

    // The 3 mm coverage cutoff only reaches tips in the candidate's own cell
    // or the eight neighbors at 6 mm cells. Bucket once so dense forests do
    // not rescan every tip for every candidate.
    const cellMm = ALREADY_SUPPORTED_RADIUS_MM * 2;
    const buckets = new Map<string, Array<{ x: number; y: number; z: number }>>();
    for (const tip of existingTips) {
        const key = `${Math.floor(tip.x / cellMm)},${Math.floor(tip.y / cellMm)}`;
        const bucket = buckets.get(key);
        if (bucket) bucket.push(tip);
        else buckets.set(key, [tip]);
    }

    const r2 = ALREADY_SUPPORTED_RADIUS_MM * ALREADY_SUPPORTED_RADIUS_MM;
    return candidates.filter(c => {
        const cx = Math.floor(c.tipPos.x / cellMm);
        const cy = Math.floor(c.tipPos.y / cellMm);
        for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
                const bucket = buckets.get(`${cx + ox},${cy + oy}`);
                if (!bucket) continue;
                for (const tip of bucket) {
                    const dx = c.tipPos.x - tip.x;
                    const dy = c.tipPos.y - tip.y;
                    const dz = c.tipPos.z - tip.z;
                    const d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 <= r2) {
                        if (!mesh) return false;
                        if (tip.z > c.tipPos.z + 0.25) continue;
                        if (d2 <= 0.25 * 0.25) return false;
                        if (hasSolidSurfaceBridge(mesh, c.tipPos, tip)) {
                            return false;
                        }
                    }
                }
            }
        }
        return true;
    });
}

// ---------------------------------------------------------------------------
// Nearby-trunk merge (works even without grid mode)
// ---------------------------------------------------------------------------

export interface MergeHost {
    /** The type whose entity hosts the merge. */
    hostTypeId: SupportTypeId;
    hostId: string;
    tipPos: { x: number; y: number; z: number };
}

// ---------------------------------------------------------------------------
// Leaf cone triangle collision
// ---------------------------------------------------------------------------

/** True when any model contact endpoint of a built entity lands on a painted blocker face. */
function entityHasBlockedContact(
    modelId: string,
    mesh: THREE.Mesh | undefined,
    kind: SupportTypeId,
    entity: unknown,
): boolean {
    if (getSupportBlockedCount(modelId) === 0) return false;
    if (!mesh) return true;
    const record = entity as Record<string, { pos?: Vec3 } | undefined>;
    for (const { field } of contactEndpointsFor(kind)) {
        const pos = record[field]?.pos;
        if (pos && isSupportBlockedContactPoint(modelId, mesh, pos.x, pos.y, pos.z)) return true;
    }
    return false;
}

const _leafRaycaster = new THREE.Raycaster();
// `contactConeCollides` only needs whether the nearest hit precedes the tip,
// so let the BVH stop at the first triangle it finds on each ray.
(_leafRaycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
const _leafRayDir = new THREE.Vector3();
const _leafRayOrigin = new THREE.Vector3();
const _leafRayEnd = new THREE.Vector3();
const _leafLocalRay = new THREE.Ray();
const _leafInvMatrixCache = new WeakMap<
    THREE.Mesh,
    { elements: Float64Array; invMatrix: THREE.Matrix4 }
>();
const LEAF_CONE_RAY_OFFSETS = [0, 0.25, -0.25] as const;

function getCachedLeafInvMatrix(mesh: THREE.Mesh): THREE.Matrix4 {
    mesh.updateMatrixWorld();
    const mw = mesh.matrixWorld.elements;
    const cached = _leafInvMatrixCache.get(mesh);
    if (cached) {
        let same = true;
        for (let i = 0; i < 16; i += 1) {
            if (cached.elements[i] !== mw[i]) {
                same = false;
                break;
            }
        }
        if (same) return cached.invMatrix;
        cached.elements.set(mw);
        cached.invMatrix.copy(mesh.matrixWorld).invert();
        return cached.invMatrix;
    }
    const elements = Float64Array.from(mw);
    const invMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
    _leafInvMatrixCache.set(mesh, { elements, invMatrix });
    return invMatrix;
}

/** Check whether a leaf cone from `knotPos` to `cone` intersects the model.
 *  A built cone (one carrying its profile) is checked as its exact frustum,
 *  disk-offset start to the knot, on the SDF. Otherwise — or when the mesh
 *  has no BVH/SDF — raycasts from the knot toward a point just before the tip
 *  (offset inward along the surface normal), excluding the tip contact itself,
 *  and returns true if a ray hits a model triangle before reaching it. */
function contactConeCollides(
    knotPos: { x: number; y: number; z: number },
    cone: {
        pos: { x: number; y: number; z: number };
        surfaceNormal?: { x: number; y: number; z: number };
        normal: { x: number; y: number; z: number };
        profile?: ContactCone['profile'];
        diskLengthOverride?: number;
    },
    mesh: THREE.Mesh,
): boolean {
    if (cone.profile) {
        const clear = isContactConeFrustumClearOnMesh({ ...cone, profile: cone.profile }, mesh, knotPos);
        if (clear !== null) return !clear;
    }
    // Ray from knot toward tip. The tip is ON the surface — the first
    // hit should be the tip surface at ~totalDist.  If the first hit
    // is significantly closer, there's geometry between shaft and tip.
    const dx = cone.pos.x - knotPos.x;
    const dy = cone.pos.y - knotPos.y;
    const dz = cone.pos.z - knotPos.z;
    const totalDist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const maxHitDist = totalDist - 0.5;
    if (totalDist < 0.01 || maxHitDist <= 0) return false;
    const invTotal = 1 / totalDist;
    const dirX = dx * invTotal;
    const dirY = dy * invTotal;
    const dirZ = dz * invTotal;

    // Exact 1-Lipschitz sphere-trace against the native SDF grid: if the whole
    // [0, maxHitDist] span stays farther than 0.25mm from every triangle, none
    // of the 3 offset rays can hit before `totalDist - 0.5`.
    if (hasWarmSDFCache(mesh)) {
        const sdf = getOrCreateSDFCache(mesh);
        sdf.refreshMatrix();
        if (sdf.hasNativeDistanceGrid()) {
            const clearance = 0.25 + 1e-4;
            let t = 0;
            let steps = 0;
            while (steps < 32) {
                const lb = sdf.nativeUnsignedDistanceLowerBound(
                    knotPos.x + dirX * t,
                    knotPos.y + dirY * t,
                    knotPos.z + dirZ * t,
                );
                if (!(lb > clearance)) break;
                const step = lb - clearance;
                if (t + step >= maxHitDist) return false;
                t += step;
                steps += 1;
            }
        }
    }

    const dir = _leafRayDir.set(dirX, dirY, dirZ);

    // Cast two offset rays to account for cone thickness (~0.25mm).
    const n = cone.surfaceNormal ?? cone.normal;
    const perpX = dirY * n.z - dirZ * n.y;
    const perpY = dirZ * n.x - dirX * n.z;
    const perpZ = dirX * n.y - dirY * n.x;
    const perpLen = Math.sqrt(perpX * perpX + perpY * perpY + perpZ * perpZ);
    const offsetCount = perpLen > 0.001 ? LEAF_CONE_RAY_OFFSETS.length : 1;
    const bvh = (mesh.geometry as THREE.BufferGeometry & {
        boundsTree?: { raycastFirst?: (ray: THREE.Ray, side: THREE.Side) => { distance: number } | null };
    }).boundsTree;
    const canUseDirectBvh = Boolean(bvh?.raycastFirst && !Array.isArray(mesh.material));
    const invMatrix = canUseDirectBvh ? getCachedLeafInvMatrix(mesh) : null;
    const raySide: THREE.Side = canUseDirectBvh
        ? ((mesh.material as THREE.Material | undefined)?.side ?? THREE.FrontSide)
        : THREE.FrontSide;
    for (let oi = 0; oi < offsetCount; oi++) {
        const off = LEAF_CONE_RAY_OFFSETS[oi];
        const sx = perpLen > 0.001 ? knotPos.x + (perpX / perpLen) * off : knotPos.x;
        const sy = perpLen > 0.001 ? knotPos.y + (perpY / perpLen) * off : knotPos.y;
        const sz = perpLen > 0.001 ? knotPos.z + (perpZ / perpLen) * off : knotPos.z;
        if (canUseDirectBvh && invMatrix && bvh?.raycastFirst) {
            _leafRayOrigin.set(sx, sy, sz);
            _leafRayEnd.set(sx + dirX * maxHitDist, sy + dirY * maxHitDist, sz + dirZ * maxHitDist);
            _leafLocalRay.origin.copy(_leafRayOrigin).applyMatrix4(invMatrix);
            _leafRayEnd.applyMatrix4(invMatrix);
            _leafLocalRay.direction.subVectors(_leafRayEnd, _leafLocalRay.origin);
            const localLen = _leafLocalRay.direction.length();
            if (localLen > 1e-12) {
                _leafLocalRay.direction.divideScalar(localLen);
                const hit = bvh.raycastFirst(_leafLocalRay, raySide);
                if (hit !== null && hit.distance >= 0 && hit.distance < localLen) return true;
            }
            continue;
        }
        _leafRaycaster.set(_leafRayOrigin.set(sx, sy, sz), dir);
        const hits = _leafRaycaster.intersectObject(mesh, false);
        if (hits.length > 0 && hits[0].distance < maxHitDist) return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Post-build collision verification
// ---------------------------------------------------------------------------

/** Check all segments of a built branch against the SDF. */
function branchCollidesWithSDF(
    branch: { segments: Array<{ bottomJoint?: { pos: { x: number; y: number; z: number } } | null; topJoint?: { pos: { x: number; y: number; z: number } } | null; diameter?: number }> },
    mesh: THREE.Mesh,
): boolean {
    for (const seg of branch.segments) {
        const start = seg.bottomJoint?.pos;
        const end = seg.topJoint?.pos;
        if (start && end) {
            const r = (seg.diameter ?? 1.0) / 2;
            if (isShaftBlocked(start, end, r, mesh)) return true;
        }
    }
    return false;
}

const _hostedSpanVec = new THREE.Vector3();
const _hostedDirVec = new THREE.Vector3();
const _hostedApproachVec = new THREE.Vector3();
const _hostedMidVec = new THREE.Vector3();

function computeHostedBranchWaypoints(
    knotPos: Vec3,
    conePlacement: BranchConePlacementResult,
): { middlePos: Vec3; approachPos?: Vec3 } {
    const socketPos = conePlacement.socketPos;
    const dx = socketPos.x - knotPos.x;
    const dy = socketPos.y - knotPos.y;
    const dz = socketPos.z - knotPos.z;
    const spanLength = Math.hypot(dx, dy, dz);
    if (conePlacement.rerouted && spanLength > 1.8) {
        let dirX: number;
        let dirY: number;
        let dirZ: number;
        if (spanLength > 0.000001) {
            dirX = dx / spanLength;
            dirY = dy / spanLength;
            dirZ = dz / spanLength;
        } else {
            const n = conePlacement.cone.normal;
            const nLen = Math.hypot(n.x, n.y, n.z) || 1;
            dirX = n.x / nLen;
            dirY = n.y / nLen;
            dirZ = n.z / nLen;
        }
        const approachBackoff = Math.min(Math.max(spanLength * 0.28, 0.9), Math.max(spanLength - 0.65, 0.9));
        const ax = socketPos.x - dirX * approachBackoff;
        const ay = socketPos.y - dirY * approachBackoff;
        const az = socketPos.z - dirZ * approachBackoff;
        if (Math.hypot(ax - knotPos.x, ay - knotPos.y, az - knotPos.z) > 0.6) {
            return {
                middlePos: {
                    x: (knotPos.x + ax) * 0.5,
                    y: (knotPos.y + ay) * 0.5,
                    z: (knotPos.z + az) * 0.5,
                },
                approachPos: { x: ax, y: ay, z: az },
            };
        }
    }
    return {
        middlePos: {
            x: (knotPos.x + socketPos.x) * 0.5,
            y: (knotPos.y + socketPos.y) * 0.5,
            z: (knotPos.z + socketPos.z) * 0.5,
        },
    };
}

/** Exact scalar mirror of `branchBuilder.ts` segment collision points without UUID/object allocations. */
function hostedBranchSegmentsBlockedBySDF(
    knotPos: Vec3,
    conePlacement: BranchConePlacementResult,
    shaftDiameterMm: number,
    mesh: THREE.Mesh,
): boolean {
    const socketPos = conePlacement.socketPos;
    const dx = socketPos.x - knotPos.x;
    const dy = socketPos.y - knotPos.y;
    const dz = socketPos.z - knotPos.z;
    _hostedSpanVec.set(dx, dy, dz);
    const spanLength = _hostedSpanVec.length();
    const radius = shaftDiameterMm / 2;
    if (conePlacement.rerouted && spanLength > 1.8) {
        if (spanLength > 0.000001) {
            _hostedDirVec.copy(_hostedSpanVec).normalize();
        } else {
            const n = conePlacement.cone.normal;
            _hostedDirVec.set(n.x, n.y, n.z).normalize();
        }
        const approachBackoff = Math.min(Math.max(spanLength * 0.28, 0.9), Math.max(spanLength - 0.65, 0.9));
        _hostedApproachVec.set(
            socketPos.x - _hostedDirVec.x * approachBackoff,
            socketPos.y - _hostedDirVec.y * approachBackoff,
            socketPos.z - _hostedDirVec.z * approachBackoff,
        );
        const adx = _hostedApproachVec.x - knotPos.x;
        const ady = _hostedApproachVec.y - knotPos.y;
        const adz = _hostedApproachVec.z - knotPos.z;
        if (Math.hypot(adx, ady, adz) > 0.6) {
            _hostedMidVec.set(
                knotPos.x + (_hostedApproachVec.x - knotPos.x) * 0.5,
                knotPos.y + (_hostedApproachVec.y - knotPos.y) * 0.5,
                knotPos.z + (_hostedApproachVec.z - knotPos.z) * 0.5,
            );
            return isShaftBlocked(_hostedMidVec, _hostedApproachVec, radius, mesh)
                || isShaftBlocked(_hostedApproachVec, socketPos, radius, mesh);
        }
    }
    _hostedMidVec.set(
        (knotPos.x + socketPos.x) / 2,
        (knotPos.y + socketPos.y) / 2,
        (knotPos.z + socketPos.z) / 2,
    );
    return isShaftBlocked(_hostedMidVec, socketPos, radius, mesh);
}

interface MeshBlockedCacheEntry {
    mesh: THREE.Mesh;
    geometry: THREE.BufferGeometry;
    matrix: number[];
    signature: string;
    blocked: boolean;
}

const meshBlockedResultCache = new WeakMap<object, MeshBlockedCacheEntry>();

function cachedMeshBlockedResult(
    key: object,
    mesh: THREE.Mesh,
    signature: string,
    compute: () => boolean,
): boolean {
    const cached = meshBlockedResultCache.get(key);
    if (cached && cached.signature === signature && meshWorldStateMatches(cached, mesh)) {
        return cached.blocked;
    }
    const blocked = compute();
    meshBlockedResultCache.set(key, {
        mesh,
        geometry: mesh.geometry,
        matrix: Array.from(mesh.matrixWorld.elements),
        signature,
        blocked,
    });
    return blocked;
}

function seedMeshBlockedResult(
    key: object,
    mesh: THREE.Mesh,
    signature: string,
    blocked: boolean,
): void {
    meshBlockedResultCache.set(key, {
        mesh,
        geometry: mesh.geometry,
        matrix: Array.from(mesh.matrixWorld.elements),
        signature,
        blocked,
    });
}

function leafMeshBlockedSignature(
    knotPos: Vec3,
    cone: { pos: Vec3; normal?: Vec3; surfaceNormal?: Vec3 } | undefined,
    tipPos: Vec3,
): string {
    if (!cone) {
        return `shaft|${knotPos.x},${knotPos.y},${knotPos.z}|${tipPos.x},${tipPos.y},${tipPos.z}`;
    }
    const n = cone.normal;
    const sn = cone.surfaceNormal;
    return `cone|${knotPos.x},${knotPos.y},${knotPos.z}`
        + `|${cone.pos.x},${cone.pos.y},${cone.pos.z}`
        + `|${n ? `${n.x},${n.y},${n.z}` : '-'}`
        + `|${sn ? `${sn.x},${sn.y},${sn.z}` : '-'}`;
}

function branchMeshBlockedSignature(
    branch: { segments: Array<{ bottomJoint?: { pos: Vec3 } | null; topJoint?: { pos: Vec3 } | null; diameter?: number }> },
): string {
    let signature = '';
    for (const seg of branch.segments) {
        const start = seg.bottomJoint?.pos;
        const end = seg.topJoint?.pos;
        if (start && end) {
            signature += `${start.x},${start.y},${start.z},${end.x},${end.y},${end.z},${(seg.diameter ?? 1.0) / 2};`;
        } else {
            signature += 'x;';
        }
    }
    return signature;
}

// ---------------------------------------------------------------------------
// Attachment capacity
// ---------------------------------------------------------------------------

interface DraftAttachmentCountCache {
    version: number;
    countByShaftId: Map<string, number>;
    pendingByKnot: Map<string, number>;
}

const draftAttachmentCountCache = new WeakMap<SupportState, DraftAttachmentCountCache>();
const SHAFT_HOSTED_MEMBER_KNOT_FIELD_BY_COLLECTION = new Map<string, string>(
    SHAFT_HOSTED_MEMBER_TYPES.map(({ collectionKey, knotField }) => [collectionKey as string, knotField]),
);

function buildAttachmentCountSnapshot(draft: SupportState): {
    countByShaftId: Map<string, number>;
    pendingByKnot: Map<string, number>;
} {
    const membersByKnot = new Map<string, number>();
    const pendingByKnot = new Map<string, number>();
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        for (const member of Object.values(hostedMemberEntities(draft, collectionKey))) {
            const knotId = memberKnotId(member, knotField);
            if (!knotId) continue;
            if (draft.knots[knotId]) {
                membersByKnot.set(knotId, (membersByKnot.get(knotId) ?? 0) + 1);
            } else {
                pendingByKnot.set(knotId, (pendingByKnot.get(knotId) ?? 0) + 1);
            }
        }
    }
    const countByShaftId = new Map<string, number>();
    for (const [knotId, count] of membersByKnot) {
        const shaftId = draft.knots[knotId]?.parentShaftId;
        if (!shaftId) continue;
        countByShaftId.set(shaftId, (countByShaftId.get(shaftId) ?? 0) + count);
    }
    return { countByShaftId, pendingByKnot };
}

function applyAdditiveAttachmentCountOperation(
    draft: SupportState,
    cached: DraftAttachmentCountCache,
    op: DraftAdditiveMutation,
): boolean {
    if (op.kind === 'addPrimitive') {
        if (op.collectionKey === 'roots') return true;
        if (op.collectionKey !== 'knots') return false;
        const pending = cached.pendingByKnot.get(op.id);
        if (pending === undefined) return true;
        cached.pendingByKnot.delete(op.id);
        const shaftId = draft.knots?.[op.id]?.parentShaftId;
        if (shaftId) {
            cached.countByShaftId.set(shaftId, (cached.countByShaftId.get(shaftId) ?? 0) + pending);
        }
        return true;
    }
    const knotField = SHAFT_HOSTED_MEMBER_KNOT_FIELD_BY_COLLECTION.get(op.collectionKey);
    if (!knotField) return true;
    const collections = draft as unknown as Record<string, Record<string, ShaftHostedMemberEntity> | undefined>;
    const member = collections[op.collectionKey]?.[op.id];
    if (!member) return true;
    const knotId = memberKnotId(member, knotField);
    if (!knotId) return true;
    const knot = draft.knots?.[knotId];
    if (knot) {
        const shaftId = knot.parentShaftId;
        if (shaftId) {
            cached.countByShaftId.set(shaftId, (cached.countByShaftId.get(shaftId) ?? 0) + 1);
        }
    } else {
        cached.pendingByKnot.set(knotId, (cached.pendingByKnot.get(knotId) ?? 0) + 1);
    }
    return true;
}

function attachmentCountsFor(draft: SupportState): Map<string, number> | null {
    if (!isDraftCacheSafe(draft)) return null;
    const version = draftVersion(draft);
    let cached = draftAttachmentCountCache.get(draft);
    if (!cached) {
        const rebuilt = buildAttachmentCountSnapshot(draft);
        cached = {
            version,
            countByShaftId: rebuilt.countByShaftId,
            pendingByKnot: rebuilt.pendingByKnot,
        };
        draftAttachmentCountCache.set(draft, cached);
        return cached.countByShaftId;
    }
    if (cached.version !== version) {
        let extended = false;
        const ops = draftAdditionsSince(draft, cached.version);
        if (ops) {
            let ok = true;
            for (const op of ops) {
                if (!applyAdditiveAttachmentCountOperation(draft, cached, op)) {
                    ok = false;
                    break;
                }
            }
            if (ok) {
                cached.version = version;
                extended = true;
            }
        }
        if (!extended) {
            const rebuilt = buildAttachmentCountSnapshot(draft);
            cached = {
                version,
                countByShaftId: rebuilt.countByShaftId,
                pendingByKnot: rebuilt.pendingByKnot,
            };
            draftAttachmentCountCache.set(draft, cached);
        }
    }
    return cached.countByShaftId;
}

/**
 * Count how many hosted members (branches + leaves) ride the host's shaft.
 * Counts actual members rather than knots so shared knots are weighted accurately
 * and orphan/brace-only knots do not consume attachment slots.
 */
export function countAttachmentsOnHost(
    hostTypeId: SupportTypeId,
    hostId: string,
    draft: SupportState,
): number {
    const host = hostEntityOf(draft, hostTypeId, hostId);
    if (!host) return 0;

    const segmentIds = new Set((host.segments ?? []).map((s) => s.id));
    // Also match legacy knots that reference the entity id directly.
    segmentIds.add(hostId);

    const cachedCounts = attachmentCountsFor(draft);
    if (cachedCounts) {
        let count = 0;
        for (const shaftId of segmentIds) count += cachedCounts.get(shaftId) ?? 0;
        return count;
    }

    const hostKnotIds = new Set<string>();
    for (const knot of Object.values(draft.knots)) {
        if (segmentIds.has(knot.parentShaftId)) {
            hostKnotIds.add(knot.id);
        }
    }
    if (hostKnotIds.size === 0) return 0;

    let count = 0;
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        for (const member of Object.values(hostedMemberEntities(draft, collectionKey))) {
            const knotId = memberKnotId(member, knotField);
            if (knotId && hostKnotIds.has(knotId)) {
                count++;
            }
        }
    }
    return count;
}

/** Candidate ids are `islandId` plus a per-contact suffix (`o217-a`,
 *  `force-o87--3.52-1.79`, `fill-o15-0.91--0.34`). The load budget keys rows by
 *  the island id, so the support-to-island join has to read it back. */
function islandIdFromSupportDisplayId(displayId: string): string | null {
    const prefixed = /^(?:(?:force|fill|island|grid|gap|perim|span|traction|postcull|start|auto-fan|auto-con|auto-cross-rehost|auto-retry)-)+([ovm]\d+)/.exec(displayId);
    if (prefixed) return prefixed[1];
    const bare = /^([ovm]\d+)/.exec(displayId);
    return bare ? bare[1] : null;
}

/** The same contact set the Forest Report hands to `computeLoadBudget`; the
 *  load-aware cull and the report must see one list. */
function collectPlacedContactsForBudget(
    draft: SupportState,
    ledger: ForestLedgerEntry[],
    modelId: string,
): PlacedContact[] {
    const presetByEntityId = new Map<string, SizingPreset>();
    for (const entry of ledger) presetByEntityId.set(entry.entityId, entry.preset);
    const contacts: PlacedContact[] = [];
    for (const t of Object.values(draft.trunks ?? {})) {
        if (t.modelId !== modelId || !t.contactCone?.pos) continue;
        contacts.push({
            tip: t.contactCone.pos,
            preset: presetByEntityId.get(t.id) ?? 'structure',
            shaftDiameterMm: t.segments[t.segments.length - 1]?.diameter ?? t.contactCone.profile.bodyDiameterMm,
        });
    }
    for (const s of Object.values(draft.stumps ?? {})) {
        if (s.modelId !== modelId || !s.contactCone?.pos) continue;
        contacts.push({
            tip: s.contactCone.pos,
            preset: presetByEntityId.get(s.id) ?? 'structure',
            shaftDiameterMm: s.segments[s.segments.length - 1]?.diameter ?? s.contactCone.profile.bodyDiameterMm,
        });
    }
    for (const b of Object.values(draft.branches ?? {})) {
        if (b.modelId !== modelId || !b.contactCone?.pos) continue;
        contacts.push({
            tip: b.contactCone.pos,
            preset: presetByEntityId.get(b.id) ?? 'structure',
            shaftDiameterMm: b.segments[b.segments.length - 1]?.diameter ?? b.contactCone.profile.bodyDiameterMm,
        });
    }
    for (const l of Object.values(draft.leaves ?? {})) {
        if (l.modelId !== modelId || !l.contactCone?.pos) continue;
        contacts.push({
            tip: l.contactCone.pos,
            preset: presetByEntityId.get(l.id) ?? 'structure',
            shaftDiameterMm: l.contactCone.profile.bodyDiameterMm,
        });
    }
    for (const st of Object.values(draft.sticks ?? {})) {
        if (st.modelId !== modelId) continue;
        const cone = st.contactConeA.pos.z >= st.contactConeB.pos.z ? st.contactConeA : st.contactConeB;
        if (!cone?.pos) continue;
        contacts.push({
            tip: cone.pos,
            preset: presetByEntityId.get(st.id) ?? 'structure',
            shaftDiameterMm: st.segments[st.segments.length - 1]?.diameter ?? cone.profile.bodyDiameterMm,
        });
    }
    for (const tw of Object.values(draft.twigs ?? {})) {
        if (tw.modelId !== modelId) continue;
        const disk = tw.contactDiskA.pos.z >= tw.contactDiskB.pos.z ? tw.contactDiskA : tw.contactDiskB;
        if (!disk?.pos) continue;
        contacts.push({
            tip: disk.pos,
            preset: presetByEntityId.get(tw.id) ?? 'structure',
            shaftDiameterMm: tw.segments[tw.segments.length - 1]?.diameter ?? 1,
        });
    }
    return contacts;
}

/**
 * Remove bare, standalone overhang pillars whose island does not need the
 * contact. The load budget is the authority: a pillar goes only while its
 * island still has no real deficit after subtracting the pillar (the deficit
 * stays inside half a contact's capacity). Starts are never culled — they are
 * pancake prevention, not load support — and hosted trunks are skipped because
 * removing one would orphan its members.
 *
 * Only sub-millimetre overhang slivers are culled. A 2 mm² patch is a real
 * unsupported surface and keeps its pillar even when its per-island load is
 * under the contact capacity; the eye-socket case is 0.5 mm². The smallest
 * slivers (<= 0.75 mm²) are not a load path at all — their own demand is below
 * half a contact's capacity — so they go regardless of which budget row the
 * contact did or did not land on.
 */
const LOAD_CULL_MAX_ISLAND_AREA_MM2 = 1.0;
const LOAD_CULL_TINY_ISLAND_AREA_MM2 = 0.75;

export interface LoadCullOptions {
    /** Never cull supports without a tool provenance tag (hand-placed). */
    preserveManual?: boolean;
    gridHostIds?: ReadonlySet<string>;
    gridEnabled?: boolean;
    policy?: ResolvedIslandPlacementPolicy;
    mesh?: THREE.Mesh;
    layerHeightMm?: number;
    tipIndex?: PlacedTipSpatialIndex;
    tractionProfile?: RepresentativeLayerProfile;
    supportStrengthMpa?: number;
}

export function cullLoadSurplusStandaloneOverhangs(
    draft: SupportState,
    ledger: ForestLedgerEntry[],
    islands: DetectedIsland[],
    modelId: string,
    areaPerSupportMm2: number,
    poseDragMomentMm3?: number,
    poseTotalDragMomentMm3?: number,
    toppleCoverageNeeded?: boolean,
    options?: LoadCullOptions,
): { draft: SupportState; ledger: ForestLedgerEntry[]; removed: string[]; culledIslandIds: string[] } {
    const contacts = collectPlacedContactsForBudget(draft, ledger, modelId);
    if (contacts.length === 0) return { draft, ledger, removed: [], culledIslandIds: [] };
    const budget = computeLoadBudget({
        islands,
        contacts,
        areaPerSupportMm2,
        poseDragMomentMm3,
        poseTotalDragMomentMm3,
        toppleCoverageNeeded: toppleCoverageNeeded ?? false,
    });
    const policy = options?.policy ?? resolveIslandPlacementPolicy({ layerHeightMm: options?.layerHeightMm });
    const rowById = new Map(budget.rows.map((row) => [row.islandId, row]));
    const islandById = new Map(islands.map((island) => [island.id, island]));
    const coveredMinimaByOverhangId = new Map<string, DetectedIsland[]>();
    for (const isl of islands) {
        if (isl.coveredByOverhangId !== undefined && isl.prominenceMm !== undefined && Number.isFinite(isl.prominenceMm)) {
            const list = coveredMinimaByOverhangId.get(isl.coveredByOverhangId);
            if (list) list.push(isl);
            else coveredMinimaByOverhangId.set(isl.coveredByOverhangId, [isl]);
        }
    }
    const remainingSupportsByIslandId = new Map<string, number>();
    for (const e of ledger) {
        const iid = e.islandId ?? islandIdFromSupportDisplayId(e.displayId);
        if (iid) remainingSupportsByIslandId.set(iid, (remainingSupportsByIslandId.get(iid) ?? 0) + 1);
    }
    const isWithinXy = (other: DetectedIsland, pt: { x: number; y: number }, maxDistMm: number): boolean => {
        const maxSq = maxDistMm * maxDistMm;
        const cDx = other.contact.x - pt.x;
        const cDy = other.contact.y - pt.y;
        if (cDx * cDx + cDy * cDy <= maxSq) return true;
        const vox = other.contactVoxels;
        if (vox && vox.count > 0) {
            for (let i = 0; i < vox.count; i++) {
                const dx = footprintX(vox, i) - pt.x;
                const dy = footprintY(vox, i) - pt.y;
                if (dx * dx + dy * dy <= maxSq) return true;
            }
        }
        return false;
    };
    const capacityFloorMm2 = Math.max(0.01, areaPerSupportMm2);
    const nonDeficitMm2 = capacityFloorMm2 * 0.5;
    const removedCapacityById = new Map<string, number>();
    const removed: string[] = [];
    const culledIslandIdSet = new Set<string>();
    let nextDraft = draft;
    const kept: ForestLedgerEntry[] = [];

    // Precompute peak layer peel demand (N) and total effective tip capacity (N)
    // so load-aware culling never pushes Newton utilization above 82%.
    const CULL_MAX_NEWTON_UTIL = 0.82;
    const cullStrengthMpa = Math.max(0.01, options?.supportStrengthMpa ?? DEFAULT_SUPPORT_BREAK_STRENGTH_MPA);
    let peakLayerDemandN = 0;
    if (options?.tractionProfile && options.tractionProfile.layers.length > 0) {
        for (const layer of options.tractionProfile.layers) {
            if (!layer.stefanField || layer.stefanField.maskAreaMm2 <= 0) continue;
            const fN = computeLayerPeelForceAndCop(
                layer,
                layer.areaMm2,
                computeCuredDeadWeightN(options.tractionProfile, layer.zMm),
            ).forceN;
            if (fN > peakLayerDemandN) peakLayerDemandN = fN;
        }
    }
    const tipCapN = (diaMm: number): number =>
        (cullStrengthMpa * Math.PI * 0.25 * Math.max(0.1, diaMm) ** 2) / VON_MISES_SHEAR_FACTOR;
    let remainingTotalTipCapN = 0;
    if (peakLayerDemandN > 0) {
        for (const t of Object.values(draft.trunks ?? {})) {
            if (t.modelId === modelId && t.contactCone?.pos) {
                remainingTotalTipCapN += tipCapN(t.contactCone.profile?.contactDiameterMm ?? 0.28);
            }
        }
        for (const b of Object.values(draft.branches ?? {})) {
            if (b.modelId === modelId && b.contactCone?.pos) {
                remainingTotalTipCapN += tipCapN(b.contactCone.profile?.contactDiameterMm ?? 0.28);
            }
        }
        for (const l of Object.values(draft.leaves ?? {})) {
            if (l.modelId === modelId && l.contactCone?.pos) {
                remainingTotalTipCapN += tipCapN(l.contactCone.profile?.contactDiameterMm ?? 0.28);
            }
        }
        for (const s of Object.values(draft.stumps ?? {})) {
            if (s.modelId === modelId && s.contactCone?.pos) {
                remainingTotalTipCapN += tipCapN(s.contactCone.profile?.contactDiameterMm ?? 0.28);
            }
        }
    }

    for (const entry of ledger) {
        const kind = entry.kind;
        if (kind !== 'trunk' && kind !== 'leaf' && kind !== 'branch' && kind !== 'stump') {
            kept.push(entry);
            continue;
        }
        if (options?.gridEnabled && options.gridHostIds?.has(entry.entityId)) {
            kept.push(entry);
            continue;
        }

        let entityModelId: string | undefined;
        let entityOrigin: SupportOrigin | undefined;
        let entityGeneratedBy: string | undefined;
        let entityTipDiaMm = 0.28;
        let tipPos: Vec3 | undefined;
        let hasTip = false;
        let isEligibleStructure = false;
        let trunkRootId: string | undefined;
        let branchParentKnotId: string | undefined;

        if (kind === 'trunk') {
            const e = nextDraft.trunks[entry.entityId];
            if (e) {
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = e.contactCone?.profile?.contactDiameterMm ?? 0.28;
                tipPos = e.contactCone?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = countAttachmentsOnHost('trunk', e.id, nextDraft) === 0;
                trunkRootId = e.rootId;
            }
        } else if (kind === 'leaf') {
            const e = nextDraft.leaves[entry.entityId];
            if (e) {
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = e.contactCone?.profile?.contactDiameterMm ?? 0.28;
                tipPos = e.contactCone?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = true;
            }
        } else if (kind === 'branch') {
            const e = nextDraft.branches[entry.entityId];
            if (e) {
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = e.contactCone?.profile?.contactDiameterMm ?? 0.28;
                tipPos = e.contactCone?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = countAttachmentsOnHost('branch', e.id, nextDraft) === 0;
                branchParentKnotId = e.parentKnotId;
            }
        } else if (kind === 'stump') {
            const e = nextDraft.stumps?.[entry.entityId];
            if (e) {
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = e.contactCone?.profile?.contactDiameterMm ?? 0.28;
                tipPos = e.contactCone?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = countAttachmentsOnHost('stump', e.id, nextDraft) === 0;
            }
        }

        if (
            entityModelId !== modelId
            || (options?.preserveManual && !entityGeneratedBy)
            || entityGeneratedBy === 'forceBudget'
            || entityGeneratedBy === 'stressReinforce'
            || (entityOrigin !== 'standalone' && entityOrigin !== 'overhang')
            || !hasTip
            || !tipPos
            || !isEligibleStructure
        ) {
            kept.push(entry);
            continue;
        }
        const entryTipCapN = tipCapN(entityTipDiaMm);
        if (
            peakLayerDemandN > 0
            && (remainingTotalTipCapN - entryTipCapN) * CULL_MAX_NEWTON_UTIL < peakLayerDemandN
        ) {
            kept.push(entry);
            continue;
        }

        const islandId = entry.islandId ?? islandIdFromSupportDisplayId(entry.displayId);
        if (!islandId) {
            kept.push(entry);
            continue;
        }
        const island = islandById.get(islandId);
        const row = rowById.get(islandId);
        const areaMm2 = island?.areaMm2 ?? 0;
        let localMinimaPromMm = 0;
        let nearCoveredMinima = false;
        if (island) {
            const coveredMinima = coveredMinimaByOverhangId.get(island.id);
            if (coveredMinima) {
                for (const m of coveredMinima) {
                    if (
                        Math.hypot(tipPos.x - m.contact.x, tipPos.y - m.contact.y) <= 0.85
                        && Math.abs(tipPos.z - m.contact.z) <= 0.50
                    ) {
                        nearCoveredMinima = true;
                        if ((m.prominenceMm ?? 0) > localMinimaPromMm) {
                            localMinimaPromMm = m.prominenceMm ?? 0;
                        }
                    }
                }
            }
        }
        const effectiveProminenceMm = island
            ? Math.max(island.prominenceMm ?? 0, localMinimaPromMm)
            : 0;
        const promLimit = Math.max(0.35, policy.minProminenceMm);
        if (!island || island.source !== 'overhang' || island.startIsland || island.isDetached
            || isPolicyProtectedIsland(island, policy)
            || (policy.supportAllMinimaIslands && nearCoveredMinima)
            || effectiveProminenceMm >= promLimit) {
            kept.push(entry);
            continue;
        }

        const wallBackedLedge = isTrivialWallBackedOverhangLedge(
            island,
            policy,
            options?.mesh,
            options?.layerHeightMm,
        );
        const compositeBackedTip = !wallBackedLedge
            && Boolean(options?.mesh)
            && !policy.supportAllIslands
            && policy.suppressTrivialOverhangLedges
            && (island.coreBackedFraction ?? 0) >= 0.25
            && (remainingSupportsByIslandId.get(islandId) ?? 0) > 1
            && (() => {
                const wLedge = policy.maxSelfSupportingLedgeMm(island.overhangAngleDeg ?? 0);
                return wLedge > 0
                    && measureCandidateCantileverStandoffMm(
                        tipPos,
                        island.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                        options!.mesh!,
                        options?.layerHeightMm,
                    ) <= wLedge;
            })();

        if (!wallBackedLedge && !compositeBackedTip) {
            if (areaMm2 > LOAD_CULL_MAX_ISLAND_AREA_MM2) {
                kept.push(entry);
                continue;
            }
            if (areaMm2 < LOAD_CULL_TINY_ISLAND_AREA_MM2) {
                const hasHigherNearbyOverhang = islands.some((other) => {
                    if (other.source !== 'overhang' || other.id === island.id) return false;
                    const dz = other.baseZ - island.baseZ;
                    return dz > 0.35 && dz <= 2.5 && isWithinXy(other, island.contact, 2.5);
                });
                if (hasHigherNearbyOverhang) {
                    const otherTips = collectSupportTips(nextDraft, modelId, { excludeEntityIds: new Set([entry.entityId]) });
                    const hasOtherSupportBelow = otherTips.some(
                        (tip) => tip.z <= island.baseZ + 0.35
                            && Math.hypot(tip.x - island.contact.x, tip.y - island.contact.y) <= TIP_COVERAGE_RADIUS_MM,
                    );
                    if (!hasOtherSupportBelow) {
                        kept.push(entry);
                        continue;
                    }
                }
            }
        }

        const alreadyRemoved = removedCapacityById.get(islandId) ?? 0;
        const zeroDeficit = !row || row.deficitMm2 + alreadyRemoved + capacityFloorMm2 < nonDeficitMm2;
        if (wallBackedLedge || compositeBackedTip) {
            if (areaMm2 > LOAD_CULL_TINY_ISLAND_AREA_MM2 && !zeroDeficit) {
                kept.push(entry);
                continue;
            }
        } else if (
            areaMm2 > LOAD_CULL_TINY_ISLAND_AREA_MM2
            && (!row || row.deficitMm2 + alreadyRemoved + capacityFloorMm2 >= nonDeficitMm2)
        ) {
            kept.push(entry);
            continue;
        }

        if (kind === 'trunk') {
            const rootShared = trunkRootId !== undefined && (
                Object.values(nextDraft.trunks).some((other) => other.id !== entry.entityId && other.rootId === trunkRootId)
            );
            nextDraft = draftRemoveEntity(nextDraft, 'trunk', entry.entityId);
            if (trunkRootId && !rootShared) nextDraft = draftRemovePrimitive(nextDraft, 'roots', trunkRootId);
        } else if (kind === 'stump') {
            nextDraft = draftRemoveEntity(nextDraft, 'stump', entry.entityId);
        } else if (kind === 'leaf') {
            nextDraft = removeLeafAndUnusedKnot(nextDraft, entry.entityId);
        } else if (kind === 'branch') {
            nextDraft = draftRemoveEntity(nextDraft, 'branch', entry.entityId);
            if (branchParentKnotId && !isKnotReferenced(nextDraft, branchParentKnotId)) {
                nextDraft = draftRemovePrimitive(nextDraft, 'knots', branchParentKnotId);
            }
        }

        if (options?.tipIndex) {
            unregisterEntityTips(options.tipIndex, entry.entityId);
        }
        remainingTotalTipCapN = Math.max(0, remainingTotalTipCapN - entryTipCapN);
        removedCapacityById.set(islandId, alreadyRemoved + capacityFloorMm2);
        remainingSupportsByIslandId.set(islandId, Math.max(0, (remainingSupportsByIslandId.get(islandId) ?? 1) - 1));
        removed.push(entry.displayId);
        culledIslandIdSet.add(islandId);
    }

    const culledIslandIds = Array.from(culledIslandIdSet);
    if (removed.length === 0) return { draft, ledger, removed, culledIslandIds };
    return { draft: nextDraft, ledger: kept, removed, culledIslandIds };
}

/** Returns true if the host has reached its attachment capacity. */
function isHostAtAttachmentCapacity(
    hostTypeId: SupportTypeId,
    hostId: string,
    limit: number,
    draft: SupportState,
): boolean {
    if (limit <= 0) return false;
    return countAttachmentsOnHost(hostTypeId, hostId, draft) >= limit;
}

// ---------------------------------------------------------------------------
// Nearby-trunk merge
// ---------------------------------------------------------------------------

/** The origin each candidate source stamps on the support it builds. Declared
 *  as a table so a new source is a compile error here rather than a silent
 *  'island'; `convertibleToTree` on that origin is what lets the consolidation
 *  pass chunk the support later. */
const ORIGIN_BY_SOURCE: Record<CandidatePoint['source'], SupportOrigin> = {
    voxel: 'island',
    minima: 'island',
    intersection: 'island',
    overhang: 'standalone',
    stabilization: 'island',
    reinforcement: 'reinforcement',
};

function hostedOriginForSource(source: CandidatePoint['source']): SupportOrigin {
    return source === 'overhang' ? 'overhang' : ORIGIN_BY_SOURCE[source];
}

/** Spatial index + precomputed per-host max member span for `findMergeHost`. */
interface MergeHostEntry {
    seq: number;
    hostTypeId: SupportTypeId;
    hostId: string;
    modelId?: string;
    origin?: SupportOrigin;
    tipPos?: Vec3;
    jointPositions: Vec3[];
}

interface MergeHostIndex {
    entries: MergeHostEntry[];
    cells: Map<number, MergeHostEntry[]>;
    hostSeqById: Map<string, number>;
    parentHostBySegmentId: Map<string, string>;
    parentHostByKnotId: Map<string, string>;
    maxSpanByHostId: Map<string, number>;
    knotPosById: Map<string, Vec3>;
}

const MERGE_HOST_CELL_MM = Math.max(0.5, GRIDLESS_MERGE_RADIUS_MM);
const MERGE_HOST_GRID_TYPES_SET = new Set<string>(GRID_HOST_TYPES.map((d) => d.location.key as string));
const MERGE_HOST_MEMBER_TYPES_SET = new Map<string, { collectionKey: string; knotField: string }>(
    SHAFT_HOSTED_MEMBER_TYPES.map((t) => [t.collectionKey, t]),
);
const mergeHostIndexCache = new WeakMap<SupportState, { version: number; index: MergeHostIndex }>();

function mergeHostCellKey(ix: number, iy: number): number {
    return (ix + 0x4000000) * 0x8000000 + (iy + 0x4000000);
}

function insertMergeHostIntoCells(cells: Map<number, MergeHostEntry[]>, entry: MergeHostEntry): void {
    const seen = new Set<number>();
    const insertPoint = (p: Vec3 | undefined): void => {
        if (!p) return;
        const k = mergeHostCellKey(Math.floor(p.x / MERGE_HOST_CELL_MM), Math.floor(p.y / MERGE_HOST_CELL_MM));
        if (seen.has(k)) return;
        seen.add(k);
        let bucket = cells.get(k);
        if (!bucket) {
            bucket = [];
            cells.set(k, bucket);
        }
        bucket.push(entry);
    };
    insertPoint(entry.tipPos);
    for (const jp of entry.jointPositions) insertPoint(jp);
}

function buildMergeHostIndex(draft: SupportState): MergeHostIndex {
    const entries: MergeHostEntry[] = [];
    const cells = new Map<number, MergeHostEntry[]>();
    const hostSeqById = new Map<string, number>();
    const parentHostBySegmentId = new Map<string, string>();
    const parentHostByKnotId = new Map<string, string>();
    const maxSpanByHostId = new Map<string, number>();
    const knotPosById = new Map<string, Vec3>();

    for (const descriptor of GRID_HOST_TYPES) {
        const collection = draft[descriptor.location.key] as unknown as Record<string, HostEntity> | undefined;
        if (!collection) continue;
        for (const [hostId, entity] of Object.entries(collection)) {
            const jointPositions: Vec3[] = [];
            parentHostBySegmentId.set(hostId, hostId);
            for (const seg of entity.segments ?? []) {
                if (seg.id) parentHostBySegmentId.set(seg.id, hostId);
                const jp = seg.bottomJoint?.pos ?? seg.topJoint?.pos;
                if (jp) jointPositions.push(jp);
            }
            const entry: MergeHostEntry = {
                seq: entries.length,
                hostTypeId: descriptor.id,
                hostId,
                modelId: entity.modelId,
                origin: entity.origin,
                tipPos: entity.contactCone?.pos,
                jointPositions,
            };
            hostSeqById.set(hostId, entry.seq);
            entries.push(entry);
            if (entry.origin !== NEAR_PLATE_ORIGIN) {
                insertMergeHostIntoCells(cells, entry);
            }
        }
    }

    for (const knot of Object.values(draft.knots ?? {})) {
        if (!knot) continue;
        knotPosById.set(knot.id, knot.pos);
        const hostId = parentHostBySegmentId.get(knot.parentShaftId);
        if (hostId) parentHostByKnotId.set(knot.id, hostId);
    }

    for (const { collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const collection = draft[collectionKey] as unknown as
            | Record<string, { parentKnotId?: string; contactCone?: { pos?: Vec3 } }>
            | undefined;
        if (!collection) continue;
        for (const member of Object.values(collection)) {
            const knotId = member?.parentKnotId;
            const tip = member?.contactCone?.pos;
            if (!knotId || !tip) continue;
            const hostId = parentHostByKnotId.get(knotId);
            const knotPos = knotPosById.get(knotId);
            if (!hostId || !knotPos) continue;
            const span = Math.hypot(tip.x - knotPos.x, tip.y - knotPos.y, tip.z - knotPos.z);
            const prev = maxSpanByHostId.get(hostId) ?? 0;
            if (span > prev) maxSpanByHostId.set(hostId, span);
        }
    }

    return {
        entries,
        cells,
        hostSeqById,
        parentHostBySegmentId,
        parentHostByKnotId,
        maxSpanByHostId,
        knotPosById,
    };
}

function applyMergeHostMutation(draft: SupportState, index: MergeHostIndex, op: DraftMutationLogEntry): boolean {
    if (op.kind === 'invalidate' || op.kind === 'removeEntity' || op.kind === 'removePrimitive') {
        return false;
    }
    if (op.kind === 'addPrimitive' && op.collectionKey === 'knots') {
        const knot = draft.knots?.[op.id];
        if (!knot) return true;
        index.knotPosById.set(knot.id, knot.pos);
        const hostId = index.parentHostBySegmentId.get(knot.parentShaftId);
        if (hostId) index.parentHostByKnotId.set(knot.id, hostId);
        return true;
    }
    if (op.kind === 'addPrimitive' || op.kind === 'replacePrimitive') {
        return op.collectionKey === 'roots';
    }
    if (op.kind === 'addEntity' && MERGE_HOST_GRID_TYPES_SET.has(op.collectionKey)) {
        if (index.hostSeqById.has(op.id)) return false;
        const descriptor = GRID_HOST_TYPES.find((d) => (d.location.key as string) === op.collectionKey);
        const coll = (draft as unknown as Record<string, Record<string, HostEntity> | undefined>)[op.collectionKey];
        const entity = coll?.[op.id];
        if (!descriptor || !entity) return false;
        const jointPositions: Vec3[] = [];
        index.parentHostBySegmentId.set(op.id, op.id);
        for (const seg of entity.segments ?? []) {
            if (seg.id) index.parentHostBySegmentId.set(seg.id, op.id);
            const jp = seg.bottomJoint?.pos ?? seg.topJoint?.pos;
            if (jp) jointPositions.push(jp);
        }
        const entry: MergeHostEntry = {
            seq: index.entries.length,
            hostTypeId: descriptor.id,
            hostId: op.id,
            modelId: entity.modelId,
            origin: entity.origin,
            tipPos: entity.contactCone?.pos,
            jointPositions,
        };
        index.hostSeqById.set(op.id, entry.seq);
        index.entries.push(entry);
        if (entry.origin !== NEAR_PLATE_ORIGIN) {
            insertMergeHostIntoCells(index.cells, entry);
        }
        return true;
    }
    if (op.kind === 'addEntity') {
        const memberDesc = MERGE_HOST_MEMBER_TYPES_SET.get(op.collectionKey);
        if (memberDesc) {
            const coll = (draft as unknown as Record<string, Record<string, { parentKnotId?: string; contactCone?: { pos?: Vec3 } }> | undefined>)[op.collectionKey];
            const member = coll?.[op.id];
            const knotId = member?.parentKnotId;
            const tip = member?.contactCone?.pos;
            if (knotId && tip) {
                const hostId = index.parentHostByKnotId.get(knotId);
                const knotPos = index.knotPosById.get(knotId);
                if (hostId && knotPos) {
                    const span = Math.hypot(tip.x - knotPos.x, tip.y - knotPos.y, tip.z - knotPos.z);
                    const prev = index.maxSpanByHostId.get(hostId) ?? 0;
                    if (span > prev) index.maxSpanByHostId.set(hostId, span);
                }
            }
            return true;
        }
        return op.collectionKey === 'twigs' || op.collectionKey === 'sticks' || op.collectionKey === 'braces' || op.collectionKey === 'stumps' || op.collectionKey === 'kickstands';
    }
    return false;
}

function mergeHostIndexFor(draft: SupportState): MergeHostIndex {
    const version = draftVersion(draft);
    const cached = mergeHostIndexCache.get(draft);
    if (cached && cached.version === version) return cached.index;
    if (cached && isOwnedDraft(draft)) {
        const ops = draftMutationsSince(draft, cached.version);
        if (ops) {
            let applied = true;
            for (const op of ops) {
                if (!applyMergeHostMutation(draft, cached.index, op)) {
                    applied = false;
                    break;
                }
            }
            if (applied) {
                mergeHostIndexCache.set(draft, { version, index: cached.index });
                return cached.index;
            }
        }
    }
    const index = buildMergeHostIndex(draft);
    mergeHostIndexCache.set(draft, { version, index });
    return index;
}

const _mergeHostSeenSeqs = new Set<number>();
const _mergeHostCandidates: MergeHostEntry[] = [];

/** Find the closest existing host (shaft or tip) within merge radius.
 *  Stump-origin entities never host merges: they are load-bearing standalone
 *  pillars, leaves are not. */
export function findMergeHost(
    tipPos: { x: number; y: number; z: number },
    modelId: string,
    draft: SupportState,
): MergeHost | null {
    const reach2 = GRIDLESS_MERGE_RADIUS_MM * GRIDLESS_MERGE_RADIUS_MM;
    const index = mergeHostIndexFor(draft);
    const cx = Math.floor(tipPos.x / MERGE_HOST_CELL_MM);
    const cy = Math.floor(tipPos.y / MERGE_HOST_CELL_MM);
    _mergeHostSeenSeqs.clear();
    _mergeHostCandidates.length = 0;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const bucket = index.cells.get(mergeHostCellKey(cx + dx, cy + dy));
            if (!bucket) continue;
            for (let i = 0; i < bucket.length; i++) {
                const entry = bucket[i];
                if (entry.modelId !== modelId || entry.origin === NEAR_PLATE_ORIGIN) continue;
                if (_mergeHostSeenSeqs.has(entry.seq)) continue;
                _mergeHostSeenSeqs.add(entry.seq);
                _mergeHostCandidates.push(entry);
            }
        }
    }
    if (_mergeHostCandidates.length === 0) return null;
    if (_mergeHostCandidates.length > 1) {
        _mergeHostCandidates.sort((a, b) => a.seq - b.seq);
    }

    let best: MergeHost | null = null;
    let bestScore = Infinity;

    for (let ci = 0; ci < _mergeHostCandidates.length; ci++) {
        const entry = _mergeHostCandidates[ci];
        const { hostTypeId, hostId, tipPos: tp, jointPositions } = entry;
        const lmax = index.maxSpanByHostId.get(hostId) ?? 0;

        // Check the host's tip (contact cone).
        if (tp) {
            const dx = tipPos.x - tp.x;
            const dy = tipPos.y - tp.y;
            if (dx * dx + dy * dy <= reach2) {
                const dz = tipPos.z - tp.z;
                const score = Math.sqrt(dx * dx + dy * dy + dz * dz) + MERGE_HOST_LOAD_WEIGHT * lmax;
                if (score < bestScore) {
                    bestScore = score;
                    best = { hostTypeId, hostId, tipPos: tp };
                }
            }
        }

        // Also check segment joints (shaft body), preferring lower attachment.
        for (let ji = 0; ji < jointPositions.length; ji++) {
            const jp = jointPositions[ji];
            const dx = tipPos.x - jp.x;
            const dy = tipPos.y - jp.y;
            if (dx * dx + dy * dy > reach2) continue;
            const dz = tipPos.z - jp.z;
            const adjustedD2 = (dx * dx + dy * dy + dz * dz) * 0.9;
            const score = Math.sqrt(adjustedD2) + MERGE_HOST_LOAD_WEIGHT * lmax;
            if (score < bestScore) {
                bestScore = score;
                best = { hostTypeId, hostId, tipPos: jp };
            }
        }
    }
    return best;
}

/**
 * Build a hosted branch at the host-relative floor, retrying at the profile
 * band when the thicker member is refused.
 *
 * `memberShaftDiameterMm` is a fit rule for the visible step at the knot, not a
 * licence to lose a link: a member that clears the site's gates at its band
 * diameter is placed exactly as it was before the floor existed, and one that
 * clears thick keeps the floor. `rejected` is the site's *clearance* gate (build
 * error, SDF collision) — the only one the shaft diameter can move: the
 * departure angle, the cross check and the host capacity are properties of the
 * chord and the snapshot, identical at either diameter, so they stay where they
 * were, after the build. Evaluated twice at most. Returns null when neither
 * diameter passes — the site's own refusal, unchanged.
 */
interface HostedBranchCacheContext {
    settings: SupportSettings;
    coneByBodyDia: Map<number, BranchConePlacementResult>;
    hexByShaftDia: Map<number, string>;
    tipBlocked?: boolean;
    /** Set when `bandShaftMm >= settings.tip.bodyDiameterMm` and that cone is blocked:
     *  every larger host shaft clamps to the same body diameter and also fails. */
    allBranchesBlocked?: boolean;
}

const hostShaftDiameterCache = new WeakMap<SupportState, { version: number; diametersMm: number[] }>();

function hostShaftDiametersFor(draft: SupportState): number[] {
    const version = draftVersion(draft);
    const cached = hostShaftDiameterCache.get(draft);
    if (cached && cached.version === version) return cached.diametersMm;
    const counts = new Map<number, number>();
    for (const host of collectHostEntities(draft)) {
        for (const seg of host.entity.segments ?? []) {
            if (typeof seg.diameter !== 'number') continue;
            counts.set(seg.diameter, (counts.get(seg.diameter) ?? 0) + 1);
        }
    }
    const list = [...counts]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, 4)
        .map(([diameter]) => diameter);
    hostShaftDiameterCache.set(draft, { version, diametersMm: list });
    return list;
}

function prefetchBranchConesForTips(
    mesh: THREE.Mesh | undefined,
    autoSettings: Partial<AutoSupportSettings>,
    items: ReadonlyArray<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number; preResolvedTip?: boolean }>,
    options?: { resolveForFan?: boolean; hostDiametersMm?: readonly number[] },
): void {
    if (!mesh || items.length < 4) return;
    const band = activeSizingBand(autoSettings);
    const settings = getSettings();
    const resolveForFan = options?.resolveForFan === true;
    const effective = resolveForFan
        ? resolveEffectiveAutoNormalSynthesis(autoSettings ?? settings.autoSupport, {
            enabled: settings.devToolsEnabled,
            leafRimSlackDeg: settings.devTools?.leafRimSlackDeg,
        })
        : null;
    const fanSynthesisOpts = effective
        ? buildPlacementNormalSynthesisOptions(effective.mode, band.tipContactDiameterMm)
        : undefined;
    const extraBodyDia = settings.tip.bodyDiameterMm > band.shaftDiameterMm + 1e-6
        ? settings.tip.bodyDiameterMm
        : null;
    const hostRatio = autoSettings?.memberHostShaftRatio
        ?? settings.autoSupport?.memberHostShaftRatio
        ?? AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.defaultValue;
    const shaftDiameterParts = new Set<number>([band.shaftDiameterMm]);
    if (extraBodyDia !== null) shaftDiameterParts.add(extraBodyDia);
    for (const hostDiameterMm of options?.hostDiametersMm ?? []) {
        const floored = memberShaftDiameterMm(band.shaftDiameterMm, hostDiameterMm, hostRatio);
        if (floored > band.shaftDiameterMm + 1e-6) shaftDiameterParts.add(floored);
    }
    const shaftDiameters = [...shaftDiameterParts];
    const queries: Array<{
        tipPos: Vec3;
        tipNormal: Vec3;
        shaftDiameterMm: number;
        tipContactDiameterMm: number;
        tipLengthMm: number;
        tipPenetrationMm: number;
        manual: false;
    }> = [];
    if (resolveForFan && effective && items.length >= 8) {
        const preResolvedTips: Vec3[] = [];
        const regularTips: Vec3[] = [];
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.preResolvedTip && Math.abs(item.tipNormal.z) < 0.25) continue;
            if (item.preResolvedTip) preResolvedTips.push(item.tipPos);
            else regularTips.push(item.tipPos);
        }
        if (preResolvedTips.length >= 8) {
            prefetchSurfaceNormalsForTips(mesh, autoSettings, preResolvedTips, fanSynthesisOpts, {
                extractCap: effective.leafCapOrbit,
                leafRimSlackDeg: effective.leafRimSlackDeg,
                anchorAtRadiusZero: true,
            });
        }
        if (regularTips.length >= 8) {
            prefetchSurfaceNormalsForTips(mesh, autoSettings, regularTips, fanSynthesisOpts, {
                extractCap: effective.leafCapOrbit,
                leafRimSlackDeg: effective.leafRimSlackDeg,
            });
        }
    }
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        let tipPos = item.tipPos;
        let tipNormal = item.tipNormal;
        if (resolveForFan && effective) {
            const skipRaycast = Boolean(item.preResolvedTip && Math.abs(item.tipNormal.z) < 0.25);
            if (!skipRaycast) {
                const resolved = resolveSurfaceNormal(
                    item.tipPos,
                    mesh,
                    fanSynthesisOpts,
                    {
                        extractCap: effective.leafCapOrbit,
                        leafRimSlackDeg: effective.leafRimSlackDeg,
                        ...(item.preResolvedTip ? { anchorAtRadiusZero: true } : {}),
                    },
                );
                if (!item.preResolvedTip || (resolved.hit && Math.abs(resolved.point.z - item.tipPos.z) <= 0.35)) {
                    tipPos = resolved.point;
                    tipNormal = resolved.hit ? resolved.normal : item.tipNormal;
                }
            }
        }
        const cappedTip = item.tipDiameterMm !== undefined
            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, item.tipDiameterMm)
            : band.tipContactDiameterMm;
        for (const shaftDiameterMm of shaftDiameters) {
            queries.push({
                tipPos,
                tipNormal,
                shaftDiameterMm,
                tipContactDiameterMm: cappedTip,
                tipLengthMm: band.tipLengthMm,
                tipPenetrationMm: band.tipPenetrationMm,
                manual: false,
            });
        }
    }
    prefetchBranchConePlacements({ mesh, settings, queries });
}

/**
 * Predict the tip a candidate going through `placeOneCandidate` will hand to
 * `fanLeafToHost`: the candidate is normal-resolved first, possibly anchored,
 * then the fan resolves that placed tip once more before looking up its branch
 * cone. Prefetching that exact point lands the cache entry the fan reads.
 */
function predictionFanTipsForCandidates(
    candidates: ReadonlyArray<CandidatePoint>,
    mesh: THREE.Mesh,
    autoSettings: Partial<AutoSupportSettings>,
    synthesisOptions: PlacementNormalSynthesisOptions | undefined,
    preResolvedCandidates?: WeakSet<CandidatePoint>,
): Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> {
    const supportSettings = getSettings();
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: supportSettings.devToolsEnabled,
        leafRimSlackDeg: supportSettings.devTools?.leafRimSlackDeg,
    });
    const band = activeSizingBand(autoSettings);
    const fanSynthesisOpts = buildPlacementNormalSynthesisOptions(
        effective.mode,
        band.tipContactDiameterMm,
    );
    const sdf = getOrCreateSDFCache(mesh);
    const out: Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> = [];
    const preNormalTips: Vec3[] = [];
    const preAnchorZeroTips: Vec3[] = [];
    for (const candidate of candidates) {
        if (candidate.interior || preResolvedCandidates?.has(candidate)) continue;
        if (candidate.source === 'minima' || candidate.source === 'intersection') {
            preAnchorZeroTips.push(candidate.tipPos);
        } else {
            preNormalTips.push(candidate.tipPos);
        }
    }
    if (preNormalTips.length >= 8) {
        prefetchSurfaceNormalsForTips(mesh, autoSettings, preNormalTips, synthesisOptions);
    }
    if (preAnchorZeroTips.length >= 8) {
        prefetchSurfaceNormalsForTips(mesh, autoSettings, preAnchorZeroTips, synthesisOptions, { anchorAtRadiusZero: true });
    }
    const stage1: Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> = [];
    for (const candidate of candidates) {
        if (candidate.interior) continue;
        const preResolved = Boolean(preResolvedCandidates?.has(candidate));
        const resolved = preResolved
            ? { point: candidate.tipPos, normal: candidate.tipNormal, hit: true }
            : resolveSurfaceNormal(
                candidate.tipPos,
                mesh,
                synthesisOptions,
                (candidate.source === 'minima' || candidate.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
            );
        const keepDiscreteAnchor = !preResolved
            && candidate.source !== 'overhang'
            && !candidate.gridPoint
            && resolved.hit
            && (
                Math.hypot(resolved.point.x - candidate.tipPos.x, resolved.point.y - candidate.tipPos.y) > 0.22
                || Math.abs(resolved.point.z - candidate.tipPos.z) > 0.10
            );
        const tipPos = keepDiscreteAnchor ? candidate.tipPos : resolved.point;
        const tipNormal = resolved.normal;
        let tipDiameterMm = candidate.tipDiameterMm;
        if (
            !preResolved
            && resolved.hit
            && (
                Math.hypot(tipPos.x - candidate.tipPos.x, tipPos.y - candidate.tipPos.y) > 0.01
                || Math.abs(tipPos.z - candidate.tipPos.z) > 0.01
            )
        ) {
            const capped = { ...candidate, tipPos, tipNormal };
            applyContactTipCap(capped, sdf, autoSettings.tipContactMarginScale, autoSettings);
            if (capped.tipDiameterMm !== undefined
                && (tipDiameterMm === undefined || capped.tipDiameterMm < tipDiameterMm)) {
                tipDiameterMm = capped.tipDiameterMm;
            }
        }
        stage1.push({ tipPos, tipNormal, tipDiameterMm });
    }
    if (stage1.length >= 8) {
        prefetchSurfaceNormalsForTips(
            mesh,
            autoSettings,
            stage1.map((s) => s.tipPos),
            fanSynthesisOpts,
            {
                extractCap: effective.leafCapOrbit,
                leafRimSlackDeg: effective.leafRimSlackDeg,
            },
        );
    }
    for (const s of stage1) {
        const fanResolved = resolveSurfaceNormal(
            s.tipPos,
            mesh,
            fanSynthesisOpts,
            {
                extractCap: effective.leafCapOrbit,
                leafRimSlackDeg: effective.leafRimSlackDeg,
            },
        );
        const diameterPart = s.tipDiameterMm !== undefined ? { tipDiameterMm: s.tipDiameterMm } : {};
        // Merge-branch paths build at the placed tip; island fans resolve once
        // more before building. Seed both keys in the same batch.
        out.push({ tipPos: s.tipPos, tipNormal: s.tipNormal, ...diameterPart });
        out.push({ tipPos: fanResolved.point, tipNormal: fanResolved.normal, ...diameterPart });
    }
    return out;
}

function prefetchPlacementCandidateCones(
    mesh: THREE.Mesh | undefined,
    autoSettings: Partial<AutoSupportSettings>,
    candidates: ReadonlyArray<CandidatePoint>,
    synthesisOptions: PlacementNormalSynthesisOptions | undefined,
    preResolvedCandidates?: WeakSet<CandidatePoint>,
    hostDiametersMm?: readonly number[],
): void {
    if (!mesh || candidates.length < 4) return;
    const items = predictionFanTipsForCandidates(candidates, mesh, autoSettings, synthesisOptions, preResolvedCandidates);
    if (items.length > 0) {
        prefetchBranchConesForTips(mesh, autoSettings, items, hostDiametersMm ? { hostDiametersMm } : undefined);
    }
}

type HostedBranchPrecheck = (candidate: {
    firstJointPos: Vec3;
    approachJointPos?: Vec3;
    socketPos: Vec3;
    shaftDiameterMm: number;
    cone: ContactCone;
}) => 'ok' | 'angle' | 'cross';

function buildHostedBranch(
    input: Omit<BranchBuildInput, 'shaftDiameterMm'>,
    bandShaftMm: number,
    hostDiameterMm: number,
    rejected: (built: BranchBuildResult) => boolean,
    autoSettings?: Partial<AutoSupportSettings>,
    cache?: HostedBranchCacheContext,
    precheck?: HostedBranchPrecheck,
    onRejectReason?: (reason: 'blocked' | 'angle' | 'cross') => void,
): BranchBuildResult | null {
    const blockedTip = cache
        ? (cache.tipBlocked ??= isSupportBlockedContactPoint(input.modelId, input.mesh, input.tipPos.x, input.tipPos.y, input.tipPos.z))
        : isSupportBlockedContactPoint(input.modelId, input.mesh, input.tipPos.x, input.tipPos.y, input.tipPos.z);
    if (blockedTip) {
        onRejectReason?.('blocked');
        return null;
    }
    const hostRatio = autoSettings?.memberHostShaftRatio
        ?? getSettings().autoSupport?.memberHostShaftRatio
        ?? AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.defaultValue;
    const flooredShaftMm = memberShaftDiameterMm(bandShaftMm, hostDiameterMm, hostRatio);

    const resolveCachedConeForShaft = (shaftMm: number): {
        conePlacement?: BranchConePlacementResult;
        settings?: SupportSettings;
    } => {
        if (!cache) return {};
        const s = cache.settings;
        const contactDia = input.tipProfile?.contactDiameterMm
            ?? input.tipContactDiameterMm
            ?? s.tip.contactDiameterMm;
        const effShaft = Math.max(contactDia, shaftMm);
        const effBodyDia = Math.max(
            contactDia,
            Math.min(input.tipProfile?.bodyDiameterMm ?? s.tip.bodyDiameterMm, effShaft),
        );
        let conePlacement = cache.coneByBodyDia.get(effBodyDia);
        if (!conePlacement) {
            conePlacement = resolveBranchConePlacement({
                tipPos: input.tipPos,
                tipNormal: input.tipNormal,
                mesh: input.mesh,
                shaftDiameterMm: shaftMm,
                tipContactDiameterMm: input.tipContactDiameterMm,
                tipLengthMm: input.tipLengthMm,
                tipPenetrationMm: input.tipPenetrationMm,
                settings: s,
                tipProfile: input.tipProfile,
                manual: false,
            });
            cache.coneByBodyDia.set(effBodyDia, conePlacement);
        }
        return { conePlacement, settings: s };
    };

    const resolveSettingsHexForShaft = (shaftMm: number): string | undefined => {
        if (!cache) return undefined;
        let settingsCodeHex = cache.hexByShaftDia.get(shaftMm);
        if (settingsCodeHex === undefined) {
            settingsCodeHex = encodeSupportSettingsHex(applySizingOverridesToSettings(cache.settings, {
                shaftDiameterMm: shaftMm,
                tipContactDiameterMm: input.tipContactDiameterMm,
                tipLengthMm: input.tipLengthMm,
                tipPenetrationMm: input.tipPenetrationMm,
                rootsDiameterMm: input.rootsDiameterMm,
            }));
            cache.hexByShaftDia.set(shaftMm, settingsCodeHex);
        }
        return settingsCodeHex;
    };

    const tryBuildForShaft = (shaftMm: number): { built: BranchBuildResult | null; terminal: boolean } => {
        const ctx = resolveCachedConeForShaft(shaftMm);
        const conePlacement = ctx.conePlacement;
        if (conePlacement) {
            if (conePlacement.blocked || trunkContactConeRejectionKind(conePlacement.cone) !== null) {
                const allBlocked = Boolean(cache && bandShaftMm >= cache.settings.tip.bodyDiameterMm);
                if (allBlocked && cache) {
                    cache.allBranchesBlocked = true;
                }
                onRejectReason?.('blocked');
                return { built: null, terminal: allBlocked };
            }
            const contactDia = input.tipProfile?.contactDiameterMm
                ?? input.tipContactDiameterMm
                ?? (ctx.settings ?? getSettings()).tip.contactDiameterMm;
            const effShaft = Math.max(contactDia, shaftMm);
            if (input.mesh && hostedBranchSegmentsBlockedBySDF(input.parentKnot.pos, conePlacement, effShaft, input.mesh)) {
                onRejectReason?.('blocked');
                return { built: null, terminal: false };
            }
            if (precheck) {
                const wp = computeHostedBranchWaypoints(input.parentKnot.pos, conePlacement);
                const preStatus = precheck({
                    firstJointPos: wp.middlePos,
                    approachJointPos: wp.approachPos,
                    socketPos: conePlacement.socketPos,
                    shaftDiameterMm: effShaft,
                    cone: conePlacement.cone,
                });
                if (preStatus !== 'ok') {
                    onRejectReason?.(preStatus);
                    return { built: null, terminal: true };
                }
            }
        }
        const settingsCodeHex = resolveSettingsHexForShaft(shaftMm);
        const built = buildBranchData({
            ...input,
            manual: false,
            shaftDiameterMm: shaftMm,
            ...(ctx.settings ? { settings: ctx.settings } : {}),
            ...(settingsCodeHex ? { settingsCodeHex } : {}),
            ...(conePlacement ? { precomputedConePlacement: conePlacement } : {}),
        });
        if (rejected(built)) {
            onRejectReason?.('blocked');
            return { built: null, terminal: false };
        }
        return { built, terminal: true };
    };

    const floored = tryBuildForShaft(flooredShaftMm);
    if (floored.built) return floored.built;
    if (floored.terminal || flooredShaftMm <= bandShaftMm) return null;
    return tryBuildForShaft(bandShaftMm).built;
}

export interface LeafPromotionResult {
    draft: SupportState;
    promoted: boolean;
    reason?: 'missingLeaf' | 'missingKnot' | 'buildFailed' | 'unstable' | 'crosses';
}

/** Host entity that owns a knot's parent shaft, inside the draft (the global
 *  lookup cannot see an uncommitted draft). */
function shaftOwnerInDraft(draft: SupportState, shaftId: string): string {
    if (draft.trunks[shaftId] || draft.branches[shaftId] || draft.sticks[shaftId]
        || draft.kickstands[shaftId] || draft.stumps[shaftId]) {
        return shaftId;
    }
    const prefixed = parsePrefixedSegmentId(shaftId);
    if (prefixed) return prefixed.entityId;
    const collections = [draft.trunks, draft.branches, draft.sticks, draft.kickstands, draft.stumps];
    for (const collection of collections) {
        for (const entity of Object.values(collection ?? {})) {
            if ((entity.segments ?? []).some((segment: { id: string }) => segment.id === shaftId)) return entity.id;
        }
    }
    return shaftId;
}

/**
 * Replace an overloaded leaf with a branch on the same host knot.
 *
 * A leaf is a bare tapered cone with no shaft, so neither thickening (the cone
 * body caps) nor bracing (a brace needs a shaft to knot onto) can fix it. The
 * branch keeps the same parent knot and contact point but gains real segments,
 * which the reinforcement loop can then thicken or the brace loop can tie.
 * The replacement frees and reuses one host attachment, so host capacity is
 * unchanged.
 */
export function promoteOverloadedLeaf(
    draft: SupportState,
    leafId: string,
    mesh: THREE.Mesh | undefined,
    autoSettings: Partial<AutoSupportSettings>,
): LeafPromotionResult {
    const leaf = draft.leaves[leafId];
    if (!leaf) return { draft, promoted: false, reason: 'missingLeaf' };
    const knot = draft.knots[leaf.parentKnotId];
    if (!knot) return { draft, promoted: false, reason: 'missingKnot' };

    const band = activeSizingBand(autoSettings);
    const tipNormal = leaf.contactCone.surfaceNormal ?? leaf.contactCone.normal;
    try {
        const built = buildHostedBranch(
            {
                tipPos: leaf.contactCone.pos,
                tipNormal,
                modelId: leaf.modelId,
                parentKnot: knot,
                mesh,
                tipContactDiameterMm: leaf.contactCone.profile?.contactDiameterMm
                    ?? band.tipContactDiameterMm,
                tipLengthMm: band.tipLengthMm,
                tipPenetrationMm: band.tipPenetrationMm,
                rootsDiameterMm: band.rootDiameterMm,
            },
            band.shaftDiameterMm,
            knot.diameter ?? band.shaftDiameterMm,
            (attempt) => Boolean(attempt.supportData.error)
                || Boolean(mesh && branchCollidesWithSDF(attempt.branch, mesh)),
            autoSettings,
        );
        if (!built) return { draft, promoted: false, reason: 'buildFailed' };
        if (branchDepartureShaftExceedsStability(
            built.branch,
            knot.pos,
            Math.min(50, memberMaxAngleFromVerticalDeg(false)),
            band.shaftDiameterMm,
        )) {
            return { draft, promoted: false, reason: 'unstable' };
        }
        if (branchPathCrossesSupports(
            built.branch,
            draft,
            shaftOwnerInDraft(draft, knot.parentShaftId),
            undefined,
            leafId,
            knot.pos,
        )) {
            return { draft, promoted: false, reason: 'crosses' };
        }

        built.branch.origin = leaf.origin ?? 'overhang';
        if (leaf.generatedBy) built.branch.generatedBy = leaf.generatedBy;
        let next = draftRemoveEntity(draft, 'leaf', leafId);
        next = draftAddEntity(next, 'branch', built.branch);
        return { draft: next, promoted: true };
    } catch {
        return { draft, promoted: false, reason: 'buildFailed' };
    }
}

/**
 * Promote an overloaded stretched `leaf` or `branch` (with no child attachments)
 * into a 2nd standalone plate-rooted `Trunk`, detaching it and any unused
 * parent knot before routing straight or via silhouette dogleg.
 */
export function tryPromoteMemberToStandaloneTrunk(
    draft: SupportState,
    entityKind: 'leaf' | 'branch',
    entityId: string,
    options?: {
        resolvedMesh?: THREE.Mesh;
        autoSettings?: Partial<AutoSupportSettings>;
        modelCtx?: ModelSizingContext;
        synthesisMaxAngleDeg?: number;
        synthesisGridConfig?: TreeSynthesisGridConfig;
        gridEnabled?: boolean;
        cavityTester?: CavityTester;
    },
): { draft: SupportState; promoted: boolean; trunkId?: string; reason?: string } {
    const member = entityKind === 'leaf' ? draft.leaves[entityId] : draft.branches[entityId];
    if (!member) return { draft, promoted: false, reason: 'missingMember' };
    if (entityKind !== 'leaf' && countAttachmentsOnHost(entityKind, entityId, draft) > 0) {
        return { draft, promoted: false, reason: 'hasAttachments' };
    }
    const parentKnot = draft.knots[member.parentKnotId];
    if (!parentKnot) return { draft, promoted: false, reason: 'missingKnot' };
    const contactCone = member.contactCone;
    if (!contactCone) return { draft, promoted: false, reason: 'missingContactCone' };

    const tipPos = contactCone.pos;
    if (isSupportBlockedContactPoint(member.modelId, options?.resolvedMesh, tipPos.x, tipPos.y, tipPos.z)) {
        return { draft, promoted: false, reason: 'blockedContact' };
    }
    const hOffset = Math.hypot(tipPos.x - parentKnot.pos.x, tipPos.y - parentKnot.pos.y);
    const span3d = Math.hypot(
        tipPos.x - parentKnot.pos.x,
        tipPos.y - parentKnot.pos.y,
        tipPos.z - parentKnot.pos.z,
    );
    if (hOffset < 3.2 && span3d < 4.5) {
        return { draft, promoted: false, reason: 'compactSpan' };
    }

    let draftWithoutOld = draftRemoveEntity(draft, entityKind, entityId);
    if (!isKnotReferenced(draftWithoutOld, member.parentKnotId)) {
        draftWithoutOld = draftRemovePrimitive(draftWithoutOld, 'knots', member.parentKnotId);
    }

    const resolvedMesh = options?.resolvedMesh;
    const autoSettings = options?.autoSettings;
    const gridEnabled = Boolean(options?.gridEnabled);
    const cavityTester = options?.cavityTester;
    const band = activeSizingBand(autoSettings);
    const tipNormal = contactCone.surfaceNormal ?? contactCone.normal;
    const minRootSpacingSq = 1.8 * 1.8;

    const acceptCandidateTrunk = (root: Roots, trunk: Trunk): boolean => {
        for (const existingRoot of Object.values(draftWithoutOld.roots)) {
            if (existingRoot.modelId !== member.modelId) continue;
            const dx = existingRoot.transform.pos.x - root.transform.pos.x;
            const dy = existingRoot.transform.pos.y - root.transform.pos.y;
            if (dx * dx + dy * dy < minRootSpacingSq) return false;
        }
        if (resolvedMesh && isHostShaftBlocked(trunk, resolvedMesh)) return false;
        const paths = rawCavityPaths(trunk, root.transform.pos);
        if (cavityTester && crossesCavityBoundary(paths, cavityTester, member.modelId)) return false;
        const trunkRadius = (trunk.segments[0]?.diameter ?? band.shaftDiameterMm) * 0.5;
        for (const p of paths) {
            if (leafConeCrossesSupports(p.start, p.end, trunkRadius, trunkRadius, draftWithoutOld, null, { marginMm: 0 })) {
                return false;
            }
        }
        return true;
    };

    const commitStandalone = (root: Roots, trunk: Trunk) => {
        const nextTrunk: Trunk = {
            ...trunk,
            origin: member.origin ?? 'overhang',
            ...(member.generatedBy ? { generatedBy: member.generatedBy } : {}),
        };
        let next = draftAddPrimitive(draftWithoutOld, 'roots', root);
        next = draftAddEntity(next, 'trunk', nextTrunk);
        return { draft: next, promoted: true, trunkId: nextTrunk.id };
    };

    try {
        const overrides = {
            tipContactDiameterMm: contactCone.profile?.contactDiameterMm ?? band.tipContactDiameterMm,
            tipBodyDiameterMm: contactCone.profile?.bodyDiameterMm ?? band.shaftDiameterMm,
            shaftDiameterMm: band.shaftDiameterMm,
            rootsDiameterMm: band.rootDiameterMm,
        };
        const straight = buildTrunkData({
            tipPos,
            tipNormal,
            modelId: member.modelId,
            mesh: resolvedMesh,
            overrides,
            isPreview: false,
            ignoreGrid: !gridEnabled,
        });
        if (!straight.error && straight.root && straight.trunk && acceptCandidateTrunk(straight.root, straight.trunk)) {
            return commitStandalone(straight.root, straight.trunk);
        }

        if (resolvedMesh) {
            const fullAutoSettings: AutoSupportSettings = normalizeAutoSupportSettings(autoSettings);
            const dogleg = buildSilhouetteDoglegCore({
                candidate: {
                    id: `stress-promote-${entityId}`,
                    tipPos: { ...tipPos },
                    tipNormal: { ...tipNormal },
                    modelId: member.modelId,
                    source: 'overhang',
                    islandAreaMm2: 1.0,
                    zHeight: tipPos.z,
                    priority: 0,
                    preResolved: true,
                    tipDiameterMm: contactCone.profile?.contactDiameterMm,
                },
                draftForRoots: draftWithoutOld,
                resolvedMesh,
                autoSettings: fullAutoSettings,
                modelCtx: options?.modelCtx,
                synthesisMaxAngleDeg: options?.synthesisMaxAngleDeg ?? memberMaxAngleFromVerticalDeg(gridEnabled),
                synthesisGridConfig: options?.synthesisGridConfig,
                gridEnabled,
                cavityTester,
            });
            if (dogleg && acceptCandidateTrunk(dogleg.root, dogleg.trunk)) {
                return commitStandalone(dogleg.root, dogleg.trunk);
            }
        }
        return { draft, promoted: false, reason: 'noClearTrunkRoute' };
    } catch {
        return { draft, promoted: false, reason: 'buildFailed' };
    }
}

/** Consolidation fallback: when the straight fan leaf is blocked by the
 *  model (or another support), attach the standalone trunk to the steepest
 *  eligible host sample as a ROUTED BRANCH — its shaft and cone
 *  re-placement can go around an obstruction a straight cone cannot. */
export function buildConsolidationBranch(args: {
    tip: { x: number; y: number; z: number };
    tipNormal: { x: number; y: number; z: number };
    modelId: string;
    pool: FanShaftPoint[];
    pruned: SupportState;
    mesh: THREE.Mesh | undefined;
    radiusMm: number;
    maxAttachments: number;
    knotId: string;
    /** Hosts still standing in `pruned` that this link replaces; see
     *  `leafPathCrossesSupports`. */
    excludeHostIds?: ReadonlySet<string>;
    autoSettings?: Partial<AutoSupportSettings>;
    tipDiameterMm?: number;
    gridEnabled?: boolean;
    origin?: SupportOrigin;
}): { draft: SupportState; branchId: string; kind: AttachmentKind } | null {
    const { tip, tipNormal, modelId, pool, pruned, mesh, radiusMm, maxAttachments, knotId, excludeHostIds, autoSettings, tipDiameterMm, gridEnabled, origin } = args;

    // Steepest eligible host sample (≤ the branch-angle rule from vertical —
    // the leaf fan's cap is looser). Steepest, not nearest: the contact cone
    // is clamped to the surface normal, so the shaft loses its last couple of
    // millimeters of rise to the cone bend and a link picked at the angle cap
    // always leaves the host a few degrees too flat. Reaching further down the
    // shaft buys that rise back; the angle cap keeps the link short anyway.
    const bandShaftDiaMm = activeSizingBand(autoSettings).shaftDiameterMm;
    const maxBranchBuckleMm = maxEulerBucklingSpanMm(bandShaftDiaMm);
    let best: FanShaftPoint | null = null;
    let bestAngleDeg = Infinity;
    let currentHostId: string | null = null;
    let currentHostModelId: string | undefined;
    for (const sp of pool) {
        // Same rule as the leaf fan: only this model's shafts can host.
        // Resolved once per host: the pool holds samples in host order.
        if (sp.hostId !== currentHostId) {
            currentHostId = sp.hostId;
            currentHostModelId = excludeHostIds?.has(sp.hostId)
                ? undefined
                : hostEntityOf(pruned, sp.hostTypeId, sp.hostId)?.modelId;
        }
        if (currentHostModelId !== modelId) continue;
        const ddx = sp.pos.x - tip.x;
        const ddy = sp.pos.y - tip.y;
        const ddz = sp.pos.z - tip.z;
        const spanSq = ddx * ddx + ddy * ddy + ddz * ddz;
        if (spanSq > radiusMm * radiusMm) continue;
        const spanMm = Math.sqrt(spanSq);
        if (spanMm > maxBranchBuckleMm) continue;
        const vDist = tip.z - sp.pos.z;
        if (vDist < 1.5) continue;
        const angleDeg = (Math.atan2(Math.hypot(ddx, ddy), vDist) * 180) / Math.PI;
        const maxAllowedAngle = maxStableAngleForSpanDeg(spanMm, Math.min(50, memberMaxAngleFromVerticalDeg(gridEnabled)), bandShaftDiaMm);
        if (angleDeg > maxAllowedAngle) continue;
        if (angleDeg < bestAngleDeg) {
            bestAngleDeg = angleDeg;
            best = sp;
        }
    }
    if (!best) return null;
    if (maxAttachments > 0 && isHostAtAttachmentCapacity(best.hostTypeId, best.hostId, maxAttachments, pruned)) return null;

    const parentKnot = {
        id: freeKnotId(pruned, knotId),
        parentShaftId: best.segmentId ?? best.hostId,
        t: best.t,
        pos: best.pos,
        diameter: best.diameter + 0.125,
    };

    try {
        const band = activeSizingBand(autoSettings);
        const cappedTip = tipDiameterMm !== undefined
            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, tipDiameterMm)
            : undefined;
        const built = buildHostedBranch(
            {
                tipPos: tip,
                tipNormal,
                modelId,
                parentKnot,
                mesh,
                tipContactDiameterMm: cappedTip ?? band.tipContactDiameterMm,
                tipLengthMm: band.tipLengthMm,
                tipPenetrationMm: band.tipPenetrationMm,
                rootsDiameterMm: band.rootDiameterMm,
            },
            band.shaftDiameterMm,
            best.diameter,
            (attempt) => Boolean(attempt.supportData.error)
                || Boolean(mesh && branchCollidesWithSDF(attempt.branch, mesh)),
            autoSettings,
        );
        if (!built) return null;
        if (branchDepartureShaftExceedsStability(built.branch, parentKnot.pos, Math.min(50, memberMaxAngleFromVerticalDeg(gridEnabled)), bandShaftDiaMm)) return null;
        if (branchPathCrossesSupports(built.branch, pruned, best.hostId, excludeHostIds, undefined, parentKnot.pos)) return null;

        if (cappedTip !== undefined && built.branch.contactCone) {
            built.branch.contactCone = applyExplicitTipCapToCone(built.branch.contactCone, cappedTip);
        }
        let d = draftAddPrimitive(pruned, 'knots', parentKnot);
        built.branch.origin = origin ?? 'overhang';
        const memberTypeId = builtMemberTypeId(built.branch);
        d = draftAddEntity(d, memberTypeId, built.branch);
        return { draft: d, branchId: built.branch.id, kind: memberTypeId };
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Pipeline helpers
// ---------------------------------------------------------------------------

/**
 * Phase labels for the run's own timing breakdown. The `auto:` prefix keeps
 * them apart from the inner placement measurements the perf module already
 * collects, so one frame carries both the coarse breakdown and the detail.
 */
const TIMING_PREFIX = 'auto:';

/** Start timing one of the run's phases. */
function timingStart(phase: string): void {
    perfMark(TIMING_PREFIX + phase);
}

/** End timing one of the run's phases. */
function timingEnd(phase: string): void {
    perfMeasure(TIMING_PREFIX + phase, TIMING_PREFIX + phase);
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** 1234567 -> "1.2M", 45000 -> "45k". */
const compactCount = (value: number): string => (
    value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(0)}k` : String(value)
);

/**
 * Turn the perf frame into the run's timing summary. Coarse phases keep their
 * order; the inner labels are summed and sorted by cost, because the question
 * they answer is "what should I look at first".
 */
function collectTimings(frame: PerfFrame | null): AutoPlaceTimings | null {
    if (!frame) return null;

    const phases: AutoPlaceTimings['phases'] = [];
    const detailTotals = new Map<string, { durationMs: number; calls: number }>();
    for (const phase of frame.phases) {
        if (phase.label.startsWith(TIMING_PREFIX)) {
            phases.push({ label: phase.label.slice(TIMING_PREFIX.length), durationMs: round1(phase.durationMs) });
            continue;
        }
        const entry = detailTotals.get(phase.label) ?? { durationMs: 0, calls: 0 };
        entry.durationMs += phase.durationMs;
        entry.calls += phase.calls ?? 1;
        detailTotals.set(phase.label, entry);
    }

    return {
        totalMs: round1(frame.totalMs),
        phases,
        detail: [...detailTotals]
            .map(([label, entry]) => ({ label, durationMs: round1(entry.durationMs), calls: entry.calls }))
            .sort((a, b) => b.durationMs - a.durationMs),
        // Inner operations only. The coarse phases are tens to hundreds of
        // milliseconds by nature and would every one of them trip the perf
        // module's default threshold, which is a spike detector for the inner
        // work; the summary line is their report.
        spikes: frame.spikes
            .filter((spike) => !spike.phase.startsWith(TIMING_PREFIX))
            .map((spike) => ({
                label: spike.phase,
                durationMs: round1(spike.durationMs),
                thresholdMs: spike.thresholdMs,
            })),
    };
}

/**
 * One line per run, plus a detail line when the perf module measured anything
 * inside it. Greppable as `[AutoSupport] Timing:` in `dragonfruit.log`.
 *
 * Exported because the worker's own logs do not reach the log bridge: the client
 * prints the timing the worker returned, with this same formatter.
 */
export function logAutoPlaceTimings(timings: AutoPlaceTimings | null | undefined): void {
    if (!timings) return;
    const phases = timings.phases
        .map((phase) => `${phase.label} ${phase.durationMs.toFixed(0)}ms`)
        .join(' · ');
    console.log(LOG_PREFIX, `Timing: ${timings.totalMs.toFixed(0)}ms total — ${phases}`);

    if (timings.detail.length > 0) {
        const detail = timings.detail
            .slice(0, 8)
            .map((entry) => `${entry.label} ${entry.durationMs.toFixed(0)}ms/${entry.calls}x`)
            .join(' · ');
        console.log(LOG_PREFIX, `Timing detail: ${detail}`);
    }
    if (timings.router) {
        const router = timings.router;
        const per = (value: number) => (value / Math.max(1, router.placements)).toFixed(1);
        console.log(LOG_PREFIX,
            `Timing router: ${router.placements} placements · per placement ` +
            `${per(router.conesTested)} cones (${per(router.coneGates)} gated) · ` +
            `${per(router.jointSearches)} joint searches (${per(router.jointProbes)} probes) · ` +
            `${per(router.rootsChecks)} roots checks (${per(router.rootsSamples)} samples) · ` +
            `${per(router.baseCandidates)} base candidates` +
            (Object.keys(router.jointOutcomes).length > 0
                ? ` — joint searches: ${Object.entries(router.jointOutcomes)
                    .sort((a, b) => b[1] - a[1])
                    .map(([outcome, count]) => `${outcome} ${count}`)
                    .join(' · ')}`
                : '') +
            (router.foundProbeBuckets.some((count) => count > 0)
                ? ` — found within: ${router.foundProbeBuckets
                    .map((count, index) => (count > 0 ? `≤${64 << index} probes ${count}` : null))
                    .filter(Boolean)
                    .join(' · ')}` +
                (router.maxFoundProbes > 0 ? ` (worst success ${router.maxFoundProbes} probes)` : '')
                : ''));
    }
    if (timings.sdf) {
        console.log(LOG_PREFIX,
            `Timing field: ${compactCount(timings.sdf.cellReads)} cell reads · ` +
            `${compactCount(timings.sdf.bvhQueries)} BVH queries · ` +
            `${compactCount(timings.sdf.cachedCells)} cells cached` +
            (timings.sdf.store ? ` (${timings.sdf.store})` : ''));
    }
    if (timings.spikes.length > 0) {
        // Summarized, not listed: a big model produces hundreds of these and the
        // list buries the lines above it. The distribution is the signal.
        const worst = timings.spikes.reduce((a, b) => (b.durationMs > a.durationMs ? b : a));
        const durations = timings.spikes.map((spike) => spike.durationMs).sort((a, b) => a - b);
        const median = durations[Math.floor(durations.length / 2)];
        const top = [...timings.spikes]
            .sort((a, b) => b.durationMs - a.durationMs)
            .slice(0, 5)
            .map((spike) => `${spike.label} ${spike.durationMs.toFixed(0)}ms`);
        console.warn(LOG_PREFIX,
            `Timing spikes: ${timings.spikes.length} over threshold — worst ${worst.label} ` +
            `${worst.durationMs.toFixed(0)}ms (threshold ${worst.thresholdMs}ms), median ${median.toFixed(0)}ms · ` +
            `top: ${top.join(' · ')}`);
    }
}

/**
 * Run a single candidate through the standard placement pipeline:
 * resolve surface normal → buildTrunkData → decideGridPlacement → commit.
 *
 * When grid mode is disabled, we additionally check whether another
 * trunk already sits within {@link GRIDLESS_MERGE_RADIUS_MM} of this
 * candidate's tip.  If so, the candidate is routed as a branch off
 * that host instead of becoming a standalone trunk — preventing
 * clusters of near-identical vertical supports at the same XY.
 *
 * This is the same sequence used by manual placement clicks.
 * Returns the decision kind so the orchestrator can tally.
 */
/**
 * Contact points for a start that cannot be reached at its raw contact.
 *
 * The recipe is a base support, but the exact voxel contact can sit behind a
 * pocket wall or under a lip. Wiggle across the island's own base footprint
 * (the scan's contact voxels) before giving up: a manual support does exactly
 * this when it clicks a clear spot at the edge of the marked island.
 */
function startContactCandidates(
    island: DetectedIsland,
    mesh: THREE.Mesh | undefined,
    modelId: string,
    areaPerSupportMm2: number,
    synthesisOptions?: PlacementNormalSynthesisOptions,
    options?: {
        tipDiameterMm?: number;
        existingSameLayerTips?: ReadonlyArray<{ x: number; y: number; z: number }>;
    },
): CandidatePoint[] {
    const points: Array<{ x: number; y: number }> = [];
    const existingTips = options?.existingSameLayerTips ?? [];
    let minClearMm = options?.tipDiameterMm !== undefined
        ? Math.max(0.28, 1.25 * options.tipDiameterMm)
        : 0.28;

    if (options?.tipDiameterMm !== undefined) {
        const widthPolicy = resolveStartContactWidthPolicy(island, options.tipDiameterMm, mesh);
        const origin = widthPolicy.origin ?? { x: island.contact.x, y: island.contact.y };
        minClearMm = widthPolicy.minClearanceMm ?? minClearMm;
        if (widthPolicy.minContacts === 2 && widthPolicy.spreadOffsetMm > 0 && widthPolicy.majorAxis) {
            const u = widthPolicy.majorAxis;
            const uMin = { x: -u.y, y: u.x };
            const H = widthPolicy.maxHalfSpanMm ?? Math.max(minClearMm, widthPolicy.spreadOffsetMm);
            if (existingTips.length === 1) {
                const t1 = existingTips[0];
                const s1 = (t1.x - origin.x) * u.x + (t1.y - origin.y) * u.y;
                const s2 = s1 >= 0
                    ? Math.max(-H, Math.min(-widthPolicy.spreadOffsetMm, s1 - minClearMm))
                    : Math.min(H, Math.max(widthPolicy.spreadOffsetMm, s1 + minClearMm));
                points.push({ x: origin.x + u.x * s2, y: origin.y + u.y * s2 });
                for (const dir of [-1, 1]) {
                    const sAlt = Math.max(-H, Math.min(H, s1 + dir * Math.max(minClearMm, 0.7 * H)));
                    points.push({ x: origin.x + u.x * sAlt, y: origin.y + u.y * sAlt });
                }
                if ((widthPolicy.minorWidthMm ?? 0) >= 2.4 * options.tipDiameterMm) {
                    points.push(
                        { x: t1.x + uMin.x * minClearMm, y: t1.y + uMin.y * minClearMm },
                        { x: t1.x - uMin.x * minClearMm, y: t1.y - uMin.y * minClearMm },
                    );
                }
            }
            points.push(
                { x: origin.x + u.x * widthPolicy.spreadOffsetMm, y: origin.y + u.y * widthPolicy.spreadOffsetMm },
                { x: origin.x - u.x * widthPolicy.spreadOffsetMm, y: origin.y - u.y * widthPolicy.spreadOffsetMm },
            );
        } else if (widthPolicy.minContacts === 1) {
            points.push({ x: origin.x, y: origin.y });
        }
    }
    points.push({ x: island.contact.x, y: island.contact.y });
    const voxels = island.contactVoxels;
    if (voxels && voxels.count > 0) {
        const step = Math.max(1, Math.floor(voxels.count / 12));
        for (let i = 0; i < voxels.count; i += step) {
            points.push({ x: footprintX(voxels, i), y: footprintY(voxels, i) });
        }
    } else {
        for (const radius of [0.35, 0.7, 1.05]) {
            for (let k = 0; k < 8; k++) {
                const angle = (k * Math.PI) / 4;
                points.push({
                    x: island.contact.x + Math.cos(angle) * radius,
                    y: island.contact.y + Math.sin(angle) * radius,
                });
            }
        }
    }

    const minSepSq = (0.92 * minClearMm) * (0.92 * minClearMm);
    const farFromExisting = (px: number, py: number): boolean => {
        for (const ex of existingTips) {
            const dx = px - ex.x;
            const dy = py - ex.y;
            if (dx * dx + dy * dy < minSepSq) return false;
        }
        return true;
    };

    const snapToFootprint = (px: number, py: number): { x: number; y: number } | null => {
        if (!voxels || voxels.count === 0) return { x: px, y: py };
        let bestDistSq = Infinity;
        let bestX = px;
        let bestY = py;
        for (let i = 0; i < voxels.count; i++) {
            const vx = footprintX(voxels, i);
            const vy = footprintY(voxels, i);
            const d2 = (px - vx) * (px - vx) + (py - vy) * (py - vy);
            if (d2 < bestDistSq) {
                bestDistSq = d2;
                bestX = vx;
                bestY = vy;
            }
        }
        if (bestDistSq <= 0.35 * 0.35) {
            return { x: px, y: py };
        }
        // Reject off-footprint air points (e.g. hollow C-ring bore interiors) and
        // fall back only to a clear voxel cell on the actual footprint.
        return farFromExisting(bestX, bestY) ? { x: bestX, y: bestY } : null;
    };

    const seen = new Set<string>();
    const candidates: CandidatePoint[] = [];
    for (const rawPoint of points) {
        const point = snapToFootprint(rawPoint.x, rawPoint.y);
        if (!point) continue;
        if (!farFromExisting(point.x, point.y)) continue;
        const key = `${point.x.toFixed(3)}:${point.y.toFixed(3)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const resolved = mesh
            ? resolveSurfaceNormal(
                { x: point.x, y: point.y, z: island.baseZ },
                mesh,
                synthesisOptions,
                isMinimaFamilyIsland(island) ? { anchorAtRadiusZero: true } : undefined,
            )
            : null;
        if (resolved && mesh && (!resolved.hit || Math.abs(resolved.point.z - island.baseZ) > START_SUPPORT_CONSTANTS.sameLayerBandMm)) {
            continue;
        }
        const tipPos = resolved?.hit
            ? { x: resolved.point.x, y: resolved.point.y, z: resolved.point.z }
            : { x: point.x, y: point.y, z: island.baseZ };
        const normal = island.surfaceNormal
            ?? (resolved?.hit ? resolved.normal : null)
            ?? (mesh
                ? closestSurfaceNormal(mesh, new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z), synthesisOptions)
                : null)
            ?? { x: 0, y: 0, z: -1 };
        candidates.push({
            id: `start-${island.id}-${candidates.length}`,
            tipPos,
            tipNormal: normal,
            ...(resolved?.rawNormal ? { surfaceNormal: resolved.rawNormal } : {}),
            ...(resolved?.synthesisRegime ? { synthesisRegime: resolved.synthesisRegime } : {}),
            modelId,
            source: island.source,
            islandAreaMm2: areaPerSupportMm2,
            zHeight: tipPos.z,
            priority: 0,
            gridPoint: false,
            interior: false,
        });
    }
    return candidates;
}

function trunkContactConeRejectionKind(
    cone: ContactCone | undefined,
): 'side-wall' | 'above-tip' | null {
    if (!cone) return null;
    // A standoff disk is part of the rendered contact: when it is lengthened,
    // the tip->socket chord leans too, not only the cone body past the disk.
    let chordIsSideWall = false;
    if (cone.diskLengthOverride !== undefined) {
        const socket = getFinalSocketPosition(cone);
        const cx = socket.x - cone.pos.x;
        const cy = socket.y - cone.pos.y;
        const cz = socket.z - cone.pos.z;
        const cl = Math.hypot(cx, cy, cz);
        chordIsSideWall = cl > 1e-6 && isRenderedConeSideWall({ x: cx / cl, y: cy / cl, z: cz / cl });
    }
    const isSideWall = chordIsSideWall || (cone.normal
        ? isRenderedConeSideWall(cone.normal)
        : (cone.surfaceNormal
            ? isSideWallContact(
                cone.surfaceNormal,
                getSettings().tip.coneAngleMode ?? 'normal',
                getSettings().tip.adaptiveConeAngleOffsetDeg,
            )
            : false));
    if (isSideWall) {
        return 'side-wall';
    }
    // The axis policy's side-wall bound is not the whole geometry: a socket
    // moved by the disk/standoff pass can still lift the cone's body rim over
    // the contact. Validate the cone that will render.
    if (!coneKeepsContactHighest({
        coneAxis: cone.normal,
        socketPos: getFinalSocketPosition(cone),
        tipPos: cone.pos,
        bodyDiameterMm: cone.profile.bodyDiameterMm,
    })) {
        return 'above-tip';
    }
    return null;
}

function trunkContactConeRejectionMessage(
    cone: ContactCone | undefined,
    candidateId: string,
): string | null {
    const kind = trunkContactConeRejectionKind(cone);
    if (kind === 'side-wall') {
        return `Rejected ${candidateId}: side-wall trunk too shallow (cone within ${90 - MAX_SIDE_WALL_CONTACT_LEAN_DEG}° of flat)`;
    }
    if (kind === 'above-tip') {
        return `Rejected ${candidateId}: contact cone rises above its tip after socket placement`;
    }
    return null;
}

function extractBridgeConflict(
    tipIndex: PlacedTipSpatialIndex,
    kind: SupportTypeId,
    entity: unknown,
    defaultTipDiameterMm: number,
    excludeEntityIds?: ReadonlySet<string>,
): PlacedTipEntry | null {
    if (!entity || typeof entity !== 'object') return null;
    const record = entity as Record<string, unknown>;
    for (const endpoint of contactEndpointsFor(kind)) {
        const contact = record[endpoint.field];
        if (!contact || typeof contact !== 'object') continue;
        const c = contact as Record<string, unknown>;
        const pos = c.pos as Vec3 | undefined;
        if (!pos) continue;
        const normal = (c.surfaceNormal as Vec3 | undefined)
            ?? (c.normal as Vec3 | undefined)
            ?? (c.coneAxis as Vec3 | undefined)
            ?? { x: 0, y: 0, z: -1 };
        const dia = endpoint.kind === 'cone'
            ? ((c.profile as { contactDiameterMm?: number; maxContactDiameterMm?: number } | undefined)?.contactDiameterMm ?? defaultTipDiameterMm)
            : (typeof c.contactDiameterMm === 'number' ? c.contactDiameterMm : defaultTipDiameterMm);
        const conflict = tipIndex.findConflict(pos, normal, Math.max(MIN_CONTACT_TIP_DIAMETER_MM, dia) * 0.5, { excludeEntityIds });
        if (conflict) return conflict;
    }
    return null;
}

function unregisterCulledOrphans(
    tipIndex: PlacedTipSpatialIndex,
    draftAfter: SupportState,
    orphans: ReadonlyArray<OrphanInfo>,
): void {
    for (const orphan of orphans) {
        if (!supportEntityById(draftAfter, orphan.kind, orphan.id)) {
            unregisterEntityTips(tipIndex, orphan.id);
        }
    }
}

function isUnresolvedTipInsideMesh(
    mesh: THREE.Mesh,
    tipPos: { x: number; y: number; z: number },
    isMinima: boolean,
): boolean {
    if ((mesh.geometry?.getAttribute('position')?.count ?? 0) === 0) return false;
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    if (sdf.exactSignedDistanceAt(tipPos.x, tipPos.y, tipPos.z) >= -0.035) return false;
    if (!isMinima) return true;
    // Open thin-rim test meshes above a minima report negative SDF below the top skin even in open air;
    // require a real underside surface strictly below tipPos before treating a minima as buried.
    const ray = new THREE.Raycaster(
        new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z - 100),
        new THREE.Vector3(0, 0, 1),
        0,
        99.95,
    );
    return ray.intersectObject(mesh, false).length > 0;
}

function placeOneCandidate(
    candidate: CandidatePoint,
    draft: SupportState,
    autoSettings: AutoSupportSettings | undefined,
    gridHostIds?: ReadonlySet<string>,
    mesh?: THREE.Mesh,
    sizingCtx?: ModelSizingContext,
    /**
     * Place this candidate as if grid mode were off. Set by the retry below, and
     * never by the caller's own request: the run's grid setting still decides
     * whether other candidates are node placements.
     */
    ignoreGrid = false,
    preResolvedCandidates?: WeakSet<CandidatePoint>,
    deferUnstableRoutedTrunk = false,
    cavity?: CavityTester,
    synthesisOptions?: PlacementNormalSynthesisOptions,
    tipIndex?: PlacedTipSpatialIndex,
    precomputedShaftPool?: FanShaftPoint[],
    closurePrecheck?: {
        skipFanIfMaxAngleAtMost?: number;
        bridgeAttempted?: { shaftMm: number; tipMm: number; failed: boolean };
    },
): { kind: PlacementOutcomeKind; draft: SupportState; rejectedReason?: RejectReason; preset?: 'detail' | 'structure' | 'anchor'; entityId?: string; stickCount?: number; fanRefusal?: FanLeafRefusal; mergeRefusal?: 'noHost' | 'rejected'; cavityFanRefusal?: string; gridFallback?: boolean } {
    const supportSettings = getSettings();
    const auto: Partial<AutoSupportSettings> = autoSettings ?? supportSettings.autoSupport ?? {};
    const effective = resolveEffectiveAutoNormalSynthesis(auto, {
        enabled: supportSettings.devToolsEnabled,
        leafRimSlackDeg: supportSettings.devTools?.leafRimSlackDeg,
    });
    const gridEnabled = supportSettings.grid?.enabled === true && !ignoreGrid;
    const snapshot = draft;
    let d = draft;

    // Bypass raycast resolution ONLY for candidates explicitly pre-resolved
    // against model triangles (never gap-*, span-*, perim-*, force-*, or
    // voxel-fallback grid-* candidates).
    const isPreResolved = Boolean(preResolvedCandidates?.has(candidate));
    const resolved = isPreResolved
        ? { point: candidate.tipPos, normal: candidate.tipNormal, hit: true as const, faceIndex: undefined as number | undefined }
        : resolveSurfaceNormal(
            candidate.tipPos,
            mesh,
            synthesisOptions,
            (candidate.source === 'minima' || candidate.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
        );
    const keepDiscreteAnchor = !isPreResolved
        && candidate.source !== 'overhang'
        && !candidate.gridPoint
        && resolved.hit
        && (
            Math.hypot(resolved.point.x - candidate.tipPos.x, resolved.point.y - candidate.tipPos.y) > 0.22
            || Math.abs(resolved.point.z - candidate.tipPos.z) > 0.10
        );
    const tipPos = keepDiscreteAnchor ? candidate.tipPos : resolved.point;
    const tipNormal = resolved.normal;
    // The seed's tip cap was measured at `candidate.tipPos`. If surface
    // resolution moved the contact, the new footprint can be narrower.
    if (
        mesh
        && resolved.hit
        && (
            Math.hypot(tipPos.x - candidate.tipPos.x, tipPos.y - candidate.tipPos.y) > 0.01
            || Math.abs(tipPos.z - candidate.tipPos.z) > 0.01
        )
    ) {
        const capped = { ...candidate, tipPos, tipNormal };
        applyContactTipCap(
            capped,
            getOrCreateSDFCache(mesh),
            auto.tipContactMarginScale,
            auto,
        );
        if (capped.tipDiameterMm !== undefined
            && (candidate.tipDiameterMm === undefined || capped.tipDiameterMm < candidate.tipDiameterMm)) {
            candidate = capped;
        }
    }

    // Determine preset band for analytics + empirical sizing.
    const area = candidate.islandAreaMm2;
    const preset = presetForArea(area);

    // Every automatic contact path funnels through here (initial, retry,
    // stabilization, force budget, residual closure): a painted blocker face
    // must never take a contact.
    if (isSupportBlockedContactPoint(candidate.modelId, mesh, tipPos.x, tipPos.y, tipPos.z, resolved.faceIndex)) {
        logPlacement(`Rejected ${candidate.id}: support blocker mask covers this contact face`);
        return { kind: 'reject', rejectedReason: 'grid_reject_collision', preset, draft: d };
    }

    if (mesh && !resolved.hit && isUnresolvedTipInsideMesh(mesh, tipPos, candidate.source === 'minima' || candidate.source === 'intersection')) {
        logPlacement(`Rejected ${candidate.id}: unresolved tip inside mesh (SDF < -0.035)`);
        return { kind: 'reject', rejectedReason: 'grid_reject_collision', preset, draft: d };
    }

    const defaultTipDiaMm = activeSizingBand(auto).tipContactDiameterMm;
    const tipRadiusMm = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm ?? defaultTipDiaMm) * 0.5;
    const relaxedProtectedPacking = isPolicyProtectedCandidate(candidate, {
        supportAllIslands: Boolean(auto.supportAllIslands),
        supportAllMinimaIslands: Boolean(auto.supportAllMinimaIslands),
    });
    let supersededConflict: PlacedTipEntry | null = null;
    if (tipIndex) {
        const conflict = tipIndex.findConflict(tipPos, tipNormal, tipRadiusMm, { relaxedProtectedPacking });
        if (conflict) {
            if (canSupersedeOverhangLeaf(d, conflict, tipPos.z)) {
                supersededConflict = conflict;
            } else {
                logPlacement(`Rejected ${candidate.id}: already supported by ${conflict.kind} ${conflict.entityId ?? conflict.id}`);
                return { kind: 'reject', rejectedReason: 'already_supported', preset, draft: d };
            }
        }
    }
    const supersededId = supersededConflict?.entityId;
    const supersededExcludeIds = supersededId ? new Set<string>([supersededId]) : undefined;
    const commitPlacementTips = (
        nextDraft: SupportState,
        entityKind: SupportTypeId,
        entity: unknown,
        fallbackDiaMm = defaultTipDiaMm,
    ): SupportState => {
        let committed = nextDraft;
        if (tipIndex) {
            if (supersededId) {
                committed = removeLeafAndUnusedKnot(committed, supersededId);
                unregisterEntityTips(tipIndex, supersededId);
            }
            if (entity) registerEntityTips(tipIndex, entityKind, entity, fallbackDiaMm);
        }
        return committed;
    };

    if (candidate.interior) {
        // Internal support: the only legal shape is a bridge that stays in the
        // cavity. A plate trunk would leave through a wall or a bore, which is
        // what put supports through the shell.
        const band = activeSizingBand(auto);
        const bridgeSizing = sizeParameters(candidate, auto.sizeScale ?? 1, sizingCtx, auto);
        const cappedBridgeTip = candidate.tipDiameterMm !== undefined
            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm)
            : (bridgeSizing.tipContactDiameterMm ?? band.tipContactDiameterMm);
        const bridge = mesh
            ? buildCavityBridge(tipPos, tipNormal, candidate.modelId, mesh, {
                shaftDiameterMm: bridgeSizing.shaftDiameterMm ?? band.shaftDiameterMm,
                tipContactDiameterMm: cappedBridgeTip,
            })
            : null;
        if (bridge && !entityHasBlockedContact(candidate.modelId, mesh, bridge.kind, bridge.entity)) {
            if (tipIndex && extractBridgeConflict(tipIndex, bridge.kind, bridge.entity, cappedBridgeTip, supersededExcludeIds)) {
                logPlacement(`Rejected ${candidate.id}: interior bridge endpoint already supported`);
                return { kind: 'reject', rejectedReason: 'already_supported', preset, draft: d };
            }
            d = commitPlacementTips(draftAddEntity(d, bridge.kind, bridge.entity), bridge.kind, bridge.entity, cappedBridgeTip);
            logPlacement(`${bridge.kind} (interior) ${candidate.id} Z=${candidate.zHeight.toFixed(1)}mm`);
            return { kind: bridge.kind, preset, draft: d, entityId: bridge.entity.id };
        }
        logPlacement(`Rejected ${candidate.id}: interior tip has no cavity surface within reach`);
        return { kind: 'reject', rejectedReason: 'trunk_build_error', preset, draft: d };
    }

    // The fan pool is a walk of every host segment with its 10 samples, and
    // this function asks for it up to three times (island fan, overhang fan,
    // cavity fan) against an unchanged draft. Build it once, lazily — each
    // attempt returns as soon as it succeeds, so nothing mutates in between.
    // Keep only hosts whose plan distance can reach any of those tiers; the
    // widest is the cavity rescue.
    let fanPool: FanShaftPoint[] | null = precomputedShaftPool ?? null;
    const fanPoolRadiusMm = Math.max(
        LEAF_FAN_RADIUS_MM,
        auto.leafFanRadiusMm ?? 0,
        GRID_HOST_FAN_RADIUS_MM,
        CAVITY_FAN_RADIUS_MM,
    );
    const fanShaftPoints = (): FanShaftPoint[] => (fanPool ??= collectHostFanShaftPointsNear(
        draft,
        candidate.modelId,
        { x: tipPos.x, y: tipPos.y },
        fanPoolRadiusMm,
    ));

    // ── Gridless merge check ──────────────────────────────────────
    // Density-grid points force standalone trunks (a flat region needs
    // independent supports, not a bush of branches off one shaft).
    let mergeHostFound = false;
    let fanRefusal: FanLeafRefusal | undefined;
    if (!gridEnabled) {
        // Grid/poisson points fan into ISLAND trunks only (hosts not placed
        // from gridPoint candidates). Only ORGANIC Poisson + coverage-fill
        // points — flat-lattice grid infill and the anchor band stay
        // standalone (peel distribution). A pillar standing next to an island
        // trunk attaches as a leaf instead of duplicating it; grid points
        // never attach to other grid trunks.
        if (candidate.gridPoint && candidate.source === 'overhang' && gridHostIds
            && !candidate.id.startsWith('grid-')) {
            const islandPool = fanShaftPoints()
                .filter((sp) => !gridHostIds.has(sp.hostId));
            if (islandPool.length > 0) {
                const fan = fanLeafToHost(
                    tipPos,
                    candidate.modelId,
                    islandPool,
                    new Set(),
                    `auto-fan-${candidate.id}`,
                    Math.max(MIN_LEAF_FAN_RADIUS_MM, auto.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM),
                    GRID_HOST_FAN_RADIUS_MM,
                    Math.min(auto.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG, memberMaxAngleFromVerticalDeg(gridEnabled)),
                    auto.maxAttachmentsPerTrunk ?? 12,
                    draft,
                    mesh,
                    'overhang',
                    undefined,
                    undefined,
                    undefined,
                    auto,
                    candidate.tipDiameterMm,
                    supersededId,
                    tipIndex ? { tipIndex, excludeEntityIds: supersededExcludeIds, deferTipIndexUpdate: true, allowSupersede: false } : undefined,
                );
                if (fan.ok) {
                    const fanEntity = supportEntityById(fan.draft, fan.kind, fan.entityId);
                    const committedDraft = commitPlacementTips(fan.draft, fan.kind, fanEntity);
                    logPlacement(
                        `${typeWord(fan.kind)} (grid→island) ${candidate.id} → ${typeWord(fan.hostTypeId).toLowerCase()} ${fan.hostId} ` +
                        `dist=${fan.distMm.toFixed(1)}mm angle=${fan.angleDeg.toFixed(0)}°`);
                    return { kind: fan.kind, preset, draft: committedDraft, entityId: fan.entityId };
                }
            }
        }
    }
    // Stabilization anchors attach only while the brace pass is running.
    // Their job is to resist topple, and a member off a rooted host resists
    // the same moment with one plate contact instead of one per tooth. With
    // bracing off nothing else holds that moment, so an anchor stays a
    // standalone buttress and keeps the base it widens; merging it there
    // would trade the only thing resisting the tip for a shorter member.
    // Reinforcement points are ordinary contacts that happen to ring a
    // minima, so they attach like any island contact in either case: the
    // minima's own tip pillar is 2.5mm away, and a crown of leaves on it
    // leaves ONE plate contact instead of seven. Ringing them standalone was
    // the rule until a mini report showed 18 of its 61 bare trunks were ring
    // points, all within 5mm of each other.
    const anchorsMayAttach = candidate.source !== 'stabilization'
        || auto.debugSkipAutoBracing !== true;
    if (!gridEnabled && !candidate.gridPoint && anchorsMayAttach) {
        // Overhang-derived candidates (sub-threshold, non-anchor regions)
        // attach via the regular leaf-fanning path — a standalone straight
        // trunk next to fan leaves reads as a misplaced island support. No
        // host in fan range → fall through to the merge/trunk fallbacks.
        if (candidate.source === 'overhang' && gridHostIds) {
            const fan = fanLeafToHost(
                tipPos,
                candidate.modelId,
                fanShaftPoints(),
                gridHostIds,
                `auto-fan-${candidate.id}`,
                Math.max(MIN_LEAF_FAN_RADIUS_MM, auto.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM),
                GRID_HOST_FAN_RADIUS_MM,
                Math.min(auto.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG, memberMaxAngleFromVerticalDeg(gridEnabled)),
                auto.maxAttachmentsPerTrunk ?? 12,
                draft,
                mesh,
                'overhang',
                undefined,
                undefined,
                undefined,
                auto,
                candidate.tipDiameterMm,
                undefined,
                tipIndex ? { tipIndex, excludeEntityIds: supersededExcludeIds, deferTipIndexUpdate: true, allowSupersede: false } : undefined,
            );
            if (fan.ok) {
                const fanEntity = supportEntityById(fan.draft, fan.kind, fan.entityId);
                const committedDraft = commitPlacementTips(fan.draft, fan.kind, fanEntity);
                logPlacement(
                    `${typeWord(fan.kind)} (fan merge) ${candidate.id} → ${typeWord(fan.hostTypeId).toLowerCase()} ${fan.hostId} ` +
                    `dist=${fan.distMm.toFixed(1)}mm angle=${fan.angleDeg.toFixed(0)}°`);
                return { kind: fan.kind, preset, draft: committedDraft, entityId: fan.entityId };
            }
            fanRefusal = fan.reason;
        }
        let host = findMergeHost(tipPos, candidate.modelId, draft);
        // Island candidates never merge INTO grid trunks: at a junction the
        // island trunk should HOST the grid (the grid pillars convert to fan
        // leaves on it in the consolidation pass), not the reverse — a pillar
        // with a leaf still reads as a pillar.
        if (host && gridHostIds?.has(host.hostId)) {
            host = null;
        }
        if (host) {
            mergeHostFound = true;
            // Find the best attachment point on the host trunk's shaft,
            // below the candidate's tip.  This matches the W-key sprout
            // behaviour: leaves/branches fan from the shaft body, not
            // from the contact tip.
            const hostEntity = hostEntityOf(snapshot, host.hostTypeId, host.hostId);
            let bestKnotPos: { x: number; y: number; z: number } | null = null;
            let bestKnotSegmentId = '';
            let bestKnotT = 0;

            // Attachment point: snap the knot DOWN the host shaft only far
            // enough to reach the 45°-above-horizontal steep minimum — the
            // HIGHEST sample whose rise to the tip is ≥ 45°. A deeper knot
            // makes the leaf nearly parallel to the shaft (a second pillar
            // "floating" next to the trunk — the recent defect); a knot at
            // the junction is the original shallow-branch bug. 45° matches
            // the relaxed leafFanMaxAngleDeg default (was 60°).
            const STEEP_MIN_RISE_DEG = Math.max(
                45,
                90 - memberMaxAngleFromVerticalDeg(gridEnabled),
            );
            const MAX_MERGE_ATTACH_SPAN_MM = 12;
            // Walk the host span in fixed steps from its top and take the FIRST
            // sample that clears the steep minimum: that is the highest legal
            // knot, and the member ends up as short as the rule allows. It used
            // to take the highest of 11 fixed fractions, which on a 20mm shaft
            // lands up to 2mm below the rung it was after — enough to push a
            // member across the 6mm leaf/branch threshold by sampling error
            // alone. A ring contact 2.5mm off its pillar measured 6.9mm instead
            // of its 5.0mm minimum, became a branch, and the branch's first
            // segment left the host at 45° from vertical, which the angle rule
            // refuses — so the contact stood alone. 0.5mm keeps that error well
            // inside the threshold.
            const ATTACH_SEARCH_STEP_MM = 0.5;
            const MAX_ATTACH_SAMPLES = 256;
            let maxRiseDeg = 0;
            if (hostEntity) {
                for (const seg of hostEntity.segments) {
                    // The SAME span the drift check measures against — a knot
                    // placed on any other line is culled as an orphan.
                    const span = hostSegmentSpan(snapshot, hostEntity, seg);
                    if (!span) continue;
                    const { start, end } = span;
                    const spanMm = Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
                    const steps = Math.max(1, Math.min(
                        MAX_ATTACH_SAMPLES,
                        Math.ceil(spanMm / ATTACH_SEARCH_STEP_MM),
                    ));
                    for (let i = steps; i >= 0; i--) {
                        const t = i / steps;
                        const sx = start.x + (end.x - start.x) * t;
                        const sy = start.y + (end.y - start.y) * t;
                        const sz = start.z + (end.z - start.z) * t;
                        const vDist = tipPos.z - sz;
                        if (vDist <= 0) continue;
                        const hDist = Math.hypot(tipPos.x - sx, tipPos.y - sy);
                        if (Math.hypot(hDist, vDist) > MAX_MERGE_ATTACH_SPAN_MM) continue;
                        const riseDeg = (Math.atan2(vDist, hDist) * 180) / Math.PI;
                        if (riseDeg > maxRiseDeg) maxRiseDeg = riseDeg;
                        if (riseDeg < STEEP_MIN_RISE_DEG) continue;
                        if (bestKnotPos === null || sz > bestKnotPos.z) {
                            bestKnotPos = { x: sx, y: sy, z: sz };
                            bestKnotSegmentId = seg.id;
                            bestKnotT = t;
                        }
                        // First legal sample from the top of this segment is the
                        // highest one it can offer.
                        break;
                    }
                }
            }
            if (!bestKnotPos) {
                logPlacement(
                    `Merge skip ${candidate.id}: no steep attachment on host ${host.hostId} ` +
                    `(max rise ${maxRiseDeg.toFixed(0)}° < ${STEEP_MIN_RISE_DEG}° above horizontal)`);
            } else {
                const knotPos = bestKnotPos;
                let knotDiameter = 1.0;
                if (hostEntity && bestKnotSegmentId) {
                    const seg = hostEntity.segments.find(s => s.id === bestKnotSegmentId);
                    if (seg?.diameter) knotDiameter = seg.diameter;
                }
                const parentKnot = {
                    id: freeKnotId(d, `auto-merge-${candidate.id}`),
                    parentShaftId: bestKnotSegmentId || host.hostId,
                    t: bestKnotT,
                    pos: knotPos,
                    // The knot renders at exactly the trunk-joint size when
                    // unselected: the KnotRenderer subtracts the full joint
                    // offset (0.1), while the JointRenderer subtracts 0.075
                    // from a shaft+0.1 joint — so shaft + 0.125 renders at
                    // shaft + 0.025, the joint's own rendered diameter.
                    diameter: knotDiameter + 0.125,
                };
                // Leaf/branch decision on the ACTUAL span the member will
                // bridge (knot → tip). Tip-to-host-tip understates it when
                // the knot sits low on the shaft — a leaf gated on that
                // built 8–11 mm tapered spikes.
                const leafSpanMm = Math.sqrt(
                    (tipPos.x - knotPos.x) ** 2 +
                    (tipPos.y - knotPos.y) ** 2 +
                    (tipPos.z - knotPos.z) ** 2,
                );
                if (leafSpanMm <= MAX_LEAF_SPAN_BEFORE_BRANCH_MM) {
                    // Knot attachment is on the shaft; angle check uses the
                    // actual knot-to-tip geometry for the leaf cone.
                    const hDist = Math.sqrt(
                        (tipPos.x - knotPos.x) ** 2 + (tipPos.y - knotPos.y) ** 2,
                    );
                    const vDist = tipPos.z - knotPos.z;
                    if (vDist <= 0) {
                        logPlacement(
                            `Merge skip ${candidate.id}: knot above tip (kZ=${knotPos.z.toFixed(1)} tZ=${tipPos.z.toFixed(1)})`);
                    } else if (vDist < 1.5) {
                        // Too shallow — fall through to branch.
                        logPlacement(
                            `Leaf (merge) ${candidate.id}: too shallow (vDist=${vDist.toFixed(1)}mm), trying branch...`);
                    } else {
                        try {
                            const cappedTip = candidate.tipDiameterMm !== undefined
                                ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm)
                                : undefined;
                            const mergeBand = activeSizingBand(auto);
                            const tipContactDia = cappedTip ?? mergeBand.tipContactDiameterMm;
                            let leafSurfaceNormal = tipNormal;
                            let mergeCapAnchor: LeafCapAnchor | undefined;
                            if (effective.leafCapOrbit && mesh && tipNormal.z <= LEAF_CAP_DOWNWARD_NZ_LIMIT) {
                                const cap = extractSphericalCapDescriptor(
                                    mesh,
                                    tipPos,
                                    tipNormal,
                                    tipContactDia * 0.5,
                                    effective.leafRimSlackDeg,
                                    _surfaceCapDescriptor,
                                );
                                if (cap.downwardTriCount > 0) {
                                    mergeCapAnchor = buildLeafCapAnchor(tipPos, cap, tipNormal);
                                    if (mergeCapAnchor) {
                                        leafSurfaceNormal = orbitLeafCapAnchorTowardKnot(tipPos, parentKnot.pos, mergeCapAnchor);
                                    }
                                }
                            }
                            const { leaf, supportData: sd } = buildLeafData({
                                tipPos,
                                surfaceNormal: leafSurfaceNormal,
                                modelId: candidate.modelId,
                                parentKnot,
                                // Cone body = the HOST shaft, not the knot —
                                // otherwise the cone's wide base swallows the
                                // junction ball and the knot stays invisible.
                                hostDiameterMm: knotDiameter,
                                tipContactDiameterMm: tipContactDia,
                                tipLengthMm: mergeBand.tipLengthMm,
                                tipPenetrationMm: mergeBand.tipPenetrationMm,
                                mesh,
                                ...(mergeCapAnchor ? { capAnchor: mergeCapAnchor } : {}),
                            });
                            if (cappedTip !== undefined) {
                                leaf.contactCone = applyExplicitTipCapToCone(leaf.contactCone, cappedTip)!;
                            }
                            if (sd.error) {
                                logPlacement(
                                    `Leaf (merge) ${candidate.id}: sd.error, trying branch...`);
                            } else if (mesh && contactConeCollides(parentKnot.pos, leaf.contactCone, mesh)) {
                                logPlacement(
                                    `Leaf (merge) ${candidate.id}: triangle collision, trying branch...`);
                            } else {
                                const cap = auto.maxAttachmentsPerTrunk ?? 12;
                                if (isHostAtAttachmentCapacity(host.hostTypeId, host.hostId, cap, draft)) {
                                    logPlacement(
                                        `Merge skip ${candidate.id}: host ${host.hostId} at capacity (${cap} attachments)`);
                                    // fall through to standalone trunk
                                } else {
                                    d = draftAddPrimitive(d, 'knots', parentKnot);
                                    leaf.origin = hostedOriginForSource(candidate.source);
                                    const memberTypeId = builtMemberTypeId(leaf);
                                    d = commitPlacementTips(draftAddEntity(d, memberTypeId, leaf), memberTypeId, leaf);
                                    const la = (Math.atan2(hDist, vDist) * 180) / Math.PI;
                                    logPlacement(
                                        `Leaf (merge) ${candidate.id} → ${typeWord(host.hostTypeId).toLowerCase()} ${host.hostId} ` +
                                        `span=${leafSpanMm.toFixed(1)}mm angle=${la.toFixed(0)}° kZ=${knotPos.z.toFixed(1)}`);
                                    return { kind: memberTypeId, preset, draft: d, entityId: leaf.id };
                                }
                            }
                        } catch {}
                    }
                } else if (leafSpanMm > MAX_LEAF_SPAN_BEFORE_BRANCH_MM) {
                    // Branch: requires upward angle from knot to tip. Every origin
                    // branches here, overhang included: a leaf is a seg-less
                    // tapered cone, so past MAX_LEAF_SPAN_BEFORE_BRANCH_MM it is a
                    // spindly spike standing next to its trunk rather than a
                    // support — an 11.6mm one came out of this merge path.
                    // `buildConsolidationBranch` has always built overhang-origin
                    // branches, so there is nothing overhang-specific about it.
                    const hDist2 = Math.sqrt(
                        (tipPos.x - knotPos.x) ** 2 + (tipPos.y - knotPos.y) ** 2,
                    );
                    const vDist2 = tipPos.z - knotPos.z;
                    const mergeAngleDeg = (Math.atan2(hDist2, vDist2) * 180) / Math.PI;
                    const mergeBandDiaMm = activeSizingBand(auto).shaftDiameterMm;
                    const maxMergeSpanMm = maxEulerBucklingSpanMm(mergeBandDiaMm);
                    const maxMergeAngleDeg = maxStableAngleForSpanDeg(
                        leafSpanMm,
                        Math.min(50, memberMaxAngleFromVerticalDeg(gridEnabled)),
                        mergeBandDiaMm,
                    );
                    if (leafSpanMm > maxMergeSpanMm || mergeAngleDeg > maxMergeAngleDeg) {
                        logPlacement(
                            `Merge skip ${candidate.id}: cantilever unstable (${mergeAngleDeg.toFixed(0)}° > ${maxMergeAngleDeg.toFixed(0)}° @ span=${leafSpanMm.toFixed(1)}mm)`);
                    } else try {
                        const band = activeSizingBand(auto);
                        const cappedTip = candidate.tipDiameterMm !== undefined
                            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm)
                            : undefined;
                        const built = buildHostedBranch(
                            {
                                tipPos, tipNormal, modelId: candidate.modelId, parentKnot, mesh,
                                tipContactDiameterMm: cappedTip ?? band.tipContactDiameterMm,
                                tipLengthMm: band.tipLengthMm,
                                tipPenetrationMm: band.tipPenetrationMm,
                                rootsDiameterMm: band.rootDiameterMm,
                            },
                            band.shaftDiameterMm,
                            knotDiameter,
                            (attempt) => Boolean(attempt.supportData.error)
                                || Boolean(mesh && branchCollidesWithSDF(attempt.branch, mesh)),
                            auto,
                        );
                        if (!built) {
                            logPlacement(`Branch (merge) ${candidate.id}: collision, falling back`);
                        } else if (branchDepartureShaftExceedsStability(built.branch, knotPos, Math.min(50, memberMaxAngleFromVerticalDeg(gridEnabled)), mergeBandDiaMm)) {
                            logPlacement(
                                `Merge skip ${candidate.id}: shaft leaves the host too flat ` +
                                `(${branchDepartureAngleDeg(built.branch, knotPos).toFixed(0)}° from vertical) span=${leafSpanMm.toFixed(1)}mm`);
                        } else {
                            const cap = auto.maxAttachmentsPerTrunk ?? 12;
                            if (isHostAtAttachmentCapacity(host.hostTypeId, host.hostId, cap, draft)) {
                                logPlacement(
                                    `Merge skip ${candidate.id}: host ${host.hostId} at capacity (${cap} attachments)`);
                                // fall through to standalone trunk
                            } else {
                                if (cappedTip !== undefined && built.branch.contactCone) {
                                    built.branch.contactCone = applyExplicitTipCapToCone(built.branch.contactCone, cappedTip);
                                }
                                d = draftAddPrimitive(d, 'knots', parentKnot);
                                built.branch.origin = hostedOriginForSource(candidate.source);
                                const memberTypeId = builtMemberTypeId(built.branch);
                                d = commitPlacementTips(draftAddEntity(d, memberTypeId, built.branch), memberTypeId, built.branch);
                                const ma = (Math.atan2(hDist2, vDist2) * 180) / Math.PI;
                                logPlacement(
                                    `Branch (merge) ${candidate.id} → ${typeWord(host.hostTypeId).toLowerCase()} ${host.hostId} ` +
                                    `span=${leafSpanMm.toFixed(1)}mm angle=${ma.toFixed(0)}° kZ=${knotPos.z.toFixed(1)}`);
                                return { kind: memberTypeId, preset, draft: d, entityId: built.branch.id };
                            }
                        }
                    } catch (e) {
                        logPlacement(
                            `Merge branch failed for ${candidate.id}, falling back to trunk: ` +
                            `${e instanceof Error ? e.message : String(e)}`);
                    }
                }
            }
        }
    }

    // Empirical sizing: the candidate's own island area drives the tail over
    // the active profile band. No merge-radius cluster summing — dense
    // regions would double-count the same area onto every trunk.
    const overrides = sizeParameters(
        candidate,
        auto.sizeScale ?? 1,
        sizingCtx,
        auto,
    );
    const isSmallIsland = (candidate.source !== 'overhang' && (candidate.islandAreaMm2 ?? 0) < 5) || candidate.zHeight < 15;
    const trunkResult = buildTrunkData({
        tipPos,
        tipNormal,
        modelId: candidate.modelId,
        mesh,
        overrides,
        isPreview: false,
        isSmallIsland,
        ignoreGrid,
    });
    if (candidate.tipDiameterMm !== undefined && trunkResult.trunk.contactCone) {
        trunkResult.trunk = {
            ...trunkResult.trunk,
            contactCone: applyExplicitTipCapToCone(trunkResult.trunk.contactCone, candidate.tipDiameterMm),
        };
    }
    // A pillar through a drain hole is geometrically clear, so the mesh tests
    // cannot refuse it. Treat it like a blocked plate route: re-plan onto a
    // cavity fan/bridge, and reject only if neither can serve the tip without
    // crossing the cavity itself.
    const trunkCrossesCavity = !trunkResult.error && cavity
        ? crossesCavityBoundary(rawCavityPaths(trunkResult.trunk, trunkResult.root?.transform.pos), cavity, candidate.modelId)
        : false;
    // A near-plate type builds different geometry. Its own validation, not an
    // unused out-of-bounds trunk, decides whether that contact can be served.
    const claimedType = !trunkCrossesCavity
        ? selectTypeForPlacement('tipHeight', tipPos.z)
        : null;
    const deferToTypeOverride = claimedType ? Boolean(buildContactOverride(claimedType)) : false;
    const tryFanLeafRescue = (tag: string, maxRadiusMm: number = CAVITY_FAN_RADIUS_MM): {
        outcome?: { kind: PlacementOutcomeKind; draft: SupportState; rejectedReason?: RejectReason; preset?: SizingPreset; entityId?: string; stickCount?: number; fanRefusal?: FanLeafRefusal; mergeRefusal?: 'noHost' | 'rejected'; cavityFanRefusal?: string; gridFallback?: boolean };
        fanRefusalDetail?: string;
    } => {
        if (
            closurePrecheck?.skipFanIfMaxAngleAtMost !== undefined
            && maxRadiusMm === CAVITY_FAN_RADIUS_MM
            && (auto.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG) <= closurePrecheck.skipFanIfMaxAngleAtMost
        ) {
            return {};
        }
        if (!mesh && fanShaftPoints().length === 0) return {};
        try {
            const fan = fanLeafToHost(
                tipPos,
                candidate.modelId,
                fanShaftPoints(),
                gridHostIds ?? new Set<string>(),
                `auto-cavity-fan-${candidate.id}`,
                // The widest search in the pipeline, and the same for a grid
                // host: the alternative to carrying this tip is a
                // model-to-model bridge, which leaves a second scar on the
                // model, and the grid forest's 2.5 mm limit is there to keep
                // ordinary fan leaves off it, not to strand a cavity tip.
                maxRadiusMm,
                maxRadiusMm,
                auto.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
                auto.maxAttachmentsPerTrunk ?? 12,
                draft,
                mesh,
                hostedOriginForSource(candidate.source),
                'steepest',
                MAX_UNBRACED_BRANCH_SPAN_MM,
                undefined,
                auto,
                candidate.tipDiameterMm,
                supersededId,
                tipIndex ? { tipIndex, excludeEntityIds: supersededExcludeIds, deferTipIndexUpdate: true, allowSupersede: false } : undefined,
            );
            if (fan.ok) {
                const fanEntity = supportEntityById(fan.draft, fan.kind, fan.entityId);
                const fanCrossesCavity = cavity && fanEntity
                    ? crossesCavityBoundary(memberCavityPaths(fan.draft, fan.kind, fanEntity), cavity, candidate.modelId)
                    : false;
                if (!fanCrossesCavity) {
                    const committedDraft = commitPlacementTips(fan.draft, fan.kind, fanEntity);
                    const fanKind = typeWord(fan.kind);
                    logPlacement(`${fanKind} (${tag}) ${candidate.id} → ${typeWord(fan.hostTypeId).toLowerCase()} ${fan.hostId} dist=${fan.distMm.toFixed(1)}mm angle=${fan.angleDeg.toFixed(0)}°`);
                    return { outcome: { kind: fan.kind, preset, draft: committedDraft, entityId: fan.entityId } };
                }
                const desc = getSupportTypeDescriptor(fan.kind);
                const kField = desc.edges.find((e) => e.to === 'knots')?.field ?? 'parentKnotId';
                const fanKnotId = (fanEntity as Record<string, unknown> | undefined)?.[kField];
                d = draftRemoveEntity(fan.draft, fan.kind, fan.entityId);
                if (typeof fanKnotId === 'string' && !isKnotReferenced(d, fanKnotId)) {
                    d = draftRemovePrimitive(d, 'knots', fanKnotId);
                }
                return { fanRefusalDetail: 'cavityCross' };
            }
            const nearest = fan.nearestHostMm;
            const steep = fan.nearestSteepMm;
            return {
                fanRefusalDetail: nearest === undefined
                    ? fan.reason
                    : `${fan.reason} (nearest ${nearest.toFixed(1)}mm plan${
                        steep === undefined
                            ? ', no legal host'
                            : `, nearest legal ${steep.toFixed(1)}mm @ ${(fan.steepAngleDeg ?? 0).toFixed(0)}°`
                    })`,
            };
        } catch {
            return {};
        }
    };

    const tryCavityBridgeRescue = (tag: string, cavityFanRefusal?: string) => {
        if (!mesh) return null;
        const band = activeSizingBand(auto);
        const cappedBridgeTip = candidate.tipDiameterMm !== undefined
            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm)
            : (overrides.tipContactDiameterMm ?? band.tipContactDiameterMm);
        const bridgeShaftMm = overrides.shaftDiameterMm ?? band.shaftDiameterMm;
        let cavityResult: Pick<NonNullable<ReturnType<typeof buildCavityBridge>>, 'kind' | 'entity'> | null = buildCavityBridge(tipPos, tipNormal, candidate.modelId, mesh, {
            shaftDiameterMm: bridgeShaftMm,
            tipContactDiameterMm: cappedBridgeTip,
        });
        if (!cavityResult && closurePrecheck) {
            closurePrecheck.bridgeAttempted = { shaftMm: bridgeShaftMm, tipMm: cappedBridgeTip, failed: true };
        }
        if (!cavityResult && candidate.source !== 'overhang') {
            const sdf = getOrCreateSDFCache(mesh);
            const twigRadiusMm = cappedBridgeTip * 0.5;
            const angledBridge = probeAngledShortBridge({
                mesh,
                sdf,
                aPos: tipPos,
                aNormal: tipNormal,
                twigRadiusMm,
                minSpanMm: 0.35,
                maxSpanMm: 4.5,
                minDropZMm: 0.40,
                maxCantDeg: 45,
                extraAnglesDeg: [35, 45],
                requireInteriorBacking: true,
                isBridgeClear: (a, b, bNorm) => {
                    const dxy = Math.hypot(a.x - b.x, a.y - b.y);
                    if (a.z - b.z < 0.90 * dxy) return false;
                    if (tipIndex?.findConflict(a, tipNormal, twigRadiusMm, supersededExcludeIds ? { excludeEntityIds: supersededExcludeIds } : undefined)) {
                        return false;
                    }
                    if (tipIndex?.findConflict(b, bNorm, twigRadiusMm, supersededExcludeIds ? { excludeEntityIds: supersededExcludeIds } : undefined)) {
                        return false;
                    }
                    return !leafConeCrossesSupports(a, b, twigRadiusMm, twigRadiusMm, d, null, { marginMm: 0.05 });
                },
            });
            if (angledBridge) {
                const builtTwig = buildTwig({
                    modelId: candidate.modelId,
                    aPos: tipPos,
                    aNormal: tipNormal,
                    bPos: angledBridge.bPos,
                    bNormal: angledBridge.bNormal,
                    mesh,
                    tipContactDiameterMm: cappedBridgeTip,
                    edgeSafeguards: resolveEffectiveAutoNormalSynthesis(auto).edgeSafeguards,
                    origin: hostedOriginForSource(candidate.source),
                });
                if (!builtTwig.error) {
                    cavityResult = { kind: 'twig', entity: builtTwig.twig };
                }
            }
        }
        if (cavityResult && cavity
            && crossesCavityBoundary(memberCavityPaths(draft, cavityResult.kind, cavityResult.entity), cavity, candidate.modelId)) {
            logPlacement(`Cavity ${cavityResult.kind} rejected (crosses the cavity boundary) ${candidate.id}`);
            return null;
        }
        if (cavityResult && entityHasBlockedContact(candidate.modelId, mesh, cavityResult.kind, cavityResult.entity)) {
            logPlacement(`Cavity ${cavityResult.kind} rejected (blocked contact face) ${candidate.id}`);
            return null;
        }
        if (!cavityResult) return null;
        const entity = cavityResult.entity;
        const record = entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
        let maxSpanMm = -1;
        for (const { field } of contactEndpointsFor(cavityResult.kind)) {
            const p = record[field]?.pos;
            if (!p) continue;
            const dist = Math.hypot(tipPos.x - p.x, tipPos.y - p.y, tipPos.z - p.z);
            if (dist > maxSpanMm) maxSpanMm = dist;
        }
        const bridgeLen = maxSpanMm >= 0 ? maxSpanMm : null;
        const effectiveMaxCavityBridgeMm = maxCavityBridgeMm(mesh ? meshWorldZBounds(mesh).heightMm : 0);
        if (bridgeLen !== null && bridgeLen > effectiveMaxCavityBridgeMm) {
            logPlacement(`Cavity ${cavityResult.kind} rejected (bridge ${bridgeLen.toFixed(1)}mm > ${effectiveMaxCavityBridgeMm.toFixed(1)}mm) ${candidate.id}`);
            return null;
        }
        if (cavityResult.kind === 'stick' && bridgeLen !== null && bridgeLen > MAX_CAVITY_BRIDGE_MM) {
            const minLongStickDia = Math.min(1.5, Number((1.0 + (bridgeLen - MAX_CAVITY_BRIDGE_MM) * 0.02).toFixed(2)));
            for (const seg of entity.segments ?? []) {
                if (seg.diameter < minLongStickDia) seg.diameter = minLongStickDia;
            }
        }
        if (tipIndex && extractBridgeConflict(tipIndex, cavityResult.kind, entity, cappedBridgeTip, supersededExcludeIds)) {
            logPlacement(`Cavity ${cavityResult.kind} rejected (endpoint already supported) ${candidate.id}`);
            return { kind: 'reject' as const, rejectedReason: 'already_supported' as const, preset, draft: d };
        }
        d = commitPlacementTips(draftAddEntity(d, cavityResult.kind, entity), cavityResult.kind, entity, cappedBridgeTip);
        logPlacement(`${cavityResult.kind} (${tag}) ${candidate.id} Z=${candidate.zHeight.toFixed(1)}mm`);
        return { kind: cavityResult.kind, preset, draft: d, entityId: entity.id, ...(cavityFanRefusal !== undefined ? { cavityFanRefusal } : {}) };
    };

    const commitGridDecision = (
        placedDecision: Extract<GridPlacementDecision, { kind: 'place' }>,
        mergeChecked: boolean,
        wasGridFallback = false,
    ): { kind: PlacementOutcomeKind; draft: SupportState; rejectedReason?: RejectReason; preset?: SizingPreset; entityId?: string; stickCount?: number; fanRefusal?: FanLeafRefusal; mergeRefusal?: 'noHost' | 'rejected'; cavityFanRefusal?: string; gridFallback?: boolean } => {
        const placed = placedDecision.placed;
        const { typeId, supplied, hostedBy } = placed;

        // A hosted support is limited by what its host may carry.
        if (hostedBy) {
            const cap = auto.maxAttachmentsPerTrunk ?? 12;
            if (isHostAtAttachmentCapacity(hostedBy.typeId, hostedBy.id, cap, draft)) {
                logPlacement(`Grid skip ${candidate.id}: host ${hostedBy.id} at capacity (${cap})`);
                return { kind: 'reject', rejectedReason: 'grid_reject_other', preset, draft: d };
            }
        }

        // Whether this type records an origin is declared.
        const entity = { ...placed.entity } as typeof placed.entity & {
            origin?: SupportOrigin;
            contactCone?: ContactCone;
            settingsCodeHex?: string;
        };
        if (getSupportTypeDescriptor(typeId).hasOrigin) {
            entity.origin = candidate.gridPoint ? 'overhang' : ORIGIN_BY_SOURCE[candidate.source];
        }
        if (candidate.tipDiameterMm !== undefined && entity.contactCone) {
            const capped = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm);
            entity.contactCone = applyExplicitTipCapToCone(entity.contactCone, capped);
            if (typeof entity.settingsCodeHex === 'string' && entity.settingsCodeHex.length > 0) {
                const decoded = decodeSupportSettingsHex(entity.settingsCodeHex, supportSettings) ?? supportSettings;
                entity.settingsCodeHex = encodeSupportSettingsHex(
                    applySizingOverridesToSettings(decoded, { tipContactDiameterMm: capped }),
                );
            }
        }
        d = commitPlacementTips(draftCommitSupport(d, typeId, entity, supplied), typeId, entity);
        logPlacement(
            `${typeWord(typeId)} ${candidate.id} @ grid ${placedDecision.nodeKey} ` +
            `area=${candidate.islandAreaMm2.toFixed(2)}mm² Z=${candidate.zHeight.toFixed(1)}mm ${preset}` +
            (fanRefusal ? ` fan:${fanRefusal}` : '') +
            (mergeHostFound ? ' merge:rejected' : ''));
        return {
            kind: typeId as PlacementOutcomeKind,
            preset,
            draft: d,
            entityId: entity.id,
            fanRefusal,
            mergeRefusal: mergeChecked ? (mergeHostFound ? 'rejected' : 'noHost') : undefined,
            ...(wasGridFallback ? { gridFallback: true } : {}),
        };
    };

    if ((trunkResult.error || trunkCrossesCavity) && !deferToTypeOverride) {
        // Cavity fallback: if the trunk can't reach the build plate (or would
        // thread a cavity opening), try bridging to a lower surface with a
        // Stick (model-to-model) or carry the tip on a nearby host.
        if ((trunkResult.error === 'COLLISION_WITH_MODEL' || trunkResult.error === 'ANGLE_TOO_STEEP' || trunkCrossesCavity) && mesh) {
            const fanRescue = tryFanLeafRescue('cavity-fan');
            if (fanRescue.outcome) return fanRescue.outcome;
            const bridgeOutcome = tryCavityBridgeRescue('cavity', fanRescue.fanRefusalDetail);
            if (bridgeOutcome) return bridgeOutcome;
        }
        const bbox = mesh ? new THREE.Box3().setFromObject(mesh) : null;
        const failureReason = trunkResult.error ?? 'CAVITY_SHOOT_THROUGH';
        logPlacement(
            `Rejected ${candidate.id}: trunk build error \"${failureReason}\" ` +
            `tip=(${tipPos.x.toFixed(1)},${tipPos.y.toFixed(1)},${tipPos.z.toFixed(1)}) ` +
            `mesh=${mesh ? 'yes' : 'no'} ` +
            `bbox=${bbox ? `(${bbox.min.x.toFixed(0)},${bbox.min.y.toFixed(0)},${bbox.min.z.toFixed(0)})-(${bbox.max.x.toFixed(0)},${bbox.max.y.toFixed(0)},${bbox.max.z.toFixed(0)})` : 'none'}`);
        return { kind: 'reject', rejectedReason: 'trunk_build_error', preset, draft: d };
    }

    // Side-wall guard at placement time: do not build a trunk whose contact
    // points sideways. Previously this was a post-resize cull that orphaned
    // leaves; rejecting at placement prevents the trunk and its leaves from
    // ever being created.
    if (!deferToTypeOverride) {
        const coneRejection = trunkContactConeRejectionMessage(trunkResult.trunk.contactCone, candidate.id);
        if (coneRejection) {
            if (candidate.source !== 'overhang' && mesh) {
                const fanRescue = tryFanLeafRescue('cavity-fan');
                if (fanRescue.outcome) return fanRescue.outcome;
                const bridgeOutcome = tryCavityBridgeRescue('cavity', fanRescue.fanRefusalDetail);
                if (bridgeOutcome) return bridgeOutcome;
            }
            logPlacement(coneRejection);
            return { kind: 'reject', rejectedReason: 'trunk_build_error', preset, draft: d };
        }
    }

    // Cantilever stability guard on routed trunks: `SmartPlacementV3` can route a
    // long 45° diagonal detour around a lower obstacle.
    const stabilityAngleCapDeg = Math.max(OFF_GRID_MAX_MEMBER_ANGLE_FROM_VERTICAL_DEG, memberMaxAngleFromVerticalDeg(gridEnabled));
    if (
        mesh
        && !deferToTypeOverride
        && trunkHasUnstableDiagonal(trunkResult.trunk, trunkResult.root, stabilityAngleCapDeg)
    ) {
        if (deferUnstableRoutedTrunk) {
            logPlacement(`Deferred ${candidate.id}: routed trunk diagonal exceeds cantilever stability envelope`);
            return { kind: 'reject', rejectedReason: 'trunk_build_error', preset, draft: d };
        }
        const bridgeOutcome = tryCavityBridgeRescue('unstable-diagonal-bridge');
        if (bridgeOutcome) return bridgeOutcome;
    }

    // Route through the standard grid placement engine.
    // This handles grid snapping, SDF collision checks, host-trunk
    // attachment (branch/leaf), anchor short-circuit, and rejection.
    // Always pass explicit tipContactDiameterMm on auto-support grid calls so
    // K7 preserves edgeSafeguards=false during auto-grid search while manual
    // decideGridPlacement callers omit it to keep edgeSafeguards=true.
    const gridOverrides = {
        ...overrides,
        tipContactDiameterMm: overrides?.tipContactDiameterMm ?? supportSettings.tip.contactDiameterMm,
    };
    const decision = decideGridPlacement({
        settings: gridEnabled ? supportSettings : { ...supportSettings, grid: { ...supportSettings.grid, enabled: false } },
        snapshot,
        candidate: trunkResult,
        tipPos,
        tipNormal,
        modelId: candidate.modelId,
        mesh,
        overrides: gridOverrides,
        cavity,
    });

    switch (decision.kind) {
        case 'place': {
            const mergeChecked = !gridEnabled && !candidate.gridPoint;
            return commitGridDecision(decision, mergeChecked);
        }

        case 'reject': {
            const reason: RejectReason =
                decision.reason === 'COLLISION_WITH_MODEL' ? 'grid_reject_collision' :
                decision.reason === 'NO_VALID_ATTACHMENT' || decision.reason === 'KNOT_ABOVE_TIP' ? 'grid_reject_no_attachment' :
                'grid_reject_other';
            logPlacement(`Rejected ${candidate.id}: ${decision.reason} (grid ${decision.nodeKey})`);

            if (deferToTypeOverride) {
                // Non-recursive 4-rung fallback ladder when a near-plate override (stump) refuses:
                // Rung 1: Fan leaf/branch onto an adjacent host within compact near-plate reach.
                if (mesh && tipPos.z > 0.15) {
                    const nearPlateRadius = Math.min(3.2, Math.max(1.8, tipPos.z * 0.9));
                    const fanRescue = tryFanLeafRescue('near-plate-fan', nearPlateRadius);
                    if (fanRescue.outcome) return fanRescue.outcome;
                }
                // Rung 2: Valid routed Trunk bypassing the stump contact override (`skipContactOverride: true`).
                if (
                    tipPos.z > 0.15
                    && !trunkResult.error
                    && !trunkCrossesCavity
                    && !trunkContactConeRejectionMessage(trunkResult.trunk.contactCone, candidate.id)
                ) {
                    const unstable = Boolean(
                        mesh && trunkHasUnstableDiagonal(trunkResult.trunk, trunkResult.root, stabilityAngleCapDeg),
                    );
                    if (unstable && deferUnstableRoutedTrunk) {
                        return { kind: 'reject', rejectedReason: 'trunk_build_error', preset, draft: d };
                    }
                    if (!unstable) {
                        const routedDecision = decideGridPlacement({
                            settings: gridEnabled ? supportSettings : { ...supportSettings, grid: { ...supportSettings.grid, enabled: false } },
                            snapshot,
                            candidate: trunkResult,
                            tipPos,
                            tipNormal,
                            modelId: candidate.modelId,
                            mesh,
                            overrides: gridOverrides,
                            cavity,
                            skipContactOverride: true,
                        });
                        if (routedDecision.kind === 'place') {
                            return commitGridDecision(routedDecision, !gridEnabled && !candidate.gridPoint);
                        }
                        if (gridEnabled) {
                            const ugTrunk = buildTrunkData({
                                tipPos,
                                tipNormal,
                                modelId: candidate.modelId,
                                mesh,
                                overrides,
                                isPreview: false,
                                isSmallIsland,
                                ignoreGrid: true,
                            });
                            if (candidate.tipDiameterMm !== undefined && ugTrunk.trunk.contactCone) {
                                ugTrunk.trunk = {
                                    ...ugTrunk.trunk,
                                    contactCone: applyExplicitTipCapToCone(ugTrunk.trunk.contactCone, candidate.tipDiameterMm),
                                };
                            }
                            const ugCrossesCavity = !ugTrunk.error && cavity
                                ? crossesCavityBoundary(rawCavityPaths(ugTrunk.trunk, ugTrunk.root?.transform.pos), cavity, candidate.modelId)
                                : false;
                            if (
                                !ugTrunk.error
                                && !ugCrossesCavity
                                && !trunkContactConeRejectionMessage(ugTrunk.trunk.contactCone, candidate.id)
                                && !(mesh && trunkHasUnstableDiagonal(ugTrunk.trunk, ugTrunk.root, stabilityAngleCapDeg))
                            ) {
                                const ugDecision = decideGridPlacement({
                                    settings: { ...supportSettings, grid: { ...supportSettings.grid, enabled: false } },
                                    snapshot,
                                    candidate: ugTrunk,
                                    tipPos,
                                    tipNormal,
                                    modelId: candidate.modelId,
                                    mesh,
                                    overrides: gridOverrides,
                                    cavity,
                                    skipContactOverride: true,
                                });
                                if (ugDecision.kind === 'place') {
                                    return commitGridDecision(ugDecision, !candidate.gridPoint, true);
                                }
                            }
                        }
                    }
                }
                // Rung 3: If in Pass 2a (deferUnstableRoutedTrunk) and not flat-base, defer to Phase 3 dogleg rescue before horizontal bridge.
                if (mesh && tipPos.z > 0.15) {
                    if (deferUnstableRoutedTrunk && decision.reason === 'COLLISION_WITH_MODEL') {
                        return { kind: 'reject', rejectedReason: 'trunk_build_error', preset, draft: d };
                    }
                    const bridgeOutcome = tryCavityBridgeRescue('near-plate-bridge');
                    if (bridgeOutcome) return bridgeOutcome;
                    if (!trunkResult.error && !trunkCrossesCavity && !trunkContactConeRejectionMessage(trunkResult.trunk.contactCone, candidate.id)) {
                        const lastResortDecision = decideGridPlacement({
                            settings: gridEnabled ? supportSettings : { ...supportSettings, grid: { ...supportSettings.grid, enabled: false } },
                            snapshot,
                            candidate: trunkResult,
                            tipPos,
                            tipNormal,
                            modelId: candidate.modelId,
                            mesh,
                            overrides: gridOverrides,
                            cavity,
                            skipContactOverride: true,
                        });
                        if (lastResortDecision.kind === 'place') {
                            return commitGridDecision(lastResortDecision, !gridEnabled && !candidate.gridPoint);
                        }
                    }
                }
                // Rung 4: Refuse cleanly (`OUT_OF_BOUNDS` / `STUMP_BELOW_ROOT` / blocked without mesh or hosts).
                return {
                    kind: 'reject',
                    rejectedReason: decision.reason === 'STUMP_BELOW_ROOT' ? 'grid_reject_other' : 'trunk_build_error',
                    preset,
                    draft: d,
                };
            }

            if (gridEnabled) {
                // The lattice could not serve this tip: its node and the ones
                // near it were occupied, unreachable, or refused by the
                // attachment gates. The tip still needs a support, so it is
                // retried with the grid off for this candidate alone before it
                // counts as rejected. That retry cannot recurse: it passes
                // `ignoreGrid`, which leaves `gridEnabled` false inside.
                const fallback = placeOneCandidate(
                    candidate, draft, autoSettings, gridHostIds, mesh, sizingCtx, true, preResolvedCandidates,
                    false, cavity, synthesisOptions, tipIndex,
                );
                logPlacement(fallback.kind === 'reject'
                    ? `Grid fallback failed ${candidate.id}: ${fallback.rejectedReason}`
                    : `Grid fallback placed ${candidate.id} as ${fallback.kind} (no lattice node could take it)`);
                return fallback.kind === 'reject' ? fallback : { ...fallback, gridFallback: true };
            }
            return { kind: 'reject', rejectedReason: reason, preset, draft: d };
        }
    }
}

// ---------------------------------------------------------------------------
// runAutoPlace
// ---------------------------------------------------------------------------

/**
 * Run the complete auto-support pipeline using the standard placement engine.
 *
 * Each candidate is individually routed through
 * {@link decideGridPlacement}, the same function used by manual support
 * placement.  This guarantees that SDF collision checks, grid snapping,
 * host-trunk attachment rules, and anchor/branch/leaf auto-selection are
 * identical to the manual workflow.
 *
 * Candidates are processed in priority order (largest / lowest islands
 * first).  Because the state snapshot is refreshed after every commit,
 * later candidates see the supports placed by earlier ones, enabling
 * organic tree fan-out via grid occupancy — a subsequent candidate whose
 * preferred grid node is already occupied will automatically become a
 * branch or leaf of the existing trunk.
 */
/**
 * Compute the full auto-support pipeline against a LOCAL draft — no store
 * commits, no notify() — and return the plan: before/after state pair plus
 * analytics. This is the atomic-commit seam: the caller applies the plan with
 * one `setSnapshot` + `setKickstandSnapshot` + a single history entry, and a
 * later step can run this same function inside a Web Worker.
 *
 * The base states and mesh default to the live stores/model, but can be passed
 * explicitly (worker deserialization); settings are read from the live store.
 *
 * NOTE: placement, gap-fill, fanning, overhang coverage and bracing all work
 * on the local draft, so nothing here commits to the store mid-run; the
 * rollback guard below restores the pre-run snapshot if the run throws.
 */
export type FanShaftPoint = {
    /** The type whose shaft this sample sits on. */
    hostTypeId: SupportTypeId;
    /** That entity's id. */
    hostId: string;
    segmentId?: string;
    t?: number;
    pos: { x: number; y: number; z: number };
    diameter: number;
};

/**
 * Pick the fanning host for an uncovered island.
 *
 * The nearest shaft point wins, but density-grid hosts are offered only up
 * close (tight grid-host radius) — a long leaf from a grid shaft would sweep
 * across the grid forest and puncture sibling grid shafts. When the nearest
 * host is a grid host beyond the tight radius, fall back to the nearest
 * regular host (within the regular fan radius).
 */
export function pickFanHost(
    shaftPoints: FanShaftPoint[],
    gridHostIds: ReadonlySet<string>,
    target: { x: number; y: number; z: number },
    fanRadiusMm: number,
    gridHostFanRadiusMm: number,
): { sp: FanShaftPoint; dist2: number } | null {
    let best: FanShaftPoint | null = null;
    let bestDist2 = Infinity;
    let bestRegular: FanShaftPoint | null = null;
    let bestRegularDist2 = Infinity;

    for (const sp of shaftPoints) {
        const dx = target.x - sp.pos.x;
        const dy = target.y - sp.pos.y;
        const dz = target.z - sp.pos.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestDist2) { bestDist2 = d2; best = sp; }
        if (!gridHostIds.has(sp.hostId) && d2 < bestRegularDist2) {
            bestRegularDist2 = d2;
            bestRegular = sp;
        }
    }

    if (best && gridHostIds.has(best.hostId) && bestDist2 > gridHostFanRadiusMm * gridHostFanRadiusMm) {
        best = bestRegular;
        bestDist2 = bestRegularDist2;
    }

    if (!best || bestDist2 > fanRadiusMm * fanRadiusMm) return null;
    return { sp: best, dist2: bestDist2 };
}

/** Squared distance between two 3D segments (closest points). */
function segmentDistanceSq(
    p1: { x: number; y: number; z: number },
    p2: { x: number; y: number; z: number },
    p3: { x: number; y: number; z: number },
    p4: { x: number; y: number; z: number },
): number {
    const d1x = p2.x - p1.x, d1y = p2.y - p1.y, d1z = p2.z - p1.z;
    const d2x = p4.x - p3.x, d2y = p4.y - p3.y, d2z = p4.z - p3.z;
    const rx = p1.x - p3.x, ry = p1.y - p3.y, rz = p1.z - p3.z;
    const a = d1x * d1x + d1y * d1y + d1z * d1z;
    const e = d2x * d2x + d2y * d2y + d2z * d2z;
    const f = d2x * rx + d2y * ry + d2z * rz;
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

    let s = 0;
    let t = 0;
    if (a < 1e-9) {
        if (e < 1e-9) { /* both points */ } else { t = clamp01(f / e); }
    } else {
        const c = d1x * rx + d1y * ry + d1z * rz;
        if (e < 1e-9) {
            s = clamp01(-c / a);
        } else {
            const b = d1x * d2x + d1y * d2y + d1z * d2z;
            const denom = a * e - b * b;
            if (denom !== 0) s = clamp01((b * f - c * e) / denom);
            t = (b * s + f) / e;
            if (t < 0) { t = 0; s = clamp01(-c / a); }
            else if (t > 1) { t = 1; s = clamp01((b - c) / a); }
        }
    }

    const c1x = p1.x + d1x * s, c1y = p1.y + d1y * s, c1z = p1.z + d1z * s;
    const c2x = p3.x + d2x * t, c2y = p3.y + d2y * t, c2z = p3.z + d2z * t;
    const dx = c1x - c2x, dy = c1y - c2y, dz = c1z - c2z;
    return dx * dx + dy * dy + dz * dz;
}

/**
 * True when the straight leaf path (knot → tip) passes within the leaf
 * radius + shaft radius of ANY other trunk's shaft. The guarantee that fans
 * never puncture neighboring supports.
 *
 * `excludedHostIds` is for a host that is about to be REPLACED by the link it
 * is being tested for (chunk consolidation): it still stands in the draft while
 * the link is built, so it has to be ignored here or every link would cross
 * the pillar it is converting.
 */
/**
 * Fast AABB + segment distance test against an obstacle segment `(start, end)`.
 */
function pathIntersectsSegment(
    pMinX: number,
    pMinY: number,
    pMinZ: number,
    pMaxX: number,
    pMaxY: number,
    pMaxZ: number,
    pStart: { x: number; y: number; z: number },
    pEnd: { x: number; y: number; z: number },
    pathRadiusMm: number,
    segStart: { x: number; y: number; z: number },
    segEnd: { x: number; y: number; z: number },
    segRadiusMm: number,
): boolean {
    const clearance = pathRadiusMm + segRadiusMm;
    const sMinX = Math.min(segStart.x, segEnd.x);
    const sMaxX = Math.max(segStart.x, segEnd.x);
    if (pMaxX + clearance < sMinX || pMinX - clearance > sMaxX) return false;
    const sMinY = Math.min(segStart.y, segEnd.y);
    const sMaxY = Math.max(segStart.y, segEnd.y);
    if (pMaxY + clearance < sMinY || pMinY - clearance > sMaxY) return false;
    const sMinZ = Math.min(segStart.z, segEnd.z);
    const sMaxZ = Math.max(segStart.z, segEnd.z);
    if (pMaxZ + clearance < sMinZ || pMinZ - clearance > sMaxZ) return false;
    return segmentDistanceSq(pStart, pEnd, segStart, segEnd) < clearance * clearance;
}

/**
 * True when a segment (`knotPos → tipPos`) passes within `leafRadiusMm + segRadiusMm`
 * of any OTHER support member across the forest:
 * - all host shafts (`trunks` / `GRID_HOST_TYPES`, resolving bottom root spans via `hostSegmentSpan`),
 * - all `branches` (actual segments),
 * - all `leaves` (knot → cone body),
 * - all `braces` (knot → knot),
 * trimming the root `<= 0.6 mm` launch zone on same-host sibling branches/leaves so
 * non-overlapping members fanning off one trunk never false-trigger at the host surface.
 *
 * `excludedHostIds` ignores hosts about to be replaced (chunk consolidation / trunk merge).
 * `excludeMemberId` ignores the entity currently being re-validated or re-hosted.
 */

/** A broad-phase record for the support-vs-path crossing test. The exact
 *  pathIntersectsSegment checks are unchanged; this only narrows which
 *  supports are worth testing. `hostSegmentSpan` runs once per draft, not once
 *  per fan host and candidate. */
type LeafPathRecord =
    | {
        kind: 'host';
        id: string;
        hostTypeId: SupportTypeId;
        segments: Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number }; radius: number }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'branch';
        id: string;
        parentShaftId?: string;
        segments: Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number }; radius: number }>;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'leaf';
        id: string;
        parentShaftId?: string;
        parentKnotPos: { x: number; y: number; z: number };
        tip: { x: number; y: number; z: number };
        bodyDiameterMm: number;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    }
    | {
        kind: 'brace';
        id: string;
        a: { x: number; y: number; z: number };
        b: { x: number; y: number; z: number };
        radius: number;
        minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number;
    };

interface LeafPathIndex {
    records: Array<LeafPathRecord | null>;
    buckets: Map<string, number[]>;
    recordIndexByKey: Map<string, number>;
}

const LEAF_PATH_CELL_MM = 8;
const leafPathIndexCache = new WeakMap<SupportState, { version: number; index: LeafPathIndex }>();

function leafPathCellKey(ix: number, iy: number, iz: number): string {
    return `${ix},${iy},${iz}`;
}

function insertLeafPathRecordBuckets(index: LeafPathIndex, recordIndex: number, r: LeafPathRecord): void {
    const x0 = Math.floor(r.minX / LEAF_PATH_CELL_MM);
    const x1 = Math.floor(r.maxX / LEAF_PATH_CELL_MM);
    const y0 = Math.floor(r.minY / LEAF_PATH_CELL_MM);
    const y1 = Math.floor(r.maxY / LEAF_PATH_CELL_MM);
    const z0 = Math.floor(r.minZ / LEAF_PATH_CELL_MM);
    const z1 = Math.floor(r.maxZ / LEAF_PATH_CELL_MM);
    for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
            for (let iz = z0; iz <= z1; iz++) {
                const key = leafPathCellKey(ix, iy, iz);
                const list = index.buckets.get(key);
                if (list) list.push(recordIndex);
                else index.buckets.set(key, [recordIndex]);
            }
        }
    }
}

function addLeafPathRecord(index: LeafPathIndex, key: string, record: LeafPathRecord): void {
    const previous = index.recordIndexByKey.get(key);
    if (previous !== undefined) index.records[previous] = null;
    const idx = index.records.length;
    index.records.push(record);
    index.recordIndexByKey.set(key, idx);
    insertLeafPathRecordBuckets(index, idx, record);
}

function removeLeafPathRecord(index: LeafPathIndex, key: string): void {
    const idx = index.recordIndexByKey.get(key);
    if (idx === undefined) return;
    index.records[idx] = null;
    index.recordIndexByKey.delete(key);
}

type LeafPathHostEntity = {
    rootId?: string;
    parentKnotId?: string;
    segments: Segment[];
    contactCone?: { pos: { x: number; y: number; z: number } };
};

function buildHostLeafPathRecord(
    draft: SupportState,
    candidateId: string,
    hostTypeId: SupportTypeId,
    entity: LeafPathHostEntity,
): LeafPathRecord | null {
    const segments: Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number }; radius: number }> = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const seg of entity.segments) {
        const span = hostSegmentSpan(draft, entity, seg);
        if (!span) continue;
        const radius = (seg.diameter ?? 1.0) * 0.5;
        segments.push({ start: span.start, end: span.end, radius });
        minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
        minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
        minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
        maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
        maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
        maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
    }
    if (segments.length === 0) return null;
    return { kind: 'host', id: candidateId, hostTypeId, segments, minX, minY, minZ, maxX, maxY, maxZ };
}

function buildBranchLeafPathRecord(
    draft: SupportState,
    branchId: string,
    branch: NonNullable<SupportState['branches'][string]>,
    knots: SupportState['knots'],
): LeafPathRecord | null {
    const parentShaftId = branch.parentKnotId ? knots[branch.parentKnotId]?.parentShaftId : undefined;
    const segments: Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number }; radius: number }> = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const seg of branch.segments ?? []) {
        const span = hostSegmentSpan(draft, branch, seg);
        if (!span) continue;
        const radius = (seg.diameter ?? 0.9) * 0.5;
        segments.push({ start: span.start, end: span.end, radius });
        minX = Math.min(minX, span.start.x - radius, span.end.x - radius);
        minY = Math.min(minY, span.start.y - radius, span.end.y - radius);
        minZ = Math.min(minZ, span.start.z - radius, span.end.z - radius);
        maxX = Math.max(maxX, span.start.x + radius, span.end.x + radius);
        maxY = Math.max(maxY, span.start.y + radius, span.end.y + radius);
        maxZ = Math.max(maxZ, span.start.z + radius, span.end.z + radius);
    }
    if (segments.length === 0) return null;
    return { kind: 'branch', id: branchId, parentShaftId, segments, minX, minY, minZ, maxX, maxY, maxZ };
}

function buildLeafLeafPathRecord(
    leafId: string,
    leaf: NonNullable<SupportState['leaves'][string]>,
    knots: SupportState['knots'],
): LeafPathRecord | null {
    const tip = leaf.contactCone?.pos;
    const parentKnot = leaf.parentKnotId ? knots[leaf.parentKnotId] : undefined;
    if (!tip || !parentKnot) return null;
    const bodyDiameterMm = leaf.contactCone.profile?.bodyDiameterMm ?? 0.8;
    const radius = Math.max(0.18, bodyDiameterMm * 0.25);
    return {
        kind: 'leaf',
        id: leafId,
        parentShaftId: parentKnot.parentShaftId,
        parentKnotPos: parentKnot.pos,
        tip,
        bodyDiameterMm,
        minX: Math.min(parentKnot.pos.x, tip.x) - radius,
        minY: Math.min(parentKnot.pos.y, tip.y) - radius,
        minZ: Math.min(parentKnot.pos.z, tip.z) - radius,
        maxX: Math.max(parentKnot.pos.x, tip.x) + radius,
        maxY: Math.max(parentKnot.pos.y, tip.y) + radius,
        maxZ: Math.max(parentKnot.pos.z, tip.z) + radius,
    };
}

function buildBraceLeafPathRecord(
    braceId: string,
    brace: NonNullable<SupportState['braces'][string]>,
    knots: SupportState['knots'],
): LeafPathRecord | null {
    const a = knots[brace.startKnotId]?.pos;
    const b = knots[brace.endKnotId]?.pos;
    if (!a || !b) return null;
    const radius = (brace.profile?.diameter ?? 0.9) * 0.5;
    return {
        kind: 'brace', id: braceId, a, b, radius,
        minX: Math.min(a.x, b.x) - radius,
        minY: Math.min(a.y, b.y) - radius,
        minZ: Math.min(a.z, b.z) - radius,
        maxX: Math.max(a.x, b.x) + radius,
        maxY: Math.max(a.y, b.y) + radius,
        maxZ: Math.max(a.z, b.z) + radius,
    };
}

function buildLeafPathIndex(draft: SupportState): LeafPathIndex {
    const index: LeafPathIndex = { records: [], buckets: new Map(), recordIndexByKey: new Map() };
    for (const descriptor of GRID_HOST_TYPES) {
        const collection = draft[descriptor.location.key] as unknown as
            Record<string, { rootId?: string; parentKnotId?: string; segments: Segment[]; contactCone?: { pos: { x: number; y: number; z: number } } }> | undefined;
        if (!collection) continue;
        for (const candidateId in collection) {
            const record = buildHostLeafPathRecord(draft, candidateId, descriptor.id, collection[candidateId]);
            if (record) addLeafPathRecord(index, `${descriptor.location.key}\0${candidateId}`, record);
        }
    }

    const knots = draft.knots ?? {};
    for (const branchId in draft.branches ?? {}) {
        const branch = draft.branches[branchId];
        if (!branch) continue;
        const record = buildBranchLeafPathRecord(draft, branchId, branch, knots);
        if (record) addLeafPathRecord(index, `branches\0${branchId}`, record);
    }

    for (const leafId in draft.leaves ?? {}) {
        const leaf = draft.leaves[leafId];
        if (!leaf) continue;
        const record = buildLeafLeafPathRecord(leafId, leaf, knots);
        if (record) addLeafPathRecord(index, `leaves\0${leafId}`, record);
    }

    for (const braceId in draft.braces ?? {}) {
        const brace = draft.braces[braceId];
        if (!brace) continue;
        const record = buildBraceLeafPathRecord(braceId, brace, knots);
        if (record) addLeafPathRecord(index, `braces\0${braceId}`, record);
    }

    return index;
}

function queryLeafPathIndex(index: LeafPathIndex, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): LeafPathRecord[] {
    const x0 = Math.floor(minX / LEAF_PATH_CELL_MM);
    const x1 = Math.floor(maxX / LEAF_PATH_CELL_MM);
    const y0 = Math.floor(minY / LEAF_PATH_CELL_MM);
    const y1 = Math.floor(maxY / LEAF_PATH_CELL_MM);
    const z0 = Math.floor(minZ / LEAF_PATH_CELL_MM);
    const z1 = Math.floor(maxZ / LEAF_PATH_CELL_MM);
    const seen = new Set<number>();
    const out: LeafPathRecord[] = [];
    for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
            for (let iz = z0; iz <= z1; iz++) {
                const list = index.buckets.get(leafPathCellKey(ix, iy, iz));
                if (!list) continue;
                for (const idx of list) {
                    if (seen.has(idx)) continue;
                    seen.add(idx);
                    const r = index.records[idx];
                    if (!r) continue;
                    if (r.maxX < minX || r.minX > maxX || r.maxY < minY || r.minY > maxY || r.maxZ < minZ || r.minZ > maxZ) continue;
                    out.push(r);
                }
            }
        }
    }
    return out;
}

function applyLeafPathMutation(
    draft: SupportState,
    index: LeafPathIndex,
    op: DraftMutationLogEntry,
): boolean {
    if (op.kind === 'invalidate') return false;
    const key = `${op.collectionKey}\0${op.id}`;
    if (op.kind === 'removeEntity' || op.kind === 'replaceEntity') {
        removeLeafPathRecord(index, key);
        if (op.kind === 'removeEntity') return true;
    }
    if (op.kind === 'addEntity' || op.kind === 'replaceEntity') {
        const hostTypeId = GRID_HOST_TYPE_BY_KEY.get(op.collectionKey);
        if (hostTypeId) {
            const entity = hostEntityOf(draft, hostTypeId, op.id);
            if (entity) {
                const record = buildHostLeafPathRecord(draft, op.id, hostTypeId, entity as LeafPathHostEntity);
                if (record) addLeafPathRecord(index, key, record);
            }
            return true;
        }
        if (op.collectionKey === 'branches') {
            const branch = draft.branches?.[op.id];
            if (branch) {
                const record = buildBranchLeafPathRecord(draft, op.id, branch, draft.knots ?? {});
                if (record) addLeafPathRecord(index, key, record);
            }
            return true;
        }
        if (op.collectionKey === 'leaves') {
            const leaf = draft.leaves?.[op.id];
            if (leaf) {
                const record = buildLeafLeafPathRecord(op.id, leaf, draft.knots ?? {});
                if (record) addLeafPathRecord(index, key, record);
            }
            return true;
        }
        if (op.collectionKey === 'braces') {
            const brace = draft.braces?.[op.id];
            if (brace) {
                const record = buildBraceLeafPathRecord(op.id, brace, draft.knots ?? {});
                if (record) addLeafPathRecord(index, key, record);
            }
            return true;
        }
        return true;
    }
    if (op.kind === 'addPrimitive') {
        return op.collectionKey === 'knots' || op.collectionKey === 'roots';
    }
    return false;
}

function leafPathIndexFor(draft: SupportState): LeafPathIndex {
    const version = draftVersion(draft);
    const cached = leafPathIndexCache.get(draft);
    if (cached && cached.version === version) return cached.index;
    if (cached && isOwnedDraft(draft)) {
        const ops = draftMutationsSince(draft, cached.version);
        if (ops) {
            let applied = true;
            for (const op of ops) {
                if (!applyLeafPathMutation(draft, cached.index, op)) {
                    applied = false;
                    break;
                }
            }
            if (applied) {
                leafPathIndexCache.set(draft, { version, index: cached.index });
                return cached.index;
            }
        }
    }
    const index = buildLeafPathIndex(draft);
    leafPathIndexCache.set(draft, { version, index });
    return index;
}

/**
 * Does the line from a knot to a leaf tip cross any other support?
 *
 * A cached broad phase (one WeakMap per draft) narrows the support set by the
 * path's AABB; the exact `pathIntersectsSegment` checks and same-host trimming
 * below are unchanged. Fanning asks this once per candidate host, so walking
 * every support segment there made placement O(candidates × supports).
 */
export function leafPathCrossesSupports(
    knotPos: { x: number; y: number; z: number },
    tipPos: { x: number; y: number; z: number },
    leafRadiusMm: number,
    draft: SupportState,
    hostId: string | null,
    excludedHostIds?: ReadonlySet<string>,
    excludeMemberId?: string,
): boolean {
    const pMinX = Math.min(knotPos.x, tipPos.x);
    const pMaxX = Math.max(knotPos.x, tipPos.x);
    const pMinY = Math.min(knotPos.y, tipPos.y);
    const pMaxY = Math.max(knotPos.y, tipPos.y);
    const pMinZ = Math.min(knotPos.z, tipPos.z);
    const pMaxZ = Math.max(knotPos.z, tipPos.z);

    const dx = tipPos.x - knotPos.x;
    const dy = tipPos.y - knotPos.y;
    const dz = tipPos.z - knotPos.z;
    const spanLen = Math.hypot(dx, dy, dz);
    const trimFrac = spanLen > 0.5 ? Math.min(0.45, 1.5 / spanLen) : 0;
    const trimmedStart = trimFrac > 0
        ? { x: knotPos.x + dx * trimFrac, y: knotPos.y + dy * trimFrac, z: knotPos.z + dz * trimFrac }
        : knotPos;
    const tMinX = Math.min(trimmedStart.x, tipPos.x);
    const tMaxX = Math.max(trimmedStart.x, tipPos.x);
    const tMinY = Math.min(trimmedStart.y, tipPos.y);
    const tMaxY = Math.max(trimmedStart.y, tipPos.y);
    const tMinZ = Math.min(trimmedStart.z, tipPos.z);
    const tMaxZ = Math.max(trimmedStart.z, tipPos.z);

    const sameHostSegmentIds = new Set<string>();
    if (hostId) {
        sameHostSegmentIds.add(hostId);
        const hostTrunk = draft.trunks?.[hostId];
        if (hostTrunk) {
            for (const s of hostTrunk.segments ?? []) sameHostSegmentIds.add(s.id);
        } else {
            const hostBranch = draft.branches?.[hostId];
            if (hostBranch) {
                for (const s of hostBranch.segments ?? []) sameHostSegmentIds.add(s.id);
            }
        }
    }

    const excludeOwnSegmentIds = new Set<string>();
    if (excludeMemberId) {
        excludeOwnSegmentIds.add(excludeMemberId);
        const exBranch = draft.branches?.[excludeMemberId];
        if (exBranch) {
            for (const s of exBranch.segments ?? []) excludeOwnSegmentIds.add(s.id);
        } else {
            const exTrunk = draft.trunks?.[excludeMemberId];
            if (exTrunk) {
                for (const s of exTrunk.segments ?? []) excludeOwnSegmentIds.add(s.id);
            }
        }
    }

    const trimSameHostStart = (
        start: { x: number; y: number; z: number },
        end: { x: number; y: number; z: number },
    ) => {
        const sx = end.x - start.x;
        const sy = end.y - start.y;
        const sz = end.z - start.z;
        const len = Math.hypot(sx, sy, sz);
        const frac = len > 0.5 ? Math.min(0.45, 1.5 / len) : 0;
        return frac > 0
            ? { x: start.x + sx * frac, y: start.y + sy * frac, z: start.z + sz * frac }
            : start;
    };

    const index = leafPathIndexFor(draft);
    const candidates = queryLeafPathIndex(
        index,
        pMinX - leafRadiusMm, pMinY - leafRadiusMm, pMinZ - leafRadiusMm,
        pMaxX + leafRadiusMm, pMaxY + leafRadiusMm, pMaxZ + leafRadiusMm,
    );

    for (const record of candidates) {
        if (record.kind === 'host') {
            if (record.id === hostId || record.id === excludeMemberId) continue;
            if (excludedHostIds?.has(record.id)) continue;
            for (const seg of record.segments) {
                if (pathIntersectsSegment(
                    pMinX, pMinY, pMinZ, pMaxX, pMaxY, pMaxZ,
                    knotPos, tipPos, leafRadiusMm,
                    seg.start, seg.end, seg.radius,
                )) return true;
            }
            continue;
        }

        if (record.kind === 'branch') {
            if (record.id === hostId || record.id === excludeMemberId) continue;
            if (excludedHostIds?.has(record.id)) continue;
            const parentShaftId = record.parentShaftId;
            if (parentShaftId && (excludedHostIds?.has(parentShaftId) || excludeOwnSegmentIds.has(parentShaftId))) continue;
            const sameHost = Boolean(parentShaftId && sameHostSegmentIds.has(parentShaftId));
            const rStart = sameHost ? trimmedStart : knotPos;
            const rMinX = sameHost ? tMinX : pMinX;
            const rMaxX = sameHost ? tMaxX : pMaxX;
            const rMinY = sameHost ? tMinY : pMinY;
            const rMaxY = sameHost ? tMaxY : pMaxY;
            const rMinZ = sameHost ? tMinZ : pMinZ;
            const rMaxZ = sameHost ? tMaxZ : pMaxZ;
            for (let segIdx = 0; segIdx < record.segments.length; segIdx++) {
                const seg = record.segments[segIdx];
                const segStart = sameHost && segIdx === 0 ? trimSameHostStart(seg.start, seg.end) : seg.start;
                const pathR = sameHost ? Math.min(leafRadiusMm, 0.18) : leafRadiusMm;
                const segRadius = sameHost ? 0.18 : seg.radius;
                if (pathIntersectsSegment(
                    rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ,
                    rStart, tipPos, pathR,
                    segStart, seg.end, segRadius,
                )) return true;
            }
            continue;
        }

        if (record.kind === 'leaf') {
            if (record.id === excludeMemberId) continue;
            if (excludedHostIds?.has(record.parentShaftId ?? '') || excludeOwnSegmentIds.has(record.parentShaftId ?? '')) continue;
            const sameHost = Boolean(record.parentShaftId && sameHostSegmentIds.has(record.parentShaftId));
            const rStart = sameHost ? trimmedStart : knotPos;
            const rMinX = sameHost ? tMinX : pMinX;
            const rMaxX = sameHost ? tMaxX : pMaxX;
            const rMinY = sameHost ? tMinY : pMinY;
            const rMaxY = sameHost ? tMaxY : pMaxY;
            const rMinZ = sameHost ? tMinZ : pMinZ;
            const rMaxZ = sameHost ? tMaxZ : pMaxZ;
            const sibStart = sameHost ? trimSameHostStart(record.parentKnotPos, record.tip) : record.parentKnotPos;
            const pathR = sameHost ? Math.min(leafRadiusMm, 0.18) : leafRadiusMm;
            const effRadius = sameHost ? 0.18 : Math.max(0.18, record.bodyDiameterMm * 0.25);
            if (pathIntersectsSegment(
                rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ,
                rStart, tipPos, pathR,
                sibStart, record.tip, effRadius,
            )) return true;
            continue;
        }

        if (record.id === excludeMemberId) continue;
        if (pathIntersectsSegment(
            pMinX, pMinY, pMinZ, pMaxX, pMaxY, pMaxZ,
            knotPos, tipPos, leafRadiusMm,
            record.a, record.b, record.radius,
        )) return true;
    }

    return false;
}

/**
 * Multi-segment crossing check for a hosted Branch (every shaft segment plus
 * final contact cone chord) against all other supports in the draft.
 */
export function branchPathCrossesSupports(
    branch: { id?: string; parentKnotId?: string; segments: Segment[]; contactCone?: { pos: { x: number; y: number; z: number }; profile?: { bodyDiameterMm?: number; contactDiameterMm?: number } } },
    draft: SupportState,
    hostId: string | null,
    excludedHostIds?: ReadonlySet<string>,
    excludeMemberId?: string,
    parentKnotPos?: { x: number; y: number; z: number },
): boolean {
    const memberExclude = excludeMemberId ?? branch.id;
    let lastEnd: { x: number; y: number; z: number } | undefined =
        parentKnotPos ?? (branch.parentKnotId ? draft.knots?.[branch.parentKnotId]?.pos : undefined);
    let lastRadius = 0.25;

    for (const seg of branch.segments ?? []) {
        const span = hostSegmentSpan(draft, branch, seg);
        const segStart = span?.start ?? seg.bottomJoint?.pos ?? lastEnd;
        const segEnd = span?.end ?? seg.topJoint?.pos ?? branch.contactCone?.pos;
        if (!segStart || !segEnd) continue;
        const segRadius = Math.max(0.2, (seg.diameter ?? 0.9) * 0.5);
        if (leafConeCrossesSupports(
            segStart,
            segEnd,
            segRadius,
            segRadius,
            draft,
            hostId,
            { excludedObstacleHostIds: excludedHostIds, excludeMemberId: memberExclude, marginMm: 0 },
        )) {
            return true;
        }
        lastEnd = segEnd;
        lastRadius = segRadius;
    }

    const tipPos = branch.contactCone?.pos;
    if (tipPos && lastEnd && Math.hypot(tipPos.x - lastEnd.x, tipPos.y - lastEnd.y, tipPos.z - lastEnd.z) > 1e-3) {
        const coneProfile = branch.contactCone?.profile;
        const baseRadiusMm = Math.max(0.18, (coneProfile?.bodyDiameterMm ?? lastRadius * 2) * 0.5);
        const tipRadiusMm = Math.max(0.1, (coneProfile?.contactDiameterMm ?? 0.28) * 0.5);
        if (leafConeCrossesSupports(
            lastEnd,
            tipPos,
            baseRadiusMm,
            tipRadiusMm,
            draft,
            hostId,
            { excludedObstacleHostIds: excludedHostIds, excludeMemberId: memberExclude },
        )) {
            return true;
        }
    }

    return false;
}

/** Shaft samples per segment for fanning host picking. */
const SHAFT_SAMPLES_PER_SEGMENT = 10;
const EMPTY_FAN_HOST_ID_SET: ReadonlySet<string> = new Set<string>();
/** Max leaf-fanning convergence passes. */
const MAX_FANNING_PASSES = 5;

/**
 * Collect shaft sample points from a snapshot — the fanning host pool.
 *
 * The pool is every collection whose type declares `canBeGridHost`.
 * Stump-origin trunks are excluded: they never host fan leaves.
 *
 * The pool spans EVERY model, so host choosers must filter on `modelId`.
 */
const GRID_HOST_TYPE_BY_KEY = new Map<string, SupportTypeId>(
    GRID_HOST_TYPES.map((descriptor) => [descriptor.location.key as string, descriptor.id]),
);

const FAN_SHAFT_GRID_CELL_MM = 8;
const FAN_SHAFT_GRID_MIN_POINTS = 256;

interface FanShaftSpatialGrid {
    length: number;
    cells: Map<number, number[]>;
}

const shaftPointSpatialGridCache = new WeakMap<readonly FanShaftPoint[], FanShaftSpatialGrid>();

function fanShaftGridKey(cx: number, cy: number): number {
    return (cx + 4096) * 8192 + (cy + 4096);
}

function getFanShaftSpatialGrid(shaftPoints: readonly FanShaftPoint[]): FanShaftSpatialGrid {
    const existing = shaftPointSpatialGridCache.get(shaftPoints);
    if (existing && existing.length === shaftPoints.length) return existing;
    const cells = new Map<number, number[]>();
    for (let i = 0; i < shaftPoints.length; i++) {
        const p = shaftPoints[i].pos;
        const key = fanShaftGridKey(
            Math.floor(p.x / FAN_SHAFT_GRID_CELL_MM),
            Math.floor(p.y / FAN_SHAFT_GRID_CELL_MM),
        );
        const bucket = cells.get(key);
        if (bucket) bucket.push(i);
        else cells.set(key, [i]);
    }
    const grid = { length: shaftPoints.length, cells };
    shaftPointSpatialGridCache.set(shaftPoints, grid);
    return grid;
}

function queryFanShaftPointIndices(
    shaftPoints: readonly FanShaftPoint[],
    x: number,
    y: number,
    radiusMm: number,
): number[] {
    const grid = getFanShaftSpatialGrid(shaftPoints);
    const cx0 = Math.floor((x - radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const cx1 = Math.floor((x + radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const cy0 = Math.floor((y - radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const cy1 = Math.floor((y + radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const indices: number[] = [];
    for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
            const bucket = grid.cells.get(fanShaftGridKey(cx, cy));
            if (!bucket) continue;
            for (let bi = 0; bi < bucket.length; bi++) {
                indices.push(bucket[bi]);
            }
        }
    }
    indices.sort((a, b) => a - b);
    return indices;
}

function appendEntityFanShaftPoints(
    draft: SupportState,
    hostTypeId: SupportTypeId,
    hostId: string,
    entity: HostEntity,
    out: FanShaftPoint[],
    near?: { x: number; y: number },
    radiusMm?: number,
): void {
    if (entity.origin === NEAR_PLATE_ORIGIN) return;
    for (const seg of entity.segments ?? []) {
        // Resolve through hostSegmentSpan so bottom segments (which rise
        // from the root top with no bottomJoint entity) are sampled along
        // the exact same line validateAndCullOrphans checks. Segments with
        // neither joints nor a root/cone anchor still return null.
        const span = hostSegmentSpan(draft, entity, seg);
        if (!span) continue;
        const { start, end } = span;
        if (near && radiusMm !== undefined) {
            // Only segments whose plan distance to the tip can put a
            // sample inside the fan radius. Without this every candidate
            // walked every host segment's 10 samples; the fan was the
            // dominant placement cost on a few-hundred-support forest.
            const sx = end.x - start.x;
            const sy = end.y - start.y;
            const lenSq = sx * sx + sy * sy;
            const t = lenSq > 1e-9
                ? Math.min(1, Math.max(0, ((near.x - start.x) * sx + (near.y - start.y) * sy) / lenSq))
                : 0;
            const dx = start.x + sx * t - near.x;
            const dy = start.y + sy * t - near.y;
            if (dx * dx + dy * dy > radiusMm * radiusMm) continue;
        }
        const diameter = seg.diameter ?? 1.0;
        for (let i = 0; i <= SHAFT_SAMPLES_PER_SEGMENT; i++) {
            const t = i / SHAFT_SAMPLES_PER_SEGMENT;
            out.push({
                hostTypeId,
                hostId,
                segmentId: seg.id,
                t,
                pos: {
                    x: start.x + (end.x - start.x) * t,
                    y: start.y + (end.y - start.y) * t,
                    z: start.z + (end.z - start.z) * t,
                },
                diameter,
            });
        }
    }
}

export function collectFanShaftPoints(
    draft: SupportState,
    near?: { x: number; y: number },
    radiusMm?: number,
): FanShaftPoint[] {
    const shaftPoints: FanShaftPoint[] = [];
    for (const { hostTypeId, hostId, entity } of collectHostEntities(draft)) {
        appendEntityFanShaftPoints(draft, hostTypeId, hostId, entity, shaftPoints, near, radiusMm);
    }
    return shaftPoints;
}

/**
 * Sample shaft points (`t ∈ [0.20, 0.85]`) on placed Sticks with diameter >= 0.70 mm
 * so stabilizer Leaves can fan onto anchored scenic-base/body Stick struts.
 */
export function collectStickFanShaftPoints(
    draft: SupportState,
    modelId: string,
    near?: { x: number; y: number },
    radiusMm?: number,
    excludeStickIds?: ReadonlySet<string>,
): FanShaftPoint[] {
    const shaftPoints: FanShaftPoint[] = [];
    const radiusSq = radiusMm !== undefined ? radiusMm * radiusMm : undefined;
    for (const [stickId, stick] of Object.entries(draft.sticks ?? {})) {
        if (stick.modelId !== modelId) continue;
        if (excludeStickIds?.has(stickId)) continue;
        for (const seg of stick.segments ?? []) {
            const diameter = seg.diameter ?? 0.8;
            if (diameter < 0.70) continue;
            const start = seg.bottomJoint?.pos ?? stick.contactConeA.pos;
            const end = seg.topJoint?.pos ?? stick.contactConeB.pos;
            if (!start || !end) continue;
            if (near && radiusSq !== undefined) {
                const sx = end.x - start.x;
                const sy = end.y - start.y;
                const lenSq = sx * sx + sy * sy;
                const tProj = lenSq > 1e-9
                    ? Math.min(1, Math.max(0, ((near.x - start.x) * sx + (near.y - start.y) * sy) / lenSq))
                    : 0;
                const dx = start.x + sx * tProj - near.x;
                const dy = start.y + sy * tProj - near.y;
                if (dx * dx + dy * dy > radiusSq) continue;
            }
            const sampleCount = 6;
            for (let i = 0; i <= sampleCount; i++) {
                const t = 0.20 + (i / sampleCount) * 0.65;
                shaftPoints.push({
                    hostTypeId: 'stick',
                    hostId: stickId,
                    segmentId: seg.id,
                    t,
                    pos: {
                        x: start.x + (end.x - start.x) * t,
                        y: start.y + (end.y - start.y) * t,
                        z: start.z + (end.z - start.z) * t,
                    },
                    diameter,
                });
            }
        }
    }
    return shaftPoints;
}

interface IndexedShaftSegEntry {
    hostTypeId: SupportTypeId;
    hostId: string;
    segmentId: string;
    start: Vec3;
    end: Vec3;
    diameter: number;
    tStart: number;
    tSpan: number;
    sampleCount: number;
    removed: boolean;
}

interface CrossPoolSpatialCacheEntry {
    version: number;
    modelId: string;
    trunkSegs: IndexedShaftSegEntry[];
    branchSegs: IndexedShaftSegEntry[];
    trunkGrid: Map<number, number[]>;
    branchGrid: Map<number, number[]>;
    trunkSegIndicesById: Map<string, number[]>;
    branchSegIndicesById: Map<string, number[]>;
    trunkShaftIds: Set<string>;
    branchParentKnotById: Map<string, string>;
    trunkSeen: Int32Array;
    branchSeen: Int32Array;
    queryStamp: number;
}

const crossPoolSpatialCache = new WeakMap<SupportState, CrossPoolSpatialCacheEntry>();

function insertSegIntoSpatialGrid(
    grid: Map<number, number[]>,
    start: Vec3,
    end: Vec3,
    segIdx: number,
): void {
    const cx0 = Math.floor(Math.min(start.x, end.x) / FAN_SHAFT_GRID_CELL_MM);
    const cx1 = Math.floor(Math.max(start.x, end.x) / FAN_SHAFT_GRID_CELL_MM);
    const cy0 = Math.floor(Math.min(start.y, end.y) / FAN_SHAFT_GRID_CELL_MM);
    const cy1 = Math.floor(Math.max(start.y, end.y) / FAN_SHAFT_GRID_CELL_MM);
    for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
            const key = fanShaftGridKey(cx, cy);
            const bucket = grid.get(key);
            if (bucket) bucket.push(segIdx);
            else grid.set(key, [segIdx]);
        }
    }
}

function appendIndexedBranch(
    draft: SupportState,
    entry: CrossPoolSpatialCacheEntry,
    branchId: string,
    branch: Branch,
): void {
    if (branch.modelId !== entry.modelId) return;
    const pKnot = branch.parentKnotId ? draft.knots?.[branch.parentKnotId] : undefined;
    if (!pKnot || !entry.trunkShaftIds.has(pKnot.parentShaftId)) return;
    if (branch.parentKnotId) entry.branchParentKnotById.set(branchId, branch.parentKnotId);
    const indices: number[] = [];
    for (const seg of branch.segments ?? []) {
        const span = hostSegmentSpan(draft, branch, seg);
        if (!span) continue;
        const idx = entry.branchSegs.length;
        entry.branchSegs.push({
            hostTypeId: 'branch',
            hostId: branchId,
            segmentId: seg.id,
            start: span.start,
            end: span.end,
            diameter: seg.diameter ?? 1.0,
            tStart: 0.45,
            tSpan: 0.55,
            sampleCount: 7,
            removed: false,
        });
        insertSegIntoSpatialGrid(entry.branchGrid, span.start, span.end, idx);
        indices.push(idx);
    }
    if (indices.length > 0) entry.branchSegIndicesById.set(branchId, indices);
}

function appendIndexedTrunk(
    draft: SupportState,
    entry: CrossPoolSpatialCacheEntry,
    hostTypeId: SupportTypeId,
    hostId: string,
    entity: HostEntity,
): void {
    if (entity.modelId === entry.modelId) {
        entry.trunkShaftIds.add(hostId);
        for (const s of entity.segments ?? []) entry.trunkShaftIds.add(s.id);
    }
    if (entity.origin === NEAR_PLATE_ORIGIN) return;
    const indices: number[] = [];
    for (const seg of entity.segments ?? []) {
        const span = hostSegmentSpan(draft, entity, seg);
        if (!span) continue;
        const idx = entry.trunkSegs.length;
        entry.trunkSegs.push({
            hostTypeId,
            hostId,
            segmentId: seg.id,
            start: span.start,
            end: span.end,
            diameter: seg.diameter ?? 1.0,
            tStart: 0,
            tSpan: 1,
            sampleCount: SHAFT_SAMPLES_PER_SEGMENT,
            removed: false,
        });
        insertSegIntoSpatialGrid(entry.trunkGrid, span.start, span.end, idx);
        indices.push(idx);
    }
    if (indices.length > 0) entry.trunkSegIndicesById.set(`${hostTypeId}\0${hostId}`, indices);
}

function buildCrossPoolSpatialCache(draft: SupportState, modelId: string): CrossPoolSpatialCacheEntry {
    const entry: CrossPoolSpatialCacheEntry = {
        version: draftVersion(draft),
        modelId,
        trunkSegs: [],
        branchSegs: [],
        trunkGrid: new Map(),
        branchGrid: new Map(),
        trunkSegIndicesById: new Map(),
        branchSegIndicesById: new Map(),
        trunkShaftIds: new Set(),
        branchParentKnotById: new Map(),
        trunkSeen: new Int32Array(256),
        branchSeen: new Int32Array(256),
        queryStamp: 0,
    };
    for (const { hostTypeId, hostId, entity } of collectHostEntities(draft)) {
        appendIndexedTrunk(draft, entry, hostTypeId, hostId, entity);
    }
    for (const [branchId, branch] of Object.entries(draft.branches ?? {})) {
        appendIndexedBranch(draft, entry, branchId, branch);
    }
    entry.trunkSeen = new Int32Array(Math.max(entry.trunkSegs.length, 256));
    entry.branchSeen = new Int32Array(Math.max(entry.branchSegs.length, 256));
    return entry;
}

function syncCrossPoolSpatialCache(draft: SupportState, modelId: string): CrossPoolSpatialCacheEntry {
    const curVer = draftVersion(draft);
    const cached = isOwnedDraft(draft) ? crossPoolSpatialCache.get(draft) : undefined;
    if (!cached || cached.modelId !== modelId) {
        const built = buildCrossPoolSpatialCache(draft, modelId);
        if (isOwnedDraft(draft)) crossPoolSpatialCache.set(draft, built);
        return built;
    }
    if (cached.version === curVer) return cached;
    const ops = draftMutationsSince(draft, cached.version);
    if (!ops) {
        const built = buildCrossPoolSpatialCache(draft, modelId);
        crossPoolSpatialCache.set(draft, built);
        return built;
    }
    for (const op of ops) {
        if (op.kind === 'invalidate') {
            const built = buildCrossPoolSpatialCache(draft, modelId);
            crossPoolSpatialCache.set(draft, built);
            return built;
        }
        if (op.collectionKey === 'roots') {
            if (op.kind !== 'addPrimitive') {
                const built = buildCrossPoolSpatialCache(draft, modelId);
                crossPoolSpatialCache.set(draft, built);
                return built;
            }
            continue;
        }
        if (op.collectionKey === 'knots') {
            if (op.kind !== 'addPrimitive') {
                for (const [bId, kId] of cached.branchParentKnotById) {
                    if (kId === op.id && draft.branches?.[bId]) {
                        const built = buildCrossPoolSpatialCache(draft, modelId);
                        crossPoolSpatialCache.set(draft, built);
                        return built;
                    }
                }
            }
            continue;
        }
        const hostTypeId = GRID_HOST_TYPE_BY_KEY.get(op.collectionKey);
        if (hostTypeId) {
            if (op.kind === 'removeEntity' || op.kind === 'replaceEntity') {
                const oldKey = `${hostTypeId}\0${op.id}`;
                const oldIndices = cached.trunkSegIndicesById.get(oldKey);
                if (oldIndices) {
                    for (const idx of oldIndices) cached.trunkSegs[idx].removed = true;
                    cached.trunkSegIndicesById.delete(oldKey);
                }
            }
            if (op.kind === 'addEntity' || op.kind === 'replaceEntity') {
                const entity = hostEntityOf(draft, hostTypeId, op.id);
                if (entity) appendIndexedTrunk(draft, cached, hostTypeId, op.id, entity);
            }
            continue;
        }
        if (op.collectionKey === 'branches') {
            if (op.kind === 'removeEntity' || op.kind === 'replaceEntity') {
                const oldIndices = cached.branchSegIndicesById.get(op.id);
                if (oldIndices) {
                    for (const idx of oldIndices) cached.branchSegs[idx].removed = true;
                    cached.branchSegIndicesById.delete(op.id);
                }
                cached.branchParentKnotById.delete(op.id);
            }
            if (op.kind === 'addEntity' || op.kind === 'replaceEntity') {
                const branch = draft.branches?.[op.id];
                if (branch) appendIndexedBranch(draft, cached, op.id, branch);
            }
        }
    }
    if (cached.trunkSeen.length < cached.trunkSegs.length) {
        cached.trunkSeen = new Int32Array(Math.max(cached.trunkSegs.length * 2, 256));
        cached.queryStamp = 0;
    }
    if (cached.branchSeen.length < cached.branchSegs.length) {
        cached.branchSeen = new Int32Array(Math.max(cached.branchSegs.length * 2, 256));
        cached.queryStamp = 0;
    }
    cached.version = curVer;
    return cached;
}

function queryIndexedSegsNear(
    entry: CrossPoolSpatialCacheEntry,
    segs: readonly IndexedShaftSegEntry[],
    grid: Map<number, number[]>,
    seen: Int32Array,
    near: { x: number; y: number },
    radiusMm: number,
    out: FanShaftPoint[],
    maxSegMinZ?: number,
): void {
    const cx0 = Math.floor((near.x - radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const cx1 = Math.floor((near.x + radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const cy0 = Math.floor((near.y - radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    const cy1 = Math.floor((near.y + radiusMm) / FAN_SHAFT_GRID_CELL_MM);
    let stamp = ++entry.queryStamp;
    if (stamp <= 0) {
        entry.trunkSeen.fill(0);
        entry.branchSeen.fill(0);
        entry.queryStamp = 1;
        stamp = 1;
    }
    const matched: number[] = [];
    for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
            const bucket = grid.get(fanShaftGridKey(cx, cy));
            if (!bucket) continue;
            for (let bi = 0; bi < bucket.length; bi++) {
                const idx = bucket[bi];
                if (seen[idx] === stamp) continue;
                seen[idx] = stamp;
                matched.push(idx);
            }
        }
    }
    if (matched.length === 0) return;
    matched.sort((a, b) => a - b);
    const radiusSq = radiusMm * radiusMm;
    for (let mi = 0; mi < matched.length; mi++) {
        const seg = segs[matched[mi]];
        if (!seg || seg.removed) continue;
        const { start, end } = seg;
        if (maxSegMinZ !== undefined) {
            const dz = end.z - start.z;
            const z0 = start.z + dz * seg.tStart;
            const z1 = start.z + dz * (seg.tStart + seg.tSpan);
            if (Math.min(z0, z1) > maxSegMinZ) continue;
        }
        const sx = end.x - start.x;
        const sy = end.y - start.y;
        const lenSq = sx * sx + sy * sy;
        const tProj = lenSq > 1e-9
            ? Math.min(1, Math.max(0, ((near.x - start.x) * sx + (near.y - start.y) * sy) / lenSq))
            : 0;
        const dx = start.x + sx * tProj - near.x;
        const dy = start.y + sy * tProj - near.y;
        if (dx * dx + dy * dy > radiusSq) continue;
        for (let i = 0; i <= seg.sampleCount; i++) {
            const t = seg.tStart + (i / seg.sampleCount) * seg.tSpan;
            out.push({
                hostTypeId: seg.hostTypeId,
                hostId: seg.hostId,
                segmentId: seg.segmentId,
                t,
                pos: {
                    x: start.x + (end.x - start.x) * t,
                    y: start.y + (end.y - start.y) * t,
                    z: start.z + (end.z - start.z) * t,
                },
                diameter: seg.diameter,
            });
        }
    }
}

function collectHostFanShaftPointsNear(
    draft: SupportState,
    modelId: string,
    near: { x: number; y: number },
    radiusMm: number,
): FanShaftPoint[] {
    if (!isOwnedDraft(draft)) {
        return collectFanShaftPoints(draft, near, radiusMm);
    }
    const spatial = syncCrossPoolSpatialCache(draft, modelId);
    const out: FanShaftPoint[] = [];
    queryIndexedSegsNear(spatial, spatial.trunkSegs, spatial.trunkGrid, spatial.trunkSeen, near, radiusMm, out);
    return out;
}

function collectTrunkAndBranchFanShaftPointsNear(
    draft: SupportState,
    modelId: string,
    near: { x: number; y: number; z?: number },
    radiusMm: number,
): FanShaftPoint[] {
    if (!isOwnedDraft(draft)) {
        return [
            ...collectFanShaftPoints(draft, near, radiusMm),
            ...collectBranchFanShaftPoints(draft, modelId, undefined, near, radiusMm),
        ];
    }
    const spatial = syncCrossPoolSpatialCache(draft, modelId);
    const out: FanShaftPoint[] = [];
    const maxSegMinZ = typeof near.z === 'number' ? near.z - 0.399 : undefined;
    queryIndexedSegsNear(spatial, spatial.trunkSegs, spatial.trunkGrid, spatial.trunkSeen, near, radiusMm, out, maxSegMinZ);
    queryIndexedSegsNear(spatial, spatial.branchSegs, spatial.branchGrid, spatial.branchSeen, near, radiusMm, out, maxSegMinZ);
    return out;
}

/**
 * Sample upper shaft points (`t ∈ [0.35, 0.90]`) on placed Branches for
 * 2-level `Trunk -> Branch -> Leaf` crown attachments. Excludes the lowest
 * 35% of the branch shaft so child leaves sprout near the upper crown rather
 * than bunching onto the trunk's parent knot.
 */
export function collectBranchFanShaftPoints(
    draft: SupportState,
    modelId: string,
    onlyBranchIds?: ReadonlySet<string>,
    near?: { x: number; y: number },
    radiusMm?: number,
    excludeBranchIds?: ReadonlySet<string>,
): FanShaftPoint[] {
    const shaftPoints: FanShaftPoint[] = [];
    // Restrict multi-host branch pooling to 1st-level trunk-hosted branches
    // so rehosting never creates 3-level Trunk -> Branch -> Branch chains.
    let trunkShaftIds: Set<string> | null = null;
    if (!onlyBranchIds) {
        trunkShaftIds = new Set<string>();
        for (const [tid, trunk] of Object.entries(draft.trunks ?? {})) {
            if (trunk.modelId !== modelId) continue;
            trunkShaftIds.add(tid);
            for (const s of trunk.segments ?? []) trunkShaftIds.add(s.id);
        }
    }
    const radiusSq = radiusMm !== undefined ? radiusMm * radiusMm : undefined;
    for (const [branchId, branch] of Object.entries(draft.branches ?? {})) {
        if (branch.modelId !== modelId) continue;
        if (excludeBranchIds?.has(branchId)) continue;
        if (onlyBranchIds && !onlyBranchIds.has(branchId)) continue;
        if (trunkShaftIds) {
            const pKnot = branch.parentKnotId ? draft.knots?.[branch.parentKnotId] : undefined;
            if (!pKnot || !trunkShaftIds.has(pKnot.parentShaftId)) continue;
        }
        for (const seg of branch.segments ?? []) {
            const span = hostSegmentSpan(draft, branch, seg);
            if (!span) continue;
            const { start, end } = span;
            if (near && radiusSq !== undefined) {
                const sx = end.x - start.x;
                const sy = end.y - start.y;
                const lenSq = sx * sx + sy * sy;
                const tProj = lenSq > 1e-9
                    ? Math.min(1, Math.max(0, ((near.x - start.x) * sx + (near.y - start.y) * sy) / lenSq))
                    : 0;
                const dx = start.x + sx * tProj - near.x;
                const dy = start.y + sy * tProj - near.y;
                if (dx * dx + dy * dy > radiusSq) continue;
            }
            const diameter = seg.diameter ?? 1.0;
            const sampleCount = 7;
            for (let i = 0; i <= sampleCount; i++) {
                const t = 0.45 + (i / sampleCount) * 0.55;
                shaftPoints.push({
                    hostTypeId: 'branch',
                    hostId: branchId,
                    segmentId: seg.id,
                    t,
                    pos: {
                        x: start.x + (end.x - start.x) * t,
                        y: start.y + (end.y - start.y) * t,
                        z: start.z + (end.z - start.z) * t,
                    },
                    diameter,
                });
            }
        }
    }
    return shaftPoints;
}

/**
 * Where a fan attempt attached, and the id of the entity it built there.
 *
 * `entityId` names the place, not the type; the caller indexes by `kind`.
 */
export type FanLeafResult =
    | { ok: true; kind: AttachmentKind; draft: SupportState; hostTypeId: SupportTypeId; hostId: string; entityId: string; distMm: number; angleDeg: number }
    | {
        ok: false;
        reason: FanLeafRefusal;
        /** Plan distance to the closest same-model host sample, whatever it was.
         *  `noHost` alone cannot say whether there was no host or only a far
         *  one, which is the difference between widening the reach and
         *  something else. */
        nearestHostMm?: number;
        /** Plan distance and angle of the closest sample that DID clear the
         *  angle gate: set means a legal host exists but was out of reach,
         *  unset means the angle gate was the binder. */
        nearestSteepMm?: number;
        steepAngleDeg?: number;
    };

/** How a fanning/cluster link picks its host among eligible shaft samples.
 *  `steepest` (placement fanning) reads as a real branch; `nearest` (chunk
 *  consolidation) keeps the link local instead of reaching for the tallest
 *  pillar in range. */
export type FanHostOrder = 'steepest' | 'nearest';

// ---------------------------------------------------------------------------
// Fanning orphan detection & legacy rehost
// ---------------------------------------------------------------------------

function pointToSegmentDistanceSq(
    p: { x: number; y: number; z: number },
    a: { x: number; y: number; z: number },
    b: { x: number; y: number; z: number },
): number {
    const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
    const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
    const ab2 = abx * abx + aby * aby + abz * abz;
    if (ab2 < 1e-9) return apx * apx + apy * apy + apz * apz;
    const t = Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / ab2));
    const cx = a.x + abx * t, cy = a.y + aby * t, cz = a.z + abz * t;
    const dx = p.x - cx, dy = p.y - cy, dz = p.z - cz;
    return dx * dx + dy * dy + dz * dz;
}

/**
 * The world-space span of a trunk segment — the line a hosted member's knot has
 * to lie on. This is the ONE resolver for it: the merge knot search WALKS this
 * line while `validateAndCullOrphans` measures the knot's drift against it, so
 * two resolvers that disagree leave the knot floating beside its shaft and the
 * validator culls the whole member as `drift` — silently stripping the support
 * it was placed for.
 *
 * Both ends carry by-design fallbacks, and the validator's semantics here are
 * load-bearing (see the constraint notes below), so they are reproduced
 * verbatim.
 */
function hostSegmentSpan(
    draft: SupportState,
    host: { rootId?: string; parentKnotId?: string; segments: Array<{ bottomJoint?: { pos: { x: number; y: number; z: number } } | null; topJoint?: { pos: { x: number; y: number; z: number } } | null }>; contactCone?: { pos: { x: number; y: number; z: number } } },
    seg: { bottomJoint?: { pos: { x: number; y: number; z: number } } | null; topJoint?: { pos: { x: number; y: number; z: number } } | null },
): { start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number } } | null {
    // Bottom segments carry no bottomJoint by design (trunks rise from the root
    // plate; branches rise from their parentKnot). Using anything else here is
    // what produced the `drift` culls.
    const root = draft.roots[host.rootId ?? ''];
    const parentKnot = host.parentKnotId ? draft.knots[host.parentKnotId] : undefined;
    const start = seg.bottomJoint?.pos ?? (root ? {
        x: root.transform.pos.x,
        y: root.transform.pos.y,
        z: root.transform.pos.z + (root.diskHeight ?? 0) + (root.coneHeight ?? 0),
    } : parentKnot?.pos);
    // Top segments connect to the contact cone and carry no topJoint by design
    // — the cone position IS the segment top. Without this fallback every knot
    // hosted high on a trunk (the best, shortest spans) was culled as
    // missingHost.
    const end = seg.topJoint?.pos ?? host.contactCone?.pos;
    return start && end ? { start, end } : null;
}

/**
 * Rehost knots whose `parentShaftId` is an entity id rather than the segment
 * id they now use (legacy fan leaves/branches) to the nearest segment of that
 * host.
 */
export function rehostLegacyKnots(
    draft: SupportState,
    modelId?: string,
    options?: { preserveManual?: boolean },
): SupportState {
    const owned = isOwnedDraft(draft);
    let nextDraft = draft;
    let nextKnots = draft.knots;
    let changed = false;
    // Whichever host type owns the id, not trunks by name: a legacy knot points
    // at a host entity, and which type that is, is the collection it lives in.
    const hostByEntityId = new Map(
        collectHostEntities(draft)
            .filter(({ entity }) => modelId === undefined || entity.modelId === modelId)
            .map(({ hostId, entity }) => [hostId, entity]),
    );
    for (const [kid, knot] of Object.entries(draft.knots)) {
        const legacyHost = hostByEntityId.get(knot.parentShaftId);
        if (legacyHost && (!options?.preserveManual || Boolean(legacyHost.generatedBy))) {
            let bestSeg: typeof legacyHost.segments[0] | null = null;
            let bestDist2 = Infinity;
            let bestT = 0;
            for (const seg of legacyHost.segments) {
                const span = hostSegmentSpan(nextDraft, legacyHost, seg);
                if (!span) continue;
                const { start, end } = span;
                // Compute t of projection of knot.pos onto segment
                const abx = end.x - start.x, aby = end.y - start.y, abz = end.z - start.z;
                const apx = knot.pos.x - start.x, apy = knot.pos.y - start.y, apz = knot.pos.z - start.z;
                const ab2 = abx * abx + aby * aby + abz * abz;
                const t = ab2 < 1e-9 ? 0 : Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / ab2));
                const cx = start.x + abx * t, cy = start.y + aby * t, cz = start.z + abz * t;
                const d2 = (knot.pos.x - cx) ** 2 + (knot.pos.y - cy) ** 2 + (knot.pos.z - cz) ** 2;
                if (d2 < bestDist2) {
                    bestDist2 = d2;
                    bestSeg = seg as typeof legacyHost.segments[0];
                    bestT = t;
                }
            }
            if (bestSeg) {
                const updated: typeof knot = { ...knot, parentShaftId: bestSeg.id, t: bestT };
                if (owned) {
                    nextDraft = draftAddPrimitive(nextDraft, 'knots', updated);
                } else {
                    nextKnots = { ...nextKnots, [kid]: updated };
                }
                changed = true;
            }
        }
    }
    if (!changed) return draft;
    return owned ? nextDraft : { ...draft, knots: nextKnots };
}

function reencodeConeSettingsHex(
    hex: string | undefined,
    cone: ContactCone,
    shaftDiameterMm: number | undefined,
): string | undefined {
    if (typeof hex !== 'string' || hex.length === 0) return hex;
    const fallback = getSettings();
    const decoded = decodeSupportSettingsHex(hex, fallback) ?? fallback;
    return encodeSupportSettingsHex(
        applySizingOverridesToSettings(decoded, {
            tipContactDiameterMm: cone.profile.contactDiameterMm,
            tipBodyDiameterMm: cone.profile.bodyDiameterMm,
            ...(shaftDiameterMm !== undefined ? { shaftDiameterMm } : {}),
        }),
    );
}

/**
 * Enforce "contact cone body == the shaft it sits on" across the whole draft —
 * the same geometry a settings-driven rebuild from the shaft produces. The
 * resize pass thickens shafts AFTER cones are built, so a cone body lags its
 * (thickened) shaft and renders as a visible step; conversely a leaf fanned
 * while its host was temporarily thicker, a transplanted replacement profile,
 * or a re-run over a resized forest can leave a cone wider than its shaft.
 * The contact diameter moves only upward, to the same 20%-of-shaft floor the
 * sizing applies (clamped by `maxContactDiameterMm` when explicitly capped):
 * the forest resize can thicken a trunk long after its cone was built, and a
 * fat trunk under a needle-thin contact is the visible mismatch this pass
 * exists to stop. An explicit larger contact is kept.
 */
export function syncContactConeDiameters(
    draft: SupportState,
    modelId?: string,
    autoSettings?: Partial<AutoSupportSettings>,
    collisionMesh?: THREE.Mesh,
    options?: { preserveManual?: boolean },
): SupportState {
    // Which types contribute their segment diameters, from each type's declared
    // `coneBodyFollows`. A type whose cone body is left alone (stick, stump)
    // declares no source rather than being filtered out.
    const diameterBySegmentId = new Map<string, number>();
    for (const descriptor of SUPPORT_TYPES) {
        if (descriptor.coneBodyFollows !== 'ownFirstSegment'
            && descriptor.coneBodyFollows !== 'ownLastSegment') continue;

        const collection = draft[descriptor.location.key] as unknown as
            | Record<string, { segments?: Segment[] }>
            | undefined;
        for (const entity of Object.values(collection ?? {})) {
            for (const seg of entity.segments ?? []) {
                if (typeof seg.diameter === 'number' && seg.diameter > 0) {
                    diameterBySegmentId.set(seg.id, seg.diameter);
                }
            }
        }
    }

    let changed = false;
    // Widening a cone body to a thickened shaft must not push it into an
    // adjacent wall or spike: cap the widened body at the closed-form SDF
    // clearance of the cone's own axis. A body already wider stays as placed.
    let clampSdf: ReturnType<typeof getOrCreateCollisionSdf> | undefined;
    const clampWidenedBody = (c: ContactCone, rContact: number, desired: number, current: number): number => {
        if (!collisionMesh || desired <= current + 1e-6) return desired;
        clampSdf ??= getOrCreateCollisionSdf(collisionMesh);
        if (!clampSdf) return desired;
        const sweep = contactConeSweepOf(c);
        const clearBody = 2 * maxClearConeBodyRadiusMm(clampSdf, sweep.start, sweep.end, rContact);
        return Math.max(current, Math.min(desired, clearBody));
    };
    const syncCone = (cone: ContactCone | undefined, hostDia: number | undefined): ContactCone | undefined => {
        const body = cone?.profile?.bodyDiameterMm;
        if (!cone || body === undefined || hostDia === undefined) return cone;
        const cappedHostDia = cone.profile.maxBodyDiameterMm !== undefined
            ? Math.min(hostDia, cone.profile.maxBodyDiameterMm)
            : hostDia;
        const contact = cone.profile.contactDiameterMm ?? 0;
        const cap = cone.profile.maxContactDiameterMm;
        const minContact = Math.max(cappedHostDia * TIP_CONTACT_MIN_SHAFT_RATIO, MIN_CONTACT_TIP_DIAMETER_MM);
        const uncapped = Math.max(contact, minContact);
        const nextContact = cap !== undefined
            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, Math.min(cap, uncapped))
            : uncapped;
        // The body diameter is also a geometric constraint: on a leaning cone
        // the socket rim rises by (body / 2) * lean. Following a thick host
        // blindly lifted Claptrap's contact 0.269 mm over its own tip. Cap the
        // body to the largest rim that still sits below the contact.
        const originalSocket = getFinalSocketPosition(cone);
        const maxBody = maxConeBodyDiameterForContact({
            coneAxis: cone.normal,
            socketPos: originalSocket,
            tipPos: cone.pos,
        }) - 0.005;
        const candidateBody = Math.max(
            nextContact,
            clampWidenedBody(cone, nextContact / 2, Math.min(cappedHostDia, maxBody), body),
        );
        if (Math.abs(body - candidateBody) <= 1e-6 && Math.abs(contact - nextContact) <= 1e-6) {
            return cone;
        }
        changed = true;
        const resized: ContactCone = {
            ...cone,
            profile: { ...cone.profile, bodyDiameterMm: candidateBody, contactDiameterMm: nextContact },
        };
        if (!cone.surfaceNormal) {
            return resized;
        }
        const recomputed = recomputeContactConeForMovedDisk(
            resized,
            cone.pos,
            cone.surfaceNormal,
            originalSocket,
            collisionMesh,
        );
        const recomputedMaxBody = maxConeBodyDiameterForContact({
            coneAxis: recomputed.normal,
            socketPos: getFinalSocketPosition(recomputed),
            tipPos: recomputed.pos,
        }) - 0.005;
        const nextBody = Math.max(
            nextContact,
            clampWidenedBody(recomputed, nextContact / 2, Math.min(cappedHostDia, recomputedMaxBody), body),
        );
        if (Math.abs(recomputed.profile.bodyDiameterMm - nextBody) <= 1e-6) {
            return recomputed;
        }
        return {
            ...recomputed,
            profile: { ...recomputed.profile, bodyDiameterMm: nextBody },
        };
    };

    const nextTrunks: SupportState['trunks'] = { ...draft.trunks };
    for (const [tid, t] of Object.entries(draft.trunks)) {
        if (modelId !== undefined && t.modelId !== modelId) continue;
        if (options?.preserveManual && !t.generatedBy) continue;
        const topSeg = t.segments[t.segments.length - 1];
        const cone = syncCone(t.contactCone, topSeg?.diameter);
        if (cone && cone !== t.contactCone) {
            nextTrunks[tid] = {
                ...t,
                contactCone: cone,
                settingsCodeHex: reencodeConeSettingsHex(
                    t.settingsCodeHex,
                    cone,
                    t.segments[0]?.diameter ?? topSeg?.diameter,
                ),
            };
        }
    }
    const bandShaftDia = activeSizingBand(autoSettings).shaftDiameterMm;
    const memberRatio = autoSettings?.memberHostShaftRatio
        ?? getSettings().autoSupport?.memberHostShaftRatio
        ?? AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.defaultValue;
    const nextLeaves: SupportState['leaves'] = { ...draft.leaves };
    for (const [lid, l] of Object.entries(draft.leaves)) {
        if (modelId !== undefined && l.modelId !== modelId) continue;
        if (options?.preserveManual && !l.generatedBy) continue;
        const knot = draft.knots[l.parentKnotId];
        if (!knot) continue;
        const hostDia = diameterBySegmentId.get(knot.parentShaftId);
        if (hostDia === undefined) continue;
        // Cap leaf cone body diameter to member proportions (matching hosted
        // branches via memberHostShaftRatio) so detail leaves never bloat into
        // full thickened trunk diameter clubs (e.g. Ø1.35–1.60 mm).
        const leafBodyDia = Math.min(
            hostDia,
            Math.max(bandShaftDia, Math.round(hostDia * memberRatio * 1000) / 1000),
        );
        const cone = syncCone(l.contactCone, leafBodyDia);
        if (cone && cone !== l.contactCone) {
            const prev = l.contactCone;
            const prevBody = prev?.profile.bodyDiameterMm ?? 0;
            const prevContact = prev?.profile.contactDiameterMm ?? 0;
            const nextBody = cone.profile.bodyDiameterMm ?? 0;
            const nextContact = cone.profile.contactDiameterMm ?? 0;
            const growing = nextBody > prevBody + 1e-6 || nextContact > prevContact + 1e-6;
            if (growing && prev && leafConeCrossesSupports(
                knot.pos,
                cone.pos,
                Math.max(0.18, nextBody * 0.5),
                Math.max(0.1, nextContact * 0.5),
                draft,
                owningTrunkId(draft, lid) ?? null,
                { excludeMemberId: lid, marginMm: 0.02 },
            ) && !leafConeCrossesSupports(
                knot.pos,
                prev.pos,
                Math.max(0.18, prevBody * 0.5),
                Math.max(0.1, prevContact * 0.5),
                draft,
                owningTrunkId(draft, lid) ?? null,
                { excludeMemberId: lid, marginMm: 0.02 },
            )) {
                continue;
            }
            nextLeaves[lid] = {
                ...l,
                contactCone: cone,
                settingsCodeHex: reencodeConeSettingsHex(
                    l.settingsCodeHex,
                    cone,
                    cone.profile.bodyDiameterMm,
                ),
            };
        }
    }

    const nextBranches: SupportState['branches'] = { ...draft.branches };
    for (const [bid, b] of Object.entries(draft.branches)) {
        if (modelId !== undefined && b.modelId !== modelId) continue;
        if (options?.preserveManual && !b.generatedBy) continue;
        const firstSeg = b.segments[0];
        const cone = syncCone(b.contactCone, firstSeg?.diameter);
        if (cone && cone !== b.contactCone) {
            nextBranches[bid] = {
                ...b,
                contactCone: cone,
                settingsCodeHex: reencodeConeSettingsHex(
                    b.settingsCodeHex,
                    cone,
                    firstSeg?.diameter,
                ),
            };
        }
    }

    if (!changed) return draft;
    return { ...draft, trunks: nextTrunks, leaves: nextLeaves, branches: nextBranches };
}

const EDGE_SAFEGUARD_MIN_CONCAVE_RAD = THREE.MathUtils.degToRad(15);
const EDGE_SAFEGUARD_MIN_SWEEP_RAD = THREE.MathUtils.degToRad(35);

function stripConeThinWallCap(cone: ContactCone): ContactCone {
    if (cone.profile.maxSafePenetrationMm === undefined && !('maxSafePenetrationMm' in cone.profile)) {
        return cone;
    }
    const nextProfile = { ...cone.profile };
    delete nextProfile.maxSafePenetrationMm;
    return { ...cone, profile: nextProfile };
}

function stripDiskThinWallCap(disk: ContactDisk): ContactDisk {
    if (disk.profile.maxSafePenetrationMm === undefined && !('maxSafePenetrationMm' in disk.profile)) {
        return disk;
    }
    const nextProfile = { ...disk.profile };
    delete nextProfile.maxSafePenetrationMm;
    return { ...disk, profile: nextProfile };
}

function stripStickThinWallCaps(draft: SupportState, modelId: string): SupportState {
    const sticks = draft.sticks ?? {};
    let changed = false;
    let sticksChanged = false;
    const nextSticks: SupportState['sticks'] = { ...sticks };
    for (const [sid, stick] of Object.entries(sticks)) {
        if (stick.modelId !== modelId) continue;
        const coneA = stripConeThinWallCap(stick.contactConeA);
        const coneB = stripConeThinWallCap(stick.contactConeB);
        if (coneA !== stick.contactConeA || coneB !== stick.contactConeB) {
            changed = true;
            sticksChanged = true;
            nextSticks[sid] = {
                ...stick,
                contactConeA: coneA,
                contactConeB: coneB,
            };
        }
    }

    const twigs = draft.twigs ?? {};
    let twigsChanged = false;
    const nextTwigs: SupportState['twigs'] = { ...twigs };
    for (const [twid, tw] of Object.entries(twigs)) {
        if (tw.modelId !== modelId) continue;
        if (tw.origin === 'stabilizer') continue;
        const diskA = stripDiskThinWallCap(tw.contactDiskA);
        const diskB = stripDiskThinWallCap(tw.contactDiskB);
        if (diskA !== tw.contactDiskA || diskB !== tw.contactDiskB) {
            changed = true;
            twigsChanged = true;
            nextTwigs[twid] = {
                ...tw,
                contactDiskA: diskA,
                contactDiskB: diskB,
            };
        }
    }

    if (!changed) return draft;
    return {
        ...draft,
        ...(sticksChanged ? { sticks: nextSticks } : {}),
        ...(twigsChanged ? { twigs: nextTwigs } : {}),
    };
}

function applyConeThinWallPenetrationCap(cone: ContactCone, mesh: THREE.Mesh): ContactCone {
    const surfaceNormal = cone.surfaceNormal ?? cone.normal;
    const rawMaxSafe = computeThinWallMaxSafePenetrationMm(mesh, cone.pos, surfaceNormal);
    const prevMaxSafe = cone.profile.maxSafePenetrationMm;
    const maxSafePen = typeof rawMaxSafe === 'number'
        ? (typeof prevMaxSafe === 'number' ? Math.min(prevMaxSafe, rawMaxSafe) : rawMaxSafe)
        : undefined;
    const hasProp = 'maxSafePenetrationMm' in cone.profile;
    const changed = typeof maxSafePen === 'number'
        ? prevMaxSafe !== maxSafePen
        : (prevMaxSafe !== undefined || hasProp);
    if (!changed) return cone;
    const nextProfile = { ...cone.profile };
    if (typeof maxSafePen === 'number') {
        nextProfile.maxSafePenetrationMm = maxSafePen;
    } else {
        delete nextProfile.maxSafePenetrationMm;
    }
    return { ...cone, profile: nextProfile };
}

function applyDiskThinWallPenetrationCap(disk: ContactDisk, mesh: THREE.Mesh): ContactDisk {
    const surfaceNormal = disk.surfaceNormal ?? disk.coneAxis;
    const rawMaxSafe = computeThinWallMaxSafePenetrationMm(mesh, disk.pos, surfaceNormal);
    const prevMaxSafe = disk.profile.maxSafePenetrationMm;
    const maxSafePen = typeof rawMaxSafe === 'number'
        ? (typeof prevMaxSafe === 'number' ? Math.min(prevMaxSafe, rawMaxSafe) : rawMaxSafe)
        : undefined;
    const hasProp = 'maxSafePenetrationMm' in disk.profile;
    const changed = typeof maxSafePen === 'number'
        ? prevMaxSafe !== maxSafePen
        : (prevMaxSafe !== undefined || hasProp);
    if (!changed) return disk;
    const nextProfile = { ...disk.profile };
    if (typeof maxSafePen === 'number') {
        nextProfile.maxSafePenetrationMm = maxSafePen;
    } else {
        delete nextProfile.maxSafePenetrationMm;
    }
    return { ...disk, profile: nextProfile };
}

function applyEdgeSafeguardsToDraftCones(
    draft: SupportState,
    modelId: string,
    mesh: THREE.Mesh,
    effective: { mode: PlacementNormalSynthesisMode },
    onlyEntityIds?: ReadonlySet<string>,
): { draft: SupportState; concaveFloorCount: number } {
    let changed = false;
    let concaveFloorCount = 0;

    const resolveCornerMeta = (cone: ContactCone): { thetaSpreadRad: number; isConcave: boolean } => {
        if (cone.capAnchor) {
            return {
                thetaSpreadRad: cone.capAnchor.thetaSpreadRad,
                isConcave: cone.capAnchor.isConcave,
            };
        }
        const synthOpts = buildPlacementNormalSynthesisOptions(effective.mode, cone.profile.contactDiameterMm)
            ?? { mode: effective.mode, contactRadiusMm: cone.profile.contactDiameterMm * 0.5 };
        const synth = synthesizePlacementNormal(
            mesh,
            cone.pos,
            cone.surfaceNormal ?? cone.normal,
            synthOpts,
            _surfaceSynthResult,
        );
        return {
            thetaSpreadRad: synth.thetaSpreadRad ?? 0,
            isConcave: synth.isConcave ?? false,
        };
    };

    const safeguardCone = (cone: ContactCone, fixedSocketPos: Vec3): ContactCone => {
        const cornerMeta = resolveCornerMeta(cone);
        const needsCornerSafeguard =
            (cornerMeta.isConcave && cornerMeta.thetaSpreadRad >= EDGE_SAFEGUARD_MIN_CONCAVE_RAD)
            || cornerMeta.thetaSpreadRad >= EDGE_SAFEGUARD_MIN_SWEEP_RAD;
        if (!needsCornerSafeguard) {
            return applyConeThinWallPenetrationCap(cone, mesh);
        }

        const surfaceNormal = cone.surfaceNormal ?? cone.normal;
        const uncollided = cone.profile.type === 'disk'
            ? calculateDiskThickness(surfaceNormal, cone.normal, cone.profile)
            : 0;

        let recomputed = recomputeContactConeForMovedDisk(
            cone,
            cone.pos,
            surfaceNormal,
            fixedSocketPos,
            mesh,
            { edgeSafeguards: true, cornerMeta },
        );

        const recomputedMaxBody = maxConeBodyDiameterForContact({
            coneAxis: recomputed.normal,
            socketPos: getFinalSocketPosition(recomputed),
            tipPos: recomputed.pos,
        }) - 0.005;
        const clampedBody = Math.max(
            recomputed.profile.contactDiameterMm,
            Math.min(recomputed.profile.bodyDiameterMm, recomputedMaxBody),
        );
        if (Math.abs(recomputed.profile.bodyDiameterMm - clampedBody) > 1e-6) {
            recomputed = {
                ...recomputed,
                profile: { ...recomputed.profile, bodyDiameterMm: clampedBody },
            };
        }

        if (
            recomputed.profile.type === 'disk'
            && cornerMeta.isConcave
            && cornerMeta.thetaSpreadRad >= EDGE_SAFEGUARD_MIN_CONCAVE_RAD
        ) {
            const rawMaxStandoff = recomputed.profile.maxStandoffMm ?? 1.5;
            const baseMaxStandoff = rawMaxStandoff === 1.5 ? 0.35 : rawMaxStandoff;
            const rContact = Math.max(0.001, recomputed.profile.contactDiameterMm / 2);
            const concaveFloor = Math.min(
                baseMaxStandoff,
                rContact / Math.max(0.5, Math.cos(cornerMeta.thetaSpreadRad)),
            );
            if ((recomputed.diskLengthOverride ?? 0) >= concaveFloor - 1e-6 && concaveFloor > uncollided + 1e-6) {
                concaveFloorCount++;
            }
        }

        return recomputed;
    };

    const trunks = draft.trunks ?? {};
    let trunksChanged = false;
    const nextTrunks: SupportState['trunks'] = { ...trunks };
    for (const [tid, t] of Object.entries(trunks)) {
        if (onlyEntityIds && !onlyEntityIds.has(tid)) continue;
        if (t.modelId !== modelId || !t.contactCone) continue;
        const topSeg = t.segments[t.segments.length - 1];
        const fixedSocket = topSeg?.topJoint?.pos ?? getFinalSocketPosition(t.contactCone);
        const nextCone = safeguardCone(t.contactCone, fixedSocket);
        if (nextCone !== t.contactCone) {
            changed = true;
            trunksChanged = true;
            const bodyChanged = Math.abs(nextCone.profile.bodyDiameterMm - t.contactCone.profile.bodyDiameterMm) > 1e-6;
            nextTrunks[tid] = {
                ...t,
                contactCone: nextCone,
                ...(bodyChanged
                    ? {
                        settingsCodeHex: reencodeConeSettingsHex(
                            t.settingsCodeHex,
                            nextCone,
                            t.segments[0]?.diameter ?? topSeg?.diameter,
                        ),
                    }
                    : {}),
            };
        }
    }

    const branches = draft.branches ?? {};
    let branchesChanged = false;
    const nextBranches: SupportState['branches'] = { ...branches };
    for (const [bid, b] of Object.entries(branches)) {
        if (onlyEntityIds && !onlyEntityIds.has(bid)) continue;
        if (b.modelId !== modelId || !b.contactCone) continue;
        const topSeg = b.segments[b.segments.length - 1];
        const fixedSocket = topSeg?.topJoint?.pos ?? getFinalSocketPosition(b.contactCone);
        const nextCone = safeguardCone(b.contactCone, fixedSocket);
        if (nextCone !== b.contactCone) {
            changed = true;
            branchesChanged = true;
            const bodyChanged = Math.abs(nextCone.profile.bodyDiameterMm - b.contactCone.profile.bodyDiameterMm) > 1e-6;
            nextBranches[bid] = {
                ...b,
                contactCone: nextCone,
                ...(bodyChanged
                    ? {
                        settingsCodeHex: reencodeConeSettingsHex(
                            b.settingsCodeHex,
                            nextCone,
                            b.segments[0]?.diameter,
                        ),
                    }
                    : {}),
            };
        }
    }

    const leaves = draft.leaves ?? {};
    const knots = draft.knots ?? {};
    let leavesChanged = false;
    const nextLeaves: SupportState['leaves'] = { ...leaves };
    for (const [lid, l] of Object.entries(leaves)) {
        if (onlyEntityIds && !onlyEntityIds.has(lid)) continue;
        if (l.modelId !== modelId) continue;
        const fixedSocket = knots[l.parentKnotId]?.pos ?? getFinalSocketPosition(l.contactCone);
        const nextCone = safeguardCone(l.contactCone, fixedSocket);
        if (nextCone !== l.contactCone) {
            changed = true;
            leavesChanged = true;
            const bodyChanged = Math.abs(nextCone.profile.bodyDiameterMm - l.contactCone.profile.bodyDiameterMm) > 1e-6;
            nextLeaves[lid] = {
                ...l,
                contactCone: nextCone,
                ...(bodyChanged
                    ? {
                        settingsCodeHex: reencodeConeSettingsHex(
                            l.settingsCodeHex,
                            nextCone,
                            nextCone.profile.bodyDiameterMm,
                        ),
                    }
                    : {}),
            };
        }
    }

    const stumps = draft.stumps ?? {};
    let stumpsChanged = false;
    const nextStumps: SupportState['stumps'] = { ...stumps };
    for (const [spid, sp] of Object.entries(stumps)) {
        if (onlyEntityIds && !onlyEntityIds.has(spid)) continue;
        if (sp.modelId !== modelId) continue;
        const fixedSocket = sp.joint?.pos ?? getFinalSocketPosition(sp.contactCone);
        const nextCone = safeguardCone(sp.contactCone, fixedSocket);
        if (nextCone !== sp.contactCone) {
            changed = true;
            stumpsChanged = true;
            nextStumps[spid] = {
                ...sp,
                contactCone: nextCone,
            };
        }
    }

    const sticks = draft.sticks ?? {};
    let sticksChanged = false;
    const nextSticks: SupportState['sticks'] = { ...sticks };
    for (const [sid, st] of Object.entries(sticks)) {
        if (onlyEntityIds && !onlyEntityIds.has(sid)) continue;
        if (st.modelId !== modelId) continue;
        const coneA = applyConeThinWallPenetrationCap(st.contactConeA, mesh);
        const coneB = applyConeThinWallPenetrationCap(st.contactConeB, mesh);
        if (coneA !== st.contactConeA || coneB !== st.contactConeB) {
            changed = true;
            sticksChanged = true;
            nextSticks[sid] = {
                ...st,
                contactConeA: coneA,
                contactConeB: coneB,
            };
        }
    }

    const twigs = draft.twigs ?? {};
    let twigsChanged = false;
    const nextTwigs: SupportState['twigs'] = { ...twigs };
    for (const [twid, tw] of Object.entries(twigs)) {
        if (onlyEntityIds && !onlyEntityIds.has(twid)) continue;
        if (tw.modelId !== modelId) continue;
        const diskA = applyDiskThinWallPenetrationCap(tw.contactDiskA, mesh);
        const diskB = applyDiskThinWallPenetrationCap(tw.contactDiskB, mesh);
        if (diskA !== tw.contactDiskA || diskB !== tw.contactDiskB) {
            changed = true;
            twigsChanged = true;
            nextTwigs[twid] = {
                ...tw,
                contactDiskA: diskA,
                contactDiskB: diskB,
            };
        }
    }

    if (!changed) return { draft, concaveFloorCount };
    return {
        draft: {
            ...draft,
            ...(trunksChanged ? { trunks: nextTrunks } : {}),
            ...(branchesChanged ? { branches: nextBranches } : {}),
            ...(leavesChanged ? { leaves: nextLeaves } : {}),
            ...(stumpsChanged ? { stumps: nextStumps } : {}),
            ...(sticksChanged ? { sticks: nextSticks } : {}),
            ...(twigsChanged ? { twigs: nextTwigs } : {}),
        },
        concaveFloorCount,
    };
}

/**
 * One entity of a shaft-hosted member type, as the cull and the report read it.
 *
 * The knot field is NOT named here: `SHAFT_HOSTED_MEMBER_TYPES` supplies it, so
 * a renamed type reaches only the descriptor. `segments` is present exactly on
 * the members whose type declares `hasSegments`, the same flag that picks the
 * branch-side collision check below.
 */
interface ShaftHostedMemberEntity {
    id: string;
    modelId?: string;
    origin?: SupportOrigin;
    contactCone?: ContactCone;
    segments: Segment[];
}

/** The entities of one member collection, whichever member type holds it. */
function hostedMemberEntities(
    draft: SupportState,
    collectionKey: SupportCollectionKey,
): Record<string, ShaftHostedMemberEntity> {
    return draft[collectionKey] as unknown as Record<string, ShaftHostedMemberEntity>;
}

/** The knot a hosted member hangs from, by the field name the registry declares. */
function memberKnotId(member: ShaftHostedMemberEntity, knotField: string): string | undefined {
    const value = (member as unknown as Record<string, unknown>)[knotField];
    return typeof value === 'string' ? value : undefined;
}

const HOST_SHAFT_CLEARANCE_MARGIN_MM = 0.15;
const HOST_TIP_PULLBACK_MM = 0.35;
const HOST_SWEEP_CLEARANCE_PROBE_MM = 0.75;

interface HostShaftLike {
    segments: ReadonlyArray<{
        diameter?: number;
        bottomJoint?: { pos: Vec3 } | null;
        topJoint?: { pos: Vec3 } | null;
    }>;
    contactCone?: { pos: Vec3 };
}

interface ExactMeshSweepResult {
    blocked: boolean;
    steps: number;
    maxProbe: number;
    /** Per-sample signed distances (capped at `maxProbe`, NaN for pulled-back samples), or null when blocked. */
    sampleDistances: number[] | null;
}

function hostSweepStepCount(len: number, clearanceRadiusMm: number): number {
    if (len < 1e-4) return 0;
    const step = Math.min(0.4, Math.max(0.05, clearanceRadiusMm * 0.75));
    return Math.max(1, Math.ceil(len / step));
}

function segmentSweepsMeshExactDetailed(
    sdf: ReturnType<typeof getOrCreateSDFCache>,
    start: Vec3,
    end: Vec3,
    clearanceRadiusMm: number,
    tip: Vec3 | undefined,
    tipPullbackMm: number,
    probeMm: number,
): ExactMeshSweepResult {
    const maxProbe = clearanceRadiusMm + probeMm;
    const len = Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
    if (len < 1e-4) {
        const d = sdf.exactSignedDistanceAt(start.x, start.y, start.z, maxProbe);
        if (d < clearanceRadiusMm) {
            return { blocked: true, steps: 0, maxProbe, sampleDistances: null };
        }
        return {
            blocked: false,
            steps: 0,
            maxProbe,
            sampleDistances: [d === Infinity ? maxProbe : d],
        };
    }
    const steps = hostSweepStepCount(len, clearanceRadiusMm);
    const sampleDistances: number[] = [];
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const x = start.x + (end.x - start.x) * t;
        const y = start.y + (end.y - start.y) * t;
        const z = start.z + (end.z - start.z) * t;
        if (tip && tipPullbackMm > 0 && Math.hypot(x - tip.x, y - tip.y, z - tip.z) < tipPullbackMm) {
            sampleDistances.push(Number.NaN);
            continue;
        }
        const d = sdf.exactSignedDistanceAt(x, y, z, maxProbe);
        if (d < clearanceRadiusMm) {
            return { blocked: true, steps, maxProbe, sampleDistances: null };
        }
        sampleDistances.push(d === Infinity ? maxProbe : d);
    }
    return { blocked: false, steps, maxProbe, sampleDistances };
}

/**
 * Samples a built trunk's legs against the exact distance field. The collision
 * SDF is a coarse grid, so a leg can thread a thin wall between its cells.
 */
function segmentSweepsMeshExact(
    sdf: ReturnType<typeof getOrCreateSDFCache>,
    start: Vec3,
    end: Vec3,
    clearanceRadiusMm: number,
    tip?: Vec3,
    tipPullbackMm = 0,
): boolean {
    return segmentSweepsMeshExactDetailed(
        sdf, start, end, clearanceRadiusMm, tip, tipPullbackMm, 0.25,
    ).blocked;
}

export function doglegLegEntersMesh(
    trunk: {
        segments: ReadonlyArray<{
            diameter?: number;
            bottomJoint?: { pos: Vec3 } | null;
            topJoint?: { pos: Vec3 } | null;
        }>;
        contactCone?: { pos: Vec3 };
    },
    origin: Vec3,
    mesh: THREE.Mesh,
): boolean {
    const sdf = getOrCreateSDFCache(mesh);
    const tip = trunk.contactCone?.pos;
    let next = origin;
    for (const seg of trunk.segments) {
        const start = seg.bottomJoint?.pos ?? next;
        const end = seg.topJoint?.pos;
        if (!end) break;
        const radius = Math.max(0.05, (seg.diameter ?? 1.0) * 0.5) + HOST_SHAFT_CLEARANCE_MARGIN_MM;
        if (segmentSweepsMeshExact(sdf, start, end, radius, tip, 0.8)) return true;
        next = end;
    }
    return false;
}

interface HostShaftSweepSegment {
    start: Vec3;
    end: Vec3;
    radius: number;
}

interface HostSegmentExactSweep {
    start: Vec3;
    end: Vec3;
    tip: Vec3 | undefined;
    steps: number;
    maxProbe: number;
    sampleDistances: number[];
}

interface HostShaftBlockedCacheEntry {
    mesh: THREE.Mesh;
    geometry: THREE.BufferGeometry;
    matrix: number[];
    signature: string;
    blocked: boolean;
    sweeps: HostSegmentExactSweep[];
}

const hostShaftBlockedCache = new WeakMap<object, HostShaftBlockedCacheEntry>();

function meshWorldStateMatches(
    entry: { mesh: THREE.Mesh; geometry: THREE.BufferGeometry; matrix: number[] },
    mesh: THREE.Mesh,
): boolean {
    if (entry.mesh !== mesh || entry.geometry !== mesh.geometry) return false;
    const elements = mesh.matrixWorld.elements;
    if (elements.length !== entry.matrix.length) return false;
    for (let i = 0; i < elements.length; i++) {
        if (elements[i] !== entry.matrix[i]) return false;
    }
    return true;
}

function describeHostShaftSweep(entity: HostShaftLike, shaftOrigin?: Vec3): {
    tip: Vec3 | undefined;
    segments: HostShaftSweepSegment[];
    signature: string;
} {
    const tip = entity.contactCone?.pos;
    const segments: HostShaftSweepSegment[] = [];
    let signature = tip ? `t${tip.x},${tip.y},${tip.z};` : 't-;';
    signature += shaftOrigin ? `o${shaftOrigin.x},${shaftOrigin.y},${shaftOrigin.z};` : 'o-;';
    for (let i = 0; i < entity.segments.length; i++) {
        const seg = entity.segments[i];
        // The first segment of a plate-rooted trunk has no bottom joint; without
        // the caller's origin that leg would never be checked against the mesh.
        const start = seg.bottomJoint?.pos ?? (i === 0 ? shaftOrigin : undefined);
        const end = seg.topJoint?.pos;
        if (!start || !end) {
            signature += 'x;';
            continue;
        }
        let checkEnd = end;
        if (tip && Math.hypot(end.x - tip.x, end.y - tip.y, end.z - tip.z) < HOST_TIP_PULLBACK_MM) {
            const dx = start.x - end.x;
            const dy = start.y - end.y;
            const dz = start.z - end.z;
            const segLen = Math.hypot(dx, dy, dz);
            if (segLen > 1e-4) {
                const pull = Math.min(HOST_TIP_PULLBACK_MM, segLen * 0.25) / segLen;
                checkEnd = {
                    x: end.x + dx * pull,
                    y: end.y + dy * pull,
                    z: end.z + dz * pull,
                };
            }
        }
        const radius = (seg.diameter ?? 1.0) / 2 + HOST_SHAFT_CLEARANCE_MARGIN_MM;
        segments.push({ start, end: checkEnd, radius });
        signature += `s${start.x},${start.y},${start.z},${checkEnd.x},${checkEnd.y},${checkEnd.z},${radius};`;
    }
    return { tip, segments, signature };
}

/**
 * True when any shaft segment of a host support pierces the model mesh within
 * `radius + HOST_SHAFT_CLEARANCE_MARGIN_MM`. Checks each segment's actual
 * `bottomJoint -> topJoint` endpoints without pulling routed intermediate knees
 * sideways toward `contactCone.pos`.
 */
function isHostShaftBlocked(
    entity: HostShaftLike,
    mesh: THREE.Mesh,
    shaftOrigin?: Vec3,
): boolean {
    const described = describeHostShaftSweep(entity, shaftOrigin);
    const cached = hostShaftBlockedCache.get(entity as object);
    if (cached && cached.signature === described.signature && meshWorldStateMatches(cached, mesh)) {
        return cached.blocked;
    }
    const sdf = getOrCreateSDFCache(mesh);
    const oldSweeps = cached && meshWorldStateMatches(cached, mesh) ? cached.sweeps : undefined;
    const sweeps: HostSegmentExactSweep[] = [];
    let blocked = false;
    for (const segment of described.segments) {
        if (isShaftBlocked(segment.start, segment.end, segment.radius, mesh)) {
            blocked = true;
            break;
        }
        const len = Math.hypot(
            segment.end.x - segment.start.x,
            segment.end.y - segment.start.y,
            segment.end.z - segment.start.z,
        );
        const steps = hostSweepStepCount(len, segment.radius);
        let reusedSweep: HostSegmentExactSweep | undefined;
        if (oldSweeps) {
            for (const sweep of oldSweeps) {
                const tipMatches = sweep.tip === described.tip
                    || Boolean(
                        sweep.tip
                        && described.tip
                        && sweep.tip.x === described.tip.x
                        && sweep.tip.y === described.tip.y
                        && sweep.tip.z === described.tip.z,
                    );
                if (sweep.steps === steps
                    && sweep.maxProbe > segment.radius
                    && tipMatches
                    && sweep.start.x === segment.start.x
                    && sweep.start.y === segment.start.y
                    && sweep.start.z === segment.start.z
                    && sweep.end.x === segment.end.x
                    && sweep.end.y === segment.end.y
                    && sweep.end.z === segment.end.z) {
                    reusedSweep = sweep;
                    break;
                }
            }
        }
        if (reusedSweep) {
            let sampleBlocked = false;
            for (const distance of reusedSweep.sampleDistances) {
                if (!Number.isNaN(distance) && distance < segment.radius) {
                    sampleBlocked = true;
                    break;
                }
            }
            if (sampleBlocked) {
                blocked = true;
                break;
            }
            sweeps.push(reusedSweep);
            continue;
        }
        const swept = segmentSweepsMeshExactDetailed(
            sdf,
            segment.start,
            segment.end,
            segment.radius,
            described.tip,
            HOST_TIP_PULLBACK_MM,
            HOST_SWEEP_CLEARANCE_PROBE_MM,
        );
        if (swept.blocked || !swept.sampleDistances) {
            blocked = true;
            break;
        }
        sweeps.push({
            start: segment.start,
            end: segment.end,
            tip: described.tip,
            steps: swept.steps,
            maxProbe: swept.maxProbe,
            sampleDistances: swept.sampleDistances,
        });
    }
    hostShaftBlockedCache.set(entity as object, {
        mesh,
        geometry: mesh.geometry,
        matrix: Array.from(mesh.matrixWorld.elements),
        signature: described.signature,
        blocked,
        sweeps: blocked ? [] : sweeps,
    });
    return blocked;
}

/**
 * Re-test a thickening host against the exact sweep samples already recorded
 * for its previous geometry: same endpoints, same sample layout, and a new
 * radius inside the recorded probe. Falls back to the full check otherwise.
 */
function isHostShaftBlockedReusingPrevious(
    entity: HostShaftLike,
    previous: HostShaftLike,
    mesh: THREE.Mesh,
    shaftOrigin?: Vec3,
): boolean {
    const described = describeHostShaftSweep(entity, shaftOrigin);
    const cached = hostShaftBlockedCache.get(previous as object);
    if (cached && meshWorldStateMatches(cached, mesh) && cached.sweeps.length === described.segments.length) {
        let allMatched = true;
        let exactBlocked = false;
        const reused: HostSegmentExactSweep[] = [];
        for (let i = 0; i < described.segments.length; i++) {
            const segment = described.segments[i];
            const sweep = cached.sweeps[i];
            const len = Math.hypot(
                segment.end.x - segment.start.x,
                segment.end.y - segment.start.y,
                segment.end.z - segment.start.z,
            );
            const steps = hostSweepStepCount(len, segment.radius);
            const tipMatches = sweep.tip === described.tip
                || Boolean(
                    sweep.tip
                    && described.tip
                    && sweep.tip.x === described.tip.x
                    && sweep.tip.y === described.tip.y
                    && sweep.tip.z === described.tip.z,
                );
            if (sweep.steps !== steps
                || sweep.maxProbe <= segment.radius
                || !tipMatches
                || sweep.start.x !== segment.start.x
                || sweep.start.y !== segment.start.y
                || sweep.start.z !== segment.start.z
                || sweep.end.x !== segment.end.x
                || sweep.end.y !== segment.end.y
                || sweep.end.z !== segment.end.z) {
                allMatched = false;
                break;
            }
            let sampleBlocked = false;
            for (const distance of sweep.sampleDistances) {
                if (!Number.isNaN(distance) && distance < segment.radius) {
                    sampleBlocked = true;
                    break;
                }
            }
            if (sampleBlocked) {
                exactBlocked = true;
                break;
            }
            reused.push(sweep);
        }
        if (allMatched) {
            let blocked = exactBlocked;
            if (!blocked) {
                for (const segment of described.segments) {
                    if (isShaftBlocked(segment.start, segment.end, segment.radius, mesh)) {
                        blocked = true;
                        break;
                    }
                }
            }
            hostShaftBlockedCache.set(entity as object, {
                mesh,
                geometry: mesh.geometry,
                matrix: Array.from(mesh.matrixWorld.elements),
                signature: described.signature,
                blocked,
                sweeps: blocked ? [] : reused,
            });
            return blocked;
        }
    }
    return isHostShaftBlocked(entity, mesh, shaftOrigin);
}

/** A not-yet-inserted host's path from its own joints. `hostSegmentSpan`
 *  resolves a missing joint from the root in the draft, which does not hold
 *  this trunk yet; the plate end falls back to `rootPos` (or `tip`) at z=0. */
function rawCavityPaths(
    entity: {
        segments: ReadonlyArray<{ bottomJoint?: { pos: Vec3 } | null; topJoint?: { pos: Vec3 } | null }>;
        contactCone?: { pos: Vec3 };
    },
    rootPos?: Vec3,
): Array<{ start: Vec3; end: Vec3 }> {
    const tip = entity.contactCone?.pos;
    const paths: Array<{ start: Vec3; end: Vec3 }> = [];
    let previous: Vec3 | undefined;
    for (const seg of entity.segments) {
        const start = seg.bottomJoint?.pos ?? previous ?? (rootPos ? { x: rootPos.x, y: rootPos.y, z: 0 } : tip ? { x: tip.x, y: tip.y, z: 0 } : undefined);
        const end = seg.topJoint?.pos ?? tip;
        if (start && end && Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z) > 1e-4) {
            paths.push({ start, end });
        }
        previous = end;
    }
    return paths;
}

/** The shaft path of a host entity, as the spans the drift check measures. */
function hostCavityPaths(
    draft: SupportState,
    entity: { segments: Segment[]; contactCone?: { pos: Vec3 } },
): Array<{ start: Vec3; end: Vec3 }> {
    const paths: Array<{ start: Vec3; end: Vec3 }> = [];
    for (const seg of entity.segments) {
        const span = hostSegmentSpan(draft, entity as never, seg);
        if (span) paths.push(span);
    }
    return paths;
}

/** The path a hosted member actually bridges: its segments when it has
 *  them, otherwise knot -> contact(s) (leaf, stick, twig). */
function memberCavityPaths(
    draft: SupportState,
    kind: SupportTypeId,
    entity: unknown,
): Array<{ start: Vec3; end: Vec3 }> {
    const record = entity as Record<string, unknown>;
    if (Array.isArray(record.segments) && record.segments.length > 0) {
        return hostCavityPaths(draft, record as never);
    }
    const points: Vec3[] = [];
    const parentKnotId = record.parentKnotId;
    const knot = typeof parentKnotId === 'string' ? draft.knots[parentKnotId] : undefined;
    if (knot?.pos) points.push(knot.pos);
    for (const { field } of contactEndpointsFor(kind)) {
        const pos = (record[field] as { pos?: Vec3 } | undefined)?.pos;
        if (pos) points.push(pos);
    }
    const paths: Array<{ start: Vec3; end: Vec3 }> = [];
    for (let i = 1; i < points.length; i++) paths.push({ start: points[i - 1], end: points[i] });
    return paths;
}

/** Look up a built member in the draft by the collection its type owns. */
function supportEntityById(draft: SupportState, kind: SupportTypeId, id: string): unknown {
    const collection = draft[getSupportTypeDescriptor(kind).location.key] as unknown as
        | Record<string, unknown>
        | undefined;
    return collection?.[id];
}

/** Validate hosted members' attachment after forest resize; cull orphans and return them for reporting. */
export function validateAndCullOrphans(
    draft: SupportState,
    mesh: THREE.Mesh | undefined,
    modelId?: string,
    cavity?: CavityTester,
    options?: { preserveManual?: boolean },
): { draft: SupportState; orphans: OrphanInfo[] } {
    const orphans: OrphanInfo[] = [];
    const DRIFT_TOL_SQ = 0.25; // 0.5mm
    let nextDraft: SupportState = draft;
    const knotsToRemove = new Set<string>();
    const hostsToRemove = new Set<string>();
    /**
     * Culled host id -> the type's own name, recorded as the cull happens. The
     * name has to survive the cull: by the time a member is re-parented the
     * entity is gone, and only this says what type it was.
     */
    const culledHostTypeNameById = new Map<string, string>();

    const manualDependentHostIds = options?.preserveManual && (mesh || cavity)
        ? collectManualDependentHostIds(nextDraft, modelId)
        : null;

    // Host shafts that pierce the mesh (zig-zag pillars that crash) — cull the whole pillar
    if (mesh) {
        // Every host type, not trunks by name: a blocked pillar is a blocked
        // pillar whatever type built it.
        for (const { hostTypeId, hostId, entity } of collectHostEntities(nextDraft)) {
            if (modelId !== undefined && entity.modelId !== modelId) continue;
            if (options?.preserveManual && (!hasToolProvenance(entity) || manualDependentHostIds?.has(hostId))) {
                continue;
            }
            // A host is a vertical pillar — any segment that is blocked (excluding the tip contact itself)
            // is a mis-placed pillar that would print through the model.
            if (isHostShaftBlocked(entity, mesh)) {
                const tip = entity.contactCone?.pos;
                const where = tip ? ` @ (${tip.x.toFixed(1)}, ${tip.y.toFixed(1)}, Z${tip.z.toFixed(1)})` : '';
                const typeName = getSupportTypeDescriptor(hostTypeId).singular;
                culledHostTypeNameById.set(hostId, typeName);
                orphans.push({
                    id: hostId,
                    kind: hostTypeId,
                    reason: 'hostBlocked',
                    detail: `${typeName} shaft pierces mesh${where}`,
                });
                hostsToRemove.add(hostId);
            }
        }
    }
    // A trunk/branch routed through a drain hole into the cavity prints it
    // in place and cannot be pulled out without breaking the part. The mesh
    // test above cannot see this: the bore is open space.
    if (cavity) {
        for (const { hostTypeId, hostId, entity } of collectHostEntities(nextDraft)) {
            if (modelId !== undefined && entity.modelId !== modelId) continue;
            if (options?.preserveManual && (!hasToolProvenance(entity) || manualDependentHostIds?.has(hostId))) {
                continue;
            }
            if (!crossesCavityBoundary(hostCavityPaths(nextDraft, entity), cavity, entity.modelId)) continue;
            const tip = entity.contactCone?.pos;
            const where = tip ? ` @ (${tip.x.toFixed(1)}, ${tip.y.toFixed(1)}, Z${tip.z.toFixed(1)})` : '';
            const typeName = getSupportTypeDescriptor(hostTypeId).singular;
            culledHostTypeNameById.set(hostId, typeName);
            orphans.push({
                id: hostId,
                kind: hostTypeId,
                reason: 'cavityCrossing',
                detail: `${typeName} shaft crosses the cavity through an opening${where}`,
            });
            hostsToRemove.add(hostId);
        }
    }
    const hostSegLookup = new Map<string, {
        hostTypeId: SupportTypeId;
        hostId: string;
        owner: HostEntity;
        segment: HostEntity['segments'][number];
    }>();
    const hostEntityIdSet = new Set<string>();
    for (const descriptor of SUPPORT_TYPES) {
        if (!descriptor.hasSegments) continue;
        const collection = nextDraft[descriptor.location.key] as unknown as
            | Record<string, HostEntity>
            | undefined;
        for (const [ownerId, entity] of Object.entries(collection ?? {})) {
            hostEntityIdSet.add(ownerId);
            for (const seg of entity.segments ?? []) {
                hostSegLookup.set(seg.id, {
                    hostTypeId: descriptor.id,
                    hostId: ownerId,
                    owner: entity,
                    segment: seg,
                });
            }
        }
    }

    const checkAttachment = (
        id: string,
        kind: ShaftHostedMemberTypeId,
        knotField: string,
        member: ShaftHostedMemberEntity,
        tipPos: { x: number; y: number; z: number } | undefined,
    ) => {
        if (options?.preserveManual && !hasToolProvenance(member)) return true;
        const parentKnotId = memberKnotId(member, knotField);
        if (!parentKnotId) {
            orphans.push({ id, kind, reason: 'missingKnot', detail: 'no parentKnotId' });
            return false;
        }
        const knot = nextDraft.knots[parentKnotId];
        if (!knot) {
            orphans.push({ id, kind, reason: 'missingKnot', knotId: parentKnotId, detail: 'knot not in draft' });
            return false;
        }
        const host = hostSegLookup.get(knot.parentShaftId);
        if (!host) {
            // parentShaftId is an entity id or a missing segment (legacy or deleted host)
            const entityExists = hostEntityIdSet.has(knot.parentShaftId);
            const reason = entityExists ? 'missingSegment' as const : 'missingHost' as const;
            orphans.push({ id, kind, reason, hostId: knot.parentShaftId, knotId: knot.id, detail: `knot ${knot.id} parent ${knot.parentShaftId}` });
            return false;
        }
        const seg = host.segment;
        const owner = host.owner;
        const span = hostSegmentSpan(nextDraft, owner, seg);
        if (!span) {
            const segIndex = owner?.segments.findIndex((s) => s.id === seg.id) ?? -1;
            orphans.push({ id, kind, reason: 'missingHost', hostId: host.hostId, knotId: knot.id, detail: `segment missing joints (seg ${seg.id.slice(0, 8)}, topJoint ${seg.topJoint ? 'yes' : 'no'}, bottomJoint ${seg.bottomJoint ? 'yes' : 'no'}, seg ${segIndex + 1}/${owner?.segments.length ?? 0}, origin ${owner?.origin ?? 'unset'})` });
            return false;
        }
        const { start, end } = span;
        const drift2 = pointToSegmentDistanceSq(knot.pos, start, end);
        if (drift2 > DRIFT_TOL_SQ) {
            orphans.push({ id, kind, reason: 'drift', hostId: host.hostId, knotId: knot.id, detail: `drift ${(Math.sqrt(drift2)).toFixed(2)}mm from shaft` });
            return false;
        }
        if (tipPos) {
            if (cavity) {
                const path = getSupportTypeDescriptor(kind).hasSegments
                    ? hostCavityPaths(nextDraft, member as never)
                    : [{ start: knot.pos, end: tipPos }];
                if (crossesCavityBoundary(path, cavity, member.modelId)) {
                    orphans.push({
                        id,
                        kind,
                        reason: 'cavityCrossing',
                        hostId: host.hostId,
                        knotId: knot.id,
                        detail: 'member crosses the cavity through an opening',
                    });
                    return false;
                }
            }
            let blocked = false;
            if (!getSupportTypeDescriptor(kind).hasSegments) {
                const cone = member.contactCone;
                if (cone && mesh) {
                    const normal = cone.normal ?? { x: 0, y: 0, z: -1 };
                    const surfaceNormal = cone.surfaceNormal;
                    const signature = leafMeshBlockedSignature(knot.pos, { pos: cone.pos, normal, surfaceNormal }, tipPos);
                    blocked = cachedMeshBlockedResult(member, mesh, signature, () =>
                        contactConeCollides(knot.pos, { pos: cone.pos, normal, surfaceNormal }, mesh));
                } else if (mesh) {
                    const signature = leafMeshBlockedSignature(knot.pos, undefined, tipPos);
                    blocked = cachedMeshBlockedResult(member, mesh, signature, () =>
                        isShaftBlocked(knot.pos, tipPos, 0.2, mesh));
                }
            } else {
                if (mesh) {
                    const signature = branchMeshBlockedSignature(member);
                    blocked = cachedMeshBlockedResult(member, mesh, signature, () =>
                        branchCollidesWithSDF(member, mesh));
                }
            }
            if (blocked) {
                orphans.push({ id, kind, reason: 'blocked', hostId: host.hostId, knotId: knot.id, detail: 'knot→tip blocked by mesh' });
                return false;
            }
            // Shallow leaf/branch guard: after resize/rehost a leaf can drift to ~90°
            // from vertical (knot and tip end up at similar height). That reads
            // as a horizontal arm and prints poorly — cull it as "too shallow"
            // so it shows in the report instead of as a visible shallow leaf.
            if (tipPos) {
                const vDist = tipPos.z - knot.pos.z;
                const hDist = Math.hypot(tipPos.x - knot.pos.x, tipPos.y - knot.pos.y);
                const angleDeg = (Math.atan2(hDist, Math.max(0.001, vDist)) * 180) / Math.PI;
                // Post-resize drift can push a leaf to ~90° (horizontal). Use a
                // permissive 75° ceiling here (same as chunk consolidation) so
                // a leaf that was valid at placement (≤45°) and drifted to ~63°
                // stays as "cross" (kept), while a true 90° shallow leaf is culled.
                const maxAngle = 75;
                if (vDist < 0.4 || angleDeg > maxAngle + 1e-6) {
                    orphans.push({ id, kind, reason: 'blocked', hostId: host.hostId, knotId: knot.id, detail: `too shallow ${angleDeg.toFixed(1)}° > ${maxAngle}° (h=${hDist.toFixed(1)} v=${vDist.toFixed(1)})` });
                    return false;
                }
            }
            const coneProfile = member.contactCone?.profile;
            const crosses = getSupportTypeDescriptor(kind).hasSegments
                ? branchPathCrossesSupports(
                    member as unknown as { id: string; parentKnotId?: string; segments: Segment[]; contactCone?: { pos: { x: number; y: number; z: number }; profile?: { bodyDiameterMm?: number; contactDiameterMm?: number } } },
                    nextDraft,
                    host.hostId,
                    undefined,
                    id,
                )
                : leafConeCrossesSupports(
                    knot.pos,
                    tipPos,
                    Math.max(0.18, (coneProfile?.bodyDiameterMm ?? 0.8) * 0.5),
                    Math.max(0.1, (coneProfile?.contactDiameterMm ?? 0.28) * 0.5),
                    nextDraft,
                    host.hostId,
                    { excludeMemberId: id },
                );
            if (crosses) {
                orphans.push({ id, kind, reason: 'cross', hostId: host.hostId, knotId: knot.id, detail: 'leaf/branch crosses another shaft after thickening' });
                return true;
            }
        }
        return true;
    };

    /**
     * Members to cull, per type. Every walk below goes through
     * `SHAFT_HOSTED_MEMBER_TYPES` rather than naming a member's collection, so a
     * renamed type reaches this file only as a compile error.
     */
    const membersToRemove = new Map<ShaftHostedMemberTypeId, Set<string>>();
    const removedFor = (typeId: ShaftHostedMemberTypeId): Set<string> => {
        const existing = membersToRemove.get(typeId);
        if (existing) return existing;
        const created = new Set<string>();
        membersToRemove.set(typeId, created);
        return created;
    };

    // Registry walk order, which is observable: leaf orphans are reported
    // before branch ones, and likewise for the missing-host pass below.
    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const removal = removedFor(typeId);
        for (const [memberId, member] of Object.entries(hostedMemberEntities(nextDraft, collectionKey))) {
            if (modelId !== undefined && member.modelId !== modelId) continue;
            const tipPos = member.contactCone?.pos;
            if (!checkAttachment(memberId, typeId, knotField, member, tipPos)) removal.add(memberId);
        }
    }
    // Members whose host was culled (hostBlocked trunk, or a culled 1st-level
    // branch hosting 2nd-level leaves) are also orphaned. Propagate to fixpoint
    // so multi-level Trunk -> Branch -> Leaf cascades never leave stranded leaves.
    for (const { typeId } of SHAFT_HOSTED_MEMBER_TYPES) {
        if (!getSupportTypeDescriptor(typeId).hasSegments) continue;
        const typeName = typeWord(typeId);
        for (const culledMemberId of removedFor(typeId)) {
            if (!culledHostTypeNameById.has(culledMemberId)) {
                culledHostTypeNameById.set(culledMemberId, typeName);
            }
        }
    }
    let propagatedHostCull = true;
    while (propagatedHostCull) {
        propagatedHostCull = false;
        for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
            const removal = removedFor(typeId);
            const hasSegments = getSupportTypeDescriptor(typeId).hasSegments;
            const typeName = typeWord(typeId);
            for (const [memberId, member] of Object.entries(hostedMemberEntities(nextDraft, collectionKey))) {
                if (modelId !== undefined && member.modelId !== modelId) continue;
                if (removal.has(memberId)) continue;
                const knotId = memberKnotId(member, knotField);
                const knot = knotId ? nextDraft.knots[knotId] : undefined;
                if (!knot) continue;
                const host = hostSegLookup.get(knot.parentShaftId);
                // A member whose host was culled: the host resolves through the
                // knot's segment, or -- for a legacy knot keyed to the entity
                // itself -- is the parent id. Either way the cull recorded the type
                // by name.
                const culledHostId = host?.hostId ?? knot.parentShaftId;
                const culledTypeName = culledHostTypeNameById.get(culledHostId);
                if (culledTypeName) {
                    orphans.push({
                        id: memberId,
                        kind: typeId,
                        reason: 'missingHost',
                        hostId: culledHostId,
                        knotId: knot.id,
                        detail: `${culledTypeName} culled (blocked)`,
                        hostCulled: true,
                    });
                    removal.add(memberId);
                    if (hasSegments && !culledHostTypeNameById.has(memberId)) {
                        culledHostTypeNameById.set(memberId, typeName);
                        propagatedHostCull = true;
                    }
                }
            }
        }
    }

    if (SHAFT_HOSTED_MEMBER_TYPES.every(({ typeId }) => removedFor(typeId).size === 0)
        && hostsToRemove.size === 0) {
        return { draft: nextDraft, orphans };
    }

    // Collect knots that are only used by culled members
    const remainingKnotUsers = new Map<string, number>();
    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const removal = removedFor(typeId);
        for (const member of Object.values(hostedMemberEntities(nextDraft, collectionKey))) {
            if (removal.has(member.id)) continue;
            const kid = memberKnotId(member, knotField);
            if (kid) remainingKnotUsers.set(kid, (remainingKnotUsers.get(kid) ?? 0) + 1);
        }
    }
    // Brace knots are separate — never cull a knot that is a brace endpoint
    for (const brace of Object.values(nextDraft.braces)) {
        remainingKnotUsers.set(brace.startKnotId, (remainingKnotUsers.get(brace.startKnotId) ?? 0) + 1);
        remainingKnotUsers.set(brace.endKnotId, (remainingKnotUsers.get(brace.endKnotId) ?? 0) + 1);
    }

    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const collection = hostedMemberEntities(nextDraft, collectionKey);
        for (const memberId of removedFor(typeId)) {
            const kid = memberKnotId(collection[memberId], knotField);
            if (kid && !remainingKnotUsers.has(kid)) knotsToRemove.add(kid);
        }
    }
    // Knots on removed hosts
    const segmentIdsToRemove = new Set<string>();
    const removedHostTypeById = new Map<string, SupportTypeId>();
    for (const descriptor of GRID_HOST_TYPES) {
        const collection = nextDraft[descriptor.location.key] as unknown as
            Record<string, { segments: Segment[] }> | undefined;
        for (const id of hostsToRemove) {
            const entity = collection?.[id];
            if (!entity) continue;
            for (const seg of entity.segments) segmentIdsToRemove.add(seg.id);
            removedHostTypeById.set(id, descriptor.id);
        }
    }
    for (const [kid, knot] of Object.entries(nextDraft.knots)) {
        if (segmentIdsToRemove.has(knot.parentShaftId) || hostsToRemove.has(knot.parentShaftId)) {
            if (!remainingKnotUsers.has(kid)) knotsToRemove.add(kid);
        }
    }

    if (isOwnedDraft(nextDraft)) {
        const ownerRootsToCheck: Array<{ hostTypeId: SupportTypeId; rootId: string }> = [];
        for (const [hostId, hostTypeId] of removedHostTypeById) {
            const rootId = (hostEntityOf(nextDraft, hostTypeId, hostId) as unknown as
                { rootId?: string } | undefined)?.rootId;
            if (rootId) ownerRootsToCheck.push({ hostTypeId, rootId });
        }
        for (const { typeId } of SHAFT_HOSTED_MEMBER_TYPES) {
            for (const id of removedFor(typeId)) {
                nextDraft = draftRemoveEntity(nextDraft, typeId, id);
            }
        }
        for (const id of knotsToRemove) {
            if (nextDraft.knots?.[id]) {
                nextDraft = draftRemovePrimitive(nextDraft, 'knots', id);
            }
        }
        for (const [hostId, hostTypeId] of removedHostTypeById) {
            nextDraft = draftRemoveEntity(nextDraft, hostTypeId, hostId);
        }
        for (const { rootId } of ownerRootsToCheck) {
            if (!nextDraft.roots?.[rootId]) continue;
            const stillUsed = SUPPORT_TYPES.some((descriptor) => descriptor.ownsRoot
                && Object.values((nextDraft[descriptor.location.key] as unknown as Record<string, { rootId?: string }>) ?? {})
                    .some((entity) => entity.rootId === rootId));
            if (!stillUsed) nextDraft = draftRemovePrimitive(nextDraft, 'roots', rootId);
        }
        return { draft: nextDraft, orphans };
    }

    const nextMembers: Partial<Record<SupportCollectionKey, Record<string, unknown>>> = {};
    for (const { typeId, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const cloned = { ...(nextDraft[collectionKey] as unknown as Record<string, unknown>) };
        for (const id of removedFor(typeId)) delete cloned[id];
        nextMembers[collectionKey] = cloned;
    }
    const nextKnots = { ...nextDraft.knots };
    for (const id of knotsToRemove) delete nextKnots[id];

    // Delete each culled host from whichever collection owns it, then drop any
    // root left unclaimed -- across every type that owns one, not just trunks.
    const hostCollections: Partial<Record<SupportCollectionKey, Record<string, unknown>>> = {};
    for (const descriptor of GRID_HOST_TYPES) {
        const key = descriptor.location.key;
        const cloned = { ...(nextDraft[key] as unknown as Record<string, unknown>) };
        for (const id of hostsToRemove) delete cloned[id];
        hostCollections[key] = cloned;
    }
    const nextRoots: Record<string, unknown> = { ...nextDraft.roots };
    for (const [hostId, hostTypeId] of removedHostTypeById) {
        const ownerRootId = (hostEntityOf(draft, hostTypeId, hostId) as unknown as
            { rootId?: string } | undefined)?.rootId;
        if (!ownerRootId || !nextRoots[ownerRootId]) continue;
        const stillUsed = SUPPORT_TYPES.some((descriptor) => descriptor.ownsRoot
            && Object.values(hostCollections[descriptor.location.key] ?? {})
                .some((entity) => (entity as { rootId?: string }).rootId === ownerRootId));
        if (!stillUsed) delete nextRoots[ownerRootId];
    }

    nextDraft = {
        ...nextDraft,
        ...nextMembers,
        knots: nextKnots,
        roots: nextRoots as SupportState['roots'],
        ...hostCollections,
    } as SupportState;
    return { draft: nextDraft, orphans };
}

function buildSilhouetteDoglegCore(params: {
    candidate: CandidatePoint;
    draftForRoots: SupportState;
    rootPoints?: Array<{ x: number; y: number }>;
    resolvedMesh: THREE.Mesh | undefined;
    autoSettings: AutoSupportSettings;
    modelCtx: ModelSizingContext | undefined;
    synthesisMaxAngleDeg: number;
    synthesisGridConfig: TreeSynthesisGridConfig | undefined;
    gridEnabled: boolean;
    cavityTester: CavityTester | undefined;
}) {
    const {
        candidate,
        draftForRoots,
        rootPoints,
        resolvedMesh,
        autoSettings,
        modelCtx,
        synthesisMaxAngleDeg,
        synthesisGridConfig,
        gridEnabled,
        cavityTester,
    } = params;
    if (!resolvedMesh || candidate.interior) return null;
    const overrides = sizeParameters(candidate, autoSettings.sizeScale, modelCtx, autoSettings);
    const supportSettings = getSettings();
    const { coneAxis } = resolveConeAxisPolicy({
        surfaceNormal: candidate.tipNormal,
        coneAngleMode: supportSettings.tip.coneAngleMode ?? 'normal',
        adaptiveConeAngleOffsetDeg: supportSettings.tip.adaptiveConeAngleOffsetDeg ?? 30,
    });
    const effectiveConeAxis = coneAxis ?? candidate.tipNormal;
    const rootDiskH = overrides.rootsDiskHeightMm ?? supportSettings.roots.diskHeightMm;
    const rootConeH = overrides.rootsConeHeightMm ?? supportSettings.roots.coneHeightMm;
    const rootTopZMm = rootDiskH + rootConeH;
    const rawTipLen = overrides.tipLengthMm ?? supportSettings.tip.lengthMm;
    const targetNearPlateTipLen = Math.min(rawTipLen, 0.90);
    const heightCompressedTipLen = candidate.tipPos.z <= ANCHOR_HEIGHT_THRESHOLD_MM
        ? targetNearPlateTipLen
        : candidate.tipPos.z < 6.5
            ? targetNearPlateTipLen + ((candidate.tipPos.z - ANCHOR_HEIGHT_THRESHOLD_MM) / 1.5) * (rawTipLen - targetNearPlateTipLen)
            : rawTipLen;
    const compressedTipLen = candidate.tipNormal.z > -0.26
        ? Math.max(1.25, heightCompressedTipLen)
        : heightCompressedTipLen;
    const doglegOverrides = compressedTipLen !== rawTipLen
        ? { ...overrides, tipLengthMm: compressedTipLen }
        : overrides;
    const tipProfile = {
        type: 'disk' as const,
        contactDiameterMm: doglegOverrides.tipContactDiameterMm ?? supportSettings.tip.contactDiameterMm,
        bodyDiameterMm: doglegOverrides.tipBodyDiameterMm ?? supportSettings.tip.bodyDiameterMm,
        lengthMm: compressedTipLen,
        penetrationMm: doglegOverrides.tipPenetrationMm ?? supportSettings.tip.penetrationMm,
        diskThicknessMm: supportSettings.tip.diskThicknessMm ?? 0.1,
        maxStandoffMm: supportSettings.tip.maxStandoffMm ?? 1.5,
        standoffAngleThreshold: supportSettings.tip.standoffAngleThreshold ?? Math.PI / 4,
    };
    const socketPos = getSocketPosition(candidate.tipPos, effectiveConeAxis, tipProfile);
    const modelRoots = rootPoints ?? Object.values(draftForRoots.roots)
        .filter((r) => r.modelId === candidate.modelId)
        .map((r) => ({ x: r.transform.pos.x, y: r.transform.pos.y }));
    const doglegShaftRadius = (doglegOverrides.shaftDiameterMm ?? activeSizingBand(autoSettings).shaftDiameterMm) * 0.5;
    // A root under the tip needs no knee at all. Try that column first; the
    // offset route below only exists because the column is usually taken.
    const underTipBase = { x: socketPos.x, y: socketPos.y, z: rootTopZMm };
    const underTipFree = modelRoots.every(
        (r) => Math.hypot(r.x - underTipBase.x, r.y - underTipBase.y) >= MIN_TRUNK_SPACING_MM,
    );
    // The contact cone occupies the last few millimetres below the socket, so
    // the column test starts under it instead of reading the model it hangs from.
    const underTipCheckTop = {
        x: socketPos.x,
        y: socketPos.y,
        z: Math.max(underTipBase.z + 0.5, socketPos.z - Math.max(2.0, compressedTipLen)),
    };
    if (
        underTipFree
        && !isShaftBlocked(underTipBase, underTipCheckTop, doglegShaftRadius + HOST_SHAFT_CLEARANCE_MARGIN_MM, resolvedMesh)
    ) {
        const straightBuilt = buildTrunkDataFromPlacement(
            {
                tipPos: candidate.tipPos,
                tipNormal: candidate.tipNormal,
                modelId: candidate.modelId,
                mesh: resolvedMesh,
                overrides: doglegOverrides,
                ignoreGrid: !gridEnabled,
            },
            {
                basePos: { x: underTipBase.x, y: underTipBase.y, z: 0 },
                joints: [],
                socketPos,
                coneAxis: effectiveConeAxis,
            },
        );
        const straightRoot = straightBuilt.root;
        const straightTrunk = straightBuilt.trunk;
        if (!straightBuilt.error && straightTrunk && straightRoot) {
            const straightRootTop: Vec3 = {
                x: straightRoot.transform.pos.x,
                y: straightRoot.transform.pos.y,
                z: straightRoot.transform.pos.z + straightRoot.diskHeight + straightRoot.coneHeight,
            };
            const straightLeg = straightTrunk.segments[0];
            const straightEnd = straightLeg?.topJoint?.pos;
            const straightDeparture = straightEnd
                ? memberDepartureAngleFromVerticalDeg(straightRootTop, straightEnd)
                : Infinity;
            const coneRejected = trunkContactConeRejectionMessage(straightTrunk.contactCone, candidate.id);
            const cavityCrossed = cavityTester
                && crossesCavityBoundary(
                    rawCavityPaths(straightTrunk, straightRoot.transform.pos),
                    cavityTester,
                    candidate.modelId,
                );
            if (
                !coneRejected
                && !cavityCrossed
                && straightDeparture <= synthesisMaxAngleDeg
                && !isHostShaftBlocked(straightTrunk, resolvedMesh, straightRootTop)
                && !doglegLegEntersMesh(straightTrunk, straightRootTop, resolvedMesh)
            ) {
                return { root: straightRoot, trunk: straightTrunk };
            }
        }
    }
    const escapeRoute = findOffsetSilhouetteRoute(
        socketPos,
        resolvedMesh,
        (doglegOverrides.shaftDiameterMm ?? activeSizingBand(autoSettings).shaftDiameterMm) * 0.5,
        synthesisMaxAngleDeg,
        modelRoots,
        synthesisGridConfig,
        MIN_TRUNK_SPACING_MM,
        (a, b, rad) => isShaftBlocked(a, b, rad, resolvedMesh),
        rootTopZMm,
    );
    if (!escapeRoute) return null;
    const trunkBuilt = buildTrunkDataFromPlacement(
        {
            tipPos: candidate.tipPos,
            tipNormal: candidate.tipNormal,
            modelId: candidate.modelId,
            mesh: resolvedMesh,
            overrides: doglegOverrides,
            ignoreGrid: !gridEnabled,
        },
        {
            basePos: escapeRoute.basePos,
            joints: [escapeRoute.bendJoint],
            socketPos,
            coneAxis: effectiveConeAxis,
        },
    );
    if (trunkBuilt.error || !trunkBuilt.trunk || !trunkBuilt.root) return null;
    if (trunkContactConeRejectionMessage(trunkBuilt.trunk.contactCone, candidate.id)) {
        return null;
    }
    if (
        cavityTester
        && crossesCavityBoundary(
            rawCavityPaths(trunkBuilt.trunk, trunkBuilt.root.transform.pos),
            cavityTester,
            candidate.modelId,
        )
    ) {
        return null;
    }
    const rootTop: Vec3 = {
        x: trunkBuilt.root.transform.pos.x,
        y: trunkBuilt.root.transform.pos.y,
        z: trunkBuilt.root.transform.pos.z
            + trunkBuilt.root.diskHeight
            + trunkBuilt.root.coneHeight,
    };
    const firstSeg = trunkBuilt.trunk.segments[0];
    if (firstSeg && !firstSeg.bottomJoint && firstSeg.topJoint?.pos) {
        const rad = Math.max(0.2, (firstSeg.diameter ?? 1.0) * 0.5) + HOST_SHAFT_CLEARANCE_MARGIN_MM;
        if (isShaftBlocked(rootTop, firstSeg.topJoint.pos, rad, resolvedMesh)) {
            return null;
        }
    }
    if (isHostShaftBlocked(trunkBuilt.trunk, resolvedMesh, rootTop)) {
        return null;
    }
    // The collision SDF is a coarse grid; a dogleg leg can thread a thin wall
    // between its cells. Re-check every leg against the exact distance field.
    if (doglegLegEntersMesh(trunkBuilt.trunk, rootTop, resolvedMesh)) {
        return null;
    }
    const rescuedTrunk = {
        ...trunkBuilt.trunk,
        origin: candidate.gridPoint ? ('overhang' as SupportOrigin) : ORIGIN_BY_SOURCE[candidate.source],
    };
    if (candidate.tipDiameterMm !== undefined && rescuedTrunk.contactCone) {
        rescuedTrunk.contactCone = applyExplicitTipCapToCone(
            rescuedTrunk.contactCone,
            Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm),
        );
    }
    return { root: trunkBuilt.root, trunk: rescuedTrunk };
}

function isProtectedApexCoveredByTips(
    apex: { x: number; y: number; z: number },
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    tipContactDiameterMm: number,
    mesh?: THREE.Mesh,
    tipIndex?: TipIndex,
): boolean {
    const directXy = Math.max(0.30, 0.5 * tipContactDiameterMm + 0.14);
    const directXySq = directXy * directXy;
    const flankXy = Math.max(0.46, 1.55 * tipContactDiameterMm);
    const flankXySq = flankXy * flankXy;
    const checkTip = (tip: { x: number; y: number; z: number }): boolean => {
        const dx = tip.x - apex.x;
        const dy = tip.y - apex.y;
        const xySq = dx * dx + dy * dy;
        const dz = tip.z - apex.z;
        if (xySq <= directXySq && dz >= -0.22 && dz <= 0.22) {
            return true;
        }
        if (xySq <= flankXySq && dz >= -0.20 && dz <= 0.38) {
            if (!mesh || hasSolidSurfaceBridge(mesh, apex, tip)) {
                return true;
            }
        }
        return false;
    };
    if (tipIndex) {
        let hit = false;
        tipIndex.forEachNear(apex.x, apex.y, (tip) => {
            if (checkTip(tip)) {
                hit = true;
                return true;
            }
            return false;
        });
        return hit;
    }
    for (const tip of tips) {
        if (checkTip(tip)) return true;
    }
    return false;
}

function isProtectedDiscreteIslandCoveredByTips(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    tipContactDiameterMm: number,
    mesh?: THREE.Mesh,
    tipIndex?: TipIndex,
): boolean {
    const apexes = island.subApexes && island.subApexes.length > 0
        ? [island.contact, ...island.subApexes]
        : [island.contact];
    for (const ap of apexes) {
        if (!isProtectedApexCoveredByTips(ap, tips, tipContactDiameterMm, mesh, tipIndex)) {
            return false;
        }
    }
    return true;
}

function computeCoverageAnalyticsSnapshot(
    currentDraft: SupportState,
    islands: ReadonlyArray<DetectedIsland>,
    modelId: string,
    resolvedMesh: THREE.Mesh | undefined,
    spikeTwigEntityIds: ReadonlySet<string>,
    placementPolicy?: ResolvedIslandPlacementPolicy,
    coverageTarget: number = REGION_COVERAGE_TARGET,
): {
    islandsCovered: number;
    islandsUncovered: number;
    areaCoverage: number;
    supportedIds: Set<string>;
    targetMetIds: Set<string>;
    belowTargetCount: number;
    coveredArea: number;
    totalArea: number;
} {
    const supportedIds = new Set<string>();
    const targetMetIds = new Set<string>();
    let belowTargetCount = 0;
    const SUPPORT_COVERAGE_RADIUS_MM = 4.0;
    const spikeTwigExclude = spikeTwigEntityIds.size > 0 ? { excludeEntityIds: spikeTwigEntityIds } : undefined;
    const allTips = collectContactPositions(currentDraft, modelId, { includeNonBridgingTwigs: true });
    const nonSpikeTwigAnalyticsTips = spikeTwigExclude
        ? collectContactPositions(currentDraft, modelId, spikeTwigExclude)
        : collectContactPositions(currentDraft, modelId);
    const allTipsIndex = new TipIndex(allTips, SUPPORT_COVERAGE_RADIUS_MM);
    const nonSpikeTipsIndex = new TipIndex(nonSpikeTwigAnalyticsTips, SUPPORT_COVERAGE_RADIUS_MM);

    const overhangParentIds = new Set(islands.filter((i) => i.source === 'overhang').map((i) => i.id));
    const duplicateIds = new Set(
        islands
            .filter((i) => i.coveredByOverhangId !== undefined && overhangParentIds.has(i.coveredByOverhangId))
            .map((i) => i.id),
    );
    prefetchCoverageBatch(islands
        .filter((island) =>
            island.contactVoxels
            && island.contactVoxels.count > 0
            && !(placementPolicy && isPolicyProtectedIsland(island, placementPolicy) && island.source !== 'overhang'))
        .map((island) => {
            const tipsForIsland = (island.source === 'overhang' || island.coveredByOverhangId !== undefined || island.startIsland === true)
                ? nonSpikeTwigAnalyticsTips
                : allTips;
            return {
                region: island,
                tips: tipsForIsland,
                radiusMm: coverageRadiusForRegion(island, SUPPORT_COVERAGE_RADIUS_MM),
                mesh: resolvedMesh,
                needUncoveredCells: false,
            };
        }));
    let coveredArea = 0;
    let totalArea = 0;
    let accountedCount = 0;
    let accountedCoveredCount = 0;
    for (const island of islands) {
        const area = island.areaMm2 ?? 0;
        const useNonSpike = island.source === 'overhang' || island.coveredByOverhangId !== undefined || island.startIsland === true;
        const tipsForIsland = useNonSpike ? nonSpikeTwigAnalyticsTips : allTips;
        const indexForIsland = useNonSpike ? nonSpikeTipsIndex : allTipsIndex;
        let fraction: number;
        if (placementPolicy && isPolicyProtectedIsland(island, placementPolicy) && island.source !== 'overhang') {
            fraction = isProtectedDiscreteIslandCoveredByTips(
                island,
                tipsForIsland,
                placementPolicy.tipContactDiameterMm,
                resolvedMesh,
                indexForIsland,
            ) ? 1 : 0;
        } else if (island.contactVoxels && island.contactVoxels.count > 0) {
            fraction = computeRegionCoverage(island, tipsForIsland, coverageRadiusForRegion(island, SUPPORT_COVERAGE_RADIUS_MM), resolvedMesh);
        } else {
            const pointCovR = SUPPORT_COVERAGE_RADIUS_MM;
            const pointCovR2 = pointCovR * pointCovR;
            let hit = false;
            indexForIsland.forEachNear(island.contact.x, island.contact.y, (tip) => {
                const dx = island.contact.x - tip.x;
                const dy = island.contact.y - tip.y;
                const dz = island.contact.z - tip.z;
                if (dx * dx + dy * dy + dz * dz <= pointCovR2) {
                    hit = true;
                    return true;
                }
                return false;
            });
            fraction = hit ? 1 : 0;
        }
        const islandTarget = island.source === 'overhang'
            ? 1
            : island.startIsland === true
                ? startRecipeForArea(area).coverageTarget
                : coverageTarget;
        if (fraction >= 0.9) supportedIds.add(island.id);
        if (fraction >= islandTarget) targetMetIds.add(island.id);
        else if (fraction > 0) belowTargetCount += 1;
        if (duplicateIds.has(island.id)) continue;
        accountedCount += 1;
        totalArea += area;
        coveredArea += area * fraction;
        if (fraction >= 0.9) accountedCoveredCount += 1;
    }
    return {
        islandsCovered: accountedCoveredCount,
        islandsUncovered: accountedCount - accountedCoveredCount,
        areaCoverage: totalArea > 0 ? coveredArea / totalArea : 0,
        supportedIds,
        targetMetIds,
        belowTargetCount,
        coveredArea,
        totalArea,
    };
}

interface FanSiblingEntry {
    memberId: string;
    z: number;
    ux: number;
    uy: number;
}

interface PendingFanSibling {
    knotId: string;
    member: ShaftHostedMemberEntity;
}

interface FanSiblingsCacheEntry {
    version: number;
    modelId: string;
    map: Map<string, FanSiblingEntry[]>;
    hostBySegmentId: Map<string, string>;
    pending: PendingFanSibling[];
}

const fanSiblingsCache = new WeakMap<SupportState, FanSiblingsCacheEntry>();
const FAN_SIBLING_HOST_COLLECTION_KEYS = new Set<string>([
    ...GRID_HOST_TYPES.map((descriptor) => descriptor.location.key as string),
    'sticks',
]);

function appendFanSiblingEntry(
    map: Map<string, FanSiblingEntry[]>,
    hostBySegmentId: Map<string, string>,
    knot: SupportState['knots'][string] | undefined,
    member: ShaftHostedMemberEntity,
): void {
    const tip = member.contactCone?.pos;
    if (!knot || !tip) return;
    const hId = hostBySegmentId.get(knot.parentShaftId);
    if (!hId) return;
    const ox = tip.x - knot.pos.x;
    const oy = tip.y - knot.pos.y;
    const oLen = Math.hypot(ox, oy);
    if (oLen < 1e-4) return;
    const list = map.get(hId);
    const entry: FanSiblingEntry = { memberId: member.id, z: knot.pos.z, ux: ox / oLen, uy: oy / oLen };
    if (list) list.push(entry);
    else map.set(hId, [entry]);
}

function buildFanSiblingsEntry(
    draft: SupportState,
    modelId: string,
): FanSiblingsCacheEntry {
    const siblingsByHost = new Map<string, FanSiblingEntry[]>();
    const pending: PendingFanSibling[] = [];
    const knots = draft.knots ?? {};
    const hostBySegmentId = new Map<string, string>();
    for (const { hostId, entity } of collectHostEntities(draft)) {
        if (entity.modelId !== modelId) continue;
        hostBySegmentId.set(hostId, hostId);
        for (const s of entity.segments ?? []) hostBySegmentId.set(s.id, hostId);
    }
    for (const [stickId, stick] of Object.entries(draft.sticks ?? {})) {
        if (stick.modelId !== modelId) continue;
        hostBySegmentId.set(stickId, stickId);
        for (const s of stick.segments ?? []) hostBySegmentId.set(s.id, stickId);
    }
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const coll = hostedMemberEntities(draft, collectionKey);
        for (const member of Object.values(coll)) {
            if (member.modelId !== modelId) continue;
            const knotId = memberKnotId(member, knotField);
            const knot = knotId ? knots[knotId] : undefined;
            if (!knot) {
                if (knotId) pending.push({ knotId, member });
                continue;
            }
            appendFanSiblingEntry(siblingsByHost, hostBySegmentId, knot, member);
        }
    }
    return {
        version: draftVersion(draft),
        modelId,
        map: siblingsByHost,
        hostBySegmentId,
        pending,
    };
}

function removeFanSiblingById(cached: FanSiblingsCacheEntry, memberId: string): void {
    for (const list of cached.map.values()) {
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].memberId === memberId) list.splice(i, 1);
        }
    }
    for (let i = cached.pending.length - 1; i >= 0; i--) {
        if (cached.pending[i].member.id === memberId) cached.pending.splice(i, 1);
    }
}

function applyFanSiblingMutation(
    draft: SupportState,
    cached: FanSiblingsCacheEntry,
    op: NonNullable<ReturnType<typeof draftMutationsSince>>[number],
): boolean {
    if (op.kind === 'invalidate') return false;
    if (op.kind === 'addPrimitive') {
        if (op.collectionKey === 'roots') return true;
        if (op.collectionKey !== 'knots') return false;
        if (cached.pending.length === 0) return true;
        const knot = draft.knots?.[op.id];
        let write = 0;
        for (const item of cached.pending) {
            if (item.knotId !== op.id) {
                cached.pending[write++] = item;
                continue;
            }
            appendFanSiblingEntry(cached.map, cached.hostBySegmentId, knot, item.member);
        }
        cached.pending.length = write;
        return true;
    }
    if (op.kind === 'removePrimitive' || op.kind === 'replacePrimitive') {
        return op.collectionKey === 'roots';
    }
    if (FAN_SIBLING_HOST_COLLECTION_KEYS.has(op.collectionKey)) {
        if (op.kind !== 'addEntity') return false;
        const collections = draft as unknown as Record<string, Record<string, HostEntity> | undefined>;
        const entity = collections[op.collectionKey]?.[op.id];
        if (entity && entity.modelId === cached.modelId) {
            cached.hostBySegmentId.set(op.id, op.id);
            for (const s of entity.segments ?? []) cached.hostBySegmentId.set(s.id, op.id);
        }
        return true;
    }
    const knotField = SHAFT_HOSTED_MEMBER_KNOT_FIELD_BY_COLLECTION.get(op.collectionKey);
    if (!knotField) return true;
    if (op.kind === 'removeEntity' || op.kind === 'replaceEntity') {
        removeFanSiblingById(cached, op.id);
        if (op.kind === 'removeEntity') return true;
    }
    const collections = draft as unknown as Record<string, Record<string, ShaftHostedMemberEntity> | undefined>;
    const member = collections[op.collectionKey]?.[op.id];
    if (!member || member.modelId !== cached.modelId) return true;
    const knotId = memberKnotId(member, knotField);
    if (!knotId) return true;
    const knot = draft.knots?.[knotId];
    if (knot) {
        appendFanSiblingEntry(cached.map, cached.hostBySegmentId, knot, member);
    } else {
        cached.pending.push({ knotId, member });
    }
    return true;
}

function collectFanSiblingsByHost(
    draft: SupportState,
    modelId: string,
): Map<string, FanSiblingEntry[]> {
    const cacheable = isDraftCacheSafe(draft);
    if (cacheable) {
        const version = draftVersion(draft);
        const cached = fanSiblingsCache.get(draft);
        if (cached && cached.version === version && cached.modelId === modelId) {
            return cached.map;
        }
        if (cached && cached.modelId === modelId) {
            const ops = draftMutationsSince(draft, cached.version);
            if (ops) {
                let ok = true;
                for (const op of ops) {
                    if (!applyFanSiblingMutation(draft, cached, op)) {
                        ok = false;
                        break;
                    }
                }
                if (ok) {
                    cached.version = version;
                    return cached.map;
                }
            }
        }
    }
    const built = buildFanSiblingsEntry(draft, modelId);
    if (cacheable) fanSiblingsCache.set(draft, built);
    return built.map;
}

function nativeFanShaftPoints(points: readonly FanShaftPoint[]): NonNullable<PlacementSessionFanPlaceJob['shaftPoints']> {
    return points.map((p) => ({
        hostTypeId: p.hostTypeId,
        hostId: p.hostId,
        ...(p.segmentId !== undefined ? { segmentId: p.segmentId } : {}),
        ...(p.t !== undefined ? { t: p.t } : {}),
        pos: [p.pos.x, p.pos.y, p.pos.z] as [number, number, number],
        diameter: p.diameter,
    }));
}

/**
 * Translate one `fanLeafToHost` call into the native fan batch DTO. Returns
 * `null` for options the native kernel does not implement (a pre-commit
 * `validateLeaf` callback), so callers fall back to the JS implementation.
 */
function buildNativeFanJob(params: {
    target: { x: number; y: number; z: number };
    modelId: string;
    shaftPoints?: readonly FanShaftPoint[];
    /** Omit `shaftPoints` and let the native session collect trunks at this radius. */
    shaftPoolRadiusMm?: number;
    gridHostIds: ReadonlySet<string>;
    knotIdPrefix: string;
    fanRadiusMm: number;
    gridHostFanRadiusMm: number;
    maxAngleDeg: number;
    maxAttachments: number;
    origin?: SupportOrigin;
    hostOrder?: FanHostOrder;
    rescueSpanOverrideMm?: number;
    excludeHostIds?: ReadonlySet<string>;
    autoSettings?: Partial<AutoSupportSettings>;
    tipDiameterMm?: number;
    excludeMemberId?: string;
    tipOptions?: {
        tipIndex?: PlacedTipSpatialIndex;
        excludeEntityIds?: ReadonlySet<string>;
        excludeCandidateHostIds?: ReadonlySet<string>;
        allowColocatedBrace?: boolean;
        relaxedProtectedPacking?: boolean;
        deferTipIndexUpdate?: boolean;
        allowSupersede?: boolean;
        preResolvedTip?: boolean;
        preResolvedNormal?: Vec3;
        skipSurfaceRaycast?: boolean;
        minKnotZ?: number;
        rejectNonLeaf?: boolean;
        maxAcceptedSpanMm?: number;
        validateLeaf?: unknown;
    };
}): PlacementSessionFanPlaceJob | null {
    if (params.tipOptions?.validateLeaf) return null;
    const settings = getSettings();
    const autoSettings = params.autoSettings ?? settings.autoSupport;
    const band = activeSizingBand(autoSettings);
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: settings.devToolsEnabled,
        leafRimSlackDeg: settings.devTools?.leafRimSlackDeg,
    });
    const tip = params.tipOptions;
    const tipOptions = tip ? {
        tipIndex: Boolean(tip.tipIndex),
        ...(tip.excludeEntityIds ? { excludeEntityIds: [...tip.excludeEntityIds] } : {}),
        ...(tip.excludeCandidateHostIds ? { excludeCandidateHostIds: [...tip.excludeCandidateHostIds] } : {}),
        ...(tip.allowColocatedBrace !== undefined ? { allowColocatedBrace: tip.allowColocatedBrace } : {}),
        ...(tip.relaxedProtectedPacking !== undefined ? { relaxedProtectedPacking: tip.relaxedProtectedPacking } : {}),
        ...(tip.deferTipIndexUpdate !== undefined ? { deferTipIndexUpdate: tip.deferTipIndexUpdate } : {}),
        ...(tip.allowSupersede !== undefined ? { allowSupersede: tip.allowSupersede } : {}),
        ...(tip.preResolvedTip !== undefined ? { preResolvedTip: tip.preResolvedTip } : {}),
        ...(tip.preResolvedNormal
            ? { preResolvedNormal: [tip.preResolvedNormal.x, tip.preResolvedNormal.y, tip.preResolvedNormal.z] as [number, number, number] }
            : {}),
        ...(tip.skipSurfaceRaycast !== undefined ? { skipSurfaceRaycast: tip.skipSurfaceRaycast } : {}),
        ...(tip.minKnotZ !== undefined ? { minKnotZ: tip.minKnotZ } : {}),
        ...(tip.rejectNonLeaf !== undefined ? { rejectNonLeaf: tip.rejectNonLeaf } : {}),
        ...(tip.maxAcceptedSpanMm !== undefined ? { maxAcceptedSpanMm: tip.maxAcceptedSpanMm } : {}),
    } : undefined;
    const rescueSpanOverrideMm = params.rescueSpanOverrideMm === undefined
        ? undefined
        : params.rescueSpanOverrideMm === Number.POSITIVE_INFINITY
            ? null
            : params.rescueSpanOverrideMm;
    return {
        modelId: params.modelId,
        target: [params.target.x, params.target.y, params.target.z],
        ...(params.tipDiameterMm !== undefined ? { tipDiameterMm: params.tipDiameterMm } : {}),
        ...(params.shaftPoolRadiusMm !== undefined
            ? { shaftPoolRadiusMm: params.shaftPoolRadiusMm }
            : { shaftPoints: nativeFanShaftPoints(params.shaftPoints ?? []) }),
        gridHostIds: [...params.gridHostIds],
        knotIdPrefix: params.knotIdPrefix,
        fanRadiusMm: params.fanRadiusMm,
        gridHostFanRadiusMm: params.gridHostFanRadiusMm,
        maxAngleDeg: params.maxAngleDeg,
        maxAttachments: params.maxAttachments,
        ...(params.origin !== undefined ? { origin: params.origin } : {}),
        ...(params.hostOrder !== undefined ? { hostOrder: params.hostOrder } : {}),
        ...(rescueSpanOverrideMm !== undefined ? { rescueSpanOverrideMm } : {}),
        ...(params.excludeHostIds && params.excludeHostIds.size > 0
            ? { excludeHostIds: [...params.excludeHostIds] }
            : {}),
        ...(params.excludeMemberId !== undefined ? { excludeMemberId: params.excludeMemberId } : {}),
        autoSettingsBand: {
            shaftDiameterMm: band.shaftDiameterMm,
            tipContactDiameterMm: band.tipContactDiameterMm,
            tipLengthMm: band.tipLengthMm,
            tipPenetrationMm: band.tipPenetrationMm,
            rootDiameterMm: band.rootDiameterMm,
        },
        leafCapOrbit: effective.leafCapOrbit,
        leafRimSlackDeg: effective.leafRimSlackDeg,
        edgeSafeguards: effective.edgeSafeguards,
        normalSynthesisMode: effective.mode,
        ...(autoSettings.memberHostShaftRatio !== undefined
            ? { memberHostShaftRatio: autoSettings.memberHostShaftRatio }
            : {}),
        ...(tipOptions ? { tipOptions } : {}),
    };
}

function fanLeafResultFromNative(
    result: PlacementSessionFanPlaceResult,
    draft: SupportState,
): FanLeafResult {
    if (result.ok) {
        return {
            ok: true,
            kind: result.kind as AttachmentKind,
            draft,
            hostTypeId: result.hostTypeId as SupportTypeId,
            hostId: result.hostId ?? '',
            entityId: result.entityId ?? '',
            distMm: result.distMm ?? 0,
            angleDeg: result.angleDeg ?? 0,
        };
    }
    return {
        ok: false,
        reason: (result.reason ?? 'build') as FanLeafRefusal,
        ...(result.nearestHostMm !== undefined ? { nearestHostMm: result.nearestHostMm } : {}),
        ...(result.nearestSteepMm !== undefined ? { nearestSteepMm: result.nearestSteepMm } : {}),
        ...(result.steepAngleDeg !== undefined ? { steepAngleDeg: result.steepAngleDeg } : {}),
    };
}

export function fanLeafToHost(
    target: { x: number; y: number; z: number },
    modelId: string,
    shaftPoints: FanShaftPoint[],
    gridHostIds: ReadonlySet<string>,
    knotIdPrefix: string,
    fanRadiusMm: number,
    gridHostFanRadiusMm: number,
    maxAngleDeg: number,
    maxAttachments: number,
    draft: SupportState,
    mesh: THREE.Mesh | undefined,
    origin?: SupportOrigin,
    hostOrder: FanHostOrder = 'steepest',
    /** Span ceiling for the wide tier, overriding the derived reach/sin(maxAngle).
     *  The derived cap is what keeps an ordinary fan link short, and it is the
     *  right answer almost everywhere. A cavity rescue passes Infinity: its
     *  alternative is a model-to-model stick whose lower contact is a second
     *  scar on the model, so a long near-vertical branch onto a host that is
     *  close in plan but low is still the better support. The wide tier takes
     *  the SHORTEST legal link, so it never spends more than that geometry
     *  forces. */
    rescueSpanOverrideMm?: number,
    /** Hosts that still stand in the draft but must not be offered or crossed:
     *  chunk consolidation converts a pillar into the link it is testing for. */
    excludeHostIds?: ReadonlySet<string>,
    autoSettings?: Partial<AutoSupportSettings>,
    tipDiameterMm?: number,
    /** Existing hosted member ID to ignore during cross-support collision checks (used during re-hosting). */
    excludeMemberId?: string,
    tipOptions?: {
        tipIndex?: PlacedTipSpatialIndex;
        excludeEntityIds?: ReadonlySet<string>;
        excludeCandidateHostIds?: ReadonlySet<string>;
        allowColocatedBrace?: boolean;
        relaxedProtectedPacking?: boolean;
        deferTipIndexUpdate?: boolean;
        allowSupersede?: boolean;
        preResolvedTip?: boolean;
        preResolvedNormal?: Vec3;
        skipSurfaceRaycast?: boolean;
        minKnotZ?: number;
        /** Return branch hits without mutating `draft` (for callers that only commit leaves). */
        rejectNonLeaf?: boolean;
        /** Reject hits whose knot→tip span exceeds this ceiling before mutating `draft`. */
        maxAcceptedSpanMm?: number;
        /** Optional pre-commit validation for a built leaf; returning false aborts without mutating `draft`. */
        validateLeaf?: (leaf: Leaf, parentKnot: SupportState['knots'][string]) => boolean;
    },
): FanLeafResult {
    if (shaftPoints.length === 0) {
        return { ok: false, reason: 'noHost' };
    }

    const fanBand = activeSizingBand(autoSettings);
    const fanBandShaftDiaMm = fanBand.shaftDiameterMm;
    const fanBandTipLenMm = fanBand.tipLengthMm;
    const explicitUnlimitedRescue = rescueSpanOverrideMm === Number.POSITIVE_INFINITY;
    const maxUnbracedSpanMm = maxEulerBucklingSpanMm(fanBandShaftDiaMm);
    const maxUnbracedSpanSq = maxUnbracedSpanMm * maxUnbracedSpanMm;

    const appSettings = getSettings();
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings ?? appSettings.autoSupport, {
        enabled: appSettings.devToolsEnabled,
        leafRimSlackDeg: appSettings.devTools?.leafRimSlackDeg,
    });
    const skipRaycast = Boolean(
        tipOptions?.skipSurfaceRaycast ||
        (tipOptions?.preResolvedTip && tipOptions?.preResolvedNormal && Math.abs(tipOptions.preResolvedNormal.z) < 0.25),
    );
    let cachedSurfaceNormal: ResolvedSurfaceNormal | null = null;
    const getResolvedSurfaceNormal = (): ResolvedSurfaceNormal => {
        if (!cachedSurfaceNormal) {
            if (skipRaycast) {
                const fallback = tipOptions?.preResolvedNormal ?? { x: 0, y: 0, z: -1 };
                const nLen = Math.hypot(fallback.x, fallback.y, fallback.z) || 1;
                cachedSurfaceNormal = {
                    point: { x: target.x, y: target.y, z: target.z },
                    normal: { x: fallback.x / nLen, y: fallback.y / nLen, z: fallback.z / nLen },
                    hit: true,
                };
                return cachedSurfaceNormal;
            }
            const fanSynthesisOpts = buildPlacementNormalSynthesisOptions(
                effective.mode,
                fanBand.tipContactDiameterMm,
            );
            const resolved = resolveSurfaceNormal(
                target,
                mesh ?? undefined,
                fanSynthesisOpts,
                {
                    extractCap: effective.leafCapOrbit,
                    leafRimSlackDeg: effective.leafRimSlackDeg,
                    ...(tipOptions?.preResolvedTip ? { anchorAtRadiusZero: true } : {}),
                },
            );
            if (tipOptions?.preResolvedTip && (!resolved.hit || Math.abs(resolved.point.z - target.z) > 0.35)) {
                const fallbackNormal = tipOptions.preResolvedNormal ?? resolved.normal;
                cachedSurfaceNormal = {
                    point: { x: target.x, y: target.y, z: target.z },
                    normal: { x: fallbackNormal.x, y: fallbackNormal.y, z: fallbackNormal.z },
                    hit: false,
                };
            } else {
                const chosenNormal = (!resolved.hit && tipOptions?.preResolvedNormal)
                    ? tipOptions.preResolvedNormal
                    : resolved.normal;
                cachedSurfaceNormal = {
                    point: { x: resolved.point.x, y: resolved.point.y, z: resolved.point.z },
                    normal: { x: chosenNormal.x, y: chosenNormal.y, z: chosenNormal.z },
                    hit: resolved.hit,
                    ...(resolved.capAnchor ? { capAnchor: resolved.capAnchor } : {}),
                    ...(resolved.faceIndex !== undefined ? { faceIndex: resolved.faceIndex } : {}),
                };
            }
        }
        return cachedSurfaceNormal;
    };

    // Skip expensive BVH raycasts when no eligible same-model sample even comes
    // close in plan (within max reach + resolveSurfaceNormal's 2.25mm disc search).
    const excludeCandidateHosts = tipOptions?.excludeCandidateHostIds;
    const isExcludedFromCandidacy = (hId: string): boolean =>
        Boolean(excludeHostIds?.has(hId) || excludeCandidateHosts?.has(hId));
    let hasNearbyModelSample = false;
    if (!mesh) {
        hasNearbyModelSample = true;
    } else {
        const paddedReachMm = Math.max(fanRadiusMm, gridHostFanRadiusMm) + 2.5;
        const paddedReachSq = paddedReachMm * paddedReachMm;
        const nearbyIndices = shaftPoints.length >= FAN_SHAFT_GRID_MIN_POINTS
            ? queryFanShaftPointIndices(shaftPoints, target.x, target.y, paddedReachMm)
            : null;
        const count = nearbyIndices ? nearbyIndices.length : shaftPoints.length;
        let scanHostId: string | null = null;
        let scanHostModelId: string | undefined;
        for (let i = 0; i < count; i++) {
            const sp = shaftPoints[nearbyIndices ? nearbyIndices[i] : i];
            if (sp.hostId !== scanHostId) {
                scanHostId = sp.hostId;
                scanHostModelId = isExcludedFromCandidacy(sp.hostId)
                    ? undefined
                    : hostEntityOf(draft, sp.hostTypeId, sp.hostId)?.modelId;
            }
            if (scanHostModelId !== modelId) continue;
            const dx = sp.pos.x - target.x;
            const dy = sp.pos.y - target.y;
            if (dx * dx + dy * dy <= paddedReachSq) {
                hasNearbyModelSample = true;
                break;
            }
        }
    }
    const effectiveTarget = hasNearbyModelSample ? getResolvedSurfaceNormal().point : target;

    if (getSupportBlockedCount(modelId) > 0) {
        const blockedResolution = getResolvedSurfaceNormal();
        if (isSupportBlockedContactPoint(
            modelId,
            mesh,
            blockedResolution.point.x,
            blockedResolution.point.y,
            blockedResolution.point.z,
            blockedResolution.faceIndex,
        )) {
            return { ok: false, reason: 'blocked' };
        }
    }

    const candidates: Array<{ sp: FanShaftPoint; dist2: number; angleDeg: number; reuseKnotId?: string }> = [];
    const rescue: Array<{ sp: FanShaftPoint; dist2: number; angleDeg: number; reuseKnotId?: string }> = [];
    let refusal: FanLeafRefusal = 'noHost';
    let nearestHostMm = Infinity;
    let nearestSteepMm = Infinity;
    let steepAngleDeg = Infinity;

    const useContinuousNearest = hostOrder === 'nearest' && shaftPoints.some((s) => s.segmentId !== undefined);
    if (useContinuousNearest) {
        const combinedExcludedCandidates = excludeHostIds && excludeCandidateHosts
            ? new Set<string>([...excludeHostIds, ...excludeCandidateHosts])
            : (excludeHostIds ?? excludeCandidateHosts);
        perfMark('fan:continuous');
        const continuous = collectContinuousAndKnottedCandidates({
            shaftPoints,
            draft,
            modelId,
            target: effectiveTarget,
            gridHostIds,
            fanRadiusMm,
            gridHostFanRadiusMm,
            maxAngleDeg,
            shaftDiaMm: fanBandShaftDiaMm,
            tipLenMm: fanBandTipLenMm,
            maxUnbracedSpanMm,
            rescueSpanOverrideMm,
            explicitUnlimitedRescue,
            excludedCandidateHostIds: combinedExcludedCandidates,
            excludeMemberId,
        });
        perfMeasure('fan:continuous', 'fan:continuous');
        candidates.push(...continuous.candidates);
        rescue.push(...continuous.rescue);
        refusal = continuous.refusal;
        nearestHostMm = continuous.nearestHostMm;
        nearestSteepMm = continuous.nearestSteepMm;
        steepAngleDeg = continuous.steepAngleDeg;
    } else {
        let currentHostId: string | null = null;
        let currentHostModelId: string | undefined;
        let currentHostIsGrid = false;
        const maxSearchLimit = Math.max(fanRadiusMm, gridHostFanRadiusMm);
        const queryIndices = shaftPoints.length >= FAN_SHAFT_GRID_MIN_POINTS
            ? queryFanShaftPointIndices(shaftPoints, effectiveTarget.x, effectiveTarget.y, maxSearchLimit)
            : null;
        const count = queryIndices ? queryIndices.length : shaftPoints.length;

        for (let i = 0; i < count; i++) {
            const sp = shaftPoints[queryIndices ? queryIndices[i] : i];
            if (sp.hostId !== currentHostId) {
                currentHostId = sp.hostId;
                currentHostIsGrid = gridHostIds.has(sp.hostId);
                currentHostModelId = isExcludedFromCandidacy(sp.hostId)
                    ? undefined
                    : hostEntityOf(draft, sp.hostTypeId, sp.hostId)?.modelId;
            }
            if (currentHostModelId !== modelId) continue;
            const isGrid = currentHostIsGrid;
            const limit = isGrid ? gridHostFanRadiusMm : fanRadiusMm;
            const ddx = sp.pos.x - effectiveTarget.x;
            const ddy = sp.pos.y - effectiveTarget.y;
            const ddz = sp.pos.z - effectiveTarget.z;
            const dist2 = ddx * ddx + ddy * ddy + ddz * ddz;
            const lateral2 = ddx * ddx + ddy * ddy;
            const lateralMm = Math.sqrt(lateral2);
            if (lateralMm < nearestHostMm) nearestHostMm = lateralMm;
            if (lateral2 > limit * limit) continue;
            const inReach = dist2 <= limit * limit && dist2 <= maxUnbracedSpanSq;
            const derivedRescueSpanMm = rescueSpanOverrideMm
                ?? (maxAngleDeg > 0 ? limit / Math.sin((maxAngleDeg * Math.PI) / 180) : maxUnbracedSpanMm);
            const rescueSpanMm = explicitUnlimitedRescue
                ? Number.POSITIVE_INFINITY
                : Math.min(maxUnbracedSpanMm, derivedRescueSpanMm);
            const inRescue = dist2 <= rescueSpanMm * rescueSpanMm;
            if (!inReach && !inRescue) continue;

            const vDist = effectiveTarget.z - sp.pos.z;
            if (vDist < 0.4) {
                if (refusal === 'noHost') refusal = 'sameZ';
                continue;
            }
            const spanMm = Math.sqrt(dist2);
            const angleDeg = (Math.atan2(lateralMm, vDist) * 180) / Math.PI;
            const estShaftLenMm = Math.max(0.5, spanMm - fanBandTipLenMm);
            const effectiveMaxAngleDeg = explicitUnlimitedRescue
                ? maxAngleDeg
                : maxStableAngleForSpanDeg(estShaftLenMm, maxAngleDeg, fanBandShaftDiaMm);
            if (angleDeg > effectiveMaxAngleDeg) {
                if (refusal === 'noHost') refusal = 'angle';
                continue;
            }
            if (lateralMm < nearestSteepMm) {
                nearestSteepMm = lateralMm;
                steepAngleDeg = angleDeg;
            }
            (inReach ? candidates : rescue).push({ sp, dist2, angleDeg });
        }
    }
    // Tier 1 keeps every placement that already worked, and the look that goes
    // with it. The rescue tier answers a different question — it removes a lone
    // pillar or rescues a high/occluded contact onto a deeper clear knot — so
    // it runs in shortest-first order if every Tier-1 sample fails.
    if (candidates.length === 0 && rescue.length === 0) {
        return {
            ok: false,
            reason: refusal,
            nearestHostMm: Number.isFinite(nearestHostMm) ? nearestHostMm : undefined,
            nearestSteepMm: Number.isFinite(nearestSteepMm) ? nearestSteepMm : undefined,
            steepAngleDeg: Number.isFinite(steepAngleDeg) ? steepAngleDeg : undefined,
        };
    }

    // Spread crowded fan crowns around each host: penalize candidate spots sitting
    // close in Z AND aligned in azimuth with an already attached sibling leaf/branch.
    const crowdPenaltyByIndex = new Float64Array(candidates.length);
    if (hostOrder === 'steepest' && candidates.length > 1) {
        const siblingsByHost = collectFanSiblingsByHost(draft, modelId);
        const cosSector = Math.cos((45 * Math.PI) / 180);
        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            const sibs = siblingsByHost.get(c.sp.hostId);
            if (!sibs || sibs.length === 0) continue;
            const lx = effectiveTarget.x - c.sp.pos.x;
            const ly = effectiveTarget.y - c.sp.pos.y;
            const lLen = Math.hypot(lx, ly);
            if (lLen < 1e-4) continue;
            const ux = lx / lLen;
            const uy = ly / lLen;
            let penalty = 0;
            for (const sib of sibs) {
                if (excludeMemberId && sib.memberId === excludeMemberId) continue;
                if (Math.abs(sib.z - c.sp.pos.z) <= 1.2 && (ux * sib.ux + uy * sib.uy) >= cosSector) {
                    penalty += 3.5;
                }
            }
            crowdPenaltyByIndex[i] = penalty;
        }
    }

    const rankedCandidates = hostOrder === 'steepest'
        ? candidates
            .map((c, idx) => ({ ...c, scoreAngle: c.angleDeg + crowdPenaltyByIndex[idx] }))
            .sort(
                (a, b) =>
                    a.scoreAngle - b.scoreAngle
                    || a.dist2 - b.dist2
                    || a.sp.pos.x - b.sp.pos.x
                    || a.sp.pos.y - b.sp.pos.y
                    || a.sp.pos.z - b.sp.pos.z,
            )
        : [...candidates].sort(
            (a, b) =>
                a.dist2 - b.dist2
                || a.angleDeg - b.angleDeg
                || a.sp.pos.x - b.sp.pos.x
                || a.sp.pos.y - b.sp.pos.y
                || a.sp.pos.z - b.sp.pos.z,
        );
    rescue.sort(
        (a, b) =>
            a.dist2 - b.dist2
            || a.angleDeg - b.angleDeg
            || a.sp.pos.x - b.sp.pos.x
            || a.sp.pos.y - b.sp.pos.y
            || a.sp.pos.z - b.sp.pos.z,
    );
    const pool = rankedCandidates.length > 0 && rescue.length > 0
        ? [...rankedCandidates, ...rescue.slice(0, 6)]
        : (rankedCandidates.length > 0 ? rankedCandidates : rescue);

    const hostCapacityCache = maxAttachments > 0 ? new Map<string, boolean>() : null;
    const isHostAtCapacityCached = (hostTypeId: SupportTypeId, hostId: string): boolean => {
        if (!hostCapacityCache) return false;
        let atCap = hostCapacityCache.get(hostId);
        if (atCap === undefined) {
            atCap = isHostAtAttachmentCapacity(hostTypeId, hostId, maxAttachments, draft);
            hostCapacityCache.set(hostId, atCap);
        }
        return atCap;
    };

    const resolvedForTip = getResolvedSurfaceNormal();
    const cappedTip = tipDiameterMm !== undefined
        ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, tipDiameterMm)
        : undefined;
    const resolvedTipDiaMm = cappedTip ?? fanBand.tipContactDiameterMm;
    let supersededLeafId: string | null = null;
    if (tipOptions?.tipIndex) {
        const conflict = tipOptions.tipIndex.findConflict(
            resolvedForTip.point,
            resolvedForTip.normal,
            resolvedTipDiaMm * 0.5,
            {
                excludeEntityIds: tipOptions.excludeEntityIds,
                allowColocatedBrace: tipOptions.allowColocatedBrace,
                relaxedProtectedPacking: tipOptions.relaxedProtectedPacking,
            },
        );
        if (conflict) {
            if (tipOptions.allowSupersede !== false && canSupersedeOverhangLeaf(draft, conflict, resolvedForTip.point.z)) {
                supersededLeafId = conflict.entityId!;
            } else {
                return { ok: false as const, reason: 'blocked' as const };
            }
        }
    }
    // 0 = not evaluated, 1 = clear, 2 = blocked. The pool is fixed for this
    // fan call and a pool entry's branch/leaf collision inputs are constant
    // across the primary and fallback tiers, so slot-indexed bytes replace a
    // formatted string key per check (54k checks on a large model).
    const fanCollisionCache = new Uint8Array(pool.length * 2);
    const fanSettings = getSettings();
    const fanBranchCache: HostedBranchCacheContext = {
        settings: fanSettings,
        coneByBodyDia: new Map(),
        hexByShaftDia: new Map(),
    };
    const fanLeafHexByHostDia = new Map<number, string>();

    const tryAttachPool = (
        leafSpanCeilingMm: number,
        allowBranch: boolean,
        recordFailures?: Array<FanLeafRefusal | undefined>,
        replayFailures?: ReadonlyArray<FanLeafRefusal | undefined>,
    ) => {
        let lastBlockedReason: FanLeafRefusal | null = null;
        const recordFailure = (poolIndex: number, reason: FanLeafRefusal): FanLeafRefusal => {
            if (recordFailures && (reason === 'capacity' || reason === 'blocked')) {
                recordFailures[poolIndex] = reason;
            }
            return reason;
        };
        for (let poolIndex = 0; poolIndex < pool.length; poolIndex++) {
            const { sp, dist2, angleDeg, reuseKnotId } = pool[poolIndex];
            const spanMm = Math.sqrt(dist2);
            if (!allowBranch && spanMm > leafSpanCeilingMm) continue;
            const isSecondaryHost = sp.hostTypeId === 'branch' || sp.hostTypeId === 'stick';
            if (isSecondaryHost && spanMm > MAX_LEAF_FALLBACK_SPAN_MM) continue;
            if (replayFailures) {
                // A candidate the primary pass already refused before building
                // (capacity or collision) fails identically here: the draft,
                // tip and host are unchanged on a failed primary pass, and no
                // build id was consumed. Replay its lastBlockedReason update so
                // the fallback's refusal tie-break stays exact.
                const sameAttemptAsPrimary = spanMm <= MAX_LEAF_FALLBACK_SPAN_MM
                    && (spanMm <= MAX_LEAF_SPAN_BEFORE_BRANCH_MM || isSecondaryHost);
                if (sameAttemptAsPrimary) {
                    const recorded = replayFailures[poolIndex];
                    if (recorded === 'capacity' || recorded === 'blocked') {
                        lastBlockedReason = recorded;
                        continue;
                    }
                }
            }
            if (isHostAtCapacityCached(sp.hostTypeId, sp.hostId)) {
                lastBlockedReason = recordFailure(poolIndex, 'capacity');
                continue;
            }
            const resolved = resolvedForTip;
            /**
             * The pre-test asks the question the member will have to answer at build
             * time, and no more. A leaf is one tapered cone from the host to the tip,
             * and a contact cone is allowed to touch the surface it points at (that is
             * what `contactConeCollides` exempts), so testing a bare ray all the way to
             * the tip refused every link onto a flat: the tip sits *on* the surface,
             * and the last stretch of a ray to it is inside the shaft keep-out however
             * steep the link is. Measured on a dense flat in gridless mode: 976
             * consolidation links refused that way, 308 of 438 hosts left bare. A
             * branch, which is a real shaft, still has to reach a point short of the
             * tip, because its own collision test runs after it is built.
             */
            const isBranchAttempt = allowBranch && !isSecondaryHost && spanMm > leafSpanCeilingMm;
            const estBranchShaftLenMm = isBranchAttempt ? Math.max(0.5, spanMm - fanBandTipLenMm) : 0;
            const branchMaxAngleDeg = isBranchAttempt
                ? (explicitUnlimitedRescue
                    ? Math.min(50, maxAngleDeg)
                    : maxStableAngleForSpanDeg(estBranchShaftLenMm, Math.min(50, maxAngleDeg), fanBandShaftDiaMm))
                : 0;
            if (isBranchAttempt && angleDeg > branchMaxAngleDeg) {
                lastBlockedReason = recordFailure(poolIndex, 'angle');
                continue;
            }
            if (isBranchAttempt && (fanBranchCache.tipBlocked || fanBranchCache.allBranchesBlocked)) {
                lastBlockedReason = recordFailure(poolIndex, 'blocked');
                continue;
            }
            const leafSurfaceNormal = !isBranchAttempt && effective.leafCapOrbit && resolved.capAnchor
                ? orbitLeafCapAnchorTowardKnot(resolved.point, sp.pos, resolved.capAnchor)
                : resolved.normal;
            if (mesh) {
                perfMark('fan:tip-collision');
                const toTip = {
                    x: effectiveTarget.x - sp.pos.x,
                    y: effectiveTarget.y - sp.pos.y,
                    z: effectiveTarget.z - sp.pos.z,
                };
                const length = Math.hypot(toTip.x, toTip.y, toTip.z) || 1;
                const inset = Math.min(FAN_LINK_TIP_INSET_MM, length * 0.5);
                const shortOfTip = {
                    x: effectiveTarget.x - (toTip.x / length) * inset,
                    y: effectiveTarget.y - (toTip.y / length) * inset,
                    z: effectiveTarget.z - (toTip.z / length) * inset,
                };
                // Tip target, resolved normal and mesh are fixed for this fan
                // call, and the leaf normal is derived from sp.pos alone, so
                // the host point and test kind are the full collision input.
                const collisionSlot = poolIndex * 2 + (isBranchAttempt ? 0 : 1);
                let blockedState = fanCollisionCache[collisionSlot];
                if (blockedState === 0) {
                    const blocked = isBranchAttempt
                        ? isShaftBlocked(sp.pos, shortOfTip, 0.2, mesh)
                        : contactConeCollides(
                            sp.pos,
                            {
                                pos: effectiveTarget,
                                surfaceNormal: leafSurfaceNormal,
                                normal: leafSurfaceNormal,
                            },
                            mesh,
                        );
                    blockedState = blocked ? 2 : 1;
                    fanCollisionCache[collisionSlot] = blockedState;
                }
                const blocked = blockedState === 2;
                perfMeasure('fan:tip-collision', 'fan:tip-collision');
                if (blocked) {
                    lastBlockedReason = recordFailure(poolIndex, 'blocked');
                    continue;
                }
            }
            const existingReusedKnot = reuseKnotId ? draft.knots[reuseKnotId] : undefined;
            const isReusedKnot = Boolean(existingReusedKnot);
            const parentKnot = existingReusedKnot ?? {
                id: freeKnotId(draft, knotIdPrefix),
                parentShaftId: sp.segmentId ?? sp.hostId,
                t: sp.t,
                pos: sp.pos,
                diameter: sp.diameter + 0.125,
            };

            // Long spans route to branches with real shafts instead of long tapered
            // leaf cones (spindly spikes), for EVERY origin. Overhang fanning used to
            // stay a leaf past this threshold, which is how an 11.6mm cone got built;
            // the leaf's own rule — past ~4.5mm prefer a real branch — does not care
            // which surface the tip touches. Failed branch attempts fall through to
            // deeper samples (and finally to a strict <=5.5mm slim-leaf fallback if
            // no branch shaft fits below the contact cone).
            const crossExcludeMemberId = excludeMemberId ?? supersededLeafId ?? undefined;
            if (isBranchAttempt) {
                try {
                    perfMark('fan:branch-build');
                    let rejectReason: 'blocked' | 'angle' | 'cross' = 'blocked';
                    let checkedPre = false;
                    const maxDepAngle = Math.min(50, maxAngleDeg);
                    const built = buildHostedBranch(
                        {
                            tipPos: { ...resolved.point },
                            tipNormal: { ...resolved.normal },
                            modelId,
                            parentKnot,
                            mesh: mesh ?? undefined,
                            tipContactDiameterMm: cappedTip ?? fanBand.tipContactDiameterMm,
                            tipLengthMm: fanBand.tipLengthMm,
                            tipPenetrationMm: fanBand.tipPenetrationMm,
                            rootsDiameterMm: fanBand.rootDiameterMm,
                        },
                        fanBand.shaftDiameterMm,
                        sp.diameter,
                        (attempt) => Boolean(attempt.supportData.error)
                            || trunkContactConeRejectionKind(attempt.branch.contactCone) !== null
                            || (!fanBranchCache && Boolean(mesh && branchCollidesWithSDF(attempt.branch, mesh))),
                        autoSettings,
                        fanBranchCache,
                        (cand) => {
                            checkedPre = true;
                            const firstJoint = cand.firstJointPos;
                            const depAngleDeg = memberDepartureAngleFromVerticalDeg(parentKnot.pos, firstJoint);
                            const depTooFlatPre = explicitUnlimitedRescue
                                ? depAngleDeg > maxDepAngle
                                : depAngleDeg > maxStableAngleForSpanDeg(
                                    Math.hypot(firstJoint.x - parentKnot.pos.x, firstJoint.y - parentKnot.pos.y, firstJoint.z - parentKnot.pos.z),
                                    maxDepAngle,
                                    fanBandShaftDiaMm,
                                );
                            if (depTooFlatPre) return 'angle';

                            const segRadius = Math.max(0.2, cand.shaftDiameterMm * 0.5);
                            const crossOpts = { excludedObstacleHostIds: excludeHostIds, excludeMemberId: crossExcludeMemberId, marginMm: 0 };
                            if (leafConeCrossesSupports(parentKnot.pos, firstJoint, segRadius, segRadius, draft, sp.hostId, crossOpts)) {
                                return 'cross';
                            }
                            let lastEnd = firstJoint;
                            if (cand.approachJointPos) {
                                if (leafConeCrossesSupports(firstJoint, cand.approachJointPos, segRadius, segRadius, draft, sp.hostId, crossOpts)) {
                                    return 'cross';
                                }
                                lastEnd = cand.approachJointPos;
                            }
                            if (leafConeCrossesSupports(lastEnd, cand.socketPos, segRadius, segRadius, draft, sp.hostId, crossOpts)) {
                                return 'cross';
                            }
                            const conePos = cand.cone.pos;
                            if (Math.hypot(conePos.x - cand.socketPos.x, conePos.y - cand.socketPos.y, conePos.z - cand.socketPos.z) > 1e-3) {
                                const coneProfile = cand.cone.profile;
                                const baseRadiusMm = Math.max(0.18, (coneProfile?.bodyDiameterMm ?? segRadius * 2) * 0.5);
                                const tipRadiusMm = Math.max(0.1, (coneProfile?.contactDiameterMm ?? 0.28) * 0.5);
                                if (leafConeCrossesSupports(cand.socketPos, conePos, baseRadiusMm, tipRadiusMm, draft, sp.hostId, { excludedObstacleHostIds: excludeHostIds, excludeMemberId: crossExcludeMemberId })) {
                                    return 'cross';
                                }
                            }
                            return 'ok';
                        },
                        (r) => {
                            rejectReason = r;
                        },
                    );
                    perfMeasure('fan:branch-build', 'fan:branch-build');
                    if (!built) {
                        lastBlockedReason = recordFailure(poolIndex, rejectReason);
                        continue;
                    }
                    if (!checkedPre) {
                        const depTooFlat = explicitUnlimitedRescue
                            ? branchDepartureAngleDeg(built.branch, parentKnot.pos) > maxDepAngle
                            : branchDepartureShaftExceedsStability(built.branch, parentKnot.pos, maxDepAngle, fanBandShaftDiaMm);
                        if (depTooFlat) {
                            lastBlockedReason = recordFailure(poolIndex, 'angle');
                            continue;
                        }
                        if (branchPathCrossesSupports(
                            built.branch,
                            draft,
                            sp.hostId,
                            excludeHostIds,
                            crossExcludeMemberId,
                            parentKnot.pos,
                        )) {
                            lastBlockedReason = recordFailure(poolIndex, 'cross');
                            continue;
                        }
                    }
                    if (cappedTip !== undefined && built.branch.contactCone) {
                        built.branch.contactCone = applyExplicitTipCapToCone(built.branch.contactCone, cappedTip);
                    }
                    if (tipOptions?.rejectNonLeaf || (tipOptions?.maxAcceptedSpanMm !== undefined && spanMm > tipOptions.maxAcceptedSpanMm)) {
                        const memberTypeId = builtMemberTypeId(built.branch);
                        return {
                            ok: true as const,
                            kind: memberTypeId,
                            draft,
                            hostTypeId: sp.hostTypeId,
                            hostId: sp.hostId,
                            entityId: built.branch.id,
                            distMm: spanMm,
                            angleDeg,
                        };
                    }
                    let next = draft;
                    if (supersededLeafId) {
                        next = removeLeafAndUnusedKnot(next, supersededLeafId);
                    }
                    if (!isReusedKnot || !next.knots[parentKnot.id]) {
                        next = draftAddPrimitive(next, 'knots', parentKnot);
                    }
                    built.branch.origin = origin ?? 'island';
                    const memberTypeId = builtMemberTypeId(built.branch);
                    next = draftAddEntity(next, memberTypeId, built.branch);
                    if (tipOptions?.tipIndex && !tipOptions.deferTipIndexUpdate) {
                        if (supersededLeafId) unregisterEntityTips(tipOptions.tipIndex, supersededLeafId);
                        registerEntityTips(tipOptions.tipIndex, memberTypeId, built.branch, fanBand.tipContactDiameterMm);
                    }
                    return {
                        ok: true as const,
                        kind: memberTypeId,
                        draft: next,
                        hostTypeId: sp.hostTypeId,
                        hostId: sp.hostId,
                        entityId: built.branch.id,
                        distMm: spanMm,
                        angleDeg,
                    };
                } catch {
                    lastBlockedReason = recordFailure(poolIndex, 'build');
                }
                continue;
            }

            // Check support-to-support crossing before allocating or solving the
            // leaf cone when the resolved tip already pins `leaf.contactCone.pos`.
            const rawLeafContactDiaMm = cappedTip ?? fanBand.tipContactDiameterMm;
            const preCheckContactDiaMm = sp.diameter > 0
                ? Math.min(rawLeafContactDiaMm, sp.diameter)
                : rawLeafContactDiaMm;
            perfMark('fan:leaf-cross');
            const preLeafCrosses = leafConeCrossesSupports(
                parentKnot.pos,
                resolved.point,
                Math.max(0.18, sp.diameter * 0.5),
                Math.max(0.1, preCheckContactDiaMm * 0.5),
                draft,
                sp.hostId,
                { excludedObstacleHostIds: excludeHostIds, excludeMemberId: crossExcludeMemberId },
            );
            perfMeasure('fan:leaf-cross', 'fan:leaf-cross');
            if (preLeafCrosses) {
                lastBlockedReason = recordFailure(poolIndex, 'cross');
                continue;
            }

            let leafHex = fanLeafHexByHostDia.get(sp.diameter);
            if (leafHex === undefined) {
                leafHex = encodeSupportSettingsHex(applySizingOverridesToSettings(fanSettings, {
                    tipContactDiameterMm: preCheckContactDiaMm,
                    tipBodyDiameterMm: sp.diameter,
                    tipLengthMm: fanBand.tipLengthMm,
                    tipPenetrationMm: fanBand.tipPenetrationMm,
                }));
                fanLeafHexByHostDia.set(sp.diameter, leafHex);
            }

            let leaf;
            try {
                perfMark('fan:leaf-build');
                const built = buildLeafData({
                    tipPos: { ...resolved.point },
                    surfaceNormal: { ...leafSurfaceNormal },
                    modelId,
                    parentKnot,
                    hostDiameterMm: sp.diameter,
                    tipContactDiameterMm: cappedTip ?? fanBand.tipContactDiameterMm,
                    tipLengthMm: fanBand.tipLengthMm,
                    tipPenetrationMm: fanBand.tipPenetrationMm,
                    mesh: mesh ?? undefined,
                    settings: fanSettings,
                    settingsCodeHex: leafHex,
                    ...(effective.leafCapOrbit && resolved.capAnchor ? { capAnchor: resolved.capAnchor } : {}),
                });
                if (built.supportData.error) {
                    lastBlockedReason = recordFailure(poolIndex, 'build');
                    continue;
                }
                leaf = built.leaf;
                perfMeasure('fan:leaf-build', 'fan:leaf-build');
                if (cappedTip !== undefined) {
                    leaf.contactCone = applyExplicitTipCapToCone(leaf.contactCone, cappedTip)!;
                }
                if (trunkContactConeRejectionKind(leaf.contactCone) !== null) {
                    lastBlockedReason = recordFailure(poolIndex, 'angle');
                    continue;
                }
            } catch {
                perfMeasure('fan:leaf-build', 'fan:leaf-build');
                lastBlockedReason = recordFailure(poolIndex, 'build');
                continue;
            }

            if (tipOptions?.maxAcceptedSpanMm !== undefined && spanMm > tipOptions.maxAcceptedSpanMm) {
                return { ok: false as const, reason: 'noHost' as const };
            }
            if (tipOptions?.validateLeaf && !tipOptions.validateLeaf(leaf, parentKnot)) {
                return { ok: false as const, reason: 'blocked' as const };
            }
            let next = draft;
            if (supersededLeafId) {
                next = removeLeafAndUnusedKnot(next, supersededLeafId);
            }
            if (!isReusedKnot || !next.knots[parentKnot.id]) {
                next = draftAddPrimitive(next, 'knots', parentKnot);
            }
            if (origin) leaf.origin = origin;
            if (mesh && leaf.contactCone) {
                const cone = leaf.contactCone;
                const cn = cone.normal ?? { x: 0, y: 0, z: -1 };
                const csn = cone.surfaceNormal;
                if (
                    cone.pos.x === effectiveTarget.x
                    && cone.pos.y === effectiveTarget.y
                    && cone.pos.z === effectiveTarget.z
                    && cn.x === leafSurfaceNormal.x
                    && cn.y === leafSurfaceNormal.y
                    && cn.z === leafSurfaceNormal.z
                    && csn !== undefined
                    && csn.x === leafSurfaceNormal.x
                    && csn.y === leafSurfaceNormal.y
                    && csn.z === leafSurfaceNormal.z
                ) {
                    seedMeshBlockedResult(
                        leaf,
                        mesh,
                        leafMeshBlockedSignature(parentKnot.pos, { pos: cone.pos, normal: cn, surfaceNormal: csn }, cone.pos),
                        false,
                    );
                }
            }
            const memberTypeId = builtMemberTypeId(leaf);
            next = draftAddEntity(next, memberTypeId, leaf);
            if (tipOptions?.tipIndex && !tipOptions.deferTipIndexUpdate) {
                if (supersededLeafId) unregisterEntityTips(tipOptions.tipIndex, supersededLeafId);
                registerEntityTips(tipOptions.tipIndex, memberTypeId, leaf, fanBand.tipContactDiameterMm);
            }
            return {
                ok: true as const,
                kind: memberTypeId,
                draft: next,
                hostTypeId: sp.hostTypeId,
                hostId: sp.hostId,
                entityId: leaf.id,
                distMm: spanMm,
                angleDeg,
            };
        }
        return { ok: false as const, reason: lastBlockedReason ?? refusal };
    };

    const primaryFailures: Array<FanLeafRefusal | undefined> = new Array(pool.length).fill(undefined);
    const primary = tryAttachPool(MAX_LEAF_SPAN_BEFORE_BRANCH_MM, true, primaryFailures);
    if (primary.ok) return primary;
    // Fallback for the 4.5–5.5 mm transition band where tipLengthMm leaves no
    // legal branch shaft rise (e.g. near-plate contacts): prefer a slim leaf
    // over spawning a redundant standalone trunk. Never exceeds 5.5 mm.
    const fallback = tryAttachPool(MAX_LEAF_FALLBACK_SPAN_MM, false, undefined, primaryFailures);
    if (fallback.ok) return fallback;
    if (
        !primary.ok
        && primary.reason === 'angle'
        && !fallback.ok
        && (fallback.reason === 'cross' || fallback.reason === 'blocked' || fallback.reason === 'capacity')
    ) {
        return fallback;
    }
    return primary;
}

// ---------------------------------------------------------------------------
// Forest Report
// ---------------------------------------------------------------------------
// A structured per-run summary of the placed forest: every support's id, size,
// and sizing reasoning, plus the fan-out groups (host trunk → attached leaves
// and branches). Shown in the Auto Supports panel after a run; the per-entity
// placement log spam is off by default (see setAutoSupportVerboseLogging).

/** The sizing reasoning for one placed support: island area + active band + height factor. */
export function forestSizingNote(entry: ForestLedgerEntry, actualShaftMm: number): string {
    const areaInput = Math.max(entry.areaMm2, 0.01);
    // The placed/sized ratio, including the height and model terms. The old
    // note printed a display-only "height factor" that was not the factor the
    // sizing used, so a 1.61 mm trunk read as "h1.14" and looked unexplained.
    const sized = entry.bandShaftMm > 0 ? actualShaftMm / entry.bandShaftMm : 1;
    return `area ${areaInput.toFixed(2)}mm² · base Ø${entry.bandShaftMm.toFixed(2)} · sized ×${sized.toFixed(2)}` +
        ` → Ø${actualShaftMm.toFixed(2)}mm`;
}

/**
 * Root-merge radius: trunks whose plate roots stand this close are candidates
 * for sharing one host. Kept tight so this is a de-duplication of columns that
 * already touch, not a re-layout.
 */
export const ROOT_MERGE_RADIUS_MM = 3;
/** Mid-air shaft centerline threshold (mm) below which two trunks are merge candidates.
 *  Floored: a surface-close pair may sit wider than this when the shafts are fat. */
export const MID_SHAFT_MERGE_DISTANCE_MM = 1.6;
/** Surface clearance (mm) counted on top of both shaft radii for the mid-shaft test. */
const MID_SHAFT_MERGE_CLEARANCE_MM = 0.5;

function isPosOnWorldLattice(pos: { x: number; y: number }, spacingMm: number): boolean {
    if (!(spacingMm > 0)) return false;
    const gx = Math.round(pos.x / spacingMm) * spacingMm;
    const gy = Math.round(pos.y / spacingMm) * spacingMm;
    return Math.hypot(pos.x - gx, pos.y - gy) <= 0.05;
}

function isAutoGeneratedEntity(draft: SupportState, entityId: string): boolean {
    for (const descriptor of SUPPORT_TYPES) {
        const collection = draft[descriptor.location.key] as unknown as
            | Record<string, { generatedBy?: string }>
            | undefined;
        const entity = collection?.[entityId];
        if (entity) return Boolean(entity.generatedBy);
    }
    return false;
}

function hasToolProvenance(entity: unknown): boolean {
    return typeof entity === 'object' && entity !== null
        && 'generatedBy' in entity
        && typeof entity.generatedBy === 'string'
        && entity.generatedBy.length > 0;
}

export interface MomentRepairTarget {
    entityId: string;
    pos: Vec3;
    direction: { x: number; y: number };
    baselineDot: number;
}

/**
 * Pick a reachable contact target on the deficient side of an unbalanced peel
 * moment. The first-moment residual vector points from the carried centre of
 * pressure toward the required one; the hull extreme along that direction is
 * where an additional support can contribute the most moment.
 */
export function selectMomentRepairTarget(
    tips: ReadonlyArray<{ entityId: string; pos: Vec3 }>,
    residualXNmm: number,
    residualYNmm: number,
    layerZMm: number,
): MomentRepairTarget | null {
    const norm = Math.hypot(residualXNmm, residualYNmm);
    if (!(norm > 1e-6)) return null;
    // residualX = required Σ(y·F) - carried Σ(y·f), residualY likewise for X.
    // A contact at (x,y) adds (y,x) to those moments, so choose the direction
    // (residualY, residualX) normalised.
    const dirX = residualYNmm / norm;
    const dirY = residualXNmm / norm;
    let best: { entityId: string; pos: Vec3; dot: number } | null = null;
    for (const tip of tips) {
        if (tip.pos.z > layerZMm + 0.5) continue;
        const dot = tip.pos.x * dirX + tip.pos.y * dirY;
        if (!best || dot > best.dot) best = { entityId: tip.entityId, pos: tip.pos, dot };
    }
    if (!best) return null;
    return {
        entityId: best.entityId,
        pos: {
            x: best.pos.x,
            y: best.pos.y,
            z: layerZMm > 0 ? layerZMm : best.pos.z,
        },
        direction: { x: dirX, y: dirY },
        baselineDot: best.dot,
    };
}

/**
 * Host ids that carry a hand-authored hosted member, brace, or kickstand.
 * Built once per pass instead of walking every member per host.
 */
function collectManualDependentHostIds(draft: SupportState, modelId?: string): Set<string> {
    const hostIds = new Set<string>();
    const allHostIds = new Set<string>();
    const hostsByShaftId = new Map<string, string[]>();
    const hostsByRootId = new Map<string, string[]>();
    const addShaftHost = (shaftId: string, hostId: string) => {
        const list = hostsByShaftId.get(shaftId);
        if (list) list.push(hostId);
        else hostsByShaftId.set(shaftId, [hostId]);
    };
    for (const { hostId, entity } of collectHostEntities(draft)) {
        allHostIds.add(hostId);
        addShaftHost(hostId, hostId);
        for (const seg of entity.segments ?? []) addShaftHost(seg.id, hostId);
        const rootId = entity.rootId;
        if (rootId !== undefined) {
            const list = hostsByRootId.get(rootId);
            if (list) list.push(hostId);
            else hostsByRootId.set(rootId, [hostId]);
        }
    }
    const markShaft = (shaftId: string | null | undefined) => {
        if (!shaftId) return;
        for (const hostId of hostsByShaftId.get(shaftId) ?? []) hostIds.add(hostId);
    };
    const markKnot = (knotId: string | null | undefined) => {
        if (!knotId) return;
        const knot = draft.knots?.[knotId];
        if (knot) markShaft(knot.parentShaftId);
    };
    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        const collection = draft[collectionKey] as unknown as
            Record<string, Record<string, unknown> & { modelId?: string }> | undefined;
        if (!collection) continue;
        for (const member of Object.values(collection)) {
            if (!member) continue;
            if (modelId !== undefined && member.modelId !== modelId) continue;
            if (hasToolProvenance(member)) continue;
            const knotId = member[knotField];
            if (typeof knotId === 'string') markKnot(knotId);
        }
    }
    for (const brace of Object.values(draft.braces ?? {})) {
        if (!brace || hasToolProvenance(brace)) continue;
        markKnot(brace.startKnotId);
        markKnot(brace.endKnotId);
    }
    for (const kickstand of Object.values(draft.kickstands ?? {})) {
        if (!kickstand || hasToolProvenance(kickstand)) continue;
        markKnot(kickstand.hostKnotId);
        markShaft(kickstand.hostSegmentId);
        const legacyHostId = 'hostId' in kickstand && typeof kickstand.hostId === 'string'
            ? kickstand.hostId
            : undefined;
        if (legacyHostId && allHostIds.has(legacyHostId)) hostIds.add(legacyHostId);
        if (kickstand.rootId !== undefined) {
            for (const hostId of hostsByRootId.get(kickstand.rootId) ?? []) hostIds.add(hostId);
        }
    }
    return hostIds;
}

export interface RootMergeOptions {
    mesh?: THREE.Mesh;
    maxRootDistanceMm?: number;
    maxShaftDistanceMm?: number;
    /** Angle ceiling for the re-fanned members (same rule as placement). */
    maxAngleDeg: number;
    /** Per-host attachment cap (`maxAttachmentsPerTrunk`). */
    maxAttachments: number;
    fanRadiusMm: number;
    gridHostFanRadiusMm: number;
    /** Trunks placed on the density grid fan only up close. */
    gridHostIds: ReadonlySet<string>;
    /** Keep grid pillars from merging when running a lattice scaffold mode. */
    preserveGridColumns?: boolean;
    /** Never dissolve a trunk without a tool provenance tag (hand-placed). */
    preserveManual?: boolean;
    /** Active world-grid spacing when grid mode is enabled, preserving distinct lattice columns. */
    worldGridSpacingMm?: number;
    autoSettings?: Partial<AutoSupportSettings>;
    tipIndex?: PlacedTipSpatialIndex;
}

export interface RootMergeResult {
    draft: SupportState;
    merged: number;
    mergedTrunkIds: string[];
    refusals: Partial<Record<FanLeafRefusal | 'noTips' | 'manualOwned' | 'hostedDependency', number>>;
}

/**
 * Co-located and mid-shaft crossing trunks share existing hosts.
 *
 * The consolidation pass only converts *bare* pillars; two established trunks
 * that both carry members, or whose routed shafts pass within
 * `MID_SHAFT_MERGE_DISTANCE_MM` mid-air, stand side by side and read as one
 * intersecting cluster. For each pair within root or mid-shaft distance, the
 * shorter trunk is dissolved: every contact it served — its own tip and each
 * hosted member's tip — is re-fanned onto the taller survivor (or across nearby
 * clear hosts if the survivor hits capacity/angle gates) using SDF/cone mesh
 * collision checks instead of raw shaft-to-tip rays.
 *
 * Deterministic: pairs sorted by min(rootDist, midShaftDist) then coordinates.
 */
export function mergeNearbyTrunkRoots(
    draftIn: SupportState,
    modelId: string,
    options: RootMergeOptions,
): RootMergeResult {
    const maxRootDistanceMm = options.maxRootDistanceMm ?? ROOT_MERGE_RADIUS_MM;
    const maxShaftDistanceMm = options.maxShaftDistanceMm ?? MID_SHAFT_MERGE_DISTANCE_MM;
    const refusals: RootMergeResult['refusals'] = {};
    const mergedTrunkIds: string[] = [];
    let draft = draftIn;
    const consumed = new Set<string>();

    const tipOf = (entity: { contactCone?: { pos: { x: number; y: number; z: number } } }) => entity.contactCone?.pos;
    const maxShaftDiameterOf = (trunk: { segments: Segment[] }): number =>
        (trunk.segments ?? []).reduce((max, segment) => Math.max(max, segment.diameter ?? 0), 0);

    const trunks = () => Object.values(draft.trunks).filter((trunk) => trunk.modelId === modelId);

    const rootPos = (trunk: { rootId?: string }) => {
        const root = trunk.rootId ? draft.roots[trunk.rootId] : undefined;
        return root ? root.transform.pos : null;
    };

    const trunkSpans = (trunk: { rootId?: string; segments: Segment[]; contactCone?: { pos: { x: number; y: number; z: number } } }) => {
        const spans: Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number } }> = [];
        for (const seg of trunk.segments ?? []) {
            const sp = hostSegmentSpan(draft, trunk, seg);
            if (sp) spans.push(sp);
        }
        return spans;
    };

    interface Pair {
        survivorId: string;
        victimId: string;
        distanceMm: number;
        survivorRoot: { x: number; y: number; z: number };
        victimRoot: { x: number; y: number; z: number };
        survivorTipZ: number;
    }
    const pairs: Pair[] = [];
    const current = trunks();
    // Survivor tie-breaks read each trunk's live attachment count. Counting
    // scans every hosted member, and the pair loop used to do it twice per
    // pair (O(pairs x members)). Cache by host id and invalidate only the
    // survivor after a merge, which is the only tree whose fan changed.
    const attachmentCounts = new Map<string, number>();
    const attachmentCountFor = (trunkId: string): number => {
        const cached = attachmentCounts.get(trunkId);
        if (cached !== undefined) return cached;
        const count = countAttachmentsOnHost('trunk', trunkId, draft);
        attachmentCounts.set(trunkId, count);
        return count;
    };
    const spansByTrunkId = new Map<string, Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number } }>>();
    const boundsByTrunkId = new Map<string, { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }>();
    const maxShaftDiameterById = new Map<string, number>();
    for (const t of current) {
        const spans = trunkSpans(t);
        spansByTrunkId.set(t.id, spans);
        maxShaftDiameterById.set(t.id, maxShaftDiameterOf(t));
        if (spans.length > 0) {
            let minX = Infinity, minY = Infinity, minZ = Infinity;
            let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
            for (const span of spans) {
                for (const p of [span.start, span.end]) {
                    if (p.x < minX) minX = p.x;
                    if (p.x > maxX) maxX = p.x;
                    if (p.y < minY) minY = p.y;
                    if (p.y > maxY) maxY = p.y;
                    if (p.z < minZ) minZ = p.z;
                    if (p.z > maxZ) maxZ = p.z;
                }
            }
            boundsByTrunkId.set(t.id, { minX, minY, minZ, maxX, maxY, maxZ });
        }
    }

    for (let i = 0; i < current.length; i++) {
        const a = current[i];
        if (a.origin === NEAR_PLATE_ORIGIN) continue;
        const ta = tipOf(a);
        const spansA = spansByTrunkId.get(a.id) ?? [];
        for (let j = i + 1; j < current.length; j++) {
            const b = current[j];
            if (b.origin === NEAR_PLATE_ORIGIN) continue;
            // Two grid pillars are independent columns; merging them is the
            // same fan-collapse the gridPoint contract forbids during placement.
            if (options.preserveGridColumns && options.gridHostIds.has(a.id) && options.gridHostIds.has(b.id)) continue;
            if (options.preserveManual && (!a.generatedBy || !b.generatedBy)) {
                refusals.manualOwned = (refusals.manualOwned ?? 0) + 1;
                continue;
            }
            const tb = tipOf(b);
            if (!ta || !tb) continue;
            const ra = rootPos(a);
            const rb = rootPos(b);
            if (!ra || !rb) continue;

            const aOnLattice = Boolean(options.worldGridSpacingMm && isPosOnWorldLattice(ra, options.worldGridSpacingMm));
            const bOnLattice = Boolean(options.worldGridSpacingMm && isPosOnWorldLattice(rb, options.worldGridSpacingMm));
            const distinctWorldLatticePair = aOnLattice
                && bOnLattice
                && gridNodeKeyFromXY(ra.x, ra.y, options.worldGridSpacingMm!) !== gridNodeKeyFromXY(rb.x, rb.y, options.worldGridSpacingMm!);

            const rootDist = Math.hypot(ra.x - rb.x, ra.y - rb.y);
            let minDist = rootDist;
            if (rootDist > maxRootDistanceMm || distinctWorldLatticePair) {
                // The centerline floor assumed thin placement shafts; two
                // post-placement shafts of ~1.7 mm overlap at 1.6 mm and
                // 'almost touch' well past it. Add both radii plus a small
                // surface clearance so a fat near-touching pair is a candidate.
                const radiusA = (maxShaftDiameterById.get(a.id) ?? 0) / 2;
                const radiusB = (maxShaftDiameterById.get(b.id) ?? 0) / 2;
                const physicalOverlapMm = radiusA + radiusB + 0.15;
                const shaftLimitMm = Math.max(
                    maxShaftDistanceMm,
                    radiusA + radiusB + MID_SHAFT_MERGE_CLEARANCE_MM,
                );
                const pairLimitMm = distinctWorldLatticePair ? physicalOverlapMm : shaftLimitMm;
                const boxA = boundsByTrunkId.get(a.id);
                const boxB = boundsByTrunkId.get(b.id);
                if (boxA && boxB) {
                    const dx = Math.max(0, boxA.minX - boxB.maxX, boxB.minX - boxA.maxX);
                    const dy = Math.max(0, boxA.minY - boxB.maxY, boxB.minY - boxA.maxY);
                    const dz = Math.max(0, boxA.minZ - boxB.maxZ, boxB.minZ - boxA.maxZ);
                    if (dx * dx + dy * dy + dz * dz > pairLimitMm * pairLimitMm) continue;
                }
                const spansB = spansByTrunkId.get(b.id) ?? [];
                let bestShaftSq = Infinity;
                for (const sa of spansA) {
                    for (const sb of spansB) {
                        const d2 = segmentDistanceSq(sa.start, sa.end, sb.start, sb.end);
                        if (d2 < bestShaftSq) bestShaftSq = d2;
                    }
                }
                if (distinctWorldLatticePair) {
                    if (bestShaftSq > physicalOverlapMm * physicalOverlapMm) continue;
                } else if (bestShaftSq > shaftLimitMm * shaftLimitMm) continue;
                minDist = Math.sqrt(bestShaftSq);
            }
            // Prefer standing world-lattice columns over off-lattice fallback trunks,
            // then taller tip, more attachments, and deterministic coordinate ties.
            const aCount = attachmentCountFor(a.id);
            const bCount = attachmentCountFor(b.id);
            const aWins = aOnLattice !== bOnLattice
                ? aOnLattice
                : ta.z !== tb.z
                    ? ta.z > tb.z
                    : aCount !== bCount
                        ? aCount > bCount
                        : ra.x !== rb.x
                            ? ra.x < rb.x
                            : ra.y !== rb.y
                                ? ra.y < rb.y
                                : ta.x !== tb.x
                                    ? ta.x < tb.x
                                    : ta.y !== tb.y
                                        ? ta.y < tb.y
                                        : a.id < b.id;
            pairs.push(aWins
                ? { survivorId: a.id, victimId: b.id, distanceMm: minDist, survivorRoot: ra, victimRoot: rb, survivorTipZ: ta.z }
                : { survivorId: b.id, victimId: a.id, distanceMm: minDist, survivorRoot: rb, victimRoot: ra, survivorTipZ: tb.z });
        }
    }
    pairs.sort((x, y) => x.distanceMm - y.distanceMm
        || x.survivorRoot.x - y.survivorRoot.x
        || x.survivorRoot.y - y.survivorRoot.y
        || x.victimRoot.x - y.victimRoot.x
        || x.victimRoot.y - y.victimRoot.y
        || y.survivorTipZ - x.survivorTipZ
        || x.survivorId.localeCompare(y.survivorId));

    // Pre-index knots and hosted members per draft version so rejected merge
    // pairs (typically 80%+) avoid rescanning every knot/leaf/branch in draft.
    type RootMergeGraphIndex = {
        knotsByShaft: Map<string, string[]>;
        membersByKnot: Map<string, Array<{
            id: string;
            typeId: SupportTypeId;
            origin?: SupportOrigin;
            segments?: Segment[];
            tip?: { x: number; y: number; z: number };
            tipDiameterMm?: number;
        }>>;
        bracedKnotIds: Set<string>;
        kickstandKnotIds: Set<string>;
        kickstandShaftIds: Set<string>;
        kickstandRootIds: Set<string>;
    };
    const buildRootMergeIndex = (state: SupportState): RootMergeGraphIndex => {
        const knotsByShaft = new Map<string, string[]>();
        for (const knot of Object.values(state.knots)) {
            const list = knotsByShaft.get(knot.parentShaftId);
            if (list) list.push(knot.id);
            else knotsByShaft.set(knot.parentShaftId, [knot.id]);
        }
        const membersByKnot = new Map<string, Array<{
            id: string;
            typeId: SupportTypeId;
            origin?: SupportOrigin;
            segments?: Segment[];
            tip?: { x: number; y: number; z: number };
            tipDiameterMm?: number;
        }>>();
        for (const memberType of SHAFT_HOSTED_MEMBER_TYPES) {
            const collection = state[memberType.collectionKey] as unknown as
                | Record<string, { id: string; modelId?: string; origin?: SupportOrigin; segments?: Segment[]; contactCone?: { pos: { x: number; y: number; z: number }; profile?: { maxContactDiameterMm?: number } } }>
                | undefined;
            for (const member of Object.values(collection ?? {})) {
                if (member.modelId !== modelId) continue;
                const knotId = (member as unknown as Record<string, string | undefined>)[memberType.knotField];
                if (!knotId) continue;
                const entry = {
                    id: member.id,
                    typeId: memberType.typeId as SupportTypeId,
                    origin: member.origin,
                    segments: member.segments,
                    tip: member.contactCone?.pos,
                    tipDiameterMm: member.contactCone?.profile?.maxContactDiameterMm,
                };
                const list = membersByKnot.get(knotId);
                if (list) list.push(entry);
                else membersByKnot.set(knotId, [entry]);
            }
        }
        const bracedKnotIds = new Set<string>();
        for (const brace of Object.values(state.braces ?? {})) {
            if (brace.modelId === undefined || brace.modelId === modelId) {
                bracedKnotIds.add(brace.startKnotId);
                bracedKnotIds.add(brace.endKnotId);
            }
        }
        const kickstandKnotIds = new Set<string>();
        const kickstandShaftIds = new Set<string>();
        const kickstandRootIds = new Set<string>();
        for (const ks of Object.values(state.kickstands ?? {})) {
            if (ks.modelId === undefined || ks.modelId === modelId) {
                if (ks.hostKnotId) kickstandKnotIds.add(ks.hostKnotId);
                if (ks.hostSegmentId) kickstandShaftIds.add(ks.hostSegmentId);
                if (ks.rootId) kickstandRootIds.add(ks.rootId);
            }
        }
        return { knotsByShaft, membersByKnot, bracedKnotIds, kickstandKnotIds, kickstandShaftIds, kickstandRootIds };
    };
    let mergeIndex: RootMergeGraphIndex | null = pairs.length > 0 ? buildRootMergeIndex(draft) : null;
    let mergeIndexVersion = draftVersion(draft);
    const preExistingKnotIds = new Set<string>(Object.keys(draft.knots));

    if (options.mesh && pairs.length >= 2) {
        const seenVictimIds = new Set<string>();
        const prefetchTips: Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> = [];
        const prefetchIndex = mergeIndex ?? buildRootMergeIndex(draft);
        const pushConeTip = (cone: { pos: Vec3; surfaceNormal?: Vec3; normal?: Vec3; profile?: { maxContactDiameterMm?: number; contactDiameterMm?: number } } | undefined): void => {
            if (!cone?.pos) return;
            prefetchTips.push({
                tipPos: cone.pos,
                tipNormal: cone.surfaceNormal ?? cone.normal ?? { x: 0, y: 0, z: -1 },
                tipDiameterMm: cone.profile?.maxContactDiameterMm ?? cone.profile?.contactDiameterMm,
            });
        };
        for (const pair of pairs) {
            if (seenVictimIds.has(pair.victimId)) continue;
            seenVictimIds.add(pair.victimId);
            const victim = draft.trunks[pair.victimId];
            if (!victim) continue;
            pushConeTip(victim.contactCone);
            // Owned hosted members are fanned in the merge loop too; prefetch
            // their cones alongside the victim's own tip.
            const seenShafts = new Set<string>([victim.id, ...victim.segments.map((segment) => segment.id)]);
            const pendingShafts = [...seenShafts];
            const seenKnots = new Set<string>();
            const seenMembers = new Set<string>();
            for (let cursor = 0; cursor < pendingShafts.length; cursor++) {
                const knotIds = prefetchIndex.knotsByShaft.get(pendingShafts[cursor]);
                if (!knotIds) continue;
                for (const kid of knotIds) {
                    if (seenKnots.has(kid)) continue;
                    seenKnots.add(kid);
                    const hosted = prefetchIndex.membersByKnot.get(kid);
                    if (!hosted) continue;
                    for (const member of hosted) {
                        if (seenMembers.has(member.id)) continue;
                        seenMembers.add(member.id);
                        if (member.tip) {
                            prefetchTips.push({
                                tipPos: member.tip,
                                tipNormal: { x: 0, y: 0, z: -1 },
                                tipDiameterMm: member.tipDiameterMm,
                            });
                        }
                        if (member.typeId === 'branch') {
                            for (const shaftId of [member.id, ...(member.segments ?? []).map((segment) => segment.id)]) {
                                if (!seenShafts.has(shaftId)) {
                                    seenShafts.add(shaftId);
                                    pendingShafts.push(shaftId);
                                }
                            }
                        }
                    }
                }
            }
        }
        prefetchBranchConesForTips(options.mesh, options.autoSettings ?? {}, prefetchTips, {
            resolveForFan: true,
            hostDiametersMm: hostShaftDiametersFor(draft),
        });
    }

    for (const pair of pairs) {
        if (consumed.has(pair.survivorId) || consumed.has(pair.victimId)) continue;
        const survivor = draft.trunks[pair.survivorId];
        const victim = draft.trunks[pair.victimId];
        if (!survivor || !victim) continue;
        if (!mergeIndex || mergeIndexVersion !== draftVersion(draft)) {
            mergeIndex = buildRootMergeIndex(draft);
            mergeIndexVersion = draftVersion(draft);
        }

        const victimSegmentIds = new Set(victim.segments.map((segment) => segment.id));
        victimSegmentIds.add(victim.id);
        const pendingShafts: string[] = [...victimSegmentIds];
        const victimKnotIds = new Set<string>();
        const ownedMemberSet = new Set<string>();
        const ownedMembers: Array<{ id: string; typeId: SupportTypeId }> = [];
        const contacts: Array<{ tip: { x: number; y: number; z: number }; origin?: SupportOrigin; tipDiameterMm?: number }> = [];

        // Propagate to fixpoint via indexed shaft→knot→member edges.
        let shaftCursor = 0;
        while (shaftCursor < pendingShafts.length) {
            const shaftId = pendingShafts[shaftCursor++];
            const knotIds = mergeIndex.knotsByShaft.get(shaftId);
            if (!knotIds) continue;
            for (const kid of knotIds) {
                if (victimKnotIds.has(kid)) continue;
                victimKnotIds.add(kid);
                const hosted = mergeIndex.membersByKnot.get(kid);
                if (!hosted) continue;
                for (const member of hosted) {
                    if (ownedMemberSet.has(member.id)) continue;
                    ownedMemberSet.add(member.id);
                    ownedMembers.push({ id: member.id, typeId: member.typeId });
                    if (member.tip) {
                        contacts.push({ tip: member.tip, origin: member.origin, tipDiameterMm: member.tipDiameterMm });
                    }
                    if (member.typeId === 'branch') {
                        if (!victimSegmentIds.has(member.id)) {
                            victimSegmentIds.add(member.id);
                            pendingShafts.push(member.id);
                        }
                        for (const seg of member.segments ?? []) {
                            if (!victimSegmentIds.has(seg.id)) {
                                victimSegmentIds.add(seg.id);
                                pendingShafts.push(seg.id);
                            }
                        }
                    }
                }
            }
        }
        const victimKnots = Array.from(victimKnotIds, (kid) => draft.knots[kid]).filter((k): k is NonNullable<typeof k> => Boolean(k));
        let hasHostedDependency = Boolean(victim.rootId && mergeIndex.kickstandRootIds.has(victim.rootId));
        if (!hasHostedDependency) {
            for (const kid of victimKnotIds) {
                if (mergeIndex.bracedKnotIds.has(kid) || mergeIndex.kickstandKnotIds.has(kid)) {
                    hasHostedDependency = true;
                    break;
                }
            }
        }
        if (!hasHostedDependency) {
            for (const sid of victimSegmentIds) {
                if (mergeIndex.kickstandShaftIds.has(sid)) {
                    hasHostedDependency = true;
                    break;
                }
            }
        }
        if (hasHostedDependency) {
            refusals.hostedDependency = (refusals.hostedDependency ?? 0) + 1;
            continue;
        }
        const ownTip = tipOf(victim);
        if (ownTip) {
            contacts.unshift({
                tip: ownTip,
                origin: victim.origin,
                tipDiameterMm: victim.contactCone?.profile?.maxContactDiameterMm,
            });
        }
        if (contacts.length === 0) {
            refusals.noTips = (refusals.noTips ?? 0) + 1;
            continue;
        }
        contacts.sort((x, y) => y.tip.z - x.tip.z || x.tip.x - y.tip.x || x.tip.y - y.tip.y);

        const anchorTip = contacts[0].tip;
        let maxContactSpreadMm = 0;
        for (let ci = 1; ci < contacts.length; ci++) {
            const cDist = Math.hypot(contacts[ci].tip.x - anchorTip.x, contacts[ci].tip.y - anchorTip.y);
            if (cDist > maxContactSpreadMm) maxContactSpreadMm = cDist;
        }
        const mergeQueryRadiusMm = Math.max(options.fanRadiusMm, MAX_LEAF_SPAN_BEFORE_BRANCH_MM) + maxContactSpreadMm + 0.5;
        const allModelTrunkSamples = collectHostFanShaftPointsNear(
            draft,
            modelId,
            anchorTip,
            mergeQueryRadiusMm,
        ).filter(
            (sample) => sample.hostTypeId === 'trunk' && sample.hostId !== pair.victimId && !consumed.has(sample.hostId),
        );
        const survivorPool = allModelTrunkSamples.filter((sample) => sample.hostId === pair.survivorId);
        const excluded = new Set<string>([pair.victimId, ...victimSegmentIds, ...ownedMembers.map((m) => m.id)]);
        for (const m of ownedMembers) {
            if (m.typeId === 'branch') {
                for (const s of draft.branches?.[m.id]?.segments ?? []) excluded.add(s.id);
            }
        }
        const leafMergeRadiusMm = Math.min(options.fanRadiusMm, MAX_LEAF_SPAN_BEFORE_BRANCH_MM);
        const allModelHostIds = new Set<string>();
        for (const sample of allModelTrunkSamples) allModelHostIds.add(sample.hostId);
        const initialExhaustedHostIds = new Set<string>();
        if (options.maxAttachments > 0) {
            for (const hostId of allModelHostIds) {
                if (isHostAtAttachmentCapacity('trunk', hostId, options.maxAttachments, draft)) {
                    initialExhaustedHostIds.add(hostId);
                }
            }
        }
        // Failed (contactIdx, hostId) pairs for 'steepest' tier that cannot succeed
        // in Pass 2 (geometry/angle/mesh rejection or identical draft state).
        const failedSteepPairs = new Set<string>();
        const hasEligibleHost = (poolToUse: FanShaftPoint[], excludedCandidates?: ReadonlySet<string>): boolean => {
            if (!excludedCandidates || excludedCandidates.size === 0) return poolToUse.length > 0;
            for (const s of poolToUse) {
                if (!excludedCandidates.has(s.hostId)) return true;
            }
            return false;
        };
        const tryMergeAttach = (
            currentDraft: SupportState,
            targetContact: { tip: { x: number; y: number; z: number }; origin?: SupportOrigin; tipDiameterMm?: number },
            poolToUse: FanShaftPoint[],
            reachMm: number,
            order: FanHostOrder,
            excludedCandidates?: ReadonlySet<string>,
        ): ReturnType<typeof fanLeafToHost> => {
            if (!hasEligibleHost(poolToUse, excludedCandidates)) {
                return { ok: false, reason: initialExhaustedHostIds.size > 0 ? 'capacity' : 'noHost' };
            }
            const tipOpts = options.tipIndex
                ? {
                    tipIndex: options.tipIndex,
                    excludeEntityIds: excluded,
                    ...(excludedCandidates && excludedCandidates.size > 0 ? { excludeCandidateHostIds: excludedCandidates } : {}),
                    deferTipIndexUpdate: true,
                    allowSupersede: false,
                }
                : (excludedCandidates && excludedCandidates.size > 0
                    ? { excludeCandidateHostIds: excludedCandidates }
                    : undefined);
            return fanLeafToHost(
                targetContact.tip,
                modelId,
                poolToUse,
                options.gridHostIds,
                'rm',
                reachMm,
                reachMm,
                options.maxAngleDeg,
                options.maxAttachments,
                currentDraft,
                options.mesh,
                targetContact.origin,
                order,
                order === 'nearest' ? reachMm : undefined,
                excluded,
                options.autoSettings,
                targetContact.tipDiameterMm,
                undefined,
                tipOpts,
            );
        };
        const recordSteepFailure = (
            contactIdx: number,
            poolToUse: FanShaftPoint[],
            reason: FanLeafRefusal,
            noPriorCreated: boolean,
            excludedCandidates?: ReadonlySet<string>,
        ): void => {
            if (!noPriorCreated && (reason === 'cross' || reason === 'capacity')) return;
            for (const s of poolToUse) {
                if (!excludedCandidates?.has(s.hostId)) {
                    failedSteepPairs.add(`${contactIdx}:${s.hostId}`);
                }
            }
        };
        const runPairMergePass = (allowNearestLeafTier: boolean): {
            attempt: SupportState;
            refused: FanLeafRefusal | null;
            created: Array<{ entityId: string; kind: SupportTypeId; knotId?: string }>;
            usedNearest: boolean;
        } => {
            let passAttempt = draft;
            let passRefused: FanLeafRefusal | null = null;
            const passCreated: Array<{ entityId: string; kind: SupportTypeId; knotId?: string }> = [];
            let usedNearest = false;
            const passExhaustedHostIds = new Set<string>(initialExhaustedHostIds);
            for (let contactIdx = 0; contactIdx < contacts.length; contactIdx++) {
                const contact = contacts[contactIdx];
                const noPriorCreated = passCreated.length === 0;
                const buildSteepExcludes = (extraHostId?: string): Set<string> => {
                    const set = new Set<string>(passExhaustedHostIds);
                    if (extraHostId) set.add(extraHostId);
                    for (const hostId of allModelHostIds) {
                        if (failedSteepPairs.has(`${contactIdx}:${hostId}`)) set.add(hostId);
                    }
                    return set;
                };
                // Try primary survivor with <= 4.5 mm 'nearest' first (when allowed), falling
                // back to full 'steepest' branch reach, then overflow onto clear neighbors.
                let result: ReturnType<typeof fanLeafToHost>;
                if (allowNearestLeafTier) {
                    const nearPrimary = tryMergeAttach(
                        passAttempt, contact, survivorPool, leafMergeRadiusMm, 'nearest', passExhaustedHostIds,
                    );
                    if (nearPrimary.ok) {
                        result = nearPrimary;
                        usedNearest = true;
                    } else if (options.fanRadiusMm > leafMergeRadiusMm) {
                        const steepSurvExcl = buildSteepExcludes();
                        result = tryMergeAttach(
                            passAttempt, contact, survivorPool, options.fanRadiusMm, 'steepest', steepSurvExcl,
                        );
                        if (!result.ok) {
                            recordSteepFailure(contactIdx, survivorPool, result.reason, noPriorCreated, steepSurvExcl);
                        }
                    } else {
                        result = nearPrimary;
                    }
                    if (!result.ok && allModelTrunkSamples.length > survivorPool.length) {
                        // Survivor already failed nearPrimary (and steepSurvivor if applicable):
                        // exclude pair.survivorId from overlapping allModelTrunkSamples tiers.
                        const nearAllExcl = new Set<string>(passExhaustedHostIds);
                        nearAllExcl.add(pair.survivorId);
                        const nearAll = tryMergeAttach(
                            passAttempt, contact, allModelTrunkSamples, leafMergeRadiusMm, 'nearest', nearAllExcl,
                        );
                        if (nearAll.ok) {
                            result = nearAll;
                            usedNearest = true;
                        } else if (options.fanRadiusMm > leafMergeRadiusMm) {
                            const steepAllExcl = buildSteepExcludes(pair.survivorId);
                            const steepAll = tryMergeAttach(
                                passAttempt, contact, allModelTrunkSamples, options.fanRadiusMm, 'steepest', steepAllExcl,
                            );
                            if (steepAll.ok) {
                                result = steepAll;
                            } else {
                                recordSteepFailure(contactIdx, allModelTrunkSamples, steepAll.reason, noPriorCreated, steepAllExcl);
                            }
                        }
                    }
                } else {
                    const steepSurvExcl = buildSteepExcludes();
                    result = tryMergeAttach(
                        passAttempt, contact, survivorPool, options.fanRadiusMm, 'steepest', steepSurvExcl,
                    );
                    if (!result.ok) {
                        recordSteepFailure(contactIdx, survivorPool, result.reason, noPriorCreated, steepSurvExcl);
                    }
                    if (!result.ok && allModelTrunkSamples.length > survivorPool.length) {
                        const steepAllExcl = buildSteepExcludes(pair.survivorId);
                        const steepAll = tryMergeAttach(
                            passAttempt, contact, allModelTrunkSamples, options.fanRadiusMm, 'steepest', steepAllExcl,
                        );
                        if (steepAll.ok) {
                            result = steepAll;
                        } else {
                            recordSteepFailure(contactIdx, allModelTrunkSamples, steepAll.reason, noPriorCreated, steepAllExcl);
                        }
                    }
                }
                if (!result.ok) {
                    passRefused = result.reason;
                    break;
                }
                const descriptor = getSupportTypeDescriptor(result.kind);
                const knotField = descriptor.edges.find((edge) => edge.to === 'knots')?.field ?? 'parentKnotId';
                const entity = (result.draft[descriptor.location.key] as unknown as
                    | Record<string, Record<string, unknown> | undefined>
                    | undefined)?.[result.entityId];
                const knotId = typeof entity?.[knotField] === 'string' ? (entity[knotField] as string) : undefined;
                passCreated.push({ entityId: result.entityId, kind: result.kind, knotId });
                passAttempt = result.draft;
                if (
                    options.maxAttachments > 0
                    && isHostAtAttachmentCapacity(result.hostTypeId, result.hostId, options.maxAttachments, passAttempt)
                ) {
                    passExhaustedHostIds.add(result.hostId);
                }
            }
            if (!passRefused && options.mesh) {
                // Validate built members with contactConeCollides / branchCollidesWithSDF
                // rather than raw isShaftBlocked-to-tip (which falsely flagged the tip surface).
                for (const member of passCreated) {
                    const branch = passAttempt.branches?.[member.entityId];
                    if (branch) {
                        if (branchCollidesWithSDF(branch, options.mesh)) {
                            passRefused = 'blocked';
                            break;
                        }
                        continue;
                    }
                    const leaf = passAttempt.leaves?.[member.entityId];
                    const cone = leaf?.contactCone;
                    const knot = leaf?.parentKnotId ? passAttempt.knots[leaf.parentKnotId] : undefined;
                    if (!cone?.pos || !knot) continue;
                    if (contactConeCollides(
                        knot.pos,
                        { ...cone, normal: cone.normal ?? { x: 0, y: 0, z: -1 } },
                        options.mesh,
                    )) {
                        passRefused = 'blocked';
                        break;
                    }
                }
            }
            return { attempt: passAttempt, refused: passRefused, created: passCreated, usedNearest };
        };
        const rollbackCreated = (
            targetDraft: SupportState,
            items: Array<{ entityId: string; kind: SupportTypeId; knotId?: string }>,
        ): SupportState => {
            let nextDraft = targetDraft;
            for (const item of items) {
                nextDraft = draftRemoveEntity(nextDraft, item.kind, item.entityId);
                if (item.knotId && !preExistingKnotIds.has(item.knotId) && !isKnotReferencedInDraft(nextDraft, item.knotId)) {
                    nextDraft = draftRemovePrimitive(nextDraft, 'knots', item.knotId);
                }
            }
            return nextDraft;
        };
        let passOutcome = runPairMergePass(true);
        if (passOutcome.refused && contacts.length > 1 && passOutcome.usedNearest) {
            draft = rollbackCreated(passOutcome.attempt, passOutcome.created);
            passOutcome = runPairMergePass(false);
        }
        const { attempt, refused, created } = passOutcome;
        if (refused) {
            draft = rollbackCreated(attempt, created);
            // Additions were rolled back, so the index still describes this draft.
            mergeIndexVersion = draftVersion(draft);
            refusals[refused] = (refusals[refused] ?? 0) + 1;
            continue;
        }

        let next = attempt;
        for (const member of ownedMembers) {
            next = draftRemoveEntity(next, member.typeId, member.id);
        }
        for (const knot of victimKnots) {
            next = draftRemovePrimitive(next, 'knots', knot.id);
        }
        next = draftRemoveEntity(next, 'trunk', pair.victimId);
        const rootStillUsed = Object.values(next.trunks).some((trunk) => trunk.rootId === victim.rootId)
            || Object.values(next.kickstands ?? {}).some((kickstand) => kickstand.rootId === victim.rootId);
        if (!rootStillUsed && victim.rootId) {
            next = draftRemovePrimitive(next, 'roots', victim.rootId);
        }

        if (options.tipIndex) {
            const fallbackTipDia = activeSizingBand(options.autoSettings).tipContactDiameterMm;
            unregisterEntityTips(options.tipIndex, pair.victimId);
            for (const member of ownedMembers) {
                unregisterEntityTips(options.tipIndex, member.id);
            }
            for (const item of created) {
                const createdEntity = supportEntityById(next, item.kind, item.entityId);
                if (createdEntity) {
                    registerEntityTips(options.tipIndex, item.kind, createdEntity, fallbackTipDia);
                }
            }
        }

        for (const knot of victimKnots) preExistingKnotIds.delete(knot.id);
        for (const item of created) {
            if (item.knotId) preExistingKnotIds.add(item.knotId);
        }
        draft = next;
        consumed.add(pair.victimId);
        mergedTrunkIds.push(pair.victimId);
    }

    return { draft, merged: mergedTrunkIds.length, mergedTrunkIds, refusals };
}

export function forestReportSnapshotSummary(
    draft: SupportState,
    modelId?: string,
): Pick<ForestReport, 'modelId' | 'tipCount' | 'hostCount' | 'stumpCount' | 'leafCount' | 'branchCount' | 'stickCount' | 'twigCount'> {
    const countCollection = (collection: Record<string, { modelId?: string }> | undefined): number => {
        if (!collection) return 0;
        return modelId === undefined
            ? Object.keys(collection).length
            : Object.values(collection).filter((e) => e.modelId === modelId).length;
    };
    return {
        ...(modelId !== undefined ? { modelId } : {}),
        tipCount: collectSupportTips(draft, modelId).length,
        hostCount: collectHostEntities(draft).filter(({ entity }) => modelId === undefined || entity.modelId === modelId).length,
        stumpCount: countCollection(draft.stumps),
        leafCount: countCollection(draft.leaves),
        branchCount: countCollection(draft.branches),
        stickCount: countCollection(draft.sticks),
        twigCount: countCollection(draft.twigs),
    };
}

export function buildForestReport(draft: SupportState, ledger: ForestLedgerEntry[], modelId?: string): ForestReport {
    const displayByEntity = new Map<string, string>();
    const entryByEntity = new Map<string, ForestLedgerEntry>();
    for (const entry of ledger) {
        displayByEntity.set(entry.entityId, entry.displayId);
        entryByEntity.set(entry.entityId, entry);
    }

    const memberById = new Map<string, { id: string; kind: ShaftHostedMemberTypeId; spanMm: number; angleDeg: number; diameterMm: number }>();
    const membersByHost = new Map<string, ForestTree['members']>();

    const hostEntities = collectHostEntities(draft)
        .filter(({ entity }) => modelId === undefined || entity.modelId === modelId);

    // Knots reference their host SEGMENT (or the entity directly for legacy
    // data) — normalize to the host id for grouping, across every host type.
    const hostIdByShaftId = new Map<string, string>();
    for (const { hostId, entity } of hostEntities) {
        hostIdByShaftId.set(hostId, hostId);
        for (const seg of entity.segments) hostIdByShaftId.set(seg.id, hostId);
    }

    const pushMember = (
        entityId: string,
        kind: ShaftHostedMemberTypeId,
        hostShaftId: string,
        tipPos: { x: number; y: number; z: number } | undefined,
        knotPos: { x: number; y: number; z: number } | undefined,
        diameterMm: number,
    ) => {
        const memberHostId = hostIdByShaftId.get(hostShaftId) ?? hostShaftId;
        const hDist = knotPos && tipPos ? Math.hypot(tipPos.x - knotPos.x, tipPos.y - knotPos.y) : 0;
        const vDist = knotPos && tipPos ? tipPos.z - knotPos.z : 0;
        const spanMm = knotPos && tipPos
            ? Math.hypot(tipPos.x - knotPos.x, tipPos.y - knotPos.y, tipPos.z - knotPos.z)
            : 0;
        const angleDeg = vDist > 0.01 ? (Math.atan2(hDist, vDist) * 180) / Math.PI : 90;
        const member = { id: displayByEntity.get(entityId) ?? entityId.slice(0, 8), kind, spanMm, angleDeg, diameterMm };
        memberById.set(entityId, member);
        const list = membersByHost.get(memberHostId);
        if (list) list.push(member);
        else membersByHost.set(memberHostId, [member]);
    };

    // Registry walk order, which the member list depends on: a host's leaves
    // come before its branches, as they did when this named the two collections.
    for (const { typeId, knotField, collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const descriptor = getSupportTypeDescriptor(typeId);
        for (const member of Object.values(hostedMemberEntities(draft, collectionKey))) {
            if (modelId !== undefined && member.modelId !== modelId) continue;
            const knotId = memberKnotId(member, knotField);
            const knot = knotId ? draft.knots[knotId] : undefined;
            if (!knot) continue;
            pushMember(
                member.id,
                typeId,
                knot.parentShaftId,
                member.contactCone?.pos,
                knot.pos,
                memberDiameterOf(descriptor, member as unknown as Record<string, unknown>),
            );
        }
    }

    const trees: ForestTree[] = [];
    const bareHosts: ForestReport['bareHosts'] = [];

    for (const { hostId, entity } of hostEntities) {
        const shaftMm = entity.segments[0]?.diameter ?? 0;
        const entry = entryByEntity.get(hostId);
        const members = membersByHost.get(hostId);
        if (members && members.length > 0) {
            trees.push({
                hostId: displayByEntity.get(hostId) ?? hostId.slice(0, 8),
                hostZ: entity.contactCone?.pos?.z ?? 0,
                shaftDiameterMm: shaftMm,
                sizingNote: entry ? forestSizingNote(entry, shaftMm) : '',
                members,
            });
        } else {
            bareHosts.push({
                id: displayByEntity.get(hostId) ?? hostId.slice(0, 8),
                z: entity.contactCone?.pos?.z ?? 0,
                shaftDiameterMm: shaftMm,
                sizingNote: entry ? forestSizingNote(entry, shaftMm) : '',
            });
        }
    }

    trees.sort((a, b) => b.members.length - a.members.length);
    bareHosts.sort((a, b) => a.z - b.z);

    return {
        ...forestReportSnapshotSummary(draft, modelId),
        trees,
        bareHosts,
    };
}

/** Plain-text rendering of the forest report (copy-to-clipboard format). */
export function forestReportToText(report: ForestReport, autoSettings?: Partial<AutoSupportSettings>): string {
    const lines: string[] = [];
    // The report describes hosts as a set, so the word comes from the declared
    // host types: spelling "Trunks" here would be a type name in a second place.
    const hostLabel = GRID_HOST_TYPES.map((descriptor) => descriptor.label).join('/');
    lines.push('FOREST REPORT');
    lines.push('─────────────');
    const s = report.scan;
    if (s) {
        lines.push('SCAN');
        lines.push(`  ${s.islands} islands ` +
            `(voxel ${s.bySource.voxel} · minima ${s.bySource.minima} · intersection ${s.bySource.intersection} · overhang ${s.bySource.overhang}) ` +
            `→ ${s.candidates} candidates · ${s.overhangRegions} overhang regions · ` +
            `coverage ${s.coveragePercent.toFixed(0)}% of ${s.totalAreaMm2.toFixed(0)}mm² ` +
            `(target ${s.coverageTargetPercent ?? 95}%, ${s.belowTargetIslands ?? 0} below target, ${s.uncoveredIslands} uncovered) · ${s.rejected} rejected`);
        // Justification: what scan means
        lines.push(`  → ${s.candidates} candidates after dedup/filter from ${s.islands} islands (fixed-density ring + grid infill)`);
        if (s.dedupedAway || s.alreadySupported) {
            lines.push(
                `  → dropped: ${s.dedupedAway ?? 0} dedup, ${s.alreadySupported ?? 0} already supported ` +
                `(a support within 3mm of the contact — including one BELOW it)`);
        }
        const rejectEntries = Object.entries(s.rejectionReasons ?? {}).filter(([, v]) => v > 0);
        if (rejectEntries.length > 0) {
            lines.push(`  → rejected as: ${rejectEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
        }
        if (report.sliceVerification) {
            const sv = report.sliceVerification;
            const remaining = sv.verified ? `${sv.unresolvedCount} remaining` : 'not verified';
            const planes = sv.layerHeightMm !== undefined && sv.pxMm !== undefined
                ? ` · lh ${sv.layerHeightMm.toFixed(2)}mm / px ${sv.pxMm.toFixed(3)}mm`
                    + (sv.approximateSampling ? ' approximate' : '')
                : '';
            lines.push(`  → slice verify: ${sv.passes} pass(es) · ${sv.closedCount} residual closed · ${remaining}${planes}`);
        }
        lines.push('');
    }
    if (report.staleAfterSliceClosure) {
        lines.push('  → planner metrics above (coverage, stress, force budget) predate the slice-closure additions');
        lines.push('');
    }
    if (report.starts && report.starts.count > 0) {
        lines.push('STARTS');
        lines.push(`  Starts: ${report.starts.count} (${report.starts.underSupported} under-supported)`);
        for (const row of report.starts.rows) {
            lines.push(
                `    ${row.id} ${row.areaMm2.toFixed(2)}mm² · ${row.contacts}/${row.minContacts} contacts · ` +
                `cov ${row.coveragePct.toFixed(1)}% · Z${row.zMm.toFixed(1)}` +
                `${row.pancakeRisk ? ' — PANCAKE RISK' : ''}`);
        }
        lines.push('');
    }
    if (report.orphans && report.orphans.length > 0) {
        lines.push('ORPHANS CULLED');
        // Group by reason with justification
        const byReason = new Map<string, typeof report.orphans>();
        for (const o of report.orphans) {
            const list = byReason.get(o.reason);
            if (list) list.push(o);
            else byReason.set(o.reason, [o]);
        }
        const reasonHelp: Record<string, string> = {
            hostBlocked: 'shaft pierces mesh (vertical pillar would print through model)',
            blocked: 'knot→tip ray hits mesh (leaf/branch would go through model)',
            missingHost: 'host segment has no joints (single-segment anchor with no top joint)',
            missingSegment: 'knot points to trunkId not segmentId (legacy, rehost failed)',
            missingKnot: 'parent knot not in draft (deleted host)',
            drift: 'knot drifted >0.5mm from host shaft (split offset)',
            cross: 'leaf/branch crosses another shaft after thickening (kept but flagged)',
        };
        for (const [reason, list] of byReason) {
            const help = reasonHelp[reason] ?? '';
            lines.push(`  ${list.length}× ${reason}${help ? ` — ${help}` : ''}`);
        }
        for (const o of report.orphans) {
            lines.push(`    ${o.id} (${o.kind}) ${o.reason}${o.hostId ? ` @${o.hostId.slice(0, 8)}` : ''}${o.knotId ? ` knot ${o.knotId.slice(0, 8)}` : ''}${o.detail ? ` — ${o.detail}` : ''}`);
        }
        lines.push('');
    }
    if (report.diagnostics) {
        const d = report.diagnostics;
        lines.push('PLACEMENT DIAGNOSTICS');
        lines.push(`  ${hostLabel} by kind: grid ${d.hostsByKind.gridInfill} (ring + infill), gap-fill ${d.hostsByKind.coverageFill}, standalone ${d.hostsByKind.standalone} (sub-threshold overhang, no host)`);
        lines.push(`  Candidates by source: voxel ${d.candidatesBySource.voxel} · minima ${d.candidatesBySource.minima} · intersection ${d.candidatesBySource.intersection} · overhang ${d.candidatesBySource.overhang} · stabilization ${d.candidatesBySource.stabilization} · reinforcement ${d.candidatesBySource.reinforcement}`);
        const fanEntries = Object.entries(d.fanRefusals).filter(([, v]) => v);
        const mergeEntries = Object.entries(d.mergeRefusals).filter(([, v]) => v);
        if (fanEntries.length > 0 || mergeEntries.length > 0) {
            const fanStr = fanEntries.length > 0 ? fanEntries.map(([k, v]) => `${k}=${v}`).join(', ') : 'none';
            const mergeStr = mergeEntries.length > 0 ? mergeEntries.map(([k, v]) => `${k}=${v}`).join(', ') : 'none';
            const fanMaxDeg = autoSettings?.leafFanMaxAngleDeg ?? getSettings().autoSupport?.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG;
            lines.push(`  Fan refusals: ${fanStr} (noHost=too far in plan >5mm/2.5mm grid, angle=>${Math.min(fanMaxDeg, memberMaxAngleFromVerticalDeg())}° too flat, sameZ|cross|blocked|capacity=host full)`);
            const conEntries = Object.entries(d.consolidationRefusals ?? {}).filter(([, v]) => v);
            if (conEntries.length > 0) {
                const conStr = conEntries.map(([k, v]) => `${k}=${v}`).join(', ');
                lines.push(`  Consolidation refusals: ${conStr} (sameZ=surface too flat for side-leaves — chunking needs ≥0.4 mm neighbour height rise)`);
            }
            lines.push(`  Merge refusals: ${mergeStr} (noHost=no host within 4mm, rejected=host at capacity or collision)`);
            if (d.trunkErrorRetries) {
                lines.push(`  Trunk-error retry: ${d.trunkErrorRetries.rescued}/${d.trunkErrorRetries.attempted} rescued as wide fans (pillar occluded, contact kept)`);
            }
            if (d.rootMerges) {
                const rmEntries = Object.entries(d.rootMerges.refusals).filter(([, v]) => v);
                const rmStr = rmEntries.length > 0 ? rmEntries.map(([k, v]) => `${k}=${v}`).join(', ') : 'none';
                lines.push(`  Root merges: ${d.rootMerges.merged} co-located trunk(s) dissolved into a shared host` +
                    (d.rootMerges.merged > 0 || rmEntries.length > 0 ? ` (refusals: ${rmStr})` : ''));
                if (d.rootMerges.nativeTimings) {
                    const t = d.rootMerges.nativeTimings;
                    lines.push(`  Root merge native: pairs=${t.pairs} · discover=${t.discoverMs}ms · prefetch=${t.prefetchMs}ms · loop=${t.loopMs}ms (pool=${t.poolMs}ms · pass=${t.passMs}ms · dissolve=${t.dissolveMs}ms) · collision ${t.collisionHits}/${t.collisionQueries} hits · total=${t.totalMs}ms`);
                }
            }
        } else {
            lines.push(`  Fan/Merge refusals: none (all fanned or standalone)`);
        }
        if ((d.gridFallbacks ?? 0) > 0) {
            lines.push(`  Grid fallbacks: ${d.gridFallbacks} — the lattice could not serve these tips, so they were placed without it`);
        }
        if (d.overhangSummary && d.overhangSummary.length > 0) {
            lines.push(`  Overhang regions (${d.overhangSummary.length}):`);
            for (const o of d.overhangSummary) {
                const standoff = o.standoffMm !== undefined ? ` · standoff ${o.standoffMm.toFixed(2)}mm` : '';
                lines.push(`    ${o.id} ${o.areaMm2.toFixed(2)}mm² ${o.angleDeg.toFixed(0)}° Z${o.zMm.toFixed(1)} [${o.status}${standoff}]`);
            }
        }
        if (d.tractionOptimization) {
            const tr = d.tractionOptimization;
            lines.push(
                `  Traction Voronoi: ${tr.representativeLayers} representative layers `
                + `(peak ${tr.peakCrossSectionMm2.toFixed(0)}mm²) · +${tr.added} added, −${tr.pruned} pruned`,
            );
        }
        if (report.loadBudget) {
            const budget = report.loadBudget;
            lines.push(
                `  Load budget (after standalone cull): demand ${budget.totalDemandMm2.toFixed(0)}mm² vs capacity `
                + `${budget.totalCapacityMm2.toFixed(0)}mm² — would add ${budget.wouldAdd}, could cull ${budget.wouldCull} `
                + `(deficit on ${budget.islandsInDeficit} islands, surplus on ${budget.islandsInSurplus})`,
            );
            if (budget.worst) {
                lines.push(
                    `    worst deficit: ${budget.worst.islandId} ${budget.worst.deficitMm2.toFixed(1)}mm² `
                    + `(demand ${budget.worst.demandMm2.toFixed(1)}, capacity ${budget.worst.capacityMm2.toFixed(1)})`,
                );
            }
        }
        if (d.cavityFallbacks && d.cavityFallbacks.length > 0) {
            lines.push(`  Cavity fallbacks: ${d.cavityFallbacks.length} — trunk could not reach the plate (bridged model-to-model)`);
            for (const fb of d.cavityFallbacks.slice(0, 20)) {
                const fanNote = fb.fanRefusal ? ` fan:${fb.fanRefusal}` : ' fan:—';
                lines.push(`    ${fb.id} (${fb.kind}) @ (${fb.tip.x.toFixed(1)}, ${fb.tip.y.toFixed(1)}, Z${fb.tip.z.toFixed(1)})${fanNote}`);
            }
        }
        lines.push('');
    }
    if (report.frameStress) {
        const fs = report.frameStress;
        const modeTag = fs.solverMode === 'frame3d' ? '3D frame' : 'rigid-body';
        lines.push('FRAME STRESS (SUPPORT GRAPH)');
        lines.push(
            `  Graph: ${fs.nodeCount} nodes (${fs.rootCount} roots, ${fs.tipCount} tips) · `
            + `${fs.memberCount} beams (${fs.braceCount} braces) [${modeTag}]`,
        );
        lines.push(
            `  Critical layers (${fs.layersEvaluated}): peak ${fs.peakLayerPeelForceN.toFixed(2)}N @ Z=${fs.peakLayerZMm.toFixed(1)}mm · `
            + `tip util max ${fs.maxTipUtilizationPct.toFixed(0)}% (${fs.overloadedTips} overloaded) · `
            + `${describeMemberEvaluation(fs)} · `
            + `max defl ${fs.maxTipDeflectionMm.toFixed(3)}mm`
            + ((fs.reinforcedCount ?? 0) > 0 ? ` · reinforced ${fs.reinforcedCount}` : ''),
        );
        if (!fs.peelMomentsBalanced) {
            lines.push(
                `  Peel moments: UNBALANCED — residual ${fs.maxPeelMomentResidualNmm.toFixed(2)}N·mm at Z${fs.worstPeelMomentResidualZMm.toFixed(1)}mm`,
            );
        }
        const warmSpots = fs.hotspots.filter((h) => h.utilizationPct >= 75);
        for (const h of warmSpots) {
            const stressInfo = h.peakStressMpa !== undefined
                ? ` ${h.peakStressMpa.toFixed(1)}MPa`
                : (h.tipLoadN !== undefined ? ` ${h.tipLoadN.toFixed(2)}N` : '');
            lines.push(
                `    ${h.kind} ${h.entityKind} ${h.entityId.slice(0, 8)} `
                + `${h.utilizationPct.toFixed(0)}%${stressInfo} @ (${h.pos.x.toFixed(1)}, ${h.pos.y.toFixed(1)}, Z${h.pos.z.toFixed(1)}) [layer Z${h.layerZMm.toFixed(1)}]`,
            );
        }
        lines.push('');
    }
    if (report.speed) {
        const speed = report.speed;
        const phaseLabels: Array<[keyof typeof speed.phasesMs, string]> = [
            ['candidates', 'candidates'],
            ['dedup', 'dedup'],
            ['supportFilter', 'support-filter'],
            ['placement', 'placement'],
            ['consolidation', 'consolidation'],
            ['gapFill', 'gap-fill'],
            ['analytics', 'analytics'],
            ['fanning', 'fanning'],
            ['surfaceCoverage', 'surface-coverage'],
            ['resize', 'resize'],
            ['report', 'report'],
            ['bracing', 'bracing'],
            ['verification', 'verification'],
        ];
        const phases = phaseLabels
            .filter(([key]) => speed.phasesMs[key] !== undefined)
            .map(([key, label]) => `${label} ${(speed.phasesMs[key] ?? 0).toFixed(0)}ms`)
            .join(' · ');
        lines.push('SPEED (diagnostic; not part of support geometry)');
        lines.push(
            `  wall ${speed.wallMs.toFixed(0)}ms`
            + (speed.plannerTotalMs !== undefined ? ` · planner ${speed.plannerTotalMs.toFixed(0)}ms` : '')
            + (speed.verificationMs !== undefined ? ` · verification ${speed.verificationMs.toFixed(0)}ms` : ''),
        );
        if (speed.verification) {
            const v = speed.verification;
            if (v.cacheHit) {
                lines.push('  verification split: cache hit — reused verified plan');
            } else {
            lines.push(
                `  verification split: scans ${v.scans} · scan ${v.scanMs.toFixed(0)}ms`
                + ` (soup ${(v.soupMs ?? 0).toFixed(0)} · upload ${(v.uploadMs ?? 0).toFixed(0)}`
                + (v.uploadBytes !== undefined
                    ? `/${v.uploadCount ?? 0}×${(v.uploadBytes / 1024 / 1024).toFixed(2)}MB`
                    : '')
                + ` · native ${(v.nativeScanMs ?? 0).toFixed(0)} · drop ${(v.dropMs ?? 0).toFixed(0)})`
                + ` · closure ${v.closures} · ${v.closeMs.toFixed(0)}ms`
                + (v.closureFanMs !== undefined
                    ? ` (normal ${(v.closureNormalMs ?? 0).toFixed(0)} · pool ${(v.closurePoolMs ?? 0).toFixed(0)}`
                        + ` · fan ${v.closureFanMs.toFixed(0)} · place ${(v.closurePlaceMs ?? 0).toFixed(0)}`
                        + ` · bridge ${(v.closureBridgeMs ?? 0).toFixed(0)})`
                    : ''),
            );
            if (v.nativeDetails && v.nativeDetails.length > 0) {
                lines.push(
                    `  verify native detail: ${v.nativeDetails
                        .map((d, idx) =>
                            `s${idx + 1}${d.patch ? '(patch)' : ''}[dirty ${d.dirtyLayers}/${d.layers} hit=${d.modelOnlyHit ? 1 : 0} · `
                            + `mdl ${d.modelMasksMs.toFixed(0)} · rast ${d.supportRasterMs.toFixed(0)} · `
                            + `mrg ${d.mergeMs.toFixed(0)} · drt ${d.dirtyMs.toFixed(0)} · `
                            + `rsc ${d.rescanMs.toFixed(0)} · trk ${d.trackerMs.toFixed(0)} · fin ${d.finishMs.toFixed(0)}ms]`,
                        )
                        .join(' | ')}`,
                );
            }
            }
        }
        if (phases) lines.push(`  phases: ${phases}`);
        if (speed.detail && speed.detail.length > 0) {
            lines.push(
                `  detail: ${speed.detail
                    .map((entry) => `${entry.label} ${entry.durationMs.toFixed(0)}ms/${entry.calls}x`)
                    .join(' · ')}`,
            );
        }
        const native = speed.native;
        lines.push(
            `  native: precompute ${native.precomputeCacheHit === true ? 'cache hit' : native.precomputeCacheHit === false ? 'built' : 'not used'}`
            + (native.nativePrecomputeBuildMs !== undefined ? ` (${native.nativePrecomputeBuildMs.toFixed(0)}ms)` : '')
            + ` · SDF grid ${native.sdfGridInstalled ? 'installed' : native.sdfGridPrecomputed ? 'available' : 'fallback'}`
            + ` · column maps ${native.columnMapsInstalled}/${native.columnMapsPrecomputed ?? native.columnMapsInstalled}`
            + (native.columnMapHits !== undefined
                ? ` (hits ${native.columnMapHits}, misses ${native.columnMapMisses ?? 0})`
                : '')
            + ` · frame CG native ${native.frameNativeCalls} / JS fallback ${native.frameJsFallbacks}`
            + ` (${native.frameNativeSolveMs.toFixed(1)}ms native)`
            + (native.coverageNativeCalls || native.coverageJsFallbacks
                ? ` · coverage native ${native.coverageNativeCalls ?? 0} (batch ${native.coverageNativeBatchCalls ?? 0} · single ${native.coverageNativeSingleCalls ?? 0}) / JS fallback ${native.coverageJsFallbacks ?? 0} (${(native.coverageNativeMs ?? 0).toFixed(1)}ms native)`
                : ''),
        );
        const meshes = speed.meshes;
        lines.push(
            `  meshes: scan(session) upload/reuse ${meshes.islandScanUploads}/${meshes.islandScanReuses}`
            + ` · precompute upload/reuse ${meshes.precomputeUploads}/${meshes.precomputeReuses}`
            + ` · verify model upload/reuse ${meshes.verificationUploads}/${meshes.verificationReuses}`
            + ` · verify support uploads ${meshes.verificationSupportUploads}`,
        );
        lines.push('');
    }
    lines.push(`${report.hostCount} ${hostLabel.toLowerCase()} · ${report.leafCount} leaves · ${report.branchCount} branches · ` +
        `${report.bareHosts.length} bare ${hostLabel.toLowerCase()}`);
    if (report.trees.length > 0) {
        lines.push('');
        lines.push('FAN-OUT GROUPS');
        {
            const fanMaxDeg = autoSettings?.leafFanMaxAngleDeg ?? getSettings().autoSupport?.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG;
            const cap = autoSettings?.maxAttachmentsPerTrunk ?? getSettings().autoSupport?.maxAttachmentsPerTrunk ?? 12;
            const isLattice = (autoSettings?.structureStyle ?? getSettings().autoSupport?.structureStyle) === 'lattice';
            const maxFromVertical = memberMaxAngleFromVerticalDeg(isLattice);
            const effectiveFan = Math.min(fanMaxDeg, maxFromVertical);
            const effectiveLink = Math.min(fanMaxDeg, maxFromVertical);
            const riseClause = isLattice
                ? `Every member must rise ≥${90 - maxFromVertical}° above horizontal (grid.minBranchAngleDeg), so placement `
                : `Every member must rise ≥${90 - maxFromVertical}° above horizontal (photopolymer self-support floor), so placement `;
            lines.push(
                `  (host trunk → its leaves/branches. ${riseClause}fans ≤${effectiveFan}° from vertical within 5mm ` +
                `(2.5mm for grid hosts) and chunk-consolidation links ≤${effectiveLink}° within ` +
                `${CONSOLIDATION_FAN_RADIUS_MM}mm; cap ${cap} members per host. ` +
                `each member's own Ø (a branch's widest segment, a leaf's cone body) follows its span/angle; ` +
                `spans/angles are post-resize knot→tip — drift can make a link read shallower than its placement gate)`);
        }
        for (const tree of report.trees) {
            const members = tree.members
                .map((m) => `${m.id}(${typeWord(m.kind).charAt(0)} ${m.spanMm.toFixed(1)}mm/${m.angleDeg.toFixed(0)}° Ø${m.diameterMm.toFixed(2)})`)
                .join(' ');
            lines.push(`  ${tree.hostId} @ Z=${tree.hostZ.toFixed(1)}mm Ø${tree.shaftDiameterMm.toFixed(2)}mm ` +
                (tree.sizingNote ? `[${tree.sizingNote}] ` : '') +
                `→ ${tree.members.length}: ${members}`);
        }
    }
    if (report.bareHosts.length > 0) {
        lines.push('');
        lines.push(`STANDALONE ${hostLabel.toUpperCase()}`);
        lines.push(`  (no host within fan radius — 1:1 pillar; grid-/fill- = region ring + infill, v/m = standalone voxel/minima)`);
        for (const host of report.bareHosts) {
            const id = host.id;
            let why = '';
            if (id.startsWith('grid-') || id.startsWith('fill-')) why = ' — region ring + grid infill';
            else if (id.startsWith('v') || id.startsWith('m')) why = ' — standalone voxel/minima (below threshold or consolidated)';
            lines.push(`  ${host.id} @ Z=${host.z.toFixed(1)}mm Ø${host.shaftDiameterMm.toFixed(2)}mm ` +
                (host.sizingNote ? `[${host.sizingNote}]` : '') + why);
        }
    }
    return lines.join('\n');
}

/** Progress the pipeline reports while it runs; see `computeAutoSupportPlan`. */
export type AutoPlaceProgressCallback = (progress: AutoPlaceProgress) => void;

export function isExemptFromSteepWallCull(
    island: Pick<DetectedIsland, 'source' | 'class' | 'isDetached' | 'interior'>,
): boolean {
    return island.source === 'overhang'
        || island.source === 'minima'
        || island.class === 'intersection'
        || Boolean(island.isDetached)
        || Boolean(island.interior);
}

/** The trunk a stress action belongs to: the entity itself when it is a trunk,
 *  otherwise walking up to 4 parent-knot hops (`leaf -> branch -> ... -> trunk`). */
function owningTrunkId(draft: SupportState, entityId: string): string | undefined {
    let currentId: string | undefined = entityId;
    for (let hop = 0; hop < 4 && currentId; hop++) {
        if (draft.trunks[currentId]) return currentId;
        const knotId: string | undefined = draft.branches[currentId]?.parentKnotId ?? draft.leaves[currentId]?.parentKnotId;
        const knot: SupportState['knots'][string] | undefined = knotId ? draft.knots[knotId] : undefined;
        if (!knot) return undefined;
        const ownerTrunk = Object.values(draft.trunks).find((trunk) =>
            trunk.segments.some((seg) => seg.id === knot.parentShaftId));
        if (ownerTrunk) return ownerTrunk.id;
        const ownerBranch: Branch | undefined = Object.values(draft.branches).find((branch) =>
            branch.segments.some((seg) => seg.id === knot.parentShaftId));
        currentId = ownerBranch?.id;
    }
    return undefined;
}

/**
 * Buttress a trunk to the build plate with a Kickstand at 30-45° from
 * vertical when no neighbouring shaft is in brace reach. This is the structural
 * answer for a lonely tall spire: the closed loop prefers it to a fatter pole,
 * and the kickstand is an existing support type (same builder as placement).
 *
 * Returns the draft unchanged when the trunk already carries a kickstand, has
 * no segment left below its contact canopy, or no candidate root/column clears
 * the shape and mesh gates.
 */
export function buttressTrunkWithKickstand(
    draftIn: SupportState,
    modelId: string,
    trunkId: string,
    atZMm: number,
    mesh?: THREE.Mesh,
    options?: { allowAdditional?: boolean },
): { draft: SupportState; added: boolean } {
    const trunk = draftIn.trunks[trunkId];
    if (!trunk || trunk.modelId !== modelId) return { draft: draftIn, added: false };
    const segmentIds = new Set(trunk.segments.map((seg) => seg.id));
    const existingKickstands = Object.values(draftIn.kickstands ?? {})
        .filter((ks) => segmentIds.has(ks.hostSegmentId)).length;
    // One plate buttress is the normal answer; a second (opposite azimuth) is
    // the capped-shaft strut fallback. Never more than two.
    if (existingKickstands >= 2 || (existingKickstands >= 1 && !options?.allowAdditional)) {
        return { draft: draftIn, added: false };
    }

    const plateZ = trunk.rootId ? (draftIn.roots[trunk.rootId]?.transform.pos.z ?? 0) : 0;
    let host: { segment: Segment; start: Vec3; end: Vec3; z: number } | null = null;
    for (const segment of trunk.segments) {
        const span = hostSegmentSpan(draftIn, trunk, segment);
        if (!span) continue;
        const lo = Math.min(span.start.z, span.end.z) + 0.25;
        const hi = Math.max(span.start.z, span.end.z) - BRACE_CANOPY_KEEP_OUT_MM;
        if (hi <= lo) continue;
        const z = Math.min(hi, Math.max(lo, atZMm));
        if (!host || z > host.z) host = { segment, start: span.start, end: span.end, z };
    }
    if (!host || host.z - plateZ < 3) return { draft: draftIn, added: false };

    const dz = host.end.z - host.start.z;
    if (Math.abs(dz) < 0.5) return { draft: draftIn, added: false };
    const t = Math.min(1, Math.max(0, (host.z - host.start.z) / dz));
    const hostPos = {
        x: host.start.x + (host.end.x - host.start.x) * t,
        y: host.start.y + (host.end.y - host.start.y) * t,
        z: host.start.z + dz * t,
    };

    // 30-45° from vertical: lateral run ~0.7-1.0 × rise. Try a few distances
    // and all eight azimuths; the builder's own shape/clearance gate decides.
    const rise = hostPos.z - plateZ;
    const baseRun = Math.min(6, Math.max(2.5, rise * 0.7));
    const rootPositions = Object.values(draftIn.roots);
    for (const scale of [1, 0.75, 1.3]) {
        const run = baseRun * scale;
        for (let k = 0; k < 8; k++) {
            const angle = (k * Math.PI) / 4;
            const rootPos = { x: hostPos.x + Math.cos(angle) * run, y: hostPos.y + Math.sin(angle) * run, z: plateZ };
            if (rootPositions.some((r) =>
                Math.hypot(r.transform.pos.x - rootPos.x, r.transform.pos.y - rootPos.y) < 1.5)) continue;

            const seed = `stress-ks-${trunkId}-${Math.round(hostPos.z * 10)}-${Math.round(run * 10)}-${k}`;
            if (draftIn.roots[`${seed}-root`] || draftIn.knots[`${seed}-host-knot`] || draftIn.kickstands[`${seed}-kickstand`]) continue;
            const build = buildKickstandData({
                modelId,
                rootPos,
                host: {
                    segmentId: host.segment.id,
                    supportKind: 'trunk',
                    t,
                    pos: hostPos,
                    diameterMm: host.segment.diameter ?? 1,
                },
                collisionMesh: mesh,
                // The buttress's overall lean is set by `run` (~35°); the
                // builder's last terminal leg is shallower than that, so the
                // per-segment gate keeps the manual-placement ceiling (80°).
                maxShaftAngleDeg: 80,
                idSeed: seed,
            });
            if (build.error) continue;
            let next = draftIn;
            next = draftAddPrimitive(next, 'roots', build.root);
            next = draftAddPrimitive(next, 'knots', build.hostKnot);
            next = draftAddEntity(next, 'kickstand', build.kickstand);
            return { draft: next, added: true };
        }
    }
    return { draft: draftIn, added: false };
}

function isPosInsideSlenderEnvelope(
    pos: Vec3,
    branch: SubVolumeBranch,
    marginMm: number,
): boolean {
    if (pos.z < branch.zBirthMm - 0.4 || pos.z > branch.zMergeMm + 0.4) return false;
    const slices = branch.slices;
    let best = slices[0];
    let bestDz = best ? Math.abs(best.zMm - pos.z) : Infinity;
    for (let i = 1; i < slices.length; i++) {
        const s = slices[i]!;
        const dz = Math.abs(s.zMm - pos.z);
        if (dz < bestDz) {
            bestDz = dz;
            best = s;
        }
    }
    const cx = best ? best.cXy[0] : branch.cBirthXy[0];
    const cy = best ? best.cXy[1] : branch.cBirthXy[1];
    const [wx, wy] = best ? best.weakAxisXy : branch.weakAxisXy;
    const wLen = Math.hypot(wx, wy) || 1;
    const nx = wx / wLen;
    const ny = wy / wLen;
    const tx = -ny;
    const ty = nx;
    const halfMajor = best ? best.halfMajorMm : branch.widthMajorMm * 0.5;
    const halfMinor = best ? best.halfMinorMm : branch.thicknessMinorMm * 0.5;
    const dx = pos.x - cx;
    const dy = pos.y - cy;
    return Math.abs(dx * nx + dy * ny) <= halfMinor + marginMm &&
        Math.abs(dx * tx + dy * ty) <= halfMajor + marginMm;
}

function placeSlenderStabilizerRungs(params: {
    resolvedMesh: THREE.Mesh;
    modelId: string;
    branches: readonly SubVolumeBranch[];
    draft: SupportState;
    tipIndex: PlacedTipSpatialIndex;
    gridHostIds: ReadonlySet<string>;
    autoSettings: AutoSupportSettings;
    modelCtx: ModelSizingContext | undefined;
    gridEnabled: boolean | undefined;
    cavityTester: CavityTester | undefined;
    effectiveEdgeSafeguards: boolean;
    stickVsTwigCutoffMm: number;
    bulkTensileMpa: number;
    placed: Record<SupportTypeId, number>;
    presets: { detail: number; structure: number; anchor: number };
    forestLedger: ForestLedgerEntry[];
    spikeTwigEntityIds: Set<string>;
}): SupportState {
    const {
        resolvedMesh,
        modelId,
        branches,
        tipIndex,
        gridHostIds,
        autoSettings,
        modelCtx,
        gridEnabled,
        cavityTester,
        effectiveEdgeSafeguards,
        stickVsTwigCutoffMm,
        bulkTensileMpa,
        placed,
        presets,
        forestLedger,
        spikeTwigEntityIds,
    } = params;
    let { draft } = params;
    if (branches.length === 0) return draft;

    const existingTips = collectSupportTips(
        draft,
        modelId,
        spikeTwigEntityIds.size > 0 ? { excludeEntityIds: spikeTwigEntityIds } : undefined,
    );

    const sdf = getOrCreateCollisionSdf(resolvedMesh) ?? undefined;
    const band = activeSizingBand(autoSettings);
    const tipDiaMm = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, band.tipContactDiameterMm);
    const radiusMm = (tipDiaMm * 0.9) * 0.5;
    const fanRadiusMm = Math.max(MIN_LEAF_FAN_RADIUS_MM, autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM);
    const maxAngleDeg = Math.min(
        50,
        Math.max(
            autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
            memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
        ),
    );
    const liveGrid = getSettings().grid;
    const synthGridConfig = gridEnabled
        ? { enabled: true, spacingMm: liveGrid?.spacingMm ?? 2.0 }
        : undefined;

    const isRenderedBridgeShaftSteepEnough = (
        seg: Segment | undefined,
        minDzMm: number,
        maxAngleFromVertDeg: number,
    ): boolean => {
        if (!seg?.bottomJoint || !seg?.topJoint) return false;
        const dz = seg.topJoint.pos.z - seg.bottomJoint.pos.z;
        if (dz < minDzMm) return false;
        const dxy = Math.hypot(
            seg.topJoint.pos.x - seg.bottomJoint.pos.x,
            seg.topJoint.pos.y - seg.bottomJoint.pos.y,
        );
        return (Math.atan2(dxy, dz) * 180) / Math.PI <= maxAngleFromVertDeg;
    };

    const eligibleBranchIds = new Set<string>();
    for (const br of branches) {
        if (br.thicknessMinorMm < 2.0 || computeSlenderCantileverQuota(br, branches, undefined, { bulkTensileMpa }).eligible) {
            eligibleBranchIds.add(br.id);
        }
    }

    const isProtectedSlenderTarget = (pos: Vec3, sourceBranchId: string): boolean => {
        for (const br of branches) {
            if (br.id !== sourceBranchId && !eligibleBranchIds.has(br.id)) continue;
            if (isPosInsideSlenderEnvelope(pos, br, 0.35)) return true;
        }
        return false;
    };

    const isOutwardContact = (pos: Vec3, normal: Vec3): boolean =>
        !sdf || isSurfaceContactValid(sdf, pos, normal);

    const canAcceptCone = (cone: ContactCone | undefined): boolean => {
        if (!cone) return false;
        const n = cone.surfaceNormal ?? cone.normal;
        if (!isOutwardContact(cone.pos, n)) return false;
        if (isContactConeFrustumClearOnMesh(cone, resolvedMesh) === false) return false;
        return true;
    };

    const isThinSheetWall = (pos: Vec3): boolean =>
        branches.some(
            (br) =>
                isSheetCrossSection(br.widthMajorMm, br.thicknessMinorMm) &&
                br.thicknessMinorMm < 1.2 &&
                isPosInsideSlenderEnvelope(pos, br, 0.35),
        );

    const stampThinWallCapDisk = (disk: ContactDisk): ContactDisk => {
        const rawPen = computeThinWallMaxSafePenetrationMm(resolvedMesh, disk.pos, disk.surfaceNormal, 1.2);
        if (typeof rawPen !== 'number') return disk;
        const wallThicknessMm = rawPen / 0.45;
        const capMm = Math.max(0.04, 0.28 * wallThicknessMm);
        const prevCap = disk.profile.maxSafePenetrationMm;
        const nextCap = typeof prevCap === 'number' ? Math.min(prevCap, capMm) : capMm;
        return {
            ...disk,
            profile: {
                ...disk.profile,
                maxSafePenetrationMm: nextCap,
            },
        };
    };

    const stampThinWallCapCone = (cone: ContactCone): ContactCone => {
        const normal = cone.surfaceNormal ?? cone.normal;
        const rawPen = computeThinWallMaxSafePenetrationMm(resolvedMesh, cone.pos, normal, 1.2);
        if (typeof rawPen !== 'number') return cone;
        const wallThicknessMm = rawPen / 0.45;
        const capMm = Math.max(0.04, 0.28 * wallThicknessMm);
        const prevCap = cone.profile.maxSafePenetrationMm;
        const nextCap = typeof prevCap === 'number' ? Math.min(prevCap, capMm) : capMm;
        return {
            ...cone,
            profile: {
                ...cone.profile,
                maxSafePenetrationMm: nextCap,
            },
        };
    };

    const clampSteepConeBody = (cone: ContactCone): ContactCone => {
        const maxBody = maxConeBodyDiameterForContact({
            coneAxis: cone.normal,
            socketPos: getFinalSocketPosition(cone),
            tipPos: cone.pos,
        });
        if (!Number.isFinite(maxBody)) return cone;
        const cap = Math.max(cone.profile.contactDiameterMm, maxBody - 0.01);
        if (cap < cone.profile.bodyDiameterMm) {
            return {
                ...cone,
                profile: {
                    ...cone.profile,
                    bodyDiameterMm: cap,
                },
            };
        }
        return cone;
    };

    const excludedStickIds = new Set<string>();
    const syncExcludedStickIds = (): void => {
        for (const [sid, st] of Object.entries(draft.sticks ?? {})) {
            if (st.modelId !== modelId || excludedStickIds.has(sid)) continue;
            if (isProtectedSlenderTarget(st.contactConeA.pos, '')) {
                excludedStickIds.add(sid);
            }
        }
    };
    let lastStickCount = Object.keys(draft.sticks ?? {}).length;
    syncExcludedStickIds();
    const collectSlenderPoolNear = (nearPos: Vec3): FanShaftPoint[] => {
        const curStickCount = Object.keys(draft.sticks ?? {}).length;
        if (curStickCount !== lastStickCount) {
            lastStickCount = curStickCount;
            syncExcludedStickIds();
        }
        return [
            ...collectTrunkAndBranchFanShaftPointsNear(draft, modelId, nearPos, fanRadiusMm),
            ...collectStickFanShaftPoints(draft, modelId, nearPos, fanRadiusMm, excludedStickIds),
        ];
    };

    const scenicRaycaster = new THREE.Raycaster();
    const scenicNormalMat = new THREE.Matrix3().getNormalMatrix(resolvedMesh.matrixWorld);
    const scenicOrigin = new THREE.Vector3();
    const scenicDir = new THREE.Vector3();
    const scenicHitNormal = new THREE.Vector3();

    let idx = 0;

    visitCausalSlenderStabilizerRungs(
        resolvedMesh,
        branches,
        existingTips,
        (rung) => {
            const rungIdx = idx++;
            const displayId = `auto-stabilizer-${rung.branchId}-${Math.round(rung.zMm * 100)}-${rungIdx}`;
            const isMicro = rung.sliceRadiusMm <= 2.25;
            const dSafeSource = (rung.sliceHalfMajorMm / Math.max(0.05, rung.sliceHalfMinorMm) > 3.0) ? 0.60 : 0.40;
            const sourceThicknessOk = 2 * rung.sliceHalfMinorMm >= dSafeSource;
            let placedZMm: number | undefined;

            const runScoped = (tipNormal: Vec3, fn: () => boolean): boolean => (
                tipNormal.z > -0.26
                    ? withScopedTipConePolicy('adaptive', 30, fn, {
                        minAllowedSurfaceAngleFromUpDeg: 72,
                        maxConeAxisDeviationDeg: 42,
                    })
                    : fn()
            );

            // Tier 1: Standard Plate Trunk (straight buildTrunkData unlocked up to tipNormal.z <= 0.02, then dogleg)
            for (const cand of rung.candidates) {
                if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)) continue;
                if (!isOutwardContact(cand.tipPos, cand.tipNormal)) continue;
                if (tipIndex.findConflict(cand.tipPos, cand.tipNormal, tipDiaMm * 0.5)) continue;

                const tryTrunk = (): boolean => {
                    const candPt: CandidatePoint = {
                        id: displayId,
                        tipPos: { ...cand.tipPos },
                        tipNormal: { ...cand.tipNormal },
                        modelId,
                        source: 'stabilization',
                        islandAreaMm2: 1.0,
                        zHeight: rung.zMm,
                        priority: 0,
                        preResolved: true,
                        tipDiameterMm: tipDiaMm,
                    };

                    const minRootSpacingSq = 1.5 * 1.5;
                    const commitTrunk = (root: Roots, trunk: Trunk): boolean => {
                        for (const existingRoot of Object.values(draft.roots)) {
                            if (existingRoot.modelId !== modelId) continue;
                            const dx = existingRoot.transform.pos.x - root.transform.pos.x;
                            const dy = existingRoot.transform.pos.y - root.transform.pos.y;
                            if (dx * dx + dy * dy < minRootSpacingSq) return false;
                        }
                        const cappedCone = trunk.contactCone
                            ? stampThinWallCapCone(clampSteepConeBody(trunk.contactCone))
                            : undefined;
                        if (trunkContactConeRejectionMessage(cappedCone, displayId)) return false;
                        if (!canAcceptCone(cappedCone)) return false;
                        if (isHostShaftBlocked(trunk, resolvedMesh)) return false;
                        const paths = rawCavityPaths(trunk, root.transform.pos);
                        if (cavityTester && crossesCavityBoundary(paths, cavityTester, modelId)) return false;
                        const trunkRadius = (trunk.segments[0]?.diameter ?? band.shaftDiameterMm) * 0.5;
                        for (const p of paths) {
                            if (leafConeCrossesSupports(p.start, p.end, trunkRadius, trunkRadius, draft, null, { marginMm: 0 })) {
                                return false;
                            }
                        }
                        const nextTrunk: Trunk = {
                            ...trunk,
                            ...(cappedCone ? { contactCone: cappedCone } : {}),
                            origin: 'stabilizer',
                        };
                        draft = draftAddPrimitive(draft, 'roots', root);
                        draft = draftAddEntity(draft, 'trunk', nextTrunk);
                        if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                        registerEntityTips(tipIndex, 'trunk', nextTrunk, tipDiaMm);
                        placed.trunk++;
                        presets.structure++;
                        if (isLedgerKind('trunk')) {
                            forestLedger.push({
                                displayId,
                                kind: 'trunk',
                                entityId: nextTrunk.id,
                                areaMm2: 1.0,
                                zHeight: rung.zMm,
                                preset: 'structure',
                                bandShaftMm: band.shaftDiameterMm,
                            });
                        }
                        placedZMm = nextTrunk.contactCone?.pos.z ?? cand.tipPos.z;
                        return true;
                    };

                    if (cand.tipNormal.z <= 0.02) {
                        const straight = buildTrunkData({
                            tipPos: cand.tipPos,
                            tipNormal: cand.tipNormal,
                            modelId,
                            mesh: resolvedMesh,
                            isPreview: false,
                            isSmallIsland: true,
                            ignoreGrid: !gridEnabled,
                        });
                        if (!straight.error && straight.root && straight.trunk && commitTrunk(straight.root, straight.trunk)) {
                            return true;
                        }
                    }

                    const dogleg = buildSilhouetteDoglegCore({
                        candidate: candPt,
                        draftForRoots: draft,
                        resolvedMesh,
                        autoSettings,
                        modelCtx,
                        synthesisMaxAngleDeg: maxAngleDeg,
                        synthesisGridConfig: synthGridConfig,
                        gridEnabled: Boolean(gridEnabled),
                        cavityTester,
                    });
                    if (dogleg && commitTrunk(dogleg.root, dogleg.trunk)) {
                        return true;
                    }
                    return false;
                };

                if (runScoped(cand.tipNormal, tryTrunk)) {
                    return { placed: true, zPlacedMm: placedZMm ?? cand.tipPos.z };
                }
            }

            // Tier 2: Hosted Leaf / Branch onto existing shaft pool
            for (const cand of rung.candidates) {
                if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)) continue;
                if (!isOutwardContact(cand.tipPos, cand.tipNormal)) continue;
                if (tipIndex.findConflict(cand.tipPos, cand.tipNormal, tipDiaMm * 0.5)) continue;
                const candPool = collectSlenderPoolNear(cand.tipPos);
                if (candPool.length === 0) continue;

                const tryFan = (): boolean => {
                    const fan = fanLeafToHost(
                        cand.tipPos,
                        modelId,
                        candPool,
                            gridHostIds,
                            displayId,
                            fanRadiusMm,
                            GRID_HOST_FAN_RADIUS_MM,
                            maxAngleDeg,
                            autoSettings.maxAttachmentsPerTrunk,
                            draft,
                            resolvedMesh,
                            'stabilizer',
                            'steepest',
                            MAX_UNBRACED_BRANCH_SPAN_MM,
                            undefined,
                            autoSettings,
                            tipDiaMm,
                            undefined,
                            {
                                tipIndex,
                                deferTipIndexUpdate: true,
                                preResolvedTip: true,
                                preResolvedNormal: cand.tipNormal,
                                skipSurfaceRaycast: true,
                            },
                        );
                        if (!fan.ok) return false;
                        const collKey = getSupportTypeDescriptor(fan.kind).location.key as SupportCollectionKey;
                        const entity = (fan.draft[collKey] as Record<string, SupportEntity>)[fan.entityId] as
                            | Leaf
                            | Branch
                            | undefined;
                        const rawCone = entity?.contactCone;
                        const cone = rawCone
                            ? stampThinWallCapCone(clampSteepConeBody(rawCone))
                            : undefined;
                        const cavityBad = Boolean(
                            cavityTester &&
                            entity &&
                            crossesCavityBoundary(
                                memberCavityPaths(fan.draft, fan.kind, entity),
                                cavityTester,
                                modelId,
                            ),
                        );
                        if (!entity || !cone || cavityBad || !canAcceptCone(cone)) return false;
                        const updatedEntity = cone === rawCone
                            ? entity
                            : { ...entity, contactCone: cone };
                        draft = cone === rawCone
                            ? fan.draft
                            : draftAddEntity(fan.draft, fan.kind, updatedEntity);
                        if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                        registerEntityTips(tipIndex, fan.kind, updatedEntity, tipDiaMm);
                        placed[fan.kind]++;
                        presets.structure++;
                        if (isLedgerKind(fan.kind)) {
                            forestLedger.push({
                                displayId,
                                kind: fan.kind,
                                entityId: fan.entityId,
                                areaMm2: 1.0,
                                zHeight: rung.zMm,
                                preset: 'structure',
                                bandShaftMm: band.shaftDiameterMm,
                            });
                        }
                        placedZMm = cone.pos.z;
                        return true;
                    };

                    if (runScoped(cand.tipNormal, tryFan)) {
                        return { placed: true, zPlacedMm: placedZMm ?? cand.tipPos.z };
                    }
            }

            // Tier 3: Angled scenic-base Stick strut (20°/30°/40° from -Z, span <= 12 mm, non-piercing first hit only)
            for (const cand of rung.candidates) {
                if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)) continue;
                if (!isOutwardContact(cand.tipPos, cand.tipNormal)) continue;
                if (tipIndex.findConflict(cand.tipPos, cand.tipNormal, tipDiaMm * 0.5)) continue;

                const tryScenicStick = (): boolean => {
                    const minStickSpanMm = Math.max(3.0, stickVsTwigCutoffMm * 0.6);
                    const maxStickSpanMm = 12.0;
                    const hasLateralNormal = Math.hypot(cand.tipNormal.x, cand.tipNormal.y) > 0.15;
                    const baseAz = Math.hypot(cand.tipNormal.x, cand.tipNormal.y) > 1e-4
                        ? Math.atan2(cand.tipNormal.y, cand.tipNormal.x)
                        : 0;
                    const azSteps = hasLateralNormal ? [0, 1, -1, 2, -2] : [0, 1, -1, 2, -2, 3, -3, 4];
                    const anglesFromDownDeg = [20, 30, 40];
                    scenicOrigin.set(
                        cand.tipPos.x + cand.tipNormal.x * 0.15,
                        cand.tipPos.y + cand.tipNormal.y * 0.15,
                        cand.tipPos.z + cand.tipNormal.z * 0.15,
                    );
                    scenicRaycaster.near = 0.05;
                    scenicRaycaster.far = maxStickSpanMm;

                    for (const thetaDeg of anglesFromDownDeg) {
                        const thetaRad = (thetaDeg * Math.PI) / 180;
                        const sinT = Math.sin(thetaRad);
                        const cosT = Math.cos(thetaRad);
                        for (const azStep of azSteps) {
                            const az = baseAz + azStep * (Math.PI / 4);
                            scenicDir.set(sinT * Math.cos(az), sinT * Math.sin(az), -cosT).normalize();
                            scenicRaycaster.set(scenicOrigin, scenicDir);
                            const hits = scenicRaycaster.intersectObject(resolvedMesh, false);
                            const h = hits.find((hit) => Boolean(hit.face));
                            if (!h || !h.face) continue;
                            const spanMm = Math.hypot(
                                h.point.x - cand.tipPos.x,
                                h.point.y - cand.tipPos.y,
                                h.point.z - cand.tipPos.z,
                            );
                            if (spanMm < minStickSpanMm || spanMm > maxStickSpanMm) continue;
                            scenicHitNormal.copy(h.face.normal).applyMatrix3(scenicNormalMat).normalize();
                            if (scenicDir.dot(scenicHitNormal) >= -0.15) continue;
                            if (scenicHitNormal.z < 0.45) continue;
                            if (
                                cand.tipPos.z - h.point.z <
                                Math.max(2.2, 0.90 * Math.hypot(cand.tipPos.x - h.point.x, cand.tipPos.y - h.point.y))
                            ) {
                                continue;
                            }
                            const bPos: Vec3 = { x: h.point.x, y: h.point.y, z: h.point.z };
                            const bNormal: Vec3 = { x: scenicHitNormal.x, y: scenicHitNormal.y, z: scenicHitNormal.z };
                            if (!isOutwardContact(bPos, bNormal)) continue;
                            if (isProtectedSlenderTarget(bPos, rung.branchId)) continue;
                            if (isThinSheetWall(bPos)) continue;
                            if (computeThinWallMaxSafePenetrationMm(resolvedMesh, bPos, bNormal, 1.0) !== undefined) continue;
                            if (tipIndex.findConflict(bPos, bNormal, tipDiaMm * 0.5)) continue;

                            if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)
                                || isSupportBlockedContactPoint(modelId, resolvedMesh, bPos.x, bPos.y, bPos.z)) continue;
                            const builtStick = buildStick({
                                modelId,
                                aPos: cand.tipPos,
                                aNormal: cand.tipNormal,
                                bPos,
                                bNormal,
                                mesh: resolvedMesh,
                                tipContactDiameterMm: tipDiaMm,
                                shaftDiameterMm: band.shaftDiameterMm,
                                edgeSafeguards: true,
                                origin: 'stabilizer',
                            });
                            if (builtStick.error) continue;
                            if (
                                cavityTester &&
                                crossesCavityBoundary(memberCavityPaths(draft, 'stick', builtStick.stick), cavityTester, modelId)
                            ) {
                                continue;
                            }
                            if (
                                leafConeCrossesSupports(
                                    cand.tipPos,
                                    bPos,
                                    band.shaftDiameterMm * 0.5,
                                    band.shaftDiameterMm * 0.5,
                                    draft,
                                    null,
                                    { marginMm: 0.05 },
                                )
                            ) {
                                continue;
                            }
                            const stick: Stick = {
                                ...builtStick.stick,
                                contactConeA: stampThinWallCapCone(clampSteepConeBody(builtStick.stick.contactConeA)),
                                contactConeB: stampThinWallCapCone(clampSteepConeBody(builtStick.stick.contactConeB)),
                            };
                            if (!isRenderedBridgeShaftSteepEnough(stick.segments[0], 1.0, 45.0)) continue;
                            if (!canAcceptCone(stick.contactConeA) || !canAcceptCone(stick.contactConeB)) continue;
                            const upperCone = stick.contactConeB.pos.z >= stick.contactConeA.pos.z
                                ? stick.contactConeB
                                : stick.contactConeA;
                            if (
                                !coneKeepsContactHighest({
                                    coneAxis: upperCone.normal,
                                    socketPos: getFinalSocketPosition(upperCone),
                                    tipPos: upperCone.pos,
                                    bodyDiameterMm: upperCone.profile.bodyDiameterMm,
                                })
                            ) {
                                continue;
                            }
                            draft = draftAddEntity(draft, 'stick', stick);
                            if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                            registerEntityTips(tipIndex, 'stick', stick, tipDiaMm);
                            placed.stick++;
                            presets.structure++;
                            if (isLedgerKind('stick')) {
                                forestLedger.push({
                                    displayId,
                                    kind: 'stick',
                                    entityId: stick.id,
                                    areaMm2: 1.0,
                                    zHeight: rung.zMm,
                                    preset: 'structure',
                                    bandShaftMm: band.shaftDiameterMm,
                                });
                            }
                            placedZMm = cand.tipPos.z;
                            return true;
                        }
                    }
                    return false;
                };

                if (runScoped(cand.tipNormal, tryScenicStick)) {
                    return { placed: true, zPlacedMm: placedZMm ?? cand.tipPos.z };
                }
            }

            // Tier 4a: Short Steep Twig (strictly last-resort fallback)
            if (isMicro && sourceThicknessOk) {
                for (const cand of rung.candidates) {
                    if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)) continue;
                    if (!isOutwardContact(cand.tipPos, cand.tipNormal)) continue;
                    if (tipIndex.findConflict(cand.tipPos, cand.tipNormal, radiusMm)) continue;

                    const bridge = probeAngledShortBridge({
                        mesh: resolvedMesh,
                        sdf,
                        aPos: cand.tipPos,
                        aNormal: cand.tipNormal,
                        twigRadiusMm: radiusMm,
                        minSpanMm: 0.35,
                        maxSpanMm: Math.min(stickVsTwigCutoffMm, 4.5),
                        minDropZMm: -0.15,
                        maxCantDeg: 95,
                        extraAnglesDeg: [60, 75, 90],
                        requireInteriorBacking: true,
                        isBridgeClear: (a, b, bNorm) => {
                            const span = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
                            if (span > 1.8 && a.z - b.z < 0.90 * Math.hypot(a.x - b.x, a.y - b.y)) {
                                return false;
                            }
                            return (
                                !tipIndex.findConflict(a, cand.tipNormal, radiusMm) &&
                                !tipIndex.findConflict(b, bNorm, radiusMm) &&
                                !isProtectedSlenderTarget(b, rung.branchId) &&
                                !isThinSheetWall(b) &&
                                computeThinWallMaxSafePenetrationMm(resolvedMesh, b, bNorm, 0.60) === undefined &&
                                !leafConeCrossesSupports(a, b, radiusMm, radiusMm, draft, null, { marginMm: 0.05 })
                            );
                        },
                    });
                    if (!bridge) continue;
                    if (!isOutwardContact(bridge.bPos, bridge.bNormal)) continue;

                    if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)
                        || isSupportBlockedContactPoint(modelId, resolvedMesh, bridge.bPos.x, bridge.bPos.y, bridge.bPos.z)) continue;
                    const built = buildTwig({
                        modelId,
                        aPos: cand.tipPos,
                        aNormal: cand.tipNormal,
                        bPos: bridge.bPos,
                        bNormal: bridge.bNormal,
                        mesh: resolvedMesh,
                        tipContactDiameterMm: tipDiaMm,
                        edgeSafeguards: effectiveEdgeSafeguards,
                        origin: 'stabilizer',
                    });
                    if (built.error) continue;
                    const contactSpanMm = Math.hypot(
                        cand.tipPos.x - bridge.bPos.x,
                        cand.tipPos.y - bridge.bPos.y,
                        cand.tipPos.z - bridge.bPos.z,
                    );
                    if (contactSpanMm > 1.8 && !isRenderedBridgeShaftSteepEnough(built.twig.segments[0], 0.45, 45.0)) {
                        continue;
                    }
                    if (
                        cavityTester &&
                        crossesCavityBoundary(memberCavityPaths(draft, 'twig', built.twig), cavityTester, modelId)
                    ) {
                        continue;
                    }
                    const twig = {
                        ...built.twig,
                        contactDiskA: stampThinWallCapDisk(built.twig.contactDiskA),
                        contactDiskB: stampThinWallCapDisk(built.twig.contactDiskB),
                    };
                    registerEntityTips(tipIndex, 'twig', twig, band.tipContactDiameterMm);
                    spikeTwigEntityIds.add(twig.id);
                    draft = draftAddEntity(draft, 'twig', twig);
                    if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                    placed.twig++;
                    presets.structure++;
                    if (isLedgerKind('twig')) {
                        forestLedger.push({
                            displayId,
                            kind: 'twig',
                            entityId: twig.id,
                            areaMm2: 1.0,
                            zHeight: rung.zMm,
                            preset: 'structure',
                            bandShaftMm: band.shaftDiameterMm,
                        });
                    }
                    placedZMm = cand.tipPos.z;
                    return { placed: true, zPlacedMm: placedZMm };
                }
            }

            // Tier 4b: buildCavityBridge last-resort fallback
            for (const cand of rung.candidates) {
                if (isSupportBlockedContactPoint(modelId, resolvedMesh, cand.tipPos.x, cand.tipPos.y, cand.tipPos.z)) continue;
                if (!isOutwardContact(cand.tipPos, cand.tipNormal)) continue;
                if (tipIndex.findConflict(cand.tipPos, cand.tipNormal, tipDiaMm * 0.5)) continue;

                const tryCavityBridge = (): boolean => {
                    const cavBridge = buildCavityBridge(
                        cand.tipPos,
                        cand.tipNormal,
                        modelId,
                        resolvedMesh,
                        {
                            tipContactDiameterMm: tipDiaMm,
                            shaftDiameterMm: band.shaftDiameterMm,
                            origin: 'stabilizer',
                        },
                    );
                    if (!cavBridge) return false;
                    if (entityHasBlockedContact(modelId, resolvedMesh, cavBridge.kind, cavBridge.entity)) return false;
                    const { kind, entity } = cavBridge;
                    const lowerPos = kind === 'stick'
                        ? (entity as Stick).contactConeA.pos
                        : ((entity as Twig).contactDiskA.pos.z <= (entity as Twig).contactDiskB.pos.z
                            ? (entity as Twig).contactDiskA.pos
                            : (entity as Twig).contactDiskB.pos);
                    const lowerNormal = kind === 'stick'
                        ? ((entity as Stick).contactConeA.surfaceNormal ?? (entity as Stick).contactConeA.normal)
                        : ((entity as Twig).contactDiskA.pos.z <= (entity as Twig).contactDiskB.pos.z
                            ? (entity as Twig).contactDiskA.surfaceNormal
                            : (entity as Twig).contactDiskB.surfaceNormal);
                    const cavSpanMm = Math.hypot(
                        cand.tipPos.x - lowerPos.x,
                        cand.tipPos.y - lowerPos.y,
                        cand.tipPos.z - lowerPos.z,
                    );
                    if (
                        isProtectedSlenderTarget(lowerPos, rung.branchId) ||
                        isThinSheetWall(lowerPos) ||
                        tipIndex.findConflict(lowerPos, lowerNormal, tipDiaMm * 0.5) ||
                        Boolean(cavityTester && crossesCavityBoundary(memberCavityPaths(draft, kind, entity), cavityTester, modelId)) ||
                        leafConeCrossesSupports(cand.tipPos, lowerPos, radiusMm, radiusMm, draft, null, { marginMm: 0.05 })
                    ) {
                        return false;
                    }
                    const cappedEntity = kind === 'stick'
                        ? {
                            ...(entity as Stick),
                            origin: 'stabilizer' as const,
                            contactConeA: stampThinWallCapCone(clampSteepConeBody((entity as Stick).contactConeA)),
                            contactConeB: stampThinWallCapCone(clampSteepConeBody((entity as Stick).contactConeB)),
                        }
                        : {
                            ...(entity as Twig),
                            origin: 'stabilizer' as const,
                            contactDiskA: stampThinWallCapDisk((entity as Twig).contactDiskA),
                            contactDiskB: stampThinWallCapDisk((entity as Twig).contactDiskB),
                        };
                    const cavGeometryOk = kind === 'stick'
                        ? (
                            cavSpanMm <= 12.0 &&
                            cand.tipPos.z - lowerPos.z >= 2.2 &&
                            isRenderedBridgeShaftSteepEnough((cappedEntity as Stick).segments[0], 1.0, 45.0) &&
                            canAcceptCone((cappedEntity as Stick).contactConeA) &&
                            canAcceptCone((cappedEntity as Stick).contactConeB)
                        )
                        : (
                            cavSpanMm <= 1.8 ||
                            isRenderedBridgeShaftSteepEnough((cappedEntity as Twig).segments[0], 0.45, 45.0)
                        );
                    if (!cavGeometryOk) return false;
                    draft = draftAddEntity(draft, kind, cappedEntity);
                    if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                    registerEntityTips(tipIndex, kind, cappedEntity, tipDiaMm);
                    if (kind === 'twig') {
                        spikeTwigEntityIds.add(cappedEntity.id);
                    }
                    placed[kind]++;
                    presets.structure++;
                    if (isLedgerKind(kind)) {
                        forestLedger.push({
                            displayId,
                            kind,
                            entityId: cappedEntity.id,
                            areaMm2: 1.0,
                            zHeight: rung.zMm,
                            preset: 'structure',
                            bandShaftMm: band.shaftDiameterMm,
                        });
                    }
                    placedZMm = cand.tipPos.z;
                    return true;
                };

                if (runScoped(cand.tipNormal, tryCavityBridge)) {
                    return { placed: true, zPlacedMm: placedZMm ?? cand.tipPos.z };
                }
            }

            return { placed: false };
        },
        { bulkTensileMpa },
    );

    return draft;
}

/**
 * Classify interior cavity islands on a single-mesh baked hollow when no
 * separate `cavityMesh` is provided. Casts rays from `contact + 0.08 * normal`
 * along `+Z` and `-Z` plus the 4 horizontal cardinal directions: an enclosed
 * hollow cavity hits both `+Z` and `-Z` and at least 3 of 4 horizontal walls
 * (distinguishing an internal ceiling from an exterior overhang under a limb).
 */
export function classifyBakedInteriorIslands(
    islands: DetectedIsland[],
    resolvedMesh: THREE.Mesh,
): { islands: DetectedIsland[]; flagged: number } {
    if (islands.length === 0) return { islands, flagged: 0 };
    resolvedMesh.updateMatrixWorld(true);
    const raycaster = new THREE.Raycaster();
    raycaster.near = 0.01;
    raycaster.far = 1e5;
    const dirs = [
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(-1, 0, 0),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, -1, 0),
    ];
    const origin = new THREE.Vector3();

    const mats = Array.isArray(resolvedMesh.material)
        ? resolvedMesh.material
        : resolvedMesh.material ? [resolvedMesh.material] : [];
    const prevSides = mats.map((m) => m.side);
    for (const m of mats) m.side = THREE.DoubleSide;

    let flagged = 0;
    try {
        const next = islands.map((island) => {
            if (island.interior !== undefined) return island;
            const n = island.surfaceNormal ?? { x: 0, y: 0, z: -1 };
            const nLen = Math.hypot(n.x, n.y, n.z) || 1;
            origin.set(
                island.contact.x + (0.08 * n.x) / nLen,
                island.contact.y + (0.08 * n.y) / nLen,
                island.contact.z + (0.08 * n.z) / nLen,
            );
            raycaster.set(origin, dirs[0]);
            if (raycaster.intersectObject(resolvedMesh, false).length === 0) return island;
            raycaster.set(origin, dirs[1]);
            if (raycaster.intersectObject(resolvedMesh, false).length === 0) return island;
            let horizHits = 0;
            for (let d = 2; d < 6; d++) {
                raycaster.set(origin, dirs[d]);
                if (raycaster.intersectObject(resolvedMesh, false).length > 0) horizHits++;
            }
            if (horizHits >= 3) {
                flagged += 1;
                return { ...island, interior: true };
            }
            return island;
        });
        return { islands: next, flagged };
    } finally {
        for (let i = 0; i < mats.length; i++) mats[i].side = prevSides[i];
    }
}

function resolveEffectiveGrid(
    _autoSettings: AutoSupportSettings,
    liveGrid: ReturnType<typeof getSettings>['grid'],
): ReturnType<typeof getSettings>['grid'] {
    // Auto-support always owns its contact placement; the build lattice is its
    // own generated structure, not a forced world-grid support tree.
    return {
        ...liveGrid,
        enabled: false,
    };
}

/**
 * Populate the worker's per-mesh analysis caches without placing anything:
 * pose stability, topple profile, stabilization anchors and slender branches.
 * The prompt's idle warmup calls this on the same cached mesh object a later
 * run uses, so the first Generate does not pay those sweeps.
 */
export function warmAutoSupportPlannerForMesh(
    mesh: THREE.Mesh,
    cavityMesh: THREE.Mesh | undefined,
    modelId: string,
    layerHeightMm?: number,
): void {
    const effectiveLayerHeightMm = layerHeightMm !== undefined && Number.isFinite(layerHeightMm) && layerHeightMm > 0
        ? layerHeightMm
        : 0.05;
    computeMeshVolumeMm3(mesh);
    const hasRaft = getRaftSettingsForModel(modelId).bottomMode !== 'off';
    const poseStability = getCachedPoseStability(mesh, hasRaft);
    let toppleCoverageNeeded = needsToppleCoverage(poseStability);
    if (poseStability.bearingEdges > 0 && poseStability.bearingAreaMm2 > 0) {
        getCachedRepresentativeLayers(mesh, layerHeightMm, cavityMesh);
    }
    if (
        poseStability.bearingEdges > 0
        && poseStability.bearingAreaMm2 > 0
        && poseStability.dragMomentMm3 > 1e-9
        && poseStability.worstEdgePoint
        && poseStability.worstEdgeNormal
        && Math.hypot(poseStability.worstEdgeNormal.x, poseStability.worstEdgeNormal.y) > 1e-6
    ) {
        const profile = getCachedRepresentativeLayers(mesh, layerHeightMm, cavityMesh);
        const localCentroid = geometryCentroidMm(mesh.geometry);
        if (localCentroid) {
            const worldCentroid = new THREE.Vector3(localCentroid.x, localCentroid.y, localCentroid.z)
                .applyMatrix4(mesh.matrixWorld);
            const topple = evaluateToppleRisk({
                profile,
                centroid: { x: worldCentroid.x, y: worldCentroid.y },
                edge: { point: poseStability.worstEdgePoint, normal: poseStability.worstEdgeNormal },
                bearingAreaMm2: poseStability.bearingAreaMm2,
                contactDepthMm: poseStability.contactDepthMm,
            });
            toppleCoverageNeeded = toppleRiskNeedsCoverage(topple);
        }
    }
    computeStabilizationAnchors(mesh, {
        hasRaft,
        toppleCoverageNeeded,
        poseStability,
        assumeDroppedToPlate: true,
    });
    detectSlenderSubVolumes(mesh, { layerHeightMm: effectiveLayerHeightMm });
}

export function computeAutoSupportPlan(
    islands: DetectedIsland[],
    modelId: string,
    settingsOverride?: Partial<AutoSupportSettings>,
    baseState?: SupportState,
    mesh?: THREE.Mesh,
    onProgress?: AutoPlaceProgressCallback,
    cavityMesh?: THREE.Mesh,
    /** Print profile layer height for the peel/traction sampling and the stress
     *  report this run attaches. Omitted → the slicer's default ~1 mm grid. */
    layerHeightMm?: number,
    /** Datasheet tensile strength of the active resin (MPa); the support
     *  break strength is derived from it. Omitted → the standard-resin default. */
    resinTensileMpa?: number,
    subVolumeBranches?: SubVolumeBranch[],
): AutoSupportPlan | null {
    return withSolidSurfaceBridgeCache(() => {
    let placementSession: PlacementSessionHandle | null = null;
    let placementSessionUnavailable = false;
    try {
    // One derate from the profile's datasheet tensile to the thin-green-section
    // contact break strength, shared by the placement capacities and the force
    // budget. Member bending stress is compared against the bulk tensile
    // instead: the 4.8 MPa coupon is a 0.5 × 0.5 mm contact, not a 2.2 mm shaft.
    const bulkTensileMpa = Math.max(0.01, resinTensileMpa ?? DEFAULT_RESIN_TENSILE_STRENGTH_MPA);
    const supportStrengthMpa = supportBreakStrengthMpa(bulkTensileMpa);
    const memberStrengthMpa = bulkTensileMpa;
    // ------------------------------------------------------------------
    // 0. Settings
    // ------------------------------------------------------------------

    const definedOverrides = settingsOverride
        ? Object.fromEntries(Object.entries(settingsOverride).filter(([, v]) => v !== undefined))
        : {};
    const appSettings = getSettings();
    const liveAutoSupport = appSettings.autoSupport;
    const autoSettings: AutoSupportSettings = normalizeAutoSupportSettings({
        ...(liveAutoSupport ?? {}),
        ...definedOverrides,
    });
    const coverageTargetFraction = (autoSettings.coverageTargetPercent ?? 95) / 100;
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: appSettings.devToolsEnabled,
        leafRimSlackDeg: appSettings.devTools?.leafRimSlackDeg,
    });
    const effectiveGrid = resolveEffectiveGrid(autoSettings, appSettings.grid);
    const latticeScaffoldMode: LatticeStructureMode | null =
        autoSettings.structureStyle === 'hybrid' || autoSettings.structureStyle === 'lattice'
            ? autoSettings.structureStyle
            : null;
    const preserveGridColumns = latticeScaffoldMode !== null;
    let latticeBraceMaxZ: number | undefined;
    return withCoverageResultCache(() => withScopedGridSettings(effectiveGrid, () => {
    const synthesisOpts = buildPlacementNormalSynthesisOptions(
        effective.mode,
        activeSizingBand(autoSettings).tipContactDiameterMm,
    );

    // Islands below the configured footprint floor are noise: a few voxels
    // paid for by a full support tree. The density pass already filtered them;
    // the final closure and the start report must use the same floor.
    const minClosureAreaMm2 = autoSettings.minIslandAreaMm2 ?? 0.02;
    const effectiveLayerHeightMm =
        layerHeightMm !== undefined && Number.isFinite(layerHeightMm) && layerHeightMm > 0
            ? layerHeightMm
            : 0.05;

    // The modal's bar used to start at the placement pass, so the worker
    // startup, the BVH build, the pose measurement and candidate generation
    // looked like a freeze. Every pass reports its own short progress now, and
    // carries its position in the run's sequence so the bar can span the run.
    const reportPhase = (phase: string, done: number, total: number) => {
        onProgress?.(autoPlaceProgress(phase, done, total));
    };
    reportPhase('Preparing model', 0, 1);

    const before = baseState ?? cloneSupportState(getSnapshot());
    // The run is the only holder of the draft, so its writes mutate in place.
    // `before` stays untouched: the shallow copy plus copy-on-write is what
    // keeps it intact without copying a collection per placement.
    let draft: SupportState = createOwnedDraft(before);
    const activeBand = activeSizingBand(autoSettings);
    const tipIndex = seedTipIndexFromSupportState(before, modelId, activeBand.tipContactDiameterMm);

    // Trunks placed from density-grid cells — fanning hosts only up close.
    const gridHostIds = new Set<string>();

    // Early-exit no-op plan (no candidates / nothing to place): the run
    // reported as unchanged, so the caller commits nothing.
    const noopPlan = (result: AutoPlaceResult): AutoSupportPlan => ({
        before,
        support: draft,
        analytics: {
            islandsCovered: 0,
            islandsUncovered: islands.length,
            startIslands: 0,
            startsUnderSupported: 0,
            presets: { detail: 0, structure: 0, anchor: 0 },
            rejectionReasons: {},
            areaCoverage: 0,
            normalSynthesisMetrics: computeNormalSynthesisMetrics(draft, modelId, {
                mode: effective.mode,
                leafCapOrbit: effective.leafCapOrbit,
                edgeSafeguards: effective.edgeSafeguards,
            }),
        },
        result,
    });

    // The model mesh is needed by the grid phase (surface snapping) and the
    // placement pipeline (pathfinding + collision).
    const resolvedMesh: THREE.Mesh | undefined = mesh ?? (getModelSourceMesh(modelId) ?? undefined);
    if (resolvedMesh) resolvedMesh.updateMatrixWorld();

    // Classify internal contacts before anything reads the islands: a tip on
    // a cavity surface must not be routed out to the build plate (that path
    // crosses the shell or fills a bore).
    //
    // The cavity mesh is literally the inner wall of the hollowed model mesh,
    // so an interior contact lies ON it (distance ~0) and an exterior contact
    // is at least one shell thickness away (minimum 0.2 mm). Distance is also
    // normal-agnostic: a winding-convention mismatch cannot invert it.
    let cavityTester: CavityTester | undefined;
    if (cavityMesh && resolvedMesh) {
        cavityMesh.updateMatrixWorld();
        const tester = createCavityTester(
            new Map([[modelId, cavityMesh.geometry]]),
            new Map([[modelId, new THREE.Matrix4().copy(cavityMesh.matrixWorld).invert()]]),
        );
        cavityTester = tester;
        const ON_CAVITY_MM = 0.15;
        let flagged = 0;
        islands = islands.map((island) => {
            if (island.interior !== undefined) return island;
            const interior = tester.distanceToSurface(island.contact, modelId) <= ON_CAVITY_MM;
            if (interior) flagged += 1;
            return interior ? { ...island, interior: true } : island;
        });
        console.log(LOG_PREFIX,
            `Interior classification: cavity mesh present, ${flagged}/${islands.length} islands inside the cavity.`);
    } else if (resolvedMesh) {
        const bakedCheck = classifyBakedInteriorIslands(islands, resolvedMesh);
        islands = bakedCheck.islands;
        console.log(LOG_PREFIX,
            bakedCheck.flagged > 0
                ? `Interior classification: baked single-mesh hollow detected, ${bakedCheck.flagged}/${islands.length} islands inside cavity.`
                : 'Interior classification: no cavity mesh in this run (model not hollowed, or hollowing not applied).');
    }

    // A voxel island records that material starts with nothing below it; it
    // does not record how steep the surface is. On a wall steeper than the
    // self-support angle the layer shift is small enough to print, and a
    // contact there spends a shaft to resist nothing — the "supports on the
    // side of the bow" report. The mesh's nearest triangle gives the angle for
    // any orientation; the vertical-ray resolver cannot.
    if (resolvedMesh) {
        const selfSupportDeg = autoSettings.overhangSelfSupportAngleDeg;
        const before = islands.length;
        islands = islands.filter((island) => {
            if (
                isExemptFromSteepWallCull(island)
                || autoSettings.supportAllIslands
                || (autoSettings.supportAllMinimaIslands && isMinimaFamilyIsland(island))
            ) return true;
            // A hole-tolerant vertical ray is the right answer wherever it
            // hits; only when both rays miss (a side wall) does the nearest
            // triangle answer, so a punched ceiling is not mistaken for the
            // hole's vertical rim.
            const resolved = resolveSurfaceNormal(island.contact, resolvedMesh);
            const normal = resolved.hit
                ? resolved.normal
                : (closestSurfaceNormal(resolvedMesh, island.contact) ?? resolved.normal);
            const inclinationDeg = Math.acos(Math.min(1, Math.abs(normal.z))) * (180 / Math.PI);
            // An up-facing contact is printed on the layer below it; no member can reach it.
            return inclinationDeg <= selfSupportDeg + 0.5 && normal.z <= 0.1;
        });
        const dropped = before - islands.length;
        if (dropped > 0) {
            console.log(LOG_PREFIX,
                `Skipped ${dropped} island(s) on surfaces steeper than ${selfSupportDeg}° (self-supporting).`);
        }
    }

    // ------------------------------------------------------------------
    // 1. Generate candidates
    // ------------------------------------------------------------------

    // Does this pose need anti-topple contact at all? The same rule the
    // stabilization anchors use: no bearing polygon, the mass outside the base,
    // or an adhesion ratio below the conservative p/sigma. A part that stands
    // on a wide patch with its centroid well inside it does not need contact on
    // a self-supporting wall just because the wall is steep, and covering it
    // anyway is how a squat cylinder came back wrapped in a support forest.
    // A raft under the part changes what the contact IS, so the report has to
    // know: with one, the patch is the model's XY shadow rather than the 2mm
    // cap on its own bottom, which is the cap whose centre wanders with the
    // tilt and flips the verdict on a fraction of a degree.
    const hasRaft = getRaftSettingsForModel(modelId).bottomMode !== 'off';
    const poseStability = resolvedMesh ? getCachedPoseStability(resolvedMesh, hasRaft) : null;
    let toppleProfile: RepresentativeLayerProfile | undefined;
    let prePlacementTopple: ToppleRiskReport | undefined;
    if (
        resolvedMesh
        && poseStability
        && poseStability.bearingEdges > 0
        && poseStability.bearingAreaMm2 > 0
        && poseStability.dragMomentMm3 > 1e-9
        && poseStability.worstEdgePoint
        && poseStability.worstEdgeNormal
        && Math.hypot(poseStability.worstEdgeNormal.x, poseStability.worstEdgeNormal.y) > 1e-6
    ) {
        // Shared with the analysis panel: an in-process run seeds the cache the
        // panel reads, so the same mesh is not sliced twice at the same height.
        toppleProfile = getCachedRepresentativeLayers(resolvedMesh, layerHeightMm, cavityMesh);
        const localCentroid = geometryCentroidMm(resolvedMesh.geometry);
        if (localCentroid) {
            const worldCentroid = new THREE.Vector3(localCentroid.x, localCentroid.y, localCentroid.z)
                .applyMatrix4(resolvedMesh.matrixWorld);
            prePlacementTopple = evaluateToppleRisk({
                profile: toppleProfile,
                centroid: { x: worldCentroid.x, y: worldCentroid.y },
                edge: { point: poseStability.worstEdgePoint, normal: poseStability.worstEdgeNormal },
                bearingAreaMm2: poseStability.bearingAreaMm2,
                contactDepthMm: poseStability.contactDepthMm,
            });
        }
    }
    const toppleCoverageNeeded = (!poseStability || poseStability.bearingEdges === 0 || poseStability.bearingAreaMm2 <= 0)
        ? true
        : poseStability.dragMomentMm3 <= 1e-9
            ? false
            : prePlacementTopple
                ? toppleRiskNeedsCoverage(prePlacementTopple)
                : needsToppleCoverage(poseStability);
    const prePolicyIslandsToCover = islands.filter(
        (i) =>
            !i.steepFlat ||
            steepFlatNeedsCoverage(i.surfaceAreaMm2, toppleCoverageNeeded),
    );
    // A wall sways under the peel's lateral load while it prints, and a contact
    // only stops the sway at its own height, so a slender part's anchoring
    // ladder climbs its face instead of sitting in a band at the bottom.
    const slenderPart = poseStability ? isSlenderPart(poseStability) : false;
    if (slenderPart) {
        console.log(LOG_PREFIX,
            `Slender part (${poseStability?.slenderness.toFixed(1)}x taller than thick, ` +
            `${poseStability?.thicknessMm.toFixed(1)}mm thick) — anchoring contacts ladder up ` +
            `steep flats instead of banding low, spaced no wider than the thickness`);
    }
    const steepFlats = islands.filter((i) => i.steepFlat).length;
    const dropped = steepFlats - prePolicyIslandsToCover.filter((i) => i.steepFlat).length;
    if (dropped > 0) {
        const liftNote = prePlacementTopple
            ? `lift ${(prePlacementTopple.requiredAdhesionMpa * 1000).toFixed(1)}kPa, `
            : `adhesion ${poseStability?.adhesionRatio.toFixed(3)}, `;
        console.log(LOG_PREFIX,
            `Topple coverage not needed — ${dropped} of ${steepFlats} steep flats left uncovered ` +
            `(${liftNote}` +
            `centroid depth ${poseStability?.centroidDepthMm.toFixed(2)}mm, ` +
            `bearing ${poseStability?.bearingAreaMm2.toFixed(1)}mm²; ` +
            `any flat at least ${STEEP_FLAT_ANCHOR_MIN_AREA_MM2.toFixed(0)}mm² keeps its anchoring contacts)`);
    }

    // One start definition for placement, reporting and tests: the scan's own
    // detached-island flag is the first cross-section with nothing below it.
    islands = markStartIslands(islands);

    // Stage B placement policy: suppress trivial wall-backed overhang ledges,
    // covered non-detached voxel duplicates, micro-prominence relief, and
    // crowded point duplicates upstream so no downstream pass resurrects them.
    const placementPolicy = resolveIslandPlacementPolicy({
        ...autoSettings,
        tipContactDiameterMm: activeSizingBand(autoSettings).tipContactDiameterMm,
        layerHeightMm: effectiveLayerHeightMm,
    });
    const baseIslandsToCover = islands.filter(
        (i) =>
            !i.steepFlat ||
            steepFlatNeedsCoverage(i.surfaceAreaMm2, toppleCoverageNeeded),
    );
    const policySelection = selectIslandsForPlacement(baseIslandsToCover, placementPolicy);
    const policySuppressedIds = new Set<string>();
    for (const sup of policySelection.suppressed) {
        if (
            sup.reason === 'micro_prominence_relief'
            && sup.island.lateralWallDistMm === undefined
            && resolvedMesh
        ) {
            const standoff = measureCandidateCantileverStandoffMm(
                sup.island.contact,
                sup.island.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                resolvedMesh,
                effectiveLayerHeightMm,
            );
            if (!(standoff <= placementPolicy.lateralWallRadiusMm)) {
                continue;
            }
        }
        policySuppressedIds.add(sup.island.id);
    }
    if (resolvedMesh) {
        for (const isl of policySelection.selected) {
            if (isTrivialWallBackedOverhangLedge(isl, placementPolicy, resolvedMesh, effectiveLayerHeightMm)) {
                policySuppressedIds.add(isl.id);
            }
        }
    }
    const intentionallyUncoveredIds = new Set<string>(policySuppressedIds);
    const islandsToCover = baseIslandsToCover.filter((i) => !policySuppressedIds.has(i.id));
    const selectedOverhangIds = new Set(
        islandsToCover.filter((i) => i.source === 'overhang').map((i) => i.id),
    );
    const isLargeOverhangCoveredVoxelStart = (island: DetectedIsland): boolean =>
        island.source === 'voxel'
        && island.class !== 'intersection'
        && island.coveredByOverhangId !== undefined
        && selectedOverhangIds.has(island.coveredByOverhangId)
        && (island.areaMm2 ?? 0) > 0.5;

    const overhangBackingIslands = islandsToCover.filter((i) => i.source === 'overhang');
    const startIds = new Set(islands.filter((i) => i.startIsland).map((i) => i.id));
    const microAttractors = islandsToCover
        .filter((i) => !startIds.has(i.id) && isLowZNoiseMicroTextureIsland(i, overhangBackingIslands, resolvedMesh, undefined, autoSettings, effectiveLayerHeightMm))
        .sort((a, b) =>
            (a.contact.z - b.contact.z)
            || (a.contact.x - b.contact.x)
            || (a.contact.y - b.contact.y)
            || a.id.localeCompare(b.id),
        );
    const skippedMicroIds = new Set(microAttractors.map((i) => i.id));
    const claimedMicroIds = new Set<string>();

    console.log(LOG_PREFIX, `Input: ${islands.length} islands from scan`);
    resetRouterStats();
    reportPhase('Preparing model', 1, 1);
    reportPhase('Finding candidates', 0, 1);
    timingStart('candidates');

    let candidates = generateCandidates(
        islandsToCover.filter(
            (i) =>
                !skippedMicroIds.has(i.id)
                && !isLargeOverhangCoveredVoxelStart(i),
        ),
        autoSettings,
        {
            mesh: resolvedMesh,
            modelId,
            layerHeightMm: effectiveLayerHeightMm,
            microAttractors,
            claimedMicroIds,
        },
    );
    candidates = candidates.map((c): CandidatePoint => ({ ...c, modelId }));

    // Stabilization pass: when the oriented mesh bears on a point or edge,
    // formation detection sees nothing to support, so a dedicated bearing
    // analysis adds anchor contacts to broaden the base. They attach to a
    // nearby host when the brace pass will run, and stay standalone when it
    // will not (see the placement gate below).
    let stabilizationAnchors = 0;
    if (autoSettings.stabilizationEnabled !== false && resolvedMesh) {
        const anchors = computeStabilizationAnchors(resolvedMesh, {
            hasRaft,
            toppleCoverageNeeded,
            poseStability,
            // Auto-placement supports the model at its own lowest geometry, even
            // when it is lifted above the plate; its lowest face is the base the
            // support forest bears against.
            assumeDroppedToPlate: true,
        });
        const STAB_COVERED_RADIUS_SQ = 9.0; // 3.0 mm
        const uncoveredAnchors = candidates.length > 0
            ? anchors.filter((a) => !candidates.some((c) => {
                const dx = c.tipPos.x - a.x;
                const dy = c.tipPos.y - a.y;
                const dz = c.tipPos.z - a.z;
                return dx * dx + dy * dy + dz * dz <= STAB_COVERED_RADIUS_SQ;
            }))
            : anchors;
        if (uncoveredAnchors.length > 0) {
            const stabilizationCandidates: CandidatePoint[] = uncoveredAnchors.map((a, i) => ({
                id: `stab-${i}`,
                tipPos: { x: a.x, y: a.y, z: a.z },
                tipNormal: { x: 0, y: 0, z: -1 }, // placeholder — caller raycasts for the real normal
                modelId,
                source: 'stabilization',
                islandAreaMm2: 0.05,
                zHeight: a.z,
                priority: 0,
            }));
            stabilizationAnchors = stabilizationCandidates.length;
            candidates = [...candidates, ...stabilizationCandidates];
        }
    }

    // Candidate generation phase: every overhang region above the threshold
    // gets the unified fixed-density distribution (2D-projected boundary ring
    // + grid infill). Shape decides the degenerate cases — slivers get a ring
    // only, small patches stay on the single-candidate path below. A
    // generation failure must not kill the whole run — fall back to the
    // region's single candidate.
    const candidateWorldGrid = { ...effectiveGrid, enabled: false };
    const overhangIslands = islandsToCover.filter((i) => i.source === 'overhang');
    // Class-2 force-augmented surfaces: self-supporting steep flats are never
    // formation targets, but an over-budget cell may have no closer down-facing
    // surface. They are eligible for force-budget additions only.
    const forceBudgetSurfaces = collectForceBudgetSurfaces(islands, overhangIslands);
    const { minZ: modelMinZ, heightMm: modelHeightMm } = meshWorldZBounds(resolvedMesh);
    const effectiveMaxCavityBridgeMm = maxCavityBridgeMm(modelHeightMm);
    const baseWindowMm = baseOverhangWindowMm(modelHeightMm);
    const eligible = overhangIslands.filter((i) => shouldUseDensityGrid(i, autoSettings, modelMinZ, baseWindowMm));
    if (eligible.length > 0) {
        let generated: CandidatePoint[] = [];
        try {
            generated = generateGridCandidates(
                eligible,
                autoSettings,
                resolvedMesh,
                modelId,
                slenderPart,
                poseStability?.thicknessMm ?? 0,
                modelMinZ,
                baseWindowMm,
                islandsToCover.filter((i) => !skippedMicroIds.has(i.id) && !isLargeOverhangCoveredVoxelStart(i) && i.source !== 'overhang' && (i.isDetached || i.class === 'intersection')),
                candidateWorldGrid,
                microAttractors,
                claimedMicroIds,
            )
                .map((c): CandidatePoint => ({ ...c, modelId }));
        } catch (e) {
            console.error(LOG_PREFIX,
                `Candidate generation failed — falling back to per-region candidates.`,
                e instanceof Error ? e.message : String(e));
        }
        const generatedRegionIds = new Set(eligible.map((i) => i.id));
        if (generated.length > 0) {
            candidates = [
                ...generated,
                ...candidates.filter((c) => !generatedRegionIds.has(c.id)),
            ];
        }
    }

    let reinforcementPoints = 0;
    if (autoSettings.minimaReinforcementEnabled !== false && resolvedMesh) {
        const points = computeMinimaReinforcementPoints(
            islandsToCover.filter((i) => !skippedMicroIds.has(i.id)),
            resolvedMesh,
            autoSettings,
            {
                existingContacts: candidates.map((c) => c.tipPos),
                lowestZMm: modelMinZ,
            },
        );
        if (points.length > 0) {
            const reinforcementCandidates: CandidatePoint[] = points.map((p, i) => ({
                id: `reinf-${p.islandId}-${i}`,
                tipPos: { x: p.x, y: p.y, z: p.z },
                tipNormal: { x: 0, y: 0, z: -1 }, // placeholder — caller raycasts for the real normal
                modelId,
                source: 'reinforcement',
                islandAreaMm2: 0.05,
                zHeight: p.z,
                priority: 0,
            }));
            reinforcementPoints = reinforcementCandidates.length;
            candidates = [...candidates, ...reinforcementCandidates];
        }
    }

    console.log(LOG_PREFIX,
        `Step 1/3: ${candidates.length} candidates generated ` +
        `(filtered from ${islands.length} islands, min area ${autoSettings.minIslandAreaMm2}mm², ` +
        `grid: ${autoSettings.areaPerSupportMm2}mm²/support @ ${autoSettings.gridAreaThresholdMm2}mm² threshold, ` +
        `stabilization: ${stabilizationAnchors} anchors, ` +
        `reinforcement: ${reinforcementPoints} points)`);
    const activeSubVolumeBranches: SubVolumeBranch[] = subVolumeBranches !== undefined
        ? subVolumeBranches
        : (resolvedMesh
            ? detectSlenderSubVolumes(resolvedMesh, { layerHeightMm: effectiveLayerHeightMm })
            : []);
    let deferredEmptyReason: 'no-candidates' | 'all-deduplicated' | 'already-supported' | null = null;

    if (candidates.length === 0) {
        if (activeSubVolumeBranches.length === 0 || !resolvedMesh) {
            return noopPlan(makeResult(emptyPlacedCounts(), 0, false, 'no-candidates'));
        }
        deferredEmptyReason = 'no-candidates';
    }

    timingEnd('candidates');
    reportPhase('Finding candidates', 1, 1);
    reportPhase('Removing duplicates', 0, 1);
    timingStart('dedup');
    // ------------------------------------------------------------------
    // 2. Deduplicate
    // ------------------------------------------------------------------

    const beforeDedup = candidates.length;
    candidates = deduplicateCandidates(candidates, autoSettings, resolvedMesh);
    const dedupedCandidates = candidates.length;

    console.log(LOG_PREFIX,
        `Step 2/3: ${candidates.length} candidates after dedup ` +
        `(removed ${beforeDedup - candidates.length} within ${autoSettings.tipInfluenceRadiusMm}mm radius)`);

    if (candidates.length === 0) {
        if (activeSubVolumeBranches.length === 0 || !resolvedMesh) {
            return noopPlan(makeResult(emptyPlacedCounts(), 0, false, deferredEmptyReason ?? 'all-deduplicated'));
        }
        deferredEmptyReason ??= 'all-deduplicated';
    }

    // ------------------------------------------------------------------
    // 2b. Filter out already-supported positions
    // ------------------------------------------------------------------

    timingEnd('dedup');
    reportPhase('Removing duplicates', 1, 1);
    reportPhase('Filtering supports', 0, 1);
    timingStart('support-filter');
    const beforeSupportFilter = candidates.length;
    candidates = filterAlreadySupported(candidates, draft, modelId, resolvedMesh);
    const filteredCandidates = candidates.length;
    console.log(LOG_PREFIX,
        `Step 2b: ${candidates.length} candidates after support filter ` +
        `(removed ${beforeSupportFilter - candidates.length} already supported within ${ALREADY_SUPPORTED_RADIUS_MM}mm)`);

    if (candidates.length === 0) {
        if (activeSubVolumeBranches.length === 0 || !resolvedMesh) {
            return noopPlan(makeResult(emptyPlacedCounts(), 0, false, deferredEmptyReason ?? 'already-supported'));
        }
        deferredEmptyReason ??= 'already-supported';
    }

    const preResolvedCandidates = new WeakSet<CandidatePoint>();
    if (resolvedMesh) {
        const initNormalTips: Vec3[] = [];
        const initAnchorZeroTips: Vec3[] = [];
        for (const c of candidates) {
            if (c.preResolved === true || (c.gridPoint && c.tipNormal && c.tipNormal.z < 0)) continue;
            if (c.source === 'minima' || c.source === 'intersection') initAnchorZeroTips.push(c.tipPos);
            else initNormalTips.push(c.tipPos);
        }
        if (initNormalTips.length >= 8) {
            prefetchSurfaceNormalsForTips(resolvedMesh, autoSettings, initNormalTips, synthesisOpts);
        }
        if (initAnchorZeroTips.length >= 8) {
            prefetchSurfaceNormalsForTips(resolvedMesh, autoSettings, initAnchorZeroTips, synthesisOpts, { anchorAtRadiusZero: true });
        }
        for (const c of candidates) {
            let resolvedHit = c.preResolved === true;
            if (!resolvedHit && !(c.gridPoint && c.tipNormal && c.tipNormal.z < 0)) {
                const resolved = resolveSurfaceNormal(
                    c.tipPos,
                    resolvedMesh,
                    synthesisOpts,
                    (c.source === 'minima' || c.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
                );
                c.tipNormal = resolved.normal;
                if (resolved.rawNormal) c.surfaceNormal = resolved.rawNormal;
                if (resolved.synthesisRegime) c.synthesisRegime = resolved.synthesisRegime;
                if (resolved.hit) {
                    const keepDiscreteAnchor = c.source !== 'overhang'
                        && !c.gridPoint
                        && (
                            Math.hypot(resolved.point.x - c.tipPos.x, resolved.point.y - c.tipPos.y) > 0.22
                            || Math.abs(resolved.point.z - c.tipPos.z) > 0.10
                        );
                    if (!keepDiscreteAnchor) {
                        c.tipPos = resolved.point;
                        c.zHeight = resolved.point.z;
                    }
                    resolvedHit = true;
                }
            }
            if (c.preResolved === true || (!c.gridPoint && resolvedHit)) {
                preResolvedCandidates.add(c);
            }
        }
    }

    // ------------------------------------------------------------------
    // 2c. Phase 1c: Representative-layer Voronoi traction optimization
    //     Runs after normal resolution so Pass C's global cross-region
    //     pruner reads exact underside angles and normal compatibility,
    //     and before tip capping so pruned candidates skip SDF probes.
    // ------------------------------------------------------------------
    let tractionStats: TractionOptimizationStats | undefined;
    // Plan-level so the forest report can carry them: the add pass itself sits
    // inside a placement block that closes before the report.
    let forceBudgetAdds = 0;
    let forceBudgetAttempts = 0;
    let forceBudgetAugmentedAttempts = 0;
    let forceBudgetAugmentedPlaced = 0;
    // The pre-placement topple evaluation already sampled this mesh at the print
    // layer height; the frame report must use the same profile even when the
    // traction pass does not run (no overhang islands), or it falls back to the
    // single synthetic layer and a coarse peel curve.
    let tractionProfile: RepresentativeLayerProfile | undefined = toppleProfile;
    if (overhangIslands.length > 0 && candidates.length > 0) {
        const tractionResult = optimizeContactsByTraction(
            candidates,
            eligible,
            autoSettings,
            resolvedMesh,
            modelId,
            {
                layerHeightMm,
                profile: toppleProfile,
                cavityMesh,
                supportStrengthMpa,
            },
        );
        candidates = tractionResult.candidates;
        tractionStats = tractionResult.stats;
        tractionProfile = tractionResult.profile;
        if (tractionResult.cvtMovedCandidates) {
            for (const moved of tractionResult.cvtMovedCandidates) {
                preResolvedCandidates.delete(moved);
                delete moved.preResolved;
                delete moved.surfaceNormal;
                delete moved.synthesisRegime;
            }
        }
        if (resolvedMesh) {
            const cvtNormalTips: Vec3[] = [];
            const cvtAnchorZeroTips: Vec3[] = [];
            for (const c of candidates) {
                if (preResolvedCandidates.has(c)) continue;
                if (c.source === 'minima' || c.source === 'intersection') cvtAnchorZeroTips.push(c.tipPos);
                else cvtNormalTips.push(c.tipPos);
            }
            if (cvtNormalTips.length >= 8) {
                prefetchSurfaceNormalsForTips(resolvedMesh, autoSettings, cvtNormalTips, synthesisOpts);
            }
            if (cvtAnchorZeroTips.length >= 8) {
                prefetchSurfaceNormalsForTips(resolvedMesh, autoSettings, cvtAnchorZeroTips, synthesisOpts, { anchorAtRadiusZero: true });
            }
            for (const c of candidates) {
                if (!preResolvedCandidates.has(c)) {
                    const resolved = resolveSurfaceNormal(
                        c.tipPos,
                        resolvedMesh,
                        synthesisOpts,
                        (c.source === 'minima' || c.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
                    );
                    c.tipNormal = resolved.normal;
                    if (resolved.rawNormal) c.surfaceNormal = resolved.rawNormal;
                    if (resolved.synthesisRegime) c.synthesisRegime = resolved.synthesisRegime;
                    if (resolved.hit) {
                        const keepDiscreteAnchor = c.source !== 'overhang'
                            && !c.gridPoint
                            && (
                                Math.hypot(resolved.point.x - c.tipPos.x, resolved.point.y - c.tipPos.y) > 0.22
                                || Math.abs(resolved.point.z - c.tipPos.z) > 0.10
                            );
                        if (!keepDiscreteAnchor) {
                            c.tipPos = resolved.point;
                            c.zHeight = resolved.point.z;
                        }
                        if (!c.gridPoint) {
                            preResolvedCandidates.add(c);
                        }
                    }
                }
            }
            if (!placementPolicy.supportAllIslands && placementPolicy.suppressTrivialOverhangLedges) {
                const backedOverhangs = overhangIslands.filter(
                    (oh) =>
                        !oh.steepFlat
                        && !oh.interior
                        && !oh.isDetached
                        && !oh.startIsland
                        && ((oh.coreBackedFraction ?? 0) >= 0.25 || (oh.maxCantileverStandoffMm !== undefined && (oh.areaMm2 ?? 0) <= 25)),
                );
                if (backedOverhangs.length > 0) {
                    candidates = candidates.filter((c) => {
                        if (!c.gridPoint || c.source !== 'overhang' || c.snappedMicroIslandId) return true;
                        const oh = backedOverhangs.find(
                            (r) => c.id.includes(`-${r.id}-`) || c.id.endsWith(`-${r.id}`) || c.id === r.id,
                        );
                        if (!oh) return true;
                        const rawN = c.surfaceNormal ?? c.tipNormal;
                        const rLen = Math.hypot(rawN.x, rawN.y, rawN.z);
                        const localAngleDeg = rLen > 1e-6
                            ? (Math.acos(Math.min(1, Math.abs(rawN.z) / rLen)) * 180) / Math.PI
                            : (oh.overhangAngleDeg ?? 0);
                        const wLedge = placementPolicy.maxSelfSupportingLedgeMm(localAngleDeg);
                        if (!(wLedge > 0)) return true;
                        return measureCandidateCantileverStandoffMm(c.tipPos, rawN, resolvedMesh, effectiveLayerHeightMm) > wLedge;
                    });
                }
            }
        }
        if (tractionStats.added > 0 || tractionStats.pruned > 0 || tractionStats.representativeLayers > 0) {
            console.log(LOG_PREFIX,
                `Step 2c (Traction Voronoi): ${tractionStats.representativeLayers} rep layers ` +
                `(peak ${tractionStats.peakCrossSectionMm2.toFixed(0)}mm²) · ` +
                `+${tractionStats.added} added, −${tractionStats.pruned} pruned → ${candidates.length} candidates`);
        }
    }
    // Always slice the representative-layer profile whenever the mesh exists,
    // even on lifted pure-discrete models with 0 overhang islands and 0 bearing area,
    // so force budget and Phase 5 FEA evaluate real cross-section peel demand.
    if (!tractionProfile && resolvedMesh) {
        tractionProfile = getCachedRepresentativeLayers(resolvedMesh, layerHeightMm, cavityMesh);
    }

    if (resolvedMesh) {
        applyContactTipCaps(candidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
    }

    // ------------------------------------------------------------------
    // 3. Place candidates through the standard pipeline
    // ------------------------------------------------------------------
    // Each candidate goes through resolveNormal → buildTrunkData →
    // decideGridPlacement.  State is committed after each placement so
    // subsequent candidates see existing supports (enabling organic
    // tree fan-out via grid occupancy).

    console.log(LOG_PREFIX,
        `Mesh for ${modelId}: ${resolvedMesh ? 'available (pathfinding + SDF active)' : 'UNAVAILABLE (supports route straight, no collision avoidance)'}`);

    const gridEnabled = effectiveGrid?.enabled;
    console.log(LOG_PREFIX,
        `Structure style: ${autoSettings.structureStyle}` +
        (latticeScaffoldMode ? ` (${autoSettings.latticeSpacingMm}mm scaffold)` : ' (organic tree)'));

    // ── Model sizing context (mesh volume/extent for the sizing terms) ──
    let modelCtx: ModelSizingContext | undefined;
    if (resolvedMesh) {
        const bbox = new THREE.Box3().setFromObject(resolvedMesh);
        const size = new THREE.Vector3();
        bbox.getSize(size);
        const outerVolMm3 = resolvedMesh ? computeMeshVolumeMm3(resolvedMesh) : 0;
        const cavityBaked = Boolean(resolvedMesh && cavityMesh && isCavityBakedInMesh(resolvedMesh, cavityMesh));
        const cavityVolMm3 = cavityMesh && !cavityBaked ? computeMeshVolumeMm3(cavityMesh) : 0;
        const modelVolumeMm3 = Math.max(0, outerVolMm3 - cavityVolMm3);
        const rawGrid = effectiveGrid;
        const clampedSizingGrid = rawGrid?.enabled && rawGrid.spacingMm
            ? { ...rawGrid, spacingMm: Math.min(6.0, Math.max(2.0, rawGrid.spacingMm)) }
            : rawGrid;
        modelCtx = {
            modelVolumeMm3,
            modelZMaxMm: bbox.max.z,
            totalCandidates: estimateHostCount(candidates, clampedSizingGrid),
            // The print's own geometric scale, as oriented: a part rotated to
            // stand taller is the part the supports have to hold.
            modelSizeMm: size.length(),
        };
        const f = modelSizingFactors(modelCtx, autoSettings);
        console.log(LOG_PREFIX,
            `Sizing: model ${f.sizeMm.toFixed(0)}mm · ${(modelCtx.modelVolumeMm3 * RESIN_DENSITY_G_PER_MM3).toFixed(0)}g · ` +
            `${f.loadShareG.toFixed(2)}g/support (${modelCtx.totalCandidates} candidates) → ` +
            `size ×${f.sizeFactor.toFixed(2)}, load ×${f.loadFactor.toFixed(2)}, ` +
            `trunk ×${(f.sizeFactor * f.loadFactor).toFixed(2)} over the profile band`);
    }

    const buildPlacementSessionSettings = (): PlacementSessionSettings => {
        const band = activeSizingBand(autoSettings);
        const devTools = appSettings.devTools;
        return {
            shaftDiameterMm: band.shaftDiameterMm,
            tipContactDiameterMm: band.tipContactDiameterMm,
            tipBodyDiameterMm: appSettings.tip.bodyDiameterMm,
            tipLengthMm: band.tipLengthMm,
            tipPenetrationMm: band.tipPenetrationMm,
            rootsDiameterMm: band.rootDiameterMm,
            rootsDiskHeightMm: band.rootDiskHeightMm,
            rootsConeHeightMm: band.rootConeHeightMm,
            tipConeAngleMode: appSettings.tip.coneAngleMode ?? 'normal',
            tipAdaptiveConeAngleOffsetDeg: appSettings.tip.adaptiveConeAngleOffsetDeg ?? 30,
            memberHostShaftRatio: autoSettings.memberHostShaftRatio,
            normalSynthesisMode: effective.mode,
            leafCapOrbit: effective.leafCapOrbit,
            leafRimSlackDeg: effective.leafRimSlackDeg,
            edgeSafeguards: effective.edgeSafeguards,
            gridEnabled: Boolean(effectiveGrid.enabled),
            gridMinBranchAngleDeg: effectiveGrid.minBranchAngleDeg ?? DEFAULT_GRID_MIN_BRANCH_ANGLE_DEG,
            maxMemberAngleFromVerticalDeg: memberMaxAngleFromVerticalDeg(false),
            normalSampleRadiusScale: devTools?.normalSampleRadiusScale ?? null,
            normalFlatThresholdDeg: devTools?.normalFlatThresholdDeg ?? null,
            normalCreaseThresholdDeg: devTools?.normalCreaseThresholdDeg ?? null,
            normalDeadbandScale: devTools?.normalDeadbandScale ?? null,
            blockedTriangleIndices: [...getSupportBlockedTriangles(modelId)],
        };
    };
    const getPlacementSession = (): PlacementSessionHandle | null => {
        if (placementSession) return placementSession;
        if (placementSessionUnavailable) return null;
        if (!isNativePlacementSessionAvailable(resolvedMesh)) {
            placementSessionUnavailable = true;
            return null;
        }
        const cacheKey = resolvedMesh
            ? getOrCreateSDFCache(resolvedMesh).getNativeQueryContext()?.cacheKey
            : undefined;
        if (!cacheKey) {
            placementSessionUnavailable = true;
            return null;
        }
        const handle = createNativePlacementSession({
            cacheKey,
            modelId,
            settings: buildPlacementSessionSettings(),
            gridHostIds: [...gridHostIds],
            draft: buildDraftSnapshotDto(draft, modelId),
            version: draftVersion(draft),
        });
        if (!handle) {
            placementSessionUnavailable = true;
            return null;
        }
        placementSession = handle;
        return handle;
    };
    const discardPlacementSession = () => {
        if (placementSession) {
            destroyNativePlacementSession(placementSession);
            placementSession = null;
        }
        placementSessionUnavailable = true;
    };
    const runNativeFanBatch = (
        jobs: readonly PlacementSessionFanPlaceJob[],
    ): { results: FanLeafResult[]; draft: SupportState } | null => {
        if (jobs.length === 0) return null;
        const handle = getPlacementSession();
        if (!handle) return null;
        try {
            if (!syncNativePlacementDraft(handle, draft, buildPlacementSessionSettings(), modelId)) {
                discardPlacementSession();
                return null;
            }
            const response = nativeFanPlaceBatch(handle, jobs, { stopOnFailure: true });
            if (!response) {
                discardPlacementSession();
                return null;
            }
            const next = applyPlacementDelta(
                draft,
                response.delta,
                tipIndex,
                activeBand.tipContactDiameterMm,
                appSettings,
            );
            return {
                results: response.results.map((result) => fanLeafResultFromNative(result, next)),
                draft: next,
            };
        } catch (error) {
            console.warn(LOG_PREFIX,
                `Native fan batch failed: ${error instanceof Error ? error.message : String(error)}`);
            discardPlacementSession();
            return null;
        }
    };

    const placed = emptyPlacedCounts();
    /**
     * How many hosts the run has placed, for the per-support mass share. Read
     * off the declared host types rather than naming one, so a second hostable
     * type counts and a renamed one keeps working.
     */
    const placedHostCount = () =>
        GRID_HOST_TYPES.reduce((total, descriptor) => total + (placed[descriptor.id] ?? 0), 0);
    let rejectedCount = 0;

    // A placement whose kind is one of these is a model-to-model bridge: the
    // set is whichever types registered a bridge builder, which is the same
    // registry fact `buildCavityBridge` resolves its kind from.
    const bridgingTypes = contactBridgeTypes();

    // Placement-path diagnostics: where each placed trunk came from and why
    // non-fanned candidates didn't fan/merge. Pure counts — no physics.
    const diagnostics: PlacementDiagnostics = {
        candidatesBySource: { voxel: 0, minima: 0, intersection: 0, overhang: 0, stabilization: 0, reinforcement: 0 },
        hostsByKind: { gridInfill: 0, coverageFill: 0, standalone: 0 },
        fanRefusals: {},
        mergeRefusals: {},
        gridFallbacks: 0,
        cavityFallbacks: [],
    };
    // Consolidation (chunk fanning) refusal tallies — hoisted so the forest
    // report can surface them even when the resize pass re-scopes.
    const conRefusals: Partial<Record<FanLeafRefusal, number>> = {};
    const consolidationAttemptedHosts = new Set<string>();
    const consolidationBlockedHosts = new Set<string>();
    const consolidationLeafIds = new Set<string>();
    let consolidationConvertedLeaves = 0;
    let consolidationConvertedBranches = 0;
    // Trunk id → origin kind, so the consolidation pass can adjust the tallies
    // when it converts a standalone grid pillar into a fan leaf.
    const hostOriginById = new Map<string, 'gridInfill' | 'coverageFill'>();
    // Per-placed-entity ledger for the Forest Report (display id, sizing inputs).
    let forestLedger: ForestLedgerEntry[] = [];
    const slimSpikeCandidateIds = new Set<string>();
    const spikeTwigEntityIds = new Set<string>();
    for (const tw of Object.values(draft.twigs ?? {})) {
        if (tw.modelId === modelId && (tw.origin === 'spike' || tw.origin === 'stabilizer')) {
            spikeTwigEntityIds.add(tw.id);
        }
    }

    // Analytics accumulators
    const presets = { detail: 0, structure: 0, anchor: 0 };
    const rejectionReasons: Record<string, number> = {};

    // Step 3 is wrapped in a rollback guard: state is committed per-candidate,
    // so an uncaught failure mid-run would otherwise leave partial supports in
    // the store with no history entry to undo them.
    let analytics!: AutoPlaceAnalytics;
    try {
    // Per-candidate placement, shared by the main pass and the coverage
    // convergence (gap-fill) passes. Each placement advances the local draft
    // (no store commit) so later candidates see earlier supports.
    timingEnd('support-filter');
    reportPhase('Filtering supports', 1, 1);
    reportPhase('Placing supports', 0, candidates.length);
    if (resolvedMesh && candidates.length > 0) {
        try {
            const routerSdf = getOrCreateSDFCache(resolvedMesh);
            routerSdf.refreshMatrix();
            routerSdf.enableColumnMap(
                columnClearanceMm(getSettings().shaft.diameterMm),
                COLUMN_MAP_CELL_MM,
            );
        } catch (e) {
            console.warn(LOG_PREFIX, `Column clearance map prebuild skipped: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    timingStart('placement');

    const placeOne = (candidate: CandidatePoint, deferTrunkError = false): string => {
        try {
            let activeCandidate = candidate;
            let result = placeOneCandidate(activeCandidate, draft, autoSettings, gridHostIds, resolvedMesh, modelCtx, false, preResolvedCandidates, deferTrunkError, cavityTester, synthesisOpts, tipIndex);
            if (deferTrunkError && result.kind === 'reject' && result.rejectedReason === 'trunk_build_error') {
                return 'defer_rescue';
            }
            const isProtectedCand = isPolicyProtectedCandidate(activeCandidate, placementPolicy);
            const canPerturbReason =
                result.rejectedReason !== 'already_supported'
                || (
                    isProtectedCand
                    && !collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true }).some((t) =>
                        Math.hypot(
                            t.x - activeCandidate.tipPos.x,
                            t.y - activeCandidate.tipPos.y,
                            t.z - activeCandidate.tipPos.z,
                        ) <= 0.18,
                    )
                );
            if (
                result.kind === 'reject'
                && canPerturbReason
                && !activeCandidate.gridPoint
                && (activeCandidate.source === 'voxel' || activeCandidate.source === 'minima' || activeCandidate.source === 'intersection')
                && resolvedMesh
            ) {
                const useExtended =
                    activeCandidate.source === 'minima'
                    || activeCandidate.source === 'intersection'
                    || isProtectedCand;
                const perturbations = generateDiskCoveringPerturbations({
                    originPos: activeCandidate.tipPos,
                    tipDiameterMm: activeCandidate.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                    mesh: resolvedMesh,
                    synthesisOptions: synthesisOpts,
                    tipIndex,
                    extendedSearch: useExtended,
                    relaxedConflictPacking: isProtectedCand,
                });
                const perturbationSdf = getOrCreateSDFCache(resolvedMesh);
                perturbationSdf.refreshMatrix();
                for (const p of perturbations) {
                    const perturbedCandidate: CandidatePoint = {
                        ...activeCandidate,
                        tipPos: p.pos,
                        tipNormal: p.synthNormal,
                        surfaceNormal: p.rawNormal,
                        ...(p.synthesisRegime ? { synthesisRegime: p.synthesisRegime } : {}),
                        zHeight: p.pos.z,
                        preResolved: true,
                    };
                    // A retry moves the contact to a new face; re-measure that
                    // face's free width instead of carrying the seed's cap.
                    applyContactTipCap(
                        perturbedCandidate,
                        perturbationSdf,
                        autoSettings.tipContactMarginScale,
                        autoSettings,
                    );
                    preResolvedCandidates.add(perturbedCandidate);
                    const retryRes = placeOneCandidate(
                        perturbedCandidate,
                        draft,
                        autoSettings,
                        gridHostIds,
                        resolvedMesh,
                        modelCtx,
                        false,
                        preResolvedCandidates,
                        deferTrunkError,
                        cavityTester,
                        synthesisOpts,
                        tipIndex,
                    );
                    if (retryRes.kind !== 'reject') {
                        activeCandidate = perturbedCandidate;
                        result = retryRes;
                        break;
                    }
                }
            }
            if (result.kind === 'reject' && result.rejectedReason === 'trunk_build_error'
                && !trunkErrorBacklogIds.has(activeCandidate.id)) {
                trunkErrorBacklogIds.add(activeCandidate.id);
                trunkErrorBacklog.push(activeCandidate);
            }
            draft = result.draft;
            // A fan host is a type whose shaft the pool offers, which is what
            // `canBeGridHost` declares. Recorded so later candidates fan to a
            // grid-placed host only up close.
            const placedTypeId = result.kind === 'reject' ? null : result.kind;
            const placedAGridHost = placedTypeId !== null
                && getSupportTypeDescriptor(placedTypeId).canBeGridHost;
            if (candidate.gridPoint && placedAGridHost && result.entityId) {
                gridHostIds.add(result.entityId);
            }
            if (result.kind === 'reject') {
                rejectedCount++;
                if (result.rejectedReason) {
                    rejectionReasons[result.rejectedReason] = (rejectionReasons[result.rejectedReason] ?? 0) + 1;
                }
            } else {
                placed[result.kind]++;
                if (result.gridFallback) diagnostics.gridFallbacks++;
                if (bridgingTypes.includes(result.kind)) {
                    // Cavity fallback: the trunk could not reach the plate, so
                    // we bridged model-to-model. Report WHERE, so avoidable
                    // bridges are visible instead of buried in a count.
                    diagnostics.cavityFallbacks.push({
                        id: candidate.id,
                        kind: result.kind,
                        tip: candidate.tipPos,
                        fanRefusal: result.cavityFanRefusal,
                    });
                }
            }
            if (result.preset) presets[result.preset]++;

            // Placement-path diagnostics: where each candidate ended up.
            diagnostics.candidatesBySource[candidate.source] =
                (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
            if (placedAGridHost && result.entityId) {
                if (candidate.gridPoint) {
                    diagnostics.hostsByKind.gridInfill++;
                    hostOriginById.set(result.entityId, 'gridInfill');
                } else {
                    diagnostics.hostsByKind.standalone++;
                }
            }
            if (result.fanRefusal) {
                diagnostics.fanRefusals[result.fanRefusal] = (diagnostics.fanRefusals[result.fanRefusal] ?? 0) + 1;
            }
            if (result.mergeRefusal) {
                diagnostics.mergeRefusals[result.mergeRefusal] = (diagnostics.mergeRefusals[result.mergeRefusal] ?? 0) + 1;
            }
            if (result.kind !== 'reject' && result.entityId) {
                if (isLedgerKind(result.kind)) {
                    forestLedger.push({
                        displayId: candidate.id,
                        kind: result.kind,
                        entityId: result.entityId,
                        ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
                        areaMm2: candidate.islandAreaMm2,
                        zHeight: candidate.zHeight,
                        preset: result.preset ?? presetForArea(candidate.islandAreaMm2),
                        bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                    });
                } else {
                    // The ledger covers the types auto-placement produces. A new
                    // one reaching here is a wiring gap, not a placement result.
                    console.warn(LOG_PREFIX, `Placed ${result.kind} has no Forest Report column; omitted from the ledger.`);
                }
            }
            return result.kind;
        } catch (e) {
            rejectedCount++;
            rejectionReasons['exception'] = (rejectionReasons['exception'] ?? 0) + 1;
            console.warn(LOG_PREFIX,
                `Exception placing ${candidate.id}: ${e instanceof Error ? e.message : String(e)}`);
            return 'reject';
        }
    };

    // ── Phase 2: Cluster-First Tree Synthesis ────────────────────────
    // Partition candidates into near-plate/interior, well-spaced plate-clear
    // trunk anchors, clustered members, and vertically occluded contacts.
    // Placing ALL trunk anchors first builds a sparse, well-spaced skeleton
    // before any leaves or branches are attached.
    const synthesisGridConfig: TreeSynthesisGridConfig | undefined = undefined;
    const synthesisMaxAngleDeg = memberMaxAngleFromVerticalDeg(false);

    // Pre-Phase-2 selective G1-G4 Spike Auto-Twig routing (`Q8(a)`):
    // Body-proximal spikes partition into Pass 2b `spikeTwigQueue` before
    // `synthesizeTreeClusters` so they never spawn Trunk flagpoles; G4-failing
    // open-plate spikes stay in `clusterCandidates` marked in `slimSpikeCandidateIds`.
    interface SpikeTwigTask {
        candidate: CandidatePoint;
        tipDiameterMm: number;
        bridge: ProbeAngledShortBridgeResult;
        axisNormal: Vec3;
        idx: number;
    }
    const spikeTwigQueue: SpikeTwigTask[] = [];
    const clusterCandidates: CandidatePoint[] = [];
    const spikeSdf = resolvedMesh ? getOrCreateSDFCache(resolvedMesh) : null;
    if (spikeSdf) spikeSdf.refreshMatrix();
    const stickVsTwigCutoffMm = getSettings().meshToMesh?.stickVsTwigCutoffMm ?? 5.0;
    const defaultSpikeBandTipDiaMm = activeSizingBand(autoSettings).tipContactDiameterMm;

    if (resolvedMesh && spikeSdf) {
        candidates.forEach((c, idx) => {
            if (
                !c.backsOverhangRegion
                && overhangIslands.length > 0
                && c.source !== 'overhang'
                && !c.gridPoint
                && !c.interior
                && c.islandAreaMm2 <= 0.65
            ) {
                for (const oh of overhangIslands) {
                    const maxOhZ = oh.maxZ ?? oh.baseZ;
                    if (c.tipPos.z < oh.baseZ - 0.55 || c.tipPos.z > maxOhZ + 0.55) continue;
                    const voxels = oh.contactVoxels;
                    let matchedSolidOh = false;
                    if (voxels && voxels.count > 0) {
                        for (let vi = 0; vi < voxels.count; vi++) {
                            const vx = footprintX(voxels, vi);
                            const vy = footprintY(voxels, vi);
                            const dx = c.tipPos.x - vx;
                            const dy = c.tipPos.y - vy;
                            if (dx * dx + dy * dy > 1.8 * 1.8) continue;
                            const vz = footprintZ(voxels, vi) ?? oh.baseZ;
                            if (Math.abs(c.tipPos.z - vz) > 0.45) continue;
                            if (hasSolidSurfaceBridge(resolvedMesh, c.tipPos, { x: vx, y: vy, z: vz })) {
                                matchedSolidOh = true;
                                break;
                            }
                        }
                    } else {
                        const dx = c.tipPos.x - oh.contact.x;
                        const dy = c.tipPos.y - oh.contact.y;
                        if (
                            dx * dx + dy * dy <= 1.8 * 1.8
                            && Math.abs(c.tipPos.z - oh.contact.z) <= 0.45
                            && hasSolidSurfaceBridge(resolvedMesh, c.tipPos, oh.contact)
                        ) {
                            matchedSolidOh = true;
                        }
                    }
                    if (matchedSolidOh) {
                        c.backsOverhangRegion = true;
                        break;
                    }
                }
            }
            const route = classifyAndRouteSpikeTwig(c, {
                mesh: resolvedMesh,
                sdf: spikeSdf,
                draft,
                tipIndex,
                defaultTipDiameterMm: defaultSpikeBandTipDiaMm,
                stickVsTwigCutoffMm,
            });
            if (route.kind === 'twig') {
                spikeTwigQueue.push({
                    candidate: c,
                    tipDiameterMm: route.tipDiameterMm,
                    bridge: route.bridge,
                    axisNormal: route.axisNormal,
                    idx,
                });
                return;
            }
            if (route.kind === 'spike_open_fallback') {
                c.tipDiameterMm = Math.max(
                    MIN_CONTACT_TIP_DIAMETER_MM,
                    Math.min(c.tipDiameterMm ?? route.tipDiameterMm, 0.28),
                );
                slimSpikeCandidateIds.add(c.id);
            }
            clusterCandidates.push(c);
        });
        spikeTwigQueue.sort((a, b) =>
            (a.candidate.tipPos.z - b.candidate.tipPos.z)
            || (a.candidate.tipPos.x - b.candidate.tipPos.x)
            || (a.candidate.tipPos.y - b.candidate.tipPos.y)
            || (a.idx - b.idx),
        );
    } else {
        clusterCandidates.push(...candidates);
    }

    const peakPeelAreaMm2 = tractionProfile?.peakAreaMm2 ?? 0;
    const maxOverhangAreaMm2 = overhangIslands.reduce((m, isl) => Math.max(m, isl.areaMm2 ?? 0), 0);
    const areaSignalMm2 = Math.max(peakPeelAreaMm2, maxOverhangAreaMm2);
    const largeFaceLoadFactor = Math.max(0, Math.min(1, (areaSignalMm2 - 200) / 800));
    const baseOrganicFanReachMm = Math.max(autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM, CONSOLIDATION_FAN_RADIUS_MM);
    const dynamicFanReachMm = baseOrganicFanReachMm
        - (baseOrganicFanReachMm - Math.min(baseOrganicFanReachMm, 5.0)) * largeFaceLoadFactor;
    const baseMaxChunk = Math.min(autoSettings.maxAttachmentsPerTrunk, MAX_CONSOLIDATION_CONTACTS_PER_CHUNK);
    const dynamicGridMaxChunk = Math.max(
        4,
        Math.round(baseMaxChunk - (baseMaxChunk - Math.min(baseMaxChunk, 5)) * largeFaceLoadFactor),
    );

    const treePlan = synthesizeTreeClusters(clusterCandidates, {
        maxAngleFromVerticalDeg: synthesisMaxAngleDeg,
        maxReachMm: dynamicFanReachMm,
        maxAttachmentsPerTrunk: Math.min(autoSettings.maxAttachmentsPerTrunk, dynamicGridMaxChunk),
        minTrunkSpacingMm: MIN_TRUNK_SPACING_MM,
        shaftDiameterMm: activeSizingBand(autoSettings).shaftDiameterMm,
        grid: synthesisGridConfig,
        preserveLatticeNodes: false,
        preserveGridColumns,
        allowTwoLevelCrowns: true,
        mesh: resolvedMesh ?? undefined,
    });

    const occludedRescueQueue: CandidatePoint[] = [...treePlan.occludedQueue];
    /** Candidates a trunk build refused and that were not already deferred to
     *  the rescue queue; retried as wide fans after gap-fill. */
    const trunkErrorBacklog: CandidatePoint[] = [];
    const trunkErrorBacklogIds = new Set<string>();
    let placementIndex = 0;
    const placementTotal = candidates.length;
    const tickProgress = () => {
        if (onProgress !== undefined
            && (placementIndex % 16 === 0 || placementIndex + 1 === placementTotal)) {
            onProgress(autoPlaceProgress('Placing supports', placementIndex + 1, placementTotal));
        }
        placementIndex++;
    };

    // Pass 2a: Near-plate overrides (stumps / interior bridges) + ALL cluster trunk anchors.
    // Track anchorId -> placed hostId so Pass 2b can target each member's
    // assigned cluster trunk first before searching the wider skeleton.
    const anchorHostIdByCandidateId = new Map<string, string>();
    perfMark('placement:trunks');
    prefetchPlacementCandidateCones(
        resolvedMesh,
        autoSettings,
        [...treePlan.nearPlate, ...treePlan.trunkAnchors],
        synthesisOpts,
    );
    for (const candidate of treePlan.nearPlate) {
        tickProgress();
        const outcome = placeOne(candidate, Boolean(resolvedMesh && !candidate.interior));
        if (outcome === 'defer_rescue') {
            occludedRescueQueue.push(candidate);
        }
    }
    for (const anchor of treePlan.trunkAnchors) {
        tickProgress();
        const prevLedgerLen = forestLedger.length;
        const outcome = placeOne(anchor, Boolean(resolvedMesh));
        if (outcome === 'defer_rescue') {
            occludedRescueQueue.push(anchor);
        } else if (forestLedger.length > prevLedgerLen) {
            const placedEntry = forestLedger[forestLedger.length - 1];
            if (placedEntry.kind === 'trunk') {
                anchorHostIdByCandidateId.set(anchor.id, placedEntry.entityId);
            }
        }
    }

    // Pass 2b (Spikes): Route G1-G4 passing spikes directly to uniform slim Auto-Twigs
    // (`Q8(a)` >= 0.22 mm input -> >= 0.198 mm physical) with Pen-A1 + dual-disk C1 guards.
    if (spikeTwigQueue.length > 0 && resolvedMesh) {
        const bandTipDiaMm = activeSizingBand(autoSettings).tipContactDiameterMm;
        const maxSpanMm = Math.min(stickVsTwigCutoffMm, 5.0);
        for (const task of spikeTwigQueue) {
            tickProgress();
            const { candidate, tipDiameterMm, axisNormal } = task;
            if (isSupportBlockedContactPoint(modelId, resolvedMesh, candidate.tipPos.x, candidate.tipPos.y, candidate.tipPos.z)) continue;
            const clampedTipDiaMm = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, tipDiameterMm);
            const twigRadiusMm = (clampedTipDiaMm * 0.9) * 0.5;
            let activeBridge: ProbeAngledShortBridgeResult | null = task.bridge;

            const aConflicted = Boolean(tipIndex.findConflict(candidate.tipPos, axisNormal, twigRadiusMm));
            if (aConflicted) {
                activeBridge = null;
            } else {
                const bConflicted = Boolean(tipIndex.findConflict(activeBridge.bPos, activeBridge.bNormal, twigRadiusMm));
                const crosses = leafConeCrossesSupports(
                    candidate.tipPos,
                    activeBridge.bPos,
                    twigRadiusMm,
                    twigRadiusMm,
                    draft,
                    null,
                    { marginMm: 0.05 },
                );
                if (bConflicted || crosses) {
                    activeBridge = probeAngledShortBridge({
                        mesh: resolvedMesh,
                        sdf: spikeSdf ?? undefined,
                        aPos: candidate.tipPos,
                        aNormal: axisNormal,
                        twigRadiusMm,
                        minSpanMm: 0.8,
                        maxSpanMm,
                        minDropZMm: 0.50,
                        maxCantDeg: 45,
                        requireInteriorBacking: true,
                        isBridgeClear: (a, b, bNorm) =>
                            !tipIndex.findConflict(a, axisNormal, twigRadiusMm)
                            && !tipIndex.findConflict(b, bNorm, twigRadiusMm)
                            && !leafConeCrossesSupports(a, b, twigRadiusMm, twigRadiusMm, draft, null, { marginMm: 0.05 }),
                    });
                }
            }

            if (activeBridge
                && !isSupportBlockedContactPoint(modelId, resolvedMesh, activeBridge.bPos.x, activeBridge.bPos.y, activeBridge.bPos.z)) {
                const built = buildTwig({
                    modelId,
                    aPos: candidate.tipPos,
                    aNormal: axisNormal,
                    bPos: activeBridge.bPos,
                    bNormal: activeBridge.bNormal,
                    mesh: resolvedMesh,
                    tipContactDiameterMm: clampedTipDiaMm,
                    edgeSafeguards: effective.edgeSafeguards,
                    origin: 'spike',
                });
                if (!built.error) {
                    const twig = effective.edgeSafeguards
                        ? built.twig
                        : {
                            ...built.twig,
                            contactDiskA: stripDiskThinWallCap(built.twig.contactDiskA),
                            contactDiskB: stripDiskThinWallCap(built.twig.contactDiskB),
                        };
                    registerEntityTips(tipIndex, 'twig', twig, bandTipDiaMm);
                    spikeTwigEntityIds.add(twig.id);
                    draft = draftAddEntity(draft, 'twig', twig);
                    if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                    placed.twig++;
                    const preset = presetForArea(candidate.islandAreaMm2);
                    presets[preset]++;
                    diagnostics.candidatesBySource[candidate.source] =
                        (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
                    if (isLedgerKind('twig')) {
                        forestLedger.push({
                            displayId: candidate.id,
                            kind: 'twig',
                            entityId: twig.id,
                            ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
                            areaMm2: candidate.islandAreaMm2,
                            zHeight: candidate.zHeight,
                            preset,
                            bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                        });
                    }
                    continue;
                }
            }

            slimSpikeCandidateIds.add(candidate.id);
            occludedRescueQueue.push(candidate);
        }
    }

    perfMeasure('placement:trunks', 'placement:trunks');

    // Pass 2b: Clustered members attach directly onto the completed trunk skeleton
    // (trying their assigned cluster trunk first, then any clear skeleton host)
    // instead of spawning redundant standalone trunks.
    perfMark('placement:clustered');
    const singleHostPoolCache = new Map<string, FanShaftPoint[]>();
    const poolForSingleHost = (hostId: string | undefined): FanShaftPoint[] => {
        if (!hostId) return [];
        const cached = singleHostPoolCache.get(hostId);
        if (cached) return cached;
        const pts: FanShaftPoint[] = [];
        for (const descriptor of GRID_HOST_TYPES) {
            const coll = draft[descriptor.location.key] as unknown as Record<string, HostEntity> | undefined;
            const entity = coll?.[hostId];
            if (entity) {
                appendEntityFanShaftPoints(draft, descriptor.id, hostId, entity, pts);
                break;
            }
        }
        singleHostPoolCache.set(hostId, pts);
        return pts;
    };
    const clusterFanRadiusMm = dynamicFanReachMm;
    const clusterFanMaxAngleDeg = Math.min(
        autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
        synthesisMaxAngleDeg,
    );
    const clusterMaxAttachments = Math.min(autoSettings.maxAttachmentsPerTrunk, dynamicGridMaxChunk);
    if (resolvedMesh && treePlan.clusteredMembers.length >= 4) {
        const clusteredConeTips: Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> = [];
        for (const { candidate } of treePlan.clusteredMembers) {
            if (!candidate.interior) {
                clusteredConeTips.push({
                    tipPos: candidate.tipPos,
                    tipNormal: candidate.tipNormal,
                    tipDiameterMm: candidate.tipDiameterMm,
                });
            }
        }
        prefetchBranchConesForTips(resolvedMesh, autoSettings, clusteredConeTips, {
            resolveForFan: true,
            hostDiametersMm: hostShaftDiametersFor(draft),
        });
    }
    prefetchPlacementCandidateCones(
        resolvedMesh,
        autoSettings,
        treePlan.clusteredMembers.map(({ candidate }) => candidate),
        synthesisOpts,
        undefined,
        hostShaftDiametersFor(draft),
    );
    const clusteredMembers = treePlan.clusteredMembers;
    const recordClusteredAttached = (
        candidate: CandidatePoint,
        kind: AttachmentKind,
        entityId: string | undefined,
        preset: SizingPreset,
    ): void => {
        placed[kind]++;
        presets[preset]++;
        diagnostics.candidatesBySource[candidate.source] =
            (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
        if (entityId && isLedgerKind(kind)) {
            forestLedger.push({
                displayId: candidate.id,
                kind,
                entityId,
                ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
                areaMm2: candidate.islandAreaMm2,
                zHeight: candidate.zHeight,
                preset,
                bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
            });
        }
    };
    const fanClusteredToPool = (
        candidate: CandidatePoint,
        poolToUse: FanShaftPoint[],
        attachOrigin: SupportOrigin,
    ): FanLeafResult => poolToUse.length > 0
        ? fanLeafToHost(
            candidate.tipPos,
            candidate.modelId,
            poolToUse,
            EMPTY_FAN_HOST_ID_SET,
            `auto-cluster-${candidate.id}`,
            clusterFanRadiusMm,
            clusterFanRadiusMm,
            clusterFanMaxAngleDeg,
            clusterMaxAttachments,
            draft,
            resolvedMesh ?? undefined,
            attachOrigin,
            'nearest',
            undefined,
            undefined,
            autoSettings,
            candidate.tipDiameterMm,
            undefined,
            { tipIndex },
        )
        : { ok: false, reason: 'noHost' };
    const processClusteredJs = (
        candidate: CandidatePoint,
        preferredAnchorId: string,
        skipPreferred: boolean,
        skipFan: boolean,
    ): void => {
        const anchorsMayAttach = candidate.source !== 'stabilization'
            || autoSettings.debugSkipAutoBracing !== true;
        if (!skipFan && anchorsMayAttach && !candidate.interior) {
            const preferredHostId = anchorHostIdByCandidateId.get(preferredAnchorId);
            const targetPool = poolForSingleHost(preferredHostId);
            const attachOrigin = hostedOriginForSource(candidate.source);
            const preset = presetForArea(candidate.islandAreaMm2);
            perfMark('clustered:fan');
            let attached: FanLeafResult = skipPreferred
                ? { ok: false, reason: 'noHost' }
                : fanClusteredToPool(candidate, targetPool, attachOrigin);
            if (!attached.ok) {
                attached = fanClusteredToPool(
                    candidate,
                    collectHostFanShaftPointsNear(draft, candidate.modelId, candidate.tipPos, clusterFanRadiusMm),
                    attachOrigin,
                );
            }
            perfMeasure('clustered:fan', 'clustered:fan');
            if (attached.ok) {
                draft = attached.draft;
                recordClusteredAttached(candidate, attached.kind, attached.entityId, preset);
                return;
            }
        }
        perfMark('clustered:place');
        const outcome = placeOne(candidate, Boolean(resolvedMesh));
        perfMeasure('clustered:place', 'clustered:place');
        if (outcome === 'defer_rescue') {
            occludedRescueQueue.push(candidate);
        } else if (outcome === 'trunk') {
            // Sync fallback trunk into the skeleton pool lazily on next query.
        }
    };

    // Keep native fan batches bounded: the worker's sync RPC times out after 15 s
    // and a giant batch freezes progress until every job returns. Larger job
    // batches amortise the RPC round trip; the shaft-point cap keeps clustered
    // requests (which carry a preferred-host pool) from growing unbounded.
    const NATIVE_FAN_BATCH_MAX_JOBS = 64;
    const NATIVE_FAN_BATCH_MAX_SHAFT_POINTS = 6_000;
    const NATIVE_FAN_BATCH_PROBE_CALLS = 6;
    const NATIVE_FAN_BATCH_MIN_AVG_JOBS = 8;
    const CLUSTERED_NATIVE_BUDGET_MS = 1_500;
    const RESCUE_NATIVE_BUDGET_MS = 1_000;
    let clusteredIndex = 0;
    let clusteredNativeDisabled = false;
    let clusteredNativeMs = 0;
    let clusteredNativeCalls = 0;
    let clusteredNativeJobs = 0;
    while (clusteredIndex < clusteredMembers.length) {
        const first = clusteredMembers[clusteredIndex];
        if (placementSessionUnavailable || clusteredNativeDisabled) {
            tickProgress();
            processClusteredJs(first.candidate, first.preferredAnchorId, false, false);
            clusteredIndex++;
            continue;
        }
        const firstEligible = (first.candidate.source !== 'stabilization'
            || autoSettings.debugSkipAutoBracing !== true)
            && !first.candidate.interior;
        if (!firstEligible) {
            tickProgress();
            processClusteredJs(first.candidate, first.preferredAnchorId, false, false);
            clusteredIndex++;
            continue;
        }
        const jobs: PlacementSessionFanPlaceJob[] = [];
        const batchEntries: Array<{
            candidate: CandidatePoint;
            preferredAnchorId: string;
            preset: SizingPreset;
            triedFullPool: boolean;
        }> = [];
        let batchShaftPoints = 0;
        for (let scan = clusteredIndex; scan < clusteredMembers.length; scan++) {
            if (jobs.length >= NATIVE_FAN_BATCH_MAX_JOBS) break;
            const entry = clusteredMembers[scan];
            const eligible = (entry.candidate.source !== 'stabilization'
                || autoSettings.debugSkipAutoBracing !== true)
                && !entry.candidate.interior;
            if (!eligible) break;
            const candidate = entry.candidate;
            const preferredHostId = anchorHostIdByCandidateId.get(entry.preferredAnchorId);
            const targetPool = poolForSingleHost(preferredHostId);
            const triedFullPool = targetPool.length === 0;
            if (!triedFullPool
                && jobs.length > 0
                && batchShaftPoints + targetPool.length > NATIVE_FAN_BATCH_MAX_SHAFT_POINTS) break;
            const attachOrigin = hostedOriginForSource(candidate.source);
            const job = buildNativeFanJob({
                target: candidate.tipPos,
                modelId: candidate.modelId,
                ...(triedFullPool
                    ? { shaftPoolRadiusMm: clusterFanRadiusMm }
                    : { shaftPoints: targetPool }),
                gridHostIds: EMPTY_FAN_HOST_ID_SET,
                knotIdPrefix: `auto-cluster-${candidate.id}`,
                fanRadiusMm: clusterFanRadiusMm,
                gridHostFanRadiusMm: clusterFanRadiusMm,
                maxAngleDeg: clusterFanMaxAngleDeg,
                maxAttachments: clusterMaxAttachments,
                origin: attachOrigin,
                hostOrder: 'nearest',
                autoSettings,
                tipDiameterMm: candidate.tipDiameterMm,
                tipOptions: { tipIndex },
            });
            if (!job) break;
            batchShaftPoints += targetPool.length;
            jobs.push(job);
            batchEntries.push({
                candidate,
                preferredAnchorId: entry.preferredAnchorId,
                preset: presetForArea(candidate.islandAreaMm2),
                triedFullPool,
            });
        }
        if (jobs.length === 0) {
            tickProgress();
            processClusteredJs(first.candidate, first.preferredAnchorId, false, false);
            clusteredIndex++;
            continue;
        }
        perfMark('clustered:native');
        const nativeStart = performance.now();
        const batch = runNativeFanBatch(jobs);
        clusteredNativeMs += performance.now() - nativeStart;
        perfMeasure('clustered:native', 'clustered:native');
        if (!batch) {
            clusteredNativeDisabled = true;
            tickProgress();
            processClusteredJs(first.candidate, first.preferredAnchorId, false, false);
            clusteredIndex++;
            continue;
        }
        clusteredNativeCalls++;
        clusteredNativeJobs += batch.results.length;
        if (clusteredNativeMs > CLUSTERED_NATIVE_BUDGET_MS
            || (clusteredNativeCalls >= NATIVE_FAN_BATCH_PROBE_CALLS
                && clusteredNativeJobs < clusteredNativeCalls * NATIVE_FAN_BATCH_MIN_AVG_JOBS)) {
            clusteredNativeDisabled = true;
        }
        let succeeded = 0;
        for (const result of batch.results) {
            if (!result.ok) break;
            succeeded++;
        }
        if (succeeded > 0) {
            draft = batch.draft;
            for (let i = 0; i < succeeded; i++) {
                const entry = batchEntries[i];
                const result = batch.results[i];
                if (!result.ok) break;
                tickProgress();
                recordClusteredAttached(entry.candidate, result.kind, result.entityId, entry.preset);
            }
            clusteredIndex += succeeded;
        }
        if (succeeded < batchEntries.length) {
            const failedEntry = batchEntries[succeeded];
            if (failedEntry) {
                tickProgress();
                processClusteredJs(
                    failedEntry.candidate,
                    failedEntry.preferredAnchorId,
                    true,
                    failedEntry.triedFullPool,
                );
                clusteredIndex++;
            }
        }
    }

    perfMeasure('placement:clustered', 'placement:clustered');
    perfMark('placement:upper');

    // Pass 2c: 2-level `Trunk -> Branch -> Leaf` crown synthesis for elevated
    // and occluded upper clusters (chin/snout/jaw/hilt). Routes ONE angled arm
    // Branch from a nearby clear trunk up to the cluster's anchor contact, then
    // fans close sibling contacts (<=4.5mm) as slim 2nd-level Leaves off that
    // branch's upper shaft — avoiding parallel vertical flagpoles across the model.
    if (treePlan.upperClusters.length > 0) {
        if (resolvedMesh) {
            prefetchBranchConesForTips(
                resolvedMesh,
                autoSettings,
                treePlan.upperClusters
                    .map((group) => group.anchor)
                    .filter((anchor) => !anchor.interior)
                    .map((anchor) => ({
                        tipPos: anchor.tipPos,
                        tipNormal: anchor.tipNormal,
                        tipDiameterMm: anchor.tipDiameterMm,
                    })),
                { resolveForFan: true, hostDiametersMm: hostShaftDiametersFor(draft) },
            );
        }
        for (const group of treePlan.upperClusters) {
            tickProgress();
            const anchorCand = group.anchor;
            const preferredHostId = anchorHostIdByCandidateId.get(group.preferredTrunkAnchorId);
            const preferredPool = poolForSingleHost(preferredHostId);
            const attachOrigin = hostedOriginForSource(anchorCand.source);
            const anchorPreset = presetForArea(anchorCand.islandAreaMm2);

            const tryArm = (poolToUse: FanShaftPoint[]) => poolToUse.length > 0
                ? fanLeafToHost(
                    anchorCand.tipPos,
                    anchorCand.modelId,
                    poolToUse,
                    EMPTY_FAN_HOST_ID_SET,
                    `auto-crown-arm-${anchorCand.id}`,
                    TWO_LEVEL_BRANCH_REACH_MM,
                    TWO_LEVEL_BRANCH_REACH_MM,
                    clusterFanMaxAngleDeg,
                    clusterMaxAttachments,
                    draft,
                    resolvedMesh ?? undefined,
                    attachOrigin,
                    'nearest',
                    MAX_UNBRACED_BRANCH_SPAN_MM,
                    undefined,
                    autoSettings,
                    anchorCand.tipDiameterMm,
                    undefined,
                    { tipIndex },
                )
                : ({ ok: false as const, reason: 'noHost' as const });

            let arm = tryArm(preferredPool);
            if (!arm.ok) {
                arm = tryArm(
                    collectHostFanShaftPointsNear(draft, anchorCand.modelId, anchorCand.tipPos, TWO_LEVEL_BRANCH_REACH_MM),
                );
            }

            if (arm.ok) {
                draft = arm.draft;
                placed[arm.kind]++;
                presets[anchorPreset]++;
                diagnostics.candidatesBySource[anchorCand.source] =
                    (diagnostics.candidatesBySource[anchorCand.source] ?? 0) + 1;
                if (arm.entityId && isLedgerKind(arm.kind)) {
                    forestLedger.push({
                        displayId: anchorCand.id,
                        kind: arm.kind,
                        entityId: arm.entityId,
                        ...(anchorCand.islandId ? { islandId: anchorCand.islandId } : {}),
                        areaMm2: anchorCand.islandAreaMm2,
                        zHeight: anchorCand.zHeight,
                        preset: anchorPreset,
                        bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                    });
                }

                // Fan sibling contacts as 2nd-level slim Leaves off the new Branch arm.
                const branchPool = arm.kind === 'branch' && arm.entityId
                    ? collectBranchFanShaftPoints(draft, modelId, new Set([arm.entityId]))
                    : [];
                for (const sib of group.siblings) {
                    tickProgress();
                    const sibOrigin = hostedOriginForSource(sib.source);
                    const sibPreset = presetForArea(sib.islandAreaMm2);
                    let sibAttached = branchPool.length > 0
                        ? fanLeafToHost(
                            sib.tipPos,
                            sib.modelId,
                            branchPool,
                            EMPTY_FAN_HOST_ID_SET,
                            `auto-crown-leaf-${sib.id}`,
                            MAX_LEAF_FALLBACK_SPAN_MM,
                            MAX_LEAF_FALLBACK_SPAN_MM,
                            clusterFanMaxAngleDeg,
                            Math.min(6, clusterMaxAttachments),
                            draft,
                            resolvedMesh ?? undefined,
                            sibOrigin,
                            'nearest',
                            undefined,
                            undefined,
                            autoSettings,
                            sib.tipDiameterMm,
                            undefined,
                            { tipIndex },
                        )
                        : ({ ok: false as const, reason: 'noHost' as const });
                    // If the branch shaft couldn't catch this sibling, try the main trunk skeleton.
                    const mainSkeletonPool = !sibAttached.ok
                        ? collectHostFanShaftPointsNear(
                            draft,
                            sib.modelId,
                            sib.tipPos,
                            TWO_LEVEL_BRANCH_REACH_MM,
                        )
                        : [];
                    if (!sibAttached.ok && mainSkeletonPool.length > 0) {
                        sibAttached = fanLeafToHost(
                            sib.tipPos,
                            sib.modelId,
                            mainSkeletonPool,
                            EMPTY_FAN_HOST_ID_SET,
                            `auto-crown-trunk-${sib.id}`,
                            TWO_LEVEL_BRANCH_REACH_MM,
                            TWO_LEVEL_BRANCH_REACH_MM,
                            clusterFanMaxAngleDeg,
                            clusterMaxAttachments,
                            draft,
                            resolvedMesh ?? undefined,
                            sibOrigin,
                            'nearest',
                            MAX_UNBRACED_BRANCH_SPAN_MM,
                            undefined,
                            autoSettings,
                            sib.tipDiameterMm,
                            undefined,
                            { tipIndex },
                        );
                    }
                    if (sibAttached.ok) {
                        draft = sibAttached.draft;
                        placed[sibAttached.kind]++;
                        presets[sibPreset]++;
                        diagnostics.candidatesBySource[sib.source] =
                            (diagnostics.candidatesBySource[sib.source] ?? 0) + 1;
                        if (sibAttached.entityId && isLedgerKind(sibAttached.kind)) {
                            forestLedger.push({
                                displayId: sib.id,
                                kind: sibAttached.kind,
                                entityId: sibAttached.entityId,
                                ...(sib.islandId ? { islandId: sib.islandId } : {}),
                                areaMm2: sib.islandAreaMm2,
                                zHeight: sib.zHeight,
                                preset: sibPreset,
                                bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                            });
                        }
                    } else {
                        const sibOutcome = placeOne(sib, Boolean(resolvedMesh));
                        if (sibOutcome === 'defer_rescue') occludedRescueQueue.push(sib);
                    }
                }
            } else {
                // Primary arm blocked/unreachable — fall back cleanly for anchor and siblings.
                const anchorOutcome = placeOne(anchorCand, Boolean(resolvedMesh));
                if (anchorOutcome === 'defer_rescue') occludedRescueQueue.push(anchorCand);
                for (const sib of group.siblings) {
                    tickProgress();
                    const sibOutcome = placeOne(sib, Boolean(resolvedMesh));
                    if (sibOutcome === 'defer_rescue') occludedRescueQueue.push(sib);
                }
            }
        }
    }

    perfMeasure('placement:upper', 'placement:upper');
    perfMark('placement:rescue');

    // ── Phase 3: Plate-First Occluded Rescue Ladder ──────────────────
    // (1) Wide clear-trunk branch/leaf across the completed skeleton (<=12mm),
    // (2) Silhouette offset/dogleg trunk around lower mesh (0 extra scars),
    // (3) Short cavity bridge (twig/stick <=12mm) via placeOne fallback.
    const collectModelRootPoints = (draftForRoots: SupportState = draft): Array<{ x: number; y: number }> => {
        const pts: Array<{ x: number; y: number }> = [];
        for (const r of Object.values(draftForRoots.roots)) {
            if (r.modelId === modelId) {
                pts.push({ x: r.transform.pos.x, y: r.transform.pos.y });
            }
        }
        return pts;
    };

    let rescueModelRoots = collectModelRootPoints(draft);
    let rescueModelRootsVersion = draftVersion(draft);
    const getRescueModelRoots = (draftForRoots: SupportState): Array<{ x: number; y: number }> => {
        if (draftForRoots !== draft) return collectModelRootPoints(draftForRoots);
        const curVer = draftVersion(draft);
        if (curVer !== rescueModelRootsVersion) {
            const ops = draftMutationsSince(draft, rescueModelRootsVersion);
            let updated = false;
            if (ops) {
                updated = true;
                for (const op of ops) {
                    if (op.kind === 'invalidate') {
                        updated = false;
                        break;
                    }
                    if (op.collectionKey !== 'roots') continue;
                    if (op.kind === 'addPrimitive') {
                        const r = draft.roots[op.id];
                        if (r && r.modelId === modelId) {
                            rescueModelRoots.push({ x: r.transform.pos.x, y: r.transform.pos.y });
                        }
                    } else {
                        updated = false;
                        break;
                    }
                }
            }
            if (!updated) rescueModelRoots = collectModelRootPoints(draft);
            rescueModelRootsVersion = curVer;
        }
        return rescueModelRoots;
    };

    const tryBuildSilhouetteDogleg = (candidate: CandidatePoint, draftForRoots: SupportState = draft) =>
        buildSilhouetteDoglegCore({
            candidate,
            draftForRoots,
            rootPoints: getRescueModelRoots(draftForRoots),
            resolvedMesh,
            autoSettings,
            modelCtx,
            synthesisMaxAngleDeg,
            synthesisGridConfig,
            gridEnabled: Boolean(gridEnabled),
            cavityTester,
        });

    const commitDoglegTrunk = (
        candidate: CandidatePoint,
        built: { root: NonNullable<ReturnType<typeof tryBuildSilhouetteDogleg>>['root']; trunk: NonNullable<ReturnType<typeof tryBuildSilhouetteDogleg>>['trunk'] },
        preset: SizingPreset,
    ) => {
        draft = draftAddPrimitive(draft, 'roots', built.root);
        draft = draftAddEntity(draft, 'trunk', built.trunk);
        placed.trunk++;
        presets[preset]++;
        diagnostics.candidatesBySource[candidate.source] =
            (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
        if (candidate.gridPoint) {
            gridHostIds.add(built.trunk.id);
            diagnostics.hostsByKind.gridInfill++;
            hostOriginById.set(built.trunk.id, 'gridInfill');
        } else {
            diagnostics.hostsByKind.standalone++;
        }
        forestLedger.push({
            displayId: candidate.id,
            kind: 'trunk',
            entityId: built.trunk.id,
            ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
            areaMm2: candidate.islandAreaMm2,
            zHeight: candidate.zHeight,
            preset,
            bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
        });
    };

    const tryCommitDoglegWithTipIndex = (candidate: CandidatePoint, preset: SizingPreset): boolean => {
        const tipDia = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm ?? activeBand.tipContactDiameterMm);
        const relaxedProtectedPacking = isPolicyProtectedCandidate(candidate, placementPolicy);
        const conflict = tipIndex.findConflict(candidate.tipPos, candidate.tipNormal, tipDia * 0.5, { relaxedProtectedPacking });
        let supersededId: string | undefined;
        if (conflict) {
            if (!canSupersedeOverhangLeaf(draft, conflict, candidate.tipPos.z)) return false;
            supersededId = conflict.entityId;
        }
        const dogleg = tryBuildSilhouetteDogleg(candidate);
        if (!dogleg) return false;
        if (supersededId) {
            draft = removeLeafAndUnusedKnot(draft, supersededId);
            unregisterEntityTips(tipIndex, supersededId);
        }
        commitDoglegTrunk(candidate, dogleg, preset);
        registerEntityTips(tipIndex, 'trunk', dogleg.trunk, activeBand.tipContactDiameterMm);
        return true;
    };

    const rescuePreResolutions = new Map<CandidatePoint, ResolvedSurfaceNormal>();
    if (resolvedMesh) {
        const rescueNormalTips: Vec3[] = [];
        const rescueAnchorZeroTips: Vec3[] = [];
        for (const c of occludedRescueQueue) {
            if (c.interior || preResolvedCandidates.has(c)) continue;
            if (c.source === 'minima' || c.source === 'intersection') rescueAnchorZeroTips.push(c.tipPos);
            else rescueNormalTips.push(c.tipPos);
        }
        if (rescueNormalTips.length >= 8) {
            prefetchSurfaceNormalsForTips(resolvedMesh, autoSettings, rescueNormalTips, synthesisOpts);
        }
        if (rescueAnchorZeroTips.length >= 8) {
            prefetchSurfaceNormalsForTips(resolvedMesh, autoSettings, rescueAnchorZeroTips, synthesisOpts, { anchorAtRadiusZero: true });
        }
        for (const c of occludedRescueQueue) {
            if (c.interior || preResolvedCandidates.has(c)) continue;
            rescuePreResolutions.set(
                c,
                resolveSurfaceNormal(
                    c.tipPos,
                    resolvedMesh,
                    synthesisOpts,
                    (c.source === 'minima' || c.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
                ),
            );
        }
    }
    if (resolvedMesh && occludedRescueQueue.length >= 4) {
        const rescueConeTips: Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> = [];
        for (const c of occludedRescueQueue) {
            if (c.interior) continue;
            const res = rescuePreResolutions.get(c);
            if (res?.hit) {
                rescueConeTips.push({
                    tipPos: c.gridPoint ? c.tipPos : res.point,
                    tipNormal: res.normal,
                    tipDiameterMm: c.tipDiameterMm,
                });
            } else if (!res) {
                rescueConeTips.push({
                    tipPos: c.tipPos,
                    tipNormal: c.tipNormal,
                    tipDiameterMm: c.tipDiameterMm,
                });
            }
        }
        prefetchBranchConesForTips(resolvedMesh, autoSettings, rescueConeTips, {
            resolveForFan: true,
            hostDiametersMm: hostShaftDiametersFor(draft),
        });
    }

    const rescueQueue = occludedRescueQueue;
    const rescueMeta = new Map<CandidatePoint, { skip: boolean; isProtected: boolean; preset: SizingPreset }>();
    const rescueMetaFor = (candidate: CandidatePoint) => {
        const cached = rescueMeta.get(candidate);
        if (cached) return cached;
        let skipUnresolvedBuriedRescue = false;
        if (resolvedMesh && !candidate.interior && !preResolvedCandidates.has(candidate)) {
            const res = rescuePreResolutions.get(candidate) ?? resolveSurfaceNormal(
                candidate.tipPos,
                resolvedMesh,
                synthesisOpts,
                (candidate.source === 'minima' || candidate.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
            );
            if (res.hit) {
                candidate.tipNormal = res.normal;
                if (res.rawNormal) candidate.surfaceNormal = res.rawNormal;
                if (res.synthesisRegime) candidate.synthesisRegime = res.synthesisRegime;
                if (!candidate.gridPoint) {
                    candidate.tipPos = res.point;
                    candidate.zHeight = res.point.z;
                    preResolvedCandidates.add(candidate);
                }
            } else if (isUnresolvedTipInsideMesh(resolvedMesh, candidate.tipPos, candidate.source === 'minima' || candidate.source === 'intersection')) {
                skipUnresolvedBuriedRescue = true;
            }
        }
        const meta = {
            skip: skipUnresolvedBuriedRescue,
            isProtected: isPolicyProtectedCandidate(candidate, placementPolicy),
            preset: presetForArea(candidate.islandAreaMm2),
        };
        rescueMeta.set(candidate, meta);
        return meta;
    };
    const recordRescueFanPlaced = (
        candidate: CandidatePoint,
        kind: AttachmentKind,
        entityId: string | undefined,
        preset: SizingPreset,
        displayId: string = candidate.id,
    ): void => {
        placed[kind]++;
        presets[preset]++;
        diagnostics.candidatesBySource[candidate.source] =
            (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
        if (entityId && isLedgerKind(kind)) {
            forestLedger.push({
                displayId,
                kind,
                entityId,
                ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
                areaMm2: candidate.islandAreaMm2,
                zHeight: candidate.zHeight,
                preset,
                bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
            });
        }
    };
    const processRescueAfterTier1 = (
        candidate: CandidatePoint,
        meta: { skip: boolean; isProtected: boolean; preset: SizingPreset },
        providedRescuePool?: FanShaftPoint[],
    ): void => {
        if (resolvedMesh && !candidate.interior && !meta.skip) {
            // Tier 2: Silhouette offset / dogleg trunk routed around the lower mesh.
            if (tryCommitDoglegWithTipIndex(candidate, meta.preset)) return;

            // Tier 2b: Bounded disk-covering surface perturbation retry for discrete islands.
            if (!candidate.gridPoint && (candidate.source === 'voxel' || candidate.source === 'minima' || candidate.source === 'intersection')) {
                const activeRescuePool = providedRescuePool ?? collectHostFanShaftPointsNear(
                    draft,
                    candidate.modelId,
                    candidate.tipPos,
                    CAVITY_FAN_RADIUS_MM + 2.0,
                );
                const rescuePerturbations = generateDiskCoveringPerturbations({
                    originPos: candidate.tipPos,
                    tipDiameterMm: candidate.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                    mesh: resolvedMesh,
                    synthesisOptions: synthesisOpts,
                    tipIndex,
                    extendedSearch: candidate.source === 'minima' || candidate.source === 'intersection' || meta.isProtected,
                    relaxedConflictPacking: meta.isProtected,
                });
                for (const p of rescuePerturbations) {
                    const pCand: CandidatePoint = {
                        ...candidate,
                        tipPos: p.pos,
                        tipNormal: p.synthNormal,
                        surfaceNormal: p.rawNormal,
                        ...(p.synthesisRegime ? { synthesisRegime: p.synthesisRegime } : {}),
                        zHeight: p.pos.z,
                        preResolved: true,
                    };
                    preResolvedCandidates.add(pCand);
                    const pFan = fanLeafToHost(
                        pCand.tipPos,
                        pCand.modelId,
                        activeRescuePool,
                        gridHostIds,
                        `auto-rescue-fan-${pCand.id}`,
                        CAVITY_FAN_RADIUS_MM,
                        CAVITY_FAN_RADIUS_MM,
                        synthesisMaxAngleDeg,
                        autoSettings.maxAttachmentsPerTrunk,
                        draft,
                        resolvedMesh,
                        hostedOriginForSource(pCand.source),
                        'steepest',
                        MAX_UNBRACED_BRANCH_SPAN_MM,
                        undefined,
                        autoSettings,
                        pCand.tipDiameterMm,
                        undefined,
                        { tipIndex, relaxedProtectedPacking: meta.isProtected },
                    );
                    if (pFan.ok) {
                        draft = pFan.draft;
                        recordRescueFanPlaced(pCand, pFan.kind, pFan.entityId, meta.preset, pCand.id);
                        return;
                    }
                    if (tryCommitDoglegWithTipIndex(pCand, meta.preset)) return;
                }
            }
        }
        // Tier 3: Standard placement fallback (short cavity bridge <=12mm or reject).
        placeOne(candidate, false);
    };
    const processRescueJs = (
        candidate: CandidatePoint,
        meta: { skip: boolean; isProtected: boolean; preset: SizingPreset },
        skipTier1: boolean,
    ): void => {
        const activeRescuePool = collectHostFanShaftPointsNear(
            draft,
            candidate.modelId,
            candidate.tipPos,
            CAVITY_FAN_RADIUS_MM + 2.0,
        );
        if (!skipTier1 && resolvedMesh && !candidate.interior && !meta.skip) {
            const fan = fanLeafToHost(
                candidate.tipPos,
                candidate.modelId,
                activeRescuePool,
                gridHostIds,
                `auto-rescue-fan-${candidate.id}`,
                CAVITY_FAN_RADIUS_MM,
                CAVITY_FAN_RADIUS_MM,
                synthesisMaxAngleDeg,
                autoSettings.maxAttachmentsPerTrunk,
                draft,
                resolvedMesh,
                hostedOriginForSource(candidate.source),
                'steepest',
                MAX_UNBRACED_BRANCH_SPAN_MM,
                undefined,
                autoSettings,
                candidate.tipDiameterMm,
                undefined,
                { tipIndex, relaxedProtectedPacking: meta.isProtected },
            );
            if (fan.ok) {
                draft = fan.draft;
                recordRescueFanPlaced(candidate, fan.kind, fan.entityId, meta.preset);
                return;
            }
        }
        processRescueAfterTier1(candidate, meta, activeRescuePool);
    };

    let rescueIndex = 0;
    let rescueNativeDisabled = false;
    let rescueNativeFirstRefusals = 0;
    let rescueNativeMs = 0;
    let rescueNativeCalls = 0;
    let rescueNativeJobs = 0;
    while (rescueIndex < rescueQueue.length) {
        const first = rescueQueue[rescueIndex];
        const firstMeta = rescueMetaFor(first);
        if (placementSessionUnavailable || rescueNativeDisabled) {
            tickProgress();
            processRescueJs(first, firstMeta, false);
            rescueIndex++;
            continue;
        }
        const firstTier1 = Boolean(resolvedMesh && !first.interior && !firstMeta.skip);
        if (!firstTier1) {
            tickProgress();
            processRescueAfterTier1(first, firstMeta);
            rescueIndex++;
            continue;
        }
        const jobs: PlacementSessionFanPlaceJob[] = [];
        const run: Array<{
            candidate: CandidatePoint;
            meta: { skip: boolean; isProtected: boolean; preset: SizingPreset };
        }> = [];
        for (let scan = rescueIndex; scan < rescueQueue.length; scan++) {
            if (jobs.length >= NATIVE_FAN_BATCH_MAX_JOBS) break;
            const candidate = rescueQueue[scan];
            const meta = rescueMetaFor(candidate);
            if (!(resolvedMesh && !candidate.interior && !meta.skip)) break;
            const job = buildNativeFanJob({
                target: candidate.tipPos,
                modelId: candidate.modelId,
                shaftPoolRadiusMm: CAVITY_FAN_RADIUS_MM + 2.0,
                gridHostIds,
                knotIdPrefix: `auto-rescue-fan-${candidate.id}`,
                fanRadiusMm: CAVITY_FAN_RADIUS_MM,
                gridHostFanRadiusMm: CAVITY_FAN_RADIUS_MM,
                maxAngleDeg: synthesisMaxAngleDeg,
                maxAttachments: autoSettings.maxAttachmentsPerTrunk,
                origin: hostedOriginForSource(candidate.source),
                hostOrder: 'steepest',
                rescueSpanOverrideMm: MAX_UNBRACED_BRANCH_SPAN_MM,
                autoSettings,
                tipDiameterMm: candidate.tipDiameterMm,
                tipOptions: { tipIndex, relaxedProtectedPacking: meta.isProtected },
            });
            if (!job) break;
            jobs.push(job);
            run.push({ candidate, meta });
        }
        if (jobs.length === 0) {
            tickProgress();
            processRescueJs(first, firstMeta, false);
            rescueIndex++;
            continue;
        }
        perfMark('rescue:native');
        const nativeStart = performance.now();
        const batch = runNativeFanBatch(jobs);
        rescueNativeMs += performance.now() - nativeStart;
        perfMeasure('rescue:native', 'rescue:native');
        if (!batch) {
            rescueNativeDisabled = true;
            tickProgress();
            processRescueJs(first, firstMeta, false);
            rescueIndex++;
            continue;
        }
        rescueNativeCalls++;
        rescueNativeJobs += batch.results.length;
        if (rescueNativeMs > RESCUE_NATIVE_BUDGET_MS
            || (rescueNativeCalls >= NATIVE_FAN_BATCH_PROBE_CALLS
                && rescueNativeJobs < rescueNativeCalls * NATIVE_FAN_BATCH_MIN_AVG_JOBS)) {
            rescueNativeDisabled = true;
        }
        let succeeded = 0;
        for (const result of batch.results) {
            if (!result.ok) break;
            succeeded++;
        }
        if (succeeded > 0) {
            rescueNativeFirstRefusals = 0;
            draft = batch.draft;
            for (let i = 0; i < succeeded; i++) {
                const result = batch.results[i];
                if (!result.ok) break;
                tickProgress();
                const entry = run[i];
                recordRescueFanPlaced(entry.candidate, result.kind, result.entityId, entry.meta.preset);
            }
            rescueIndex += succeeded;
        } else {
            rescueNativeFirstRefusals++;
            if (rescueNativeFirstRefusals >= 8) rescueNativeDisabled = true;
        }
        if (succeeded < run.length) {
            const failedEntry = run[succeeded];
            if (failedEntry) {
                tickProgress();
                processRescueAfterTier1(failedEntry.candidate, failedEntry.meta);
                rescueIndex++;
            }
        }
    }

    perfMeasure('placement:rescue', 'placement:rescue');
    timingEnd('placement');
    reportPhase('Consolidating supports', 0, 1);
    timingStart('consolidation');

    // ── Overhang→tree consolidation (order-independent) ──────────────
    // A BARE overhang-origin trunk (organic Poisson, coverage fill,
    // sub-threshold single) whose tip is within CONSOLIDATION_FAN_RADIUS_MM
    // of a valid host is converted into a fan leaf — whether the host placed
    // before or after it, the junction reads as a tree. The radius is wider
    // than the regular fanning radius so overhang trunks 5–8 mm from an
    // island trunk still merge, and the angle is relaxed to
    // CONSOLIDATION_MAX_ANGLE_DEG so neighbours on shallow surfaces can
    // chunk (see constants.ts for why). Same-height pillars (vDist ≈ 0)
    // still cannot fan and stay as their own trunks.
    const conFanRadiusMm = Math.max(autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM, CONSOLIDATION_FAN_RADIUS_MM);
    const configuredFanAngleDeg = autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG;
    const conFanMaxAngleDeg = Math.min(
        configuredFanAngleDeg,
        memberMaxAngleFromVerticalDeg(false),
    );
    let consolidated = 0;
    const conEffectiveRadiusMm = conFanRadiusMm;
    // Reused per attempt: the pillar being converted is the host that must not
    // be offered or crossed. Hosts converted earlier are already gone from the
    // draft, so their samples are skipped by the model lookup.
    const excludeHostId = new Set<string>();
    for (let pass = 0; pass < 3; pass++) {
        let convertedThisPass = 0;
        const manualDependentHostIds = collectManualDependentHostIds(draft, modelId);
        for (const { hostTypeId, hostId, entity } of collectHostEntities(draft)) {
            // Only this model's hosts are ours to convert (and to delete --
            // the conversion replaces the pillar with a leaf of ours).
            if (entity.modelId !== modelId) continue;
            // Hand-authored supports and hosts carrying manual dependents stay put.
            if (!hasToolProvenance(entity)) continue;
            if (manualDependentHostIds.has(hostId)) continue;
            // Density-grid and coverage-fill pillars are independent columns
            // by contract (`CandidatePoint.gridPoint`): converting them into
            // fans destroys the flat lattice and turns a flat underside into a
            // bush of angled branches. Only sub-threshold overhang singles and
            // reinforcement rings may consolidate into a nearby host.
            const originKind = hostOriginById.get(hostId);
            const isDensityGridHost = originKind === 'gridInfill'
                || originKind === 'coverageFill'
                || gridHostIds.has(hostId);
            if (preserveGridColumns && isDensityGridHost) {
                continue;
            }
            const isConvertible = isOriginConvertibleToTree(entity.origin)
                && (isDensityGridHost
                    || entity.origin === 'standalone'
                    || entity.origin === 'reinforcement');
            if (!isConvertible) continue;
            const hostConRadiusMm = isDensityGridHost
                ? dynamicFanReachMm
                : conEffectiveRadiusMm;
            const hostMaxChunk = isDensityGridHost
                ? Math.min(autoSettings.maxAttachmentsPerTrunk, dynamicGridMaxChunk)
                : Math.min(autoSettings.maxAttachmentsPerTrunk, MAX_CONSOLIDATION_CONTACTS_PER_CHUNK);
            if (countAttachmentsOnHost(hostTypeId, hostId, draft) > 0) continue;
            const tip = entity.contactCone?.pos;
            if (!tip) continue;
            consolidationAttemptedHosts.add(hostId);
            const tipNormal = entity.contactCone?.normal ?? { x: 0, y: 0, z: -1 };
            // The pillar this attempt replaces still stands in the draft until
            // the link that replaces it is built successfully, so it is
            // excluded from the host search and the crossing test instead of
            // being removed from a copied state. Copying the collection and the
            // roots map for every host was the single largest cost here.
            excludeHostId.clear();
            excludeHostId.add(hostId);
            const explicitTipCapMm = entity.contactCone?.profile?.maxContactDiameterMm;
            const consolidatedOrigin: SupportOrigin = entity.origin === 'reinforcement' ? 'reinforcement' : 'overhang';
            const localConPool = collectHostFanShaftPointsNear(
                draft,
                modelId,
                tip,
                Math.max(hostConRadiusMm, conFanRadiusMm),
            );
            const fan = fanLeafToHost(
                tip,
                modelId,
                localConPool,
                gridHostIds,
                `auto-con-${hostId}-p${pass}`,
                hostConRadiusMm,
                hostConRadiusMm,
                conFanMaxAngleDeg,
                hostMaxChunk,
                draft,
                resolvedMesh ?? undefined,
                consolidatedOrigin,
                'nearest',
                undefined,
                excludeHostId,
                autoSettings,
                explicitTipCapMm,
                undefined,
                { tipIndex, excludeEntityIds: excludeHostId, deferTipIndexUpdate: true, allowSupersede: false },
            );
            if (!fan.ok) {
                // Routed-branch fallback, HEIGHT-GATED: a straight leaf can be
                // impossible between same-height or concave-surface pillars
                // (the leaf must rise; a horizontal link is not a support),
                // and that is exactly where chunking is still wanted — tall
                // pillar forests like an under-arm row. A routed branch high
                // above the plate reads as a tree; near the plate it reads as
                // a zig-zag spiderweb, so only tips at
                // ≥ CONSOLIDATION_BRANCH_MIN_HEIGHT_MM qualify.
                const conTipDia = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, explicitTipCapMm ?? activeBand.tipContactDiameterMm);
                const conConflict = tipIndex.findConflict(tip, tipNormal, conTipDia * 0.5, { excludeEntityIds: excludeHostId });
                const branchResult = (!conConflict
                    && tip.z >= CONSOLIDATION_BRANCH_MIN_HEIGHT_MM
                    && (fan.reason === 'blocked' || fan.reason === 'cross' || fan.reason === 'sameZ'))
                    ? buildConsolidationBranch({
                        tip,
                        tipNormal,
                        modelId,
                        pool: localConPool,
                        pruned: draft,
                        mesh: resolvedMesh ?? undefined,
                        radiusMm: conFanRadiusMm,
                        maxAttachments: autoSettings.maxAttachmentsPerTrunk,
                        knotId: `auto-con-branch-${hostId}`,
                        excludeHostIds: excludeHostId,
                        autoSettings,
                        tipDiameterMm: explicitTipCapMm,
                        gridEnabled: Boolean(gridEnabled),
                        origin: consolidatedOrigin,
                    })
                    : null;
                if (branchResult) {
                    consolidationBlockedHosts.delete(hostId);
                    if (branchResult.kind === 'leaf') {
                        consolidationLeafIds.add(branchResult.branchId);
                        consolidationConvertedLeaves++;
                    } else if (branchResult.kind === 'branch') {
                        consolidationConvertedBranches++;
                    }
                    draft = removeConvertedHost(branchResult.draft, hostTypeId, hostId, entity.rootId);
                    unregisterEntityTips(tipIndex, hostId);
                    const createdBranchEntity = supportEntityById(draft, branchResult.kind, branchResult.branchId);
                    if (createdBranchEntity) {
                        registerEntityTips(tipIndex, branchResult.kind, createdBranchEntity, activeBand.tipContactDiameterMm);
                    }
                    gridHostIds.delete(hostId);
                    const origin = originKind ?? 'standalone';
                    diagnostics.hostsByKind[origin]--;
                    // The host that yielded, and the type it became -- both in hand.
                    placed[hostTypeId]--;
                    placed[branchResult.kind]++;
                    consolidated++;
                    convertedThisPass++;
                    const hostEntry = forestLedger.find((e) => e.entityId === hostId);
                    if (hostEntry) {
                        // The type comes off the built result, so a renamed type
                        // reaches here through the builder rather than a literal.
                        forestLedger.push({ ...hostEntry, kind: branchResult.kind, entityId: branchResult.branchId });
                    }
                    continue;
                }
                consolidationBlockedHosts.add(hostId);
                conRefusals[fan.reason] = (conRefusals[fan.reason] ?? 0) + 1;
                continue;
            }
            consolidationBlockedHosts.delete(hostId);
            if (fan.kind === 'leaf') {
                if (fan.entityId) consolidationLeafIds.add(fan.entityId);
                consolidationConvertedLeaves++;
            } else if (fan.kind === 'branch') {
                consolidationConvertedBranches++;
            }
            draft = removeConvertedHost(fan.draft, hostTypeId, hostId, entity.rootId);
            unregisterEntityTips(tipIndex, hostId);
            const createdFanEntity = supportEntityById(draft, fan.kind, fan.entityId);
            if (createdFanEntity) {
                registerEntityTips(tipIndex, fan.kind, createdFanEntity, activeBand.tipContactDiameterMm);
            }
            gridHostIds.delete(hostId);
            const origin = originKind ?? 'standalone';
            diagnostics.hostsByKind[origin]--;
            placed[hostTypeId]--;
            placed[fan.kind]++;
            consolidated++;
            convertedThisPass++;
            const hostEntry = forestLedger.find((e) => e.entityId === hostId);
            if (hostEntry) {
                forestLedger.push({ ...hostEntry, kind: fan.kind, entityId: fan.entityId });
            }
        }
        if (convertedThisPass === 0) break;
    }
    if (consolidated > 0) {
        console.log(LOG_PREFIX,
            `Overhang consolidation: ${consolidated} standalone trunks merged into fan trees`);
    }

    // ── Stump pass: none ──────────────────────────────────────────
    // Near-plate contacts place as anchor primitives upstream (tip Z below
    // ANCHOR_HEIGHT_THRESHOLD_MM) and stay standalone.

    const fmtRefusals = (r: Record<string, number | undefined>): string => {
        const entries = Object.entries(r).filter(([, v]) => v !== undefined) as Array<[string, number]>;
        return entries.length === 0 ? 'none' : entries.map(([k, v]) => `${k}=${v}`).join(', ');
    };
    console.log(LOG_PREFIX,
        `Placement: ${diagnostics.hostsByKind.gridInfill} ring+infill, ` +
        `${diagnostics.hostsByKind.coverageFill} coverage-fill, ${diagnostics.hostsByKind.standalone} standalone trunks ` +
        `| fan refusals: ${fmtRefusals(diagnostics.fanRefusals)} | merge refusals: ${fmtRefusals(diagnostics.mergeRefusals)} ` +
        `| consolidation refusals: ${fmtRefusals(conRefusals)}`);

    timingEnd('consolidation');
    reportPhase('Consolidating supports', 1, 1);
    reportPhase('Filling gaps', 0, 1);
    timingStart('gap-fill');

    // ── Coverage convergence (gap-fill) ─────────────────────────────
    // Footprint-aware: an overhang region is covered when its projected
    // footprint is covered by tips, not just its centroid. Under-covered
    // regions get additional standalone trunks at uncovered footprint
    // clusters (the gridPoint path — region normal, no wrong-face raycast),
    // iterating until the coverage target is met or nothing more places.
    let gapFilledTrunks = 0;
    const spikeTwigExclude = spikeTwigEntityIds.size > 0 ? { excludeEntityIds: spikeTwigEntityIds } : undefined;
    perfMark('gap-fill:convergence');
    const diffGapTipPositions = (
        previous: ReadonlyArray<{ x: number; y: number; z: number }>,
        current: ReadonlyArray<{ x: number; y: number; z: number }>,
    ): Array<{ x: number; y: number; z: number }> => {
        const keyOf = (p: { x: number; y: number; z: number }) => `${p.x}|${p.y}|${p.z}`;
        const counts = new Map<string, number>();
        for (const tip of previous) {
            const key = keyOf(tip);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const changed: Array<{ x: number; y: number; z: number }> = [];
        for (const tip of current) {
            const key = keyOf(tip);
            const count = counts.get(key) ?? 0;
            if (count > 0) counts.set(key, count - 1);
            else changed.push(tip);
        }
        for (const tip of previous) {
            if ((counts.get(keyOf(tip)) ?? 0) > 0) {
                changed.push(tip);
                counts.set(keyOf(tip), (counts.get(keyOf(tip)) ?? 0) - 1);
            }
        }
        return changed;
    };
    let convergencePreviousTips: Array<{ x: number; y: number; z: number }> = [];
    let convergenceEmittedRegions = new Set<DetectedIsland>();
    const gapFillSpanCache = new Map<DetectedIsland, { tipCount: number; cell: { x: number; y: number; z: number }; spanMm: number } | null>();
    for (let pass = 0; pass < MAX_GAP_FILL_PASSES; pass++) {
        const tips = collectSupportTips(draft, modelId, spikeTwigExclude);
        const changedTips = pass === 0
            ? []
            : diffGapTipPositions(convergencePreviousTips, tips);
        const activeRegions = !resolvedMesh || pass === 0
            ? overhangIslands
            : overhangIslands.filter((region) =>
                convergenceEmittedRegions.has(region)
                || anyTipNearRegionBounds(region, changedTips, 10, 0.35));
        if (activeRegions.length === 0) break;
        const emittedRegions = new Set<DetectedIsland>();
        perfMark('gap-fill:conv:candidates');
        const gapCandidates = buildGapFillCandidates(activeRegions, autoSettings, tips, effectiveLayerHeightMm, resolvedMesh, {
            microAttractors,
            spanCache: gapFillSpanCache,
            onRegionEmitted: (region) => emittedRegions.add(region),
        })
            .map((c): CandidatePoint => ({ ...c, modelId }));
        perfMeasure('gap-fill:conv:candidates', 'gap-fill:conv:candidates');
        convergencePreviousTips = tips.map((tip) => ({ x: tip.x, y: tip.y, z: tip.z }));
        convergenceEmittedRegions = emittedRegions;
        if (gapCandidates.length === 0) break;
        perfMark('gap-fill:conv:normals');
        prefetchSurfaceNormalsForTips(
            resolvedMesh,
            autoSettings,
            gapCandidates.map((c) => c.tipPos),
            synthesisOpts,
        );
        perfMeasure('gap-fill:conv:normals', 'gap-fill:conv:normals');
        applyContactTipCaps(gapCandidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
        perfMark('gap-fill:conv:cones');
        prefetchPlacementCandidateCones(
            resolvedMesh,
            autoSettings,
            gapCandidates,
            synthesisOpts,
            undefined,
            hostShaftDiametersFor(draft),
        );
        perfMeasure('gap-fill:conv:cones', 'gap-fill:conv:cones');
        perfMark('gap-fill:conv:place');
        let placedThisPass = 0;
        for (const c of gapCandidates) {
            const kind = placeOne(c) as PlacementOutcomeKind;
            if (kind !== 'reject') placedThisPass++;
        }
        perfMeasure('gap-fill:conv:place', 'gap-fill:conv:place');
        gapFilledTrunks += placedThisPass;
        if (placedThisPass === 0) break;
    }
    perfMeasure('gap-fill:convergence', 'gap-fill:convergence');
    if (gapFilledTrunks > 0) {
        console.log(LOG_PREFIX, `Coverage convergence: ${gapFilledTrunks} gap-fill trunks placed`);
    }

    // ── Island coverage closure (starts first, then every island) ─────
    // The generic passes are overhang/area-driven; a start can slip through a
    // 4 mm² candidate floor, and an above-layer contact can suppress one via
    // the 3 mm 3D dedupe. This final placement step closes both gaps and is
    // the densification pass: starts need their recipe count plus 99%
    // same-layer coverage, and any island the generic passes missed gets a
    // holding contact and its normal coverage target. Same-layer tips only,
    // so a contact several mm up/down can never suppress the contact a start
    // actually needs.
    // Without a model mesh a contact cannot be validated (no surface, no
    // collision path); the unit paths that run meshless keep their legacy
    // rejection behavior and the closure does not retry them.
    const closureIslands = resolvedMesh && deferredEmptyReason === null
        ? islandsToCover.filter((island) => !island.grounded
            && !island.interior
            && !policySuppressedIds.has(island.id)
            && !skippedMicroIds.has(island.id)
            && (island.startIsland === true
                || island.source === 'minima'
                || island.class === 'intersection'
                || startFootprintAreaMm2(island) >= minClosureAreaMm2
                || isPolicyProtectedIsland(island, placementPolicy)))
        : [];
    let closureContactsAdded = 0;
    const closureStartZOffsets = new WeakMap<object, WeakMap<object, { length: number; zOffset: number }>>();
    const closureStartZOffset = (region: DetectedIsland, tipsForOffset: Array<{ x: number; y: number; z: number }>): number => {
        let byRegion = closureStartZOffsets.get(tipsForOffset);
        if (!byRegion) {
            byRegion = new WeakMap();
            closureStartZOffsets.set(tipsForOffset, byRegion);
        }
        const cached = byRegion.get(region);
        if (cached && (cached.zOffset !== 0 || tipsForOffset.length <= cached.length)) return cached.zOffset;
        const zOffset = Math.max(0, startAssessmentCoverageQuery(region, tipsForOffset, resolvedMesh).zOffsetMm);
        byRegion.set(region, { length: tipsForOffset.length, zOffset });
        return zOffset;
    };
    perfMark('gap-fill:closure');
    if (closureIslands.length > 0) {
        let closureUnsatisfied = new Set<DetectedIsland>();
        let closureFullNextPass = false;
        for (let pass = 0; pass < START_SUPPORT_CONSTANTS.maxPasses; pass++) {
            const passIslands = pass === 0 || closureFullNextPass
                ? closureIslands
                : closureIslands.filter((island) => closureUnsatisfied.has(island));
            if (passIslands.length === 0) break;
            let tips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
            let nonSpikeTwigClosureTips = spikeTwigExclude
                ? collectSupportTips(draft, modelId, spikeTwigExclude)
                : collectSupportTips(draft, modelId);
            const passTipsRef = tips;
            const passNonSpikeRef = nonSpikeTwigClosureTips;
            const passTipCount = tips.length;
            const passNonSpikeCount = nonSpikeTwigClosureTips.length;
            const unsatisfiedThisPass = new Set<DetectedIsland>();
            const prefetchClosureCoverage = (regions: DetectedIsland[]): void => {
                prefetchCoverageBatch(regions
                    .filter((island) =>
                        (island.startIsland === true || island.source === 'overhang')
                        && island.contactVoxels
                        && island.contactVoxels.count > 0)
                    .map((island) => {
                        const isStart = island.startIsland === true;
                        if (isStart) {
                            const coverageQuery = startAssessmentCoverageQuery(
                                island,
                                nonSpikeTwigClosureTips,
                                resolvedMesh,
                            );
                            return {
                                region: island,
                                tips: coverageQuery.tips,
                                radiusMm: coverageQuery.radiusMm,
                                mesh: resolvedMesh,
                                needUncoveredCells: false,
                                ...(coverageQuery.zOffsetMm !== 0
                                    ? { options: { voxelZOffsetMm: coverageQuery.zOffsetMm } }
                                    : {}),
                            };
                        }
                        const islandTips = island.source === 'overhang' || island.coveredByOverhangId !== undefined
                            ? nonSpikeTwigClosureTips
                            : tips;
                        return {
                            region: island,
                            tips: islandTips,
                            radiusMm: island.source === 'overhang'
                                ? coverageRadiusForRegion(island)
                                : TIP_COVERAGE_RADIUS_MM,
                            mesh: resolvedMesh,
                            // Under-covered overhang closure calls buildGapFillCandidates
                            // for the island and needs uncovered cells; prefetch them
                            // now so that call hits this cache instead of re-RPCing.
                            needUncoveredCells: island.source === 'overhang',
                        };
                    }));
            };
            const closureTipIndexRadius = Math.max(
                1.5,
                Math.max(0.46, 1.55 * placementPolicy.tipContactDiameterMm),
            );
            type ClosureTipIndexHandle = {
                ref: Array<{ x: number; y: number; z: number }> | null;
                count: number;
                index: TipIndex | null;
            };
            const closureAllTipIndex: ClosureTipIndexHandle = { ref: null, count: 0, index: null };
            const closureNonSpikeTipIndex: ClosureTipIndexHandle = { ref: null, count: 0, index: null };
            const syncClosureTipIndex = (
                handle: ClosureTipIndexHandle,
                array: Array<{ x: number; y: number; z: number }>,
            ): TipIndex => {
                if (handle.ref !== array || !handle.index || handle.count > array.length) {
                    handle.ref = array;
                    handle.count = array.length;
                    handle.index = new TipIndex(array, closureTipIndexRadius);
                } else {
                    for (let i = handle.count; i < array.length; i++) handle.index.add(array[i]);
                    handle.count = array.length;
                }
                return handle.index;
            };
            perfMark('gap-fill:closure:prefetch');
            prefetchClosureCoverage(passIslands);
            perfMeasure('gap-fill:closure:prefetch', 'gap-fill:closure:prefetch');
            perfMark('gap-fill:closure:loop');
            let placedThisPass = 0;
            let batchedAllTipCount = tips.length;
            let batchedNonSpikeTipCount = nonSpikeTwigClosureTips.length;
            let closureForceRebatch = false;
            for (let closureIndex = 0; closureIndex < passIslands.length; closureIndex++) {
                const island = passIslands[closureIndex];
                const isStart = island.startIsland === true;
                const isProtectedDiscrete = !isStart
                    && island.source !== 'overhang'
                    && isPolicyProtectedIsland(island, placementPolicy);
                const usesNonSpikeTips = isStart || island.source === 'overhang' || island.coveredByOverhangId !== undefined;
                const islandTips = usesNonSpikeTips ? nonSpikeTwigClosureTips : tips;
                const area = startFootprintAreaMm2(island);
                const recipe = startRecipeForArea(area);
                const radius = isStart
                    ? recipe.coverageRadiusMm
                    : island.source === 'overhang'
                        ? coverageRadiusForRegion(island)
                        : isProtectedDiscrete
                            ? Math.max(0.28, 0.5 * placementPolicy.tipContactDiameterMm + 0.12)
                            : TIP_COVERAGE_RADIUS_MM;
                if (island.contactVoxels && island.contactVoxels.count > 0) {
                    const addedAll = closureForceRebatch || tips.length <= batchedAllTipCount
                        ? []
                        : tips.slice(batchedAllTipCount);
                    const addedNonSpike = closureForceRebatch || nonSpikeTwigClosureTips.length <= batchedNonSpikeTipCount
                        ? []
                        : nonSpikeTwigClosureTips.slice(batchedNonSpikeTipCount);
                    const shrunk = closureForceRebatch
                        || tips.length < batchedAllTipCount
                        || nonSpikeTwigClosureTips.length < batchedNonSpikeTipCount;
                    const activeDelta = usesNonSpikeTips ? addedNonSpike : addedAll;
                    const checkZOffset = isStart
                        ? closureStartZOffset(island, nonSpikeTwigClosureTips)
                        : 0;
                    if (shrunk || (activeDelta.length > 0 && anyTipNearRegionBounds(island, activeDelta, radius, checkZOffset))) {
                        const touched = shrunk
                            ? passIslands.slice(closureIndex)
                            : passIslands.slice(closureIndex).filter((region) => {
                                if (!region.contactVoxels || region.contactVoxels.count === 0) return false;
                                const rNonSpike = region.startIsland === true
                                    || region.source === 'overhang'
                                    || region.coveredByOverhangId !== undefined;
                                const rDelta = rNonSpike ? addedNonSpike : addedAll;
                                if (rDelta.length === 0) return false;
                                const rRadius = region.startIsland === true
                                    ? startRecipeForArea(startFootprintAreaMm2(region)).coverageRadiusMm
                                    : region.source === 'overhang'
                                        ? coverageRadiusForRegion(region)
                                        : TIP_COVERAGE_RADIUS_MM;
                                const rZOffset = region.startIsland === true
                                    ? closureStartZOffset(region, nonSpikeTwigClosureTips)
                                    : 0;
                                return anyTipNearRegionBounds(region, rDelta, rRadius, rZOffset);
                            });
                        prefetchClosureCoverage(touched);
                        batchedAllTipCount = tips.length;
                        batchedNonSpikeTipCount = nonSpikeTwigClosureTips.length;
                        closureForceRebatch = false;
                    }
                }
                const eligible = isStart
                    ? sameLayerStartTips(islandTips, island.baseZ)
                    // Non-start islands take the normal coverage view (a sloped
                    // region's higher-layer tips are legal); a point-only island
                    // still ignores contacts above its own apex, since those
                    // cannot hold the minimum below them.
                    : island.contactVoxels && island.contactVoxels.count > 0
                        ? islandTips
                        : islandTips.filter((tip) => tip.z <= island.baseZ + 0.5);

                let countFloor: number;
                let coverageTarget: number;
                if (isStart) {
                    const status = assessStartSupport(island, nonSpikeTwigClosureTips, resolvedMesh, {
                        tipDiameterMm: activeBand.tipContactDiameterMm,
                    });
                    const requireDirectCenterHit = !isLargeOverhangCoveredVoxelStart(island);
                    const directHit = !requireDirectCenterHit
                        || isDiscreteIslandHit(
                            island,
                            startDirectAssessmentTips(island, nonSpikeTwigClosureTips, resolvedMesh),
                        );
                    if (!status.pancakeRisk && directHit) continue;
                    countFloor = Math.max(directHit ? 0 : 1, status.minContacts - status.contacts);
                    coverageTarget = recipe.coverageTarget;
                } else if (isProtectedDiscrete) {
                    if (isProtectedDiscreteIslandCoveredByTips(
                        island,
                        islandTips,
                        placementPolicy.tipContactDiameterMm,
                        resolvedMesh,
                        usesNonSpikeTips
                            ? syncClosureTipIndex(closureNonSpikeTipIndex, nonSpikeTwigClosureTips)
                            : syncClosureTipIndex(closureAllTipIndex, tips),
                    )) {
                        continue;
                    }
                    coverageTarget = 1.0;
                    countFloor = 1;
                } else if (island.source !== 'overhang') {
                    if (isDiscreteIslandHit(
                        island,
                        islandTips,
                        0.29,
                        0.10,
                        usesNonSpikeTips
                            ? syncClosureTipIndex(closureNonSpikeTipIndex, nonSpikeTwigClosureTips)
                            : syncClosureTipIndex(closureAllTipIndex, tips),
                    )) continue;
                    coverageTarget = 1.0;
                    countFloor = 1;
                } else {
                    coverageTarget = 1.0;
                    const contacts = countIslandContacts(island, eligible, radius, resolvedMesh);
                    const coverage = island.contactVoxels && island.contactVoxels.count > 0
                        ? computeRegionCoverage(island, eligible, radius, resolvedMesh)
                        : contacts > 0 ? 1 : 0;
                    if (contacts > 0 && coverage >= coverageTarget) continue;
                    countFloor = contacts === 0 ? 1 : 0;
                }
                unsatisfiedThisPass.add(island);

                let candidates: CandidatePoint[];
                if (isStart) {
                    // The recipe contact is the base, but the exact voxel can
                    // sit behind a pocket wall. Try clear points across the
                    // island's own base footprint before declaring a pancake.
                    candidates = startContactCandidates(
                        island,
                        resolvedMesh,
                        modelId,
                        autoSettings.areaPerSupportMm2,
                        synthesisOpts,
                        { tipDiameterMm: activeBand.tipContactDiameterMm, existingSameLayerTips: eligible },
                    );
                    if (candidates.length === 0 && countFloor > 0) {
                        candidates = [{
                            id: `start-${island.id}-point`,
                            tipPos: { x: island.contact.x, y: island.contact.y, z: island.contact.z },
                            tipNormal: island.surfaceNormal
                                ?? resolveSurfaceNormal(island.contact, resolvedMesh ?? undefined, synthesisOpts).normal,
                            modelId,
                            source: island.source,
                            islandAreaMm2: autoSettings.areaPerSupportMm2,
                            zHeight: island.contact.z,
                            priority: 0,
                            gridPoint: false,
                            interior: false,
                        }];
                    }
                } else if (isProtectedDiscrete) {
                    const allApexes = island.subApexes && island.subApexes.length > 0
                        ? [island.contact, ...island.subApexes]
                        : [island.contact];
                    const uncoveredApexes = allApexes.filter(
                        (ap) => !isProtectedApexCoveredByTips(ap, islandTips, placementPolicy.tipContactDiameterMm, resolvedMesh),
                    );
                    candidates = uncoveredApexes.map((ap, idx): CandidatePoint => ({
                        id: idx === 0 ? `island-${island.id}-point` : `island-${island.id}-sub-${idx}`,
                        islandId: island.id,
                        tipPos: { x: ap.x, y: ap.y, z: ap.z },
                        tipNormal: island.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                        modelId,
                        source: island.class === 'intersection' ? 'intersection' : island.source,
                        islandAreaMm2: Math.max(0.05, island.areaMm2 ?? autoSettings.areaPerSupportMm2),
                        zHeight: ap.z,
                        priority: 0,
                        gridPoint: false,
                        interior: false,
                    }));
                } else if (island.source !== 'overhang') {
                    candidates = [{
                        id: `island-${island.id}-point`,
                        tipPos: { x: island.contact.x, y: island.contact.y, z: island.contact.z },
                        tipNormal: island.surfaceNormal
                            ?? resolveSurfaceNormal(island.contact, resolvedMesh ?? undefined, synthesisOpts).normal,
                        modelId,
                        source: island.source,
                        islandAreaMm2: island.areaMm2 ?? 0.05,
                        zHeight: island.contact.z,
                        priority: 0,
                        gridPoint: false,
                        interior: false,
                    }];
                    preResolvedCandidates.add(candidates[0]);
                } else {
                    candidates = buildGapFillCandidates([island], autoSettings, eligible, effectiveLayerHeightMm, resolvedMesh, {
                        coverageTarget,
                        radiusMm: radius,
                        minCandidatesPerRegion: countFloor,
                        includeNonOverhang: true,
                        source: island.source,
                        idPrefix: 'island',
                    }).map((c): CandidatePoint => ({ ...c, modelId, islandId: island.id, interior: false }));
                }

                // Point-only islands (no contact footprint) still get the
                // contact their recipe asks for.
                if (candidates.length === 0 && countFloor > 0) {
                    candidates = [{
                        id: `${isStart ? 'start' : 'island'}-${island.id}-point`,
                        islandId: island.id,
                        tipPos: { x: island.contact.x, y: island.contact.y, z: island.contact.z },
                        tipNormal: island.surfaceNormal
                            ?? resolveSurfaceNormal(
                                island.contact,
                                resolvedMesh ?? undefined,
                                synthesisOpts,
                                isMinimaFamilyIsland(island) ? { anchorAtRadiusZero: true } : undefined,
                            ).normal,
                        modelId,
                        source: island.source,
                        islandAreaMm2: autoSettings.areaPerSupportMm2,
                        zHeight: island.contact.z,
                        priority: 0,
                        gridPoint: island.source === 'overhang' && !isStart,
                        interior: false,
                    }];
                }
                if (candidates.length === 0) continue;
                if (isStart) {
                    // Keep the start at its base point. placeOneCandidate's
                    // vertical resolver can walk to a far top face when the
                    // contact is in a pocket; the nearest BVH face is the
                    // readable surface the user picks by hand.
                    for (const candidate of candidates) {
                        preResolvedCandidates.add(candidate);
                    }
                }
                // A voxel/minima start carries no surface normal. The gap
                // candidate falls back to straight down, which sends the
                // trunk into the model on a side/steep face even though a
                // manual contact reaches it. Resolve the face under each
                // candidate before placement, the same way a click does.
                if ((isProtectedDiscrete || !island.surfaceNormal) && resolvedMesh) {
                    for (const candidate of candidates) {
                        const res = resolveSurfaceNormal(
                            candidate.tipPos,
                            resolvedMesh,
                            synthesisOpts,
                            (isProtectedDiscrete || isMinimaFamilyIsland(island)) ? { anchorAtRadiusZero: true } : undefined,
                        );
                        candidate.tipNormal = res.normal;
                        if (res.rawNormal) candidate.surfaceNormal = res.rawNormal;
                        if (res.synthesisRegime) candidate.synthesisRegime = res.synthesisRegime;
                        const snapTol = isProtectedDiscrete ? 0.35 : START_SUPPORT_CONSTANTS.sameLayerBandMm;
                        const refZ = isProtectedDiscrete ? candidate.tipPos.z : island.baseZ;
                        if (res.hit && Math.abs(res.point.z - refZ) <= snapTol) {
                            candidate.tipPos = { x: res.point.x, y: res.point.y, z: res.point.z };
                            candidate.zHeight = res.point.z;
                            if (isProtectedDiscrete) preResolvedCandidates.add(candidate);
                        }
                    }
                }
                applyContactTipCaps(candidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                prefetchPlacementCandidateCones(
                    resolvedMesh,
                    autoSettings,
                    candidates,
                    synthesisOpts,
                    preResolvedCandidates,
                    hostShaftDiametersFor(draft),
                );
                for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
                    const candidate = candidates[candIdx];
                    const beforePlaceVer = draftVersion(draft);
                    if (placeOne(candidate) === 'reject') continue;
                    placedThisPass++;
                    const prevTipsLen = tips.length;
                    const prevNonSpikeLen = nonSpikeTwigClosureTips.length;
                    const tipOps = draftMutationsSince(draft, beforePlaceVer);
                    let incrementalOk = Boolean(tipOps);
                    if (tipOps) {
                        for (const op of tipOps) {
                            if (op.kind === 'addPrimitive') continue;
                            if (op.kind !== 'addEntity') {
                                incrementalOk = false;
                                break;
                            }
                            const descriptor = SUPPORT_TYPES.find((d) => d.location.key === op.collectionKey);
                            if (!descriptor) continue;
                            const coll = draft[descriptor.location.key] as unknown as Record<string, Record<string, unknown>> | undefined;
                            const entity = coll?.[op.id];
                            if (!entity || entity.modelId !== modelId) continue;
                            const isNonBridgingTwig = descriptor.id === 'twig' && (entity.origin === 'spike' || entity.origin === 'stabilizer');
                            const isSpikeTwigExcluded = Boolean(spikeTwigExclude?.excludeEntityIds?.has(op.id));
                            for (const contact of contactEndpointsFor(descriptor.id)) {
                                const pos = (entity[contact.field] as { pos?: { x: number; y: number; z: number } } | undefined)?.pos;
                                if (!pos) continue;
                                tips.push(pos);
                                if (!isNonBridgingTwig && !isSpikeTwigExcluded) {
                                    nonSpikeTwigClosureTips.push(pos);
                                }
                            }
                        }
                    }
                    if (!incrementalOk) {
                        tips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                        nonSpikeTwigClosureTips = spikeTwigExclude
                            ? collectSupportTips(draft, modelId, spikeTwigExclude)
                            : collectSupportTips(draft, modelId);
                    }
                    if (tips.length < prevTipsLen || nonSpikeTwigClosureTips.length < prevNonSpikeLen) {
                        closureForceRebatch = true;
                    }
                    if (isStart && candIdx < candidates.length - 1) {
                        const after = assessStartSupport(
                            island,
                            nonSpikeTwigClosureTips,
                            resolvedMesh,
                            { tipDiameterMm: activeBand.tipContactDiameterMm },
                        );
                        const directTips = spikeTwigExclude ? collectSupportTips(draft, modelId) : nonSpikeTwigClosureTips;
                        if (!after.pancakeRisk && isDiscreteIslandHit(
                            island,
                            directTips,
                            0.29,
                            0.10,
                            directTips === nonSpikeTwigClosureTips
                                ? syncClosureTipIndex(closureNonSpikeTipIndex, nonSpikeTwigClosureTips)
                                : undefined,
                        )) break;
                    }
                }
            }
            perfMeasure('gap-fill:closure:loop', 'gap-fill:closure:loop');
            closureUnsatisfied = unsatisfiedThisPass;
            closureFullNextPass = tips !== passTipsRef
                || nonSpikeTwigClosureTips !== passNonSpikeRef
                || tips.length < passTipCount
                || nonSpikeTwigClosureTips.length < passNonSpikeCount;
            closureContactsAdded += placedThisPass;
            if (placedThisPass === 0) break;
        }
    }
    perfMeasure('gap-fill:closure', 'gap-fill:closure');
    if (closureContactsAdded > 0) {
        console.log(LOG_PREFIX, `Island coverage closure: ${closureContactsAdded} contact(s) placed`);
    }

    perfMark('gap-fill:force-budget');
    // ── Force budget: add contacts where a placed support carries more peel
    // than its contact can hold ─────────────────────────────────────
    // Coverage says every patch is *reached*; it cannot say the support
    // reaching it can hold the layer's peel. This pass splits the critical
    // layers' force across the placed tips by nearest cell (the nearest-support
    // allocation), compares each tip's share with the break load of its contact
    // and own shaft, and adds a contact at the over-budget cell's farthest
    // down-facing surface. Formation overhangs are the class-1 targets; a
    // class-2 self-supporting steep flat is eligible only when it is the nearest
    // surface, because the geometry forms on its own and would not otherwise be
    // supported. Class-1 adds are plate pillars (the density-grid path);
    // class-2 adds are force repairs and go through the fan/merge path, since a
    // vertical pillar to a leaning face is usually blocked by the part.
    // Everything still passes the usual gates (tip caps, clearance, trunk retry).
    const causalForceBudgetSurfaces: DetectedIsland[] = [
        ...forceBudgetSurfaces,
        ...islandsToCover.filter(
            (isl) => !isl.interior && isl.source !== 'overhang',
        ),
    ];
    let forceBudgetTipUpsizes = 0;
    if (tractionProfile && causalForceBudgetSurfaces.length > 0) {
        const stampForceBudgetGeneratedBy = (ledgerBeforeLen: number) => {
            for (let li = ledgerBeforeLen; li < forestLedger.length; li++) {
                const ent = forestLedger[li];
                const colKey = getSupportTypeDescriptor(ent.kind).location.key;
                const col = draft[colKey] as unknown as Record<string, { generatedBy?: string }> | undefined;
                if (col?.[ent.entityId]) {
                    col[ent.entityId].generatedBy = 'forceBudget';
                }
            }
        };

        const peakPeelForceN = Math.max(0, tractionProfile.peakAreaMm2) * 0.045;
        const forceBudgetAddCap = Math.min(128, Math.max(MAX_FORCE_BUDGET_ADDS_PER_PASS, Math.ceil(peakPeelForceN * 0.65)));
        const maxForceBudgetTipDiaMm = peakPeelForceN > 50
            ? Math.min(0.55, Number((0.44 + Math.min(1, (peakPeelForceN - 50) / 150) * 0.11).toFixed(2)))
            : 0.44;
        let budgetGraph = buildSupportGraph(draft, modelId);
        // Zero-tip components still produce deficits (capacity 0) below: a
        // model whose islands all rejected placement gets one force-budget
        // repair pass instead of only an unattributed total.
        {
            const initialDeficits = computeCausalComponentDeficits(
                budgetGraph,
                tractionProfile,
                causalForceBudgetSurfaces,
                supportStrengthMpa,
            );

            // Step 1: Upsize existing overhang tip diameters (up to min(localFreeWidthCap, maxForceBudgetTipDiaMm))
            // on under-capacity cured components before spawning additional contacts.
            const upsizedIds = new Set<string>();
            for (const def of initialDeficits) {
                if (!(def.deficitN > 1e-4) || def.tipEntityIds.length === 0) continue;
                const scale = Math.sqrt(def.targetCapacityN / Math.max(1e-4, def.capacityN));
                if (!(scale > 1.01)) continue;
                for (const eid of def.tipEntityIds) {
                    if (upsizedIds.has(eid)) continue;
                    const entity = draft.trunks[eid]
                        ?? draft.branches[eid]
                        ?? draft.leaves[eid]
                        ?? draft.stumps?.[eid];
                    if (!entity?.contactCone?.profile) continue;
                    if (entity.origin && entity.origin !== 'overhang' && entity.origin !== 'standalone') continue;
                    const profile = entity.contactCone.profile;
                    const curDia = profile.contactDiameterMm ?? activeBand.tipContactDiameterMm;
                    const localCap = Math.min(profile.maxContactDiameterMm ?? maxForceBudgetTipDiaMm, maxForceBudgetTipDiaMm);
                    if (curDia >= localCap - 0.005) continue;
                    const newDia = Math.min(localCap, Math.max(curDia, Number((curDia * scale).toFixed(2))));
                    if (newDia <= curDia + 0.005) continue;
                    profile.contactDiameterMm = newDia;
                    const targetBody = Math.min(1.35, Math.max(profile.bodyDiameterMm, Number((newDia * 1.8).toFixed(2))));
                    if (targetBody > profile.bodyDiameterMm) {
                        profile.bodyDiameterMm = targetBody;
                    }
                    upsizedIds.add(eid);
                    forceBudgetTipUpsizes++;
                }
            }
            if (forceBudgetTipUpsizes > 0) {
                budgetGraph = buildSupportGraph(draft, modelId);
            }

            // Step 2: Add bounded interior/perimeter contacts on under-capacity
            // component ancestor surfaces where capacity deficit remains.
            const remainingDeficits = forceBudgetTipUpsizes > 0
                ? computeCausalComponentDeficits(
                    budgetGraph,
                    tractionProfile,
                    causalForceBudgetSurfaces,
                    supportStrengthMpa,
                )
                : initialDeficits;

            const existingTips = collectSupportTips(draft, modelId, spikeTwigExclude);
            const fbCandidates: CandidatePoint[] = [];
            const addTipDiaMm = Math.min(maxForceBudgetTipDiaMm, Math.max(activeBand.tipContactDiameterMm, 0.38));
            const perNewTipCapN = (supportStrengthMpa * Math.PI * 0.25 * addTipDiaMm * addTipDiaMm) / VON_MISES_SHEAR_FACTOR;

            for (const def of remainingDeficits) {
                if (fbCandidates.length >= forceBudgetAddCap) break;
                if (!(def.deficitN > 1e-4) || def.ancestorSurfaces.length === 0) continue;
                let needed = Math.min(
                    forceBudgetAddCap - fbCandidates.length,
                    Math.ceil(def.deficitN / Math.max(1e-4, perNewTipCapN)),
                );
                if (needed <= 0) continue;

                // Prefer formation overhangs first, then steep flats, then discrete flanks.
                const orderedSurfaces = [...def.ancestorSurfaces].sort((a, b) =>
                    Number(a.source !== 'overhang') - Number(b.source !== 'overhang')
                    || Number(Boolean(a.steepFlat)) - Number(Boolean(b.steepFlat))
                    || (b.areaMm2 ?? 0) - (a.areaMm2 ?? 0)
                    || a.id.localeCompare(b.id),
                );
                const seeds = [{ x: def.copX, y: def.copY, demandN: def.demandN, capacityN: def.capacityN }];
                const allActiveTips = [
                    ...existingTips,
                    ...fbCandidates.map((c) => c.tipPos),
                ];

                for (const island of orderedSurfaces) {
                    if (needed <= 0 || fbCandidates.length >= forceBudgetAddCap) break;
                    const take = Math.min(needed, forceBudgetAddCap - fbCandidates.length);
                    const points = island.contactVoxels && island.contactVoxels.count > 0
                        ? selectForceCoveragePoints(
                            island,
                            seeds,
                            allActiveTips,
                            take,
                            {
                                sigmaMm: Math.max(1.2, coverageRadiusForRegion(island)),
                                minSpacingMm: Math.min(MIN_FORCE_BUDGET_ADD_SPACING_MM, 1.4),
                            },
                        )
                        : [];
                    for (const point of points) {
                        if (needed <= 0 || fbCandidates.length >= forceBudgetAddCap) break;
                        const augmented = Boolean(island.steepFlat);
                        const candidate: CandidatePoint = {
                            id: `force-${island.id}-${point.x.toFixed(2)}-${point.y.toFixed(2)}`,
                            tipPos: { x: point.x, y: point.y, z: point.z },
                            tipNormal: { ...(island.surfaceNormal ?? { x: 0, y: 0, z: -1 }) },
                            modelId,
                            source: 'overhang',
                            islandId: island.id,
                            islandAreaMm2: island.areaMm2 ?? autoSettings.areaPerSupportMm2,
                            zHeight: point.z,
                            priority: augmented ? -1 : 0,
                            gridPoint: preserveGridColumns && !augmented,
                            tipDiameterMm: addTipDiaMm,
                        };
                        if (augmented) {
                            preResolvedCandidates.add(candidate);
                            forceBudgetAugmentedAttempts++;
                        }
                        forceBudgetAttempts++;
                        fbCandidates.push(candidate);
                        allActiveTips.push(candidate.tipPos);
                        needed--;
                    }
                }
            }

            // Also honor any local over-budget Voronoi rows if capacity budget still has headroom.
            if (fbCandidates.length < forceBudgetAddCap) {
                const budget = computeForceBudgetFromGraph(
                    budgetGraph,
                    tractionProfile,
                    forceBudgetSurfaces,
                    supportStrengthMpa,
                );
                const overBudget = budget.rows
                    .filter((row) => row.addPoint && row.deficitN > 0)
                    .sort((a, b) => Number(a.addPoint!.steepFlat) - Number(b.addPoint!.steepFlat));

                const surfaceById = new Map(forceBudgetSurfaces.map((island) => [island.id, island]));
                interface DeficitGroup {
                    island: DetectedIsland | undefined;
                    rows: typeof overBudget;
                    deficitN: number;
                    capacityN: number;
                }
                const groups = new Map<string, DeficitGroup>();
                for (const row of overBudget) {
                    const point = row.addPoint!;
                    let group = groups.get(point.islandId);
                    if (!group) {
                        group = { island: surfaceById.get(point.islandId), rows: [], deficitN: 0, capacityN: 0 };
                        groups.set(point.islandId, group);
                    }
                    group.rows.push(row);
                    group.deficitN += row.deficitN;
                    group.capacityN = Math.max(group.capacityN, row.capacityN);
                }

                const existingPlusAdded = [
                    ...existingTips,
                    ...fbCandidates.map((c) => c.tipPos),
                ];
                for (const [islandId, group] of groups) {
                    if (fbCandidates.length >= forceBudgetAddCap) break;
                    const needed = forceDrivenContactCount(group.deficitN, group.capacityN);
                    if (needed <= 0) continue;
                    const remaining = forceBudgetAddCap - fbCandidates.length;
                    const seedRows = group.rows;
                    const firstPoint = seedRows[0].addPoint!;
                    const island = group.island;
                    const seeds = seedRows.map((row) => ({
                        x: row.addPoint!.pos.x,
                        y: row.addPoint!.pos.y,
                        demandN: row.demandN,
                        capacityN: row.capacityN,
                    }));
                    const points = island && island.contactVoxels && island.contactVoxels.count > 0
                        ? selectForceCoveragePoints(
                            island,
                            seeds,
                            existingPlusAdded,
                            Math.min(needed, remaining),
                            {
                                sigmaMm: Math.max(1.2, coverageRadiusForRegion(island)),
                                minSpacingMm: MIN_FORCE_BUDGET_ADD_SPACING_MM,
                            },
                        )
                        : [];
                    if (points.length === 0) {
                        for (const row of seedRows) {
                            if (points.length >= Math.min(needed, remaining)) break;
                            const p = row.addPoint!.pos;
                            if (points.some((other) => Math.hypot(other.x - p.x, other.y - p.y) < MIN_FORCE_BUDGET_ADD_SPACING_MM)) continue;
                            if (existingPlusAdded.some((other) => Math.hypot(other.x - p.x, other.y - p.y) < MIN_FORCE_BUDGET_ADD_SPACING_MM)) continue;
                            points.push({ x: p.x, y: p.y, z: p.z, score: 0 });
                        }
                    }

                    for (const point of points) {
                        if (fbCandidates.length >= forceBudgetAddCap) break;
                        const augmented = firstPoint.steepFlat;
                        const candidate: CandidatePoint = {
                            id: `force-${islandId}-${point.x.toFixed(2)}-${point.y.toFixed(2)}`,
                            tipPos: { x: point.x, y: point.y, z: point.z },
                            tipNormal: augmented
                                ? { ...(island?.surfaceNormal ?? firstPoint.normal) }
                                : { ...firstPoint.normal },
                            modelId,
                            source: 'overhang',
                            islandId,
                            islandAreaMm2: island?.areaMm2 ?? autoSettings.areaPerSupportMm2,
                            zHeight: point.z,
                            priority: augmented ? -1 : 0,
                            gridPoint: preserveGridColumns && !augmented,
                        };
                        if (augmented) {
                            preResolvedCandidates.add(candidate);
                            forceBudgetAugmentedAttempts++;
                        }
                        forceBudgetAttempts++;
                        fbCandidates.push(candidate);
                        existingPlusAdded.push(candidate.tipPos);
                    }
                }
            }

            if (fbCandidates.length > 0) {
                applyContactTipCaps(fbCandidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                for (const candidate of fbCandidates) {
                    const ledgerBefore = forestLedger.length;
                    if (placeOne(candidate) === 'reject') continue;
                    stampForceBudgetGeneratedBy(ledgerBefore);
                    forceBudgetAdds++;
                    if (preResolvedCandidates.has(candidate)) forceBudgetAugmentedPlaced++;
                }
            }
        }
    }
    if (forceBudgetAdds > 0 || forceBudgetAttempts > 0 || forceBudgetTipUpsizes > 0) {
        console.log(LOG_PREFIX,
            `Force budget: ${forceBudgetTipUpsizes} tip(s) upsized, ${forceBudgetAdds}/${forceBudgetAttempts} contact(s) added on over-loaded cells` +
            (forceBudgetAugmentedAttempts > 0
                ? ` (${forceBudgetAugmentedPlaced}/${forceBudgetAugmentedAttempts} force-augmented)`
                : ''));
    }

    perfMeasure('gap-fill:force-budget', 'gap-fill:force-budget');
    perfMark('gap-fill:retry');
    // ── Trunk-error retry ────────────────────────────────────────────
    // A candidate whose trunk cannot be built used to be dropped whenever it did
    // not come through the trunk-anchor pass (gap-fill, near-plate, clustered
    // members). Retry those as a wide fan onto any clear host: the same leaf/
    // branch the rescue queue builds for anchors, so a contact whose pillar is
    // occluded still gets a load path instead of nothing.
    let trunkErrorRetriesAttempted = 0;
    let trunkErrorRetriesRescued = 0;
    if (trunkErrorBacklog.length > 0 && resolvedMesh) {
        const retryLimit = Math.min(128, Math.max(MAX_TRUNK_ERROR_RETRIES, Math.ceil(trunkErrorBacklog.length * 0.6)));
        for (const candidate of trunkErrorBacklog.slice(0, retryLimit)) {
            trunkErrorRetriesAttempted++;
            const preset = presetForArea(candidate.islandAreaMm2);
            const isProtectedRetry = isPolicyProtectedCandidate(candidate, placementPolicy);
            try {
                const retryPool = collectHostFanShaftPointsNear(
                    draft,
                    modelId,
                    candidate.tipPos,
                    CAVITY_FAN_RADIUS_MM,
                );
                const fan = fanLeafToHost(
                    candidate.tipPos,
                    candidate.modelId,
                    retryPool,
                    gridHostIds,
                    `auto-retry-${candidate.id}`,
                    CAVITY_FAN_RADIUS_MM,
                    CAVITY_FAN_RADIUS_MM,
                    synthesisMaxAngleDeg,
                    autoSettings.maxAttachmentsPerTrunk,
                    draft,
                    resolvedMesh,
                    hostedOriginForSource(candidate.source),
                    'steepest',
                    MAX_UNBRACED_BRANCH_SPAN_MM,
                    undefined,
                    autoSettings,
                    candidate.tipDiameterMm,
                    undefined,
                    { tipIndex, relaxedProtectedPacking: isProtectedRetry },
                );
                if (fan.ok) {
                    draft = fan.draft;
                    trunkErrorRetriesRescued++;
                    placed[fan.kind]++;
                    presets[preset]++;
                    diagnostics.candidatesBySource[candidate.source] =
                        (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
                    if (rejectionReasons.trunk_build_error) {
                        rejectionReasons.trunk_build_error--;
                        rejectedCount = Math.max(0, rejectedCount - 1);
                    }
                    if (fan.entityId && isLedgerKind(fan.kind)) {
                        forestLedger.push({
                            displayId: candidate.id,
                            kind: fan.kind,
                            entityId: fan.entityId,
                            ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
                            areaMm2: candidate.islandAreaMm2,
                            zHeight: candidate.zHeight,
                            preset,
                            bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                        });
                    }
                    continue;
                }
                if (tryCommitDoglegWithTipIndex(candidate, preset)) {
                    trunkErrorRetriesRescued++;
                    if (rejectionReasons.trunk_build_error) {
                        rejectionReasons.trunk_build_error--;
                        rejectedCount = Math.max(0, rejectedCount - 1);
                    }
                    continue;
                }
                if (
                    !candidate.gridPoint
                    && (candidate.source === 'voxel' || candidate.source === 'minima' || candidate.source === 'intersection')
                ) {
                    const retryPerturbations = generateDiskCoveringPerturbations({
                        originPos: candidate.tipPos,
                        tipDiameterMm: candidate.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                        mesh: resolvedMesh,
                        synthesisOptions: synthesisOpts,
                        tipIndex,
                        extendedSearch: candidate.source === 'minima' || candidate.source === 'intersection' || isProtectedRetry,
                        relaxedConflictPacking: isProtectedRetry,
                    });
                    for (const p of retryPerturbations) {
                        const pCand: CandidatePoint = {
                            ...candidate,
                            tipPos: p.pos,
                            tipNormal: p.synthNormal,
                            surfaceNormal: p.rawNormal,
                            ...(p.synthesisRegime ? { synthesisRegime: p.synthesisRegime } : {}),
                            zHeight: p.pos.z,
                            preResolved: true,
                        };
                        preResolvedCandidates.add(pCand);
                        const pRetryPool = collectHostFanShaftPointsNear(
                            draft,
                            pCand.modelId,
                            pCand.tipPos,
                            CAVITY_FAN_RADIUS_MM,
                        );
                        const pFan = fanLeafToHost(
                            pCand.tipPos,
                            pCand.modelId,
                            pRetryPool,
                            gridHostIds,
                            `auto-retry-${pCand.id}`,
                            CAVITY_FAN_RADIUS_MM,
                            CAVITY_FAN_RADIUS_MM,
                            synthesisMaxAngleDeg,
                            autoSettings.maxAttachmentsPerTrunk,
                            draft,
                            resolvedMesh,
                            hostedOriginForSource(pCand.source),
                            'steepest',
                            MAX_UNBRACED_BRANCH_SPAN_MM,
                            undefined,
                            autoSettings,
                            pCand.tipDiameterMm,
                            undefined,
                            { tipIndex, relaxedProtectedPacking: isProtectedRetry },
                        );
                        if (pFan.ok) {
                            draft = pFan.draft;
                            trunkErrorRetriesRescued++;
                            placed[pFan.kind]++;
                            presets[preset]++;
                            diagnostics.candidatesBySource[pCand.source] =
                                (diagnostics.candidatesBySource[pCand.source] ?? 0) + 1;
                            if (rejectionReasons.trunk_build_error) {
                                rejectionReasons.trunk_build_error--;
                                rejectedCount = Math.max(0, rejectedCount - 1);
                            }
                            if (pFan.entityId && isLedgerKind(pFan.kind)) {
                                forestLedger.push({
                                    displayId: pCand.id,
                                    kind: pFan.kind,
                                    entityId: pFan.entityId,
                                    ...(pCand.islandId ? { islandId: pCand.islandId } : {}),
                                    areaMm2: pCand.islandAreaMm2,
                                    zHeight: pCand.zHeight,
                                    preset,
                                    bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                });
                            }
                            break;
                        }
                        if (tryCommitDoglegWithTipIndex(pCand, preset)) {
                            trunkErrorRetriesRescued++;
                            if (rejectionReasons.trunk_build_error) {
                                rejectionReasons.trunk_build_error--;
                                rejectedCount = Math.max(0, rejectedCount - 1);
                            }
                            break;
                        }
                    }
                }
                const retryTipDia = candidate.tipDiameterMm ?? activeBand.tipContactDiameterMm;
                const retryBridge = buildCavityBridge(
                    candidate.tipPos,
                    candidate.tipNormal,
                    candidate.modelId,
                    resolvedMesh,
                    {
                        shaftDiameterMm: activeBand.shaftDiameterMm,
                        tipContactDiameterMm: retryTipDia,
                        origin: hostedOriginForSource(candidate.source),
                    },
                );
                if (retryBridge && !entityHasBlockedContact(candidate.modelId, resolvedMesh, retryBridge.kind, retryBridge.entity)) {
                    const crosses = cavityTester
                        && crossesCavityBoundary(memberCavityPaths(draft, retryBridge.kind, retryBridge.entity), cavityTester, candidate.modelId);
                    if (!crosses) {
                        const record = retryBridge.entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
                        let maxSpanMm = 0;
                        for (const { field } of contactEndpointsFor(retryBridge.kind)) {
                            const p = record[field]?.pos;
                            if (!p) continue;
                            maxSpanMm = Math.max(
                                maxSpanMm,
                                Math.hypot(candidate.tipPos.x - p.x, candidate.tipPos.y - p.y, candidate.tipPos.z - p.z),
                            );
                        }
                        if (
                            maxSpanMm <= effectiveMaxCavityBridgeMm
                            && !extractBridgeConflict(tipIndex, retryBridge.kind, retryBridge.entity, retryTipDia)
                        ) {
                            if (retryBridge.kind === 'stick' && maxSpanMm > MAX_CAVITY_BRIDGE_MM) {
                                const minLongStickDia = Math.min(1.5, Number((1.0 + (maxSpanMm - MAX_CAVITY_BRIDGE_MM) * 0.02).toFixed(2)));
                                for (const seg of retryBridge.entity.segments ?? []) {
                                    if (seg.diameter < minLongStickDia) seg.diameter = minLongStickDia;
                                }
                            }
                            draft = draftAddEntity(draft, retryBridge.kind, retryBridge.entity);
                            registerEntityTips(tipIndex, retryBridge.kind, retryBridge.entity, retryTipDia);
                            trunkErrorRetriesRescued++;
                            placed[retryBridge.kind]++;
                            presets[preset]++;
                            diagnostics.candidatesBySource[candidate.source] =
                                (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
                            if (rejectionReasons.trunk_build_error) {
                                rejectionReasons.trunk_build_error--;
                                rejectedCount = Math.max(0, rejectedCount - 1);
                            }
                            if (isLedgerKind(retryBridge.kind)) {
                                forestLedger.push({
                                    displayId: candidate.id,
                                    kind: retryBridge.kind,
                                    entityId: retryBridge.entity.id,
                                    ...(candidate.islandId ? { islandId: candidate.islandId } : {}),
                                    areaMm2: candidate.islandAreaMm2,
                                    zHeight: candidate.zHeight,
                                    preset,
                                    bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                });
                            }
                        }
                    }
                }
            } catch {
                // A rescue is best-effort; the original rejection stands.
            }
        }
    perfMeasure('gap-fill:retry', 'gap-fill:retry');
    if (trunkErrorRetriesAttempted > 0) {
        diagnostics.trunkErrorRetries = {
            attempted: trunkErrorRetriesAttempted,
            rescued: trunkErrorRetriesRescued,
        };
            console.log(LOG_PREFIX,
                `Trunk-error retry: ${trunkErrorRetriesRescued}/${trunkErrorRetriesAttempted} rescued as fan/dogleg links`);
        }
    }

    console.log(LOG_PREFIX,
        `Step 3/3: ${SUPPORT_TYPES.map((d) => `${placed[d.id]}${typeWord(d.id).charAt(0)}`).join(' ')} — ${rejectedCount} rejected ` +
        `| presets: detail=${presets.detail} structure=${presets.structure} anchor=${presets.anchor}`);

    timingEnd('gap-fill');
    reportPhase('Filling gaps', 1, 1);
    reportPhase('Analysing supports', 0, 1);
    timingStart('analytics');

    // ── Coverage analytics ────────────────────────────────────────
    // Load-aware cull: a bare standalone overhang pillar is only a load path.
    // If its island is still not in deficit without it, the contact is
    // cosmetic — the eye-socket pillar that reads as a random support. Starts
    // and hosted trunks are excluded inside. Run before the coverage read so
    // the report cannot claim the culled island is still covered.
    perfMark('analytics:cull');
    try {
        const preCullTrunkIds = Object.keys(draft.trunks);
        const cull = cullLoadSurplusStandaloneOverhangs(
            draft,
            forestLedger,
            islands,
            modelId,
            autoSettings.areaPerSupportMm2,
            poseStability?.dragMomentMm3,
            poseStability?.totalDragMomentMm3,
            toppleCoverageNeeded,
            {
                preserveManual: true,
                gridHostIds,
                gridEnabled: Boolean(gridEnabled),
                policy: placementPolicy,
                mesh: resolvedMesh ?? undefined,
                layerHeightMm: effectiveLayerHeightMm,
                tipIndex,
                tractionProfile,
                supportStrengthMpa,
            },
        );
        if (cull.removed.length > 0) {
            draft = cull.draft;
            for (const tid of preCullTrunkIds) {
                if (!draft.trunks[tid]) unregisterEntityTips(tipIndex, tid);
            }
            for (const cid of cull.culledIslandIds) {
                intentionallyUncoveredIds.add(cid);
            }
            forestLedger = cull.ledger;
            diagnostics.hostsByKind.standalone = Math.max(
                0,
                diagnostics.hostsByKind.standalone - cull.removed.length,
            );
            diagnostics.loadCull = { removed: cull.removed.length, ids: cull.removed };
            console.log(LOG_PREFIX,
                `Load-aware cull: removed ${cull.removed.length} surplus overhang member(s) ` +
                `on surplus islands — ${cull.removed.join(', ')}`);
        }
    } catch (e) {
        console.warn(LOG_PREFIX,
            `Load-aware cull failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
    } finally {
        perfMeasure('analytics:cull', 'analytics:cull');
    }

    const recomputeCoverageAnalytics = (currentDraft: SupportState) =>
        computeCoverageAnalyticsSnapshot(
            currentDraft,
            islands,
            modelId,
            resolvedMesh,
            spikeTwigEntityIds,
            placementPolicy,
            coverageTargetFraction,
        );
    perfMark('analytics:coverage');
    const coverageSnapshot = recomputeCoverageAnalytics(draft);
    perfMeasure('analytics:coverage', 'analytics:coverage');
    const { supportedIds, targetMetIds, totalArea } = coverageSnapshot;
    let { coveredArea } = coverageSnapshot;

    // ── Sizing debug info ───────────────────────────────────────────
    let sizingDebug: AutoPlaceAnalytics['sizingDebug'];
    if (modelCtx && candidates.length > 0) {
        const weightG = modelCtx.modelVolumeMm3 * RESIN_DENSITY_G_PER_MM3;
        const factors = modelSizingFactors(modelCtx, autoSettings);
        const areas = candidates.map(c => c.islandAreaMm2);
        areas.sort((a, b) => a - b);
        const minArea = areas[0];
        const maxArea = areas[areas.length - 1];
        const avgArea = areas.reduce((s, a) => s + a, 0) / areas.length;
        const zMax = Math.max(...candidates.map(c => c.zHeight), 1);
        // Sample min/max/avg candidates for shaft diameter range.
        const makeSample = (area: number, z: number): CandidatePoint => ({
            id: 'dbg', tipPos: { x: 0, y: 0, z: 0 }, tipNormal: { x: 0, y: 0, z: -1 },
            modelId: '', source: 'voxel', islandAreaMm2: area,
            zHeight: z, priority: 0,
        });
        const sizeScale = autoSettings.sizeScale;
        const sMin = sizeParameters(makeSample(minArea, 10), sizeScale, modelCtx, autoSettings);
        const sMax = sizeParameters(makeSample(maxArea, zMax), sizeScale, modelCtx, autoSettings);
        const sAvg = sizeParameters(makeSample(avgArea, zMax / 2), sizeScale, modelCtx, autoSettings);
        sizingDebug = {
            modelVolumeMm3: Math.round(modelCtx.modelVolumeMm3),
            estimatedWeightG: round2Mm(weightG),
            totalCandidates: modelCtx.totalCandidates,
            // Honest mass share: total model weight divided by the number of
            // placed supports. A load share, not a force estimate.
            weightPerSupportG: round2Mm(placedHostCount() > 0 ? weightG / placedHostCount() : 0),
            // What the sizing itself read: the estimated share at placement
            // time (candidates, not placed hosts) and the factors it produced.
            modelSizeMm: round2Mm(factors.sizeMm),
            loadShareG: round2Mm(factors.loadShareG),
            sizeFactor: round2Mm(factors.sizeFactor),
            loadFactor: round2Mm(factors.loadFactor),
            avgIslandAreaMm2: round2Mm(avgArea),
            standaloneHosts: diagnostics.hostsByKind.standalone,
            gridInfillHosts: diagnostics.hostsByKind.gridInfill + diagnostics.hostsByKind.coverageFill,
            shaftDiameterRange: {
                min: round2Mm(sMin.shaftDiameterMm ?? 0),
                max: round2Mm(sMax.shaftDiameterMm ?? 0),
                avg: round2Mm(sAvg.shaftDiameterMm ?? 0),
            },
            tipContactRange: {
                min: round2Mm(sMin.tipContactDiameterMm ?? 0),
                max: round2Mm(sMax.tipContactDiameterMm ?? 0),
                avg: round2Mm(sAvg.tipContactDiameterMm ?? 0),
            },
        };
    }

    analytics = {
        islandsCovered: coverageSnapshot.islandsCovered,
        islandsUncovered: coverageSnapshot.islandsUncovered,
        startIslands: 0,
        startsUnderSupported: 0,
        presets,
        rejectionReasons,
        areaCoverage: coverageSnapshot.areaCoverage,
        placement: diagnostics,
        sizingDebug,
    };
    console.log(LOG_PREFIX,
        `Coverage: ${analytics.islandsCovered}/${analytics.islandsCovered + analytics.islandsUncovered} islands (${(analytics.areaCoverage * 100).toFixed(0)}% of area). ` +
        `${analytics.islandsUncovered} islands uncovered.`);

    timingEnd('analytics');
    reportPhase('Analysing supports', 1, 1);
    reportPhase('Fanning leaves', 0, 1);
    timingStart('fanning');

    // ── Post-placement leaf fanning (iterative convergence) ──────────
    const fanRadiusMm = Math.max(MIN_LEAF_FAN_RADIUS_MM, autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM);
    const fanMaxAngleDeg = Math.min(
        autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
        memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
    );

    console.log(LOG_PREFIX,
        `Leaf fanning: ${analytics.islandsUncovered} uncovered islands, ${placedHostCount()} hosts available. ` +
        `Max ${MAX_FANNING_PASSES} passes, fan radius ${fanRadiusMm}mm, max angle ${fanMaxAngleDeg}°.`);

    for (let pass = 0; pass < MAX_FANNING_PASSES && analytics.islandsUncovered > 0; pass++) {
        if (collectHostEntities(draft).length === 0) {
            console.log(LOG_PREFIX, `Leaf fanning pass ${pass}: no shaft points — breaking.`);
            break;
        }

        let fannedCount = 0;
        let passDiscreteTips: Vec3[] | null = null;
        const getPassDiscreteTips = (): Vec3[] => {
            if (!passDiscreteTips) {
                passDiscreteTips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
            }
            return passDiscreteTips;
        };

        let skippedDist = 0;
        let skippedAngle = 0;
        let skippedSameZ = 0;
        let skippedCross = 0;
        let skippedOther = 0;

        // `islandsToCover`, not `islands`: the steep-flat gate drops
        // self-supporting walls from coverage when the pose is stable. Fanning
        // the raw island list bypassed that gate and stuck leaves onto the
        // steep side of a part, where the contact resists nothing.
        for (const island of islandsToCover) {
            if (
                intentionallyUncoveredIds.has(island.id)
                || skippedMicroIds.has(island.id)
                || isLargeOverhangCoveredVoxelStart(island)
                || targetMetIds.has(island.id)
            ) {
                continue;
            }
            // An internal contact may not fan to an exterior host; its only
            // legal support is the cavity bridge tried at placement time.
            if (island.interior) continue;
            const isProtectedFanIsland = isPolicyProtectedIsland(island, placementPolicy);
            const isProtectedDiscreteFan = isProtectedFanIsland && island.source !== 'overhang';
            const currentFanTips = isProtectedDiscreteFan
                ? getPassDiscreteTips()
                : undefined;
            const fanTargets = isProtectedDiscreteFan && island.subApexes && island.subApexes.length > 0
                ? [island.contact, ...island.subApexes].filter(
                    (ap) => !isProtectedApexCoveredByTips(ap, currentFanTips!, placementPolicy.tipContactDiameterMm, resolvedMesh),
                )
                : [island.contact];
            if (fanTargets.length === 0) continue;

            for (let tIdx = 0; tIdx < fanTargets.length; tIdx++) {
                const targetPt = fanTargets[tIdx];
                const fanCandidate = candidateFromIsland(island, effectiveLayerHeightMm);
                fanCandidate.modelId = modelId;
                fanCandidate.tipPos = { x: targetPt.x, y: targetPt.y, z: targetPt.z };
                fanCandidate.zHeight = targetPt.z;
                if (resolvedMesh) {
                    const resolvedFan = resolveSurfaceNormal(
                        fanCandidate.tipPos,
                        resolvedMesh,
                        synthesisOpts,
                        (isProtectedDiscreteFan || isMinimaFamilyIsland(island)) ? { anchorAtRadiusZero: true } : undefined,
                    );
                    fanCandidate.tipNormal = resolvedFan.normal;
                    if (resolvedFan.hit) {
                        const keepDiscreteAnchor = fanCandidate.source !== 'overhang'
                            && (
                                Math.hypot(resolvedFan.point.x - fanCandidate.tipPos.x, resolvedFan.point.y - fanCandidate.tipPos.y) > 0.22
                                || Math.abs(resolvedFan.point.z - fanCandidate.tipPos.z) > 0.10
                            );
                        if (!keepDiscreteAnchor) {
                            fanCandidate.tipPos = resolvedFan.point;
                            fanCandidate.zHeight = resolvedFan.point.z;
                        }
                    }
                    applyContactTipCaps([fanCandidate], resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                }
                const fanTag = tIdx === 0 ? `auto-fan-${island.id}-p${pass}` : `auto-fan-${island.id}-sub${tIdx}-p${pass}`;
                const targetFanPool = collectHostFanShaftPointsNear(
                    draft,
                    modelId,
                    fanCandidate.tipPos,
                    Math.max(fanRadiusMm, GRID_HOST_FAN_RADIUS_MM),
                );
                let fan = fanLeafToHost(
                    { x: fanCandidate.tipPos.x, y: fanCandidate.tipPos.y, z: fanCandidate.tipPos.z },
                    modelId,
                    targetFanPool,
                    gridHostIds,
                    fanTag,
                    fanRadiusMm,
                    GRID_HOST_FAN_RADIUS_MM,
                    fanMaxAngleDeg,
                    autoSettings.maxAttachmentsPerTrunk,
                    draft,
                    resolvedMesh ?? undefined,
                    island.source === 'overhang' ? 'overhang' : 'island',
                    undefined,
                    undefined,
                    undefined,
                    autoSettings,
                    fanCandidate.tipDiameterMm,
                    undefined,
                    { tipIndex, relaxedProtectedPacking: isProtectedFanIsland },
                );
                if (
                    !fan.ok
                    && resolvedMesh
                    && (island.source === 'voxel' || island.source === 'minima' || island.class === 'intersection')
                ) {
                    const fanPerturbations = generateDiskCoveringPerturbations({
                        originPos: fanCandidate.tipPos,
                        tipDiameterMm: fanCandidate.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                        mesh: resolvedMesh,
                        synthesisOptions: synthesisOpts,
                        tipIndex,
                        extendedSearch: isProtectedFanIsland || island.source === 'minima' || island.class === 'intersection',
                        relaxedConflictPacking: isProtectedFanIsland,
                    });
                    for (const p of fanPerturbations) {
                        const retryFan = fanLeafToHost(
                            p.pos,
                            modelId,
                            collectHostFanShaftPointsNear(
                                draft,
                                modelId,
                                p.pos,
                                Math.max(fanRadiusMm, GRID_HOST_FAN_RADIUS_MM),
                            ),
                            gridHostIds,
                            fanTag,
                            fanRadiusMm,
                            GRID_HOST_FAN_RADIUS_MM,
                            fanMaxAngleDeg,
                            autoSettings.maxAttachmentsPerTrunk,
                            draft,
                            resolvedMesh,
                            'island',
                            undefined,
                            undefined,
                            undefined,
                            autoSettings,
                            fanCandidate.tipDiameterMm,
                            undefined,
                            { tipIndex, relaxedProtectedPacking: isProtectedFanIsland },
                        );
                        if (retryFan.ok) {
                            fan = retryFan;
                            break;
                        }
                    }
                }
                if (!fan.ok) {
                    if (fan.reason === 'noHost') skippedDist++;
                    else if (fan.reason === 'angle') skippedAngle++;
                    else if (fan.reason === 'sameZ') skippedSameZ++;
                    else if (fan.reason === 'cross') skippedCross++;
                    else skippedOther++;
                    continue;
                }
                draft = fan.draft;
                fannedCount++;
                placed[fan.kind]++;
                passDiscreteTips = null;
                if (!supportedIds.has(island.id)) {
                    const allCoveredNow = !isProtectedDiscreteFan || isProtectedDiscreteIslandCoveredByTips(
                        island,
                        getPassDiscreteTips(),
                        placementPolicy.tipContactDiameterMm,
                        resolvedMesh,
                    );
                    if (allCoveredNow) {
                        analytics.islandsCovered += 1;
                        analytics.islandsUncovered = Math.max(0, analytics.islandsUncovered - 1);
                        coveredArea += (island.areaMm2 ?? 0);
                        supportedIds.add(island.id);
                    }
                }
                forestLedger.push({
                    displayId: island.id,
                    kind: fan.kind,
                    entityId: fan.entityId,
                    islandId: island.id,
                    areaMm2: island.areaMm2 ?? 0,
                    zHeight: fanCandidate.zHeight,
                    preset: presetForArea(island.areaMm2 ?? 0),
                    bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                });
                console.log(LOG_PREFIX,
                    `${typeWord(fan.kind)} (fan p${pass}) ${island.id} → ${typeWord(fan.hostTypeId).toLowerCase()} ${fan.hostId} ` +
                    `dist=${fan.distMm.toFixed(1)}mm angle=${fan.angleDeg.toFixed(0)}°`);
            }
        }

        if (fannedCount > 0) {
            analytics.areaCoverage = totalArea > 0 ? Math.min(1, coveredArea / totalArea) : 0;
            console.log(LOG_PREFIX,
                `Leaf fanning pass ${pass}: ${fannedCount} leaves, ` +
                `${analytics.islandsUncovered} islands still uncovered.`);
        } else {
            console.log(LOG_PREFIX,
                `Leaf fanning pass ${pass}: 0 leaves — ` +
                `${skippedDist} too far (>${fanRadiusMm}mm), ` +
                `${skippedAngle} angle too steep (>${fanMaxAngleDeg}°), ` +
                `${skippedSameZ} same Z (can't attach), ` +
                `${skippedCross} crossing another support, ` +
                `${skippedOther} blocked/build/capacity.`);
            break;
        }
    }

    timingEnd('fanning');
    reportPhase('Fanning leaves', 1, 1);
    reportPhase('Checking coverage', 0, 1);
    timingStart('surface-coverage');

    // ── Overhang surface coverage ──────────────────────────────────
    // Large flat overhangs need more than one support to distribute
    // peel forces evenly.  Use the island's contactVoxels footprint
    // to place additional supports across the surface.
    const OVERHANG_AREA_THRESHOLD_MM2 = Math.max(1.5, autoSettings.gridAreaThresholdMm2 * 0.375);
    const OVERHANG_GRID_SPACING_MM = Math.max(
        1.5,
        Math.sqrt(Math.max(0.5, autoSettings.areaPerSupportMm2)) * (autoSettings.flatDensityBoost ?? 0.7) * 1.13,
    );

    let overhangSupportsPlaced = 0;
    let detachedTipPositions: Array<{ x: number; y: number; z: number }> | null = null;
    // A coverage branch is a STUB off a trunk, never a bridge across the
    // island: the same reach a placement fan allows.
    const COVERAGE_STUB_REACH_MM = Math.max(MIN_LEAF_FAN_RADIUS_MM, autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM);
    // Host shafts for the stubs, sampled once. The host set is stable here:
    // the pass only adds branches.
    const stubHosts: Array<{ hostTypeId: SupportTypeId; hostId: string; segmentId: string; t: number; pos: { x: number; y: number; z: number }; diameter: number }> = [];
    for (const { hostTypeId, hostId, entity } of collectHostEntities(draft)) {
        // Stubs hang off this model's hosts only, like every other fan.
        if (entity.modelId !== modelId) continue;
        if (entity.origin === NEAR_PLATE_ORIGIN) continue;
        for (const seg of entity.segments) {
            const span = hostSegmentSpan(draft, entity, seg);
            if (!span) continue;
            const ts = seg.topJoint ? [0.25, 0.5, 0.75, 1] : [0.25, 0.5, 0.75];
            for (const t of ts) {
                stubHosts.push({
                    hostTypeId,
                    hostId,
                    segmentId: seg.id,
                    t,
                    pos: {
                        x: span.start.x + (span.end.x - span.start.x) * t,
                        y: span.start.y + (span.end.y - span.start.y) * t,
                        z: span.start.z + (span.end.z - span.start.z) * t,
                    },
                    diameter: seg.diameter ?? 1.0,
                });
            }
        }
    }

    for (const island of islandsToCover) {
        if (deferredEmptyReason !== null) break;
        if (intentionallyUncoveredIds.has(island.id) || skippedMicroIds.has(island.id)) continue;
        // Overhang regions and islands already covered by an overhang region are
        // gridded by the grid phase — this pass covers remaining flat voxel islands only.
        if (island.source === 'overhang' || island.coveredByOverhangId != null) continue;

        const area = island.areaMm2 ?? 0;
        const voxels = island.contactVoxels;
        if (area < OVERHANG_AREA_THRESHOLD_MM2 || !voxels || voxels.count < 3) continue;

        // Compute bounding box of contact voxels.
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let vi = 0; vi < voxels.count; vi++) {
            const vx = footprintX(voxels, vi);
            const vy = footprintY(voxels, vi);
            if (vx < minX) minX = vx;
            if (vy < minY) minY = vy;
            if (vx > maxX) maxX = vx;
            if (vy > maxY) maxY = vy;
        }
        const width = maxX - minX;
        const height = maxY - minY;
        if (width < OVERHANG_GRID_SPACING_MM && height < OVERHANG_GRID_SPACING_MM) continue;

        // Place a grid of support points across the footprint.
        const cols = Math.max(2, Math.round(width / OVERHANG_GRID_SPACING_MM));
        const rows = Math.max(2, Math.round(height / OVERHANG_GRID_SPACING_MM));

        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const gx = minX + (width * (c + 0.5)) / cols;
                const gy = minY + (height * (r + 0.5)) / rows;

                // Check if this grid point is within the voxel footprint
                // (simple containment: near any contact voxel). The nearest
                // footprint voxel also supplies the CELL's surface height —
                // the island's single contact Z used to stamp every cell,
                // leaving stepped islands with tips floating in air.
                let inFootprint = false;
                let cellZ = island.contact.z;
                let cellDist2 = OVERHANG_GRID_SPACING_MM * OVERHANG_GRID_SPACING_MM;
                for (let vi = 0; vi < voxels.count; vi++) {
                    const dx = gx - footprintX(voxels, vi);
                    const dy = gy - footprintY(voxels, vi);
                    const d2 = dx * dx + dy * dy;
                    if (d2 > cellDist2) continue;
                    cellDist2 = d2;
                    inFootprint = true;
                    cellZ = footprintZ(voxels, vi) ?? island.contact.z;
                }
                if (!inFootprint) continue;

                // Skip the centroid (already covered by the island's support).
                const cDist = (gx - island.contact.x) ** 2 + (gy - island.contact.y) ** 2;
                if (cDist < 1.0) continue;

                // Nearest trunk within stub reach. Reach is LATERAL (XY), the
                // same measure the fan radius uses — the trunk stands under
                // the island, so its top joint sits at the contact height and
                // a 3D distance would spend most of the budget on that gap.
                // Walking trunks and stamping the whole bbox from each of
                // them is what produced 10–24 mm near-horizontal branches
                // across the lattice.
                let host: typeof stubHosts[number] | null = null;
                let hostScore = Infinity;
                const reachSq = COVERAGE_STUB_REACH_MM * COVERAGE_STUB_REACH_MM;
                for (const candidate of stubHosts) {
                    const vHeadroom = cellZ - candidate.pos.z;
                    // Leave room for the ~2.6 mm contact cone plus a rising shaft segment so
                    // stub branches never attach level with their own cone base (0° wire).
                    if (vHeadroom < 4.0) continue;
                    const dx = gx - candidate.pos.x;
                    const dy = gy - candidate.pos.y;
                    const d2 = dx * dx + dy * dy;
                    if (d2 > reachSq) continue;
                    const score = d2 + vHeadroom * 0.25;
                    if (score >= hostScore) continue;
                    hostScore = score;
                    host = candidate;
                }
                if (!host) {
                    if (!island.isDetached) continue;
                    detachedTipPositions ??= collectContactPositions(draft, modelId);
                    const tooClose = detachedTipPositions.some(
                        (tp) =>
                            Math.hypot(tp.x - gx, tp.y - gy) <= 1.0 &&
                            Math.abs(tp.z - cellZ) <= 1.0,
                    );
                    if (tooClose) continue;
                    const bm: THREE.Mesh | undefined = resolvedMesh ?? undefined;
                    const resolved = resolveSurfaceNormal({ x: gx, y: gy, z: cellZ }, bm, synthesisOpts);
                    const standaloneCandidate: CandidatePoint = {
                        id: `detached-plate-${island.id}-${r}-${c}`,
                        tipPos: resolved.point,
                        tipNormal: resolved.normal,
                        modelId,
                        source: 'voxel',
                        islandAreaMm2: area / (rows * cols),
                        zHeight: resolved.point.z,
                        priority: 0,
                        interior: island.interior,
                    };
                    if (bm) {
                        applyContactTipCaps([standaloneCandidate], bm, autoSettings.tipContactMarginScale, autoSettings);
                        preResolvedCandidates.add(standaloneCandidate);
                    }
                    const outcome = placeOne(standaloneCandidate);
                    if (outcome !== 'reject') {
                        overhangSupportsPlaced++;
                        detachedTipPositions.push(resolved.point);
                    }
                    continue;
                }
                if (isHostAtAttachmentCapacity(host.hostTypeId, host.hostId, autoSettings.maxAttachmentsPerTrunk, draft)) continue;

                try {
                    const bm: THREE.Mesh | undefined = resolvedMesh ?? undefined;
                    const resolved = resolveSurfaceNormal({ x: gx, y: gy, z: cellZ }, bm, synthesisOpts);
                    // The id carries the host: without it two writers share a
                    // knot id and the earlier branch re-parents onto the later
                    // host (the "dozens of branches on one host" report).
                    const parentKnot = {
                        id: `auto-overhang-${host.hostId}-${island.id}-${r}-${c}`,
                        parentShaftId: host.segmentId,
                        t: host.t,
                        pos: host.pos,
                        diameter: host.diameter + 0.1,
                    };
                    const band = activeSizingBand(autoSettings);
                    let stubTipMm: number | undefined;
                    if (bm) {
                        const probe: CandidatePoint = {
                            id: `stub-${island.id}-${r}-${c}`,
                            tipPos: resolved.point,
                            tipNormal: resolved.normal,
                            modelId,
                            source: 'voxel',
                            islandAreaMm2: area,
                            zHeight: resolved.point.z,
                            priority: 0,
                        };
                        applyContactTipCaps([probe], bm, autoSettings.tipContactMarginScale, autoSettings);
                        stubTipMm = probe.tipDiameterMm !== undefined
                            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, probe.tipDiameterMm)
                            : undefined;
                    }
                    const stubRadiusMm = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, stubTipMm ?? band.tipContactDiameterMm) * 0.5;
                    const stubConflict = tipIndex.findConflict(resolved.point, resolved.normal, stubRadiusMm);
                    let supersededStubId: string | undefined;
                    if (stubConflict) {
                        if (!canSupersedeOverhangLeaf(draft, stubConflict, resolved.point.z)) continue;
                        supersededStubId = stubConflict.entityId;
                    }
                    const built = buildHostedBranch(
                        {
                            tipPos: resolved.point,
                            tipNormal: resolved.normal,
                            modelId,
                            parentKnot,
                            mesh: bm,
                            tipContactDiameterMm: stubTipMm ?? band.tipContactDiameterMm,
                            tipLengthMm: band.tipLengthMm,
                            tipPenetrationMm: band.tipPenetrationMm,
                            rootsDiameterMm: band.rootDiameterMm,
                        },
                        band.shaftDiameterMm,
                        host.diameter,
                        (attempt) => {
                            if (attempt.supportData.error) return true;
                            if (bm && branchCollidesWithSDF(attempt.branch, bm)) return true;
                            let prevZ = parentKnot.pos.z;
                            const coneZ = attempt.branch.contactCone?.pos.z ?? resolved.point.z;
                            for (const seg of attempt.branch.segments) {
                                const bz = seg.bottomJoint?.pos.z ?? prevZ;
                                const tz = seg.topJoint?.pos.z ?? coneZ;
                                if (tz - bz < 0.5) return true;
                                prevZ = tz;
                            }
                            if (branchPathCrossesSupports(attempt.branch, draft, host.hostId, undefined, supersededStubId, parentKnot.pos)) {
                                return true;
                            }
                            return false;
                        },
                        autoSettings,
                    );
                    if (!built) continue;
                    if (stubTipMm !== undefined && built.branch.contactCone) {
                        built.branch.contactCone = applyExplicitTipCapToCone(built.branch.contactCone, stubTipMm);
                    }
                    if (supersededStubId) {
                        draft = removeLeafAndUnusedKnot(draft, supersededStubId);
                        unregisterEntityTips(tipIndex, supersededStubId);
                    }
                    // The tips are voxel-island footprints — island origin.
                    built.branch.origin = 'island';
                    const memberTypeId = builtMemberTypeId(built.branch);
                    draft = draftAddPrimitive(draft, 'knots', parentKnot);
                    draft = draftAddEntity(draft, memberTypeId, built.branch);
                    registerEntityTips(tipIndex, memberTypeId, built.branch, activeBand.tipContactDiameterMm);
                    overhangSupportsPlaced++;
                    placed[memberTypeId]++;
                } catch {
                    // Skip this grid point.
                }
            }
        }
    }

    if (overhangSupportsPlaced > 0) {
        console.log(LOG_PREFIX,
            `Overhang coverage: ${overhangSupportsPlaced} additional branches placed for flat surfaces.`);
    }
    } catch (e) {
        // Safety net: no path here commits mid-run, so the live store still
        // holds the pre-run snapshot — restore it explicitly and report the
        // failure rather than letting a half-built plan escape.
        console.error(LOG_PREFIX,
            `Auto-support failed mid-run — rolling back.`,
            e instanceof Error ? e.message : String(e));
        setSnapshot(before);
        return null;
    }

    let changed = Object.values(placed).some((count) => count > 0);

    timingEnd('surface-coverage');
    reportPhase('Checking coverage', 1, 1);

    // ── Root merge: trunks whose plate roots stand together share one host ──
    let rootMergeStats: {
        merged: number;
        refusals: Partial<Record<string, number>>;
        nativeTimings?: {
            pairs: number;
            discoverMs: number;
            prefetchMs: number;
            loopMs: number;
            poolMs: number;
            passMs: number;
            dissolveMs: number;
            totalMs: number;
            collisionQueries: number;
            collisionHits: number;
        };
    } | undefined;

    if (changed) {
        perfMark('root-merge');
        try {
            const mergeOptions: RootMergeOptions = {
                mesh: resolvedMesh ?? undefined,
                gridHostIds,
                preserveGridColumns,
                preserveManual: true,
                maxAttachments: autoSettings.maxAttachmentsPerTrunk ?? 12,
                maxAngleDeg: Math.min(
                    autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
                    memberMaxAngleFromVerticalDeg(false),
                ),
                fanRadiusMm: Math.max(MIN_LEAF_FAN_RADIUS_MM, autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM),
                gridHostFanRadiusMm: GRID_HOST_FAN_RADIUS_MM,
                autoSettings,
                tipIndex,
            };
            let nativeMergeHandled = false;
            perfMark('root-merge:session');
            const placementSessionHandle = getPlacementSession();
            perfMeasure('root-merge:session', 'root-merge:session');
            if (placementSessionHandle) {
                try {
                    const sessionSettings = buildPlacementSessionSettings();
                    if (syncNativePlacementDraft(placementSessionHandle, draft, sessionSettings, modelId)) {
                        const band = activeSizingBand(autoSettings);
                        perfMark('root-merge:rpc');
                        const nativeResult = nativeRootMerge(placementSessionHandle, {
                            ...(mergeOptions.maxRootDistanceMm !== undefined
                                ? { maxRootDistanceMm: mergeOptions.maxRootDistanceMm }
                                : {}),
                            ...(mergeOptions.maxShaftDistanceMm !== undefined
                                ? { maxShaftDistanceMm: mergeOptions.maxShaftDistanceMm }
                                : {}),
                            maxAngleDeg: mergeOptions.maxAngleDeg,
                            maxAttachments: mergeOptions.maxAttachments,
                            fanRadiusMm: mergeOptions.fanRadiusMm,
                            gridHostFanRadiusMm: mergeOptions.gridHostFanRadiusMm,
                            gridHostIds: [...mergeOptions.gridHostIds],
                            ...(mergeOptions.preserveGridColumns !== undefined
                                ? { preserveGridColumns: mergeOptions.preserveGridColumns }
                                : {}),
                            ...(mergeOptions.preserveManual !== undefined
                                ? { preserveManual: mergeOptions.preserveManual }
                                : {}),
                            ...(mergeOptions.worldGridSpacingMm !== undefined
                                ? { worldGridSpacingMm: mergeOptions.worldGridSpacingMm }
                                : {}),
                            autoSettingsBand: {
                                shaftDiameterMm: band.shaftDiameterMm,
                                tipContactDiameterMm: band.tipContactDiameterMm,
                                tipLengthMm: band.tipLengthMm,
                                tipPenetrationMm: band.tipPenetrationMm,
                                rootDiameterMm: band.rootDiameterMm,
                            },
                            leafCapOrbit: effective.leafCapOrbit,
                            leafRimSlackDeg: effective.leafRimSlackDeg,
                            edgeSafeguards: effective.edgeSafeguards,
                            normalSynthesisMode: effective.mode,
                            memberHostShaftRatio: autoSettings.memberHostShaftRatio,
                            useTipIndex: Boolean(mergeOptions.tipIndex),
                            blockedTriangleIndices: [...getSupportBlockedTriangles(modelId)],
                        });
                        if (nativeResult) {
                            perfMeasure('root-merge:rpc', 'root-merge:rpc');
                            perfMark('root-merge:apply');
                            draft = applyPlacementDelta(
                                draft,
                                nativeResult.delta,
                                tipIndex,
                                band.tipContactDiameterMm,
                                appSettings,
                            );
                            perfMeasure('root-merge:apply', 'root-merge:apply');
                            if (nativeResult.merged > 0) {
                                rootMergeStats = {
                                    merged: nativeResult.merged,
                                    refusals: nativeResult.refusals,
                                    ...(nativeResult.timings ? { nativeTimings: nativeResult.timings } : {}),
                                };
                                const refusalText = Object.entries(nativeResult.refusals)
                                    .map(([reason, count]) => `${reason}=${count}`)
                                    .join(', ');
                                console.log(LOG_PREFIX,
                                    `Root merge: ${nativeResult.merged} co-located trunk(s) re-fanned onto a shared host`
                                    + (refusalText ? ` | refusals: ${refusalText}` : ''));
                            }
                            nativeMergeHandled = true;
                        }
                    }
                } catch (nativeError) {
                    console.warn(LOG_PREFIX,
                        `Native root merge failed: ${nativeError instanceof Error ? nativeError.message : String(nativeError)}`);
                }
                if (!nativeMergeHandled) {
                    if (placementSession) {
                        destroyNativePlacementSession(placementSession);
                        placementSession = null;
                    }
                    placementSessionUnavailable = true;
                    console.warn(LOG_PREFIX, 'native placement session failed; falling back to JS');
                }
            }
            if (!nativeMergeHandled) {
                const mergeResult = mergeNearbyTrunkRoots(draft, modelId, mergeOptions);
                if (mergeResult.merged > 0) {
                    draft = mergeResult.draft;
                    if (!isOwnedDraft(draft)) bumpDraftVersion(draft);
                    rootMergeStats = { merged: mergeResult.merged, refusals: mergeResult.refusals };
                    const refusalText = Object.entries(mergeResult.refusals)
                        .map(([reason, count]) => `${reason}=${count}`)
                        .join(', ');
                    console.log(LOG_PREFIX,
                        `Root merge: ${mergeResult.merged} co-located trunk(s) re-fanned onto a shared host`
                        + (refusalText ? ` | refusals: ${refusalText}` : ''));
                }
            }
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Root merge failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
        perfMeasure('root-merge', 'root-merge');
    }

    reportPhase('Resizing supports', 0, 1);
    timingStart('resize');

    // ------------------------------------------------------------------
    // 4. Forest resize pass — re-derive every trunk's stepwise diameter
    //    profile from its final attachment tree (a trunk carrying four
    //    branches gets thicker; a lone trunk stays at its placed diameter).
    // ------------------------------------------------------------------

    let concaveFloorCount: number | undefined;
    const closerRehostMaxAngleDeg = Math.max(
        autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
        memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
    );
    const runCloserLeafRehost = (targetDraft: SupportState) => rehostLongLeavesToCloserHosts(targetDraft, modelId, {
        preserveManual: true,
        directOwnedAttach: true,
        rehostRadiusMm: CROSS_REHOST_RADIUS_MM,
        collectShaftPoints: (d, _pos, radiusMm) =>
            collectTrunkAndBranchFanShaftPointsNear(d, modelId, _pos, radiusMm),
        tryAttachCloserLeaf: ({ draftWithoutOld, tipPos, tipNormal, oldSpanMm, origin, tipDiameterMm, oldLeafId, pool }) => {
            const attached = fanLeafToHost(
                tipPos,
                modelId,
                pool,
                gridHostIds,
                `auto-closer-rehost-${oldLeafId}`,
                CROSS_REHOST_RADIUS_MM,
                CROSS_REHOST_RADIUS_MM,
                closerRehostMaxAngleDeg,
                autoSettings.maxAttachmentsPerTrunk,
                draftWithoutOld,
                resolvedMesh ?? undefined,
                origin ?? 'overhang',
                'nearest',
                oldSpanMm - 0.5,
                undefined,
                autoSettings,
                tipDiameterMm,
                oldLeafId,
                {
                    tipIndex,
                    excludeEntityIds: new Set([oldLeafId]),
                    deferTipIndexUpdate: true,
                    allowSupersede: false,
                    preResolvedTip: true,
                    preResolvedNormal: tipNormal,
                    rejectNonLeaf: true,
                    maxAcceptedSpanMm: oldSpanMm - 0.5,
                    validateLeaf: resolvedMesh
                        ? (leaf, knot) => !contactConeCollides(knot.pos, leaf.contactCone, resolvedMesh)
                        : undefined,
                },
            );
            return attached;
        },
        onBeforeMemberRemove: (oldLeafId) => {
            unregisterEntityTips(tipIndex, oldLeafId);
        },
        onMemberAdded: (_kind, _newId, newEntity) => {
            registerEntityTips(tipIndex, 'leaf', newEntity, activeBand.tipContactDiameterMm);
        },
        onEntityReplacedInLedger: (oldId, newKind, newId) => {
            const entry = forestLedger.find((e) => e.entityId === oldId);
            if (entry && isLedgerKind(newKind)) {
                entry.entityId = newId;
                entry.kind = newKind;
            }
        },
    });

    perfMark('resize:rehost');
    if (changed) {
        try {
            // Stage (2): Rehost legacy entity-keyed knots, then re-parent long leaves onto closer clear hosts before resizing.
            perfMark('resize:rehost:legacy');
            const rehostPreVer = draftVersion(draft);
            const rehosted = rehostLegacyKnots(draft, modelId, { preserveManual: true });
            if (rehosted !== draft || draftVersion(rehosted) !== rehostPreVer) {
                draft = rehosted;
                console.log(LOG_PREFIX, 'Legacy knot rehost: entity id → segment id');
            }
            perfMeasure('resize:rehost:legacy', 'resize:rehost:legacy');
            perfMark('resize:rehost:normals');
            if (resolvedMesh) {
                const rehostNormalTips: Vec3[] = [];
                for (const leaf of Object.values(draft.leaves ?? {})) {
                    if (leaf.modelId !== modelId || !leaf.generatedBy) continue;
                    const tipPos = leaf.contactCone?.pos;
                    const knot = leaf.parentKnotId ? draft.knots[leaf.parentKnotId] : undefined;
                    if (!tipPos || !knot) continue;
                    if (Math.hypot(tipPos.x - knot.pos.x, tipPos.y - knot.pos.y, tipPos.z - knot.pos.z) <= 3.2) continue;
                    const tipNormal = leaf.contactCone?.capAnchor?.baseNormal
                        ?? leaf.contactCone?.surfaceNormal
                        ?? leaf.contactCone?.normal
                        ?? { x: 0, y: 0, z: -1 };
                    if (Math.abs(tipNormal.z) < 0.25) continue;
                    rehostNormalTips.push(tipPos);
                }
                if (rehostNormalTips.length >= 8) {
                    const fanSynthOpts = buildPlacementNormalSynthesisOptions(
                        effective.mode,
                        activeBand.tipContactDiameterMm,
                    );
                    prefetchSurfaceNormalsForTips(
                        resolvedMesh,
                        autoSettings,
                        rehostNormalTips,
                        fanSynthOpts,
                        {
                            extractCap: effective.leafCapOrbit,
                            leafRimSlackDeg: effective.leafRimSlackDeg,
                            anchorAtRadiusZero: true,
                        },
                    );
                }
            }
            perfMeasure('resize:rehost:normals', 'resize:rehost:normals');
            perfMark('resize:rehost:closer');
            const closerLeafRehost = runCloserLeafRehost(draft);
            perfMeasure('resize:rehost:closer', 'resize:rehost:closer');
            if (closerLeafRehost.rehostedCount > 0) {
                draft = closerLeafRehost.draft;
                console.log(LOG_PREFIX, `Closer-host leaf rehost: shortened ${closerLeafRehost.rehostedCount} long leaf/leaves.`);
            }
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Legacy/closer-host rehost failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    perfMeasure('resize:rehost', 'resize:rehost');
    perfMark('resize:slender');
    if (activeSubVolumeBranches.length > 0 && resolvedMesh) {
        try {
            draft = placeSlenderStabilizerRungs({
                resolvedMesh,
                modelId,
                branches: activeSubVolumeBranches,
                draft,
                tipIndex,
                gridHostIds,
                autoSettings,
                modelCtx,
                gridEnabled,
                cavityTester,
                effectiveEdgeSafeguards: effective.edgeSafeguards,
                stickVsTwigCutoffMm: getSettings().meshToMesh?.stickVsTwigCutoffMm ?? 5.0,
                bulkTensileMpa,
                placed,
                presets,
                forestLedger,
                spikeTwigEntityIds,
            });
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Slender stabilizer routing failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    perfMeasure('resize:slender', 'resize:slender');
    changed = Object.values(placed).some((count) => count > 0);
    if (!changed && deferredEmptyReason !== null) {
        return noopPlan(makeResult(emptyPlacedCounts(), rejectedCount, false, deferredEmptyReason));
    }

    if (changed) {
        try {
            if (!isOwnedDraft(draft)) draft = createOwnedDraft(draft);
            const preResizeTrunks = { ...draft.trunks };
            const preResizeVer = draftVersion(draft);
            perfMark('resize:profile');
            const resized = computeForestDiameterProfile(draft, modelId, { preserveManual: true });
            perfMeasure('resize:profile', 'resize:profile');
            if (resized !== draft || draftVersion(resized) !== preResizeVer) {
                draft = resized;
                if (resolvedMesh) {
                    // Guard against self-inflicted `hostBlocked` culls: if thickening
                    // a trunk pushed a previously clear shaft into the model mesh,
                    // keep that trunk at its collision-free pre-resize diameter instead
                    // of thickening it into a collision and culling the whole tree.
                    let revertedCount = 0;
                    for (const [tid, trunk] of Object.entries(draft.trunks)) {
                        if (trunk.modelId !== modelId) continue;
                        const prevTrunk = preResizeTrunks[tid];
                        if (!prevTrunk || trunk === prevTrunk) continue;
                        const prevMaxDia = Math.max(0, ...prevTrunk.segments.map((s) => s.diameter ?? 0));
                        const nextMaxDia = Math.max(0, ...trunk.segments.map((s) => s.diameter ?? 0));
                        if (nextMaxDia <= prevMaxDia + 1e-4) continue;
                        // The pre-resize trunk was placed and already vetted;
                        // re-testing it doubled every mesh query in this guard.
                        // A thickened trunk that is blocked is reverted whether
                        // or not the old one was; the old failure is unchanged.
                        if (isHostShaftBlockedReusingPrevious(trunk, prevTrunk, resolvedMesh)) {
                            draft = draftReplaceEntity(draft, 'trunk', prevTrunk);
                            revertedCount++;
                        }
                    }
                    if (revertedCount > 0) {
                        console.log(LOG_PREFIX, `Forest resize clearance guard: kept ${revertedCount} tight-clearance trunk(s) at placed diameter.`);
                    }
                }
                console.log(LOG_PREFIX, 'Forest resize pass applied (attachment-loaded trunks thickened).');
            }
            const postInitialResizeDraft = draft;
            const postInitialResizeVersion = draftVersion(draft);
            // Post-resize validation: drift (>0.5mm), cross after thickening, or missing host.
            // This is where the "leaf attached to nowhere" shows up in the report.
            let orphanInfos: OrphanInfo[] = [];
            try {
                const preCullDraft = draft;
                perfMark('resize:validate');
                const culled = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester, { preserveManual: true });
                perfMeasure('resize:validate', 'resize:validate');
                if (culled.orphans.length > 0) {
                    draft = culled.draft;
                    unregisterCulledOrphans(tipIndex, draft, culled.orphans);
                    orphanInfos = culled.orphans;
                    console.log(LOG_PREFIX, `Orphan cull: ${culled.orphans.length} leaves/branches removed — ${culled.orphans.map((o) => `${o.id}:${o.reason}${o.hostId ? `@${o.hostId.slice(0,8)}` : ''}`).join(', ')}`);
                    // Re-place members orphaned by a culled (blocked) host as well
                    // as run-created hosts culled for `hostBlocked`: their islands
                    // still need supports. Single re-place pass followed by one
                    // bounded Wave-2 fan-only rescue if a re-placed host culls.
                    const extractRequeueContacts = (
                        orphans: ReadonlyArray<OrphanInfo>,
                        sourceDraft: SupportState,
                    ): Array<{ id: string; cone: ContactCone; origin?: SupportOrigin }> => {
                        const items: Array<{ id: string; cone: ContactCone; origin?: SupportOrigin }> = [];
                        for (const o of orphans) {
                            if (o.reason === 'missingHost' && o.hostCulled === true) {
                                let member: ShaftHostedMemberEntity | undefined;
                                for (const { collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
                                    member = hostedMemberEntities(sourceDraft, collectionKey)[o.id];
                                    if (member) break;
                                }
                                if (member?.contactCone?.pos && member.modelId === modelId) {
                                    items.push({ id: o.id, cone: member.contactCone, origin: member.origin });
                                }
                            } else if (o.reason === 'hostBlocked') {
                                const descriptor = getSupportTypeDescriptor(o.kind);
                                const beforeColl = (before[descriptor.location.key] ?? {}) as Record<string, unknown>;
                                if (o.id in beforeColl) continue;
                                const sourceColl = (sourceDraft[descriptor.location.key] ?? {}) as Record<
                                    string,
                                    { modelId?: string; origin?: SupportOrigin; contactCone?: ContactCone }
                                >;
                                const hostEnt = sourceColl[o.id];
                                if (hostEnt?.contactCone?.pos && hostEnt.modelId === modelId) {
                                    items.push({ id: o.id, cone: hostEnt.contactCone, origin: hostEnt.origin });
                                }
                            }
                        }
                        return items;
                    };

                    perfMark('resize:requeue');
                    const requeueItems = extractRequeueContacts(culled.orphans, preCullDraft);
                    if (requeueItems.length > 0) {
                        let replaced = 0;
                        for (const item of requeueItems) {
                            const recandidate: CandidatePoint = {
                                id: `${item.id}-requeue`,
                                tipPos: item.cone.pos,
                                tipNormal: item.cone.surfaceNormal ?? item.cone.normal,
                                modelId,
                                source: item.origin === 'overhang' ? 'overhang' : item.origin === 'reinforcement' ? 'reinforcement' : 'voxel',
                                islandAreaMm2: 0.05,
                                zHeight: item.cone.pos.z,
                                priority: 0,
                                tipDiameterMm: item.cone.profile?.maxContactDiameterMm ?? item.cone.profile?.contactDiameterMm,
                            };
                            if (slimSpikeCandidateIds.has(item.id) || forestLedger.some((e) => e.entityId === item.id && slimSpikeCandidateIds.has(e.displayId))) {
                                slimSpikeCandidateIds.add(recandidate.id);
                            }
                            preResolvedCandidates.add(recandidate);
                            try {
                                const placeRecandidate = () => placeOneCandidate(recandidate, draft, autoSettings, gridHostIds, resolvedMesh, modelCtx, false, preResolvedCandidates, false, cavityTester, undefined, tipIndex);
                                const result = recandidate.tipNormal.z > -0.26
                                    ? withScopedTipConePolicy('adaptive', 30, placeRecandidate)
                                    : placeRecandidate();
                                draft = result.draft;
                                if (result.kind === 'reject') rejectedCount++;
                                else placed[result.kind]++;
                                if (result.preset) presets[result.preset]++;
                                if (result.entityId && isLedgerKind(result.kind)) {
                                    forestLedger.push({
                                        displayId: recandidate.id,
                                        kind: result.kind,
                                        entityId: result.entityId,
                                        areaMm2: recandidate.islandAreaMm2,
                                        zHeight: recandidate.zHeight,
                                        preset: result.preset ?? presetForArea(recandidate.islandAreaMm2),
                                        bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                    });
                                    replaced++;
                                }
                            } catch {
                                rejectedCount++;
                            }
                        }
                        perfMeasure('resize:requeue', 'resize:requeue');
                        console.log(LOG_PREFIX, `Orphan re-place: ${replaced}/${requeueItems.length} culled contacts re-placed.`);
                        const preRecheckDraft = draft;
                        const recheck = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester, { preserveManual: true });
                        if (recheck.draft !== draft) {
                            draft = recheck.draft;
                            unregisterCulledOrphans(tipIndex, draft, recheck.orphans);
                            // The recheck re-reports everything still present
                            // (`cross`/`blocked` are flagged, never culled), so
                            // appending it raw double-counts the ORPHANS
                            // summary. Keep the first classification per entity.
                            const reported = new Set(orphanInfos.map((o) => o.id));
                            orphanInfos = [
                                ...orphanInfos,
                                ...recheck.orphans.filter((o) => !reported.has(o.id)),
                            ];
                            const wave2Items = extractRequeueContacts(recheck.orphans, preRecheckDraft);
                            if (wave2Items.length > 0 && resolvedMesh) {
                                let wave2Rescued = 0;
                                for (const item of wave2Items) {
                                    const wave2Pool = collectHostFanShaftPointsNear(
                                        draft,
                                        modelId,
                                        item.cone.pos,
                                        CAVITY_FAN_RADIUS_MM,
                                    );
                                    const source: CandidatePoint['source'] = item.origin === 'overhang'
                                        ? 'overhang'
                                        : item.origin === 'reinforcement'
                                            ? 'reinforcement'
                                            : 'voxel';
                                    try {
                                        const wave2Normal = item.cone.surfaceNormal ?? item.cone.normal;
                                        const runWave2Fan = () => fanLeafToHost(
                                            item.cone.pos,
                                            modelId,
                                            wave2Pool,
                                            gridHostIds,
                                            `auto-wave2-${item.id}`,
                                            CAVITY_FAN_RADIUS_MM,
                                            CAVITY_FAN_RADIUS_MM,
                                            memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
                                            autoSettings.maxAttachmentsPerTrunk,
                                            draft,
                                            resolvedMesh,
                                            hostedOriginForSource(source),
                                            'steepest',
                                            MAX_UNBRACED_BRANCH_SPAN_MM,
                                            undefined,
                                            autoSettings,
                                            item.cone.profile?.maxContactDiameterMm ?? item.cone.profile?.contactDiameterMm,
                                            undefined,
                                            {
                                                tipIndex,
                                                preResolvedTip: true,
                                                preResolvedNormal: wave2Normal,
                                            },
                                        );
                                        const fan = wave2Normal && wave2Normal.z > -0.26
                                            ? withScopedTipConePolicy('adaptive', 30, runWave2Fan)
                                            : runWave2Fan();
                                        if (!fan.ok) continue;
                                        draft = fan.draft;
                                        placed[fan.kind]++;
                                        const wPreset = presetForArea(0.05);
                                        presets[wPreset]++;
                                        if (fan.entityId && isLedgerKind(fan.kind)) {
                                            const wave2DisplayId = `${item.id}-wave2`;
                                            if (slimSpikeCandidateIds.has(item.id) || forestLedger.some((e) => e.entityId === item.id && slimSpikeCandidateIds.has(e.displayId))) {
                                                slimSpikeCandidateIds.add(wave2DisplayId);
                                            }
                                            forestLedger.push({
                                                displayId: wave2DisplayId,
                                                kind: fan.kind,
                                                entityId: fan.entityId,
                                                areaMm2: 0.05,
                                                zHeight: item.cone.pos.z,
                                                preset: wPreset,
                                                bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                            });
                                        }
                                        wave2Rescued++;
                                    } catch {
                                        // Best-effort fan rescue only.
                                    }
                                }
                                if (wave2Rescued > 0) {
                                    console.log(LOG_PREFIX, `Orphan wave-2 fan rescue: ${wave2Rescued}/${wave2Items.length} re-hosted.`);
                                }
                            }
                        }
                    }

                    // Active `cross` resolution (uncapped `'nearest'` across unified
                    // `sameHostPool U crossPool`, plus standalone-trunk / cull fallback).
                    perfMark('resize:cross-repair');
                    const crossOrphans = orphanInfos.filter((o) => o.reason === 'cross');
                    if (crossOrphans.length > 0) {
                        const crossMaxAngleDeg = Math.max(
                            autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
                            memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
                        );
                        const collectCrossModelRootPoints = (draftForRoots: SupportState): Array<{ x: number; y: number }> => {
                            const pts: Array<{ x: number; y: number }> = [];
                            for (const r of Object.values(draftForRoots.roots)) {
                                if (r.modelId === modelId) {
                                    pts.push({ x: r.transform.pos.x, y: r.transform.pos.y });
                                }
                            }
                            return pts;
                        };
                        let crossModelRoots = collectCrossModelRootPoints(draft);
                        let crossModelRootsVersion = draftVersion(draft);
                        const getCrossModelRoots = (draftForRoots: SupportState): Array<{ x: number; y: number }> => {
                            if (draftForRoots !== draft) return collectCrossModelRootPoints(draftForRoots);
                            const curVer = draftVersion(draft);
                            if (curVer !== crossModelRootsVersion) {
                                const ops = draftMutationsSince(draft, crossModelRootsVersion);
                                let updated = false;
                                if (ops) {
                                    updated = true;
                                    for (const op of ops) {
                                        if (op.kind === 'invalidate') {
                                            updated = false;
                                            break;
                                        }
                                        if (op.collectionKey !== 'roots') continue;
                                        if (op.kind === 'addPrimitive') {
                                            const r = draft.roots[op.id];
                                            if (r && r.modelId === modelId) {
                                                crossModelRoots.push({ x: r.transform.pos.x, y: r.transform.pos.y });
                                            }
                                        } else {
                                            updated = false;
                                            break;
                                        }
                                    }
                                }
                                if (!updated) crossModelRoots = collectCrossModelRootPoints(draft);
                                crossModelRootsVersion = curVer;
                            }
                            return crossModelRoots;
                        };
                        const tryStandaloneTrunkForContact = (
                            draftWithoutOld: SupportState,
                            contact: {
                                id: string;
                                tipPos: Vec3;
                                tipNormal?: Vec3;
                                origin?: SupportOrigin;
                                tipDiameterMm?: number;
                            },
                            excludeConflictIds?: ReadonlySet<string>,
                        ): { draft: SupportState; entityId: string; kind: SupportTypeId } | null => {
                            const tipNormal = contact.tipNormal ?? { x: 0, y: 0, z: -1 };
                            const conTipDia = Math.max(
                                MIN_CONTACT_TIP_DIAMETER_MM,
                                contact.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                            );
                            if (
                                tipIndex.findConflict(
                                    contact.tipPos,
                                    tipNormal,
                                    conTipDia * 0.5,
                                    excludeConflictIds ? { excludeEntityIds: excludeConflictIds } : undefined,
                                )
                            ) {
                                return null;
                            }

                            if (isSupportBlockedContactPoint(modelId, resolvedMesh ?? undefined, contact.tipPos.x, contact.tipPos.y, contact.tipPos.z)) {
                                return null;
                            }

                            const tryRung1Straight = (): { draft: SupportState; entityId: string; kind: SupportTypeId } | null => {
                                const built = buildTrunkData({
                                    tipPos: contact.tipPos,
                                    tipNormal,
                                    modelId,
                                    mesh: resolvedMesh ?? undefined,
                                    isPreview: false,
                                    isSmallIsland: contact.tipDiameterMm !== undefined || contact.tipPos.z < 15,
                                    ignoreGrid: true,
                                });
                                if (contact.tipDiameterMm !== undefined && built.trunk.contactCone) {
                                    built.trunk = {
                                        ...built.trunk,
                                        contactCone: applyExplicitTipCapToCone(built.trunk.contactCone, contact.tipDiameterMm),
                                    };
                                }
                                if (built.error || !built.root) return null;
                                const paths = rawCavityPaths(built.trunk, built.root.transform.pos);
                                if (cavityTester && crossesCavityBoundary(paths, cavityTester, modelId)) {
                                    return null;
                                }
                                if (trunkContactConeRejectionMessage(built.trunk.contactCone, contact.id)) return null;
                                if (resolvedMesh) {
                                    const trunkTip = built.trunk.contactCone?.pos ?? contact.tipPos;
                                    const baseDia = built.trunk.segments[0]?.diameter ?? activeBand.shaftDiameterMm;
                                    for (const p of paths) {
                                        let checkEnd = p.end;
                                        if (Math.hypot(p.end.x - trunkTip.x, p.end.y - trunkTip.y, p.end.z - trunkTip.z) < HOST_TIP_PULLBACK_MM) {
                                            const dx = p.start.x - p.end.x;
                                            const dy = p.start.y - p.end.y;
                                            const dz = p.start.z - p.end.z;
                                            const len = Math.hypot(dx, dy, dz);
                                            if (len > 1e-4) {
                                                const pull = Math.min(HOST_TIP_PULLBACK_MM, len * 0.25) / len;
                                                checkEnd = { x: p.end.x + dx * pull, y: p.end.y + dy * pull, z: p.end.z + dz * pull };
                                            }
                                        }
                                        if (isShaftBlocked(p.start, checkEnd, baseDia * 0.5 + HOST_SHAFT_CLEARANCE_MARGIN_MM, resolvedMesh)) {
                                            return null;
                                        }
                                    }
                                }
                                const trunkRadius = (built.trunk.segments[0]?.diameter ?? activeBand.shaftDiameterMm) * 0.5;
                                for (const p of paths) {
                                    if (leafConeCrossesSupports(p.start, p.end, trunkRadius, trunkRadius, draftWithoutOld, null, { marginMm: 0 })) {
                                        return null;
                                    }
                                }
                                built.trunk.origin = contact.origin ?? 'overhang';
                                let nextDraft = draftAddPrimitive(draftWithoutOld, 'roots', built.root);
                                nextDraft = draftAddEntity(nextDraft, 'trunk', built.trunk);
                                return { draft: nextDraft, entityId: built.trunk.id, kind: 'trunk' };
                            };

                            const tryRung2Dogleg = (): { draft: SupportState; entityId: string; kind: SupportTypeId } | null => {
                                if (!resolvedMesh) return null;
                                const synthCand: CandidatePoint = {
                                    id: contact.id,
                                    tipPos: contact.tipPos,
                                    tipNormal,
                                    modelId,
                                    source: contact.origin === 'overhang' ? 'overhang' : 'voxel',
                                    islandAreaMm2: 0.05,
                                    zHeight: contact.tipPos.z,
                                    priority: 0,
                                    tipDiameterMm: contact.tipDiameterMm,
                                };
                                const liveGridSettings = effectiveGrid;
                                const dogleg = buildSilhouetteDoglegCore({
                                    candidate: synthCand,
                                    draftForRoots: draftWithoutOld,
                                    rootPoints: getCrossModelRoots(draftWithoutOld),
                                    resolvedMesh,
                                    autoSettings,
                                    modelCtx,
                                    synthesisMaxAngleDeg: crossMaxAngleDeg,
                                    synthesisGridConfig: gridEnabled
                                        ? { enabled: true, spacingMm: liveGridSettings?.spacingMm ?? 2.0 }
                                        : undefined,
                                    gridEnabled: Boolean(gridEnabled),
                                    cavityTester,
                                });
                                if (!dogleg) return null;
                                const doglegRadius = (dogleg.trunk.segments[0]?.diameter ?? activeBand.shaftDiameterMm) * 0.5;
                                for (const p of rawCavityPaths(dogleg.trunk, dogleg.root.transform.pos)) {
                                    if (leafConeCrossesSupports(p.start, p.end, doglegRadius, doglegRadius, draftWithoutOld, null, { marginMm: 0 })) {
                                        return null;
                                    }
                                }
                                if (contact.origin) dogleg.trunk.origin = contact.origin;
                                let nextDraft = draftAddPrimitive(draftWithoutOld, 'roots', dogleg.root);
                                nextDraft = draftAddEntity(nextDraft, 'trunk', dogleg.trunk);
                                return { draft: nextDraft, entityId: dogleg.trunk.id, kind: 'trunk' };
                            };

                            const tryRung3CavityBridge = (): { draft: SupportState; entityId: string; kind: SupportTypeId } | null => {
                                if (!resolvedMesh) return null;
                                const built = buildCavityBridge(
                                    contact.tipPos,
                                    tipNormal,
                                    modelId,
                                    resolvedMesh,
                                    {
                                        tipContactDiameterMm: conTipDia,
                                        shaftDiameterMm: activeBand.shaftDiameterMm,
                                    },
                                );
                                if (!built) return null;
                                if (entityHasBlockedContact(modelId, resolvedMesh, built.kind, built.entity)) return null;
                                const entity = built.entity;
                                if (
                                    cavityTester
                                    && crossesCavityBoundary(memberCavityPaths(draftWithoutOld, built.kind, entity), cavityTester, modelId)
                                ) {
                                    return null;
                                }
                                const record = entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
                                let maxSpanMm = 0;
                                for (const { field } of contactEndpointsFor(built.kind)) {
                                    const p = record[field]?.pos;
                                    if (!p) continue;
                                    maxSpanMm = Math.max(maxSpanMm, Math.hypot(contact.tipPos.x - p.x, contact.tipPos.y - p.y, contact.tipPos.z - p.z));
                                }
                                if (maxSpanMm > effectiveMaxCavityBridgeMm) return null;
                                if (extractBridgeConflict(tipIndex, built.kind, entity, conTipDia, excludeConflictIds)) {
                                    return null;
                                }
                                if (built.kind === 'stick') {
                                    const upperCone = (entity as { contactConeB?: ContactCone }).contactConeB;
                                    if (trunkContactConeRejectionMessage(upperCone, contact.id)) return null;
                                }
                                const bridgeSegments = entity.segments ?? [];
                                if (bridgeSegments.length > 0) {
                                    for (const seg of bridgeSegments) {
                                        const start = seg.bottomJoint?.pos;
                                        const end = seg.topJoint?.pos;
                                        const segRadius = Math.max(0.1, (seg.diameter ?? activeBand.shaftDiameterMm) * 0.5);
                                        if (start && end && leafConeCrossesSupports(start, end, segRadius, segRadius, draftWithoutOld, null, { marginMm: 0.02 })) {
                                            return null;
                                        }
                                    }
                                } else {
                                    for (const p of memberCavityPaths(draftWithoutOld, built.kind, entity)) {
                                        const segRadius = activeBand.shaftDiameterMm * 0.5;
                                        if (leafConeCrossesSupports(p.start, p.end, segRadius, segRadius, draftWithoutOld, null, { marginMm: 0.02 })) {
                                            return null;
                                        }
                                    }
                                }
                                if (getSupportTypeDescriptor(built.kind).hasOrigin) {
                                    (entity as { origin?: SupportOrigin }).origin = contact.origin ?? 'overhang';
                                }
                                const nextDraft = draftAddEntity(draftWithoutOld, built.kind, entity);
                                return { draft: nextDraft, entityId: entity.id, kind: built.kind };
                            };

                            return tipNormal.z > -0.26
                                ? withScopedTipConePolicy('adaptive', 30, () => tryRung1Straight() ?? tryRung2Dogleg() ?? tryRung3CavityBridge())
                                : (tryRung1Straight() ?? tryRung2Dogleg() ?? tryRung3CavityBridge());
                        };
                        const removeLedgerRowsForEntity = (entityId: string) => {
                            for (let i = forestLedger.length - 1; i >= 0; i--) {
                                if (forestLedger[i].entityId === entityId) forestLedger.splice(i, 1);
                            }
                        };
                        const runCrossRepairPass = (targetDraft: SupportState, targetOrphans: OrphanInfo[]) => {
                            const pendingCrossBranchIds = new Set(
                                targetOrphans.filter((o) => o.kind === 'branch').map((o) => o.id),
                            );
                            return resolveCrossOrphansUncapped(targetDraft, targetOrphans, {
                                modelId,
                                preserveManual: true,
                                collectCrossPool: (d, pos) =>
                                    collectTrunkAndBranchFanShaftPointsNear(d, modelId, pos, CROSS_REHOST_RADIUS_MM),
                                tryRehostNearest: (draftWithoutOld, contact, crossPool) =>
                                    fanLeafToHost(
                                        contact.tipPos,
                                        modelId,
                                        crossPool,
                                        gridHostIds,
                                        `auto-cross-rehost-${contact.id}`,
                                        CROSS_REHOST_RADIUS_MM,
                                        CROSS_REHOST_RADIUS_MM,
                                        crossMaxAngleDeg,
                                        autoSettings.maxAttachmentsPerTrunk,
                                        draftWithoutOld,
                                        resolvedMesh ?? undefined,
                                        contact.origin ?? 'overhang',
                                        'nearest',
                                        undefined,
                                        undefined,
                                        autoSettings,
                                        contact.tipDiameterMm,
                                        contact.id,
                                        {
                                            tipIndex,
                                            excludeEntityIds: new Set([contact.id]),
                                            ...(pendingCrossBranchIds.size > 0
                                                ? { excludeCandidateHostIds: pendingCrossBranchIds }
                                                : {}),
                                            deferTipIndexUpdate: true,
                                            allowSupersede: false,
                                            preResolvedTip: true,
                                            preResolvedNormal: contact.tipNormal,
                                        },
                                    ),
                                tryStandaloneTrunkFallback: (draftWithoutOld, contact) =>
                                    tryStandaloneTrunkForContact(draftWithoutOld, contact, new Set([contact.id])),
                                onBeforeMemberRemove: (oldId) => {
                                    unregisterEntityTips(tipIndex, oldId);
                                },
                                onMemberAdded: (kind, newId, newEntity, contact) => {
                                    registerEntityTips(tipIndex, kind, newEntity, activeBand.tipContactDiameterMm);
                                    const rehostDisplayId = `${contact.id}-rehost`;
                                    const prevEntry = forestLedger.find((e) => e.entityId === contact.id);
                                    const wasSlimSpike = slimSpikeCandidateIds.has(contact.id)
                                        || (prevEntry !== undefined && slimSpikeCandidateIds.has(prevEntry.displayId));
                                    if (wasSlimSpike) {
                                        slimSpikeCandidateIds.add(rehostDisplayId);
                                    }
                                    removeLedgerRowsForEntity(contact.id);
                                    if (isLedgerKind(kind)) {
                                        forestLedger.push({
                                            displayId: rehostDisplayId,
                                            kind,
                                            entityId: newId,
                                            ...(prevEntry?.islandId ? { islandId: prevEntry.islandId } : {}),
                                            areaMm2: 0.05,
                                            zHeight: contact.tipPos.z,
                                            preset: presetForArea(0.05),
                                            bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                        });
                                    }
                                },
                                onMemberCulled: (_kind, culledId) => {
                                    removeLedgerRowsForEntity(culledId);
                                },
                            });
                        };
                        if (resolvedMesh && crossOrphans.length >= 4) {
                            const crossConeTips: Array<{ tipPos: Vec3; tipNormal: Vec3; tipDiameterMm?: number }> = [];
                            for (const o of crossOrphans) {
                                const coll = draft[getSupportTypeDescriptor(o.kind).location.key] as unknown as
                                    | Record<string, { contactCone?: ContactCone }>
                                    | undefined;
                                const cone = coll?.[o.id]?.contactCone;
                                if (!cone?.pos) continue;
                                const n = cone.capAnchor?.baseNormal ?? cone.surfaceNormal ?? cone.normal;
                                if (!n) continue;
                                crossConeTips.push({
                                    tipPos: cone.pos,
                                    tipNormal: n,
                                    tipDiameterMm: cone.profile?.maxContactDiameterMm ?? cone.profile?.contactDiameterMm,
                                });
                            }
                            prefetchBranchConesForTips(resolvedMesh, autoSettings, crossConeTips, {
                                resolveForFan: true,
                                hostDiametersMm: hostShaftDiametersFor(draft),
                            });
                        }
                        perfMark('cross-repair:pass1');
                        const crossResult = runCrossRepairPass(draft, crossOrphans);
                        perfMeasure('cross-repair:pass1', 'cross-repair:pass1');
                        let resolvedTotal = crossResult.resolvedCount;
                        let culledTotal = crossResult.culledCount;
                        let trunkTotal = crossResult.standaloneTrunkCount;
                        const resolvedAllIds = new Set(crossResult.resolvedIds);
                        const culledAllIds = new Set(crossResult.culledIds);
                        if (crossResult.resolvedCount > 0 || crossResult.culledCount > 0) {
                            draft = crossResult.draft;
                            perfMark('cross-repair:validate');
                            let postCrossCheck = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester, { preserveManual: true });
                            draft = postCrossCheck.draft;
                            unregisterCulledOrphans(tipIndex, draft, postCrossCheck.orphans);
                            perfMeasure('cross-repair:validate', 'cross-repair:validate');
                            const remainingCross = postCrossCheck.orphans.filter((o) => o.reason === 'cross');
                            if (remainingCross.length > 0) {
                                perfMark('cross-repair:pass2');
                                const pass2 = runCrossRepairPass(draft, remainingCross);
                                perfMeasure('cross-repair:pass2', 'cross-repair:pass2');
                                resolvedTotal += pass2.resolvedCount;
                                culledTotal += pass2.culledCount;
                                trunkTotal += pass2.standaloneTrunkCount;
                                for (const id of pass2.resolvedIds) resolvedAllIds.add(id);
                                for (const id of pass2.culledIds) culledAllIds.add(id);
                                if (pass2.resolvedCount > 0 || pass2.culledCount > 0) {
                                    draft = pass2.draft;
                                    perfMark('cross-repair:validate');
                                    postCrossCheck = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester, { preserveManual: true });
                                    draft = postCrossCheck.draft;
                                    unregisterCulledOrphans(tipIndex, draft, postCrossCheck.orphans);
                                    perfMeasure('cross-repair:validate', 'cross-repair:validate');
                                }
                            }
                            if (resolvedTotal > 0) {
                                perfMark('cross-repair:rehost');
                                const postCrossCloser = runCloserLeafRehost(draft);
                                if (postCrossCloser.rehostedCount > 0) {
                                    draft = postCrossCloser.draft;
                                }
                                perfMeasure('cross-repair:rehost', 'cross-repair:rehost');
                            }
                            if (culledTotal > 0 && resolvedMesh) {
                                perfMark('cross-repair:postcull');
                                const tryPlacePostCullCandidate = (rc: CandidatePoint, displaySuffix: string, preResolvedTip = true): boolean => {
                                    const isProtectedRc = isPolicyProtectedCandidate(rc, placementPolicy);
                                    const tryOnce = (cand: CandidatePoint, isPreResolved: boolean): boolean => {
                                        const pool = collectTrunkAndBranchFanShaftPointsNear(
                                            draft,
                                            modelId,
                                            cand.tipPos,
                                            CROSS_REHOST_RADIUS_MM,
                                        );
                                        const fan = fanLeafToHost(
                                            cand.tipPos,
                                            modelId,
                                            pool,
                                            gridHostIds,
                                            `auto-${displaySuffix}-${cand.id}`,
                                            CROSS_REHOST_RADIUS_MM,
                                            CROSS_REHOST_RADIUS_MM,
                                            crossMaxAngleDeg,
                                            autoSettings.maxAttachmentsPerTrunk,
                                            draft,
                                            resolvedMesh,
                                            hostedOriginForSource(cand.source),
                                            'nearest',
                                            undefined,
                                            undefined,
                                            autoSettings,
                                            cand.tipDiameterMm,
                                            undefined,
                                            {
                                                tipIndex,
                                                relaxedProtectedPacking: isProtectedRc,
                                                deferTipIndexUpdate: false,
                                                allowSupersede: false,
                                                preResolvedTip: isPreResolved,
                                                preResolvedNormal: cand.tipNormal,
                                            },
                                        );
                                        const rcPreset = presetForArea(cand.islandAreaMm2);
                                        if (fan.ok) {
                                            draft = fan.draft;
                                            placed[fan.kind]++;
                                            presets[rcPreset]++;
                                            if (fan.entityId && isLedgerKind(fan.kind)) {
                                                forestLedger.push({
                                                    displayId: `${cand.id}-${displaySuffix}`,
                                                    kind: fan.kind,
                                                    entityId: fan.entityId,
                                                    ...(cand.islandId ? { islandId: cand.islandId } : {}),
                                                    areaMm2: cand.islandAreaMm2,
                                                    zHeight: cand.tipPos.z,
                                                    preset: rcPreset,
                                                    bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                                });
                                            }
                                            return true;
                                        }
                                        if (!isPreResolved && (resolvedMesh.geometry?.getAttribute('position')?.count ?? 0) > 0) {
                                            const sdf = getOrCreateSDFCache(resolvedMesh);
                                            sdf.refreshMatrix();
                                            if (sdf.exactSignedDistanceAt(cand.tipPos.x, cand.tipPos.y, cand.tipPos.z) < -0.035) {
                                                return false;
                                            }
                                        }
                                        const tf = tryStandaloneTrunkForContact(draft, {
                                            id: cand.id,
                                            tipPos: cand.tipPos,
                                            tipNormal: cand.tipNormal,
                                            origin: ORIGIN_BY_SOURCE[cand.source],
                                            tipDiameterMm: cand.tipDiameterMm,
                                        });
                                        if (!tf) return false;
                                        draft = tf.draft;
                                        const tfKey = getSupportTypeDescriptor(tf.kind).location.key;
                                        const tfEntity = (draft[tfKey] as unknown as Record<string, unknown> | undefined)?.[tf.entityId];
                                        if (tfEntity) registerEntityTips(tipIndex, tf.kind, tfEntity, activeBand.tipContactDiameterMm);
                                        placed[tf.kind]++;
                                        presets[rcPreset]++;
                                        if (isLedgerKind(tf.kind)) {
                                            forestLedger.push({
                                                displayId: `${cand.id}-${displaySuffix}`,
                                                kind: tf.kind,
                                                entityId: tf.entityId,
                                                ...(cand.islandId ? { islandId: cand.islandId } : {}),
                                                areaMm2: cand.islandAreaMm2,
                                                zHeight: cand.tipPos.z,
                                                preset: rcPreset,
                                                bandShaftMm: activeSizingBand(autoSettings).shaftDiameterMm,
                                            });
                                        }
                                        return true;
                                    };
                                    if (tryOnce(rc, preResolvedTip)) return true;
                                    if (
                                        !rc.gridPoint
                                        && (rc.source === 'voxel' || rc.source === 'minima' || rc.source === 'intersection')
                                    ) {
                                        const postPerturbs = generateDiskCoveringPerturbations({
                                            originPos: rc.tipPos,
                                            tipDiameterMm: rc.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                                            mesh: resolvedMesh,
                                            synthesisOptions: synthesisOpts,
                                            tipIndex,
                                            extendedSearch: rc.source === 'minima' || rc.source === 'intersection' || isProtectedRc,
                                            relaxedConflictPacking: isProtectedRc,
                                        });
                                        for (const p of postPerturbs) {
                                            const pCand: CandidatePoint = {
                                                ...rc,
                                                tipPos: p.pos,
                                                tipNormal: p.synthNormal,
                                                surfaceNormal: p.rawNormal,
                                                ...(p.synthesisRegime ? { synthesisRegime: p.synthesisRegime } : {}),
                                                zHeight: p.pos.z,
                                                preResolved: true,
                                            };
                                            if (tryOnce(pCand, true)) return true;
                                        }
                                    }
                                    return false;
                                };

                                const phase4SpikeTwigExclude = spikeTwigEntityIds.size > 0
                                    ? { excludeEntityIds: spikeTwigEntityIds }
                                    : undefined;
                                const postCullStarts = islands.filter(
                                    (isl) =>
                                        isl.startIsland === true
                                        && !isl.interior
                                        && !isl.grounded
                                        && startFootprintAreaMm2(isl) >= minClosureAreaMm2,
                                );
                                const postCullStartTips = collectSupportTips(draft, modelId, phase4SpikeTwigExclude);
                                const postCullNonStarts = islandsToCover.filter(
                                    (isl) =>
                                        isl.startIsland !== true
                                        && !isl.grounded
                                        && !isl.interior
                                        && !intentionallyUncoveredIds.has(isl.id)
                                        && !skippedMicroIds.has(isl.id)
                                        && (
                                            startFootprintAreaMm2(isl) >= minClosureAreaMm2
                                            || isl.source === 'minima'
                                            || isPolicyProtectedIsland(isl, placementPolicy)
                                        ),
                                );
                                prefetchCoverageBatch(
                                    postCullStarts
                                        .filter((island) => island.contactVoxels && island.contactVoxels.count > 0)
                                        .map((island) => {
                                            const coverageQuery = startAssessmentCoverageQuery(
                                                island,
                                                postCullStartTips,
                                                resolvedMesh,
                                            );
                                            return {
                                                region: island,
                                                tips: coverageQuery.tips,
                                                radiusMm: coverageQuery.radiusMm,
                                                mesh: resolvedMesh,
                                                needUncoveredCells: false,
                                                ...(coverageQuery.zOffsetMm !== 0
                                                    ? { options: { voxelZOffsetMm: coverageQuery.zOffsetMm } }
                                                    : {}),
                                            };
                                        }),
                                );
                                for (const island of postCullStarts) {
                                    const status = assessStartSupport(
                                        island,
                                        postCullStartTips,
                                        resolvedMesh,
                                        { tipDiameterMm: activeBand.tipContactDiameterMm },
                                    );
                                    if (!status.pancakeRisk) continue;
                                    const rescueCandidates = startContactCandidates(
                                        island,
                                        resolvedMesh,
                                        modelId,
                                        autoSettings.areaPerSupportMm2,
                                        synthesisOpts,
                                        {
                                            tipDiameterMm: activeBand.tipContactDiameterMm,
                                            existingSameLayerTips: sameLayerStartTips(postCullStartTips, island.baseZ),
                                        },
                                    );
                                    applyContactTipCaps(rescueCandidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                                    for (let rcIdx = 0; rcIdx < rescueCandidates.length; rcIdx++) {
                                        const rc = rescueCandidates[rcIdx];
                                        if (!tryPlacePostCullCandidate(rc, 'start-recov')) continue;
                                        if (rcIdx < rescueCandidates.length - 1) {
                                            const after = assessStartSupport(
                                                island,
                                                collectSupportTips(draft, modelId, phase4SpikeTwigExclude),
                                                resolvedMesh,
                                                { tipDiameterMm: activeBand.tipContactDiameterMm },
                                            );
                                            if (!after.pancakeRisk) break;
                                        }
                                    }
                                }

                                // Non-start post-cull re-closure (matches REGION_COVERAGE_TARGET = 0.95 for overhangs,
                                // 0.90 for discrete/point islands, honoring spikeTwigExclude).
                                const POST_CULL_REGION_COVERAGE_TARGET = 0.95;
                                const isNonStartCovered = (
                                    isl: DetectedIsland,
                                    allTips: Array<{ x: number; y: number; z: number }>,
                                    nonSpikeTwigTips: Array<{ x: number; y: number; z: number }>,
                                ): { covered: boolean; eligible: Array<{ x: number; y: number; z: number }>; radius: number; target: number } => {
                                    const islandTips = (isl.source === 'overhang' || isl.coveredByOverhangId !== undefined)
                                        ? nonSpikeTwigTips
                                        : allTips;
                                    const radius = isl.source === 'overhang' ? coverageRadiusForRegion(isl) : TIP_COVERAGE_RADIUS_MM;
                                    const target = isl.source === 'overhang' ? POST_CULL_REGION_COVERAGE_TARGET : 0.90;
                                    if (isPolicyProtectedIsland(isl, placementPolicy) && isl.source !== 'overhang') {
                                        const activeIdx = isl.coveredByOverhangId !== undefined
                                            ? cachedNonSpikeIndex
                                            : cachedAllIndex;
                                        return {
                                            covered: isProtectedDiscreteIslandCoveredByTips(
                                                isl,
                                                islandTips,
                                                placementPolicy.tipContactDiameterMm,
                                                resolvedMesh,
                                                activeIdx,
                                            ),
                                            eligible: islandTips,
                                            radius,
                                            target,
                                        };
                                    }
                                    if (isl.contactVoxels && isl.contactVoxels.count > 0) {
                                        const cov = computeRegionCoverage(isl, islandTips, radius, resolvedMesh);
                                        return { covered: cov >= target, eligible: islandTips, radius, target };
                                    }
                                    const activeIdx = (isl.source === 'overhang' || isl.coveredByOverhangId !== undefined)
                                        ? cachedNonSpikeIndex
                                        : cachedAllIndex;
                                    const eligible = islandTips.filter((tip) => tip.z <= Math.max(isl.baseZ, isl.contact.z) + 0.5);
                                    const contacts = countIslandContacts(isl, eligible, radius, resolvedMesh);
                                    let bridged = false;
                                    if (contacts > 0) {
                                        if (isl.source === 'minima' || (isl.areaMm2 ?? 0) <= 2.0) {
                                            bridged = true;
                                        } else {
                                            const maxTipZ = Math.max(isl.baseZ, isl.contact.z) + 0.5;
                                            activeIdx.forEachNear(isl.contact.x, isl.contact.y, (tip) => {
                                                if (tip.z > maxTipZ) return false;
                                                if (
                                                    Math.hypot(tip.x - isl.contact.x, tip.y - isl.contact.y) <= radius
                                                    && tip.z <= isl.contact.z + 0.35
                                                    && isl.contact.z - tip.z <= 1.5
                                                    && hasSolidSurfaceBridge(resolvedMesh, tip, isl.contact)
                                                ) {
                                                    bridged = true;
                                                    return true;
                                                }
                                                return false;
                                            });
                                        }
                                    }
                                    return { covered: bridged, eligible, radius, target };
                                };

                                let cachedAllTips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                                let cachedNonSpikeTwigTips = collectSupportTips(draft, modelId, phase4SpikeTwigExclude);
                                let cachedAllIndex = new TipIndex(cachedAllTips, TIP_COVERAGE_RADIUS_MM);
                                let cachedNonSpikeIndex = new TipIndex(cachedNonSpikeTwigTips, TIP_COVERAGE_RADIUS_MM);
                                const prefetchPostCullNonStartCoverage = (regions: DetectedIsland[]): void => {
                                    prefetchCoverageBatch(
                                        regions
                                            .filter((region) => region.contactVoxels && region.contactVoxels.count > 0
                                                && !(isPolicyProtectedIsland(region, placementPolicy) && region.source !== 'overhang'))
                                            .map((region) => {
                                                const regionTips = (region.source === 'overhang' || region.coveredByOverhangId !== undefined)
                                                    ? cachedNonSpikeTwigTips
                                                    : cachedAllTips;
                                                return {
                                                    region,
                                                    tips: regionTips,
                                                    radiusMm: region.source === 'overhang'
                                                        ? coverageRadiusForRegion(region)
                                                        : TIP_COVERAGE_RADIUS_MM,
                                                    mesh: resolvedMesh,
                                                    needUncoveredCells: region.source === 'overhang',
                                                };
                                            }),
                                    );
                                };
                                prefetchPostCullNonStartCoverage(postCullNonStarts);
                                let postCullBatchedAllTipCount = cachedAllTips.length;
                                let postCullBatchedNonSpikeTipCount = cachedNonSpikeTwigTips.length;
                                let postCullForceRebatch = false;
                                for (let islIdx = 0; islIdx < postCullNonStarts.length; islIdx++) {
                                    const isl = postCullNonStarts[islIdx];
                                    if (
                                        isl.contactVoxels
                                        && isl.contactVoxels.count > 0
                                        && !(isPolicyProtectedIsland(isl, placementPolicy) && isl.source !== 'overhang')
                                    ) {
                                        const usesNonSpike = isl.source === 'overhang' || isl.coveredByOverhangId !== undefined;
                                        const addedAll = postCullForceRebatch || cachedAllTips.length <= postCullBatchedAllTipCount
                                            ? []
                                            : cachedAllTips.slice(postCullBatchedAllTipCount);
                                        const addedNonSpike = postCullForceRebatch || cachedNonSpikeTwigTips.length <= postCullBatchedNonSpikeTipCount
                                            ? []
                                            : cachedNonSpikeTwigTips.slice(postCullBatchedNonSpikeTipCount);
                                        const shrunk = postCullForceRebatch
                                            || cachedAllTips.length < postCullBatchedAllTipCount
                                            || cachedNonSpikeTwigTips.length < postCullBatchedNonSpikeTipCount;
                                        const activeDelta = usesNonSpike ? addedNonSpike : addedAll;
                                        const islRadius = isl.source === 'overhang' ? coverageRadiusForRegion(isl) : TIP_COVERAGE_RADIUS_MM;
                                        if (shrunk || (activeDelta.length > 0 && anyTipNearRegionBounds(isl, activeDelta, islRadius, 0))) {
                                            const touched = shrunk
                                                ? postCullNonStarts.slice(islIdx)
                                                : postCullNonStarts.slice(islIdx).filter((region) => {
                                                    if (!region.contactVoxels || region.contactVoxels.count === 0) return false;
                                                    if (isPolicyProtectedIsland(region, placementPolicy) && region.source !== 'overhang') return false;
                                                    const rNonSpike = region.source === 'overhang' || region.coveredByOverhangId !== undefined;
                                                    const rDelta = rNonSpike ? addedNonSpike : addedAll;
                                                    if (rDelta.length === 0) return false;
                                                    const rRadius = region.source === 'overhang' ? coverageRadiusForRegion(region) : TIP_COVERAGE_RADIUS_MM;
                                                    return anyTipNearRegionBounds(region, rDelta, rRadius, 0);
                                                });
                                            prefetchPostCullNonStartCoverage(touched);
                                            postCullBatchedAllTipCount = cachedAllTips.length;
                                            postCullBatchedNonSpikeTipCount = cachedNonSpikeTwigTips.length;
                                            postCullForceRebatch = false;
                                        }
                                    }
                                    const initialCov = isNonStartCovered(isl, cachedAllTips, cachedNonSpikeTwigTips);
                                    if (initialCov.covered) continue;

                                    const isProtectedPostCullDiscrete =
                                        isPolicyProtectedIsland(isl, placementPolicy) && isl.source !== 'overhang';
                                    let recovCandidates: CandidatePoint[];
                                    if (isProtectedPostCullDiscrete) {
                                        const allApexes = isl.subApexes && isl.subApexes.length > 0
                                            ? [isl.contact, ...isl.subApexes]
                                            : [isl.contact];
                                        const activeIdx = (isl.source === 'overhang' || isl.coveredByOverhangId !== undefined)
                                            ? cachedNonSpikeIndex
                                            : cachedAllIndex;
                                        const uncoveredApexes = allApexes.filter(
                                            (ap) => !isProtectedApexCoveredByTips(ap, initialCov.eligible, placementPolicy.tipContactDiameterMm, resolvedMesh, activeIdx),
                                        );
                                        recovCandidates = uncoveredApexes.map((ap, idx): CandidatePoint => ({
                                            id: idx === 0 ? `postcull-${isl.id}-point` : `postcull-${isl.id}-sub-${idx}`,
                                            islandId: isl.id,
                                            tipPos: { x: ap.x, y: ap.y, z: ap.z || isl.baseZ },
                                            tipNormal: isl.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                                            modelId,
                                            source: isl.class === 'intersection' ? 'intersection' : isl.source,
                                            islandAreaMm2: Math.max(0.05, isl.areaMm2 ?? autoSettings.areaPerSupportMm2),
                                            zHeight: ap.z || isl.baseZ,
                                            priority: 0,
                                            gridPoint: false,
                                            interior: false,
                                        }));
                                    } else {
                                        recovCandidates = (isl.contactVoxels && isl.contactVoxels.count > 0)
                                            ? buildGapFillCandidates([isl], autoSettings, initialCov.eligible, effectiveLayerHeightMm, resolvedMesh, {
                                                coverageTarget: initialCov.target,
                                                radiusMm: initialCov.radius,
                                                minCandidatesPerRegion: 1,
                                                includeNonOverhang: true,
                                                source: isl.source,
                                                idPrefix: 'postcull',
                                            }).map((c): CandidatePoint => ({ ...c, modelId, islandId: isl.id, interior: false }))
                                            : [];
                                        if (recovCandidates.length === 0) {
                                            const seedZ = isl.contact.z || isl.baseZ;
                                            recovCandidates = [{
                                                id: `postcull-${isl.id}-point`,
                                                islandId: isl.id,
                                                tipPos: { x: isl.contact.x, y: isl.contact.y, z: seedZ },
                                                tipNormal: isl.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                                                modelId,
                                                source: isl.source,
                                                islandAreaMm2: Math.max(0.05, isl.areaMm2 ?? autoSettings.areaPerSupportMm2),
                                                zHeight: seedZ,
                                                priority: 0,
                                                gridPoint: isl.source === 'overhang',
                                                interior: false,
                                            }];
                                        }
                                    }
                                    for (const rc of recovCandidates) {
                                        const seedPos = {
                                            x: rc.tipPos.x,
                                            y: rc.tipPos.y,
                                            z: rc.tipPos.z || isl.baseZ,
                                        };
                                        const res = resolveSurfaceNormal(
                                            seedPos,
                                            resolvedMesh,
                                            synthesisOpts,
                                            isMinimaFamilyIsland(isl) ? { anchorAtRadiusZero: true } : undefined,
                                        );
                                        const maxSnapDzMm = isl.source === 'minima'
                                            ? START_SUPPORT_CONSTANTS.sameLayerBandMm
                                            : 1.55;
                                        let snapped = false;
                                        if (res.hit) {
                                            rc.tipNormal = res.normal;
                                            if (res.rawNormal) rc.surfaceNormal = res.rawNormal;
                                            if (res.synthesisRegime) rc.synthesisRegime = res.synthesisRegime;
                                            if (Math.abs(res.point.z - seedPos.z) <= maxSnapDzMm) {
                                                rc.tipPos = { x: res.point.x, y: res.point.y, z: res.point.z };
                                                rc.zHeight = res.point.z;
                                                snapped = true;
                                            }
                                        } else if (!isl.surfaceNormal) {
                                            rc.tipNormal = res.normal;
                                        }
                                        rc.preResolved = snapped;
                                    }
                                    applyContactTipCaps(recovCandidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                                    prefetchBranchConesForTips(resolvedMesh, autoSettings, recovCandidates, {
                                        hostDiametersMm: hostShaftDiametersFor(draft),
                                    });
                                    for (let rcIdx = 0; rcIdx < recovCandidates.length; rcIdx++) {
                                        const rc = recovCandidates[rcIdx];
                                        const beforeRecovVer = draftVersion(draft);
                                        if (!tryPlacePostCullCandidate(rc, 'postcull', Boolean(rc.preResolved))) continue;
                                        const prevAllLen = cachedAllTips.length;
                                        const prevNonSpikeLen = cachedNonSpikeTwigTips.length;
                                        const recovOps = draftMutationsSince(draft, beforeRecovVer);
                                        let recovIncOk = Boolean(recovOps);
                                        if (recovOps) {
                                            for (const op of recovOps) {
                                                if (op.kind === 'addPrimitive') continue;
                                                if (op.kind !== 'addEntity') {
                                                    recovIncOk = false;
                                                    break;
                                                }
                                                const descriptor = SUPPORT_TYPES.find((d) => d.location.key === op.collectionKey);
                                                if (!descriptor) continue;
                                                const coll = draft[descriptor.location.key] as unknown as Record<string, Record<string, unknown>> | undefined;
                                                const entity = coll?.[op.id];
                                                if (!entity || entity.modelId !== modelId) continue;
                                                const isNonBridgingTwig = descriptor.id === 'twig' && (entity.origin === 'spike' || entity.origin === 'stabilizer');
                                                const isSpikeTwigExcluded = Boolean(phase4SpikeTwigExclude?.excludeEntityIds?.has(op.id));
                                                for (const contact of contactEndpointsFor(descriptor.id)) {
                                                    const pos = (entity[contact.field] as { pos?: { x: number; y: number; z: number } } | undefined)?.pos;
                                                    if (!pos) continue;
                                                    cachedAllTips.push(pos);
                                                    cachedAllIndex.add(pos);
                                                    if (!isNonBridgingTwig && !isSpikeTwigExcluded) {
                                                        cachedNonSpikeTwigTips.push(pos);
                                                        cachedNonSpikeIndex.add(pos);
                                                    }
                                                }
                                            }
                                        }
                                        if (!recovIncOk) {
                                            cachedAllTips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                                            cachedNonSpikeTwigTips = collectSupportTips(draft, modelId, phase4SpikeTwigExclude);
                                            cachedAllIndex = new TipIndex(cachedAllTips, TIP_COVERAGE_RADIUS_MM);
                                            cachedNonSpikeIndex = new TipIndex(cachedNonSpikeTwigTips, TIP_COVERAGE_RADIUS_MM);
                                        }
                                        if (cachedAllTips.length < prevAllLen || cachedNonSpikeTwigTips.length < prevNonSpikeLen) {
                                            postCullForceRebatch = true;
                                        }
                                        if (rcIdx < recovCandidates.length - 1 && isNonStartCovered(isl, cachedAllTips, cachedNonSpikeTwigTips).covered) break;
                                    }
                                }
                                perfMeasure('cross-repair:postcull', 'cross-repair:postcull');
                            }
                            console.log(
                                LOG_PREFIX,
                                `Cross repair: resolved=${resolvedTotal} (standaloneTrunks=${trunkTotal}), culled=${culledTotal} of ${crossOrphans.length}.`,
                            );
                            orphanInfos = [
                                ...orphanInfos.filter((o) => !resolvedAllIds.has(o.id) && !culledAllIds.has(o.id) && o.reason !== 'cross'),
                                ...postCrossCheck.orphans.filter((o) => o.reason === 'cross'),
                            ];
                        }
                        perfMeasure('resize:cross-repair', 'resize:cross-repair');
                    }
                }
            } catch (e) {
                console.warn(LOG_PREFIX, `Orphan validation failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
            }

            // Stage (4): Incremental host-diameter resync after cross repair so newly hosted
            // or standalone-fallback trunks match their contact cones without re-introducing crossings.
            if (draft !== postInitialResizeDraft || draftVersion(draft) !== postInitialResizeVersion) {
                const resyncLegacyVer = draftVersion(draft);
                const resyncLegacy = rehostLegacyKnots(draft, modelId, { preserveManual: true });
                if (resyncLegacy !== draft || draftVersion(resyncLegacy) !== resyncLegacyVer) draft = resyncLegacy;
                const preResyncTrunks = { ...draft.trunks };
                const preResyncVer = draftVersion(draft);
                const resynced = computeForestDiameterProfile(draft, modelId, { preserveManual: true });
                if (resynced !== draft || draftVersion(resynced) !== preResyncVer) {
                    let candidateResync = resynced;
                    if (resolvedMesh) {
                        for (const [tid, trunk] of Object.entries(resynced.trunks)) {
                            if (trunk.modelId !== modelId) continue;
                            const prevTrunk = preResyncTrunks[tid];
                            if (!prevTrunk || trunk === prevTrunk) continue;
                            const prevMaxDia = Math.max(0, ...prevTrunk.segments.map((s) => s.diameter ?? 0));
                            const nextMaxDia = Math.max(0, ...trunk.segments.map((s) => s.diameter ?? 0));
                            if (nextMaxDia <= prevMaxDia + 1e-4) continue;
                            if (isHostShaftBlockedReusingPrevious(trunk, prevTrunk, resolvedMesh)) {
                                candidateResync = draftReplaceEntity(candidateResync, 'trunk', prevTrunk);
                            }
                        }
                    }
                    const resyncCheck = validateAndCullOrphans(candidateResync, resolvedMesh ?? undefined, modelId, cavityTester, { preserveManual: true });
                    const blockingAfterResync = resyncCheck.orphans.filter(
                        (o) => o.reason === 'cross' || o.reason === 'hostBlocked',
                    );
                    if (blockingAfterResync.length > 0) {
                        const revertHostIds = new Set<string>();
                        for (const bo of blockingAfterResync) {
                            if (bo.hostId) revertHostIds.add(bo.hostId);
                            if (bo.reason === 'hostBlocked') revertHostIds.add(bo.id);
                        }
                        for (const [tid, trunk] of Object.entries(candidateResync.trunks)) {
                            if (trunk.modelId !== modelId) continue;
                            const prevTrunk = preResyncTrunks[tid];
                            if (!prevTrunk || trunk === prevTrunk) continue;
                            if (revertHostIds.size === 0 || revertHostIds.has(tid)) {
                                candidateResync = draftReplaceEntity(candidateResync, 'trunk', prevTrunk);
                            }
                        }
                        const verifyFallback = validateAndCullOrphans(candidateResync, resolvedMesh ?? undefined, modelId, cavityTester, { preserveManual: true });
                        if (verifyFallback.orphans.some((o) => o.reason === 'cross' || o.reason === 'hostBlocked')) {
                            for (const [tid, trunk] of Object.entries(candidateResync.trunks)) {
                                if (trunk.modelId !== modelId) continue;
                                const prevTrunk = preResyncTrunks[tid];
                                if (prevTrunk && trunk !== prevTrunk) {
                                    candidateResync = draftReplaceEntity(candidateResync, 'trunk', prevTrunk);
                                }
                            }
                        }
                    }
                    draft = candidateResync;
                }
            }

            // Cone/shaft sync: the resize and merge passes thicken shafts and
            // rehost members, but a contact cone keeps whatever body diameter
            // it was built with — lagging its (thickened) shaft as a visible
            // step, or ending up wider than the shaft after a transplant.
            // Clicking the support rebuilt the cone from the shaft and
            // "snapped it correct"; do that globally instead of waiting
            // for a click.
            if (slimSpikeCandidateIds.size > 0) {
                const nextSlimLeaves: SupportState['leaves'] = { ...draft.leaves };
                let slimLeavesChanged = false;
                for (const entry of forestLedger) {
                    if (!slimSpikeCandidateIds.has(entry.displayId)) continue;
                    const leaf = nextSlimLeaves[entry.entityId];
                    if (!leaf || leaf.modelId !== modelId) continue;
                    const prof = leaf.contactCone.profile;
                    if (prof.bodyDiameterMm > 0.5 || prof.maxBodyDiameterMm !== 0.5) {
                        const cappedCone: ContactCone = {
                            ...leaf.contactCone,
                            profile: {
                                ...prof,
                                bodyDiameterMm: Math.min(prof.bodyDiameterMm, 0.5),
                                maxBodyDiameterMm: 0.5,
                            },
                        };
                        nextSlimLeaves[entry.entityId] = {
                            ...leaf,
                            contactCone: cappedCone,
                            settingsCodeHex: reencodeConeSettingsHex(
                                leaf.settingsCodeHex,
                                cappedCone,
                                cappedCone.profile.bodyDiameterMm,
                            ),
                        };
                        slimLeavesChanged = true;
                    }
                }
                if (slimLeavesChanged) {
                    draft = { ...draft, leaves: nextSlimLeaves };
                    bumpDraftVersion(draft);
                }
            }

            perfMark('resize:cone-sync');
            const coneSynced = syncContactConeDiameters(draft, modelId, autoSettings, resolvedMesh, { preserveManual: true });
            perfMeasure('resize:cone-sync', 'resize:cone-sync');
            bumpDraftVersion(coneSynced);
            if (coneSynced !== draft) {
                draft = coneSynced;
                console.log(LOG_PREFIX, 'Contact cone sync: matched cone bodies to their host shafts.');
            }
            if (effective.edgeSafeguards && resolvedMesh) {
                perfMark('resize:edge-safeguards');
                const safeguarded = applyEdgeSafeguardsToDraftCones(draft, modelId, resolvedMesh, effective);
                perfMeasure('resize:edge-safeguards', 'resize:edge-safeguards');
                bumpDraftVersion(safeguarded.draft);
                draft = safeguarded.draft;
                concaveFloorCount = safeguarded.concaveFloorCount;
            } else if (!effective.edgeSafeguards) {
                const stripped = stripStickThinWallCaps(draft, modelId);
                if (stripped !== draft) {
                    bumpDraftVersion(stripped);
                    draft = stripped;
                }
            }

            timingEnd('resize');
    reportPhase('Resizing supports', 1, 1);

            if (latticeScaffoldMode) {
                const band = activeSizingBand(autoSettings);
                const scaffold = createLatticeScaffoldForModel({
                    modelId,
                    mode: latticeScaffoldMode,
                    islands: islandsToCover,
                    band,
                    bracing: autoSettings.bracing,
                    latticeSpacingMm: autoSettings.latticeSpacingMm,
                    mesh: resolvedMesh,
                });
                if (scaffold) {
                    const attached = attachModelSupportsToLattice(draft, scaffold, modelId, band);
                    if (attached.scaffold) {
                        draft = attached.draft;
                        changed = true;
                        latticeBraceMaxZ = scaffold.bounds.maxZ;
                        console.log(LOG_PREFIX,
                            `Lattice ${latticeScaffoldMode}: ${scaffold.columns.length} columns, `
                            + `${attached.convertedContacts} leaders, ${attached.fallbackContacts} fallbacks`);
                    } else {
                        console.log(LOG_PREFIX,
                            `Lattice ${latticeScaffoldMode} skipped: ${attached.skippedReason ?? 'not attached'}`);
                    }
                }
            }

            reportPhase('Compiling report', 0, 1);
    timingStart('report');

            // ── Forest Report ───────────────────────────────────────
            // Structured per-run summary: every placed support's id, size,
            // and sizing reasoning, plus the fan-out groups. Shown in the
            // Auto Supports panel; the log gets a one-line summary only.
            for (let i = forestLedger.length - 1; i >= 0; i--) {
                const row = forestLedger[i];
                const key = getSupportTypeDescriptor(row.kind).location.key;
                const coll = draft[key] as unknown as Record<string, unknown> | undefined;
                if (!coll?.[row.entityId]) {
                    forestLedger.splice(i, 1);
                }
            }
            perfMark('report:coverage');
            const finalCoverage = computeCoverageAnalyticsSnapshot(
                draft,
                islands,
                modelId,
                resolvedMesh,
                spikeTwigEntityIds,
                placementPolicy,
                coverageTargetFraction,
            );
            analytics = {
                ...analytics,
                islandsCovered: finalCoverage.islandsCovered,
                islandsUncovered: finalCoverage.islandsUncovered,
                areaCoverage: finalCoverage.areaCoverage,
            };
            perfMeasure('report:coverage', 'report:coverage');
            perfMark('report:build');
            const forestReport = buildForestReport(draft, forestLedger, modelId);
            const overhangParentIds = new Set(
                islands.filter((island) => island.source === 'overhang').map((island) => island.id),
            );
            const accountedIslands = islands.filter(
                (island) =>
                    island.coveredByOverhangId === undefined
                    || !overhangParentIds.has(island.coveredByOverhangId),
            );
            const bySource = { voxel: 0, minima: 0, intersection: 0, overhang: 0 };
            for (const island of accountedIslands) {
                (bySource as Record<string, number>)[island.source] = ((bySource as Record<string, number>)[island.source] ?? 0) + 1;
            }
            const scanTotalAreaMm2 = accountedIslands.reduce((sum, island) => sum + (island.areaMm2 ?? 0), 0);
            forestReport.scan = {
                islands: accountedIslands.length,
                bySource,
                overhangRegions: overhangIslands.length,
                anchorClusters: 0,
                anchorRegions: 0,
                candidates: candidates.length,
                totalAreaMm2: scanTotalAreaMm2,
                coveragePercent: analytics.areaCoverage * 100,
                uncoveredIslands: analytics.islandsUncovered,
                coverageTargetPercent: Math.round(coverageTargetFraction * 100),
                belowTargetIslands: finalCoverage.belowTargetCount,
                rejected: rejectedCount,
                dedupedAway: beforeDedup - dedupedCandidates,
                alreadySupported: beforeSupportFilter - filteredCandidates,
                rejectionReasons: { ...rejectionReasons },
            };
            if (orphanInfos.length > 0) {
                forestReport.orphans = orphanInfos;
            }
            forestReport.diagnostics = {
                candidatesBySource: diagnostics.candidatesBySource,
                hostsByKind: diagnostics.hostsByKind,
                fanRefusals: { ...diagnostics.fanRefusals },
                mergeRefusals: { ...diagnostics.mergeRefusals },
                gridFallbacks: diagnostics.gridFallbacks,
                ...(diagnostics.trunkErrorRetries ? { trunkErrorRetries: diagnostics.trunkErrorRetries } : {}),
                ...(diagnostics.loadCull ? { loadCull: diagnostics.loadCull } : {}),
                consolidationRefusals: { ...conRefusals },
                cavityFallbacks: [...diagnostics.cavityFallbacks],
                ...(rootMergeStats ? { rootMerges: rootMergeStats } : {}),
                ...(tractionStats ? { tractionOptimization: tractionStats } : {}),
                ...(forceBudgetAttempts > 0 ? {
                    forceBudgetAdds: {
                        attempted: forceBudgetAttempts,
                        placed: forceBudgetAdds,
                        augmentedAttempted: forceBudgetAugmentedAttempts,
                        augmentedPlaced: forceBudgetAugmentedPlaced,
                    },
                } : {}),
                overhangSummary: (() => {
                    const baseIds = new Set(baseIslandsToCover.map((i) => i.id));
                    const eligibleIds = new Set(eligible.map((i) => i.id));
                    return islands
                        .filter((i) => i.source === 'overhang')
                        .sort((a, b) => (b.areaMm2 ?? 0) - (a.areaMm2 ?? 0))
                        .slice(0, 12)
                        .map((i) => {
                            const status = !baseIds.has(i.id)
                                ? 'steep_skipped'
                                : policySuppressedIds.has(i.id)
                                    ? 'suppressed'
                                    : i.interior
                                        ? 'interior'
                                        : eligibleIds.has(i.id)
                                            ? 'grid'
                                            : 'single';
                            return {
                                id: i.id,
                                areaMm2: i.areaMm2 ?? 0,
                                angleDeg: i.overhangAngleDeg ?? 0,
                                zMm: i.baseZ,
                                status,
                                ...(i.maxCantileverStandoffMm !== undefined ? { standoffMm: i.maxCantileverStandoffMm } : {}),
                            };
                        });
                })(),
            };
            // Report only: what a deficit budget would add and cull, in mm² of
            // unsupported surface. Nothing here changes the forest.
            const postCullContacts = collectPlacedContactsForBudget(draft, forestLedger, modelId);
            forestReport.loadBudget = computeLoadBudget({
                islands,
                contacts: postCullContacts,
                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                poseDragMomentMm3: poseStability?.dragMomentMm3,
                poseTotalDragMomentMm3: poseStability?.totalDragMomentMm3,
                toppleCoverageNeeded,
            });
            const budget = forestReport.loadBudget;
            if (budget.wouldAdd > 0 || budget.wouldCull > 0) {
                console.log(LOG_PREFIX,
                    `Load budget (after standalone cull): would add ${budget.wouldAdd} and could cull ${budget.wouldCull} ` +
                    `— demand ${budget.totalDemandMm2.toFixed(0)}mm² vs capacity ${budget.totalCapacityMm2.toFixed(0)}mm², ` +
                    `deficit on ${budget.islandsInDeficit} islands, surplus on ${budget.islandsInSurplus}`);
            }
            if (tractionProfile) {
                const forceBudgetGraph = buildSupportGraph(draft, modelId);
                if (forceBudgetGraph.tipCount > 0) {
                    const forceBudget = computeForceBudgetFromGraph(
                        forceBudgetGraph,
                        tractionProfile,
                        forceBudgetSurfaces,
                        supportStrengthMpa,
                    );
                    forestReport.forceBudget = forceBudget;
                    if (forceBudget.rows.length > 0) {
                        console.log(LOG_PREFIX,
                            `Force budget: ${forceBudget.overloadedTips} tip(s) over break load of ${forceBudget.rows.length} — ` +
                            `worst ${(forceBudget.worst?.utilizationPct ?? 0).toFixed(0)}% at z ` +
                            `${(forceBudget.worst?.layerZMm ?? 0).toFixed(1)}mm, demand ${forceBudget.totalDemandN.toFixed(2)}N ` +
                            `vs capacity ${forceBudget.totalCapacityN.toFixed(2)}N`);
                    }
                }
            }
            perfMeasure('report:build', 'report:build');
            perfMark('report:starts');
            const startSupportTips = collectSupportTips(
                draft,
                modelId,
                spikeTwigEntityIds.size > 0 ? { excludeEntityIds: spikeTwigEntityIds } : undefined,
            );
            const allStartIslands = islands.filter(
                (island) => island.startIsland === true && !island.interior && !island.grounded,
            );
            prefetchCoverageBatch(allStartIslands
                .filter((island) => island.contactVoxels && island.contactVoxels.count > 0)
                .map((island) => {
                    const coverageQuery = startAssessmentCoverageQuery(
                        island,
                        startSupportTips,
                        resolvedMesh,
                    );
                    return {
                        region: island,
                        tips: coverageQuery.tips,
                        radiusMm: coverageQuery.radiusMm,
                        mesh: resolvedMesh,
                        needUncoveredCells: false,
                        ...(coverageQuery.zOffsetMm !== 0
                            ? { options: { voxelZOffsetMm: coverageQuery.zOffsetMm } }
                            : {}),
                    };
                }));
            const startRows = allStartIslands
                .map((island) => {
                    const status = assessStartSupport(island, startSupportTips, resolvedMesh, {
                        tipDiameterMm: activeBand.tipContactDiameterMm,
                    });
                    if (status.pancakeRisk) {
                        console.warn(
                            `[AutoSupport] Under-supported start ${island.id} at `
                            + `(${island.contact.x.toFixed(2)}, ${island.contact.y.toFixed(2)}, Z${island.baseZ.toFixed(2)}) `
                            + `-- ${status.contacts}/${status.minContacts} contacts, coverage ${(status.coverage * 100).toFixed(1)}%`,
                        );
                    }
                    return {
                        id: island.id,
                        areaMm2: status.areaMm2,
                        contacts: status.contacts,
                        minContacts: status.minContacts,
                        coveragePct: status.coverage * 100,
                        uncoveredAreaMm2: status.uncoveredAreaMm2,
                        zMm: island.baseZ,
                        pancakeRisk: status.pancakeRisk,
                    };
                });
            forestReport.starts = {
                count: startRows.length,
                underSupported: startRows.filter((row) => row.pancakeRisk).length,
                rows: startRows,
            };
            perfMeasure('report:starts', 'report:starts');
            analytics.startIslands = forestReport.starts.count;
            analytics.startsUnderSupported = forestReport.starts.underSupported;
            console.log(LOG_PREFIX,
                `Starts: ${forestReport.starts.count} (${forestReport.starts.underSupported} under-supported)`);
            analytics.forestReport = forestReport;
            console.log(LOG_PREFIX,
                `Forest report: ${forestReport.hostCount} hosts, ${forestReport.leafCount} leaves, ` +
                `${forestReport.branchCount} branches, ${forestReport.stickCount} sticks — ` +
                `${forestReport.trees.length} fan-out trees, ${forestReport.bareHosts.length} bare hosts` +
                (orphanInfos.length > 0 ? ` — ${orphanInfos.length} orphans culled` : ''));
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Forest resize failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    timingEnd('report');
    reportPhase('Compiling report', 1, 1);
    reportPhase('Bracing supports', 0, 1);
    timingStart('bracing');

    // ------------------------------------------------------------------
    // 5. Auto-bracing (draft-only, folded into the plan)
    // ------------------------------------------------------------------

    const autoBracingEnabled = (autoSettings.bracing?.enabled ?? true)
        && !autoSettings.debugSkipAutoBracing;
    const baseAutoBracing = toAutoBracingSettings(autoSettings.bracing);
    // One bracing engine for every structure style. A lattice post may be one
    // cell wider than the tree-oriented max span, so the shared brace span is
    // widened to at least the lattice spacing; pattern, heights, diameter and
    // removal all stay the regular auto-bracing settings.
    const effectiveAutoBracing = latticeScaffoldMode
        ? {
            ...baseAutoBracing,
            maxBraceLengthMm: Math.min(50, Math.max(baseAutoBracing.maxBraceLengthMm, autoSettings.latticeSpacingMm * 1.05)),
        }
        : baseAutoBracing;
    const bracingGrid = { enabled: false, spacingMm: effectiveGrid.spacingMm };
    const latticeBraceOptions = latticeBraceMaxZ !== undefined ? { braceMaxZ: latticeBraceMaxZ } : {};

    if (changed && autoBracingEnabled) {
        console.log(LOG_PREFIX, 'Running auto-brace...');
        try {
            perfMark('bracing:auto');
            // C1: Phase 5 stress struts intentionally co-locate without tipIndex rejection
            const braceResult = buildAutoBracedSnapshot(
                draft,
                effectiveAutoBracing,
                { modelId, grid: bracingGrid, ...latticeBraceOptions },
            );
            perfMeasure('bracing:auto', 'bracing:auto');
            draft = braceResult.snapshot;
            console.log(LOG_PREFIX,
                `Auto-brace: ${braceResult.status} ` +
                `(generated ${braceResult.generatedBraceCount}, removed ${braceResult.removedBraceCount}, ` +
                `skipped ${braceResult.skippedSupportCount})`);
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Auto-brace failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    } else if (changed) {
        console.log(LOG_PREFIX, 'Auto-brace skipped (debug setting).');
    }

    if (changed && analytics.forestReport) {
        try {
            perfMark('bracing:stress');
            let supportGraph = buildSupportGraph(draft, modelId);
            if (supportGraph.rootCount > 0 && supportGraph.tipCount > 0) {
                const STRESS_TARGET_UTIL_PCT = 85;
                const plateContacts = plateContactsFromStability(poseStability);
                perfMark('bracing:stress:solve');
                let frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                    areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                    supportStrengthMpa,
                    memberStrengthMpa,
                    ...(plateContacts ? { plateContacts } : {}),
                    taperedConeStress: true,
                });
                perfMeasure('bracing:stress:solve', 'bracing:stress:solve');
                // Close the loop with the stress solver: brace / kickstand /
                // tip-and-cone reinforcement first, re-solve, and thicken
                // remaining shafts up to the structure cap.
                let reinforcedTotal = 0;
                let stressBracesAdded = 0;
                let stressLeafPromotions = 0;
                let stressKickstandsAdded = 0;
                let stressTwigStruts = 0;
                let stressTipUpsizes = 0;
                let stressFlankSpawns = 0;
                const struttedEntityIds = new Set<string>();
                const stressTouchedEntityIds = new Set<string>();
                const autoBracingSettings = effectiveAutoBracing;
                for (let pass = 0; pass < MAX_STRESS_REINFORCE_PASSES; pass++) {
                    const tipOverTarget = frameStress.maxTipUtilizationPct > STRESS_TARGET_UTIL_PCT;
                    const memberOverTarget = frameStress.memberEvaluation === 'evaluated'
                        && frameStress.maxMemberUtilizationPct > STRESS_TARGET_UTIL_PCT;
                    const rockingOver = frameStress.maxTipRockingMm > ROCKING_THRESHOLD_MM;
                    const momentsOver = !frameStress.peelMomentsBalanced;
                    if (!tipOverTarget && !memberOverTarget && !rockingOver && !momentsOver) break;

                    perfMark('bracing:stress:actions');

                    let changedThisPass = false;
                    let reinforcedThisPass = 0;
                    let bracedThisPass = 0;
                    let bracedIds: ReadonlySet<string> = new Set();
                    const cappedStrutTargets: Array<{ entityId: string; entityKind: SupportTypeId }> = [];
                    // Reset per pass: a member braced in pass 1 may still be
                    // over after the verification solve and can be thickened in
                    // pass 2.
                    const structurallyAddressed = new Set<string>();

                    const requests: StressBraceRequest[] = [];
                    let promotedThisPass = 0;
                    let promotedTrunksThisPass = 0;
                    const promotionSkips: Partial<Record<string, number>> = {};
                    if (autoSettings.debugSkipAutoBracing !== true) {
                        for (const action of planStressActions(
                            frameStress,
                            {
                                rockingLimitMm: ROCKING_THRESHOLD_MM,
                                memberTargetPct: STRESS_TARGET_UTIL_PCT,
                                includeConeMembers: true,
                                rockingRequiresOverload: false,
                            },
                        )) {
                            const actionAutoOwned = action.kind === 'brace-rocking'
                                ? isAutoGeneratedEntity(draft, action.aEntityId)
                                    && isAutoGeneratedEntity(draft, action.bEntityId)
                                : isAutoGeneratedEntity(draft, action.entityId);
                            if (!actionAutoOwned) continue;
                            if (action.kind === 'brace-rocking') {
                                if (requests.length >= MAX_STRESS_BRACES_PER_PASS) continue;
                                requests.push({
                                    aEntityId: action.aEntityId,
                                    bEntityId: action.bEntityId,
                                    atZMm: action.layerZMm,
                                });
                            } else if (action.kind === 'brace-member') {
                                if (memberAtReinforcementCap(draft, action.entityKind, action.entityId)) {
                                    cappedStrutTargets.push({ entityId: action.entityId, entityKind: action.entityKind });
                                }
                                if (
                                    (action.entityKind === 'leaf' || action.entityKind === 'branch')
                                    && promotedThisPass < MAX_STRESS_LEAF_PROMOTIONS_PER_PASS
                                ) {
                                    const standalone = tryPromoteMemberToStandaloneTrunk(
                                        draft,
                                        action.entityKind,
                                        action.entityId,
                                        {
                                            resolvedMesh: resolvedMesh ?? undefined,
                                            autoSettings,
                                            modelCtx,
                                            synthesisMaxAngleDeg: memberMaxAngleFromVerticalDeg(false),
                                            gridEnabled: false,
                                            cavityTester,
                                        },
                                    );
                                    if (standalone.promoted) {
                                        draft = standalone.draft;
                                        structurallyAddressed.add(action.entityId);
                                        promotedThisPass++;
                                        promotedTrunksThisPass++;
                                        stressLeafPromotions++;
                                        changedThisPass = true;
                                        continue;
                                    }
                                }
                                if (action.entityKind === 'leaf') {
                                    // A leaf has no shaft to knot a brace onto.
                                    // Promote it to a branch first; the next
                                    // round can thicken or brace that shaft.
                                    if (promotedThisPass >= MAX_STRESS_LEAF_PROMOTIONS_PER_PASS) continue;
                                    const promoted = promoteOverloadedLeaf(
                                        draft,
                                        action.entityId,
                                        resolvedMesh ?? undefined,
                                        autoSettings,
                                    );
                                    if (promoted.promoted) {
                                        draft = promoted.draft;
                                        structurallyAddressed.add(action.entityId);
                                        promotedThisPass++;
                                        stressLeafPromotions++;
                                        changedThisPass = true;
                                    } else if (promoted.reason) {
                                        promotionSkips[promoted.reason] = (promotionSkips[promoted.reason] ?? 0) + 1;
                                    }
                                } else if (requests.length < MAX_STRESS_BRACES_PER_PASS) {
                                    const capped = memberAtReinforcementCap(draft, action.entityKind, action.entityId);
                                    if (capped) cappedStrutTargets.push({ entityId: action.entityId, entityKind: action.entityKind });
                                    requests.push({
                                        aEntityId: action.entityId,
                                        // A member's own midpoint is where the
                                        // solver measured the overload; the
                                        // critical layer can be metres away
                                        // from that shaft.
                                        atZMm: action.pos.z,
                                        near: action.pos,
                                    });
                                }
                            } else if (action.kind === 'thicken-member') {
                                // A shaft at its reinforcement cap (or with
                                // scaling off) cannot grow; it needs a shorter
                                // span instead. A shaft below the cap is left to
                                // the thickening step below — one modest step is
                                // still cheaper than a brace.
                                if (requests.length >= MAX_STRESS_BRACES_PER_PASS) continue;
                                if (autoSettings.modelScaleEnabled === false
                                    || memberAtReinforcementCap(draft, action.entityKind, action.entityId)) {
                                    if (memberAtReinforcementCap(draft, action.entityKind, action.entityId)) {
                                        cappedStrutTargets.push({ entityId: action.entityId, entityKind: action.entityKind });
                                    }
                                    requests.push({
                                        aEntityId: action.entityId,
                                        atZMm: action.layerZMm,
                                        near: action.pos,
                                    });
                                }
                            }
                        }
                    }
                    if (promotedThisPass > 0) {
                        console.log(LOG_PREFIX, `Stress closed loop: promoted ${promotedThisPass} overloaded leaf/leaves to branches/trunks`);
                    }
                    if (promotedTrunksThisPass > 0 && autoSettings.debugSkipAutoBracing !== true) {
                        const rebraced = buildAutoBracedSnapshot(
                            draft,
                            { ...autoBracingSettings, removeExistingBracing: false },
                            { modelId, grid: bracingGrid, ...latticeBraceOptions },
                        );
                        if (rebraced.generatedBraceCount > 0) {
                            draft = rebraced.snapshot;
                            stressBracesAdded += rebraced.generatedBraceCount;
                            bracedThisPass += rebraced.generatedBraceCount;
                            changedThisPass = true;
                        }
                    }
                    if (Object.keys(promotionSkips).length > 0) {
                        console.log(LOG_PREFIX, `Stress leaf promotions skipped: ${JSON.stringify(promotionSkips)}`);
                    }
                    if (requests.length > 0) {
                        // C1: Phase 5 stress struts intentionally co-locate without tipIndex rejection
                        const braced = addTargetedStressBraces(
                            draft,
                            requests,
                            autoBracingSettings,
                            new Set([modelId]),
                            latticeBraceMaxZ,
                        );
                        if (braced.added > 0) {
                            draft = braced.snapshot;
                            stressBracesAdded += braced.added;
                            bracedThisPass = braced.added;
                            bracedIds = new Set(braced.bracedEntityIds);
                            // A brace and a diameter step are complementary:
                            // do not let a successful brace suppress the
                            // thickening that the member still needs. The
                            // 1.4 mm cap bounds the result; only a promoted
                            // leaf (removed by the promotion) is skipped.
                            changedThisPass = true;
                        } else if (braced.skipped > 0) {
                            console.log(LOG_PREFIX,
                                `Stress braces skipped: ${JSON.stringify(braced.reasons)}`);
                        }
                    }

                    // Collect every capped member above the hysteresis margin (80%) so
                    // buttressing, struts, and bounded cap exceptions prevent stiffness
                    // redistribution from pushing a knife-edge neighbor over 85%.
                    const memberReinforceThresholdPct = STRESS_TARGET_UTIL_PCT - 5;
                    if (autoSettings.debugSkipAutoBracing !== true) {
                        const cappedSeen = new Set<string>(cappedStrutTargets.map((t) => `${t.entityKind}:${t.entityId}`));
                        for (const seg of frameStress.memberSegments) {
                            if (seg.utilizationPct <= memberReinforceThresholdPct) continue;
                            if (seg.role === 'cone') continue;
                            if (!isAutoGeneratedEntity(draft, seg.entityId)) continue;
                            const key = `${seg.entityKind}:${seg.entityId}`;
                            if (cappedSeen.has(key)) continue;
                            if (memberAtReinforcementCap(draft, seg.entityKind, seg.entityId)) {
                                cappedSeen.add(key);
                                cappedStrutTargets.push({ entityId: seg.entityId, entityKind: seg.entityKind });
                            }
                        }
                    }

                    // A shaft whose brace request did not land gets a plate
                    // buttress: a kickstand at 30-45°, not a fatter pole and not
                    // an unbraced flagpole. This is per trunk, so a batch where
                    // one pair was braced still buttresses the pair that had no
                    // host.
                    let kickstandsThisPass = 0;
                    if (requests.length > 0 || cappedStrutTargets.length > 0) {
                        const targetTrunks = new Map<string, { z: number; entityIds: string[] }>();
                        for (const request of requests) {
                            for (const entityId of [request.aEntityId, request.bEntityId]) {
                                if (!entityId) continue;
                                const trunkId = owningTrunkId(draft, entityId);
                                if (!trunkId || !isAutoGeneratedEntity(draft, trunkId)) continue;
                                const entry = targetTrunks.get(trunkId) ?? { z: request.atZMm, entityIds: [] };
                                entry.entityIds.push(entityId);
                                targetTrunks.set(trunkId, entry);
                            }
                        }
                        for (const target of cappedStrutTargets) {
                            if (target.entityKind !== 'trunk') continue;
                            if (targetTrunks.has(target.entityId)) continue;
                            if (!isAutoGeneratedEntity(draft, target.entityId)) continue;
                            const tr = draft.trunks[target.entityId];
                            const zRef = tr?.contactCone?.pos.z ?? 5;
                            targetTrunks.set(target.entityId, { z: zRef * 0.65, entityIds: [target.entityId] });
                        }
                        for (const [trunkId, target] of targetTrunks) {
                            if (kickstandsThisPass >= MAX_STRESS_KICKSTANDS_PER_PASS) break;
                            if (target.entityIds.some((id) => bracedIds.has(id))) continue;
                            const buttress = buttressTrunkWithKickstand(
                                draft,
                                modelId,
                                trunkId,
                                target.z,
                                resolvedMesh ?? undefined,
                                { allowAdditional: pass > 0 },
                            );
                            if (!buttress.added) continue;
                            draft = buttress.draft;
                            // A kickstand shares some load but is not a brace
                            // on the member's own span; let the trunk thicken
                            // in the same batch rather than suppressing the
                            // only action that reduces its bending stress.
                            kickstandsThisPass++;
                            stressKickstandsAdded++;
                            changedThisPass = true;
                        }
                        if (kickstandsThisPass > 0) {
                            console.log(LOG_PREFIX,
                                `Stress buttress: ${kickstandsThisPass} kickstand(s) added for trunks whose brace did not land`);
                        }
                    }

                    // A capped member whose brace did not land gets a
                    // model-coupled twig/stick strut from its own contact to
                    // the model below. The frame graph now models such a bridge
                    // (the model end is fixed, the tip is shared), so this is a
                    // real secondary load path rather than decoration.
                    let twigStrutsThisPass = 0;
                    if (resolvedMesh) {
                        for (const target of cappedStrutTargets) {
                            if (bracedIds.has(target.entityId) || struttedEntityIds.has(target.entityId)) continue;
                            const descriptor = getSupportTypeDescriptor(target.entityKind);
                            const entity = (draft[descriptor.location.key] as unknown as Record<string, {
                                contactCone?: { pos: Vec3; normal?: Vec3; surfaceNormal?: Vec3; profile?: { maxContactDiameterMm?: number; bodyDiameterMm?: number } };
                                segments?: Segment[];
                            }>)[target.entityId];
                            const cone = entity?.contactCone;
                            if (!cone?.pos) continue;
                            const shaftDiameterMm = entity.segments?.[0]?.diameter
                                ?? cone.profile?.bodyDiameterMm
                                ?? activeSizingBand(autoSettings).shaftDiameterMm;
                            // C1: Phase 5 stress struts intentionally co-locate without tipIndex rejection
                            const bridge = buildCavityBridge(
                                cone.pos,
                                cone.surfaceNormal ?? cone.normal ?? { x: 0, y: 0, z: -1 },
                                modelId,
                                resolvedMesh,
                                {
                                    shaftDiameterMm,
                                    tipContactDiameterMm: cone.profile?.maxContactDiameterMm
                                        ?? activeSizingBand(autoSettings).tipContactDiameterMm,
                                    origin: 'spike',
                                },
                            );
                            if (!bridge) continue;
                            if (entityHasBlockedContact(modelId, resolvedMesh, bridge.kind, bridge.entity)) continue;
                            const record = bridge.entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
                            let maxSpanMm = 0;
                            for (const { field } of contactEndpointsFor(bridge.kind)) {
                                const p = record[field]?.pos;
                                if (!p) continue;
                                maxSpanMm = Math.max(maxSpanMm, Math.hypot(p.x - cone.pos.x, p.y - cone.pos.y, p.z - cone.pos.z));
                            }
                            if (maxSpanMm > effectiveMaxCavityBridgeMm) continue;
                            draft = draftAddEntity(draft, bridge.kind, bridge.entity);
                            stressTouchedEntityIds.add(bridge.entity.id);
                            struttedEntityIds.add(target.entityId);
                            twigStrutsThisPass++;
                            stressTwigStruts++;
                            changedThisPass = true;
                        }
                        if (twigStrutsThisPass > 0) {
                            console.log(LOG_PREFIX,
                                `Stress strut: ${twigStrutsThisPass} model-coupled twig/stick(s) for capped members`);
                        }
                    }

                    // A capped member with no brace/strut left gets a bounded
                    // cap exception (1.9 mm trunk / 1.5 branch / 1.45 leaf), so the last
                    // residual is a shaft/body step rather than an unreachable
                    // action. The normal cap stays 1.4 mm / 1.3 mm.
                    const capOverrides = new Map<string, number>();
                    for (const target of cappedStrutTargets) {
                        const overloadedRoles = frameStress.memberSegments
                            .filter((seg) => seg.entityId === target.entityId && seg.utilizationPct > STRESS_TARGET_UTIL_PCT)
                            .map((seg) => seg.role ?? 'shaft');
                        if (overloadedRoles.length > 0 && overloadedRoles.every((role) => role === 'cone')) {
                            continue;
                        }
                        if (target.entityKind === 'trunk') capOverrides.set(target.entityId, MAX_CAPPED_EXCEPTION_DIA_MM);
                        else if (target.entityKind === 'branch') capOverrides.set(target.entityId, 1.5);
                        else if (target.entityKind === 'leaf') capOverrides.set(target.entityId, 1.45);
                    }
                    if (capOverrides.size > 0) {
                        console.log(LOG_PREFIX,
                            `Stress cap exception: ${capOverrides.size} capped shaft(s) take a bounded diameter step`);
                    }

                    // Closed-loop Tip & Tapered-Cone Reinforcement (85% target ceiling):
                    // Step A: upsize tip contact & cone-neck body diameter on overloaded
                    // tips and tapered cones. Step B: spawn 1-2 nearby flank load-sharing
                    // supports (<= 6 per pass) where utilization remains > 85%.
                    if (autoSettings.debugSkipAutoBracing !== true) {
                    const tipUtilByEntity = new Map<string, number>();
                    for (const tp of frameStress.tipPoints) {
                        if (tp.utilizationPct > STRESS_TARGET_UTIL_PCT) {
                            const prev = tipUtilByEntity.get(tp.entityId) ?? 0;
                            if (tp.utilizationPct > prev) tipUtilByEntity.set(tp.entityId, tp.utilizationPct);
                        }
                    }
                    const coneUtilByEntity = new Map<string, number>();
                    for (const seg of frameStress.memberSegments) {
                        if (seg.role === 'cone' && seg.utilizationPct > STRESS_TARGET_UTIL_PCT) {
                            const prev = coneUtilByEntity.get(seg.entityId) ?? 0;
                            if (seg.utilizationPct > prev) coneUtilByEntity.set(seg.entityId, seg.utilizationPct);
                        }
                    }
                    const tipConeHotspotIds = Array.from(new Set([...tipUtilByEntity.keys(), ...coneUtilByEntity.keys()]))
                        .sort((a, b) =>
                            Math.max(tipUtilByEntity.get(b) ?? 0, coneUtilByEntity.get(b) ?? 0)
                            - Math.max(tipUtilByEntity.get(a) ?? 0, coneUtilByEntity.get(a) ?? 0)
                            || a.localeCompare(b),
                        );

                    interface FlankSpawnTarget {
                        entityId: string;
                        pos: Vec3;
                        origin?: SupportOrigin;
                        targetCapMm: number;
                        peakUtilPct: number;
                        momentDirection?: { x: number; y: number };
                        momentBaselineDot?: number;
                        maxSpawns?: number;
                    }
                    const flankSpawnTargets: FlankSpawnTarget[] = [];

                    for (const eid of tipConeHotspotIds) {
                        const entity = draft.trunks[eid]
                            ?? draft.branches[eid]
                            ?? draft.leaves[eid]
                            ?? draft.stumps?.[eid];
                        const cone = entity?.contactCone;
                        if (!entity || !cone?.pos || !cone.profile) continue;
                        const autoOwned = isAutoGeneratedEntity(draft, eid);

                        const tipU = tipUtilByEntity.get(eid) ?? 0;
                        const coneU = coneUtilByEntity.get(eid) ?? 0;
                        const peakU = Math.max(tipU, coneU);
                        const isDiscrete = entity.origin === 'island' || entity.origin === 'reinforcement';
                        const maxTipCapMm = isDiscrete ? 0.45 : 0.50;
                        const freeWidthCapMm = cone.profile.maxContactDiameterMm ?? maxTipCapMm;
                        const targetCapMm = Math.min(freeWidthCapMm, maxTipCapMm);
                        const curTipDia = cone.profile.contactDiameterMm ?? activeBand.tipContactDiameterMm;
                        const curBodyDia = cone.profile.bodyDiameterMm ?? activeBand.shaftDiameterMm;

                        const scaleAllowed = autoSettings.modelScaleEnabled !== false;
                        const desiredTipDia = scaleAllowed
                            ? Math.min(
                                targetCapMm,
                                Math.max(curTipDia, Number((curTipDia * Math.sqrt(peakU / 78)).toFixed(2))),
                            )
                            : curTipDia;
                        const maxBodyCapMm = Math.min(cone.profile.maxBodyDiameterMm ?? 1.35, 1.35);
                        const desiredBodyDia = scaleAllowed
                            ? Math.min(
                                maxBodyCapMm,
                                Math.max(
                                    curBodyDia,
                                    Number((curBodyDia * Math.cbrt(peakU / 78)).toFixed(2)),
                                    Number((desiredTipDia * 2.0).toFixed(2)),
                                ),
                            )
                            : curBodyDia;

                        if (autoOwned
                            && (desiredTipDia > curTipDia + 0.005 || desiredBodyDia > curBodyDia + 0.005)) {
                            cone.profile.contactDiameterMm = desiredTipDia;
                            cone.profile.bodyDiameterMm = desiredBodyDia;
                            stressTipUpsizes++;
                            changedThisPass = true;
                        }

                        const areaGain = autoOwned ? (desiredTipDia / Math.max(0.1, curTipDia)) ** 2 : 1;
                        const estTipU = tipU / areaGain;
                        const estConeU = autoOwned
                            ? coneU / Math.max(areaGain, (desiredBodyDia / Math.max(0.2, curBodyDia)) ** 3)
                            : coneU;
                        if (estTipU > STRESS_TARGET_UTIL_PCT || estConeU > STRESS_TARGET_UTIL_PCT) {
                            flankSpawnTargets.push({
                                entityId: eid,
                                pos: { ...cone.pos },
                                origin: entity.origin,
                                targetCapMm,
                                peakUtilPct: Math.max(estTipU, estConeU),
                            });
                        }
                    }

                    if (resolvedMesh && !frameStress.peelMomentsBalanced) {
                        const momentTarget = selectMomentRepairTarget(
                            frameStress.tipPoints,
                            frameStress.worstPeelMomentResidualXNmm ?? 0,
                            frameStress.worstPeelMomentResidualYNmm ?? 0,
                            frameStress.worstPeelMomentResidualZMm,
                        );
                        if (momentTarget) {
                            const entity = draft.trunks[momentTarget.entityId]
                                ?? draft.branches[momentTarget.entityId]
                                ?? draft.leaves[momentTarget.entityId];
                            flankSpawnTargets.unshift({
                                entityId: momentTarget.entityId,
                                pos: momentTarget.pos,
                                origin: entity?.origin,
                                targetCapMm: Math.min(0.5, entity?.contactCone?.profile?.maxContactDiameterMm ?? 0.5),
                                peakUtilPct: frameStress.maxTipUtilizationPct,
                                momentDirection: momentTarget.direction,
                                momentBaselineDot: momentTarget.baselineDot,
                                maxSpawns: 1,
                            });
                        }
                    }

                    if (resolvedMesh && flankSpawnTargets.length > 0) {
                        perfMark('bracing:stress:flanks');
                        const MAX_FLANK_SPAWNS_PER_PASS = 6;
                        const MAX_FLANK_SPAWNS_PER_HOTSPOT = 2;
                        let spawnedThisPass = 0;
                        const existingTips: Vec3[] = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });

                        for (const target of flankSpawnTargets) {
                            if (spawnedThisPass >= MAX_FLANK_SPAWNS_PER_PASS) break;
                            const spawnTipDia = Math.min(target.targetCapMm, Math.max(activeBand.tipContactDiameterMm, 0.42));
                            const spawnBodyDia = Math.min(1.35, Math.max(activeBand.shaftDiameterMm, Number((spawnTipDia * 2.0).toFixed(2))));
                            const minSpacing = Math.max(0.85, 1.35 * spawnTipDia);
                            const minSpacingSq = minSpacing * minSpacing;

                            const ringCandidates: Array<{ pos: Vec3; minDistSq: number }> = [];
                            for (const radius of [1.2, 1.8, 2.3]) {
                                for (let k = 0; k < 12; k++) {
                                    const theta = (k * Math.PI * 2) / 12 + (pass * 0.25);
                                    const probe: Vec3 = {
                                        x: target.pos.x + Math.cos(theta) * radius,
                                        y: target.pos.y + Math.sin(theta) * radius,
                                        z: target.pos.z,
                                    };
                                    const res = resolveSurfaceNormal(probe, resolvedMesh);
                                    if (!res.hit) continue;
                                    const rawNz = res.rawNormal?.z ?? res.normal.z;
                                    if (rawNz > -0.15) continue;
                                    if (Math.abs(res.point.z - target.pos.z) > 2.5 || res.point.z < 0.4) continue;
                                    if (cavityTester && cavityTester.distanceToSurface(res.point, modelId) <= 0.15) continue;
                                    let minD2 = Infinity;
                                    for (const et of existingTips) {
                                        const d2 = (et.x - res.point.x) ** 2 + (et.y - res.point.y) ** 2 + (et.z - res.point.z) ** 2;
                                        if (d2 < minD2) minD2 = d2;
                                    }
                                    if (minD2 < minSpacingSq) continue;
                                    ringCandidates.push({
                                        pos: res.point,
                                        minDistSq: minD2,
                                    });
                                }
                            }
                            if (target.momentDirection) {
                                const dir = target.momentDirection;
                                ringCandidates.sort((a, b) =>
                                    (b.pos.x * dir.x + b.pos.y * dir.y) - (a.pos.x * dir.x + a.pos.y * dir.y)
                                    || b.minDistSq - a.minDistSq);
                            } else {
                                ringCandidates.sort((a, b) => b.minDistSq - a.minDistSq);
                            }

                            let spawnedForTarget = 0;
                            const maxSpawnsForTarget = target.maxSpawns ?? MAX_FLANK_SPAWNS_PER_HOTSPOT;
                            const hotspotOwnerTrunkId = owningTrunkId(draft, target.entityId);
                            for (const rc of ringCandidates) {
                                if (spawnedForTarget >= maxSpawnsForTarget || spawnedThisPass >= MAX_FLANK_SPAWNS_PER_PASS) break;
                                if (target.momentDirection && target.momentBaselineDot !== undefined
                                    && rc.pos.x * target.momentDirection.x + rc.pos.y * target.momentDirection.y
                                        <= target.momentBaselineDot + 0.05) {
                                    continue;
                                }
                                if (existingTips.some((et) =>
                                    (et.x - rc.pos.x) ** 2 + (et.y - rc.pos.y) ** 2 + (et.z - rc.pos.z) ** 2 < minSpacingSq,
                                )) {
                                    continue;
                                }
                                const rcNormal = resolveSurfaceNormal(rc.pos, resolvedMesh, synthesisOpts).normal;
                                if (isSupportBlockedContactPoint(modelId, resolvedMesh, rc.pos.x, rc.pos.y, rc.pos.z)) continue;

                                // 1. Try independent load-sharing Trunk
                                let placedFlank = false;
                                try {
                                    const straight = buildTrunkData({
                                        tipPos: rc.pos,
                                        tipNormal: rcNormal,
                                        modelId,
                                        mesh: resolvedMesh,
                                        overrides: {
                                            tipContactDiameterMm: spawnTipDia,
                                            tipBodyDiameterMm: spawnBodyDia,
                                            shaftDiameterMm: activeBand.shaftDiameterMm,
                                            rootsDiameterMm: activeBand.rootDiameterMm,
                                        },
                                        isPreview: false,
                                        ignoreGrid: !gridEnabled,
                                    });
                                    if (!straight.error && straight.root && straight.trunk) {
                                        const rootOk = !Object.values(draft.roots).some((r) =>
                                            r.modelId === modelId
                                            && Math.hypot(
                                                r.transform.pos.x - straight.root!.transform.pos.x,
                                                r.transform.pos.y - straight.root!.transform.pos.y,
                                            ) < 1.35,
                                        );
                                        const paths = rawCavityPaths(straight.trunk, straight.root.transform.pos);
                                        const clearMesh = !isHostShaftBlocked(straight.trunk, resolvedMesh);
                                        const clearCav = !cavityTester || !crossesCavityBoundary(paths, cavityTester, modelId);
                                        const trunkR = (straight.trunk.segments[0]?.diameter ?? activeBand.shaftDiameterMm) * 0.5;
                                        const clearSup = !paths.some((p) =>
                                            leafConeCrossesSupports(p.start, p.end, trunkR, trunkR, draft, null, { marginMm: 0 }),
                                        );
                                        if (rootOk && clearMesh && clearCav && clearSup) {
                                            const nextTrunk: Trunk = {
                                                ...straight.trunk,
                                                origin: target.origin ?? 'overhang',
                                                generatedBy: 'stressReinforce',
                                            };
                                            draft = draftAddPrimitive(draft, 'roots', straight.root);
                                            draft = draftAddEntity(draft, 'trunk', nextTrunk);
                                            stressTouchedEntityIds.add(nextTrunk.id);
                                            existingTips.push(rc.pos);
                                            placedFlank = true;
                                        }
                                    }
                                } catch {
                                    // Fall through to branch/bridge fallback.
                                }

                                // 2. Fallback: separate-host Branch or cavity bridge if plate-occluded
                                if (!placedFlank) {
                                    try {
                                        const fanPool = collectHostFanShaftPointsNear(
                                            draft,
                                            modelId,
                                            rc.pos,
                                            CAVITY_FAN_RADIUS_MM,
                                        );
                                        const altPool = hotspotOwnerTrunkId
                                            ? fanPool.filter((sp) => sp.hostId !== hotspotOwnerTrunkId)
                                            : fanPool;
                                        if (altPool.length > 0) {
                                            const fan = fanLeafToHost(
                                                rc.pos,
                                                modelId,
                                                altPool,
                                                gridHostIds,
                                                `stress-flank-${pass}-${spawnedThisPass}`,
                                                CAVITY_FAN_RADIUS_MM,
                                                CAVITY_FAN_RADIUS_MM,
                                                memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
                                                autoSettings.maxAttachmentsPerTrunk,
                                                draft,
                                                resolvedMesh,
                                                target.origin ?? 'overhang',
                                                'steepest',
                                                MAX_UNBRACED_BRANCH_SPAN_MM,
                                                undefined,
                                                autoSettings,
                                                spawnTipDia,
                                                undefined,
                                                { relaxedProtectedPacking: true, preResolvedNormal: rcNormal, skipSurfaceRaycast: true },
                                            );
                                            if (fan.ok && fan.entityId) {
                                                draft = fan.draft;
                                                const colKey = getSupportTypeDescriptor(fan.kind).location.key;
                                                const col = draft[colKey] as unknown as Record<string, { generatedBy?: string }> | undefined;
                                                if (col?.[fan.entityId]) col[fan.entityId].generatedBy = 'stressReinforce';
                                                stressTouchedEntityIds.add(fan.entityId);
                                                existingTips.push(rc.pos);
                                                placedFlank = true;
                                            }
                                        }
                                    } catch {
                                        // Fall through to bridge fallback.
                                    }
                                }

                                if (!placedFlank) {
                                    try {
                                        const bridge = buildCavityBridge(
                                            rc.pos,
                                            rcNormal,
                                            modelId,
                                            resolvedMesh,
                                            {
                                                shaftDiameterMm: activeBand.shaftDiameterMm,
                                                tipContactDiameterMm: spawnTipDia,
                                                origin: target.origin ?? 'overhang',
                                            },
                                        );
                                        if (bridge && !entityHasBlockedContact(modelId, resolvedMesh, bridge.kind, bridge.entity)) {
                                            (bridge.entity as { generatedBy?: string }).generatedBy = 'stressReinforce';
                                            draft = draftAddEntity(draft, bridge.kind, bridge.entity);
                                            stressTouchedEntityIds.add(bridge.entity.id);
                                            existingTips.push(rc.pos);
                                            placedFlank = true;
                                        }
                                    } catch {
                                        // Best-effort flank spawn.
                                    }
                                }

                                if (placedFlank) {
                                    spawnedForTarget++;
                                    spawnedThisPass++;
                                    stressFlankSpawns++;
                                    changedThisPass = true;
                                }
                            }
                        }
                        perfMeasure('bracing:stress:flanks', 'bracing:stress:flanks');
                    }
                    }

                    // Every action is applied from the same first solve: members
                    // that got a brace/promotion/kickstand are left to the
                    // verification solve, the rest take one thickening step up
                    // to the structure cap.
                    if (memberOverTarget && autoSettings.modelScaleEnabled !== false) {
                        const reinforced = reinforceOverloadedFrameMembers(
                            draft,
                            frameStress,
                            resolvedMesh ?? undefined,
                            modelId,
                            structurallyAddressed,
                            capOverrides,
                            memberReinforceThresholdPct,
                        );
                        if (reinforced.changed) {
                            draft = reinforced.snapshot;
                            reinforcedThisPass = reinforced.totalReinforced;
                            reinforcedTotal += reinforced.totalReinforced;
                            changedThisPass = true;
                        }
                    }

                    perfMeasure('bracing:stress:actions', 'bracing:stress:actions');
                    if (!changedThisPass) break;
                    supportGraph = buildSupportGraph(draft, modelId);
                    perfMark('bracing:stress:solve');
                    frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                        areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                        supportStrengthMpa,
                        memberStrengthMpa,
                        ...(plateContacts ? { plateContacts } : {}),
                        taperedConeStress: true,
                    });
                    perfMeasure('bracing:stress:solve', 'bracing:stress:solve');
                    console.log(LOG_PREFIX,
                        `Stress feedback pass ${pass + 1}: reinforced ${reinforcedThisPass} member(s), `
                        + `braced ${bracedThisPass} pair/member(s), buttressed ${kickstandsThisPass} trunk(s) → `
                        + `${frameStress.overloadedTips} tip(s) over, `
                        + `tip max ${frameStress.maxTipUtilizationPct.toFixed(0)}%, ${describeMemberEvaluation(frameStress)}, `
                        + `rocking ${frameStress.maxTipRockingMm.toFixed(3)}mm`);
                }
                if (reinforcedTotal > 0) {
                    frameStress = { ...frameStress, reinforcedCount: reinforcedTotal };
                }
                // Leaf promotions, flank spawns, and stress struts build cones after the
                // resize pass safeguarded them: re-run the edge safeguards.
                if (effective.edgeSafeguards && resolvedMesh && (stressLeafPromotions > 0 || stressTwigStruts > 0 || stressFlankSpawns > 0)) {
                    perfMark('bracing:stress:safeguards');
                    const safeguarded = applyEdgeSafeguardsToDraftCones(draft, modelId, resolvedMesh, effective, stressTouchedEntityIds);
                    perfMeasure('bracing:stress:safeguards', 'bracing:stress:safeguards');
                    if (safeguarded.draft !== draft) {
                        bumpDraftVersion(safeguarded.draft);
                        draft = safeguarded.draft;
                        const reinforcedCount = frameStress.reinforcedCount;
                        supportGraph = buildSupportGraph(draft, modelId);
                        if (supportGraph.rootCount > 0 && supportGraph.tipCount > 0) {
                            perfMark('bracing:stress:solve');
                            frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                                supportStrengthMpa,
                                memberStrengthMpa,
                                ...(plateContacts ? { plateContacts } : {}),
                                taperedConeStress: true,
                            });
                            perfMeasure('bracing:stress:solve', 'bracing:stress:solve');
                            if (reinforcedCount !== undefined) {
                                frameStress = { ...frameStress, reinforcedCount };
                            }
                        }
                    }
                    concaveFloorCount = (concaveFloorCount ?? 0) + safeguarded.concaveFloorCount;
                }
                if (
                    stressBracesAdded > 0
                    || stressLeafPromotions > 0
                    || stressKickstandsAdded > 0
                    || stressTwigStruts > 0
                    || stressTipUpsizes > 0
                    || stressFlankSpawns > 0
                ) {
                    console.log(LOG_PREFIX,
                        `Stress closed loop: ${stressBracesAdded} brace(s), `
                        + `${stressKickstandsAdded} kickstand buttress(es), `
                        + `${stressTwigStruts} model-coupled twig/stick(s), `
                        + `${stressLeafPromotions} leaf promotion(s), `
                        + `${stressTipUpsizes} tip/cone upsize(s), `
                        + `${stressFlankSpawns} flank spawn(s) applied`);
                }
                analytics.forestReport.frameStress = frameStress;
                // Solved-demand topple margin about the pose's worst edge: the
                // per-layer Stefan force at its own CoP, not the nominal
                // area-drag moment, with the frame's compliance as the rocking
                // check.
                const edgeNormal = poseStability?.worstEdgeNormal;
                if (resolvedMesh && poseStability?.worstEdgePoint && edgeNormal
                    && Math.hypot(edgeNormal.x, edgeNormal.y) > 1e-6) {
                    const localCentroid = geometryCentroidMm(resolvedMesh.geometry);
                    if (localCentroid) {
                        const worldCentroid = new THREE.Vector3(localCentroid.x, localCentroid.y, localCentroid.z)
                            .applyMatrix4(resolvedMesh.matrixWorld);
                        const placedTips = supportGraph.nodes
                            .filter((n) => n.kind === 'tip')
                            .map((n) => ({
                                pos: n.pos,
                                contactDiameterMm: n.tipContactDiameterMm ?? 0.28,
                            }));
                        const toppleRisk = evaluateToppleRisk({
                            profile: tractionProfile,
                            centroid: { x: worldCentroid.x, y: worldCentroid.y },
                            edge: { point: poseStability.worstEdgePoint, normal: edgeNormal },
                            bearingAreaMm2: poseStability.bearingAreaMm2,
                            bearingHull: poseStability.bearingHull,
                            contactDepthMm: poseStability.contactDepthMm,
                            frameRockingMm: frameStress.maxTipRockingMm,
                            placedTips,
                            supportStrengthMpa,
                        });
                        analytics.forestReport.toppleRisk = toppleRisk;
                        console.log(LOG_PREFIX,
                            `Topple risk: COM ${toppleRisk.comDepthMm.toFixed(2)}mm inside the worst edge · `
                            + `peel moment ${toppleRisk.peelMomentNmm.toFixed(1)}N·mm · `
                            + `lifts at ${(toppleRisk.requiredAdhesionMpa * 1000).toFixed(1)}kPa · `
                            + `rocking ${toppleRisk.complianceMm.toFixed(2)}mm · ${toppleRisk.outcome}`);
                    }
                }
                analytics.forestReport.printability = evaluatePrintability({
                    islands,
                    placementPolicy,
                    excludedIslandIds: draft.intentionallyUncoveredIslandIdsByModel?.[modelId],
                    snapshot: draft,
                    modelId,
                    areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                    profile: tractionProfile,
                    poseDragMomentMm3: poseStability?.dragMomentMm3,
                    toppleCoverageNeeded: analytics.forestReport.toppleRisk
                        ? toppleRiskNeedsCoverage(analytics.forestReport.toppleRisk)
                        : false,
                    frame: {
                        maxTipUtilizationPct: frameStress.maxTipUtilizationPct,
                        maxMemberUtilizationPct: frameStress.maxMemberUtilizationPct,
                        memberEvaluation: frameStress.memberEvaluation,
                        peelMomentsBalanced: frameStress.peelMomentsBalanced,
                    },
                });
                console.log(LOG_PREFIX,
                    `Frame stress (${frameStress.solverMode}): `
                    + `${frameStress.nodeCount} nodes · ${frameStress.memberCount} beams (${frameStress.braceCount} braces) · `
                    + `peak ${frameStress.peakLayerPeelForceN.toFixed(2)}N @ Z${frameStress.peakLayerZMm.toFixed(1)}mm · `
                    + `tip max ${frameStress.maxTipUtilizationPct.toFixed(0)}% (${frameStress.overloadedTips} over) · `
                    + `${describeMemberEvaluation(frameStress)} · `
                    + `max defl ${frameStress.maxTipDeflectionMm.toFixed(3)}mm · rocking ${frameStress.maxTipRockingMm.toFixed(3)}mm`
                    + ((frameStress.reinforcedCount ?? 0) > 0 ? ` · reinforced ${frameStress.reinforcedCount}` : ''));
            }
            perfMeasure('bracing:stress', 'bracing:stress');
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Frame stress analysis failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    timingEnd('bracing');
    reportPhase('Bracing supports', 1, 1);
    const timings = collectTimings(perfEndFrame());
    if (timings) {
        // The distance field's own counters: the router's probes are most of a
        // run, and this says how much of that was cached.
        if (resolvedMesh) {
            const sdf = getOrCreateSDFCache(resolvedMesh);
            timings.sdf = {
                cellReads: sdf.stats.cellReads,
                bvhQueries: sdf.stats.bvhQueries,
                cachedCells: sdf.size,
                store: sdf.store.kind,
            };
        }
        const router = getRouterStats();
        if (router.placements > 0) timings.router = router;
        timings.native = {
            ...getNativeRunDiagnostics(),
            columnMapHits: router.columnMapHits,
            columnMapMisses: router.columnMapMisses,
        };
        analytics.timings = timings;
    }
    logAutoPlaceTimings(timings);

    if (!effective.edgeSafeguards) {
        draft = stripStickThinWallCaps(draft, modelId);
    }

    analytics.normalSynthesisMetrics = computeNormalSynthesisMetrics(draft, modelId, {
        mode: effective.mode,
        leafCapOrbit: effective.leafCapOrbit,
        edgeSafeguards: effective.edgeSafeguards,
        ...(concaveFloorCount !== undefined ? { concaveFloorCount } : {}),
        consolidationLeafIds,
        consolidationCandidates: consolidationAttemptedHosts.size,
        consolidationConvertedLeaves,
        consolidationConvertedBranches,
        consolidationBlockedCount: consolidationBlockedHosts.size,
    });

    // Reconcile `placed` strictly from actual surviving run-created entities
    // so culled supports and Phase 5 additions stay accurate and pre-existing
    // `before` supports never pollute run totals.
    for (const descriptor of SUPPORT_STATE_TYPES) {
        if (!descriptor.isAutoPlaced) continue;
        const key = descriptor.location.key;
        const beforeColl = (before[key] ?? {}) as Record<string, unknown>;
        const finalColl = (draft[key] ?? {}) as Record<string, { modelId?: string }>;
        let netRunCount = 0;
        for (const [id, ent] of Object.entries(finalColl)) {
            if (id in beforeColl) continue;
            if (ent.modelId !== modelId) continue;
            netRunCount++;
        }
        placed[descriptor.id] = netRunCount;
    }

    // Persist which islands the run intentionally left uncovered (policy
    // suppressions, skipped micro noise, load-aware cull) so printability scores
    // the forest against the same population instead of flagging them.
    draft.intentionallyUncoveredIslandIdsByModel = {
        ...(draft.intentionallyUncoveredIslandIdsByModel ?? {}),
        [modelId]: Array.from(new Set<string>([...intentionallyUncoveredIds, ...skippedMicroIds])),
    };

    const result: AutoPlaceResult = {
        ...makeResult(placed, rejectedCount, changed, 'placed'),
        analytics,
    };

    console.log(LOG_PREFIX,
        `Placed ${SUPPORT_TYPES.map((d) => `${placed[d.id]} ${d.label.toLowerCase()}`).join(', ')}. ` +
        `${rejectedCount} rejected. ` +
        `Coverage: ${analytics.islandsCovered}/${analytics.islandsCovered + analytics.islandsUncovered} islands ` +
        `(${(analytics.areaCoverage * 100).toFixed(0)}%).`);

    return {
        before,
        support: draft,
        analytics,
        result,
    };
    }));
    } finally {
        if (placementSession) {
            destroyNativePlacementSession(placementSession);
            placementSession = null;
        }
    }
    });
}

/**
 * Targeted closure for detached islands reported by post-placement slice
 * verification on `Model ∪ Supports`. Mutates an owned draft of `plan.support`
 * while leaving `plan.before` intact so the whole run commits atomically.
 */
export interface ClosureTimingBreakdown {
    poolMs?: number;
    normalMs?: number;
    fanMs?: number;
    placeMs?: number;
    bridgeMs?: number;
}

export function collectResidualClosureConeQueries(
    residualIslands: ReadonlyArray<DetectedIsland>,
    mesh: THREE.Mesh,
    settingsOverride?: Partial<AutoSupportSettings>,
): Array<{
    tipPos: Vec3;
    tipNormal: Vec3;
    shaftDiameterMm: number;
    tipContactDiameterMm: number;
    tipLengthMm: number;
    tipPenetrationMm: number;
    manual: false;
}> {
    if (residualIslands.length === 0) return [];
    mesh.updateMatrixWorld();
    const definedOverrides = settingsOverride
        ? Object.fromEntries(Object.entries(settingsOverride).filter(([, v]) => v !== undefined))
        : {};
    const appSettings = getSettings();
    const autoSettings: AutoSupportSettings = normalizeAutoSupportSettings({
        ...(appSettings.autoSupport ?? {}),
        ...definedOverrides,
    });
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: appSettings.devToolsEnabled,
        leafRimSlackDeg: appSettings.devTools?.leafRimSlackDeg,
    });
    const band = activeSizingBand(autoSettings);
    const synthesisOpts = buildPlacementNormalSynthesisOptions(
        effective.mode,
        band.tipContactDiameterMm,
    );
    const tipDiamForClosure = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, smallIslandTipDiameterMm());
    const extraBodyDia = appSettings.tip.bodyDiameterMm > band.shaftDiameterMm + 1e-6
        ? appSettings.tip.bodyDiameterMm
        : null;
    const queries: Array<{
        tipPos: Vec3;
        tipNormal: Vec3;
        shaftDiameterMm: number;
        tipContactDiameterMm: number;
        tipLengthMm: number;
        tipPenetrationMm: number;
        manual: false;
    }> = [];
    for (const island of residualIslands) {
        if (island.interior || island.grounded) continue;
        const resolved = resolveSurfaceNormal(island.contact, mesh, synthesisOpts);
        const keepDiscreteAnchor = resolved.hit
            && (
                Math.hypot(resolved.point.x - island.contact.x, resolved.point.y - island.contact.y) > 0.22
                || Math.abs(resolved.point.z - island.contact.z) > 0.10
            );
        const primaryPos: Vec3 = keepDiscreteAnchor
            ? { x: island.contact.x, y: island.contact.y, z: island.contact.z }
            : resolved.point;
        const tipNormal = resolved.normal;
        queries.push({
            tipPos: primaryPos,
            tipNormal,
            shaftDiameterMm: band.shaftDiameterMm,
            tipContactDiameterMm: tipDiamForClosure,
            tipLengthMm: band.tipLengthMm,
            tipPenetrationMm: band.tipPenetrationMm,
            manual: false,
        });
        if (extraBodyDia !== null) {
            queries.push({
                tipPos: primaryPos,
                tipNormal,
                shaftDiameterMm: extraBodyDia,
                tipContactDiameterMm: tipDiamForClosure,
                tipLengthMm: band.tipLengthMm,
                tipPenetrationMm: band.tipPenetrationMm,
                manual: false,
            });
        }
    }
    return queries;
}

export function closeResidualSliceIslands(
    plan: AutoSupportPlan,
    residualIslands: DetectedIsland[],
    modelId: string,
    mesh: THREE.Mesh,
    settingsOverride?: Partial<AutoSupportSettings>,
    timing?: ClosureTimingBreakdown,
): { plan: AutoSupportPlan; placed: number; unresolved: DetectedIsland[] } {
    const addTiming = (key: keyof ClosureTimingBreakdown, startedAt: number) => {
        if (!timing) return;
        timing[key] = (timing[key] ?? 0) + (performance.now() - startedAt);
    };
    if (residualIslands.length === 0) {
        return { plan, placed: 0, unresolved: [] };
    }

    mesh.updateMatrixWorld();
    const definedOverrides = settingsOverride
        ? Object.fromEntries(Object.entries(settingsOverride).filter(([, v]) => v !== undefined))
        : {};
    const appSettings = getSettings();
    const autoSettings: AutoSupportSettings = normalizeAutoSupportSettings({
        ...(appSettings.autoSupport ?? {}),
        ...definedOverrides,
    });
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: appSettings.devToolsEnabled,
        leafRimSlackDeg: appSettings.devTools?.leafRimSlackDeg,
    });
    const band = activeSizingBand(autoSettings);
    const synthesisOpts = buildPlacementNormalSynthesisOptions(
        effective.mode,
        band.tipContactDiameterMm,
    );
    const synthesisMaxAngleDeg = Math.min(
        autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
        memberMaxAngleFromVerticalDeg(false),
    );

    let draft: SupportState = createOwnedDraft(plan.support);
    const placedCounts = { ...plan.result.placed };
    let placedHere = 0;
    const unresolved: DetectedIsland[] = [];
    const gridHostIds = new Set<string>();
    const preResolvedClosure = new WeakSet<CandidatePoint>();

    const tryAttachPoint = (
        island: DetectedIsland,
        tipPos: Vec3,
        tipNormal: Vec3,
        tipDiameterMm: number,
        suffix: string,
        resolvedHit: boolean,
    ): boolean => {
        const poolStartedAt = performance.now();
        const localFanPool = collectHostFanShaftPointsNear(draft, modelId, tipPos, CAVITY_FAN_RADIUS_MM);
        addTiming('poolMs', poolStartedAt);
        if (localFanPool.length > 0) {
            const fanStartedAt = performance.now();
            const fan = fanLeafToHost(
                tipPos,
                modelId,
                localFanPool,
                gridHostIds,
                `slice-close-${island.id}${suffix}`,
                CAVITY_FAN_RADIUS_MM,
                CAVITY_FAN_RADIUS_MM,
                synthesisMaxAngleDeg,
                autoSettings.maxAttachmentsPerTrunk,
                draft,
                mesh,
                'island',
                'steepest',
                MAX_UNBRACED_BRANCH_SPAN_MM,
                undefined,
                autoSettings,
                tipDiameterMm,
                undefined,
                {
                    preResolvedTip: true,
                    preResolvedNormal: tipNormal,
                    skipSurfaceRaycast: resolvedHit,
                },
            );
            addTiming('fanMs', fanStartedAt);
            if (fan.ok) {
                draft = fan.draft;
                placedCounts[fan.kind]++;
                placedHere++;
                return true;
            }
        }

        const candidate: CandidatePoint = {
            ...candidateFromIsland(island),
            id: `slice-${island.id}${suffix}`,
            modelId,
            source: 'voxel',
            isStart: true,
            tipPos,
            tipNormal,
            tipDiameterMm,
        };
        if (resolvedHit) {
            preResolvedClosure.add(candidate);
        }
        const placeStartedAt = performance.now();
        const closurePrecheck: {
            skipFanIfMaxAngleAtMost?: number;
            bridgeAttempted?: { shaftMm: number; tipMm: number; failed: boolean };
        } = localFanPool.length > 0 ? { skipFanIfMaxAngleAtMost: synthesisMaxAngleDeg } : {};
        const placedCandidate = placeOneCandidate(
            candidate,
            draft,
            autoSettings,
            gridHostIds,
            mesh,
            undefined,
            true,
            preResolvedClosure,
            false,
            undefined,
            synthesisOpts,
            undefined,
            localFanPool,
            closurePrecheck,
        );
        addTiming('placeMs', placeStartedAt);
        if (placedCandidate.kind !== 'reject') {
            draft = placedCandidate.draft;
            placedCounts[placedCandidate.kind]++;
            placedHere++;
            return true;
        }

        const bridgeAttempt = closurePrecheck.bridgeAttempted;
        if (
            bridgeAttempt?.failed
            && bridgeAttempt.shaftMm === band.shaftDiameterMm
            && bridgeAttempt.tipMm === tipDiameterMm
        ) {
            return false;
        }

        const bridgeStartedAt = performance.now();
        const bridge = buildCavityBridge(tipPos, tipNormal, modelId, mesh, {
            shaftDiameterMm: band.shaftDiameterMm,
            tipContactDiameterMm: tipDiameterMm,
        });
        addTiming('bridgeMs', bridgeStartedAt);
        if (bridge && !entityHasBlockedContact(modelId, mesh, bridge.kind, bridge.entity)) {
            if (
                bridge.kind === 'stick'
                && trunkContactConeRejectionMessage((bridge.entity as Stick).contactConeA, `slice-${island.id}${suffix}`)
            ) {
                return false;
            }
            draft = draftAddEntity(draft, bridge.kind, bridge.entity);
            placedCounts[bridge.kind]++;
            placedHere++;
            return true;
        }
        return false;
    };

    const microOffsets: ReadonlyArray<readonly [number, number]> = [
        [0.08, 0],
        [-0.08, 0],
        [0, 0.08],
        [0, -0.08],
    ];

    const tipDiamForClosure = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, smallIslandTipDiameterMm());
    const resolvedClosures: Array<{
        island: DetectedIsland;
        resolved: ReturnType<typeof resolveSurfaceNormal>;
        keepDiscreteAnchor: boolean;
        primaryPos: Vec3;
    }> = [];
    for (const island of residualIslands) {
        if (island.interior || island.grounded) continue;
        const normalStartedAt = performance.now();
        const resolved = resolveSurfaceNormal(island.contact, mesh, synthesisOpts);
        addTiming('normalMs', normalStartedAt);
        const keepDiscreteAnchor = resolved.hit
            && (
                Math.hypot(resolved.point.x - island.contact.x, resolved.point.y - island.contact.y) > 0.22
                || Math.abs(resolved.point.z - island.contact.z) > 0.10
            );
        const primaryPos: Vec3 = keepDiscreteAnchor
            ? { x: island.contact.x, y: island.contact.y, z: island.contact.z }
            : resolved.point;
        resolvedClosures.push({ island, resolved, keepDiscreteAnchor, primaryPos });
    }
    if (resolvedClosures.length >= 4) {
        const fanStartedAt = performance.now();
        prefetchBranchConesForTips(
            mesh,
            autoSettings,
            resolvedClosures.map((c) => ({
                tipPos: c.primaryPos,
                tipNormal: c.resolved.normal,
                tipDiameterMm: tipDiamForClosure,
            })),
            { hostDiametersMm: hostShaftDiametersFor(draft) },
        );
        addTiming('fanMs', fanStartedAt);
    }

    for (const { island, resolved, keepDiscreteAnchor, primaryPos } of resolvedClosures) {
        const tipDiam = tipDiamForClosure;

        if (tryAttachPoint(island, primaryPos, resolved.normal, tipDiam, '', resolved.hit && !keepDiscreteAnchor)) {
            continue;
        }

        let rescued = false;
        for (let i = 0; i < microOffsets.length; i++) {
            const [ox, oy] = microOffsets[i];
            const probeStartedAt = performance.now();
            const probed = resolveSurfaceNormal(
                { x: island.contact.x + ox, y: island.contact.y + oy, z: island.contact.z },
                mesh,
                synthesisOpts,
            );
            addTiming('normalMs', probeStartedAt);
            if (!probed.hit) continue;
            if (Math.hypot(probed.point.x - island.contact.x, probed.point.y - island.contact.y) > 0.22) continue;
            if (Math.abs(probed.point.z - island.contact.z) > 0.08) continue;
            if (tryAttachPoint(island, probed.point, probed.normal, tipDiam, `-m${i}`, true)) {
                rescued = true;
                break;
            }
        }
        if (!rescued) {
            unresolved.push(island);
        }
    }

    if (placedHere === 0) {
        return { plan, placed: 0, unresolved };
    }

    const staleAnalytics = plan.analytics.forestReport
        ? {
            ...plan.analytics,
            forestReport: { ...plan.analytics.forestReport, staleAfterSliceClosure: true },
        }
        : plan.analytics;
    const staleResultAnalytics = plan.result.analytics?.forestReport
        ? {
            ...plan.result.analytics,
            forestReport: { ...plan.result.analytics.forestReport, staleAfterSliceClosure: true },
        }
        : plan.result.analytics;

    return {
        plan: {
            ...plan,
            support: draft,
            analytics: staleAnalytics,
            result: {
                ...plan.result,
                placed: placedCounts,
                changed: plan.result.changed || placedHere > 0,
                ...(staleResultAnalytics ? { analytics: staleResultAnalytics } : {}),
            },
        },
        placed: placedHere,
        unresolved,
    };
}

/** Result for a plan discarded because the support state changed before commit. */
export function staleAutoPlaceResult(): AutoPlaceResult {
    return makeResult(emptyPlacedCounts(), 0, false, 'stale');
}

export function cancelledAutoPlaceResult(): AutoPlaceResult {
    return makeResult(emptyPlacedCounts(), 0, false, 'cancelled');
}

/**
 * Commit a computed plan: one store write and one history entry (supports +
 * braces + kickstands together). Split out so the worker path commits exactly
 * what the in-process path does, and so a `null` plan (auto-support disabled)
 * reports the same result either way.
 */
export function commitAutoPlacePlan(plan: AutoSupportPlan | null, beforeOverride?: SupportState): AutoPlaceResult {
    if (!plan) {
        return makeResult(emptyPlacedCounts(), 0, false, 'disabled');
    }

    if (plan.result.changed) {
        const sealedAfter = sealOwnedDraft(plan.support);
        const beforeRaw = beforeOverride ?? plan.before;
        const sealedBefore = beforeRaw === sealedAfter ? cloneSupportState(beforeRaw) : sealOwnedDraft(beforeRaw);

        // plan.support carries the kickstands now, so one write restores everything.
        setSnapshot(sealedAfter);
        try {
            pushSupportHistory(
                {
                    type: SUPPORT_AUTO_PLACE,
                    payload: {
                        before: sealedBefore,
                        after: sealedAfter,
                    },
                },
                { payloadOwned: true },
            );
            console.log(LOG_PREFIX, 'History entry pushed — undo available.');
        } catch (e) {
            console.warn(LOG_PREFIX,
                `History push failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    return plan.result;
}

export function runAutoPlace(
    islands: DetectedIsland[],
    modelId: string,
    settingsOverride?: Partial<AutoSupportSettings>,
    cavityMesh?: THREE.Mesh,
    beforeOverride?: SupportState,
    layerHeightMm?: number,
    resinTensileMpa?: number,
    subVolumeBranches?: SubVolumeBranch[],
): AutoPlaceResult {
    return commitAutoPlacePlan(
        computeAutoSupportPlan(islands, modelId, settingsOverride, undefined, undefined, undefined, cavityMesh, layerHeightMm, resinTensileMpa, subVolumeBranches),
        beforeOverride,
    );
}
