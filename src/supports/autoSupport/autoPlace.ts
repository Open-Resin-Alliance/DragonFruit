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
    parseKnotHostId,
    parsePrefixedSegmentId,
} from '../supportTypeRegistry';
import type { SupportCollectionKey, ShaftHostedMemberType, ShaftHostedMemberTypeId } from '../supportTypeRegistry';
import type { SupportTypeId } from '../supportTypeRegistry';
import { cellKey, footprintBounds, footprintX, footprintY, footprintZ, type VoxelFootprint } from '@/volumeAnalysis/Islands/voxelFootprint';
import { JOINT_DIAMETER_OFFSET_MM, memberShaftDiameterMm } from '../constants';
import { resolveSegmentEndpoints } from '../SupportPrimitives/Knot/segmentEndpoints';
import * as THREE from 'three';
import { quantizeToScale } from '@/utils/math';

/**
 * Extract closed 2D pixel-boundary contour loops from a VoxelFootprint's XY mask.
 * Outer boundaries have CCW winding (`area2 > 0`); internal holes have CW winding (`area2 < 0`).
 */
function extractBoundaryLoops(voxels: VoxelFootprint): Array<Array<[number, number]>> {
    if (voxels.count === 0) return [];
    const px = voxels.pxMm ?? 0.25;
    const invPx = 1 / px;
    const occupied = new Set<number>();
    const cellCoords: Array<[number, number]> = [];
    for (let i = 0; i < voxels.count; i++) {
        const cx = Math.round(footprintX(voxels, i) * invPx);
        const cy = Math.round(footprintY(voxels, i) * invPx);
        const key = cellKey(cx, cy);
        if (!occupied.has(key)) {
            occupied.add(key);
            cellCoords.push([cx, cy]);
        }
    }

    const outEdges = new Map<number, number[]>();
    const addEdge = (x0: number, y0: number, x1: number, y1: number): void => {
        const k0 = cellKey(x0, y0);
        const k1 = cellKey(x1, y1);
        let list = outEdges.get(k0);
        if (!list) {
            list = [];
            outEdges.set(k0, list);
        }
        list.push(k1);
    };

    for (let i = 0; i < cellCoords.length; i++) {
        const [cx, cy] = cellCoords[i]!;
        if (!occupied.has(cellKey(cx, cy - 1))) addEdge(cx, cy, cx + 1, cy);
        if (!occupied.has(cellKey(cx + 1, cy))) addEdge(cx + 1, cy, cx + 1, cy + 1);
        if (!occupied.has(cellKey(cx, cy + 1))) addEdge(cx + 1, cy + 1, cx, cy + 1);
        if (!occupied.has(cellKey(cx - 1, cy))) addEdge(cx, cy + 1, cx, cy);
    }

    const decodeKey = (k: number): [number, number] => {
        const gx = Math.floor(k / 65536) - 32768;
        const gy = (k % 65536) - 32768;
        return [gx * px, gy * px];
    };

    const loops: Array<Array<[number, number]>> = [];
    for (const [startKey, startTargets] of outEdges) {
        while (startTargets.length > 0) {
            const loop: Array<[number, number]> = [decodeKey(startKey)];
            let cur = startTargets.pop()!;
            let guard = 0;
            const maxSteps = cellCoords.length * 4 + 4;
            while (cur !== startKey && guard < maxSteps) {
                loop.push(decodeKey(cur));
                const nextList = outEdges.get(cur);
                if (!nextList || nextList.length === 0) break;
                cur = nextList.pop()!;
                guard++;
            }
            if (cur === startKey && loop.length >= 3) {
                loops.push(loop);
            }
        }
    }
    return loops;
}

function macroSmoothedLoopPerimeter2D(loop: Array<[number, number]>, sRing: number): number {
    const n = loop.length;
    if (n < 3) return 0;
    const cum = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % n]!;
        cum[i + 1] = cum[i]! + Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    const totalPerim = cum[n]!;
    if (totalPerim <= 1e-6) return 0;

    const baseHalfW = Math.max(1.5, 0.65 * sRing);
    const halfW = Math.max(0.75, Math.min(baseHalfW, totalPerim / 16, 3.5));
    if (n < 4 || totalPerim < 2 * halfW) return totalPerim;

    const interpAt = (sTarget: number): [number, number] => {
        let lo = 0;
        let hi = n - 1;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (cum[mid + 1]! < sTarget) lo = mid + 1;
            else hi = mid;
        }
        const s0 = cum[lo]!;
        const span = cum[lo + 1]! - s0;
        const frac = span > 1e-12 ? Math.min(1, Math.max(0, (sTarget - s0) / span)) : 0;
        const a = loop[lo]!;
        const b = loop[(lo + 1) % n]!;
        return [a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac];
    };

    let smoothPerim = 0;
    for (let i = 0; i < n; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % n]!;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const edgeLen = cum[i + 1]! - cum[i]!;
        if (edgeLen <= 1e-9) continue;
        const sMid = 0.5 * (cum[i]! + cum[i + 1]!);
        const sMinus = ((sMid - halfW) % totalPerim + totalPerim) % totalPerim;
        const sPlus = ((sMid + halfW) % totalPerim + totalPerim) % totalPerim;
        const pMinus = interpAt(sMinus);
        const pPlus = interpAt(sPlus);
        const cx = pPlus[0] - pMinus[0];
        const cy = pPlus[1] - pMinus[1];
        const chordLen = Math.hypot(cx, cy);
        if (chordLen > 1e-6) {
            smoothPerim += Math.max(0, (dx * cx + dy * cy) / chordLen);
        } else {
            smoothPerim += edgeLen;
        }
    }
    return smoothPerim;
}

/**
 * Slope-safe XY-shadow base contact count for shallow overhang regions (`<= 35°`).
 * Decouples Pass-B/C de-densification floors from corrugated/noisy `nBase` inflation
 * while returning `undefined` for steep flats, interiors, and `> 35°` slopes.
 */
export function computeSlopeSafeShadowBaseCount(
    isl: DetectedIsland,
    autoSettings: AutoSupportSettings,
    resolvedMinZ: number,
    resolvedWindowMm: number,
): number | undefined {
    const absNz = Math.min(1, Math.abs(isl.surfaceNormal?.z ?? -1));
    const thetaMacroDeg = (Math.acos(absNz) * 180) / Math.PI;
    if (
        isl.source !== 'overhang'
        || isl.steepFlat
        || isl.interior
        || thetaMacroDeg > 35
        || (isl.overhangAngleDeg ?? 0) > 35
        || !isl.contactVoxels
        || isl.contactVoxels.count < 16
    ) {
        return undefined;
    }

    let sEff = computeRegionSpacing(isl, autoSettings);
    const nearPlateFlat = (isl.contact.z - resolvedMinZ) <= resolvedWindowMm
        && ((isl.maxZ ?? isl.contact.z) - resolvedMinZ) <= resolvedWindowMm * 1.5;
    const isCompactNearPlate = nearPlateFlat && (isl.areaMm2 ?? 0) <= 64;
    if (isCompactNearPlate) {
        sEff = Math.max(1.8, Math.min(sEff * 0.9, 2.4));
    }
    const sRing = Math.max(1.5, sEff * 0.85);
    const cosThetaEff = Math.max(
        0.50,
        Math.min(absNz, Math.cos(((isl.overhangAngleDeg ?? 0) * Math.PI) / 180)),
    );

    const voxels = isl.contactVoxels;
    const pxMm = voxels.pxMm ?? 0.25;
    const loops = extractBoundaryLoops(voxels);
    let pOuterSmooth = 0;
    for (const loop of loops) {
        let area2 = 0;
        for (let i = 0; i < loop.length; i++) {
            const a = loop[i]!;
            const b = loop[(i + 1) % loop.length]!;
            area2 += a[0] * b[1] - b[0] * a[1];
        }
        if (area2 <= 0) continue;
        pOuterSmooth += macroSmoothedLoopPerimeter2D(loop, sRing);
    }
    if (pOuterSmooth <= 1e-6) {
        const invPx = 1 / pxMm;
        const occ = new Set<number>();
        for (let i = 0; i < voxels.count; i++) {
            occ.add(cellKey(Math.round(footprintX(voxels, i) * invPx), Math.round(footprintY(voxels, i) * invPx)));
        }
        let boundaryVoxels = 0;
        for (let i = 0; i < voxels.count; i++) {
            const cx = Math.round(footprintX(voxels, i) * invPx);
            const cy = Math.round(footprintY(voxels, i) * invPx);
            if (
                !occ.has(cellKey(cx + 1, cy))
                || !occ.has(cellKey(cx - 1, cy))
                || !occ.has(cellKey(cx, cy + 1))
                || !occ.has(cellKey(cx, cy - 1))
            ) {
                boundaryVoxels++;
            }
        }
        pOuterSmooth = boundaryVoxels * pxMm;
    }

    const eroded = erodeFootprint(voxels);
    const aErodedXy = eroded.count * pxMm * pxMm;
    const nShadow = Math.ceil(
        pOuterSmooth / sRing + (aErodedXy / cosThetaEff) / (0.8660254 * sEff * sEff),
    );
    return Number.isFinite(nShadow) && nShadow > 0 ? nShadow : undefined;
}

/**
 * Diagnostics to 2dp. NOT interchangeable with `round(v, 2)`: that rounds the
 * decimal representation, and the two disagree on exact halfway values.
 */
const round2Mm = (v: number): number => quantizeToScale(v, 100);
import type { ContactCone, LeafCapAnchor } from '../SupportPrimitives/ContactCone/types';
import type { AttachmentKind, CandidatePoint, AutoPlaceResult, AutoPlaceStatus, AutoPlaceAnalytics, PlacementNormalRegime, PlacementNormalSynthesisMode, RejectReason, AutoSupportPlan, PlacementDiagnostics, FanLeafRefusal, ForestLedgerEntry, ForestReport, ForestTree, OrphanInfo, PlacementOutcomeKind } from './types';
import { isLedgerKind } from './types';
import { computeNormalSynthesisMetrics } from './normalSynthesisTelemetry';
import type { Branch, ContactDisk, Knot, Leaf, Roots, Segment, Stick, Stump, SupportEntity, SupportOrigin, SupportState, Trunk, Twig, Vec3 } from '../types';
import type { AutoSupportSettings, SizingPreset } from './settings';
import type { AutoPlaceTimings } from './types';
import {
    isMinimaFamilyIsland,
    isPolicyProtectedIsland,
    normalizeAutoSupportSettings,
    resolveEffectiveAutoNormalSynthesis,
    resolveIslandPlacementPolicy,
    selectIslandsForPlacement,
    AUTO_SUPPORT_CONSTRAINTS,
    MIN_CONTACT_TIP_DIAMETER_MM,
    type ResolvedIslandPlacementPolicy,
} from './settings';
import { activeSizingBand, applySizingOverridesToSettings, estimateHostCount, TIP_CONTACT_MIN_SHAFT_RATIO } from './parameterSizing';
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
import { applyContactTipCaps } from './contactTipCap';
import { baseOverhangWindowMm, buildPlacementNormalSynthesisOptions, computeRegionSpacing, erodeFootprint, generateGridCandidates, meshWorldZBounds, shouldUseDensityGrid, steepFlatAnchorBandTop } from './gridPlacement';
import { computeStabilizationAnchors } from './stabilization';
import { computeMinimaReinforcementPoints } from './minimaReinforcement';
import { autoPlaceProgress, type AutoPlaceProgress } from './autoPlaceProgress';
import {
    isSlenderPart,
    measurePoseStability,
    needsToppleCoverage,
    posedPositions,
    STEEP_FLAT_ANCHOR_MIN_AREA_MM2,
    steepFlatNeedsCoverage,
    plateContactsFromStability,
} from './poseStability';
import { getRaftSettingsForModel } from '../Rafts/Crenelated/RaftState';
import { perfEndFrame, perfMark, perfMeasure, type PerfFrame } from '../PlacementLogic/Pathfinding/pathfindingPerf';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { getRouterStats, resetRouterStats } from '../PlacementLogicV3/SmartPlacementV3';
import {
    MAX_GAP_FILL_PASSES,
    TipIndex,
    buildGapFillCandidates,
    collectSupportTips,
    computeRegionCoverage,
    coverageRadiusForRegion,
    hasSolidSurfaceBridge,
    TIP_COVERAGE_RADIUS_MM,
    withSolidSurfaceBridgeCache,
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
    startFootprintAreaMm2,
    startRecipeForArea,
} from './startIslands';
import {
    PlacedTipSpatialIndex,
    canSupersedeOverhangLeaf,
    hasEntityDependentsOrBraces,
    isKnotReferenced,
    registerEntityTips,
    removeLeafAndUnusedKnot,
    seedTipIndexFromSupportState,
    unregisterEntityTips,
    type PlacedTipEntry,
} from './placedTipSpatialIndex';
import {
    collectContinuousAndKnottedCandidates,
    computeLeafNearMissCrossingPenaltyMm,
    isKnotReferencedInDraft,
    leafConeCrossesSupports,
    rehostLongLeavesToCloserHosts,
    resolveCrossOrphansUncapped,
    syncTaperPathIndexIncremental,
} from './leafConsolidation';
import type { ModelSizingContext } from './parameterSizing';
import { getScopedTipConeOverrides, getSettings, withScopedTipConePolicy } from '../Settings/state';
import { decodeSupportSettingsHex, encodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import { memberDepartureAngleFromVerticalDeg } from '../PlacementLogic/smartPlacementSearchUtils';

/**
 * Steepest lean from vertical a contact's rendered cone may take. Past this the
 * cone lies within 15° of flat: it pushes the model sideways rather than holding
 * it up, and it reads as a near-horizontal whisker off the model.
 */
import {
    clampConeAxisDeviationFromSurfaceNormal,
    coneKeepsContactHighest,
    isRenderedConeSideWall,
    isSideWallContact,
    maxConeBodyDiameterForContact,
    MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG,
    MAX_SIDE_WALL_CONTACT_LEAN_DEG,
    renderedConeLeanFromVerticalDeg,
    resolveConeAxisPolicy,
} from '../PlacementLogic/ConeAxisPolicy';
import { DEFAULT_GRID_MIN_BRANCH_ANGLE_DEG } from '../Settings/defaults';
import { cloneSupportState, getSnapshot, setSnapshot } from '../state';
import { createOwnedDraft, draftAddEntity, draftAddPrimitive, draftCommitSupport, draftRemoveEntity, draftRemovePrimitive, draftVersion, bumpDraftVersion, isOwnedDraft, sealOwnedDraft } from './supportDraft';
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
import {
    recomputeContactConeForMovedDisk,
    type RecomputeContactConeOptions,
} from '../SupportPrimitives/ContactDisk/ContactDiskInteraction';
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
    analyzeUngroundedComponentColumns,
    isCavityBakedInMesh,
    optimizeContactsByTraction,
    type ColumnBasePadInfo,
    type RepresentativeLayerProfile,
    type TractionOptimizationStats,
} from './tractionOptimization';
import {
    computeRegionDensityBudget,
    computeZNorm,
    type RegionDensityBudget,
    type ZRange,
} from './zDensityBudget';
import {
    buildSupportGraph,
    computeCuredDeadWeightN,
    computeLayerPeelForceAndCop,
    REINFORCE_JOINT_OFFSET_MM,
    reinforceOverloadedFrameMembers,
    reinforcementDiameterCapMm,
    resolveLeafHostShaftDiameter,
    solveSupportFrameStress,
} from './supportGraphStress';
import {
    buildForceBudgetMaxZBySurfaceId,
    computeCausalComponentDeficits,
    computeForceBudgetFromGraph,
    computeForceBudgetPassCap,
    computeForceBudgetRegionHeadroom,
    collectForceBudgetSurfaces,
    FORCE_BUDGET_MAX_LAYERS,
    forceBudgetSurfaceTier,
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
import { planStressActions } from './stressActions';
import { getCachedRepresentativeLayers } from './frameStressState';
import { createCavityTester, crossesCavityBoundary, type CavityTester } from '../interiorSupportGeometry';
import { closestSurfaceNormal } from './closestSurfaceNormal';
import { computeForestDiameterProfile, memberDiameterOf } from '../SupportTypes/Trunk/TrunkReplacement/maxConnectedDiameter';
import { buildBranchData } from '../SupportTypes/Branch/branchBuilder';
import type { BranchBuildInput, BranchBuildResult } from '../SupportTypes/Branch/branchBuilder';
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
import { contactConeTipIgnoreMm, getOrCreateCollisionSdf, isShaftBlocked } from '../PlacementLogic/CollisionAvoidance';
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
function computeMeshVolumeMm3(mesh: THREE.Mesh): number {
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
    return Math.abs(vol) * Math.abs(mesh.matrixWorld.determinant());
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

function resolveSurfaceNormal(
    tipPos: CandidatePoint['tipPos'],
    mesh: THREE.Mesh | undefined,
    synthesisOptions?: PlacementNormalSynthesisOptions,
    capOptions?: { extractCap?: boolean; leafRimSlackDeg?: number; anchorAtRadiusZero?: boolean },
): { point: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; rawNormal?: { x: number; y: number; z: number }; synthesisRegime?: PlacementNormalRegime; hit: boolean; capAnchor?: LeafCapAnchor } {
    if (!mesh) {
        return { point: tipPos, normal: { x: 0, y: 0, z: -1 }, hit: false };
    }

    const anchorAtRadiusZero = capOptions?.anchorAtRadiusZero === true;
    const raycaster = new THREE.Raycaster();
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
                    raycaster.set(
                        new THREE.Vector3(
                            tipPos.x + Math.cos(angle) * radiusMm,
                            tipPos.y + Math.sin(angle) * radiusMm,
                            seedZ,
                        ),
                        new THREE.Vector3(0, 0, directionZ),
                    );
                    let bestHit: THREE.Intersection | null = null;
                    let bestDz = Infinity;
                    let bestNz = directionZ === 1 ? Infinity : -Infinity;
                    for (const h of raycaster.intersectObject(mesh, false)) {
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
                const tipWorld = new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z);
                const localTip = tipWorld.clone().applyMatrix4(new THREE.Matrix4().copy(mesh.matrixWorld).invert());
                const cpHit = bvh.closestPointToPoint(localTip, { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 });
                if (cpHit && cpHit.point.clone().applyMatrix4(mesh.matrixWorld).distanceTo(tipWorld) <= 0.035) {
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
            const invMat = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
            const e = invMat.elements;
            const invScaleBound = Math.hypot(e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]);
            if (Number.isFinite(invScaleBound) && invScaleBound > 0) {
                const tipWorld = new THREE.Vector3(tipPos.x, tipPos.y, tipPos.z);
                const localTip = tipWorld.clone().applyMatrix4(invMat);
                const cpHit = cpBvh.closestPointToPoint(
                    localTip,
                    { point: new THREE.Vector3(), distance: Infinity, faceIndex: -1 },
                    0,
                    DOUBLE_RAY_MISS_CLOSEST_MM * invScaleBound,
                );
                if (cpHit && cpHit.faceIndex >= 0) {
                    const fi = cpHit.faceIndex;
                    const i0 = idxAttr ? idxAttr.getX(fi * 3) : fi * 3;
                    const i1 = idxAttr ? idxAttr.getX(fi * 3 + 1) : fi * 3 + 1;
                    const i2 = idxAttr ? idxAttr.getX(fi * 3 + 2) : fi * 3 + 2;
                    if (i2 < posAttr.count) {
                        const wA = new THREE.Vector3().fromBufferAttribute(posAttr, i0).applyMatrix4(mesh.matrixWorld);
                        const wB = new THREE.Vector3().fromBufferAttribute(posAttr, i1).applyMatrix4(mesh.matrixWorld);
                        const wC = new THREE.Vector3().fromBufferAttribute(posAttr, i2).applyMatrix4(mesh.matrixWorld);
                        const triN = new THREE.Vector3().crossVectors(wB.sub(wA), wC.sub(wA));
                        const lenSq = triN.lengthSq();
                        if (Number.isFinite(lenSq) && lenSq > 1e-24) {
                            triN.multiplyScalar((det < 0 ? -1 : 1) / Math.sqrt(lenSq));
                            const worldPt = cpHit.point.clone().applyMatrix4(mesh.matrixWorld);
                            const worldDist = worldPt.distanceTo(tipWorld);
                            if (worldDist <= DOUBLE_RAY_MISS_CLOSEST_MM && triN.z <= LEAF_CAP_DOWNWARD_NZ_LIMIT) {
                                const raw = { x: triN.x, y: triN.y, z: triN.z };
                                const { normal, synthesisRegime, capAnchor } = resolveAtHit(worldPt, raw);
                                return {
                                    point: anchorAtRadiusZero && worldDist <= 0.035
                                        ? { x: tipPos.x, y: tipPos.y, z: tipPos.z }
                                        : { x: worldPt.x, y: worldPt.y, z: worldPt.z },
                                    normal,
                                    rawNormal: raw,
                                    synthesisRegime,
                                    hit: true,
                                    ...(capAnchor ? { capAnchor } : {}),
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
): boolean {
    const r2 = xyRadiusMm * xyRadiusMm;
    const hitPoint = (px: number, py: number, pz: number): boolean => {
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
function filterAlreadySupported(
    candidates: CandidatePoint[],
    draft: SupportState,
    modelId?: string,
    mesh?: THREE.Mesh,
): CandidatePoint[] {
    const snapshot = draft;
    const existingTips: Array<{ x: number; y: number; z: number }> = [];

    existingTips.push(...collectContactPositions(snapshot, modelId));

    if (existingTips.length === 0) return candidates;

    const r2 = ALREADY_SUPPORTED_RADIUS_MM * ALREADY_SUPPORTED_RADIUS_MM;
    return candidates.filter(c => {
        for (const tip of existingTips) {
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

const _leafRaycaster = new THREE.Raycaster();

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
    if (totalDist < 0.01) return false;
    const dir = new THREE.Vector3(dx / totalDist, dy / totalDist, dz / totalDist);

    // Cast two offset rays to account for cone thickness (~0.25mm).
    const n = cone.surfaceNormal ?? cone.normal;
    const perpX = dir.y * n.z - dir.z * n.y;
    const perpY = dir.z * n.x - dir.x * n.z;
    const perpZ = dir.x * n.y - dir.y * n.x;
    const perpLen = Math.sqrt(perpX * perpX + perpY * perpY + perpZ * perpZ);
    const offsets = perpLen > 0.001
        ? [0, 0.25, -0.25]
        : [0];

    for (const off of offsets) {
        const sx = knotPos.x + (perpX / perpLen) * off;
        const sy = knotPos.y + (perpY / perpLen) * off;
        const sz = knotPos.z + (perpZ / perpLen) * off;
        _leafRaycaster.set(new THREE.Vector3(sx, sy, sz), dir);
        const hits = _leafRaycaster.intersectObject(mesh, false);
        if (hits.length > 0 && hits[0].distance < totalDist - 0.5) return true;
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

// ---------------------------------------------------------------------------
// Attachment capacity
// ---------------------------------------------------------------------------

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

/**
 * Precompute hosted-member attachment counts across all host entities in one
 * `O(H + K + M)` pass so per-host culling/de-densification loops avoid `O(H × (K + M))` scans.
 */
function buildAttachmentCountsByHostKey(draft: SupportState): {
    countsByHostKey: Map<string, number>;
    hostKeyBySegmentId: Map<string, string>;
} {
    const hostKeyBySegmentId = new Map<string, string>();
    for (const { hostTypeId, hostId, entity } of collectHostEntities(draft)) {
        const key = `${hostTypeId}:${hostId}`;
        hostKeyBySegmentId.set(hostId, key);
        for (const seg of entity.segments ?? []) {
            hostKeyBySegmentId.set(seg.id, key);
        }
    }
    for (const stump of Object.values(draft.stumps ?? {})) {
        const key = `stump:${stump.id}`;
        hostKeyBySegmentId.set(stump.id, key);
        for (const seg of stump.segments ?? []) {
            hostKeyBySegmentId.set(seg.id, key);
        }
    }
    for (const branch of Object.values(draft.branches ?? {})) {
        const key = `branch:${branch.id}`;
        hostKeyBySegmentId.set(branch.id, key);
        for (const seg of branch.segments ?? []) {
            hostKeyBySegmentId.set(seg.id, key);
        }
    }
    for (const stick of Object.values(draft.sticks ?? {})) {
        const key = `stick:${stick.id}`;
        hostKeyBySegmentId.set(stick.id, key);
        for (const seg of stick.segments ?? []) {
            hostKeyBySegmentId.set(seg.id, key);
        }
    }
    for (const twig of Object.values(draft.twigs ?? {})) {
        const key = `twig:${twig.id}`;
        hostKeyBySegmentId.set(twig.id, key);
        for (const seg of twig.segments ?? []) {
            hostKeyBySegmentId.set(seg.id, key);
        }
    }

    const hostKeyByKnotId = new Map<string, string>();
    for (const knot of Object.values(draft.knots ?? {})) {
        const hostKey = hostKeyBySegmentId.get(knot.parentShaftId);
        if (hostKey !== undefined) {
            hostKeyByKnotId.set(knot.id, hostKey);
        }
    }

    const countsByHostKey = new Map<string, number>();
    if (hostKeyByKnotId.size === 0) {
        return { countsByHostKey, hostKeyBySegmentId };
    }

    for (const { collectionKey, knotField } of SHAFT_HOSTED_MEMBER_TYPES) {
        for (const member of Object.values(hostedMemberEntities(draft, collectionKey))) {
            const knotId = memberKnotId(member, knotField);
            if (!knotId) continue;
            const hostKey = hostKeyByKnotId.get(knotId);
            if (hostKey !== undefined) {
                countsByHostKey.set(hostKey, (countsByHostKey.get(hostKey) ?? 0) + 1);
            }
        }
    }
    return { countsByHostKey, hostKeyBySegmentId };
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

/** Phase-5 stress-reinforce per-pass spawn cap bounds `[6, 24]`. */
export const PHASE5_STRESS_REINFORCE_PASS_CAP_MIN = 6;
export const PHASE5_STRESS_REINFORCE_PASS_CAP_MAX = 24;

/**
 * Scale the Phase-5 stress-reinforce per-pass spawn cap smoothly by peak layer
 * area and preset support area within `[6, 24]`.
 */
export function computeStressReinforcePassCap(
    peakAreaMm2: number,
    areaPerSupportMm2: number = 10,
): number {
    if (!Number.isFinite(peakAreaMm2) || peakAreaMm2 <= 0) {
        return PHASE5_STRESS_REINFORCE_PASS_CAP_MIN;
    }
    const safeAreaPerSupport = Number.isFinite(areaPerSupportMm2) && areaPerSupportMm2 > 0
        ? areaPerSupportMm2
        : 10;
    const raw = Math.round((peakAreaMm2 / safeAreaPerSupport) * 0.135);
    return Math.min(
        PHASE5_STRESS_REINFORCE_PASS_CAP_MAX,
        Math.max(PHASE5_STRESS_REINFORCE_PASS_CAP_MIN, raw),
    );
}

export interface Phase5StressReinforcePlanInput {
    targetPos: Vec3;
    targetUtilizationPct: number;
    targetRegion?: DetectedIsland;
    targetRegionBudget?: RegionDensityBudget;
    targetRegionPlacedCount: number;
    existingTips: readonly Vec3[];
    baseMinSpacingMm: number;
    areaPerSupportMm2: number;
    passRemaining: number;
    zRange: ZRange;
    maxZMm?: number;
    coverageRadiusMm?: number;
}

export interface Phase5StressReinforcePlanResult {
    mode: 'voronoi2d' | 'flankRing';
    effectiveMinSpacingMm: number;
    maxSpawnsForTarget: number;
    voronoiPoints: Array<{ x: number; y: number; z: number; score: number }>;
}

/**
 * Route Phase-5 `stressReinforce` spawns:
 * - For `has2DFootprint` overhang regions (`source === 'overhang'`, non-interior,
 *   `contactVoxels.count >= 4`), select Voronoi-gap points via Z-weighted
 *   `selectForceCoveragePoints` with `minSpacing >= 0.85 * sPresetFlat` and
 *   `nMaxStructural` headroom.
 * - For `!has2DFootprint` point-only discrete islands, preserve the `[1.2, 1.8, 2.3]`
 *   flank ring fallback (`O9.4` contract).
 */
export function planPhase5StressReinforceCandidates(
    input: Phase5StressReinforcePlanInput,
): Phase5StressReinforcePlanResult {
    const has2DFootprint = Boolean(
        input.targetRegion
        && input.targetRegion.source === 'overhang'
        && !input.targetRegion.interior
        && input.targetRegion.contactVoxels
        && input.targetRegion.contactVoxels.count >= 4,
    );

    if (input.passRemaining <= 0) {
        return {
            mode: has2DFootprint ? 'voronoi2d' : 'flankRing',
            effectiveMinSpacingMm: input.baseMinSpacingMm,
            maxSpawnsForTarget: 0,
            voronoiPoints: [],
        };
    }

    if (has2DFootprint) {
        const regionHeadroom = input.targetRegionBudget
            ? Math.max(0, input.targetRegionBudget.nMaxStructural - input.targetRegionPlacedCount)
            : input.passRemaining;
        if (regionHeadroom <= 0) {
            return {
                mode: 'voronoi2d',
                effectiveMinSpacingMm: input.baseMinSpacingMm,
                maxSpawnsForTarget: 0,
                voronoiPoints: [],
            };
        }
        const sPresetFlat = Math.sqrt(Math.max(input.areaPerSupportMm2, 0.5));
        const effectiveMinSpacingMm = Math.max(input.baseMinSpacingMm, 0.85 * sPresetFlat);
        const maxSpawnsForTarget = Math.min(input.passRemaining, regionHeadroom);
        const voronoiPoints = selectForceCoveragePoints(
            input.targetRegion!,
            [{
                x: input.targetPos.x,
                y: input.targetPos.y,
                demandN: Math.max(1, input.targetUtilizationPct),
                capacityN: 85,
            }],
            input.existingTips,
            maxSpawnsForTarget,
            {
                sigmaMm: Math.max(1.2, input.coverageRadiusMm ?? sPresetFlat),
                minSpacingMm: effectiveMinSpacingMm,
                zRange: input.zRange,
                maxZMm: input.maxZMm,
            },
        );
        return {
            mode: 'voronoi2d',
            effectiveMinSpacingMm,
            maxSpawnsForTarget,
            voronoiPoints,
        };
    }

    return {
        mode: 'flankRing',
        effectiveMinSpacingMm: input.baseMinSpacingMm,
        maxSpawnsForTarget: Math.min(2, input.passRemaining),
        voronoiPoints: [],
    };
}

export interface DeDensifyRegionCandidate {
    entityId: string;
    kind: 'trunk' | 'leaf' | 'branch';
    regionId: string;
    tipPos: Vec3;
    uPeak: number;
    uTip: number;
    rootId?: string;
    parentKnotId?: string;
    isBracketedRimFill?: boolean;
}

export interface DeDensifyActiveTip {
    entityId: string;
    pos: Vec3;
    uTip: number;
}

export interface DeDensifyVerifyResult {
    ok: boolean;
    maxTipUtilizationPct?: number;
    maxMemberUtilizationPct?: number;
    maxTipRockingMm?: number;
}

export interface DeDensifyStressSnapshot {
    overloadedTips: number;
    overloadedMembers: number;
    maxTipRockingMm?: number;
    tipPoints?: ReadonlyArray<{ entityId: string; utilizationPct: number }>;
    memberSegments?: ReadonlyArray<{ entityId: string; utilizationPct: number }>;
}

export interface DeDensifyStressBaseline {
    overloadedTips: number;
    overloadedMembers: number;
    maxTipRockingMm?: number;
    baseTipUtilByEntity: ReadonlyMap<string, number>;
    baseMemberUtilByEntity: ReadonlyMap<string, number>;
}

/**
 * Local FEA delta gate for per-region de-densification rollback:
 * allows pruning on an unaffected component even if an unrelated component
 * already carries an unchanged overloaded member (`Δutil <= 0.25%`), while
 * rejecting any new overload, any entity whose utilization rises by > 0.25%
 * above 85%, or any rocking rise above `max(0.15 mm, baseline + 1e-3 mm)`.
 */
export function isDeDensifyStressDeltaSafe(
    verifyStress: DeDensifyStressSnapshot,
    baseline: DeDensifyStressBaseline,
): boolean {
    if (
        verifyStress.overloadedTips > baseline.overloadedTips
        || verifyStress.overloadedMembers > baseline.overloadedMembers
    ) {
        return false;
    }
    const afterRockingMm = verifyStress.maxTipRockingMm ?? 0;
    const baseRockingMm = baseline.maxTipRockingMm ?? 0;
    if (afterRockingMm > Math.max(ROCKING_THRESHOLD_MM, baseRockingMm + 1e-3)) {
        return false;
    }
    for (const tp of verifyStress.tipPoints ?? []) {
        if (tp.utilizationPct > (baseline.baseTipUtilByEntity.get(tp.entityId) ?? 0) + 0.25) {
            if (tp.utilizationPct > 85.0) return false;
        }
    }
    for (const seg of verifyStress.memberSegments ?? []) {
        if (seg.utilizationPct > (baseline.baseMemberUtilByEntity.get(seg.entityId) ?? 0) + 0.25) {
            if (seg.utilizationPct > 85.0) return false;
        }
    }
    return true;
}

export function isDeDensifyExcludedDisplayId(displayId: string): boolean {
    return (
        displayId.startsWith('fill-bumper-')
        || displayId.startsWith('collar-')
        || displayId.startsWith('start-')
        || displayId.startsWith('island-')
        || displayId.startsWith('minima-')
        || displayId.startsWith('auto-stabilizer-')
        || displayId.startsWith('stab-')
        || displayId.startsWith('reinf-')
    );
}

export function evaluateDeDensifyOverhangGuard(
    displayId: string,
    oh: Pick<DetectedIsland, 'steepFlat' | 'interior' | 'baseZ' | 'maxZ'> | undefined,
    tipZ: number,
    zMin: number,
    baseWindowMm: number,
): { excluded: true } | { excluded: false; isBracketedRimFill: boolean } {
    if (!oh || oh.steepFlat || oh.interior) return { excluded: true };
    const ohMaxZ = oh.maxZ ?? oh.baseZ;
    if (
        (tipZ - zMin) <= baseWindowMm
        && (ohMaxZ - zMin) <= 1.5 * baseWindowMm
    ) {
        return { excluded: true };
    }
    if (
        (ohMaxZ - oh.baseZ) >= 0.40
        && tipZ <= oh.baseZ + Math.max(0.45, 0.18 * (ohMaxZ - oh.baseZ))
    ) {
        return { excluded: true };
    }
    return {
        excluded: false,
        isBracketedRimFill: !displayId.startsWith('grid-'),
    };
}

export interface DeDensifyTopDownInput {
    draft: SupportState;
    candidates: readonly DeDensifyRegionCandidate[];
    activeTipsByRegion: ReadonlyMap<string, readonly DeDensifyActiveTip[]>;
    placedByRegion: ReadonlyMap<string, number>;
    regionBudgets: ReadonlyMap<string, RegionDensityBudget>;
    regionSpacingById: ReadonlyMap<string, number>;
    /** Verify post-removal stress for a single region; `{ ok: false }` rolls back only that region. */
    verifyStress: (nextDraft: SupportState, regionId: string) => DeDensifyVerifyResult;
}

export interface DeDensifyTopDownResult {
    draft: SupportState;
    removedIds: Set<string>;
    removedByRegion: Map<string, number>;
    rolledBackRegions: string[];
    lastVerified?: DeDensifyVerifyResult;
}

/**
 * Post-FEA top-down de-densification scoped per overhang region/component:
 * prunes low-utilization interior grid supports, consolidated leaves/childless
 * branches, and bracketed rim fills descending by `tipPos.z` (with sibling-leaf-first
 * tie-break within 0.6 mm Z bands) down to `nDeDensifyFloor ?? max(nMin, nZTarget)`,
 * enforces the `1.15 * sRegion` anti-sag neighbor-gap guard, two-sided bracketing
 * convex-corner guard for rim fills, and local FEA load-redistribution check,
 * cleans up orphaned knots, and runs `verifyStress` per region using copy-on-write
 * drafts so any stress regression rolls back only that region without mutating
 * the pre-region state.
 */
export function deDensifyLowUtilSupportsTopDown(
    input: DeDensifyTopDownInput,
): DeDensifyTopDownResult {
    const callerWasOwned = isOwnedDraft(input.draft);
    const candidatesByRegion = new Map<string, DeDensifyRegionCandidate[]>();
    for (const cand of input.candidates) {
        let list = candidatesByRegion.get(cand.regionId);
        if (!list) {
            list = [];
            candidatesByRegion.set(cand.regionId, list);
        }
        list.push(cand);
    }

    const kindRank = (k: DeDensifyRegionCandidate['kind']): number => (k === 'leaf' ? 0 : k === 'branch' ? 1 : 2);
    let currentDraft = input.draft;
    const removedIds = new Set<string>();
    const removedByRegion = new Map<string, number>();
    const rolledBackRegions: string[] = [];
    let lastVerified: DeDensifyVerifyResult | undefined;

    for (const [regionId, regionCandidates] of candidatesByRegion) {
        const rb = input.regionBudgets.get(regionId);
        if (!rb) continue;
        const initialCount = input.placedByRegion.get(regionId) ?? 0;
        const floorCount = rb.nDeDensifyFloor ?? Math.max(rb.nMin, rb.nZTarget);
        const isNoiseInflatedRegion = rb.nDeDensifyFloor !== undefined && rb.nDeDensifyFloor < rb.nMin;
        const maxRegionRemovals = isNoiseInflatedRegion
            ? Math.min(Math.max(0, initialCount - floorCount), Math.ceil(0.40 * initialCount))
            : Math.ceil(0.15 * initialCount);
        if (initialCount <= floorCount || maxRegionRemovals <= 0) continue;

        const sorted = [...regionCandidates].sort((a, b) => {
            if (Math.abs(b.tipPos.z - a.tipPos.z) > 0.6) {
                return b.tipPos.z - a.tipPos.z;
            }
            return (kindRank(a.kind) - kindRank(b.kind))
                || (a.uTip - b.uTip)
                || (a.uPeak - b.uPeak);
        });
        const sRegion = Math.max(0.5, input.regionSpacingById.get(regionId) ?? 3.5);
        const maxNeighborGapMm = 1.15 * sRegion;
        const absorbRadiusMm = 2.2 * sRegion;

        const preRegionDraft = currentDraft;
        // Strip OWNED_DRAFT before speculative removals so draftRemoveEntity /
        // draftRemovePrimitive use copy-on-write and preRegionDraft stays 100% immutable on rollback.
        let candidateDraft: SupportState = isOwnedDraft(currentDraft)
            ? ({ ...currentDraft } as SupportState)
            : currentDraft;
        const regionRemovedIds = new Set<string>();
        let curCount = initialCount;
        const allRegionTips = input.activeTipsByRegion.get(regionId) ?? [];

        for (const cand of sorted) {
            if (regionRemovedIds.size >= maxRegionRemovals) break;
            if (curCount - 1 < floorCount) continue;

            const remainingTips = allRegionTips.filter(
                (t) => t.entityId !== cand.entityId && !regionRemovedIds.has(t.entityId),
            );
            if (remainingTips.length === 0) continue;

            const neighbors = remainingTips
                .map((t) => ({
                    ...t,
                    dist: Math.hypot(
                        t.pos.x - cand.tipPos.x,
                        t.pos.y - cand.tipPos.y,
                        t.pos.z - cand.tipPos.z,
                    ),
                }))
                .sort((a, b) => a.dist - b.dist);

            // Anti-sag neighbor-gap guard: never leave a gap > 1.15 * sRegion.
            if (neighbors[0].dist > maxNeighborGapMm) continue;

            // Two-sided bracketing convex-corner guard for rim fills: require >= 2
            // surviving tips within 1.15 * sRegion with u1 · u2 <= -0.35 (>= 110.5°).
            if (cand.isBracketedRimFill === true) {
                const closeNeighbors = neighbors.filter((n) => n.dist <= maxNeighborGapMm && n.dist > 1e-6);
                let bracketed = false;
                for (let i = 0; i < closeNeighbors.length && !bracketed; i++) {
                    const n1 = closeNeighbors[i]!;
                    const inv1 = 1 / n1.dist;
                    const u1x = (n1.pos.x - cand.tipPos.x) * inv1;
                    const u1y = (n1.pos.y - cand.tipPos.y) * inv1;
                    const u1z = (n1.pos.z - cand.tipPos.z) * inv1;
                    for (let j = i + 1; j < closeNeighbors.length; j++) {
                        const n2 = closeNeighbors[j]!;
                        const inv2 = 1 / n2.dist;
                        const u2x = (n2.pos.x - cand.tipPos.x) * inv2;
                        const u2y = (n2.pos.y - cand.tipPos.y) * inv2;
                        const u2z = (n2.pos.z - cand.tipPos.z) * inv2;
                        if (u1x * u2x + u1y * u2y + u1z * u2z <= -0.35) {
                            bracketed = true;
                            break;
                        }
                    }
                }
                if (!bracketed) continue;
            }

            // Local FEA load redistribution check across up to 3 nearest neighbors within 2.2 * sRegion.
            const absorbNeighbors = neighbors.filter((n) => n.dist <= absorbRadiusMm).slice(0, 3);
            if (absorbNeighbors.length === 0) continue;
            const invSum = absorbNeighbors.reduce((s, n) => s + 1 / Math.max(0.25, n.dist), 0);
            let neighborSafe = true;
            for (const n of absorbNeighbors) {
                const share = (1 / Math.max(0.25, n.dist)) / invSum;
                if (n.uTip + cand.uTip * share > 75.0) {
                    neighborSafe = false;
                    break;
                }
            }
            if (!neighborSafe) continue;

            const prevLeaf = cand.kind === 'leaf' ? candidateDraft.leaves?.[cand.entityId] : undefined;
            const prevBranch = cand.kind === 'branch' ? candidateDraft.branches?.[cand.entityId] : undefined;
            const knotId = cand.parentKnotId ?? prevLeaf?.parentKnotId ?? prevBranch?.parentKnotId;

            candidateDraft = draftRemoveEntity(candidateDraft, cand.kind, cand.entityId);
            if (cand.rootId && !Object.values(candidateDraft.trunks ?? {}).some((t) => t.rootId === cand.rootId)) {
                candidateDraft = draftRemovePrimitive(candidateDraft, 'roots', cand.rootId);
            }
            if (knotId && candidateDraft.knots?.[knotId] && !isKnotReferencedInDraft(candidateDraft, knotId)) {
                candidateDraft = draftRemovePrimitive(candidateDraft, 'knots', knotId);
            }
            regionRemovedIds.add(cand.entityId);
            curCount--;
        }

        if (regionRemovedIds.size === 0) continue;

        const verified = input.verifyStress(candidateDraft, regionId);
        if (!verified.ok) {
            currentDraft = preRegionDraft;
            rolledBackRegions.push(regionId);
        } else {
            currentDraft = candidateDraft;
            for (const eid of regionRemovedIds) removedIds.add(eid);
            removedByRegion.set(regionId, regionRemovedIds.size);
            lastVerified = verified;
        }
    }

    return {
        draft: callerWasOwned && !isOwnedDraft(currentDraft) ? createOwnedDraft(currentDraft) : currentDraft,
        removedIds,
        removedByRegion,
        rolledBackRegions,
        lastVerified,
    };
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
    gridHostIds?: ReadonlySet<string>;
    gridEnabled?: boolean;
    policy?: ResolvedIslandPlacementPolicy;
    mesh?: THREE.Mesh;
    layerHeightMm?: number;
    tipIndex?: PlacedTipSpatialIndex;
    tractionProfile?: RepresentativeLayerProfile;
    supportStrengthMpa?: number;
    bandShaftDiameterMm?: number;
    columnBaseIslandIds?: ReadonlySet<string>;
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
        bandShaftDiameterMm: options?.bandShaftDiameterMm,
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
        for (const st of Object.values(draft.sticks ?? {})) {
            if (st.modelId !== modelId) continue;
            const upperCone = st.contactConeA.pos.z >= st.contactConeB.pos.z ? st.contactConeA : st.contactConeB;
            if (upperCone?.pos) {
                remainingTotalTipCapN += tipCapN(upperCone.profile?.contactDiameterMm ?? 0.28);
            }
        }
        for (const tw of Object.values(draft.twigs ?? {})) {
            if (tw.modelId !== modelId) continue;
            const upperDisk = tw.contactDiskA.pos.z >= tw.contactDiskB.pos.z ? tw.contactDiskA : tw.contactDiskB;
            if (upperDisk?.pos) {
                remainingTotalTipCapN += tipCapN(upperDisk.contactDiameterMm ?? 0.28);
            }
        }
    }

    const {
        countsByHostKey: attachmentCountsByHostId,
        hostKeyBySegmentId: cullHostKeyBySegId,
    } = buildAttachmentCountsByHostKey(nextDraft);
    const orderedLedger = [...ledger].sort((a, b) => b.zHeight - a.zHeight);
    for (const entry of orderedLedger) {
        const kind = entry.kind;
        if (kind !== 'trunk' && kind !== 'leaf' && kind !== 'branch' && kind !== 'stump' && kind !== 'stick' && kind !== 'twig') {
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
        let leafParentKnotId: string | undefined;

        if (kind === 'trunk') {
            const e = nextDraft.trunks[entry.entityId];
            if (e) {
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = e.contactCone?.profile?.contactDiameterMm ?? 0.28;
                tipPos = e.contactCone?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = (attachmentCountsByHostId.get(`trunk:${e.id}`) ?? 0) === 0;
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
                leafParentKnotId = e.parentKnotId;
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
                isEligibleStructure = (attachmentCountsByHostId.get(`branch:${e.id}`) ?? 0) === 0;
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
                isEligibleStructure = (attachmentCountsByHostId.get(`stump:${e.id}`) ?? 0) === 0;
            }
        } else if (kind === 'stick') {
            const e = nextDraft.sticks?.[entry.entityId];
            if (e) {
                const upperCone = e.contactConeA.pos.z >= e.contactConeB.pos.z ? e.contactConeA : e.contactConeB;
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = upperCone?.profile?.contactDiameterMm ?? 0.28;
                tipPos = upperCone?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = e.origin === 'overhang'
                    && (attachmentCountsByHostId.get(`stick:${e.id}`) ?? 0) === 0
                    && !hasEntityDependentsOrBraces(nextDraft, e.id);
            }
        } else if (kind === 'twig') {
            const e = nextDraft.twigs?.[entry.entityId];
            if (e) {
                const upperDisk = e.contactDiskA.pos.z >= e.contactDiskB.pos.z ? e.contactDiskA : e.contactDiskB;
                entityModelId = e.modelId;
                entityOrigin = e.origin;
                entityGeneratedBy = e.generatedBy;
                entityTipDiaMm = upperDisk?.contactDiameterMm ?? 0.28;
                tipPos = upperDisk?.pos;
                hasTip = Boolean(tipPos);
                isEligibleStructure = e.origin === 'overhang'
                    && (attachmentCountsByHostId.get(`twig:${e.id}`) ?? 0) === 0
                    && !hasEntityDependentsOrBraces(nextDraft, e.id);
            }
        }

        if (
            entityModelId !== modelId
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
        if (!island || island.source !== 'overhang' || island.startIsland || island.isDetached || Boolean(island.interior)
            || Boolean(options?.columnBaseIslandIds?.has(island.id))
            || isPolicyProtectedIsland(island, policy)
            || (policy.supportAllMinimaIslands && nearCoveredMinima)
            || effectiveProminenceMm >= promLimit) {
            kept.push(entry);
            continue;
        }
        const isBridge = kind === 'stick' || kind === 'twig';
        if (isBridge && areaMm2 >= LOAD_CULL_TINY_ISLAND_AREA_MM2) {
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
        if (isBridge) {
            const remainingCapacityMm2 = Math.max(0, (row?.capacityMm2 ?? 0) - alreadyRemoved - capacityFloorMm2);
            const postRemovalDeficitMm2 = (row?.demandMm2 ?? areaMm2) - remainingCapacityMm2;
            if (postRemovalDeficitMm2 >= nonDeficitMm2) {
                kept.push(entry);
                continue;
            }
        } else if (wallBackedLedge || compositeBackedTip) {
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
            const parentKnot = leafParentKnotId ? nextDraft.knots[leafParentKnotId] : undefined;
            const parentHostKey = parentKnot ? cullHostKeyBySegId.get(parentKnot.parentShaftId) : undefined;
            if (parentHostKey !== undefined) {
                attachmentCountsByHostId.set(parentHostKey, Math.max(0, (attachmentCountsByHostId.get(parentHostKey) ?? 1) - 1));
            }
            nextDraft = removeLeafAndUnusedKnot(nextDraft, entry.entityId);
        } else if (kind === 'branch') {
            const parentKnot = branchParentKnotId ? nextDraft.knots[branchParentKnotId] : undefined;
            const parentHostKey = parentKnot ? cullHostKeyBySegId.get(parentKnot.parentShaftId) : undefined;
            if (parentHostKey !== undefined) {
                attachmentCountsByHostId.set(parentHostKey, Math.max(0, (attachmentCountsByHostId.get(parentHostKey) ?? 1) - 1));
            }
            nextDraft = draftRemoveEntity(nextDraft, 'branch', entry.entityId);
            if (branchParentKnotId && !isKnotReferenced(nextDraft, branchParentKnotId)) {
                nextDraft = draftRemovePrimitive(nextDraft, 'knots', branchParentKnotId);
            }
        } else if (kind === 'stick' || kind === 'twig') {
            const removedEntity = kind === 'stick'
                ? nextDraft.sticks?.[entry.entityId]
                : nextDraft.twigs?.[entry.entityId];
            const ownedShaftIds = new Set<string>([entry.entityId]);
            for (const seg of removedEntity?.segments ?? []) ownedShaftIds.add(seg.id);
            nextDraft = draftRemoveEntity(nextDraft, kind, entry.entityId);
            for (const [knotId, knot] of Object.entries(nextDraft.knots ?? {})) {
                if (ownedShaftIds.has(knot.parentShaftId) && !isKnotReferenced(nextDraft, knotId)) {
                    nextDraft = draftRemovePrimitive(nextDraft, 'knots', knotId);
                }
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

/** Longest hosted member span (mm) on a host — knot→tip over its leaves
 *  and branches. Dumas-style load-concentration signal: merging onto a
 *  host that already carries long members concentrates peel load on one
 *  plate anchor. Zero when the host carries nothing. */
function maxMemberSpanMm(
    hostTypeId: SupportTypeId,
    hostId: string,
    draft: SupportState,
): number {
    const host = hostEntityOf(draft, hostTypeId, hostId);
    if (!host) return 0;
    const segmentIds = new Set((host.segments ?? []).map((s) => s.id));
    segmentIds.add(hostId);
    const knotById = new Map<string, { x: number; y: number; z: number }>();
    for (const knot of Object.values(draft.knots)) {
        if (segmentIds.has(knot.parentShaftId)) knotById.set(knot.id, knot.pos);
    }
    if (knotById.size === 0) return 0;
    let longest = 0;
    // The members come off `SHAFT_HOSTED_MEMBER_TYPES`, as elsewhere in this file.
    for (const { collectionKey } of SHAFT_HOSTED_MEMBER_TYPES) {
        const collection = draft[collectionKey] as unknown as
            | Record<string, { parentKnotId?: string; contactCone?: { pos: { x: number; y: number; z: number } } }>
            | undefined;
        for (const member of Object.values(collection ?? {})) {
            const knotPos = member.parentKnotId ? knotById.get(member.parentKnotId) : undefined;
            const tip = member.contactCone?.pos;
            if (!knotPos || !tip) continue;
            const span = Math.sqrt(
                (tip.x - knotPos.x) ** 2 + (tip.y - knotPos.y) ** 2 + (tip.z - knotPos.z) ** 2,
            );
            if (span > longest) longest = span;
        }
    }
    return longest;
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

/** Find the closest existing host (shaft or tip) within merge radius.
 *  Stump-origin entities never host merges: they are load-bearing standalone
 *  pillars, leaves are not. */
export function findMergeHost(
    tipPos: { x: number; y: number; z: number },
    modelId: string,
    draft: SupportState,
): MergeHost | null {
    const snapshot = draft;
    const reach2 = GRIDLESS_MERGE_RADIUS_MM * GRIDLESS_MERGE_RADIUS_MM;
    let best: MergeHost | null = null;
    let bestScore = Infinity;
    // Dumas-style gain ranking: among in-radius hosts, nearer wins, but a
    // host already carrying long members is penalized (merging there
    // concentrates peel load on one plate anchor). With no hosted members
    // the penalty is zero and ranking reduces to nearest-first.
    const loadOf = new Map<string, number>();
    const scoreFor = (hostTypeId: SupportTypeId, hostId: string, adjustedD2: number): number => {
        const key = `${hostTypeId}:${hostId}`;
        let lmax = loadOf.get(key);
        if (lmax === undefined) {
            lmax = maxMemberSpanMm(hostTypeId, hostId, snapshot);
            loadOf.set(key, lmax);
        }
        return Math.sqrt(Math.max(0, adjustedD2)) + MERGE_HOST_LOAD_WEIGHT * lmax;
    };

    for (const { hostTypeId, hostId, entity } of collectHostEntities(snapshot)) {
        if (entity.modelId !== modelId) continue;
        if (entity.origin === NEAR_PLATE_ORIGIN) continue;

        // Reach is measured in PLAN, the way the fan measures it. The
        // attachment is chosen on the host's SHAFT, by the knot search below
        // that owns the rise and angle rules; this search only says which
        // hosts are candidates. Measured in 3D, every legal attachment point
        // fell outside a ball drawn around the tip, because a joint ten
        // millimetres down a neighbouring pillar is ten millimetres away even
        // when the pillar stands three millimetres away on the plate. Two
        // pillars of equal height, the common case on a mini, reported `noHost`
        // and stood as two plate contacts. Height is not a gate here at all: a
        // candidate level with, or above, a host's joints still attaches lower
        // down its shaft. Ranking stays on the 3D span, so the shorter, steeper
        // link wins.

        // Check the host's tip (contact cone).
        const tp = entity.contactCone?.pos;
        if (tp) {
            const dx = tipPos.x - tp.x;
            const dy = tipPos.y - tp.y;
            if (dx * dx + dy * dy <= reach2) {
                const dz = tipPos.z - tp.z;
                const score = scoreFor(hostTypeId, hostId, dx * dx + dy * dy + dz * dz);
                if (score < bestScore) {
                    bestScore = score;
                    best = { hostTypeId, hostId, tipPos: tp };
                }
            }
        }

        // Also check segment joints (shaft body), preferring lower attachment.
        for (const seg of entity.segments) {
            const jp = seg.bottomJoint?.pos ?? seg.topJoint?.pos;
            if (!jp) continue;
            const dx = tipPos.x - jp.x;
            const dy = tipPos.y - jp.y;
            if (dx * dx + dy * dy > reach2) continue;
            const dz = tipPos.z - jp.z;
            const adjustedD2 = (dx * dx + dy * dy + dz * dz) * 0.9;
            const score = scoreFor(hostTypeId, hostId, adjustedD2);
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
function buildHostedBranch(
    input: Omit<BranchBuildInput, 'shaftDiameterMm'>,
    bandShaftMm: number,
    hostDiameterMm: number,
    rejected: (built: BranchBuildResult) => boolean,
    autoSettings?: Partial<AutoSupportSettings>,
): BranchBuildResult | null {
    const hostRatio = autoSettings?.memberHostShaftRatio
        ?? getSettings().autoSupport?.memberHostShaftRatio
        ?? AUTO_SUPPORT_CONSTRAINTS.memberHostShaftRatio.defaultValue;
    const flooredShaftMm = memberShaftDiameterMm(bandShaftMm, hostDiameterMm, hostRatio);
    const floored = buildBranchData({ ...input, manual: false, shaftDiameterMm: flooredShaftMm });
    if (!rejected(floored)) return floored;
    if (flooredShaftMm <= bandShaftMm) return null;
    const atBand = buildBranchData({ ...input, manual: false, shaftDiameterMm: bandShaftMm });
    return rejected(atBand) ? null : atBand;
}

export interface LeafPromotionResult {
    draft: SupportState;
    promoted: boolean;
    branchId?: string;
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

/** Active trunk shaft ceiling on `modelId` (max placed trunk shaft, or `fallbackShaftDiameterMm`). */
function activeModelTrunkShaftCeilingMm(
    draft: SupportState,
    modelId: string,
    fallbackShaftDiameterMm: number,
): number {
    let maxTrunkDia = 0;
    for (const trunk of Object.values(draft.trunks ?? {})) {
        if (trunk.modelId !== modelId) continue;
        for (const seg of trunk.segments ?? []) {
            if (typeof seg.diameter === 'number' && Number.isFinite(seg.diameter) && seg.diameter > maxTrunkDia) {
                maxTrunkDia = seg.diameter;
            }
        }
    }
    return maxTrunkDia > 0 ? maxTrunkDia : fallbackShaftDiameterMm;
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
        return { draft: next, promoted: true, branchId: built.branch.id };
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
): { draft: SupportState; promoted: boolean; trunkId?: string; reason?: string; gridFallback?: boolean } {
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

    const gridSpacingMm = options?.synthesisGridConfig?.spacingMm ?? getSettings().grid?.spacingMm ?? 2.0;
    const isRootOnGrid = (root: Roots): boolean => {
        if (!gridEnabled || gridSpacingMm <= 0) return true;
        const gx = Math.round(root.transform.pos.x / gridSpacingMm) * gridSpacingMm;
        const gy = Math.round(root.transform.pos.y / gridSpacingMm) * gridSpacingMm;
        return Math.hypot(root.transform.pos.x - gx, root.transform.pos.y - gy) <= 0.05;
    };

    const acceptCandidateTrunk = (root: Roots, trunk: Trunk, requireGridNode = false): boolean => {
        if (requireGridNode && !isRootOnGrid(root)) return false;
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

    const commitStandalone = (root: Roots, trunk: Trunk, gridFallback = false) => {
        const nextTrunk: Trunk = {
            ...trunk,
            origin: member.origin ?? 'overhang',
            ...(member.generatedBy ? { generatedBy: member.generatedBy } : {}),
        };
        let next = draftAddPrimitive(draftWithoutOld, 'roots', root);
        next = draftAddEntity(next, 'trunk', nextTrunk);
        return { draft: next, promoted: true, trunkId: nextTrunk.id, ...(gridFallback ? { gridFallback: true } : {}) };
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
        if (!straight.error && straight.root && straight.trunk && acceptCandidateTrunk(straight.root, straight.trunk, gridEnabled)) {
            return commitStandalone(straight.root, straight.trunk, gridEnabled && !isRootOnGrid(straight.root));
        }

        if (resolvedMesh) {
            const fullAutoSettings: AutoSupportSettings = normalizeAutoSupportSettings(autoSettings);
            const effectiveGridConfig: TreeSynthesisGridConfig | undefined = options?.synthesisGridConfig
                ?? (gridEnabled ? { enabled: true, spacingMm: gridSpacingMm } : undefined);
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
                synthesisGridConfig: effectiveGridConfig,
                gridEnabled,
                cavityTester,
            });
            if (dogleg && acceptCandidateTrunk(dogleg.root, dogleg.trunk, gridEnabled)) {
                return commitStandalone(dogleg.root, dogleg.trunk, gridEnabled && !isRootOnGrid(dogleg.root));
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
        entry.calls += 1;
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

function clampDiscreteAnchorNormal(normal: Vec3, hitDistXY: number): Vec3 {
    const maxTiltDeg = hitDistXY > 0.55 ? 15 : 22;
    const maxTiltRad = (maxTiltDeg * Math.PI) / 180;
    const maxNz = -Math.cos(maxTiltRad);
    if (normal.z <= maxNz) return normal;
    const hLen = Math.hypot(normal.x, normal.y);
    if (hLen <= 1e-6) return { x: 0, y: 0, z: -1 };
    const hScale = Math.sin(maxTiltRad) / hLen;
    return { x: normal.x * hScale, y: normal.y * hScale, z: maxNz };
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

function effectiveRootsTopZForModel(
    modelId: string,
    autoSettings?: Partial<AutoSupportSettings>,
): number {
    const supportSettings = getSettings();
    const band = activeSizingBand(autoSettings);
    const rootsTopZ = (band.rootDiskHeightMm ?? supportSettings.roots.diskHeightMm)
        + (band.rootConeHeightMm ?? supportSettings.roots.coneHeightMm);
    const raft = getRaftSettingsForModel(modelId);
    const modelRaftTopZ = raft.bottomMode !== 'off' && (raft.thickness ?? 0) > 0
        ? raft.thickness
        : 0;
    return Math.max(rootsTopZ, modelRaftTopZ + 0.5);
}

/**
 * Gate the exterior `12 -> 42 mm` stick bridge override in `tryCavityBridgeRescue`.
 * Sub-disc (`< 0.75 mm²`) or tip-shrunk (`cappedBridgeTipMm < bandTipDiameterMm`)
 * non-start exterior overhang slivers stay capped at `MAX_CAVITY_BRIDGE_MM` (`12 mm`).
 * Interior cavities, start islands, non-overhang sources, and full-size (`>= 0.75 mm²`,
 * un-shrunk tip) exterior overhangs remain eligible for the override.
 */
export function shouldAllowExteriorLongBridgeRescue(params: {
    interior?: boolean;
    isStartIsland?: boolean;
    source: CandidatePoint['source'];
    islandAreaMm2?: number;
    cappedBridgeTipMm: number;
    bandTipDiameterMm: number;
}): boolean {
    if (params.interior) return true;
    if (
        !params.isStartIsland
        && params.source === 'overhang'
        && (
            (params.islandAreaMm2 ?? 0) < LOAD_CULL_TINY_ISLAND_AREA_MM2
            || params.cappedBridgeTipMm < params.bandTipDiameterMm
        )
    ) {
        return false;
    }
    return true;
}

/**
 * Resolve the effective bridge span cap (`mm`) for `tryCavityBridgeRescue`.
 */
export function resolveCavityBridgeMaxSpanMm(params: {
    interior?: boolean;
    isStartIsland?: boolean;
    source: CandidatePoint['source'];
    islandAreaMm2?: number;
    cappedBridgeTipMm: number;
    bandTipDiameterMm: number;
    bridgeKind: SupportTypeId;
    maxHorizSpanMm: number;
    modelExtentMm: number;
}): number {
    if (
        !params.interior
        && params.bridgeKind === 'stick'
        && params.maxHorizSpanMm <= 3.5
        && shouldAllowExteriorLongBridgeRescue(params)
    ) {
        return Math.min(42.0, Math.max(MAX_CAVITY_BRIDGE_MM, 0.20 * params.modelExtentMm));
    }
    return MAX_CAVITY_BRIDGE_MM;
}

export function placeOneCandidate(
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
    forestLedger?: ForestLedgerEntry[],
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
        ? { point: candidate.tipPos, normal: candidate.tipNormal, hit: true as const }
        : resolveSurfaceNormal(
            candidate.tipPos,
            mesh,
            synthesisOptions,
            (candidate.source === 'minima' || candidate.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
        );
    const hitDistXY = resolved.hit
        ? Math.hypot(resolved.point.x - candidate.tipPos.x, resolved.point.y - candidate.tipPos.y)
        : 0;
    const keepDiscreteAnchor = !isPreResolved
        && candidate.source !== 'overhang'
        && !candidate.gridPoint
        && resolved.hit
        && (
            hitDistXY > 0.22
            || Math.abs(resolved.point.z - candidate.tipPos.z) > 0.10
        );
    const tipPos = keepDiscreteAnchor ? candidate.tipPos : resolved.point;
    const tipNormal = keepDiscreteAnchor
        ? clampDiscreteAnchorNormal(resolved.normal, hitDistXY)
        : resolved.normal;

    // Determine preset band for analytics + empirical sizing.
    const area = candidate.islandAreaMm2;
    const preset = presetForArea(area);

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
                if (forestLedger) {
                    for (let i = forestLedger.length - 1; i >= 0; i--) {
                        if (forestLedger[i].entityId === supersededId) forestLedger.splice(i, 1);
                    }
                }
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
        const bridgeShaftDia = bridgeSizing.shaftDiameterMm ?? band.shaftDiameterMm;
        const bridge = mesh
            ? buildCavityBridge(tipPos, tipNormal, candidate.modelId, mesh, {
                shaftDiameterMm: bridgeShaftDia,
                maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(d, candidate.modelId, bridgeShaftDia),
                tipContactDiameterMm: cappedBridgeTip,
            })
            : null;
        if (bridge) {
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
    let fanPool: FanShaftPoint[] | null = null;
    const fanPoolRadiusMm = Math.max(
        LEAF_FAN_RADIUS_MM,
        auto.leafFanRadiusMm ?? 0,
        GRID_HOST_FAN_RADIUS_MM,
        CAVITY_FAN_RADIUS_MM,
    );
    const fanShaftPoints = (): FanShaftPoint[] => (fanPool ??= collectFanShaftPoints(
        draft,
        { x: tipPos.x, y: tipPos.y },
        fanPoolRadiusMm,
    ));

    const effectiveRootsTopZ = effectiveRootsTopZForModel(candidate.modelId, auto);
    const preserveNearPlateStandaloneVertical = Boolean(mesh)
        && tipPos.z <= effectiveRootsTopZ + 5.2
        && tipNormal.z <= -0.50
        && !getOrCreateSDFCache(mesh!).columnBlocked(
            tipPos.x,
            tipPos.y,
            Math.max(effectiveRootsTopZ + 0.15, tipPos.z - 0.65),
            effectiveRootsTopZ,
            0.25,
        );

    // ── Gridless merge check ──────────────────────────────────────
    // Density-grid points force standalone trunks (a flat region needs
    // independent supports, not a bush of branches off one shaft).
    let mergeHostFound = false;
    let fanRefusal: FanLeafRefusal | undefined;
    if (!gridEnabled && !preserveNearPlateStandaloneVertical) {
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
    if (!gridEnabled && !candidate.gridPoint && anchorsMayAttach && !preserveNearPlateStandaloneVertical) {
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
                            const tipContactDia = cappedTip ?? activeSizingBand(auto).tipContactDiameterMm;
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
        const rescueShaftDia = overrides.shaftDiameterMm ?? band.shaftDiameterMm;
        let cavityResult: Pick<NonNullable<ReturnType<typeof buildCavityBridge>>, 'kind' | 'entity'> | null = buildCavityBridge(tipPos, tipNormal, candidate.modelId, mesh, {
            shaftDiameterMm: rescueShaftDia,
            maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(d, candidate.modelId, rescueShaftDia),
            tipContactDiameterMm: cappedBridgeTip,
            origin: hostedOriginForSource(candidate.source),
        });
        if (!cavityResult && (candidate.source !== 'overhang' || !candidate.interior)) {
            const sdf = getOrCreateSDFCache(mesh);
            const twigRadiusMm = cappedBridgeTip * 0.5;
            const angledBridge = probeAngledShortBridge({
                mesh,
                sdf,
                aPos: tipPos,
                aNormal: tipNormal,
                twigRadiusMm,
                minSpanMm: 0.35,
                maxSpanMm: candidate.source === 'overhang' ? 5.0 : 4.5,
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
        if (!cavityResult) return null;
        if (
            cavityResult.kind === 'stick'
            && trunkContactConeRejectionMessage((cavityResult.entity as Stick).contactConeA, candidate.id)
        ) {
            logPlacement(`Cavity stick rejected (contact cone invariant) ${candidate.id}`);
            return null;
        }
        const entity = cavityResult.entity;
        const record = entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
        let maxSpanMm = -1;
        let maxHorizSpanMm = 0;
        for (const { field } of contactEndpointsFor(cavityResult.kind)) {
            const p = record[field]?.pos;
            if (!p) continue;
            const dist = Math.hypot(tipPos.x - p.x, tipPos.y - p.y, tipPos.z - p.z);
            const hDist = Math.hypot(tipPos.x - p.x, tipPos.y - p.y);
            if (dist > maxSpanMm) {
                maxSpanMm = dist;
                maxHorizSpanMm = hDist;
            }
        }
        const bridgeLen = maxSpanMm >= 0 ? maxSpanMm : null;
        let extentMm = sizingCtx?.modelSizeMm ?? 0;
        if (!candidate.interior && cavityResult.kind === 'stick' && maxHorizSpanMm <= 3.5 && mesh) {
            if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
            if (mesh.geometry.boundingBox) {
                const box = mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
                extentMm = Math.max(box.max.z - box.min.z, Math.hypot(box.max.x - box.min.x, box.max.y - box.min.y));
            }
        }
        const effectiveMaxBridgeMm = resolveCavityBridgeMaxSpanMm({
            interior: candidate.interior,
            isStartIsland: Boolean(candidate.isStart || candidate.isDetached),
            source: candidate.source,
            islandAreaMm2: candidate.islandAreaMm2,
            cappedBridgeTipMm: cappedBridgeTip,
            bandTipDiameterMm: band.tipContactDiameterMm,
            bridgeKind: cavityResult.kind,
            maxHorizSpanMm,
            modelExtentMm: extentMm,
        });
        if (bridgeLen !== null && bridgeLen > effectiveMaxBridgeMm) {
            logPlacement(`Cavity ${cavityResult.kind} rejected (bridge ${bridgeLen.toFixed(1)}mm > ${effectiveMaxBridgeMm.toFixed(1)}mm) ${candidate.id}`);
            return null;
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
        let replacedHostOrigin: SupportOrigin | undefined;
        let replacedHostIdToSync: string | undefined;
        if (placedDecision.promoteOccupiedHost) {
            const { replacedHostTypeId, replacedHostId } = placedDecision.promoteOccupiedHost;
            const replacedEntity = supportEntityById(d, replacedHostTypeId, replacedHostId) as { rootId?: string; origin?: SupportOrigin } | undefined;
            replacedHostOrigin = replacedEntity?.origin;
            replacedHostIdToSync = replacedHostId;
            d = draftRemoveEntity(d, replacedHostTypeId, replacedHostId);
            if (tipIndex) unregisterEntityTips(tipIndex, replacedHostId);
            if (replacedEntity?.rootId && !Object.values(d.trunks).some((t) => t.rootId === replacedEntity.rootId)) {
                d = draftRemovePrimitive(d, 'roots', replacedEntity.rootId);
            }
        }
        d = commitPlacementTips(draftCommitSupport(d, typeId, entity, supplied), typeId, entity);
        if (placedDecision.promoteOccupiedHost) {
            const rehosted = placedDecision.promoteOccupiedHost.rehostedLowerMember;
            const rehostedEntity = { ...rehosted.entity } as typeof rehosted.entity & { origin?: SupportOrigin };
            if (getSupportTypeDescriptor(rehosted.typeId).hasOrigin) {
                rehostedEntity.origin = replacedHostOrigin ?? rehostedEntity.origin ?? 'overhang';
            }
            d = commitPlacementTips(
                draftCommitSupport(d, rehosted.typeId, rehostedEntity, rehosted.supplied),
                rehosted.typeId,
                rehostedEntity,
            );
            if (forestLedger && replacedHostIdToSync && isLedgerKind(rehosted.typeId)) {
                replaceConsolidatedLedgerHost(forestLedger, replacedHostIdToSync, rehosted.typeId, rehostedEntity.id);
            }
        }
        const effectiveGridFallback = wasGridFallback
            || placedDecision.gridFallback === true
            || placedDecision.nodeKey === 'unsnapped';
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
            ...(effectiveGridFallback ? { gridFallback: true } : {}),
        };
    };

    const tryDoglegTrunkRescue = (tag: string) => {
        if (!mesh || candidate.interior) return null;
        const synthesisGridConfig: TreeSynthesisGridConfig | undefined = gridEnabled
            ? { enabled: true, spacingMm: supportSettings.grid?.spacingMm ?? 2.0 }
            : undefined;
        const built = buildSilhouetteDoglegCore({
            candidate: { ...candidate, tipPos, tipNormal },
            draftForRoots: d,
            resolvedMesh: mesh,
            autoSettings: auto as AutoSupportSettings,
            modelCtx: sizingCtx,
            synthesisMaxAngleDeg: memberMaxAngleFromVerticalDeg(gridEnabled),
            synthesisGridConfig,
            gridEnabled,
            cavityTester: cavity,
        });
        if (!built) return null;
        const nextTrunk: Trunk = {
            ...built.trunk,
            origin: candidate.gridPoint ? 'overhang' : ORIGIN_BY_SOURCE[candidate.source],
        };
        if (candidate.tipDiameterMm !== undefined && nextTrunk.contactCone) {
            const capped = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, candidate.tipDiameterMm);
            nextTrunk.contactCone = applyExplicitTipCapToCone(nextTrunk.contactCone, capped);
        }
        if (trunkContactConeRejectionMessage(nextTrunk.contactCone, candidate.id)) {
            return null;
        }
        d = draftAddPrimitive(d, 'roots', built.root);
        d = commitPlacementTips(draftAddEntity(d, 'trunk', nextTrunk), 'trunk', nextTrunk);
        logPlacement(`Trunk (${tag}) ${candidate.id} Z=${candidate.zHeight.toFixed(1)}mm`);
        return { kind: 'trunk' as PlacementOutcomeKind, preset, draft: d, entityId: nextTrunk.id };
    };

    if ((trunkResult.error || trunkCrossesCavity) && !deferToTypeOverride) {
        // Cavity fallback: if the trunk can't reach the build plate (or would
        // thread a cavity opening), try bridging to a lower surface with a
        // Stick (model-to-model) or carry the tip on a nearby host.
        const steepObstructed = trunkResult.error === 'ANGLE_TOO_STEEP' && (
            candidate.interior
            || trunkCrossesCavity
            || (mesh ? getOrCreateSDFCache(mesh).columnBlocked(tipPos.x, tipPos.y, Math.max(0.8, tipPos.z - 0.6), 0.8, 0.25) : false)
        );
        if ((trunkResult.error === 'COLLISION_WITH_MODEL' || steepObstructed || trunkCrossesCavity) && mesh) {
            const fanRescue = tryFanLeafRescue('cavity-fan');
            if (fanRescue.outcome) return fanRescue.outcome;
            if (!(deferUnstableRoutedTrunk && !trunkCrossesCavity && !candidate.interior)) {
                if (!deferUnstableRoutedTrunk && !candidate.interior && !trunkCrossesCavity) {
                    const doglegOutcome = tryDoglegTrunkRescue('cavity-dogleg');
                    if (doglegOutcome) return doglegOutcome;
                }
                const bridgeOutcome = tryCavityBridgeRescue('cavity', fanRescue.fanRefusalDetail);
                if (bridgeOutcome) return bridgeOutcome;
            }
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
        const coneRejectionKind = trunkContactConeRejectionKind(trunkResult.trunk.contactCone);
        const coneRejection = trunkContactConeRejectionMessage(trunkResult.trunk.contactCone, candidate.id);
        if (coneRejection) {
            if (candidate.source !== 'overhang' && mesh) {
                const fanRescue = tryFanLeafRescue('cavity-fan');
                if (fanRescue.outcome) return fanRescue.outcome;
                if (coneRejectionKind !== 'above-tip') {
                    if (!deferUnstableRoutedTrunk && !candidate.interior && !trunkCrossesCavity) {
                        const doglegOutcome = tryDoglegTrunkRescue('cone-reject-dogleg');
                        if (doglegOutcome) return doglegOutcome;
                    }
                    const obstructed = candidate.interior
                        || trunkCrossesCavity
                        || getOrCreateSDFCache(mesh).columnBlocked(tipPos.x, tipPos.y, Math.max(0.8, tipPos.z - 0.6), 0.8, 0.25);
                    if (obstructed) {
                        const bridgeOutcome = tryCavityBridgeRescue('cavity', fanRescue.fanRefusalDetail);
                        if (bridgeOutcome) return bridgeOutcome;
                    }
                }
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
        if (!candidate.interior && !trunkCrossesCavity) {
            const fanRescue = tryFanLeafRescue('unstable-diagonal-fan');
            if (fanRescue.outcome) return fanRescue.outcome;
            const doglegOutcome = tryDoglegTrunkRescue('unstable-diagonal-dogleg');
            if (doglegOutcome) return doglegOutcome;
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
                if (mesh && tipPos.z > 0.15 && decision.reason !== 'STUMP_BELOW_ROOT') {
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
                // Before dropping off-grid, try fanning onto a nearby grid host
                // or routing a grid-snapped dogleg onto an unoccupied grid node.
                if (mesh && !candidate.interior && !trunkCrossesCavity) {
                    const fanRescue = tryFanLeafRescue('grid-fan');
                    if (fanRescue.outcome) return fanRescue.outcome;
                    const doglegOutcome = tryDoglegTrunkRescue('grid-dogleg');
                    if (doglegOutcome) return doglegOutcome;
                }
                // The lattice could not serve this tip: its node and the ones
                // near it were occupied, unreachable, or refused by the
                // attachment gates. The tip still needs a support, so it is
                // retried with the grid off for this candidate alone before it
                // counts as rejected. That retry cannot recurse: it passes
                // `ignoreGrid`, which leaves `gridEnabled` false inside.
                const fallback = placeOneCandidate(
                    candidate, draft, autoSettings, gridHostIds, mesh, sizingCtx, true, preResolvedCandidates,
                    false, cavity, synthesisOptions, tipIndex, forestLedger,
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
    records: LeafPathRecord[];
    buckets: Map<string, number[]>;
}

const LEAF_PATH_CELL_MM = 8;
const leafPathIndexCache = new WeakMap<SupportState, { version: number; index: LeafPathIndex }>();

function leafPathCellKey(ix: number, iy: number, iz: number): string {
    return `${ix},${iy},${iz}`;
}

function buildLeafPathIndex(draft: SupportState): LeafPathIndex {
    const records: LeafPathRecord[] = [];
    const push = (record: LeafPathRecord) => { records.push(record); };

    for (const descriptor of GRID_HOST_TYPES) {
        const collection = draft[descriptor.location.key] as unknown as
            Record<string, { rootId?: string; parentKnotId?: string; segments: Segment[]; contactCone?: { pos: { x: number; y: number; z: number } } }> | undefined;
        if (!collection) continue;
        for (const candidateId in collection) {
            const entity = collection[candidateId];
            const segments: Array<{ start: { x: number; y: number; z: number }; end: { x: number; y: number; z: number }; radius: number }> = [];
            let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
            for (const seg of entity.segments ?? []) {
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
            if (segments.length > 0) {
                push({ kind: 'host', id: candidateId, hostTypeId: descriptor.id, segments, minX, minY, minZ, maxX, maxY, maxZ });
            }
        }
    }

    const knots = draft.knots ?? {};
    for (const branchId in draft.branches ?? {}) {
        const branch = draft.branches[branchId];
        if (!branch) continue;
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
        if (segments.length > 0) {
            push({ kind: 'branch', id: branchId, parentShaftId, segments, minX, minY, minZ, maxX, maxY, maxZ });
        }
    }

    for (const leafId in draft.leaves ?? {}) {
        const leaf = draft.leaves[leafId];
        const tip = leaf?.contactCone?.pos;
        const parentKnot = leaf?.parentKnotId ? knots[leaf.parentKnotId] : undefined;
        if (!tip || !parentKnot) continue;
        const bodyDiameterMm = leaf.contactCone.profile?.bodyDiameterMm ?? 0.8;
        const radius = Math.max(0.18, bodyDiameterMm * 0.25);
        push({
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
        });
    }

    for (const braceId in draft.braces ?? {}) {
        const brace = draft.braces[braceId];
        if (!brace) continue;
        const a = knots[brace.startKnotId]?.pos;
        const b = knots[brace.endKnotId]?.pos;
        if (!a || !b) continue;
        const radius = (brace.profile?.diameter ?? 0.9) * 0.5;
        push({
            kind: 'brace', id: braceId, a, b, radius,
            minX: Math.min(a.x, b.x) - radius,
            minY: Math.min(a.y, b.y) - radius,
            minZ: Math.min(a.z, b.z) - radius,
            maxX: Math.max(a.x, b.x) + radius,
            maxY: Math.max(a.y, b.y) + radius,
            maxZ: Math.max(a.z, b.z) + radius,
        });
    }

    const buckets = new Map<string, number[]>();
    for (let i = 0; i < records.length; i++) {
        const r = records[i];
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
                    const list = buckets.get(key);
                    if (list) list.push(i);
                    else buckets.set(key, [i]);
                }
            }
        }
    }
    return { records, buckets };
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
                    if (r.maxX < minX || r.minX > maxX || r.maxY < minY || r.minY > maxY || r.maxZ < minZ || r.minZ > maxZ) continue;
                    out.push(r);
                }
            }
        }
    }
    return out;
}

function leafPathIndexFor(draft: SupportState): LeafPathIndex {
    const version = draftVersion(draft);
    const cached = leafPathIndexCache.get(draft);
    if (cached && cached.version === version) return cached.index;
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
export function collectFanShaftPoints(
    draft: SupportState,
    near?: { x: number; y: number },
    radiusMm?: number,
): FanShaftPoint[] {
    const shaftPoints: FanShaftPoint[] = [];
    for (const { hostTypeId, hostId, entity } of collectHostEntities(draft)) {
        if (entity.origin === NEAR_PLATE_ORIGIN) continue;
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
                shaftPoints.push({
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
 * The shaft a knot sits on, across every type that has one.
 *
 * The owner's type travels with its id so a caller can index the right
 * collection rather than assuming a trunk.
 */
function findHostSegment(
    draft: SupportState,
    parentShaftId: string,
): { hostTypeId: SupportTypeId; hostId: string; segment: { id: string; bottomJoint?: { pos: { x: number; y: number; z: number } } | null; topJoint?: { pos: { x: number; y: number; z: number } } | null } } | null {
    for (const descriptor of SUPPORT_TYPES) {
        if (!descriptor.hasSegments) continue;
        const collection = draft[descriptor.location.key] as unknown as Record<string, { segments?: { id: string }[] }>;

        for (const [ownerId, entity] of Object.entries(collection ?? {})) {
            for (const seg of entity.segments ?? []) {
                if (seg.id === parentShaftId) {
                    return { hostTypeId: descriptor.id, hostId: ownerId, segment: seg as never };
                }
            }
            if (ownerId === parentShaftId) {
                // Legacy: the knot's parent was the support id rather than a
                // segment id. Treated as missing so `rehostLegacyKnots` moves it
                // to the nearest segment instead.
                return null;
            }
        }
    }
    return null;
}

/**
 * Rehost knots whose `parentShaftId` is an entity id rather than the segment
 * id they now use (legacy fan leaves/branches) to the nearest segment of that
 * host.
 */
export function rehostLegacyKnots(draft: SupportState, modelId?: string): SupportState {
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
        if (legacyHost) {
            let bestSeg: typeof legacyHost.segments[0] | null = null;
            let bestDist2 = Infinity;
            let bestT = 0;
            for (const seg of legacyHost.segments) {
                const span = hostSegmentSpan(draft, legacyHost, seg);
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
                nextKnots = { ...nextKnots, [kid]: updated };
                changed = true;
            }
        }
    }
    return changed ? { ...draft, knots: nextKnots } : draft;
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
 * Reconcile a stump's desired cone body diameter against its host shaft/joint:
 * co-widens shaft + joints when clear of `collisionMesh`, otherwise clamps cone
 * body to `<= hostShaftDiameter`. Never modifies `contactDiameterMm`.
 */
export function reconcileStumpConeBodyWithHost(
    stump: Stump,
    desiredBodyDia: number,
    collisionMesh?: THREE.Mesh,
): number {
    if (stump.segments.length > 0) {
        const typedStump = stump.typeId ? stump : { ...stump, typeId: 'stump' as const };
        const topSeg = stump.segments[stump.segments.length - 1]!;
        const curHostDia = topSeg.diameter;
        let resolvedBody = desiredBodyDia;

        if (desiredBodyDia > curHostDia + 1e-6) {
            let canWiden = true;
            if (collisionMesh) {
                for (let i = 0; i < stump.segments.length; i++) {
                    const seg = stump.segments[i]!;
                    const targetDia = Math.max(seg.diameter, desiredBodyDia);
                    const ep = resolveSegmentEndpoints(typedStump, seg, i);
                    if (!ep) continue;
                    if (isShaftBlocked(ep.start, ep.end, Math.max(0.2, targetDia * 0.5), collisionMesh)) {
                        canWiden = false;
                        break;
                    }
                }
            }
            if (canWiden) {
                for (const seg of stump.segments) {
                    seg.diameter = Math.max(seg.diameter, desiredBodyDia);
                    if (seg.bottomJoint) {
                        seg.bottomJoint.diameter = Math.max(seg.bottomJoint.diameter, seg.diameter + JOINT_DIAMETER_OFFSET_MM);
                    }
                    if (seg.topJoint) {
                        seg.topJoint.diameter = Math.max(seg.topJoint.diameter, seg.diameter + JOINT_DIAMETER_OFFSET_MM);
                    }
                }
                const firstDia = stump.segments[0]!.diameter;
                stump.rootTopDiameter = Math.max(stump.rootTopDiameter, firstDia);
                stump.rootBaseDiameter = Math.max(stump.rootBaseDiameter, stump.rootTopDiameter);
            } else {
                resolvedBody = Math.min(desiredBodyDia, curHostDia);
            }
        }

        const firstDia = stump.segments[0]!.diameter;
        stump.joint.diameter = Math.max(stump.joint.diameter, firstDia + JOINT_DIAMETER_OFFSET_MM);
        for (const seg of stump.segments) {
            if (seg.bottomJoint) {
                seg.bottomJoint.diameter = Math.max(seg.bottomJoint.diameter, seg.diameter + JOINT_DIAMETER_OFFSET_MM);
            }
            if (seg.topJoint) {
                seg.topJoint.diameter = Math.max(seg.topJoint.diameter, seg.diameter + JOINT_DIAMETER_OFFSET_MM);
            }
        }
        return Math.min(resolvedBody, topSeg.diameter);
    }

    const nextRootTop = Math.max(stump.rootTopDiameter, desiredBodyDia);
    stump.rootTopDiameter = nextRootTop;
    stump.rootBaseDiameter = Math.max(stump.rootBaseDiameter, nextRootTop);
    stump.joint.diameter = Math.max(stump.joint.diameter, nextRootTop + JOINT_DIAMETER_OFFSET_MM);
    return Math.min(desiredBodyDia, stump.rootTopDiameter);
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
const MAX_SIDE_WALL_CONE_NORMAL_Z = -Math.cos((MAX_SIDE_WALL_CONTACT_LEAN_DEG * Math.PI) / 180);

/**
 * Structural floor for a Trunk/Branch/Leaf/Stick contact-cone base diameter
 * (matching `finalizeStabilizerStickCones`), capped to `cappedHostDiaMm` so
 * M-C2a (`bodyDiameterMm <= hostShaftDia`) is always preserved.
 */
export function minStructuralConeBodyMm(
    contactDiameterMm: number,
    cappedHostDiaMm: number,
): number {
    return Math.min(
        cappedHostDiaMm,
        Math.max(contactDiameterMm * 1.4, Math.min(cappedHostDiaMm, 0.45)),
    );
}

function sampleTightestOpenSdfGradient(
    sdf: NonNullable<ReturnType<typeof getOrCreateCollisionSdf>>,
    coneStart: Vec3,
    socketPos: Vec3,
    rContact: number,
): Vec3 | null {
    const dx = socketPos.x - coneStart.x;
    const dy = socketPos.y - coneStart.y;
    const dz = socketPos.z - coneStart.z;
    const length = Math.hypot(dx, dy, dz);
    if (length <= 1e-6) return null;
    const t0 = Math.min(1, contactConeTipIgnoreMm(rContact) / length);
    const steps = Math.max(1, Math.ceil(((1 - t0) * length) / 0.15));
    let worstVal = Infinity;
    let worstPt: Vec3 = socketPos;
    for (let i = 0; i <= steps; i++) {
        const t = t0 + ((1 - t0) * i) / steps;
        if (t <= 1e-9) continue;
        const px = coneStart.x + dx * t;
        const py = coneStart.y + dy * t;
        const pz = coneStart.z + dz * t;
        const d = sdf.exactSignedDistanceAt(px, py, pz);
        const bound = (d - 0.035 - rContact * (1 - t)) / t;
        if (bound < worstVal) {
            worstVal = bound;
            worstPt = { x: px, y: py, z: pz };
        }
    }
    const { gradient } = sdf.distanceAndGradientAt(worstPt.x, worstPt.y, worstPt.z);
    const gLen = Math.hypot(gradient.x, gradient.y, gradient.z);
    if (gLen <= 1e-6) return null;
    return { x: gradient.x / gLen, y: gradient.y / gLen, z: gradient.z / gLen };
}

interface ConeNudgeSocketConstraintResult {
    socket: Vec3;
    t?: number;
}

function attemptStructuralConeAxisNudge(args: {
    cone: ContactCone;
    originalSocket: Vec3;
    nextContact: number;
    cappedHostDia: number;
    minStructuralBodyMm: number;
    baseMaxBody: number;
    baseClearBody: number;
    collisionMesh?: THREE.Mesh;
    sdf?: ReturnType<typeof getOrCreateCollisionSdf> | null;
    recomputeOpts?: RecomputeContactConeOptions;
    constrainSocket?: (candidateSocket: Vec3) => ConeNudgeSocketConstraintResult | null;
}): { cone: ContactCone; socket: Vec3; socketT?: number; maxBody: number; clearBody: number } | null {
    const {
        cone,
        originalSocket,
        nextContact,
        cappedHostDia,
        minStructuralBodyMm,
        baseMaxBody,
        baseClearBody,
        collisionMesh,
        sdf,
        recomputeOpts,
        constrainSocket,
    } = args;
    const surfaceNormal = cone.surfaceNormal;
    if (!surfaceNormal) return null;

    const sweep = contactConeSweepOf(cone, originalSocket);
    const coneStart = sweep.start;
    const coneLen = Math.max(0.25, Math.hypot(
        originalSocket.x - coneStart.x,
        originalSocket.y - coneStart.y,
        originalSocket.z - coneStart.z,
    ));

    const openGrad = sdf
        ? sampleTightestOpenSdfGradient(sdf, coneStart, originalSocket, nextContact * 0.5)
        : null;

    const rimLimited = baseMaxBody < minStructuralBodyMm;
    const sdfLimited = baseClearBody < minStructuralBodyMm;
    let dx = 0;
    let dy = 0;
    let dz = rimLimited ? -1.0 : -0.45;
    if (openGrad && (sdfLimited || openGrad.z <= 0.25)) {
        const gw = sdfLimited ? 0.85 : 0.35;
        dx += openGrad.x * gw;
        dy += openGrad.y * gw;
        dz += Math.min(0.15, openGrad.z) * gw;
    }
    const dLen = Math.hypot(dx, dy, dz);
    const desiredAxis: Vec3 = dLen > 1e-6
        ? { x: dx / dLen, y: dy / dLen, z: dz / dLen }
        : { x: 0, y: 0, z: -1 };

    const maxDevDeg = getScopedTipConeOverrides()?.maxConeAxisDeviationDeg
        ?? MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG;
    const nudgedAxis = clampConeAxisDeviationFromSurfaceNormal(surfaceNormal, desiredAxis, maxDevDeg);
    if (nudgedAxis.z >= -1e-4) return null;

    const rawNudgedSocket: Vec3 = {
        x: coneStart.x + nudgedAxis.x * coneLen,
        y: coneStart.y + nudgedAxis.y * coneLen,
        z: coneStart.z + nudgedAxis.z * coneLen,
    };
    const constrained = constrainSocket ? constrainSocket(rawNudgedSocket) : { socket: rawNudgedSocket };
    if (!constrained) return null;
    const targetSocket = constrained.socket;

    if (
        Math.hypot(
            targetSocket.x - originalSocket.x,
            targetSocket.y - originalSocket.y,
            targetSocket.z - originalSocket.z,
        ) <= 1e-4
    ) {
        return null;
    }

    const probeBody = Math.min(cappedHostDia, Math.max(cone.profile.bodyDiameterMm, minStructuralBodyMm));
    const recomputed = recomputeContactConeForMovedDisk(
        {
            ...cone,
            normal: nudgedAxis,
            profile: {
                ...cone.profile,
                contactDiameterMm: nextContact,
                bodyDiameterMm: probeBody,
            },
        },
        cone.pos,
        surfaceNormal,
        targetSocket,
        collisionMesh,
        recomputeOpts,
    );
    const finalSocket = getFinalSocketPosition(recomputed);
    const nudgedMaxBody = maxConeBodyDiameterForContact({
        coneAxis: recomputed.normal,
        socketPos: finalSocket,
        tipPos: recomputed.pos,
    }) - 0.005;
    const nudgedSweep = contactConeSweepOf(recomputed, finalSocket);
    const nudgedClearBody = sdf
        ? 2 * maxClearConeBodyRadiusMm(sdf, nudgedSweep.start, nudgedSweep.end, nextContact * 0.5)
        : Number.POSITIVE_INFINITY;

    const baseAchievable = Math.min(cappedHostDia, baseMaxBody, baseClearBody);
    const nudgedAchievable = Math.min(cappedHostDia, nudgedMaxBody, nudgedClearBody);
    if (!(nudgedAchievable > baseAchievable + 1e-4)) {
        return null;
    }
    return {
        cone: recomputed,
        socket: finalSocket,
        socketT: constrained.t,
        maxBody: nudgedMaxBody,
        clearBody: nudgedClearBody,
    };
}

function buildDraftKnotOwnershipMaps(draft: SupportState): {
    knotsBySegmentId: Map<string, Knot[]>;
    knotUserCount: Map<string, number>;
} {
    const knotsBySegmentId = new Map<string, Knot[]>();
    for (const knot of Object.values(draft.knots ?? {})) {
        const list = knotsBySegmentId.get(knot.parentShaftId);
        if (list) list.push(knot);
        else knotsBySegmentId.set(knot.parentShaftId, [knot]);
    }
    const knotUserCount = new Map<string, number>();
    const bump = (kid: string | undefined) => {
        if (!kid) return;
        knotUserCount.set(kid, (knotUserCount.get(kid) ?? 0) + 1);
    };
    for (const l of Object.values(draft.leaves ?? {})) bump(l.parentKnotId);
    for (const b of Object.values(draft.branches ?? {})) bump(b.parentKnotId);
    for (const br of Object.values(draft.braces ?? {})) {
        bump(br.startKnotId);
        bump(br.endKnotId);
    }
    for (const ks of Object.values(draft.kickstands ?? {})) bump(ks.hostKnotId);
    return { knotsBySegmentId, knotUserCount };
}

function makeSegmentSocketConstraint(
    draft: SupportState,
    entity: { rootId?: string; parentKnotId?: string; segments: Segment[]; contactCone?: ContactCone },
    topSeg: Segment | undefined,
    knotsBySegmentId: Map<string, Knot[]>,
    collisionMesh?: THREE.Mesh,
): ((candidateSocket: Vec3) => ConeNudgeSocketConstraintResult | null) | undefined {
    if (!topSeg?.topJoint) return undefined;
    const span = hostSegmentSpan(draft, entity, topSeg);
    if (!span) return undefined;
    const segStart = span.start;
    const hostedKnots = knotsBySegmentId.get(topSeg.id);
    const shaftRad = Math.max(0.1, (topSeg.diameter ?? 0.8) * 0.5);
    return (candidateSocket: Vec3): ConeNudgeSocketConstraintResult | null => {
        if (candidateSocket.z <= segStart.z + 0.1) return null;
        if (collisionMesh && isShaftBlocked(segStart, candidateSocket, shaftRad, collisionMesh)) {
            return null;
        }
        if (hostedKnots) {
            for (const k of hostedKnots) {
                if (pointToSegmentDistanceSq(k.pos, segStart, candidateSocket) > 0.16) {
                    return null;
                }
            }
        }
        return { socket: candidateSocket };
    };
}

function makeLeafSocketConstraint(
    draft: SupportState,
    leaf: Leaf,
    knotUserCount: Map<string, number>,
): ((candidateSocket: Vec3) => ConeNudgeSocketConstraintResult | null) | undefined {
    const knot = draft.knots?.[leaf.parentKnotId];
    if (!knot || (knotUserCount.get(knot.id) ?? 0) !== 1) return undefined;
    const host = findHostSegment(draft, knot.parentShaftId);
    if (!host) return undefined;
    const owner = hostEntityOf(draft, host.hostTypeId, host.hostId);
    const span = owner ? hostSegmentSpan(draft, owner, host.segment) : null;
    if (!span) return undefined;
    const { start, end } = span;
    const sx = end.x - start.x;
    const sy = end.y - start.y;
    const sz = end.z - start.z;
    const segLenSq = sx * sx + sy * sy + sz * sz;
    if (segLenSq <= 1e-8) return undefined;
    const tipZ = leaf.contactCone.pos.z;
    return (candidateSocket: Vec3): ConeNudgeSocketConstraintResult | null => {
        const rawT = (
            (candidateSocket.x - start.x) * sx
            + (candidateSocket.y - start.y) * sy
            + (candidateSocket.z - start.z) * sz
        ) / segLenSq;
        const t = Math.max(0.05, Math.min(0.98, rawT));
        const proj: Vec3 = {
            x: start.x + sx * t,
            y: start.y + sy * t,
            z: start.z + sz * t,
        };
        if (tipZ - proj.z < 0.4) return null;
        return { socket: proj, t };
    };
}

export function syncContactConeDiameters(
    draft: SupportState,
    modelId?: string,
    autoSettings?: Partial<AutoSupportSettings>,
    collisionMesh?: THREE.Mesh,
    options?: { preserveWidenedLeafBodies?: boolean },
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
    const { knotsBySegmentId, knotUserCount } = buildDraftKnotOwnershipMaps(draft);
    // Widening a cone body to a thickened shaft must not push it into an
    // adjacent wall or spike: cap the widened body at the closed-form SDF
    // clearance of the cone's own axis. A body already wider stays as placed.
    let clampSdf: ReturnType<typeof getOrCreateCollisionSdf> | undefined;
    const getClampSdf = () => {
        if (!collisionMesh) return null;
        if (clampSdf === undefined) clampSdf = getOrCreateCollisionSdf(collisionMesh);
        return clampSdf;
    };
    const clearBodyOf = (c: ContactCone, rContact: number): number => {
        const sdf = getClampSdf();
        if (!sdf) return Number.POSITIVE_INFINITY;
        const sweep = contactConeSweepOf(c);
        return 2 * maxClearConeBodyRadiusMm(sdf, sweep.start, sweep.end, rContact);
    };
    const clampWidenedBody = (c: ContactCone, rContact: number, desired: number, current: number): number => {
        if (!collisionMesh || desired <= current + 1e-6) return desired;
        const clearBody = clearBodyOf(c, rContact);
        return Math.max(current, Math.min(desired, clearBody));
    };
    const syncCone = (
        cone: ContactCone | undefined,
        hostDia: number | undefined,
        constrainSocket?: (candidateSocket: Vec3) => ConeNudgeSocketConstraintResult | null,
    ): { cone: ContactCone | undefined; nudgedSocket?: Vec3; nudgedSocketT?: number } => {
        const body = cone?.profile?.bodyDiameterMm;
        if (!cone || body === undefined || hostDia === undefined) return { cone };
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
        const minStructuralBodyMm = minStructuralConeBodyMm(nextContact, cappedHostDia);
        // Never silently crush an existing >= 0.45 mm cone down to contactDiameterMm
        // on a grazing rim check while strictly honoring M-C2a (body <= cappedHostDia).
        const structuralFloorBody = Math.min(
            cappedHostDia,
            Math.max(
                nextContact,
                body >= minStructuralBodyMm - 1e-6 ? minStructuralBodyMm : Math.min(body, minStructuralBodyMm),
            ),
        );
        // The body diameter is also a geometric constraint: on a leaning cone
        // the socket rim rises by (body / 2) * lean. Cap the body to the
        // largest rim that still sits below the contact, attempting one -Z /
        // open-SDF-gradient axis nudge before shrinking below minStructuralBodyMm.
        const originalSocket = getFinalSocketPosition(cone);
        let activeCone = cone;
        let activeSocket = originalSocket;
        let nudgedSocket: Vec3 | undefined;
        let nudgedSocketT: number | undefined;
        let didNudge = false;

        let maxBody = maxConeBodyDiameterForContact({
            coneAxis: cone.normal,
            socketPos: originalSocket,
            tipPos: cone.pos,
        }) - 0.005;
        const initialClearBody = collisionMesh ? clearBodyOf(cone, nextContact / 2) : Number.POSITIVE_INFINITY;
        if (maxBody < minStructuralBodyMm || initialClearBody < minStructuralBodyMm) {
            const nudged = attemptStructuralConeAxisNudge({
                cone,
                originalSocket,
                nextContact,
                cappedHostDia,
                minStructuralBodyMm,
                baseMaxBody: maxBody,
                baseClearBody: initialClearBody,
                collisionMesh,
                sdf: getClampSdf(),
                constrainSocket,
            });
            if (nudged) {
                activeCone = nudged.cone;
                activeSocket = nudged.socket;
                nudgedSocket = nudged.socket;
                nudgedSocketT = nudged.socketT;
                maxBody = nudged.maxBody;
                didNudge = true;
            }
        }

        const candidateBody = Math.max(
            nextContact,
            structuralFloorBody,
            clampWidenedBody(activeCone, nextContact / 2, Math.min(cappedHostDia, maxBody), body),
        );
        if (!didNudge && Math.abs(body - candidateBody) <= 1e-6 && Math.abs(contact - nextContact) <= 1e-6) {
            return { cone };
        }
        changed = true;
        const resized: ContactCone = {
            ...activeCone,
            profile: { ...activeCone.profile, bodyDiameterMm: candidateBody, contactDiameterMm: nextContact },
        };
        if (!activeCone.surfaceNormal) {
            return { cone: resized, nudgedSocket, nudgedSocketT };
        }
        let recomputed = recomputeContactConeForMovedDisk(
            resized,
            activeCone.pos,
            activeCone.surfaceNormal,
            activeSocket,
            collisionMesh,
        );
        let recomputedMaxBody = maxConeBodyDiameterForContact({
            coneAxis: recomputed.normal,
            socketPos: getFinalSocketPosition(recomputed),
            tipPos: recomputed.pos,
        }) - 0.005;
        if (!didNudge && recomputedMaxBody < minStructuralBodyMm) {
            const recomputedClearBody = collisionMesh
                ? clearBodyOf(recomputed, nextContact / 2)
                : Number.POSITIVE_INFINITY;
            const nudged = attemptStructuralConeAxisNudge({
                cone: recomputed,
                originalSocket: activeSocket,
                nextContact,
                cappedHostDia,
                minStructuralBodyMm,
                baseMaxBody: recomputedMaxBody,
                baseClearBody: recomputedClearBody,
                collisionMesh,
                sdf: getClampSdf(),
                constrainSocket,
            });
            if (nudged) {
                recomputed = nudged.cone;
                recomputedMaxBody = nudged.maxBody;
                nudgedSocket = nudged.socket;
                nudgedSocketT = nudged.socketT;
            }
        }
        const nextBody = Math.max(
            nextContact,
            structuralFloorBody,
            clampWidenedBody(recomputed, nextContact / 2, Math.min(cappedHostDia, recomputedMaxBody), body),
        );
        if (Math.abs(recomputed.profile.bodyDiameterMm - nextBody) <= 1e-6) {
            return { cone: recomputed, nudgedSocket, nudgedSocketT };
        }
        return {
            cone: {
                ...recomputed,
                profile: { ...recomputed.profile, bodyDiameterMm: nextBody },
            },
            nudgedSocket,
            nudgedSocketT,
        };
    };

    const nextTrunks: SupportState['trunks'] = { ...draft.trunks };
    for (const [tid, t] of Object.entries(draft.trunks)) {
        if (modelId !== undefined && t.modelId !== modelId) continue;
        const topSeg = t.segments[t.segments.length - 1];
        const synced = syncCone(
            t.contactCone,
            topSeg?.diameter,
            makeSegmentSocketConstraint(draft, t, topSeg, knotsBySegmentId, collisionMesh),
        );
        const cone = synced.cone;
        if (cone && cone !== t.contactCone) {
            const nextSegments = synced.nudgedSocket && topSeg?.topJoint
                ? t.segments.map((seg, i) => (
                    i === t.segments.length - 1
                        ? { ...seg, topJoint: { ...seg.topJoint!, pos: synced.nudgedSocket! } }
                        : seg
                ))
                : t.segments;
            nextTrunks[tid] = {
                ...t,
                segments: nextSegments,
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
    const preserveWidenedLeafBodies = options?.preserveWidenedLeafBodies === true;
    const clampedLeafKnotIds = new Set<string>();
    let nextKnots: SupportState['knots'] | null = null;
    const nextLeaves: SupportState['leaves'] = { ...draft.leaves };
    for (const [lid, l] of Object.entries(draft.leaves)) {
        if (modelId !== undefined && l.modelId !== modelId) continue;
        const knot = (nextKnots ?? draft.knots)[l.parentKnotId];
        if (!knot) continue;
        const hostDia = diameterBySegmentId.get(knot.parentShaftId);
        if (hostDia === undefined) continue;
        // Cap leaf cone body diameter to member proportions (matching hosted
        // branches via memberHostShaftRatio) so detail leaves never bloat into
        // full thickened trunk diameter clubs (e.g. Ø1.35–1.60 mm).
        const targetBodyDia = Math.min(
            hostDia,
            Math.max(bandShaftDia, Math.round(hostDia * memberRatio * 1000) / 1000),
        );
        const currentBodyDia = l.contactCone?.profile?.bodyDiameterMm;
        const leafBodyDia = preserveWidenedLeafBodies && currentBodyDia !== undefined
            ? Math.min(hostDia, Math.max(currentBodyDia, targetBodyDia))
            : targetBodyDia;
        const synced = syncCone(
            l.contactCone,
            leafBodyDia,
            makeLeafSocketConstraint(draft, l, knotUserCount),
        );
        const cone = synced.cone;
        if (cone && cone !== l.contactCone) {
            nextLeaves[lid] = {
                ...l,
                contactCone: cone,
                settingsCodeHex: reencodeConeSettingsHex(
                    l.settingsCodeHex,
                    cone,
                    cone.profile.bodyDiameterMm,
                ),
            };
            if (synced.nudgedSocket) {
                nextKnots ??= { ...draft.knots };
                nextKnots[l.parentKnotId] = {
                    ...knot,
                    pos: synced.nudgedSocket,
                    ...(synced.nudgedSocketT !== undefined ? { t: synced.nudgedSocketT } : {}),
                };
            }
            if (preserveWidenedLeafBodies && currentBodyDia !== undefined && cone.profile.bodyDiameterMm < currentBodyDia - 1e-6) {
                clampedLeafKnotIds.add(l.parentKnotId);
            }
        }
    }

    if (clampedLeafKnotIds.size > 0) {
        for (const knotId of clampedLeafKnotIds) {
            const knot = (nextKnots ?? draft.knots)[knotId];
            if (!knot) continue;
            const hostDia = diameterBySegmentId.get(knot.parentShaftId);
            if (hostDia === undefined) continue;
            let maxDemand = hostDia + REINFORCE_JOINT_OFFSET_MM;
            for (const otherLeaf of Object.values(nextLeaves)) {
                if (otherLeaf.parentKnotId === knotId) {
                    maxDemand = Math.max(
                        maxDemand,
                        (otherLeaf.contactCone?.profile?.bodyDiameterMm ?? 0) + REINFORCE_JOINT_OFFSET_MM,
                    );
                }
            }
            for (const branch of Object.values(draft.branches)) {
                if (branch.parentKnotId === knotId) {
                    maxDemand = Math.max(
                        maxDemand,
                        (branch.segments[0]?.diameter ?? 0) + REINFORCE_JOINT_OFFSET_MM,
                    );
                }
            }
            for (const brace of Object.values(draft.braces ?? {})) {
                if (brace.startKnotId === knotId || brace.endKnotId === knotId) {
                    maxDemand = Math.max(
                        maxDemand,
                        (brace.profile?.diameter ?? 0) + REINFORCE_JOINT_OFFSET_MM,
                    );
                }
            }
            for (const kickstand of Object.values(draft.kickstands ?? {})) {
                if (kickstand.hostKnotId === knotId) {
                    maxDemand = Math.max(
                        maxDemand,
                        (kickstand.segments?.[kickstand.segments.length - 1]?.diameter ?? 0) + REINFORCE_JOINT_OFFSET_MM,
                    );
                }
            }
            if ((knot.diameter ?? 0) > maxDemand + 1e-6) {
                nextKnots ??= { ...draft.knots };
                nextKnots[knotId] = { ...knot, diameter: maxDemand };
                changed = true;
            }
        }
    }

    const nextBranches: SupportState['branches'] = { ...draft.branches };
    for (const [bid, b] of Object.entries(draft.branches)) {
        if (modelId !== undefined && b.modelId !== modelId) continue;
        const lastSeg = b.segments[b.segments.length - 1];
        const synced = syncCone(
            b.contactCone,
            lastSeg?.diameter,
            makeSegmentSocketConstraint(draft, b, lastSeg, knotsBySegmentId, collisionMesh),
        );
        const cone = synced.cone;
        if (cone && cone !== b.contactCone) {
            const nextSegments = synced.nudgedSocket && lastSeg?.topJoint
                ? b.segments.map((seg, i) => (
                    i === b.segments.length - 1
                        ? { ...seg, topJoint: { ...seg.topJoint!, pos: synced.nudgedSocket! } }
                        : seg
                ))
                : b.segments;
            nextBranches[bid] = {
                ...b,
                segments: nextSegments,
                contactCone: cone,
                settingsCodeHex: reencodeConeSettingsHex(
                    b.settingsCodeHex,
                    cone,
                    lastSeg?.diameter,
                ),
            };
        }
    }

    const nextStumps: SupportState['stumps'] = { ...(draft.stumps ?? {}) };
    for (const [sid, s] of Object.entries(draft.stumps ?? {})) {
        if (modelId !== undefined && s.modelId !== modelId) continue;
        const cone = s.contactCone;
        if (!cone?.profile) continue;
        const hasSegs = s.segments.length > 0;
        const topSeg = hasSegs ? s.segments[s.segments.length - 1]! : undefined;
        const hostDia = topSeg ? topSeg.diameter : s.rootTopDiameter;
        const curBody = cone.profile.bodyDiameterMm;
        const curContact = cone.profile.contactDiameterMm ?? 0;
        const clampedBody = Math.min(curBody, Math.max(curContact, hostDia));
        const requiredHostDia = Math.max(hostDia, clampedBody);
        const minBaseJointDia = (hasSegs ? Math.max(s.segments[0]!.diameter, s.segments.length === 1 ? requiredHostDia : s.segments[0]!.diameter) : requiredHostDia) + JOINT_DIAMETER_OFFSET_MM;
        const needBodyClamp = Math.abs(clampedBody - curBody) > 1e-6;
        const needHostWiden = requiredHostDia > hostDia + 1e-6;
        const needBaseJointWiden = Boolean(s.joint && s.joint.diameter < minBaseJointDia - 1e-6);
        const needSegJointWiden = hasSegs && s.segments.some((seg, idx) => {
            const segDia = idx === s.segments.length - 1 ? Math.max(seg.diameter, requiredHostDia) : seg.diameter;
            const minJointDia = segDia + JOINT_DIAMETER_OFFSET_MM;
            return (seg.topJoint && seg.topJoint.diameter < minJointDia - 1e-6)
                || (seg.bottomJoint && seg.bottomJoint.diameter < minJointDia - 1e-6);
        });
        if (!needBodyClamp && !needHostWiden && !needBaseJointWiden && !needSegJointWiden) continue;
        changed = true;
        const nextSegments = hasSegs
            ? s.segments.map((seg, idx) => {
                const segDia = idx === s.segments.length - 1 ? Math.max(seg.diameter, requiredHostDia) : seg.diameter;
                const minJointDia = segDia + JOINT_DIAMETER_OFFSET_MM;
                return {
                    ...seg,
                    diameter: segDia,
                    ...(seg.bottomJoint ? { bottomJoint: { ...seg.bottomJoint, diameter: Math.max(seg.bottomJoint.diameter, minJointDia) } } : {}),
                    ...(seg.topJoint ? { topJoint: { ...seg.topJoint, diameter: Math.max(seg.topJoint.diameter, minJointDia) } } : {}),
                };
            })
            : s.segments;
        const firstSegDia = nextSegments[0]?.diameter ?? requiredHostDia;
        const nextRootTopDiameter = Math.max(s.rootTopDiameter, firstSegDia);
        const nextJoint = s.joint
            ? { ...s.joint, diameter: Math.max(s.joint.diameter, firstSegDia + JOINT_DIAMETER_OFFSET_MM) }
            : s.joint;
        const nextCone: ContactCone = needBodyClamp
            ? { ...cone, profile: { ...cone.profile, bodyDiameterMm: clampedBody } }
            : cone;
        nextStumps[sid] = {
            ...s,
            rootTopDiameter: nextRootTopDiameter,
            rootBaseDiameter: Math.max(s.rootBaseDiameter, nextRootTopDiameter),
            joint: nextJoint,
            segments: nextSegments,
            contactCone: nextCone,
            settingsCodeHex: reencodeConeSettingsHex(s.settingsCodeHex, nextCone, firstSegDia),
        };
    }

    if (!changed) return draft;
    return {
        ...draft,
        trunks: nextTrunks,
        leaves: nextLeaves,
        branches: nextBranches,
        stumps: nextStumps,
        ...(nextKnots ? { knots: nextKnots } : {}),
    };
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

export function applyEdgeSafeguardsToDraftCones(
    draft: SupportState,
    modelId: string,
    mesh: THREE.Mesh,
    effective: { mode: PlacementNormalSynthesisMode },
): { draft: SupportState; concaveFloorCount: number } {
    let changed = false;
    let concaveFloorCount = 0;
    const { knotsBySegmentId, knotUserCount } = buildDraftKnotOwnershipMaps(draft);
    let safeguardSdf: ReturnType<typeof getOrCreateCollisionSdf> | undefined;
    const getSafeguardSdf = () => {
        if (safeguardSdf === undefined) safeguardSdf = getOrCreateCollisionSdf(mesh);
        return safeguardSdf;
    };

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

    const safeguardCone = (
        cone: ContactCone,
        fixedSocketPos: Vec3,
        hostDiaMm?: number,
        constrainSocket?: (candidateSocket: Vec3) => ConeNudgeSocketConstraintResult | null,
    ): { cone: ContactCone; nudgedSocket?: Vec3; nudgedSocketT?: number } => {
        const cornerMeta = resolveCornerMeta(cone);
        const needsCornerSafeguard =
            (cornerMeta.isConcave && cornerMeta.thetaSpreadRad >= EDGE_SAFEGUARD_MIN_CONCAVE_RAD)
            || cornerMeta.thetaSpreadRad >= EDGE_SAFEGUARD_MIN_SWEEP_RAD;
        if (!needsCornerSafeguard) {
            return { cone: applyConeThinWallPenetrationCap(cone, mesh) };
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

        const existingBody = cone.profile.bodyDiameterMm;
        const rawHostDia = hostDiaMm ?? existingBody;
        const cappedHostDia = cone.profile.maxBodyDiameterMm !== undefined
            ? Math.min(rawHostDia, cone.profile.maxBodyDiameterMm)
            : rawHostDia;
        const contactDia = recomputed.profile.contactDiameterMm;
        const minStructuralBodyMm = minStructuralConeBodyMm(contactDia, cappedHostDia);
        const structuralFloorBody = Math.min(
            cappedHostDia,
            Math.max(
                contactDia,
                existingBody >= minStructuralBodyMm - 1e-6
                    ? minStructuralBodyMm
                    : Math.min(existingBody, minStructuralBodyMm),
            ),
        );

        let recomputedMaxBody = maxConeBodyDiameterForContact({
            coneAxis: recomputed.normal,
            socketPos: getFinalSocketPosition(recomputed),
            tipPos: recomputed.pos,
        }) - 0.005;
        const sdf = getSafeguardSdf();
        const recomputedSweep = contactConeSweepOf(recomputed);
        const recomputedClearBody = sdf
            ? 2 * maxClearConeBodyRadiusMm(sdf, recomputedSweep.start, recomputedSweep.end, contactDia * 0.5)
            : Number.POSITIVE_INFINITY;
        let nudgedSocket: Vec3 | undefined;
        let nudgedSocketT: number | undefined;
        if (recomputedMaxBody < minStructuralBodyMm || recomputedClearBody < minStructuralBodyMm) {
            const nudged = attemptStructuralConeAxisNudge({
                cone: recomputed,
                originalSocket: fixedSocketPos,
                nextContact: contactDia,
                cappedHostDia,
                minStructuralBodyMm,
                baseMaxBody: recomputedMaxBody,
                baseClearBody: recomputedClearBody,
                collisionMesh: mesh,
                sdf,
                recomputeOpts: { edgeSafeguards: true, cornerMeta },
                constrainSocket,
            });
            if (nudged) {
                recomputed = nudged.cone;
                recomputedMaxBody = nudged.maxBody;
                nudgedSocket = nudged.socket;
                nudgedSocketT = nudged.socketT;
            }
        }
        const clampedBody = Math.max(
            structuralFloorBody,
            Math.min(cappedHostDia, recomputed.profile.bodyDiameterMm, recomputedMaxBody),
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

        return { cone: recomputed, nudgedSocket, nudgedSocketT };
    };

    const trunks = draft.trunks ?? {};
    let trunksChanged = false;
    const nextTrunks: SupportState['trunks'] = { ...trunks };
    for (const [tid, t] of Object.entries(trunks)) {
        if (t.modelId !== modelId || !t.contactCone) continue;
        const topSeg = t.segments[t.segments.length - 1];
        const fixedSocket = topSeg?.topJoint?.pos ?? getFinalSocketPosition(t.contactCone);
        const safeguarded = safeguardCone(
            t.contactCone,
            fixedSocket,
            topSeg?.diameter,
            makeSegmentSocketConstraint(draft, t, topSeg, knotsBySegmentId, mesh),
        );
        const nextCone = safeguarded.cone;
        if (nextCone !== t.contactCone) {
            changed = true;
            trunksChanged = true;
            const bodyChanged = Math.abs(nextCone.profile.bodyDiameterMm - t.contactCone.profile.bodyDiameterMm) > 1e-6;
            const nextSegments = safeguarded.nudgedSocket && topSeg?.topJoint
                ? t.segments.map((seg, i) => (
                    i === t.segments.length - 1
                        ? { ...seg, topJoint: { ...seg.topJoint!, pos: safeguarded.nudgedSocket! } }
                        : seg
                ))
                : t.segments;
            nextTrunks[tid] = {
                ...t,
                segments: nextSegments,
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
        if (b.modelId !== modelId || !b.contactCone) continue;
        const topSeg = b.segments[b.segments.length - 1];
        const fixedSocket = topSeg?.topJoint?.pos ?? getFinalSocketPosition(b.contactCone);
        const safeguarded = safeguardCone(
            b.contactCone,
            fixedSocket,
            topSeg?.diameter,
            makeSegmentSocketConstraint(draft, b, topSeg, knotsBySegmentId, mesh),
        );
        const nextCone = safeguarded.cone;
        if (nextCone !== b.contactCone) {
            changed = true;
            branchesChanged = true;
            const bodyChanged = Math.abs(nextCone.profile.bodyDiameterMm - b.contactCone.profile.bodyDiameterMm) > 1e-6;
            const nextSegments = safeguarded.nudgedSocket && topSeg?.topJoint
                ? b.segments.map((seg, i) => (
                    i === b.segments.length - 1
                        ? { ...seg, topJoint: { ...seg.topJoint!, pos: safeguarded.nudgedSocket! } }
                        : seg
                ))
                : b.segments;
            nextBranches[bid] = {
                ...b,
                segments: nextSegments,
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
    let nextKnots: SupportState['knots'] | null = null;
    let leavesChanged = false;
    const nextLeaves: SupportState['leaves'] = { ...leaves };
    for (const [lid, l] of Object.entries(leaves)) {
        if (l.modelId !== modelId) continue;
        const knot = knots[l.parentKnotId];
        const hostSeg = knot ? findHostSegment(draft, knot.parentShaftId)?.segment as Segment | undefined : undefined;
        const fixedSocket = knot?.pos ?? getFinalSocketPosition(l.contactCone);
        const safeguarded = safeguardCone(
            l.contactCone,
            fixedSocket,
            hostSeg?.diameter,
            makeLeafSocketConstraint(draft, l, knotUserCount),
        );
        const nextCone = safeguarded.cone;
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
            if (safeguarded.nudgedSocket && knot) {
                nextKnots ??= { ...knots };
                nextKnots[l.parentKnotId] = {
                    ...knot,
                    pos: safeguarded.nudgedSocket,
                    ...(safeguarded.nudgedSocketT !== undefined ? { t: safeguarded.nudgedSocketT } : {}),
                };
            }
        }
    }

    const stumps = draft.stumps ?? {};
    let stumpsChanged = false;
    const nextStumps: SupportState['stumps'] = { ...stumps };
    for (const [spid, sp] of Object.entries(stumps)) {
        if (sp.modelId !== modelId) continue;
        const topSeg = sp.segments[sp.segments.length - 1];
        const fixedSocket = topSeg?.topJoint?.pos ?? sp.joint?.pos ?? getFinalSocketPosition(sp.contactCone);
        const nextCone = safeguardCone(sp.contactCone, fixedSocket, topSeg?.diameter ?? sp.rootTopDiameter).cone;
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
            ...(nextKnots ? { knots: nextKnots } : {}),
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

/**
 * True when any shaft segment of a host support pierces the model mesh within
 * `radius + HOST_SHAFT_CLEARANCE_MARGIN_MM`. Checks each segment's actual
 * `bottomJoint -> topJoint` endpoints without pulling routed intermediate knees
 * sideways toward `contactCone.pos`.
 */
function isHostShaftBlocked(
    entity: {
        segments: ReadonlyArray<{
            diameter?: number;
            bottomJoint?: { pos: Vec3 } | null;
            topJoint?: { pos: Vec3 } | null;
        }>;
        contactCone?: { pos: Vec3 };
    },
    mesh: THREE.Mesh,
): boolean {
    const tip = entity.contactCone?.pos;
    for (const seg of entity.segments) {
        const start = seg.bottomJoint?.pos;
        const end = seg.topJoint?.pos;
        if (!start || !end) continue;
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
        const radius = (seg.diameter ?? 1.0) / 2;
        if (isShaftBlocked(start, checkEnd, radius + HOST_SHAFT_CLEARANCE_MARGIN_MM, mesh)) {
            return true;
        }
    }
    return false;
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

    // Host shafts that pierce the mesh (zig-zag pillars that crash) — cull the whole pillar
    if (mesh) {
        // Every host type, not trunks by name: a blocked pillar is a blocked
        // pillar whatever type built it.
        for (const { hostTypeId, hostId, entity } of collectHostEntities(nextDraft)) {
            if (modelId !== undefined && entity.modelId !== modelId) continue;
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
    const checkAttachment = (
        id: string,
        kind: ShaftHostedMemberTypeId,
        knotField: string,
        member: ShaftHostedMemberEntity,
        tipPos: { x: number; y: number; z: number } | undefined,
    ) => {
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
        const host = findHostSegment(nextDraft, knot.parentShaftId);
        if (!host) {
            // parentShaftId is an entity id or a missing segment (legacy or deleted host)
            const entityExists = collectHostEntities(nextDraft).some((h) => h.hostId === knot.parentShaftId);
            const reason = entityExists ? 'missingSegment' as const : 'missingHost' as const;
            orphans.push({ id, kind, reason, hostId: knot.parentShaftId, knotId: knot.id, detail: `knot ${knot.id} parent ${knot.parentShaftId}` });
            return false;
        }
        const seg = host.segment;
        const owner = hostEntityOf(nextDraft, host.hostTypeId, host.hostId);
        const span = owner ? hostSegmentSpan(nextDraft, owner, seg) : null;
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
                    blocked = contactConeCollides(knot.pos, { pos: cone.pos, normal, surfaceNormal }, mesh);
                } else if (mesh) {
                    blocked = isShaftBlocked(knot.pos, tipPos, 0.2, mesh);
                }
            } else {
                if (mesh) {
                    blocked = branchCollidesWithSDF(member, mesh);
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
            const renderedCone = member.contactCone;
            if (renderedCone?.normal) {
                const coneLeanDeg = renderedConeLeanFromVerticalDeg(renderedCone.normal);
                if (isRenderedConeSideWall(renderedCone.normal)) {
                    orphans.push({
                        id,
                        kind,
                        reason: 'blocked',
                        hostId: host.hostId,
                        knotId: knot.id,
                        detail: `horizontal side-wall cone ${coneLeanDeg.toFixed(1)}° > ${MAX_SIDE_WALL_CONTACT_LEAN_DEG}°`,
                    });
                    return false;
                }
                const bodyDia = renderedCone.profile?.bodyDiameterMm;
                if (bodyDia !== undefined && bodyDia < 0.45 - 1e-6 && coneLeanDeg > 60 + 1e-6) {
                    orphans.push({
                        id,
                        kind,
                        reason: 'blocked',
                        hostId: host.hostId,
                        knotId: knot.id,
                        detail: `twig-collapsed cone Ø${bodyDia.toFixed(2)}mm at ${coneLeanDeg.toFixed(1)}° > 60°`,
                    });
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
                const host = findHostSegment(nextDraft, knot.parentShaftId);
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
    if (isHostShaftBlocked(trunkBuilt.trunk, resolvedMesh)) {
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
): boolean {
    const directXy = Math.max(0.30, 0.5 * tipContactDiameterMm + 0.14);
    const directXySq = directXy * directXy;
    const flankXy = Math.max(0.46, 1.55 * tipContactDiameterMm);
    const flankXySq = flankXy * flankXy;
    for (const tip of tips) {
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
    }
    return false;
}

function isProtectedDiscreteIslandCoveredByTips(
    island: DetectedIsland,
    tips: ReadonlyArray<{ x: number; y: number; z: number }>,
    tipContactDiameterMm: number,
    mesh?: THREE.Mesh,
): boolean {
    const apexes = island.subApexes && island.subApexes.length > 0
        ? [island.contact, ...island.subApexes]
        : [island.contact];
    for (const ap of apexes) {
        if (!isProtectedApexCoveredByTips(ap, tips, tipContactDiameterMm, mesh)) {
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
): {
    islandsCovered: number;
    islandsUncovered: number;
    areaCoverage: number;
    supportedIds: Set<string>;
    coveredArea: number;
    totalArea: number;
} {
    const supportedIds = new Set<string>();
    const SUPPORT_COVERAGE_RADIUS_MM = 4.0;
    const spikeTwigExclude = spikeTwigEntityIds.size > 0 ? { excludeEntityIds: spikeTwigEntityIds } : undefined;
    const allTips = collectContactPositions(currentDraft, modelId, { includeNonBridgingTwigs: true });
    const nonSpikeTwigAnalyticsTips = spikeTwigExclude
        ? collectContactPositions(currentDraft, modelId, spikeTwigExclude)
        : collectContactPositions(currentDraft, modelId);

    let coveredArea = 0;
    let totalArea = 0;
    for (const island of islands) {
        const area = island.areaMm2 ?? 0;
        totalArea += area;
        const tipsForIsland = (island.source === 'overhang' || island.coveredByOverhangId !== undefined || island.startIsland === true)
            ? nonSpikeTwigAnalyticsTips
            : allTips;
        let fraction: number;
        if (placementPolicy && isPolicyProtectedIsland(island, placementPolicy) && island.source !== 'overhang') {
            fraction = isProtectedDiscreteIslandCoveredByTips(
                island,
                tipsForIsland,
                placementPolicy.tipContactDiameterMm,
                resolvedMesh,
            ) ? 1 : 0;
        } else if (island.contactVoxels && island.contactVoxels.count > 0) {
            fraction = computeRegionCoverage(island, tipsForIsland, coverageRadiusForRegion(island, SUPPORT_COVERAGE_RADIUS_MM), resolvedMesh);
        } else {
            const pointCovR = SUPPORT_COVERAGE_RADIUS_MM;
            const pointCovR2 = pointCovR * pointCovR;
            let hit = false;
            for (const tip of tipsForIsland) {
                const dx = island.contact.x - tip.x;
                const dy = island.contact.y - tip.y;
                const dz = island.contact.z - tip.z;
                if (dx * dx + dy * dy + dz * dz <= pointCovR2) {
                    hit = true;
                    break;
                }
            }
            fraction = hit ? 1 : 0;
        }
        coveredArea += area * fraction;
        if (fraction >= 0.9) supportedIds.add(island.id);
    }
    return {
        islandsCovered: supportedIds.size,
        islandsUncovered: islands.length - supportedIds.size,
        areaCoverage: totalArea > 0 ? coveredArea / totalArea : 0,
        supportedIds,
        coveredArea,
        totalArea,
    };
}

/**
 * Order consolidation host pillars top-down by tip Z. When `symmetricConsolidation`
 * is enabled, hosts within `<= 0.25 mm` Z bands tie-break deterministically by
 * radial XY distance from `centroidXY` (or mean host XY), then `(x, y)` sweep
 * order so bilateral symmetric tips process consecutively into matched pairs.
 */
export function sortTopDownConsolidationHosts<T extends { entity: { contactCone?: { pos: Vec3 } } }>(
    hosts: T[],
    options?: { symmetricConsolidation?: boolean; centroidXY?: { x: number; y: number } },
): T[] {
    hosts.sort((a, b) => (b.entity.contactCone?.pos.z ?? 0) - (a.entity.contactCone?.pos.z ?? 0));
    if (!options?.symmetricConsolidation || hosts.length <= 1) {
        return hosts;
    }
    let cx = options.centroidXY?.x ?? 0;
    let cy = options.centroidXY?.y ?? 0;
    if (!options.centroidXY) {
        let sumX = 0;
        let sumY = 0;
        let count = 0;
        for (const h of hosts) {
            const p = h.entity.contactCone?.pos;
            if (!p) continue;
            sumX += p.x;
            sumY += p.y;
            count++;
        }
        if (count > 0) {
            cx = sumX / count;
            cy = sumY / count;
        }
    }
    const out: T[] = [];
    let i = 0;
    while (i < hosts.length) {
        const bandHeadZ = hosts[i].entity.contactCone?.pos.z ?? 0;
        let j = i + 1;
        while (j < hosts.length && bandHeadZ - (hosts[j].entity.contactCone?.pos.z ?? 0) <= 0.25) {
            j++;
        }
        if (j - i > 1) {
            const band = hosts.slice(i, j);
            band.sort((a, b) => {
                const ap = a.entity.contactCone?.pos;
                const bp = b.entity.contactCone?.pos;
                const ax = ap?.x ?? 0;
                const ay = ap?.y ?? 0;
                const bx = bp?.x ?? 0;
                const by = bp?.y ?? 0;
                const radDiff = Math.hypot(ax - cx, ay - cy) - Math.hypot(bx - cx, by - cy);
                if (Math.abs(radDiff) > 1e-6) return radDiff;
                if (Math.abs(ax - bx) > 1e-6) return ax - bx;
                if (Math.abs(ay - by) > 1e-6) return ay - by;
                return (bp?.z ?? 0) - (ap?.z ?? 0);
            });
            out.push(...band);
        } else {
            out.push(hosts[i]);
        }
        i = j;
    }
    hosts.splice(0, hosts.length, ...out);
    return hosts;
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
        getHostAttachmentCount?: (hostTypeId: SupportTypeId, hostId: string) => number;
        getHostSiblings?: (hostId: string) => ReadonlyArray<{ z: number; ux: number; uy: number; dz?: number }> | undefined;
    },
): FanLeafResult {
    if (shaftPoints.length === 0) {
        return { ok: false, reason: 'noHost' };
    }

    const minFanKnotZ = tipOptions?.minKnotZ
        ?? (origin === 'overhang' && knotIdPrefix.startsWith('auto-con-')
            ? effectiveRootsTopZForModel(modelId, autoSettings) + 1.5
            : 0);
    const eligibleShaftPoints = minFanKnotZ > 0
        ? shaftPoints.filter((sp) => sp.pos.z >= minFanKnotZ)
        : shaftPoints;
    if (eligibleShaftPoints.length === 0) {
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
    type ResolvedSurfaceNormal = ReturnType<typeof resolveSurfaceNormal>;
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
        let scanHostId: string | null = null;
        let scanHostModelId: string | undefined;
        for (const sp of eligibleShaftPoints) {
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

    const candidates: Array<{ sp: FanShaftPoint; dist2: number; angleDeg: number; reuseKnotId?: string; knotScoreBonusMm?: number }> = [];
    const rescue: Array<{ sp: FanShaftPoint; dist2: number; angleDeg: number; reuseKnotId?: string; knotScoreBonusMm?: number }> = [];
    let refusal: FanLeafRefusal = 'noHost';
    let nearestHostMm = Infinity;
    let nearestSteepMm = Infinity;
    let steepAngleDeg = Infinity;

    const symmetricConsolidation = autoSettings?.debugSymmetricLeafConsolidation === true;
    const useContinuousNearest = hostOrder === 'nearest' && eligibleShaftPoints.some((s) => s.segmentId !== undefined);
    if (useContinuousNearest) {
        const combinedExcludedCandidates = excludeHostIds && excludeCandidateHosts
            ? new Set<string>([...excludeHostIds, ...excludeCandidateHosts])
            : (excludeHostIds ?? excludeCandidateHosts);
        const continuous = collectContinuousAndKnottedCandidates({
            shaftPoints: eligibleShaftPoints,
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
            symmetricConsolidation,
        });
        const passesMinKnotZ = (c: { sp: FanShaftPoint; reuseKnotId?: string }) => {
            if (!(minFanKnotZ > 0)) return true;
            const knotZ = c.reuseKnotId ? (draft.knots?.[c.reuseKnotId]?.pos.z ?? c.sp.pos.z) : c.sp.pos.z;
            return knotZ >= minFanKnotZ - 1e-4;
        };
        candidates.push(...continuous.candidates.filter(passesMinKnotZ));
        rescue.push(...continuous.rescue.filter(passesMinKnotZ));
        refusal = continuous.refusal;
        nearestHostMm = continuous.nearestHostMm;
        nearestSteepMm = continuous.nearestSteepMm;
        steepAngleDeg = continuous.steepAngleDeg;
    } else {
        let currentHostId: string | null = null;
        let currentHostModelId: string | undefined;
        let currentHostIsGrid = false;

        for (const sp of eligibleShaftPoints) {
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

            if (minFanKnotZ > 0 && sp.pos.z < minFanKnotZ) continue;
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

    // Lazy per-host sibling lookup shared between steepest crown spreading and
    // symmetric consolidation soft scoring (zero cost when unused).
    let siblingsByHost: Map<string, Array<{ z: number; ux: number; uy: number; dz?: number }>> | null = null;
    const getSiblingsForHost = (hId: string): ReadonlyArray<{ z: number; ux: number; uy: number; dz?: number }> | undefined => {
        if (tipOptions?.getHostSiblings) {
            return tipOptions.getHostSiblings(hId);
        }
        if (!siblingsByHost) {
            siblingsByHost = new Map<string, Array<{ z: number; ux: number; uy: number; dz?: number }>>();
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
                for (const [mId, member] of Object.entries(coll)) {
                    if (mId === excludeMemberId || member.modelId !== modelId) continue;
                    const knotId = memberKnotId(member, knotField);
                    const knot = knotId ? knots[knotId] : undefined;
                    const tip = member.contactCone?.pos;
                    if (!knot || !tip) continue;
                    const ownerId = hostBySegmentId.get(knot.parentShaftId);
                    if (!ownerId) continue;
                    const ox = tip.x - knot.pos.x;
                    const oy = tip.y - knot.pos.y;
                    const oLen = Math.hypot(ox, oy);
                    if (oLen < 1e-4) continue;
                    const list = siblingsByHost.get(ownerId);
                    const entry = { z: knot.pos.z, ux: ox / oLen, uy: oy / oLen, dz: tip.z - knot.pos.z };
                    if (list) list.push(entry);
                    else siblingsByHost.set(ownerId, [entry]);
                }
            }
        }
        return siblingsByHost.get(hId);
    };

    // Spread crowded fan crowns around each host: penalize candidate spots sitting
    // close in Z AND aligned in azimuth with an already attached sibling leaf/branch.
    const crowdPenaltyByIndex = new Float64Array(candidates.length);
    if (hostOrder === 'steepest' && candidates.length > 1) {
        const cosSector = Math.cos((45 * Math.PI) / 180);
        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            const sibs = getSiblingsForHost(c.sp.hostId);
            if (!sibs || sibs.length === 0) continue;
            const lx = effectiveTarget.x - c.sp.pos.x;
            const ly = effectiveTarget.y - c.sp.pos.y;
            const lLen = Math.hypot(lx, ly);
            if (lLen < 1e-4) continue;
            const ux = lx / lLen;
            const uy = ly / lLen;
            let penalty = 0;
            for (const sib of sibs) {
                if (Math.abs(sib.z - c.sp.pos.z) <= 1.2 && (ux * sib.ux + uy * sib.uy) >= cosSector) {
                    penalty += 3.5;
                }
            }
            crowdPenaltyByIndex[i] = penalty;
        }
    }

    let rankedCandidates: Array<{ sp: FanShaftPoint; dist2: number; angleDeg: number; reuseKnotId?: string; knotScoreBonusMm?: number }>;
    if (hostOrder === 'steepest') {
        rankedCandidates = candidates
            .map((c, idx) => ({ ...c, scoreAngle: c.angleDeg + crowdPenaltyByIndex[idx] }))
            .sort(
                (a, b) =>
                    a.scoreAngle - b.scoreAngle
                    || a.dist2 - b.dist2
                    || a.sp.pos.x - b.sp.pos.x
                    || a.sp.pos.y - b.sp.pos.y
                    || a.sp.pos.z - b.sp.pos.z,
            );
    } else {
        rankedCandidates = [...candidates].sort(
            (a, b) =>
                a.dist2 - b.dist2
                || a.angleDeg - b.angleDeg
                || a.sp.pos.x - b.sp.pos.x
                || a.sp.pos.y - b.sp.pos.y
                || a.sp.pos.z - b.sp.pos.z,
        );
        if (symmetricConsolidation && rankedCandidates.length > 1) {
            const topK = Math.min(16, rankedCandidates.length);
            const cosSector45 = Math.cos((45 * Math.PI) / 180);
            const estTipRadiusMm = Math.max(0.1, (tipDiameterMm ?? fanBand.tipContactDiameterMm) * 0.5);
            const memberHostRatio = autoSettings?.memberHostShaftRatio ?? 0.7;
            const scoredTopK = rankedCandidates.slice(0, topK).map((c) => {
                let scoreMm = Math.sqrt(c.dist2) + (c.knotScoreBonusMm ?? 0);
                const sibs = getSiblingsForHost(c.sp.hostId);
                if (sibs && sibs.length > 0) {
                    const lx = effectiveTarget.x - c.sp.pos.x;
                    const ly = effectiveTarget.y - c.sp.pos.y;
                    const lLen = Math.hypot(lx, ly);
                    if (lLen > 1e-4) {
                        const ux = lx / lLen;
                        const uy = ly / lLen;
                        const candDz = effectiveTarget.z - c.sp.pos.z;
                        let hasOpposingPair = false;
                        let hasSameSector = false;
                        for (const sib of sibs) {
                            const dot = ux * sib.ux + uy * sib.uy;
                            // Same-quadrant height crowding: +0.60 mm per crowded sibling.
                            if (Math.abs(sib.z - c.sp.pos.z) <= 1.2 && dot > cosSector45) {
                                scoreMm += 0.6;
                            }
                            const heightMatched = sib.dz !== undefined
                                ? Math.abs(sib.dz - candDz) <= 1.2
                                : Math.abs(sib.z - c.sp.pos.z) <= 1.2;
                            if (heightMatched) {
                                if (dot <= -0.35) hasOpposingPair = true;
                                if (dot > 0.7) hasSameSector = true;
                            }
                        }
                        if (sibs.length >= 1 && sibs.length <= 3 && hasOpposingPair) {
                            scoreMm -= 0.3;
                        }
                        if (hasSameSector) {
                            scoreMm += 0.45;
                        }
                    }
                }
                const estBaseRadiusMm = Math.max(0.18, c.sp.diameter * memberHostRatio * 0.5);
                scoreMm += computeLeafNearMissCrossingPenaltyMm(
                    c.sp.pos,
                    effectiveTarget,
                    estBaseRadiusMm,
                    estTipRadiusMm,
                    draft,
                    c.sp.hostId,
                    { excludedObstacleHostIds: excludeHostIds, excludeMemberId },
                );
                return { c, scoreMm };
            });
            scoredTopK.sort(
                (a, b) =>
                    a.scoreMm - b.scoreMm
                    || a.c.dist2 - b.c.dist2
                    || a.c.angleDeg - b.c.angleDeg
                    || a.c.sp.pos.x - b.c.sp.pos.x
                    || a.c.sp.pos.y - b.c.sp.pos.y
                    || a.c.sp.pos.z - b.c.sp.pos.z,
            );
            rankedCandidates = [
                ...scoredTopK.map((entry) => entry.c),
                ...rankedCandidates.slice(topK),
            ];
        }
    }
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
            atCap = tipOptions?.getHostAttachmentCount
                ? tipOptions.getHostAttachmentCount(hostTypeId, hostId) >= maxAttachments
                : isHostAtAttachmentCapacity(hostTypeId, hostId, maxAttachments, draft);
            hostCapacityCache.set(hostId, atCap);
        }
        return atCap;
    };

    const tryAttachPool = (leafSpanCeilingMm: number, allowBranch: boolean) => {
        let lastBlockedReason: FanLeafRefusal | null = null;
        const resolvedForTip = getResolvedSurfaceNormal();
        const resolvedTipDiaMm = tipDiameterMm !== undefined
            ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, tipDiameterMm)
            : fanBand.tipContactDiameterMm;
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
        for (const { sp, dist2, angleDeg, reuseKnotId } of pool) {
            const spanMm = Math.sqrt(dist2);
            if (!allowBranch && spanMm > leafSpanCeilingMm) continue;
            const isSecondaryHost = sp.hostTypeId === 'branch' || sp.hostTypeId === 'stick';
            if (isSecondaryHost && spanMm > MAX_LEAF_FALLBACK_SPAN_MM) continue;
            if (isHostAtCapacityCached(sp.hostTypeId, sp.hostId)) {
                lastBlockedReason = 'capacity';
                continue;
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
            const leafSurfaceNormal = !isBranchAttempt && effective.leafCapOrbit && resolved.capAnchor
                ? orbitLeafCapAnchorTowardKnot(resolved.point, sp.pos, resolved.capAnchor)
                : resolved.normal;
            if (mesh) {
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
                if (blocked) {
                    lastBlockedReason = 'blocked';
                    continue;
                }
            }

            // Long spans route to branches with real shafts instead of long tapered
            // leaf cones (spindly spikes), for EVERY origin. Overhang fanning used to
            // stay a leaf past this threshold, which is how an 11.6mm cone got built;
            // the leaf's own rule — past ~4.5mm prefer a real branch — does not care
            // which surface the tip touches. Failed branch attempts fall through to
            // deeper samples (and finally to a strict <=5.5mm slim-leaf fallback if
            // no branch shaft fits below the contact cone).
            const cappedTip = tipDiameterMm !== undefined
                ? Math.max(MIN_CONTACT_TIP_DIAMETER_MM, tipDiameterMm)
                : undefined;
            const crossExcludeMemberId = excludeMemberId ?? supersededLeafId ?? undefined;
            if (isBranchAttempt) {
                const estShaftLenMm = Math.max(0.5, spanMm - fanBandTipLenMm);
                const branchMaxAngleDeg = explicitUnlimitedRescue
                    ? Math.min(50, maxAngleDeg)
                    : maxStableAngleForSpanDeg(estShaftLenMm, Math.min(50, maxAngleDeg), fanBandShaftDiaMm);
                if (angleDeg > branchMaxAngleDeg) {
                    lastBlockedReason = 'angle';
                    continue;
                }
                try {
                    const band = activeSizingBand(autoSettings);
                    const built = buildHostedBranch(
                        {
                            tipPos: { ...resolved.point },
                            tipNormal: { ...resolved.normal },
                            modelId,
                            parentKnot,
                            mesh: mesh ?? undefined,
                            tipContactDiameterMm: cappedTip ?? band.tipContactDiameterMm,
                            rootsDiameterMm: band.rootDiameterMm,
                        },
                        band.shaftDiameterMm,
                        sp.diameter,
                        (attempt) => Boolean(attempt.supportData.error)
                            || trunkContactConeRejectionKind(attempt.branch.contactCone) !== null
                            || Boolean(mesh && branchCollidesWithSDF(attempt.branch, mesh)),
                        autoSettings,
                    );
                    if (!built) {
                        lastBlockedReason = 'blocked';
                        continue;
                    }
                    const depTooFlat = explicitUnlimitedRescue
                        ? branchDepartureAngleDeg(built.branch, parentKnot.pos) > Math.min(50, maxAngleDeg)
                        : branchDepartureShaftExceedsStability(built.branch, parentKnot.pos, Math.min(50, maxAngleDeg), fanBandShaftDiaMm);
                    if (depTooFlat) {
                        lastBlockedReason = 'angle';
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
                        lastBlockedReason = 'cross';
                        continue;
                    }
                    if (cappedTip !== undefined && built.branch.contactCone) {
                        built.branch.contactCone = applyExplicitTipCapToCone(built.branch.contactCone, cappedTip);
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
                    lastBlockedReason = 'build';
                }
                continue;
            }

            let leaf;
            try {
                const built = buildLeafData({
                    tipPos: { ...resolved.point },
                    surfaceNormal: { ...leafSurfaceNormal },
                    modelId,
                    parentKnot,
                    hostDiameterMm: sp.diameter,
                    tipContactDiameterMm: cappedTip ?? activeSizingBand(autoSettings).tipContactDiameterMm,
                    mesh: mesh ?? undefined,
                    ...(effective.leafCapOrbit && resolved.capAnchor ? { capAnchor: resolved.capAnchor } : {}),
                });
                if (built.supportData.error) {
                    lastBlockedReason = 'build';
                    continue;
                }
                leaf = built.leaf;
                if (cappedTip !== undefined) {
                    leaf.contactCone = applyExplicitTipCapToCone(leaf.contactCone, cappedTip)!;
                }
                if (trunkContactConeRejectionKind(leaf.contactCone) !== null) {
                    lastBlockedReason = 'angle';
                    continue;
                }
            } catch {
                lastBlockedReason = 'build';
                continue;
            }

            const leafProfile = leaf.contactCone?.profile;
            if (leafConeCrossesSupports(
                parentKnot.pos,
                leaf.contactCone?.pos ?? effectiveTarget,
                Math.max(0.18, (leafProfile?.bodyDiameterMm ?? sp.diameter) * 0.5),
                Math.max(0.1, (leafProfile?.contactDiameterMm ?? fanBand.tipContactDiameterMm) * 0.5),
                draft,
                sp.hostId,
                { excludedObstacleHostIds: excludeHostIds, excludeMemberId: crossExcludeMemberId },
            )) {
                lastBlockedReason = 'cross';
                continue;
            }

            let next = draft;
            if (supersededLeafId) {
                next = removeLeafAndUnusedKnot(next, supersededLeafId);
            }
            if (!isReusedKnot || !next.knots[parentKnot.id]) {
                next = draftAddPrimitive(next, 'knots', parentKnot);
            }
            if (origin) leaf.origin = origin;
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

    const primary = tryAttachPool(MAX_LEAF_SPAN_BEFORE_BRANCH_MM, true);
    if (primary.ok) return primary;
    // Fallback for the 4.5–5.5 mm transition band where tipLengthMm leaves no
    // legal branch shaft rise (e.g. near-plate contacts): prefer a slim leaf
    // over spawning a redundant standalone trunk. Never exceeds 5.5 mm.
    const fallback = tryAttachPool(MAX_LEAF_FALLBACK_SPAN_MM, false);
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
/**
 * Replace a consolidated host's entry in `forestLedger` in place so
 * `countPlacedByRegion()` does not double-count converted trunks.
 */
export function replaceConsolidatedLedgerHost(
    ledger: ForestLedgerEntry[],
    hostId: string,
    newKind: ForestLedgerEntry['kind'],
    newEntityId: string,
): boolean {
    const hostEntryIdx = ledger.findIndex((e) => e.entityId === hostId);
    if (hostEntryIdx < 0) return false;
    ledger[hostEntryIdx] = { ...ledger[hostEntryIdx], kind: newKind, entityId: newEntityId };
    return true;
}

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
    /** Active world-grid spacing when grid mode is enabled, preserving distinct lattice columns. */
    worldGridSpacingMm?: number;
    autoSettings?: Partial<AutoSupportSettings>;
    tipIndex?: PlacedTipSpatialIndex;
}

export interface RootMergeReplacement {
    oldEntityId: string;
    newEntityId: string;
    newKind: 'leaf' | 'branch';
    newHostId: string;
}

/**
 * Synchronize `forestLedger` in O(L + R) across committed root-merge
 * replacements, including chained multi-victim merges (`C -> B -> A`).
 */
export function applyRootMergeLedgerReplacements(
    ledger: ForestLedgerEntry[],
    replacements: ReadonlyArray<RootMergeReplacement>,
): number {
    if (ledger.length === 0 || replacements.length === 0) return 0;
    const ledgerIdxByEntityId = new Map<string, number>();
    for (let i = 0; i < ledger.length; i++) {
        ledgerIdxByEntityId.set(ledger[i].entityId, i);
    }
    let updated = 0;
    for (const rep of replacements) {
        const idx = ledgerIdxByEntityId.get(rep.oldEntityId);
        if (idx === undefined) continue;
        ledger[idx] = {
            ...ledger[idx],
            entityId: rep.newEntityId,
            kind: rep.newKind,
        };
        ledgerIdxByEntityId.delete(rep.oldEntityId);
        ledgerIdxByEntityId.set(rep.newEntityId, idx);
        updated++;
    }
    return updated;
}

export interface RootMergeResult {
    draft: SupportState;
    merged: number;
    mergedTrunkIds: string[];
    replacements: RootMergeReplacement[];
    refusals: Partial<Record<FanLeafRefusal | 'noTips', number>>;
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
    const replacements: RootMergeReplacement[] = [];
    const callerOwned = isOwnedDraft(draftIn);
    let draft = callerOwned ? draftIn : createOwnedDraft(draftIn);
    const consumed = new Set<string>();

    const tipOf = (entity: { contactCone?: { pos: { x: number; y: number; z: number } } }) => entity.contactCone?.pos;
    const maxShaftDiameterOf = (trunk: { segments: Segment[] }): number =>
        (trunk.segments ?? []).reduce((max, segment) => Math.max(max, segment.diameter ?? 0), 0);

    const rootPos = (trunk: { rootId?: string }) => {
        const root = trunk.rootId ? draft.roots[trunk.rootId] : undefined;
        return root ? root.transform.pos : null;
    };

    const allTrunks = Object.values(draft.trunks);
    const current = allTrunks.filter((trunk) => trunk.modelId === modelId);
    if (current.length < 2) {
        return { draft: draftIn, merged: 0, mergedTrunkIds, replacements, refusals };
    }

    // Pre-build O(T + K + M) host/segment/knot/member/fan-sample maps ONCE
    // and update incrementally when a trunk merges into a survivor.
    const trunksByRootId = new Map<string, Set<string>>();
    for (const t of allTrunks) {
        if (!t.rootId) continue;
        let set = trunksByRootId.get(t.rootId);
        if (!set) {
            set = new Set<string>();
            trunksByRootId.set(t.rootId, set);
        }
        set.add(t.id);
    }
    const kickstandRootIds = new Set<string>();
    for (const ks of Object.values(draft.kickstands ?? {})) {
        if (ks.rootId) kickstandRootIds.add(ks.rootId);
    }

    const hostBySegmentId = new Map<string, string>();
    const spansByTrunkId = new Map<string, Array<{ start: Vec3; end: Vec3 }>>();
    const maxRadiusByTrunkId = new Map<string, number>();
    const fanShaftPointsByHostId = new Map<string, FanShaftPoint[]>();
    let globalMaxShaftRadius = 0;

    for (const t of current) {
        hostBySegmentId.set(t.id, t.id);
        const spans: Array<{ start: Vec3; end: Vec3 }> = [];
        const samples: FanShaftPoint[] | null = t.origin !== NEAR_PLATE_ORIGIN ? [] : null;
        for (const seg of t.segments ?? []) {
            hostBySegmentId.set(seg.id, t.id);
            const sp = hostSegmentSpan(draft, t, seg);
            if (!sp) continue;
            spans.push(sp);
            if (samples) {
                const diameter = seg.diameter ?? 1.0;
                for (let sIdx = 0; sIdx <= SHAFT_SAMPLES_PER_SEGMENT; sIdx++) {
                    const frac = sIdx / SHAFT_SAMPLES_PER_SEGMENT;
                    samples.push({
                        hostTypeId: 'trunk',
                        hostId: t.id,
                        segmentId: seg.id,
                        t: frac,
                        pos: {
                            x: sp.start.x + (sp.end.x - sp.start.x) * frac,
                            y: sp.start.y + (sp.end.y - sp.start.y) * frac,
                            z: sp.start.z + (sp.end.z - sp.start.z) * frac,
                        },
                        diameter,
                    });
                }
            }
        }
        spansByTrunkId.set(t.id, spans);
        if (samples && samples.length > 0) {
            fanShaftPointsByHostId.set(t.id, samples);
        }
        const rMax = maxShaftDiameterOf(t) / 2;
        maxRadiusByTrunkId.set(t.id, rMax);
        if (rMax > globalMaxShaftRadius) globalMaxShaftRadius = rMax;
    }

    const knotsByHostId = new Map<string, Set<string>>();
    const knotsByParentShaftId = new Map<string, Set<string>>();
    const preExistingKnotIds = new Set<string>();
    for (const knot of Object.values(draft.knots ?? {})) {
        preExistingKnotIds.add(knot.id);
        let byShaft = knotsByParentShaftId.get(knot.parentShaftId);
        if (!byShaft) {
            byShaft = new Set<string>();
            knotsByParentShaftId.set(knot.parentShaftId, byShaft);
        }
        byShaft.add(knot.id);

        const hId = hostBySegmentId.get(knot.parentShaftId);
        if (hId !== undefined) {
            let byHost = knotsByHostId.get(hId);
            if (!byHost) {
                byHost = new Set<string>();
                knotsByHostId.set(hId, byHost);
            }
            byHost.add(knot.id);
        }
    }

    const membersByKnotId = new Map<string, Array<{ id: string; typeId: SupportTypeId }>>();
    const attachmentCountByHostId = new Map<string, number>();
    const siblingsByHostId = new Map<string, Array<{ z: number; ux: number; uy: number }>>();
    for (const memberType of SHAFT_HOSTED_MEMBER_TYPES) {
        const collection = draft[memberType.collectionKey] as unknown as
            | Record<string, { id: string; modelId?: string; contactCone?: { pos: Vec3 } }>
            | undefined;
        for (const member of Object.values(collection ?? {})) {
            const knotId = (member as unknown as Record<string, string | undefined>)[memberType.knotField];
            if (!knotId) continue;
            let mList = membersByKnotId.get(knotId);
            if (!mList) {
                mList = [];
                membersByKnotId.set(knotId, mList);
            }
            mList.push({ id: member.id, typeId: memberType.typeId as SupportTypeId });

            const knot = draft.knots[knotId];
            if (!knot) continue;
            const hId = hostBySegmentId.get(knot.parentShaftId);
            if (hId !== undefined) {
                attachmentCountByHostId.set(hId, (attachmentCountByHostId.get(hId) ?? 0) + 1);
                if (member.modelId === modelId && member.contactCone?.pos) {
                    const ox = member.contactCone.pos.x - knot.pos.x;
                    const oy = member.contactCone.pos.y - knot.pos.y;
                    const oLen = Math.hypot(ox, oy);
                    if (oLen >= 1e-4) {
                        let sibs = siblingsByHostId.get(hId);
                        if (!sibs) {
                            sibs = [];
                            siblingsByHostId.set(hId, sibs);
                        }
                        sibs.push({ z: knot.pos.z, ux: ox / oLen, uy: oy / oLen });
                    }
                }
            }
        }
    }

    // 2D XY spatial hash grid over eligible trunk roots & shaft spans (cellSize >= 3.0 mm).
    const maxRadiusMm = Math.max(
        maxRootDistanceMm,
        maxShaftDistanceMm,
        globalMaxShaftRadius * 2 + MID_SHAFT_MERGE_CLEARANCE_MM,
        globalMaxShaftRadius * 2 + 0.15,
    );
    const cellSize = Math.max(1.0, maxRadiusMm);
    const hashCellKey = (cx: number, cy: number): number => (cx + 32768) * 65536 + (cy + 32768);
    const trunkGrid = new Map<number, number[]>();
    interface TrunkGridBounds {
        valid: boolean;
        cxMin: number;
        cxMax: number;
        cyMin: number;
        cyMax: number;
    }
    const trunkBounds: TrunkGridBounds[] = new Array(current.length);
    for (let i = 0; i < current.length; i++) {
        const t = current[i];
        if (t.origin === NEAR_PLATE_ORIGIN) {
            trunkBounds[i] = { valid: false, cxMin: 0, cxMax: -1, cyMin: 0, cyMax: -1 };
            continue;
        }
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        const r = rootPos(t);
        if (r) {
            if (r.x < minX) minX = r.x;
            if (r.x > maxX) maxX = r.x;
            if (r.y < minY) minY = r.y;
            if (r.y > maxY) maxY = r.y;
        }
        for (const sp of spansByTrunkId.get(t.id) ?? []) {
            if (sp.start.x < minX) minX = sp.start.x;
            if (sp.start.x > maxX) maxX = sp.start.x;
            if (sp.start.y < minY) minY = sp.start.y;
            if (sp.start.y > maxY) maxY = sp.start.y;
            if (sp.end.x < minX) minX = sp.end.x;
            if (sp.end.x > maxX) maxX = sp.end.x;
            if (sp.end.y < minY) minY = sp.end.y;
            if (sp.end.y > maxY) maxY = sp.end.y;
        }
        if (!Number.isFinite(minX)) {
            trunkBounds[i] = { valid: false, cxMin: 0, cxMax: -1, cyMin: 0, cyMax: -1 };
            continue;
        }
        const cxMin = Math.floor(minX / cellSize);
        const cxMax = Math.floor(maxX / cellSize);
        const cyMin = Math.floor(minY / cellSize);
        const cyMax = Math.floor(maxY / cellSize);
        trunkBounds[i] = { valid: true, cxMin, cxMax, cyMin, cyMax };
        for (let cx = cxMin; cx <= cxMax; cx++) {
            for (let cy = cyMin; cy <= cyMax; cy++) {
                const key = hashCellKey(cx, cy);
                const bucket = trunkGrid.get(key);
                if (bucket) bucket.push(i);
                else trunkGrid.set(key, [i]);
            }
        }
    }

    interface Pair {
        survivorId: string;
        victimId: string;
        distanceMm: number;
        survivorRoot: { x: number; y: number; z: number };
        victimRoot: { x: number; y: number; z: number };
        survivorTipZ: number;
    }
    const pairs: Pair[] = [];
    const effectiveRootsTopZ = effectiveRootsTopZForModel(modelId, options.autoSettings);
    const nearPlateVerticalFloorZ = effectiveRootsTopZ + 5.2;
    const seenPairStamp = new Int32Array(current.length);
    const neighborIndices: number[] = [];

    for (let i = 0; i < current.length; i++) {
        const boundsA = trunkBounds[i];
        if (!boundsA.valid) continue;
        const a = current[i];
        const ta = tipOf(a);
        const ra = rootPos(a);
        if (!ta || !ra) continue;
        const aNearPlateVertical = ta.z <= nearPlateVerticalFloorZ
            && Math.hypot(ra.x - ta.x, ra.y - ta.y) <= 0.75;
        if (aNearPlateVertical) continue;

        const stamp = i + 1;
        neighborIndices.length = 0;
        for (let cx = boundsA.cxMin - 1; cx <= boundsA.cxMax + 1; cx++) {
            for (let cy = boundsA.cyMin - 1; cy <= boundsA.cyMax + 1; cy++) {
                const bucket = trunkGrid.get(hashCellKey(cx, cy));
                if (!bucket) continue;
                for (let bi = 0; bi < bucket.length; bi++) {
                    const j = bucket[bi];
                    if (j <= i || seenPairStamp[j] === stamp) continue;
                    seenPairStamp[j] = stamp;
                    neighborIndices.push(j);
                }
            }
        }
        if (neighborIndices.length === 0) continue;
        neighborIndices.sort((u, v) => u - v);

        const spansA = spansByTrunkId.get(a.id) ?? [];
        const radiusA = maxRadiusByTrunkId.get(a.id) ?? 0;
        const aOnLattice = Boolean(options.worldGridSpacingMm && isPosOnWorldLattice(ra, options.worldGridSpacingMm));

        for (let ni = 0; ni < neighborIndices.length; ni++) {
            const j = neighborIndices[ni];
            const b = current[j];
            if (b.origin === NEAR_PLATE_ORIGIN) continue;
            const tb = tipOf(b);
            if (!tb) continue;
            const rb = rootPos(b);
            if (!rb) continue;

            const bNearPlateVertical = tb.z <= nearPlateVerticalFloorZ
                && Math.hypot(rb.x - tb.x, rb.y - tb.y) <= 0.75;
            if (bNearPlateVertical) continue;

            const rootDist = Math.hypot(ra.x - rb.x, ra.y - rb.y);
            const bOnLattice = Boolean(options.worldGridSpacingMm && isPosOnWorldLattice(rb, options.worldGridSpacingMm));
            const distinctWorldLatticePair = aOnLattice
                && bOnLattice
                && gridNodeKeyFromXY(ra.x, ra.y, options.worldGridSpacingMm!) !== gridNodeKeyFromXY(rb.x, rb.y, options.worldGridSpacingMm!);

            let minDist = rootDist;
            if (rootDist > maxRootDistanceMm || distinctWorldLatticePair) {
                const spansB = spansByTrunkId.get(b.id) ?? [];
                let bestShaftSq = Infinity;
                for (const sa of spansA) {
                    for (const sb of spansB) {
                        const d2 = segmentDistanceSq(sa.start, sa.end, sb.start, sb.end);
                        if (d2 < bestShaftSq) bestShaftSq = d2;
                    }
                }
                const radiusB = maxRadiusByTrunkId.get(b.id) ?? 0;
                if (distinctWorldLatticePair) {
                    const physicalOverlapMm = radiusA + radiusB + 0.15;
                    if (bestShaftSq > physicalOverlapMm * physicalOverlapMm) continue;
                } else {
                    const shaftLimitMm = Math.max(
                        maxShaftDistanceMm,
                        radiusA + radiusB + MID_SHAFT_MERGE_CLEARANCE_MM,
                    );
                    if (bestShaftSq > shaftLimitMm * shaftLimitMm) continue;
                }
                minDist = Math.sqrt(bestShaftSq);
            }
            const aCount = attachmentCountByHostId.get(a.id) ?? 0;
            const bCount = attachmentCountByHostId.get(b.id) ?? 0;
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
        || x.survivorId.localeCompare(y.survivorId)
        || x.victimId.localeCompare(y.victimId));

    const exhaustedTrunkHostIds = new Set<string>();
    if (options.maxAttachments > 0) {
        for (const hostId of fanShaftPointsByHostId.keys()) {
            if ((attachmentCountByHostId.get(hostId) ?? 0) >= options.maxAttachments) {
                exhaustedTrunkHostIds.add(hostId);
            }
        }
    }
    const queryStamp = new Int32Array(current.length);
    let queryGeneration = 0;

    for (const pair of pairs) {
        if (consumed.has(pair.survivorId) || consumed.has(pair.victimId)) continue;
        const survivor = draft.trunks[pair.survivorId];
        const victim = draft.trunks[pair.victimId];
        if (!survivor || !victim) continue;

        const victimSegmentIds = new Set(victim.segments.map((segment) => segment.id));
        victimSegmentIds.add(victim.id);
        const pendingShaftIds: string[] = Array.from(victimSegmentIds);
        const victimKnotIds = new Set<string>();
        const ownedMemberSet = new Set<string>();
        const ownedMembers: Array<{ id: string; typeId: SupportTypeId }> = [];
        const contacts: Array<{ sourceEntityId: string; tip: { x: number; y: number; z: number }; origin?: SupportOrigin; tipDiameterMm?: number }> = [];

        // Propagate to fixpoint via pre-indexed `knotsByParentShaftId` & `membersByKnotId`
        // in O(|victim tree|) so 2-level child leaves on a victim's branch segments are collected.
        while (pendingShaftIds.length > 0) {
            const shaftId = pendingShaftIds.pop()!;
            const knotIdsOnShaft = knotsByParentShaftId.get(shaftId);
            if (!knotIdsOnShaft) continue;
            for (const kid of knotIdsOnShaft) {
                if (victimKnotIds.has(kid)) continue;
                victimKnotIds.add(kid);
                const mList = membersByKnotId.get(kid);
                if (!mList) continue;
                for (const mRef of mList) {
                    if (ownedMemberSet.has(mRef.id)) continue;
                    const descriptor = getSupportTypeDescriptor(mRef.typeId);
                    const coll = draft[descriptor.location.key] as unknown as
                        | Record<string, { id: string; modelId?: string; origin?: SupportOrigin; segments?: Segment[]; contactCone?: { pos: Vec3; profile?: { maxContactDiameterMm?: number } } }>
                        | undefined;
                    const member = coll?.[mRef.id];
                    if (!member || member.modelId !== modelId) continue;
                    ownedMemberSet.add(member.id);
                    ownedMembers.push({ id: member.id, typeId: mRef.typeId });
                    const tip = member.contactCone?.pos;
                    if (tip) {
                        contacts.push({
                            sourceEntityId: member.id,
                            tip,
                            origin: member.origin,
                            tipDiameterMm: member.contactCone?.profile?.maxContactDiameterMm,
                        });
                    }
                    if (mRef.typeId === 'branch') {
                        if (!victimSegmentIds.has(member.id)) {
                            victimSegmentIds.add(member.id);
                            pendingShaftIds.push(member.id);
                        }
                        for (const seg of member.segments ?? []) {
                            if (!victimSegmentIds.has(seg.id)) {
                                victimSegmentIds.add(seg.id);
                                pendingShaftIds.push(seg.id);
                            }
                        }
                    }
                }
            }
        }
        const victimKnots = Array.from(victimKnotIds, (kid) => draft.knots[kid]).filter((k): k is NonNullable<typeof k> => Boolean(k));
        const ownTip = tipOf(victim);
        if (ownTip) {
            contacts.unshift({
                sourceEntityId: pair.victimId,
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

        // Query spatial hash grid for unconsumed trunk hosts within max fan reach of victim contacts.
        const reachPadMm = Math.max(options.fanRadiusMm, options.gridHostFanRadiusMm) + 2.6;
        let cMinX = Infinity;
        let cMaxX = -Infinity;
        let cMinY = Infinity;
        let cMaxY = -Infinity;
        for (const c of contacts) {
            if (c.tip.x < cMinX) cMinX = c.tip.x;
            if (c.tip.x > cMaxX) cMaxX = c.tip.x;
            if (c.tip.y < cMinY) cMinY = c.tip.y;
            if (c.tip.y > cMaxY) cMaxY = c.tip.y;
        }
        queryGeneration++;
        const qxMin = Math.floor((cMinX - reachPadMm) / cellSize);
        const qxMax = Math.floor((cMaxX + reachPadMm) / cellSize);
        const qyMin = Math.floor((cMinY - reachPadMm) / cellSize);
        const qyMax = Math.floor((cMaxY + reachPadMm) / cellSize);
        const localHostIndices: number[] = [];
        for (let cx = qxMin; cx <= qxMax; cx++) {
            for (let cy = qyMin; cy <= qyMax; cy++) {
                const bucket = trunkGrid.get(hashCellKey(cx, cy));
                if (!bucket) continue;
                for (let bi = 0; bi < bucket.length; bi++) {
                    const idx = bucket[bi];
                    if (queryStamp[idx] === queryGeneration) continue;
                    queryStamp[idx] = queryGeneration;
                    const candId = current[idx].id;
                    if (candId === pair.victimId || consumed.has(candId)) continue;
                    if (!fanShaftPointsByHostId.has(candId)) continue;
                    localHostIndices.push(idx);
                }
            }
        }
        localHostIndices.sort((u, v) => u - v);

        const survivorPool = fanShaftPointsByHostId.get(pair.survivorId) ?? [];
        const localModelTrunkSamples: FanShaftPoint[] = [];
        const localModelHostIds = new Set<string>();
        for (let li = 0; li < localHostIndices.length; li++) {
            const hId = current[localHostIndices[li]].id;
            const samples = fanShaftPointsByHostId.get(hId);
            if (!samples) continue;
            localModelHostIds.add(hId);
            for (let si = 0; si < samples.length; si++) {
                localModelTrunkSamples.push(samples[si]);
            }
        }
        if (survivorPool.length > 0 && !localModelHostIds.has(pair.survivorId)) {
            localModelHostIds.add(pair.survivorId);
            for (let si = 0; si < survivorPool.length; si++) {
                localModelTrunkSamples.push(survivorPool[si]);
            }
        }

        const excluded = new Set<string>([pair.victimId, ...victimSegmentIds, ...ownedMembers.map((m) => m.id)]);
        for (const m of ownedMembers) {
            if (m.typeId === 'branch') {
                for (const s of draft.branches?.[m.id]?.segments ?? []) excluded.add(s.id);
            }
        }
        const leafMergeRadiusMm = Math.min(options.fanRadiusMm, MAX_LEAF_SPAN_BEFORE_BRANCH_MM);
        const initialLocalExhaustedHostIds = new Set<string>();
        if (options.maxAttachments > 0) {
            for (const hostId of localModelHostIds) {
                if (exhaustedTrunkHostIds.has(hostId)) {
                    initialLocalExhaustedHostIds.add(hostId);
                }
            }
        }
        const victimWasExhaustedHost = exhaustedTrunkHostIds.has(pair.victimId);
        const nonVictimExhaustedCount = exhaustedTrunkHostIds.size - (victimWasExhaustedHost ? 1 : 0);

        const failedSteepPairs = new Set<string>();
        const hasEligibleHost = (poolToUse: FanShaftPoint[], excludedCandidates?: ReadonlySet<string>): boolean => {
            if (!excludedCandidates || excludedCandidates.size === 0) return poolToUse.length > 0;
            for (const s of poolToUse) {
                if (!excludedCandidates.has(s.hostId)) return true;
            }
            return false;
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
            created: Array<{ sourceEntityId: string; entityId: string; kind: SupportTypeId; knotId?: string; hostId: string }>;
            usedNearest: boolean;
        } => {
            let passAttempt = draft;
            let passRefused: FanLeafRefusal | null = null;
            const passCreated: Array<{ sourceEntityId: string; entityId: string; kind: SupportTypeId; knotId?: string; hostId: string }> = [];
            let usedNearest = false;
            const passExhaustedHostIds = new Set<string>(initialLocalExhaustedHostIds);
            const passAddedCountByHost = new Map<string, number>();
            const passAddedSiblingsByHost = new Map<string, Array<{ z: number; ux: number; uy: number }>>();
            const getPassHostAttachmentCount = (_ht: SupportTypeId, hId: string): number =>
                (attachmentCountByHostId.get(hId) ?? 0) + (passAddedCountByHost.get(hId) ?? 0);
            const getPassHostSiblings = (hId: string): ReadonlyArray<{ z: number; ux: number; uy: number }> | undefined => {
                const base = siblingsByHostId.get(hId);
                const extra = passAddedSiblingsByHost.get(hId);
                if (!extra) return base;
                return base ? [...base, ...extra] : extra;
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
                    const anyExhausted = nonVictimExhaustedCount > 0 || passExhaustedHostIds.size > 0;
                    return { ok: false, reason: anyExhausted ? 'capacity' : 'noHost' };
                }
                const tipOpts = options.tipIndex
                    ? {
                        tipIndex: options.tipIndex,
                        excludeEntityIds: excluded,
                        ...(excludedCandidates && excludedCandidates.size > 0 ? { excludeCandidateHostIds: excludedCandidates } : {}),
                        deferTipIndexUpdate: true,
                        allowSupersede: false,
                        getHostAttachmentCount: getPassHostAttachmentCount,
                        getHostSiblings: getPassHostSiblings,
                    }
                    : {
                        ...(excludedCandidates && excludedCandidates.size > 0 ? { excludeCandidateHostIds: excludedCandidates } : {}),
                        getHostAttachmentCount: getPassHostAttachmentCount,
                        getHostSiblings: getPassHostSiblings,
                    };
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
            for (let contactIdx = 0; contactIdx < contacts.length; contactIdx++) {
                const contact = contacts[contactIdx];
                const prevPassAttempt = passAttempt;
                const prevPassVer = draftVersion(passAttempt);
                const noPriorCreated = passCreated.length === 0;
                const buildSteepExcludes = (extraHostId?: string): Set<string> => {
                    const set = new Set<string>(passExhaustedHostIds);
                    if (extraHostId) set.add(extraHostId);
                    for (const hostId of localModelHostIds) {
                        if (failedSteepPairs.has(`${contactIdx}:${hostId}`)) set.add(hostId);
                    }
                    return set;
                };
                let result: ReturnType<typeof fanLeafToHost>;
                const hasOtherHostsToTry = localModelTrunkSamples.length > survivorPool.length;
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
                    if (!result.ok && hasOtherHostsToTry) {
                        const nearAllExcl = new Set<string>(passExhaustedHostIds);
                        nearAllExcl.add(pair.survivorId);
                        const nearAll = tryMergeAttach(
                            passAttempt, contact, localModelTrunkSamples, leafMergeRadiusMm, 'nearest', nearAllExcl,
                        );
                        if (nearAll.ok) {
                            result = nearAll;
                            usedNearest = true;
                        } else if (options.fanRadiusMm > leafMergeRadiusMm) {
                            const steepAllExcl = buildSteepExcludes(pair.survivorId);
                            const steepAll = tryMergeAttach(
                                passAttempt, contact, localModelTrunkSamples, options.fanRadiusMm, 'steepest', steepAllExcl,
                            );
                            if (steepAll.ok) {
                                result = steepAll;
                            } else {
                                recordSteepFailure(contactIdx, localModelTrunkSamples, steepAll.reason, noPriorCreated, steepAllExcl);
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
                    if (!result.ok && hasOtherHostsToTry) {
                        const steepAllExcl = buildSteepExcludes(pair.survivorId);
                        const steepAll = tryMergeAttach(
                            passAttempt, contact, localModelTrunkSamples, options.fanRadiusMm, 'steepest', steepAllExcl,
                        );
                        if (steepAll.ok) {
                            result = steepAll;
                        } else {
                            recordSteepFailure(contactIdx, localModelTrunkSamples, steepAll.reason, noPriorCreated, steepAllExcl);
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
                passCreated.push({ sourceEntityId: contact.sourceEntityId, entityId: result.entityId, kind: result.kind, knotId, hostId: result.hostId });
                syncTaperPathIndexIncremental(prevPassAttempt, result.draft, prevPassVer, {
                    added: [{ kind: result.kind, id: result.entityId }],
                });
                passAttempt = result.draft;
                const nextAdded = (passAddedCountByHost.get(result.hostId) ?? 0) + 1;
                passAddedCountByHost.set(result.hostId, nextAdded);
                if (knotId) {
                    const kObj = passAttempt.knots[knotId];
                    const tipPos = (entity?.contactCone as { pos?: Vec3 } | undefined)?.pos ?? contact.tip;
                    if (kObj && tipPos) {
                        const ox = tipPos.x - kObj.pos.x;
                        const oy = tipPos.y - kObj.pos.y;
                        const oLen = Math.hypot(ox, oy);
                        if (oLen >= 1e-4) {
                            let extraSibs = passAddedSiblingsByHost.get(result.hostId);
                            if (!extraSibs) {
                                extraSibs = [];
                                passAddedSiblingsByHost.set(result.hostId, extraSibs);
                            }
                            extraSibs.push({ z: kObj.pos.z, ux: ox / oLen, uy: oy / oLen });
                        }
                    }
                }
                if (
                    options.maxAttachments > 0
                    && ((attachmentCountByHostId.get(result.hostId) ?? 0) + nextAdded) >= options.maxAttachments
                ) {
                    passExhaustedHostIds.add(result.hostId);
                }
            }
            if (!passRefused && options.mesh) {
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
            const preRollbackVer = draftVersion(targetDraft);
            let nextDraft = targetDraft;
            for (const item of items) {
                nextDraft = draftRemoveEntity(nextDraft, item.kind, item.entityId);
                if (item.knotId && !preExistingKnotIds.has(item.knotId) && !isKnotReferencedInDraft(nextDraft, item.knotId)) {
                    nextDraft = draftRemovePrimitive(nextDraft, 'knots', item.knotId);
                }
            }
            if (items.length > 0) {
                syncTaperPathIndexIncremental(targetDraft, nextDraft, preRollbackVer, {
                    removedIds: items.map((it) => it.entityId),
                });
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
            refusals[refused] = (refusals[refused] ?? 0) + 1;
            continue;
        }

        const preCommitVer = draftVersion(attempt);
        let next = attempt;
        for (const member of ownedMembers) {
            next = draftRemoveEntity(next, member.typeId, member.id);
        }
        for (const knot of victimKnots) {
            next = draftRemovePrimitive(next, 'knots', knot.id);
        }
        next = draftRemoveEntity(next, 'trunk', pair.victimId);
        if (victim.rootId) {
            const rootUsers = trunksByRootId.get(victim.rootId);
            rootUsers?.delete(pair.victimId);
            const rootStillUsed = (rootUsers?.size ?? 0) > 0 || kickstandRootIds.has(victim.rootId);
            if (!rootStillUsed) {
                next = draftRemovePrimitive(next, 'roots', victim.rootId);
                trunksByRootId.delete(victim.rootId);
            }
        }
        syncTaperPathIndexIncremental(attempt, next, preCommitVer, {
            removedIds: [pair.victimId, ...ownedMembers.map((m) => m.id)],
        });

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

        // Incremental O(|victim tree| + |created|) update of pre-built maps
        for (const segId of victimSegmentIds) {
            hostBySegmentId.delete(segId);
            knotsByParentShaftId.delete(segId);
        }
        for (const knot of victimKnots) {
            preExistingKnotIds.delete(knot.id);
            membersByKnotId.delete(knot.id);
        }
        knotsByHostId.delete(pair.victimId);
        attachmentCountByHostId.delete(pair.victimId);
        siblingsByHostId.delete(pair.victimId);
        fanShaftPointsByHostId.delete(pair.victimId);
        exhaustedTrunkHostIds.delete(pair.victimId);

        for (const item of created) {
            const nextCount = (attachmentCountByHostId.get(item.hostId) ?? 0) + 1;
            attachmentCountByHostId.set(item.hostId, nextCount);
            if (options.maxAttachments > 0 && nextCount >= options.maxAttachments) {
                exhaustedTrunkHostIds.add(item.hostId);
            }
            if (item.knotId) {
                preExistingKnotIds.add(item.knotId);
                const kObj = next.knots[item.knotId];
                if (kObj) {
                    let byShaft = knotsByParentShaftId.get(kObj.parentShaftId);
                    if (!byShaft) {
                        byShaft = new Set<string>();
                        knotsByParentShaftId.set(kObj.parentShaftId, byShaft);
                    }
                    byShaft.add(item.knotId);

                    let byHost = knotsByHostId.get(item.hostId);
                    if (!byHost) {
                        byHost = new Set<string>();
                        knotsByHostId.set(item.hostId, byHost);
                    }
                    byHost.add(item.knotId);

                    let mList = membersByKnotId.get(item.knotId);
                    if (!mList) {
                        mList = [];
                        membersByKnotId.set(item.knotId, mList);
                    }
                    mList.push({ id: item.entityId, typeId: item.kind });

                    const createdEntity = supportEntityById(next, item.kind, item.entityId) as
                        | { contactCone?: { pos?: Vec3 } }
                        | undefined;
                    const tipPos = createdEntity?.contactCone?.pos;
                    if (tipPos) {
                        const ox = tipPos.x - kObj.pos.x;
                        const oy = tipPos.y - kObj.pos.y;
                        const oLen = Math.hypot(ox, oy);
                        if (oLen >= 1e-4) {
                            let sibs = siblingsByHostId.get(item.hostId);
                            if (!sibs) {
                                sibs = [];
                                siblingsByHostId.set(item.hostId, sibs);
                            }
                            sibs.push({ z: kObj.pos.z, ux: ox / oLen, uy: oy / oLen });
                        }
                    }
                }
            }
        }

        for (const item of created) {
            if (item.kind === 'leaf' || item.kind === 'branch') {
                replacements.push({
                    oldEntityId: item.sourceEntityId,
                    newEntityId: item.entityId,
                    newKind: item.kind,
                    newHostId: item.hostId,
                });
            }
        }

        draft = next;
        consumed.add(pair.victimId);
        mergedTrunkIds.push(pair.victimId);
    }

    const finalDraft = callerOwned
        ? draft
        : (mergedTrunkIds.length > 0 ? sealOwnedDraft(draft) : draftIn);
    return { draft: finalDraft, merged: mergedTrunkIds.length, mergedTrunkIds, replacements, refusals };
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

    const countCollection = (collection: Record<string, { modelId?: string }> | undefined): number => {
        if (!collection) return 0;
        return modelId === undefined
            ? Object.keys(collection).length
            : Object.values(collection).filter((e) => e.modelId === modelId).length;
    };

    return {
        hostCount: hostEntities.length,
        stumpCount: countCollection(draft.stumps),
        leafCount: countCollection(draft.leaves),
        branchCount: countCollection(draft.branches),
        stickCount: countCollection(draft.sticks),
        twigCount: countCollection(draft.twigs),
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
            `coverage ${s.coveragePercent.toFixed(0)}% of ${s.totalAreaMm2.toFixed(0)}mm² (${s.uncoveredIslands} uncovered) · ${s.rejected} rejected`);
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
            lines.push(`  → slice verify: ${sv.passes} pass(es) · ${sv.closedCount} residual closed · ${sv.unresolvedCount} remaining`);
        }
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
            }
        } else {
            lines.push(`  Fan/Merge refusals: none (all fanned or standalone)`);
        }
        if ((d.gridFallbacks ?? 0) > 0) {
            lines.push(`  Grid fallbacks: ${d.gridFallbacks} — the lattice could not serve these tips, so they were placed without it`);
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
            + `member util max ${fs.maxMemberUtilizationPct.toFixed(0)}% (${fs.overloadedMembers} overloaded) · `
            + `max defl ${fs.maxTipDeflectionMm.toFixed(3)}mm`
            + ((fs.reinforcedCount ?? 0) > 0 ? ` · reinforced ${fs.reinforcedCount}` : ''),
        );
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
    lines.push(`${report.hostCount} ${hostLabel.toLowerCase()} · ${report.leafCount} leaves · ${report.branchCount} branches · ` +
        `${report.bareHosts.length} bare ${hostLabel.toLowerCase()}`);
    if (report.trees.length > 0) {
        lines.push('');
        lines.push('FAN-OUT GROUPS');
        {
            const fanMaxDeg = autoSettings?.leafFanMaxAngleDeg ?? getSettings().autoSupport?.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG;
            const cap = autoSettings?.maxAttachmentsPerTrunk ?? getSettings().autoSupport?.maxAttachmentsPerTrunk ?? 12;
            const maxFromVertical = memberMaxAngleFromVerticalDeg();
            const effectiveFan = Math.min(fanMaxDeg, maxFromVertical);
            const effectiveLink = Math.min(fanMaxDeg, maxFromVertical);
            const riseClause = getSettings().grid?.enabled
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

    const clampSteepConeBody = (
        cone: ContactCone,
        clampOpts?: { rejectBelowStructuralFloor?: boolean; hostDiaMm?: number },
    ): ContactCone | null => {
        const socketPos = getFinalSocketPosition(cone);
        const rejectBelowFloor = clampOpts?.rejectBelowStructuralFloor === true;
        // maxConeBodyDiameterForContact is an upper-hanging-cone formula (tipPos.z > socketPos.z);
        // lower upward-pointing cones sit below or level with their socket and must not be clamped.
        if (socketPos.z >= cone.pos.z - 1e-6) {
            return rejectBelowFloor ? null : cone;
        }
        const maxBody = maxConeBodyDiameterForContact({
            coneAxis: cone.normal,
            socketPos,
            tipPos: cone.pos,
        });
        let result = cone;
        if (Number.isFinite(maxBody)) {
            const cap = Math.max(cone.profile.contactDiameterMm, maxBody - 0.01);
            if (cap < cone.profile.bodyDiameterMm) {
                result = {
                    ...cone,
                    profile: {
                        ...cone.profile,
                        bodyDiameterMm: cap,
                    },
                };
            }
        }
        if (rejectBelowFloor) {
            const hostDia = clampOpts?.hostDiaMm ?? cone.profile.bodyDiameterMm;
            const cappedHostDia = cone.profile.maxBodyDiameterMm !== undefined
                ? Math.min(hostDia, cone.profile.maxBodyDiameterMm)
                : hostDia;
            const minStructuralBodyMm = minStructuralConeBodyMm(result.profile.contactDiameterMm, cappedHostDia);
            if (result.profile.bodyDiameterMm < minStructuralBodyMm - 1e-6) {
                return null;
            }
            if (isRenderedConeSideWall(result.normal)) {
                return null;
            }
            if (
                !coneKeepsContactHighest({
                    coneAxis: result.normal,
                    socketPos: getFinalSocketPosition(result),
                    tipPos: result.pos,
                    bodyDiameterMm: result.profile.bodyDiameterMm,
                })
            ) {
                return null;
            }
        }
        return result;
    };

    const finalizeStabilizerStickCones = (rawStick: Stick): Stick | null => {
        const seg0 = rawStick.segments[0];
        if (!seg0) return null;
        const bIsUpper = rawStick.contactConeB.pos.z >= rawStick.contactConeA.pos.z;
        const rawUpper = bIsUpper ? rawStick.contactConeB : rawStick.contactConeA;
        const rawLower = bIsUpper ? rawStick.contactConeA : rawStick.contactConeB;
        const clampedUpper = clampSteepConeBody(rawUpper);
        if (!clampedUpper) return null;
        const upperCone = stampThinWallCapCone(clampedUpper);
        let lowerCone = stampThinWallCapCone(rawLower);
        let nextSegments = rawStick.segments;
        const upperBodyDia = upperCone.profile.bodyDiameterMm;
        if (upperBodyDia < seg0.diameter - 1e-6) {
            if (upperBodyDia >= Math.max(upperCone.profile.contactDiameterMm * 1.4, 0.45)) {
                const nextJointDia = upperBodyDia;
                nextSegments = [
                    {
                        ...seg0,
                        diameter: upperBodyDia,
                        ...(seg0.bottomJoint ? { bottomJoint: { ...seg0.bottomJoint, diameter: nextJointDia } } : {}),
                        ...(seg0.topJoint ? { topJoint: { ...seg0.topJoint, diameter: nextJointDia } } : {}),
                    },
                    ...rawStick.segments.slice(1),
                ];
                const nextLowerBodyDia = Math.max(
                    lowerCone.profile.contactDiameterMm,
                    Math.min(lowerCone.profile.bodyDiameterMm, upperBodyDia),
                );
                if (Math.abs(nextLowerBodyDia - lowerCone.profile.bodyDiameterMm) > 1e-6) {
                    lowerCone = {
                        ...lowerCone,
                        profile: {
                            ...lowerCone.profile,
                            bodyDiameterMm: nextLowerBodyDia,
                        },
                    };
                }
            } else {
                return null;
            }
        }
        if (
            !coneKeepsContactHighest({
                coneAxis: upperCone.normal,
                socketPos: getFinalSocketPosition(upperCone),
                tipPos: upperCone.pos,
                bodyDiameterMm: upperCone.profile.bodyDiameterMm,
            })
        ) {
            return null;
        }
        return {
            ...rawStick,
            segments: nextSegments,
            contactConeA: bIsUpper ? lowerCone : upperCone,
            contactConeB: bIsUpper ? upperCone : lowerCone,
        };
    };

    const refreshPool = (): FanShaftPoint[] => {
        const excludedStickIds = new Set<string>();
        for (const [sid, st] of Object.entries(draft.sticks ?? {})) {
            if (st.modelId !== modelId) continue;
            if (isProtectedSlenderTarget(st.contactConeA.pos, '')) {
                excludedStickIds.add(sid);
            }
        }
        return [
            ...collectFanShaftPoints(draft),
            ...collectBranchFanShaftPoints(draft, modelId),
            ...collectStickFanShaftPoints(draft, modelId, undefined, undefined, excludedStickIds),
        ];
    };

    const scenicRaycaster = new THREE.Raycaster();
    const scenicNormalMat = new THREE.Matrix3().getNormalMatrix(resolvedMesh.matrixWorld);
    const scenicOrigin = new THREE.Vector3();
    const scenicDir = new THREE.Vector3();
    const scenicHitNormal = new THREE.Vector3();

    let pool = refreshPool();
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
                    const stabGridSpacing = getSettings().grid?.spacingMm ?? 2.0;
                    const commitTrunk = (root: Roots, trunk: Trunk): boolean => {
                        if (gridEnabled && stabGridSpacing > 0) {
                            const gx = Math.round(root.transform.pos.x / stabGridSpacing) * stabGridSpacing;
                            const gy = Math.round(root.transform.pos.y / stabGridSpacing) * stabGridSpacing;
                            if (Math.hypot(root.transform.pos.x - gx, root.transform.pos.y - gy) > 0.05) {
                                return false;
                            }
                        }
                        for (const existingRoot of Object.values(draft.roots)) {
                            if (existingRoot.modelId !== modelId) continue;
                            const dx = existingRoot.transform.pos.x - root.transform.pos.x;
                            const dy = existingRoot.transform.pos.y - root.transform.pos.y;
                            if (dx * dx + dy * dy < minRootSpacingSq) return false;
                        }
                        const topTrunkDia = trunk.segments[trunk.segments.length - 1]?.diameter ?? band.shaftDiameterMm;
                        const clampedTrunkCone = trunk.contactCone
                            ? clampSteepConeBody(trunk.contactCone, {
                                rejectBelowStructuralFloor: true,
                                hostDiaMm: topTrunkDia,
                            })
                            : undefined;
                        if (trunk.contactCone && !clampedTrunkCone) return false;
                        const cappedCone = clampedTrunkCone
                            ? stampThinWallCapCone(clampedTrunkCone)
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
                        bumpDraftVersion(draft);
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
                        pool = refreshPool();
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
            if (pool.length > 0) {
                for (const cand of rung.candidates) {
                    if (!isOutwardContact(cand.tipPos, cand.tipNormal)) continue;
                    if (tipIndex.findConflict(cand.tipPos, cand.tipNormal, tipDiaMm * 0.5)) continue;

                    const tryFan = (): boolean => {
                        const fan = fanLeafToHost(
                            cand.tipPos,
                            modelId,
                            pool,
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
                        const memberHostDia = fan.kind === 'branch'
                            ? ((entity as Branch | undefined)?.segments?.[(entity as Branch).segments.length - 1]?.diameter ?? band.shaftDiameterMm)
                            : (() => {
                                const leafEnt = entity as Leaf | undefined;
                                const knot = leafEnt ? fan.draft.knots[leafEnt.parentKnotId] : undefined;
                                const hostSeg = knot ? findHostSegment(fan.draft, knot.parentShaftId)?.segment as Segment | undefined : undefined;
                                return hostSeg?.diameter ?? rawCone?.profile.bodyDiameterMm ?? band.shaftDiameterMm;
                            })();
                        const clampedCone = rawCone
                            ? clampSteepConeBody(rawCone, {
                                rejectBelowStructuralFloor: true,
                                hostDiaMm: memberHostDia,
                            })
                            : null;
                        const cone = clampedCone
                            ? stampThinWallCapCone(clampedCone)
                            : undefined;
                        // Cap tryFan cone axis downward (<= 75° from -Z) so MAX_CREST_NORMAL_Z = 0.31
                        // crests cannot swing into horizontal side-wall cones.
                        const coneAxisBad = Boolean(
                            !cone
                            || cone.normal.z > MAX_SIDE_WALL_CONE_NORMAL_Z + 1e-6
                            || trunkContactConeRejectionKind(cone) !== null,
                        );
                        const cavityBad = Boolean(
                            cavityTester &&
                            entity &&
                            crossesCavityBoundary(
                                memberCavityPaths(fan.draft, fan.kind, entity),
                                cavityTester,
                                modelId,
                            ),
                        );
                        if (!entity || !cone || coneAxisBad || cavityBad || !canAcceptCone(cone)) return false;
                        const updatedEntity = cone === rawCone
                            ? entity
                            : { ...entity, contactCone: cone };
                        draft = cone === rawCone
                            ? fan.draft
                            : draftAddEntity(fan.draft, fan.kind, updatedEntity);
                        bumpDraftVersion(draft);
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
                        if (fan.kind === 'branch') {
                            pool = refreshPool();
                        }
                        placedZMm = cone.pos.z;
                        return true;
                    };

                    if (runScoped(cand.tipNormal, tryFan)) {
                        return { placed: true, zPlacedMm: placedZMm ?? cand.tipPos.z };
                    }
                }
            }

            // Tier 3: Angled scenic-base Stick strut (20°/30°/40° from -Z, span <= 12 mm, non-piercing first hit only)
            for (const cand of rung.candidates) {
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

                            const builtStick = buildStick({
                                modelId,
                                aPos: cand.tipPos,
                                aNormal: cand.tipNormal,
                                bPos,
                                bNormal,
                                mesh: resolvedMesh,
                                tipContactDiameterMm: tipDiaMm,
                                shaftDiameterMm: band.shaftDiameterMm,
                                maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(draft, modelId, band.shaftDiameterMm),
                                edgeSafeguards: true,
                                origin: 'stabilizer',
                            });
                            if (builtStick.error) continue;
                            const scenicSeg = builtStick.stick.segments[0];
                            const scenicSpanMm = Math.hypot(
                                cand.tipPos.x - bPos.x,
                                cand.tipPos.y - bPos.y,
                                cand.tipPos.z - bPos.z,
                            );
                            if (
                                !scenicSeg ||
                                !scenicSeg.bottomJoint ||
                                !scenicSeg.topJoint ||
                                (scenicSpanMm >= 3.0 && (
                                    builtStick.stick.contactConeA.profile.lengthMm < 0.80 ||
                                    builtStick.stick.contactConeB.profile.lengthMm < 0.80 ||
                                    scenicSeg.topJoint.pos.z <= scenicSeg.bottomJoint.pos.z
                                ))
                            ) {
                                continue;
                            }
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
                            const stick = finalizeStabilizerStickCones(builtStick.stick);
                            if (!stick) continue;
                            if (!isRenderedBridgeShaftSteepEnough(stick.segments[0], 1.0, 45.0)) continue;
                            if (!canAcceptCone(stick.contactConeA) || !canAcceptCone(stick.contactConeB)) continue;
                            draft = draftAddEntity(draft, 'stick', stick);
                            bumpDraftVersion(draft);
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
                            pool = refreshPool();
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
                    bumpDraftVersion(draft);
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
                            maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(draft, modelId, band.shaftDiameterMm),
                            origin: 'stabilizer',
                        },
                    );
                    if (!cavBridge) return false;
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
                    let cappedEntity: Stick | Twig;
                    if (kind === 'stick') {
                        const finalized = finalizeStabilizerStickCones({
                            ...(entity as Stick),
                            origin: 'stabilizer' as const,
                        });
                        if (!finalized) return false;
                        cappedEntity = finalized;
                    } else {
                        cappedEntity = {
                            ...(entity as Twig),
                            origin: 'stabilizer' as const,
                            contactDiskA: stampThinWallCapDisk((entity as Twig).contactDiskA),
                            contactDiskB: stampThinWallCapDisk((entity as Twig).contactDiskB),
                        };
                    }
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
                    bumpDraftVersion(draft);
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
                    if (kind === 'stick') {
                        pool = refreshPool();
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
    const bbox = new THREE.Box3().setFromObject(resolvedMesh);
    const bboxSize = new THREE.Vector3();
    bbox.getSize(bboxSize);
    const bboxDiagMm = Math.max(1, bboxSize.length());

    const raycaster = new THREE.Raycaster();
    (raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
    raycaster.near = 0.01;
    raycaster.far = bboxDiagMm * 1.05;

    // 26-direction unit-sphere enclosure check: 6 cardinals + 12 edge diagonals + 8 corner diagonals.
    const dirs: THREE.Vector3[] = [
        // 6 cardinals (indices 0..5)
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(-1, 0, 0),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, -1, 0),
    ];
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
                const nonZero = (dx !== 0 ? 1 : 0) + (dy !== 0 ? 1 : 0) + (dz !== 0 ? 1 : 0);
                if (nonZero >= 2) {
                    dirs.push(new THREE.Vector3(dx, dy, dz).normalize());
                }
            }
        }
    }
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
            // Require all 6 cardinal directions to hit resolvedMesh.
            for (let d = 0; d < 6; d++) {
                raycaster.set(origin, dirs[d]);
                if (raycaster.intersectObject(resolvedMesh, false).length === 0) return island;
            }
            // Require >= 24 / 26 total directions (at most 2 misses among the 20 diagonals).
            let misses = 0;
            for (let d = 6; d < dirs.length; d++) {
                raycaster.set(origin, dirs[d]);
                if (raycaster.intersectObject(resolvedMesh, false).length === 0) {
                    misses++;
                    if (misses > 2) return island;
                }
            }
            flagged += 1;
            return { ...island, interior: true };
        });
        return { islands: next, flagged };
    } finally {
        for (let i = 0; i < mats.length; i++) mats[i].side = prevSides[i];
    }
}

export function computeAutoSupportPlan(
    islands: DetectedIsland[],
    modelId: string,
    settingsOverride?: Partial<AutoSupportSettings>,
    baseState?: SupportState,
    mesh?: THREE.Mesh,
    onProgress?: AutoPlaceProgressCallback,
    cavityMesh?: THREE.Mesh,
    layerHeightMm?: number,
    resinTensileMpa?: number,
    subVolumeBranches?: SubVolumeBranch[],
): AutoSupportPlan | null {
    return withSolidSurfaceBridgeCache(() =>
        computeAutoSupportPlanImpl(
            islands,
            modelId,
            settingsOverride,
            baseState,
            mesh,
            onProgress,
            cavityMesh,
            layerHeightMm,
            resinTensileMpa,
            subVolumeBranches,
        ),
    );
}

function computeAutoSupportPlanImpl(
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
    const effective = resolveEffectiveAutoNormalSynthesis(autoSettings, {
        enabled: appSettings.devToolsEnabled,
        leafRimSlackDeg: appSettings.devTools?.leafRimSlackDeg,
    });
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
            return inclinationDeg <= selfSupportDeg + 0.5;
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
    const cavityBaked = Boolean(resolvedMesh && cavityMesh && isCavityBakedInMesh(resolvedMesh, cavityMesh));
    const liveCavityInput = !cavityBaked && cavityMesh
        ? {
            positions: posedPositions(cavityMesh),
            index: cavityMesh.geometry.index?.array ?? null,
        }
        : null;
    const poseStability = resolvedMesh
        ? measurePoseStability(
              posedPositions(resolvedMesh),
              resolvedMesh.geometry.index?.array ?? null,
              0,
              0,
              undefined,
              hasRaft,
              liveCavityInput,
          )
        : null;
    // Shared with the analysis panel: an in-process run seeds the cache the
    // panel reads, so the same mesh is not sliced twice at the same height.
    const toppleProfile: RepresentativeLayerProfile | undefined = resolvedMesh
        ? getCachedRepresentativeLayers(resolvedMesh, layerHeightMm, !cavityBaked ? cavityMesh : undefined)
        : undefined;
    let prePlacementTopple: ToppleRiskReport | undefined;
    if (
        resolvedMesh
        && toppleProfile
        && poseStability
        && poseStability.bearingEdges > 0
        && poseStability.bearingAreaMm2 > 0
        && (poseStability.effectiveDragMomentMm3 ?? poseStability.dragMomentMm3) > 1e-9
        && poseStability.worstEdgePoint
        && poseStability.worstEdgeNormal
        && Math.hypot(poseStability.worstEdgeNormal.x, poseStability.worstEdgeNormal.y) > 1e-6
    ) {
        let centroidForTopple: { x: number; y: number; z?: number } | null = poseStability.worldCentroid ?? null;
        if (!centroidForTopple) {
            const localCentroid = geometryCentroidMm(resolvedMesh.geometry);
            if (localCentroid) {
                const worldCentroid = new THREE.Vector3(localCentroid.x, localCentroid.y, localCentroid.z)
                    .applyMatrix4(resolvedMesh.matrixWorld);
                centroidForTopple = { x: worldCentroid.x, y: worldCentroid.y, z: worldCentroid.z };
            }
        }
        if (centroidForTopple) {
            prePlacementTopple = evaluateToppleRisk({
                profile: toppleProfile,
                centroid: centroidForTopple,
                edge: { point: poseStability.worstEdgePoint, normal: poseStability.worstEdgeNormal },
                bearingAreaMm2: poseStability.bearingAreaMm2,
                contactDepthMm: poseStability.contactDepthMm,
                bearingHull: poseStability.bearingHull,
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
    const { minZ: modelMinZ, heightMm: modelHeightMm } = meshWorldZBounds(resolvedMesh);
    const baseWindowMm = baseOverhangWindowMm(modelHeightMm);
    const columnBaseByIslandId: ReadonlyMap<string, ColumnBasePadInfo> = toppleProfile
        ? analyzeUngroundedComponentColumns(toppleProfile, baseIslandsToCover, {
            modelMinZ,
            baseWindowMm,
            modelHeightMm,
        }).padByIslandId
        : new Map<string, ColumnBasePadInfo>();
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
            if (
                !columnBaseByIslandId.has(isl.id)
                && isTrivialWallBackedOverhangLedge(isl, placementPolicy, resolvedMesh, effectiveLayerHeightMm)
            ) {
                policySuppressedIds.add(isl.id);
            }
        }
    }
    const intentionallyUncoveredIds = new Set<string>(policySuppressedIds);
    const islandsToCover = baseIslandsToCover.filter((i) => !policySuppressedIds.has(i.id));
    const selectedIslandIdSet = new Set(islandsToCover.map((i) => i.id));
    const deferredIslands = baseIslandsToCover.filter((i) => !selectedIslandIdSet.has(i.id));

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
        islandsToCover.filter((i) => !skippedMicroIds.has(i.id)),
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
        const anchors = computeStabilizationAnchors(resolvedMesh, { hasRaft, toppleCoverageNeeded });
        if (anchors.length > 0) {
            const stabilizationCandidates: CandidatePoint[] = anchors.map((a, i) => ({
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

    // Minima reinforcement pass: a mesh minima is the first point of a
    // section, so its own tip support holds a POINT while the section's whole
    // cross-section hangs off it. Ring that minima with contacts on its own
    // flank (see `minimaReinforcement.ts`). Standalone trunks like the
    // stabilization anchors — broadening the section's base IS the job, so
    // they must not fan onto the tip support they ring. Gated on
    // `minimaOnly` islands: a minima the voxel mask already saw sits on a
    // surface the island/overhang passes cover.
    let reinforcementPoints = 0;
    if (autoSettings.minimaReinforcementEnabled !== false && resolvedMesh) {
        const points = computeMinimaReinforcementPoints(
            islandsToCover.filter((i) => !skippedMicroIds.has(i.id)),
            resolvedMesh,
            autoSettings,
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

    // Candidate generation phase: every overhang region above the threshold
    // gets the unified fixed-density distribution (2D-projected boundary ring
    // + grid infill). Shape decides the degenerate cases — slivers get a ring
    // only, small patches stay on the single-candidate path below. A
    // generation failure must not kill the whole run — fall back to the
    // region's single candidate.
    const overhangIslands = islandsToCover.filter((i) => i.source === 'overhang');
    // Class-2 force-augmented surfaces: self-supporting steep flats are never
    // formation targets, but an over-budget cell may have no closer down-facing
    // surface. They are eligible for force-budget additions only.
    const forceBudgetSurfaces = collectForceBudgetSurfaces(islands, overhangIslands);
    const eligible = overhangIslands.filter((i) =>
        shouldUseDensityGrid(i, autoSettings, modelMinZ, baseWindowMm, columnBaseByIslandId.get(i.id)),
    );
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
                islandsToCover.filter((i) => !skippedMicroIds.has(i.id) && i.source !== 'overhang' && (i.isDetached || i.class === 'intersection')),
                getSettings().grid,
                microAttractors,
                claimedMicroIds,
                {
                    toppleCoverageNeeded,
                    bearingAreaMm2: poseStability?.bearingAreaMm2 ?? 0,
                    modelHeightMm,
                },
                columnBaseByIslandId,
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
                    const hitDistXY = Math.hypot(resolved.point.x - c.tipPos.x, resolved.point.y - c.tipPos.y);
                    const keepDiscreteAnchor = c.source !== 'overhang'
                        && !c.gridPoint
                        && (
                            hitDistXY > 0.22
                            || Math.abs(resolved.point.z - c.tipPos.z) > 0.10
                        );
                    if (keepDiscreteAnchor) {
                        c.tipNormal = clampDiscreteAnchorNormal(resolved.normal, hitDistXY);
                    } else {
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
    // Compute per-region +-15% linear-Z density budgets from the initial
    // Option 2B candidate set before traction Pass A/B/C and downstream passes.
    const modelZRange: ZRange = {
        zMin: poseStability ? poseStability.plateZMm : 0,
        zMax: poseStability ? poseStability.plateZMm + Math.max(poseStability.heightMm, 10.0) : 100,
    };
    const regionBudgets = new Map<string, RegionDensityBudget>();
    {
        const baseCountByRegion = new Map<string, number>();
        for (const c of candidates) {
            let rid = c.islandId;
            if (!rid) {
                for (const r of overhangIslands) {
                    if (c.id.includes(`-${r.id}-`) || c.id.endsWith(`-${r.id}`) || c.id === r.id) {
                        rid = r.id;
                        break;
                    }
                }
            }
            if (rid) baseCountByRegion.set(rid, (baseCountByRegion.get(rid) ?? 0) + 1);
        }
        for (const isl of islandsToCover) {
            const nBase = Math.max(1, baseCountByRegion.get(isl.id) ?? 1);
            const nTopo = isl.startIsland ? startRecipeForArea(isl.areaMm2 ?? 0).minContacts : 1;
            const maxZ = Number.isFinite(isl.maxZ) ? (isl.maxZ as number) : isl.baseZ;
            const islAnchorBandTop = isl.steepFlat ? steepFlatAnchorBandTop(isl, slenderPart) : Infinity;
            const effectiveMaxZ =
                isl.steepFlat && Number.isFinite(islAnchorBandTop) && maxZ > islAnchorBandTop && islAnchorBandTop > isl.baseZ
                    ? Math.min(maxZ, islAnchorBandTop)
                    : maxZ;
            const regionMeanZ = 0.5 * (isl.baseZ + effectiveMaxZ);
            const rawAreaMm2 = Math.max(isl.areaMm2 ?? 0, isl.surfaceAreaMm2 ?? 0);
            const bandFrac =
                isl.steepFlat && effectiveMaxZ < maxZ && maxZ > isl.baseZ
                    ? Math.min(1, Math.max(0, (effectiveMaxZ - isl.baseZ) / (maxZ - isl.baseZ)))
                    : 1;
            const colPad = columnBaseByIslandId.get(isl.id);
            const nShadowBase = colPad
                ? undefined
                : computeSlopeSafeShadowBaseCount(isl, autoSettings, modelMinZ, baseWindowMm);
            regionBudgets.set(
                isl.id,
                computeRegionDensityBudget({
                    nBase,
                    nTopo,
                    regionMeanZ,
                    zMin: modelZRange.zMin,
                    zMax: modelZRange.zMax,
                    regionAreaMm2: rawAreaMm2 > 0 ? rawAreaMm2 * bandFrac : undefined,
                    areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                    nShadowBase,
                    ...(colPad
                        ? {
                            columnBase: {
                                peakPreMergeAreaMm2: colPad.peakPreMergeAreaMm2,
                                padAreaShare: colPad.padAreaShare,
                                minPackingSpacingMm: Math.max(1.25, 2.2 * activeBand.tipContactDiameterMm),
                            },
                        }
                        : {}),
                }),
            );
        }
    }

    let tractionProfile: RepresentativeLayerProfile | undefined = toppleProfile;
    if (overhangIslands.length > 0 && candidates.length > 0) {
        const liveGrid = getSettings().grid;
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
                gridConfig: liveGrid?.enabled ? { enabled: true, spacingMm: liveGrid.spacingMm } : undefined,
                regionBudgets,
                zRange: modelZRange,
                columnBaseByIslandId,
            },
        );
        candidates = tractionResult.candidates;
        tractionStats = tractionResult.stats;
        tractionProfile = tractionResult.profile;
        const cvtMovedSet = tractionResult.cvtMovedCandidates
            ? new Set(tractionResult.cvtMovedCandidates)
            : null;
        if (cvtMovedSet) {
            for (const moved of cvtMovedSet) {
                preResolvedCandidates.delete(moved);
                delete moved.preResolved;
                delete moved.surfaceNormal;
                delete moved.synthesisRegime;
            }
        }
        if (resolvedMesh) {
            for (const c of candidates) {
                if (!preResolvedCandidates.has(c)) {
                    const prevPos = { ...c.tipPos };
                    const isCvtMoved = Boolean(cvtMovedSet?.has(c));
                    const resolved = resolveSurfaceNormal(
                        c.tipPos,
                        resolvedMesh,
                        synthesisOpts,
                        (c.source === 'minima' || c.source === 'intersection') ? { anchorAtRadiusZero: true } : undefined,
                    );
                    if (isCvtMoved && (!resolved.hit || Math.abs(resolved.point.z - prevPos.z) > 0.60)) {
                        c.tipPos = prevPos;
                        c.zHeight = prevPos.z;
                        continue;
                    }
                    c.tipNormal = resolved.normal;
                    if (resolved.rawNormal) c.surfaceNormal = resolved.rawNormal;
                    if (resolved.synthesisRegime) c.synthesisRegime = resolved.synthesisRegime;
                    if (resolved.hit) {
                        const hitDistXY = Math.hypot(resolved.point.x - c.tipPos.x, resolved.point.y - c.tipPos.y);
                        const keepDiscreteAnchor = c.source !== 'overhang'
                            && !c.gridPoint
                            && (
                                hitDistXY > 0.22
                                || Math.abs(resolved.point.z - c.tipPos.z) > 0.10
                            );
                        if (keepDiscreteAnchor) {
                            c.tipNormal = clampDiscreteAnchorNormal(resolved.normal, hitDistXY);
                        } else {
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
                        !columnBaseByIslandId.has(oh.id)
                        && !oh.steepFlat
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

    const gridEnabled = getSettings().grid?.enabled;
    console.log(LOG_PREFIX,
        `Grid mode: ${gridEnabled ? 'ENABLED (supports share grid nodes, branch/leaf fan-out active)' : 'DISABLED (all supports become standalone trunks)'}`);

    // ── Model sizing context (mesh volume/extent for the sizing terms) ──
    let modelCtx: ModelSizingContext | undefined;
    let modelCentroidXY: { x: number; y: number } | undefined;
    if (resolvedMesh) {
        const bbox = new THREE.Box3().setFromObject(resolvedMesh);
        modelCentroidXY = {
            x: (bbox.min.x + bbox.max.x) * 0.5,
            y: (bbox.min.y + bbox.max.y) * 0.5,
        };
        const size = new THREE.Vector3();
        bbox.getSize(size);
        const outerVolMm3 = resolvedMesh ? computeMeshVolumeMm3(resolvedMesh) : 0;
        const cavityVolMm3 = cavityMesh && !cavityBaked ? computeMeshVolumeMm3(cavityMesh) : 0;
        const modelVolumeMm3 = Math.max(0, outerVolMm3 - cavityVolMm3);
        const rawGrid = getSettings().grid;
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
    const countPlacedByRegion = (): Map<string, number> => {
        const counts = new Map<string, number>();
        for (const entry of forestLedger) {
            let rid = entry.islandId;
            if (!rid) {
                for (const r of overhangIslands) {
                    if (entry.displayId.includes(`-${r.id}-`) || entry.displayId.endsWith(`-${r.id}`) || entry.displayId === r.id) {
                        rid = r.id;
                        break;
                    }
                }
            }
            if (rid) counts.set(rid, (counts.get(rid) ?? 0) + 1);
        }
        return counts;
    };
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
    timingStart('placement');

    const placeOne = (candidate: CandidatePoint, deferTrunkError = false): string => {
        try {
            let activeCandidate = candidate;
            let result = placeOneCandidate(activeCandidate, draft, autoSettings, gridHostIds, resolvedMesh, modelCtx, false, preResolvedCandidates, deferTrunkError, cavityTester, synthesisOpts, tipIndex, forestLedger);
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
                        forestLedger,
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
    const liveGrid = getSettings().grid;
    const synthesisGridConfig: TreeSynthesisGridConfig | undefined = gridEnabled
        ? { enabled: true, spacingMm: liveGrid?.spacingMm ?? 2.0 }
        : undefined;
    const synthesisMaxAngleDeg = memberMaxAngleFromVerticalDeg(Boolean(gridEnabled));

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
                // Only pre-divert a <= 0.50 mm² spike when its downward -Z ray hits
                // lower resolvedMesh geometry; unobstructed spikes route via normal
                // Trunk/Leaf/Branch first.
                let hasLowerMeshUnderSpike = false;
                if (c.tipPos.z > 0.25) {
                    const downRay = new THREE.Raycaster(
                        new THREE.Vector3(c.tipPos.x, c.tipPos.y, c.tipPos.z - 0.15),
                        new THREE.Vector3(0, 0, -1),
                        0.01,
                        Math.max(0.05, c.tipPos.z - 0.2),
                    );
                    (downRay as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
                    hasLowerMeshUnderSpike = downRay.intersectObject(resolvedMesh, false).length > 0;
                }
                if (hasLowerMeshUnderSpike) {
                    spikeTwigQueue.push({
                        candidate: c,
                        tipDiameterMm: route.tipDiameterMm,
                        bridge: route.bridge,
                        axisNormal: route.axisNormal,
                        idx,
                    });
                    return;
                }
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

    const effectiveSynthesisRootsTopZ = effectiveRootsTopZForModel(modelId, autoSettings);
    const treePlan = synthesizeTreeClusters(clusterCandidates, {
        maxAngleFromVerticalDeg: synthesisMaxAngleDeg,
        maxReachMm: gridEnabled
            ? Math.max(GRID_HOST_FAN_RADIUS_MM, (liveGrid?.spacingMm ?? 2.0) * 1.5)
            : Math.max(autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM, CONSOLIDATION_FAN_RADIUS_MM),
        maxAttachmentsPerTrunk: autoSettings.maxAttachmentsPerTrunk,
        minTrunkSpacingMm: MIN_TRUNK_SPACING_MM,
        shaftDiameterMm: activeSizingBand(autoSettings).shaftDiameterMm,
        rootsTopZMm: effectiveSynthesisRootsTopZ,
        grid: synthesisGridConfig,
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

            if (activeBridge) {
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
                    bumpDraftVersion(draft);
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

    // Pass 2b: Clustered members attach directly onto the completed trunk skeleton
    // (trying their assigned cluster trunk first, then any clear skeleton host)
    // instead of spawning redundant standalone trunks.
    let clusterSkeletonPool: FanShaftPoint[] | null = null;
    const clusterFanRadiusMm = Math.max(autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM, CONSOLIDATION_FAN_RADIUS_MM);
    const clusterFanMaxAngleDeg = Math.min(
        autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
        synthesisMaxAngleDeg,
    );
    for (const { candidate, preferredAnchorId } of treePlan.clusteredMembers) {
        tickProgress();
        const anchorsMayAttach = candidate.source !== 'stabilization'
            || autoSettings.debugSkipAutoBracing !== true;

        if (!gridEnabled && anchorsMayAttach && !candidate.interior) {
            if (!clusterSkeletonPool) clusterSkeletonPool = collectFanShaftPoints(draft);
            const preferredHostId = anchorHostIdByCandidateId.get(preferredAnchorId);
            const targetPool = preferredHostId
                ? clusterSkeletonPool.filter((sp) => sp.hostId === preferredHostId)
                : [];
            const attachOrigin = hostedOriginForSource(candidate.source);
            const preset = presetForArea(candidate.islandAreaMm2);

            const tryAttach = (poolToUse: FanShaftPoint[]) => poolToUse.length > 0
                ? fanLeafToHost(
                    candidate.tipPos,
                    candidate.modelId,
                    poolToUse,
                    new Set(),
                    `auto-cluster-${candidate.id}`,
                    clusterFanRadiusMm,
                    clusterFanRadiusMm,
                    clusterFanMaxAngleDeg,
                    autoSettings.maxAttachmentsPerTrunk,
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
                : ({ ok: false as const, reason: 'noHost' as const });

            let attached = tryAttach(targetPool);
            if (!attached.ok) {
                attached = tryAttach(clusterSkeletonPool);
            }
            if (attached.ok) {
                draft = attached.draft;
                placed[attached.kind]++;
                presets[preset]++;
                diagnostics.candidatesBySource[candidate.source] =
                    (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
                if (attached.entityId && isLedgerKind(attached.kind)) {
                    forestLedger.push({
                        displayId: candidate.id,
                        kind: attached.kind,
                        entityId: attached.entityId,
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

        const outcome = placeOne(candidate, Boolean(resolvedMesh));
        if (outcome === 'defer_rescue') {
            occludedRescueQueue.push(candidate);
        } else if (outcome === 'trunk') {
            // A fallback trunk joined the skeleton; refresh pool lazily.
            clusterSkeletonPool = null;
        }
    }

    // Pass 2c: 2-level `Trunk -> Branch -> Leaf` crown synthesis for elevated
    // and occluded upper clusters (chin/snout/jaw/hilt). Routes ONE angled arm
    // Branch from a nearby clear trunk up to the cluster's anchor contact, then
    // fans close sibling contacts (<=4.5mm) as slim 2nd-level Leaves off that
    // branch's upper shaft — avoiding parallel vertical flagpoles across the model.
    if (treePlan.upperClusters.length > 0) {
        if (!clusterSkeletonPool) clusterSkeletonPool = collectFanShaftPoints(draft);
        for (const group of treePlan.upperClusters) {
            tickProgress();
            const anchorCand = group.anchor;
            const preferredHostId = anchorHostIdByCandidateId.get(group.preferredTrunkAnchorId);
            const preferredPool = preferredHostId
                ? clusterSkeletonPool.filter((sp) => sp.hostId === preferredHostId)
                : [];
            const attachOrigin = hostedOriginForSource(anchorCand.source);
            const anchorPreset = presetForArea(anchorCand.islandAreaMm2);

            const tryArm = (poolToUse: FanShaftPoint[]) => poolToUse.length > 0
                ? fanLeafToHost(
                    anchorCand.tipPos,
                    anchorCand.modelId,
                    poolToUse,
                    new Set(),
                    `auto-crown-arm-${anchorCand.id}`,
                    TWO_LEVEL_BRANCH_REACH_MM,
                    TWO_LEVEL_BRANCH_REACH_MM,
                    clusterFanMaxAngleDeg,
                    autoSettings.maxAttachmentsPerTrunk,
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
            if (!arm.ok) arm = tryArm(clusterSkeletonPool);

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
                            new Set(),
                            `auto-crown-leaf-${sib.id}`,
                            MAX_LEAF_FALLBACK_SPAN_MM,
                            MAX_LEAF_FALLBACK_SPAN_MM,
                            clusterFanMaxAngleDeg,
                            6,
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
                    if (!sibAttached.ok && clusterSkeletonPool.length > 0) {
                        sibAttached = fanLeafToHost(
                            sib.tipPos,
                            sib.modelId,
                            clusterSkeletonPool,
                            new Set(),
                            `auto-crown-trunk-${sib.id}`,
                            TWO_LEVEL_BRANCH_REACH_MM,
                            TWO_LEVEL_BRANCH_REACH_MM,
                            clusterFanMaxAngleDeg,
                            autoSettings.maxAttachmentsPerTrunk,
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
                        else if (sibOutcome === 'trunk') clusterSkeletonPool = null;
                        if (!clusterSkeletonPool) clusterSkeletonPool = collectFanShaftPoints(draft);
                    }
                }
            } else {
                // Primary arm blocked/unreachable — fall back cleanly for anchor and siblings.
                const anchorOutcome = placeOne(anchorCand, Boolean(resolvedMesh));
                if (anchorOutcome === 'defer_rescue') occludedRescueQueue.push(anchorCand);
                else if (anchorOutcome === 'trunk') clusterSkeletonPool = collectFanShaftPoints(draft);
                for (const sib of group.siblings) {
                    tickProgress();
                    const sibOutcome = placeOne(sib, Boolean(resolvedMesh));
                    if (sibOutcome === 'defer_rescue') occludedRescueQueue.push(sib);
                    else if (sibOutcome === 'trunk') clusterSkeletonPool = collectFanShaftPoints(draft);
                }
            }
        }
    }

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

    const tryBuildSilhouetteDogleg = (candidate: CandidatePoint, draftForRoots: SupportState = draft) =>
        buildSilhouetteDoglegCore({
            candidate,
            draftForRoots,
            rootPoints: collectModelRootPoints(draftForRoots),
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
            for (let i = forestLedger.length - 1; i >= 0; i--) {
                if (forestLedger[i].entityId === supersededId) forestLedger.splice(i, 1);
            }
        }
        commitDoglegTrunk(candidate, dogleg, preset);
        registerEntityTips(tipIndex, 'trunk', dogleg.trunk, activeBand.tipContactDiameterMm);
        return true;
    };

    let rescuePool: FanShaftPoint[] | null = null;
    for (const candidate of occludedRescueQueue) {
        tickProgress();
        const preset = presetForArea(candidate.islandAreaMm2);

        let skipUnresolvedBuriedRescue = false;
        if (resolvedMesh && !candidate.interior && !preResolvedCandidates.has(candidate)) {
            const res = resolveSurfaceNormal(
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

        const isProtectedRescue = isPolicyProtectedCandidate(candidate, placementPolicy);
        // Tier 1: Wide branch/leaf onto any unobstructed trunk in the full skeleton.
        if (resolvedMesh && !candidate.interior && !skipUnresolvedBuriedRescue) {
            if (!rescuePool) rescuePool = collectFanShaftPoints(draft);
            const fan = fanLeafToHost(
                candidate.tipPos,
                candidate.modelId,
                rescuePool,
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
                { tipIndex, relaxedProtectedPacking: isProtectedRescue },
            );
            if (fan.ok) {
                draft = fan.draft;
                placed[fan.kind]++;
                presets[preset]++;
                diagnostics.candidatesBySource[candidate.source] =
                    (diagnostics.candidatesBySource[candidate.source] ?? 0) + 1;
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

            // Tier 2: Silhouette offset / dogleg trunk routed around the lower mesh.
            if (tryCommitDoglegWithTipIndex(candidate, preset)) {
                // Invalidate pool so subsequent occluded neighbors on the same
                // feature can branch off this new dogleg trunk in Tier 1.
                rescuePool = null;
                continue;
            }

            // Tier 2b: Bounded disk-covering surface perturbation retry for discrete islands.
            if (!candidate.gridPoint && (candidate.source === 'voxel' || candidate.source === 'minima' || candidate.source === 'intersection')) {
                const rescuePerturbations = generateDiskCoveringPerturbations({
                    originPos: candidate.tipPos,
                    tipDiameterMm: candidate.tipDiameterMm ?? activeBand.tipContactDiameterMm,
                    mesh: resolvedMesh,
                    synthesisOptions: synthesisOpts,
                    tipIndex,
                    extendedSearch: candidate.source === 'minima' || candidate.source === 'intersection' || isProtectedRescue,
                    relaxedConflictPacking: isProtectedRescue,
                });
                let rescuedPerturbed = false;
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
                        rescuePool,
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
                        { tipIndex, relaxedProtectedPacking: isProtectedRescue },
                    );
                    if (pFan.ok) {
                        draft = pFan.draft;
                        placed[pFan.kind]++;
                        presets[preset]++;
                        diagnostics.candidatesBySource[pCand.source] =
                            (diagnostics.candidatesBySource[pCand.source] ?? 0) + 1;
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
                        rescuedPerturbed = true;
                        break;
                    }
                    if (tryCommitDoglegWithTipIndex(pCand, preset)) {
                        rescuePool = null;
                        rescuedPerturbed = true;
                        break;
                    }
                }
                if (rescuedPerturbed) continue;
            }
        }

        // Tier 3: Standard placement fallback (short cavity bridge <=12mm or reject).
        placeOne(candidate, false);
        rescuePool = null;
    }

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
        memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
    );
    let consolidated = 0;
    const worldGridSpacingMm = gridEnabled ? (getSettings().grid?.spacingMm ?? 4) : 0;
    const conEffectiveRadiusMm = gridEnabled
        ? Math.min(conFanRadiusMm, Math.max(1.25, worldGridSpacingMm * 1.25))
        : conFanRadiusMm;
    const effectiveConsolidationRootsTopZ = effectiveRootsTopZForModel(modelId, autoSettings);
    const nearPlateConsolidationTopZ = effectiveConsolidationRootsTopZ + 5.2;
    const minConsolidationKnotZ = effectiveConsolidationRootsTopZ + 1.5;
    // Reused per attempt: the pillar being converted is the host that must not
    // be offered or crossed. Hosts converted earlier are already gone from the
    // draft, so their samples are skipped by the model lookup.
    const excludeHostId = new Set<string>();
    for (let pass = 0; pass < 3; pass++) {
        let convertedThisPass = 0;
        // One pool per pass. A conversion deletes the pillar it replaces, and
        // `collectFanShaftPoints` walks every host segment with its 10 samples
        // — rebuilding that per host made this loop O(n²) with an allocation
        // per sample. The pool keeps every sample; a converted host's samples
        // no longer resolve in the draft, so they are skipped.
        const pool = collectFanShaftPoints(draft);
        // Top-down consolidation: convert higher-Z bare pillars into fan leaves/branches
        // onto lower-Z trunks first so grounded trunks concentrate toward low Z.
        const topDownHosts = sortTopDownConsolidationHosts(collectHostEntities(draft), {
            symmetricConsolidation: autoSettings.debugSymmetricLeafConsolidation === true,
            centroidXY: modelCentroidXY,
        });
        for (const { hostTypeId, hostId, entity } of topDownHosts) {
            // Only this model's hosts are ours to convert (and to delete --
            // the conversion replaces the pillar with a leaf of ours).
            if (entity.modelId !== modelId) continue;
            // Convertible: ring + grid infill, coverage fill, and
            // sub-threshold overhang singles — the overhang forest reads as
            // TREES: neighbouring pillars fan into each other so supports
            // release in chunks (one plate contact per chunk). Chunk size is
            // bounded by the declared attachment cap; stumps (near-plate) and
            // island hosts are never converted.
            //
            // Reinforcement pillars are the exception among non-overhang
            // hosts, and the reason the convertibility flag exists: a minima's
            // ring is one to six contacts 2.5mm apart, the closest neighbours
            // in the forest, so a crown of pillars becomes a crown of leaves
            // on the pillar it rings. Read through the origin, never by id.
            const originKind = hostOriginById.get(hostId);
            const isDensityGridHost = originKind === 'gridInfill'
                || originKind === 'coverageFill'
                || gridHostIds.has(hostId);
            const hostRootId = (entity as { rootId?: string }).rootId;
            const hostRootPos = hostRootId ? draft.roots[hostRootId]?.transform.pos : undefined;
            const isHostOnWorldLattice = Boolean(
                gridEnabled && isDensityGridHost && hostRootPos && isPosOnWorldLattice(hostRootPos, worldGridSpacingMm),
            );
            const isConvertible = !isHostOnWorldLattice
                && isOriginConvertibleToTree(entity.origin)
                && (originKind === 'gridInfill'
                    || originKind === 'coverageFill'
                    || entity.origin === 'standalone'
                    || entity.origin === 'reinforcement');
            if (!isConvertible) continue;
            const hostConRadiusMm = isDensityGridHost ? conEffectiveRadiusMm : conFanRadiusMm;
            if (countAttachmentsOnHost(hostTypeId, hostId, draft) > 0) continue;
            const tip = entity.contactCone?.pos;
            if (!tip) continue;
            if (
                tip.z <= nearPlateConsolidationTopZ
                && hostRootPos
                && Math.hypot(hostRootPos.x - tip.x, hostRootPos.y - tip.y) <= 0.75
            ) {
                continue;
            }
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
            const fan = fanLeafToHost(
                tip,
                modelId,
                pool,
                gridHostIds,
                `auto-con-${hostId}-p${pass}`,
                hostConRadiusMm,
                hostConRadiusMm,
                conFanMaxAngleDeg,
                Math.min(autoSettings.maxAttachmentsPerTrunk, MAX_CONSOLIDATION_CONTACTS_PER_CHUNK),
                draft,
                resolvedMesh ?? undefined,
                consolidatedOrigin,
                'nearest',
                undefined,
                excludeHostId,
                autoSettings,
                explicitTipCapMm,
                undefined,
                {
                    tipIndex,
                    excludeEntityIds: excludeHostId,
                    deferTipIndexUpdate: true,
                    allowSupersede: false,
                    ...(consolidatedOrigin === 'overhang' ? { minKnotZ: minConsolidationKnotZ } : {}),
                },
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
                        pool,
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
                    // The type comes off the built result, so a renamed type
                    // reaches here through the builder rather than a literal.
                    replaceConsolidatedLedgerHost(forestLedger, hostId, branchResult.kind, branchResult.branchId);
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
            replaceConsolidatedLedgerHost(forestLedger, hostId, fan.kind, fan.entityId);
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
    for (let pass = 0; pass < MAX_GAP_FILL_PASSES; pass++) {
        const tips = collectSupportTips(draft, modelId, spikeTwigExclude);
        const gapCandidates = buildGapFillCandidates(overhangIslands, autoSettings, tips, effectiveLayerHeightMm, resolvedMesh, {
            microAttractors,
            regionBudgets,
            placedCountByRegion: countPlacedByRegion(),
            zRange: modelZRange,
        })
            .map((c): CandidatePoint => ({ ...c, modelId }));
        if (gapCandidates.length === 0) break;
        applyContactTipCaps(gapCandidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
        let placedThisPass = 0;
        for (const c of gapCandidates) {
            const kind = placeOne(c) as PlacementOutcomeKind;
            if (kind !== 'reject') placedThisPass++;
        }
        gapFilledTrunks += placedThisPass;
        if (placedThisPass === 0) break;
    }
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
            && !island.steepFlat
            && !policySuppressedIds.has(island.id)
            && !skippedMicroIds.has(island.id)
            && (island.startIsland === true
                || island.source === 'minima'
                || island.class === 'intersection'
                || startFootprintAreaMm2(island) >= minClosureAreaMm2
                || isPolicyProtectedIsland(island, placementPolicy)))
        : [];
    let closureContactsAdded = 0;
    if (closureIslands.length > 0) {
        for (let pass = 0; pass < START_SUPPORT_CONSTANTS.maxPasses; pass++) {
            let tips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
            let nonSpikeTwigClosureTips = spikeTwigExclude
                ? collectSupportTips(draft, modelId, spikeTwigExclude)
                : collectSupportTips(draft, modelId);
            let nonSpikeClosureTipIndex = nonSpikeTwigClosureTips.length > 0
                ? new TipIndex(nonSpikeTwigClosureTips, TIP_COVERAGE_RADIUS_MM)
                : undefined;
            const closurePlacedByRegion = countPlacedByRegion();
            let placedThisPass = 0;
            for (const island of closureIslands) {
                const isStart = island.startIsland === true;
                if (!isStart && island.source === 'overhang') {
                    const rb = regionBudgets.get(island.id);
                    if (rb && (closurePlacedByRegion.get(island.id) ?? 0) >= rb.nMax) {
                        continue;
                    }
                }
                const isProtectedDiscrete = !isStart
                    && island.source !== 'overhang'
                    && isPolicyProtectedIsland(island, placementPolicy);
                const islandTips = (isStart || island.source === 'overhang' || island.coveredByOverhangId !== undefined)
                    ? nonSpikeTwigClosureTips
                    : tips;
                const area = startFootprintAreaMm2(island);
                const recipe = startRecipeForArea(area);
                const radius = isStart
                    ? recipe.coverageRadiusMm
                    : island.source === 'overhang'
                        ? coverageRadiusForRegion(island)
                        : isProtectedDiscrete
                            ? Math.max(0.28, 0.5 * placementPolicy.tipContactDiameterMm + 0.12)
                            : TIP_COVERAGE_RADIUS_MM;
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
                    const directHit = isDiscreteIslandHit(island, nonSpikeTwigClosureTips);
                    if (!status.pancakeRisk && directHit) continue;
                    countFloor = Math.max(directHit ? 0 : 1, status.minContacts - status.contacts);
                    coverageTarget = recipe.coverageTarget;
                } else if (isProtectedDiscrete) {
                    if (isProtectedDiscreteIslandCoveredByTips(
                        island,
                        islandTips,
                        placementPolicy.tipContactDiameterMm,
                        resolvedMesh,
                    )) {
                        continue;
                    }
                    coverageTarget = 1.0;
                    countFloor = 1;
                } else if (island.source !== 'overhang') {
                    if (isDiscreteIslandHit(island, islandTips)) continue;
                    coverageTarget = 1.0;
                    countFloor = 1;
                } else {
                    // The main density pass honours the user's coverage target;
                    // this is the final closure and a visibly uncovered island
                    // reads as a bug no matter what the percentage says. Cover
                    // the remaining footprint completely.
                    coverageTarget = 1.0;
                    const contacts = countIslandContacts(island, eligible, radius, resolvedMesh);
                    const coverage = island.contactVoxels && island.contactVoxels.count > 0
                        ? computeRegionCoverage(
                            island,
                            eligible,
                            radius,
                            resolvedMesh,
                            eligible === nonSpikeTwigClosureTips ? nonSpikeClosureTipIndex : undefined,
                        )
                        : contacts > 0 ? 1 : 0;
                    if (contacts > 0 && coverage >= coverageTarget) continue;
                    countFloor = contacts === 0 ? 1 : 0;
                }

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
                        regionBudgets,
                        placedCountByRegion: closurePlacedByRegion,
                        zRange: modelZRange,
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
                for (const candidate of candidates) {
                    if (placeOne(candidate) === 'reject') continue;
                    placedThisPass++;
                    closurePlacedByRegion.set(island.id, (closurePlacedByRegion.get(island.id) ?? 0) + 1);
                    tips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                    nonSpikeTwigClosureTips = spikeTwigExclude
                        ? collectSupportTips(draft, modelId, spikeTwigExclude)
                        : collectSupportTips(draft, modelId);
                    nonSpikeClosureTipIndex = nonSpikeTwigClosureTips.length > 0
                        ? new TipIndex(nonSpikeTwigClosureTips, TIP_COVERAGE_RADIUS_MM)
                        : undefined;
                    if (isStart) {
                        const after = assessStartSupport(
                            island,
                            nonSpikeTwigClosureTips,
                            resolvedMesh,
                            { tipDiameterMm: activeBand.tipContactDiameterMm },
                        );
                        if (!after.pancakeRisk && isDiscreteIslandHit(island, collectSupportTips(draft, modelId))) break;
                    }
                }
            }
            closureContactsAdded += placedThisPass;
            if (placedThisPass === 0) break;
        }
    }
    if (closureContactsAdded > 0) {
        console.log(LOG_PREFIX, `Island coverage closure: ${closureContactsAdded} contact(s) placed`);
    }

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
    const forceBudgetMaxZBySurfaceId = buildForceBudgetMaxZBySurfaceId(
        [...causalForceBudgetSurfaces, ...deferredIslands],
        slenderPart,
    );
    const forceBudgetHeadroomOpts = {
        slenderPart,
        partThicknessMm: poseStability?.thicknessMm ?? 0,
        maxZBySurfaceId: forceBudgetMaxZBySurfaceId,
    };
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

        let budgetGraph = buildSupportGraph(draft, modelId);
        if (budgetGraph.tipCount > 0) {
            const initialDeficits = computeCausalComponentDeficits(
                budgetGraph,
                tractionProfile,
                causalForceBudgetSurfaces,
                supportStrengthMpa,
                FORCE_BUDGET_MAX_LAYERS,
                { maxZBySurfaceId: forceBudgetMaxZBySurfaceId },
            );

            // Step 1: Upsize existing overhang tip diameters (up to min(localFreeWidthCap, 0.44 mm))
            // on under-capacity cured components before spawning additional contacts.
            const upsizedIds = new Set<string>();
            const MAX_FORCE_BUDGET_TIP_DIA_MM = 0.44;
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
                    const localCap = Math.min(profile.maxContactDiameterMm ?? MAX_FORCE_BUDGET_TIP_DIA_MM, MAX_FORCE_BUDGET_TIP_DIA_MM);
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
                    FORCE_BUDGET_MAX_LAYERS,
                    { maxZBySurfaceId: forceBudgetMaxZBySurfaceId },
                )
                : initialDeficits;

            const existingTips = collectSupportTips(draft, modelId, spikeTwigExclude);
            const fbCandidates: CandidatePoint[] = [];
            const forceBudgetPassCap = computeForceBudgetPassCap(
                tractionProfile.peakAreaMm2,
                autoSettings.areaPerSupportMm2,
            );
            const addTipDiaMm = Math.min(MAX_FORCE_BUDGET_TIP_DIA_MM, Math.max(activeBand.tipContactDiameterMm, 0.38));
            const perNewTipCapN = (supportStrengthMpa * Math.PI * 0.25 * addTipDiaMm * addTipDiaMm) / VON_MISES_SHEAR_FACTOR;
            const placedByRegionFb = countPlacedByRegion();

            for (const def of remainingDeficits) {
                if (fbCandidates.length >= forceBudgetPassCap) break;
                if (!(def.deficitN > 1e-4) || def.ancestorSurfaces.length === 0) continue;
                let needed = Math.min(
                    forceBudgetPassCap - fbCandidates.length,
                    Math.ceil(def.deficitN / Math.max(1e-4, perNewTipCapN)),
                );
                if (needed <= 0) continue;

                // 3-tier uncovered-first + low-Z priority across ancestor surfaces
                // and any deferred islands below the slice, keeping all steepFlat in Tier 2.
                const ancestorIdSet = new Set(def.ancestorSurfaces.map((s) => s.id));
                const candidateSurfaces: DetectedIsland[] = [...def.ancestorSurfaces];
                for (const di of deferredIslands) {
                    const diCapZ = forceBudgetMaxZBySurfaceId.get(di.id);
                    if (diCapZ !== undefined && di.baseZ > diCapZ) continue;
                    if (!di.interior && di.baseZ <= def.layerZMm + 0.5 && !ancestorIdSet.has(di.id)) {
                        candidateSurfaces.push(di);
                    }
                }
                const orderedSurfaces = candidateSurfaces.sort((a, b) =>
                    (forceBudgetSurfaceTier(a, placedByRegionFb, regionBudgets)
                        - forceBudgetSurfaceTier(b, placedByRegionFb, regionBudgets))
                    || (a.baseZ - b.baseZ)
                    || ((b.areaMm2 ?? 0) - (a.areaMm2 ?? 0))
                    || a.id.localeCompare(b.id),
                );
                const seeds = [{ x: def.copX, y: def.copY, demandN: def.demandN, capacityN: def.capacityN }];
                const allActiveTips = [
                    ...existingTips,
                    ...fbCandidates.map((c) => c.tipPos),
                ];

                for (const island of orderedSurfaces) {
                    if (needed <= 0 || fbCandidates.length >= forceBudgetPassCap) break;
                    const regionHeadroom = computeForceBudgetRegionHeadroom(
                        island,
                        island.id,
                        needed,
                        placedByRegionFb,
                        regionBudgets,
                        autoSettings,
                        forceBudgetHeadroomOpts,
                    );
                    if (regionHeadroom <= 0) continue;
                    const take = Math.min(needed, regionHeadroom, forceBudgetPassCap - fbCandidates.length);
                    const surfaceMaxZ = forceBudgetMaxZBySurfaceId.get(island.id);
                    const points = island.contactVoxels && island.contactVoxels.count > 0
                        ? selectForceCoveragePoints(
                            island,
                            seeds,
                            allActiveTips,
                            take,
                            {
                                sigmaMm: Math.max(1.2, coverageRadiusForRegion(island)),
                                minSpacingMm: Math.min(MIN_FORCE_BUDGET_ADD_SPACING_MM, 1.4),
                                zRange: modelZRange,
                                maxZMm: surfaceMaxZ,
                            },
                        )
                        : [];
                    for (const point of points) {
                        if (needed <= 0 || fbCandidates.length >= forceBudgetPassCap) break;
                        placedByRegionFb.set(island.id, (placedByRegionFb.get(island.id) ?? 0) + 1);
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
                            gridPoint: !augmented,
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
            if (fbCandidates.length < forceBudgetPassCap) {
                const budget = computeForceBudgetFromGraph(
                    budgetGraph,
                    tractionProfile,
                    forceBudgetSurfaces,
                    supportStrengthMpa,
                    undefined,
                    { maxZBySurfaceId: forceBudgetMaxZBySurfaceId },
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

                const orderedGroups = [...groups.entries()].sort(([idA, gA], [idB, gB]) => {
                    const sA = gA.island ?? { id: idA, steepFlat: gA.rows[0].addPoint!.steepFlat, baseZ: gA.rows[0].addPoint!.pos.z, areaMm2: 0 };
                    const sB = gB.island ?? { id: idB, steepFlat: gB.rows[0].addPoint!.steepFlat, baseZ: gB.rows[0].addPoint!.pos.z, areaMm2: 0 };
                    return (forceBudgetSurfaceTier(sA, placedByRegionFb, regionBudgets)
                        - forceBudgetSurfaceTier(sB, placedByRegionFb, regionBudgets))
                        || (sA.baseZ - sB.baseZ)
                        || ((sB.areaMm2 ?? 0) - (sA.areaMm2 ?? 0))
                        || idA.localeCompare(idB);
                });

                const existingPlusAdded = [
                    ...existingTips,
                    ...fbCandidates.map((c) => c.tipPos),
                ];
                for (const [islandId, group] of orderedGroups) {
                    if (fbCandidates.length >= forceBudgetPassCap) break;
                    const needed = forceDrivenContactCount(group.deficitN, group.capacityN);
                    if (needed <= 0) continue;
                    const island = group.island;
                    const regionHeadroom = computeForceBudgetRegionHeadroom(
                        island,
                        islandId,
                        needed,
                        placedByRegionFb,
                        regionBudgets,
                        autoSettings,
                        forceBudgetHeadroomOpts,
                    );
                    if (regionHeadroom <= 0) continue;
                    const remaining = forceBudgetPassCap - fbCandidates.length;
                    const take = Math.min(needed, regionHeadroom, remaining);
                    if (take <= 0) continue;
                    const seedRows = group.rows;
                    const firstPoint = seedRows[0].addPoint!;
                    const surfaceMaxZ = forceBudgetMaxZBySurfaceId.get(islandId);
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
                            take,
                            {
                                sigmaMm: Math.max(1.2, coverageRadiusForRegion(island)),
                                minSpacingMm: MIN_FORCE_BUDGET_ADD_SPACING_MM,
                                zRange: modelZRange,
                                maxZMm: surfaceMaxZ,
                            },
                        )
                        : [];
                    if (points.length === 0) {
                        for (const row of seedRows) {
                            if (points.length >= take) break;
                            const p = row.addPoint!.pos;
                            if (surfaceMaxZ !== undefined && p.z > surfaceMaxZ) continue;
                            if (points.some((other) => Math.hypot(other.x - p.x, other.y - p.y) < MIN_FORCE_BUDGET_ADD_SPACING_MM)) continue;
                            if (existingPlusAdded.some((other) => Math.hypot(other.x - p.x, other.y - p.y) < MIN_FORCE_BUDGET_ADD_SPACING_MM)) continue;
                            points.push({ x: p.x, y: p.y, z: p.z, score: 0 });
                        }
                    }

                    for (const point of points) {
                        if (fbCandidates.length >= forceBudgetPassCap) break;
                        placedByRegionFb.set(islandId, (placedByRegionFb.get(islandId) ?? 0) + 1);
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
                            gridPoint: !augmented,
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
                    if (!candidate.gridPoint) forceBudgetAugmentedPlaced++;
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

    // ── Trunk-error retry ────────────────────────────────────────────
    // A candidate whose trunk cannot be built used to be dropped whenever it did
    // not come through the trunk-anchor pass (gap-fill, near-plate, clustered
    // members). Retry those as a wide fan onto any clear host: the same leaf/
    // branch the rescue queue builds for anchors, so a contact whose pillar is
    // occluded still gets a load path instead of nothing.
    let trunkErrorRetriesAttempted = 0;
    let trunkErrorRetriesRescued = 0;
    if (trunkErrorBacklog.length > 0 && resolvedMesh) {
        let retryPool: FanShaftPoint[] | null = null;
        for (const candidate of trunkErrorBacklog.slice(0, MAX_TRUNK_ERROR_RETRIES)) {
            trunkErrorRetriesAttempted++;
            const preset = presetForArea(candidate.islandAreaMm2);
            const isProtectedRetry = isPolicyProtectedCandidate(candidate, placementPolicy);
            try {
                if (!retryPool) retryPool = collectFanShaftPoints(draft);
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
                    retryPool = null;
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
                        if (!retryPool) retryPool = collectFanShaftPoints(draft);
                        const pFan = fanLeafToHost(
                            pCand.tipPos,
                            pCand.modelId,
                            retryPool,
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
                            retryPool = null;
                            trunkErrorRetriesRescued++;
                            if (rejectionReasons.trunk_build_error) {
                                rejectionReasons.trunk_build_error--;
                                rejectedCount = Math.max(0, rejectedCount - 1);
                            }
                            break;
                        }
                    }
                }
            } catch {
                // A rescue is best-effort; the original rejection stands.
            }
        }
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
                gridHostIds,
                gridEnabled: Boolean(gridEnabled),
                policy: placementPolicy,
                mesh: resolvedMesh ?? undefined,
                layerHeightMm: effectiveLayerHeightMm,
                tipIndex,
                tractionProfile,
                supportStrengthMpa,
                bandShaftDiameterMm: activeBand.shaftDiameterMm * autoSettings.sizeScale,
                columnBaseIslandIds: columnBaseByIslandId.size > 0 ? new Set(columnBaseByIslandId.keys()) : undefined,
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
    }

    const recomputeCoverageAnalytics = (currentDraft: SupportState) =>
        computeCoverageAnalyticsSnapshot(currentDraft, islands, modelId, resolvedMesh, spikeTwigEntityIds, placementPolicy);
    const coverageSnapshot = recomputeCoverageAnalytics(draft);
    const { supportedIds, totalArea } = coverageSnapshot;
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
        `Coverage: ${analytics.islandsCovered}/${islands.length} islands (${(analytics.areaCoverage * 100).toFixed(0)}% of area). ` +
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
        const shaftPoints = collectFanShaftPoints(draft);
        if (shaftPoints.length === 0) {
            console.log(LOG_PREFIX, `Leaf fanning pass ${pass}: no shaft points — breaking.`);
            break;
        }

        let fannedCount = 0;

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
            if (intentionallyUncoveredIds.has(island.id) || skippedMicroIds.has(island.id) || supportedIds.has(island.id)) {
                continue;
            }
            // An internal contact may not fan to an exterior host; its only
            // legal support is the cavity bridge tried at placement time.
            if (island.interior) continue;
            const isProtectedFanIsland = isPolicyProtectedIsland(island, placementPolicy);
            const isProtectedDiscreteFan = isProtectedFanIsland && island.source !== 'overhang';
            const currentFanTips = isProtectedDiscreteFan
                ? collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true })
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
                        const hitDistXY = Math.hypot(resolvedFan.point.x - fanCandidate.tipPos.x, resolvedFan.point.y - fanCandidate.tipPos.y);
                        const keepDiscreteAnchor = fanCandidate.source !== 'overhang'
                            && (
                                hitDistXY > 0.22
                                || Math.abs(resolvedFan.point.z - fanCandidate.tipPos.z) > 0.10
                            );
                        if (keepDiscreteAnchor) {
                            fanCandidate.tipNormal = clampDiscreteAnchorNormal(resolvedFan.normal, hitDistXY);
                        } else {
                            fanCandidate.tipPos = resolvedFan.point;
                            fanCandidate.zHeight = resolvedFan.point.z;
                        }
                    }
                    applyContactTipCaps([fanCandidate], resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                }
                const fanTag = tIdx === 0 ? `auto-fan-${island.id}-p${pass}` : `auto-fan-${island.id}-sub${tIdx}-p${pass}`;
                let fan = fanLeafToHost(
                    { x: fanCandidate.tipPos.x, y: fanCandidate.tipPos.y, z: fanCandidate.tipPos.z },
                    modelId,
                    shaftPoints,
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
                            shaftPoints,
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
                if (!supportedIds.has(island.id)) {
                    const allCoveredNow = !isProtectedDiscreteFan || isProtectedDiscreteIslandCoveredByTips(
                        island,
                        collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true }),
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
                        for (let i = forestLedger.length - 1; i >= 0; i--) {
                            if (forestLedger[i].entityId === supersededStubId) forestLedger.splice(i, 1);
                        }
                    }
                    // The tips are voxel-island footprints — island origin.
                    built.branch.origin = 'island';
                    const memberTypeId = builtMemberTypeId(built.branch);
                    draft = draftAddPrimitive(draft, 'knots', parentKnot);
                    draft = draftAddEntity(draft, memberTypeId, built.branch);
                    registerEntityTips(tipIndex, memberTypeId, built.branch, activeBand.tipContactDiameterMm);
                    if (isLedgerKind(memberTypeId)) {
                        const cellArea = area / (rows * cols);
                        forestLedger.push({
                            displayId: `stub-${island.id}-${r}-${c}`,
                            kind: memberTypeId,
                            entityId: built.branch.id,
                            islandId: island.id,
                            areaMm2: cellArea,
                            zHeight: resolved.point.z,
                            preset: presetForArea(cellArea),
                            bandShaftMm: band.shaftDiameterMm,
                        });
                    }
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
    reportPhase('Merging trunk roots', 0, 1);
    timingStart('merge-trunk-roots');
    let rootMergeStats: { merged: number; refusals: Partial<Record<string, number>> } | undefined;

    if (changed) {
        try {
            const mergeResult = mergeNearbyTrunkRoots(draft, modelId, {
                mesh: resolvedMesh ?? undefined,
                gridHostIds,
                maxAttachments: autoSettings.maxAttachmentsPerTrunk ?? 12,
                maxAngleDeg: Math.min(
                    autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
                    memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
                ),
                fanRadiusMm: Math.max(MIN_LEAF_FAN_RADIUS_MM, autoSettings.leafFanRadiusMm ?? LEAF_FAN_RADIUS_MM),
                gridHostFanRadiusMm: GRID_HOST_FAN_RADIUS_MM,
                worldGridSpacingMm: gridEnabled ? (getSettings().grid?.spacingMm ?? 4) : undefined,
                autoSettings,
                tipIndex,
            });
            if (mergeResult.merged > 0) {
                draft = mergeResult.draft;
                bumpDraftVersion(draft);
                applyRootMergeLedgerReplacements(forestLedger, mergeResult.replacements);
                rootMergeStats = { merged: mergeResult.merged, refusals: mergeResult.refusals };
                const refusalText = Object.entries(mergeResult.refusals)
                    .map(([reason, count]) => `${reason}=${count}`)
                    .join(', ');
                console.log(LOG_PREFIX,
                    `Root merge: ${mergeResult.merged} co-located trunk(s) re-fanned onto a shared host`
                    + (refusalText ? ` | refusals: ${refusalText}` : ''));
            }
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Root merge failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    timingEnd('merge-trunk-roots');
    reportPhase('Merging trunk roots', 1, 1);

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
        rehostRadiusMm: CROSS_REHOST_RADIUS_MM,
        symmetricConsolidation: autoSettings.debugSymmetricLeafConsolidation === true,
        collectShaftPoints: (d, near, radiusMm) => [
            ...collectFanShaftPoints(d, near, radiusMm),
            ...collectBranchFanShaftPoints(d, modelId, undefined, near, radiusMm),
        ],
        tryAttachCloserLeaf: ({ draftWithoutOld, tipPos, tipNormal, oldSpanMm, origin, tipDiameterMm, oldLeafId, pool, requiredSpanReductionMm }) => {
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
                oldSpanMm - (requiredSpanReductionMm ?? 0.5),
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
                },
            );
            // A shorter leaf is only worth it when its built cone frustum
            // clears the model; otherwise the original leaf stays.
            if (attached.ok && resolvedMesh) {
                const leaf = attached.draft.leaves[attached.entityId];
                const knot = leaf ? attached.draft.knots[leaf.parentKnotId] : undefined;
                if (leaf && knot && contactConeCollides(knot.pos, leaf.contactCone, resolvedMesh)) {
                    return { ok: false as const, reason: 'blocked' as const };
                }
            }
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

    if (changed) {
        try {
            // Stage (2): Rehost legacy entity-keyed knots, then re-parent long leaves onto closer clear hosts before resizing.
            const rehosted = rehostLegacyKnots(draft, modelId);
            if (rehosted !== draft) {
                draft = rehosted;
                console.log(LOG_PREFIX, 'Legacy knot rehost: entity id → segment id');
            }
            const closerLeafRehost = runCloserLeafRehost(draft);
            if (closerLeafRehost.rehostedCount > 0) {
                draft = closerLeafRehost.draft;
                console.log(LOG_PREFIX, `Closer-host leaf rehost: shortened ${closerLeafRehost.rehostedCount} long leaf/leaves.`);
            }
        } catch (e) {
            console.warn(LOG_PREFIX,
                `Legacy/closer-host rehost failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
        }
    }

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

    changed = Object.values(placed).some((count) => count > 0);
    if (!changed && deferredEmptyReason !== null) {
        return noopPlan(makeResult(emptyPlacedCounts(), rejectedCount, false, deferredEmptyReason));
    }

    if (changed) {
        try {
            bumpDraftVersion(draft);
            const preResizeTrunks = draft.trunks;
            perfMark('resize:profile');
            const resized = computeForestDiameterProfile(draft, modelId);
            perfMeasure('resize:profile', 'resize:profile');
            if (resized !== draft) {
                if (resolvedMesh) {
                    // Guard against self-inflicted `hostBlocked` culls: if thickening
                    // a trunk pushed a previously clear shaft into the model mesh,
                    // keep that trunk at its collision-free pre-resize diameter instead
                    // of thickening it into a collision and culling the whole tree.
                    let revertedCount = 0;
                    let safeTrunks: SupportState['trunks'] | null = null;
                    for (const [tid, trunk] of Object.entries(resized.trunks)) {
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
                        if (isHostShaftBlocked(trunk, resolvedMesh)) {
                            if (!safeTrunks) safeTrunks = { ...resized.trunks };
                            safeTrunks[tid] = prevTrunk;
                            revertedCount++;
                        }
                    }
                    draft = safeTrunks ? { ...resized, trunks: safeTrunks } : resized;
                    if (revertedCount > 0) {
                        console.log(LOG_PREFIX, `Forest resize clearance guard: kept ${revertedCount} tight-clearance trunk(s) at placed diameter.`);
                    }
                } else {
                    draft = resized;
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
                const culled = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester);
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
                            const prevEntry = forestLedger.find((e) => e.entityId === item.id);
                            const recandidate: CandidatePoint = {
                                id: `${item.id}-requeue`,
                                ...(prevEntry?.islandId ? { islandId: prevEntry.islandId } : {}),
                                tipPos: item.cone.pos,
                                tipNormal: item.cone.surfaceNormal ?? item.cone.normal,
                                modelId,
                                source: item.origin === 'overhang' ? 'overhang' : item.origin === 'reinforcement' ? 'reinforcement' : 'voxel',
                                islandAreaMm2: 0.05,
                                zHeight: item.cone.pos.z,
                                priority: 0,
                                tipDiameterMm: item.cone.profile?.maxContactDiameterMm ?? item.cone.profile?.contactDiameterMm,
                            };
                            if (slimSpikeCandidateIds.has(item.id) || (prevEntry !== undefined && slimSpikeCandidateIds.has(prevEntry.displayId))) {
                                slimSpikeCandidateIds.add(recandidate.id);
                            }
                            preResolvedCandidates.add(recandidate);
                            try {
                                const placeRecandidate = () => placeOneCandidate(recandidate, draft, autoSettings, gridHostIds, resolvedMesh, modelCtx, false, preResolvedCandidates, false, cavityTester, undefined, tipIndex, forestLedger);
                                const result = recandidate.tipNormal.z > -0.26
                                    ? withScopedTipConePolicy('adaptive', 30, placeRecandidate)
                                    : placeRecandidate();
                                draft = result.draft;
                                if (result.kind === 'reject') rejectedCount++;
                                else {
                                    placed[result.kind]++;
                                    if (result.gridFallback) diagnostics.gridFallbacks++;
                                }
                                if (result.preset) presets[result.preset]++;
                                if (result.entityId && isLedgerKind(result.kind)) {
                                    forestLedger.push({
                                        displayId: recandidate.id,
                                        kind: result.kind,
                                        entityId: result.entityId,
                                        ...(prevEntry?.islandId ? { islandId: prevEntry.islandId } : {}),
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
                        const recheck = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester);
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
                                const wave2Pool = collectFanShaftPoints(draft);
                                let wave2Rescued = 0;
                                for (const item of wave2Items) {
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
                                            const prevEntry = forestLedger.find((e) => e.entityId === item.id);
                                            if (slimSpikeCandidateIds.has(item.id) || (prevEntry !== undefined && slimSpikeCandidateIds.has(prevEntry.displayId))) {
                                                slimSpikeCandidateIds.add(wave2DisplayId);
                                            }
                                            forestLedger.push({
                                                displayId: wave2DisplayId,
                                                kind: fan.kind,
                                                entityId: fan.entityId,
                                                ...(prevEntry?.islandId ? { islandId: prevEntry.islandId } : {}),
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

                            const tryRung1Straight = (allowOffGridFallback: boolean): { draft: SupportState; entityId: string; kind: SupportTypeId; gridFallback?: boolean } | null => {
                                const built = buildTrunkData({
                                    tipPos: contact.tipPos,
                                    tipNormal,
                                    modelId,
                                    mesh: resolvedMesh ?? undefined,
                                    isPreview: false,
                                    isSmallIsland: contact.tipDiameterMm !== undefined || contact.tipPos.z < 15,
                                    ignoreGrid: !gridEnabled || allowOffGridFallback,
                                    allowGridFallback: allowOffGridFallback,
                                });
                                if (contact.tipDiameterMm !== undefined && built.trunk.contactCone) {
                                    built.trunk = {
                                        ...built.trunk,
                                        contactCone: applyExplicitTipCapToCone(built.trunk.contactCone, contact.tipDiameterMm),
                                    };
                                }
                                if (built.error || !built.root) return null;
                                const gridSpacing = getSettings().grid?.spacingMm ?? 2.0;
                                const offGridRoot = gridEnabled && gridSpacing > 0
                                    ? Math.hypot(
                                        built.root.transform.pos.x - Math.round(built.root.transform.pos.x / gridSpacing) * gridSpacing,
                                        built.root.transform.pos.y - Math.round(built.root.transform.pos.y / gridSpacing) * gridSpacing,
                                    ) > 0.05
                                    : false;
                                if (gridEnabled && !allowOffGridFallback && offGridRoot) return null;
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
                                if (offGridRoot) diagnostics.gridFallbacks++;
                                return { draft: nextDraft, entityId: built.trunk.id, kind: 'trunk', ...(offGridRoot ? { gridFallback: true } : {}) };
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
                                const liveGridSettings = getSettings().grid;
                                const dogleg = buildSilhouetteDoglegCore({
                                    candidate: synthCand,
                                    draftForRoots: draftWithoutOld,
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
                                        maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(draftWithoutOld, modelId, activeBand.shaftDiameterMm),
                                    },
                                );
                                if (!built) return null;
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
                                if (maxSpanMm > MAX_CAVITY_BRIDGE_MM) return null;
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

                            const runRungs = () =>
                                tryRung1Straight(false)
                                ?? tryRung2Dogleg()
                                ?? (gridEnabled ? tryRung1Straight(true) : null)
                                ?? tryRung3CavityBridge();
                            return tipNormal.z > -0.26
                                ? withScopedTipConePolicy('adaptive', 30, runRungs)
                                : runRungs();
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
                                collectCrossPool: (d, pos) => [
                                    ...collectFanShaftPoints(d, pos, CROSS_REHOST_RADIUS_MM + 1),
                                    ...collectBranchFanShaftPoints(
                                        d,
                                        modelId,
                                        undefined,
                                        pos,
                                        CROSS_REHOST_RADIUS_MM + 1,
                                        pendingCrossBranchIds,
                                    ),
                                ],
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
                                onMemberCulled: (_kind, culledId, contact) => {
                                    if (contact?.tipPos) {
                                        culledCrossOrphanXY.push({ x: contact.tipPos.x, y: contact.tipPos.y });
                                    }
                                    removeLedgerRowsForEntity(culledId);
                                },
                            });
                        };
                        const culledCrossOrphanXY: Array<{ x: number; y: number }> = [];
                        const crossResult = runCrossRepairPass(draft, crossOrphans);
                        let resolvedTotal = crossResult.resolvedCount;
                        let culledTotal = crossResult.culledCount;
                        let trunkTotal = crossResult.standaloneTrunkCount;
                        const resolvedAllIds = new Set(crossResult.resolvedIds);
                        const culledAllIds = new Set(crossResult.culledIds);
                        if (crossResult.resolvedCount > 0 || crossResult.culledCount > 0) {
                            draft = crossResult.draft;
                            bumpDraftVersion(draft);
                            let postCrossCheck = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester);
                            draft = postCrossCheck.draft;
                            unregisterCulledOrphans(tipIndex, draft, postCrossCheck.orphans);
                            const remainingCross = postCrossCheck.orphans.filter((o) => o.reason === 'cross');
                            if (remainingCross.length > 0) {
                                const pass2 = runCrossRepairPass(draft, remainingCross);
                                resolvedTotal += pass2.resolvedCount;
                                culledTotal += pass2.culledCount;
                                trunkTotal += pass2.standaloneTrunkCount;
                                for (const id of pass2.resolvedIds) resolvedAllIds.add(id);
                                for (const id of pass2.culledIds) culledAllIds.add(id);
                                if (pass2.resolvedCount > 0 || pass2.culledCount > 0) {
                                    draft = pass2.draft;
                                    bumpDraftVersion(draft);
                                    postCrossCheck = validateAndCullOrphans(draft, resolvedMesh ?? undefined, modelId, cavityTester);
                                    draft = postCrossCheck.draft;
                                    unregisterCulledOrphans(tipIndex, draft, postCrossCheck.orphans);
                                }
                            }
                            if (resolvedTotal > 0) {
                                const postCrossCloser = runCloserLeafRehost(draft);
                                if (postCrossCloser.rehostedCount > 0) {
                                    draft = postCrossCloser.draft;
                                    bumpDraftVersion(draft);
                                }
                            }
                            if (culledTotal > 0 && resolvedMesh) {
                                const tryPlacePostCullCandidate = (rc: CandidatePoint, displaySuffix: string, preResolvedTip = true): boolean => {
                                    const isProtectedRc = isPolicyProtectedCandidate(rc, placementPolicy);
                                    const tryOnce = (cand: CandidatePoint, isPreResolved: boolean): boolean => {
                                        const pool = [
                                            ...collectFanShaftPoints(draft, cand.tipPos, CROSS_REHOST_RADIUS_MM + 1),
                                            ...collectBranchFanShaftPoints(draft, modelId, undefined, cand.tipPos, CROSS_REHOST_RADIUS_MM + 1),
                                        ];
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
                                            bumpDraftVersion(draft);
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
                                        bumpDraftVersion(draft);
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
                                for (const island of postCullStarts) {
                                    const status = assessStartSupport(
                                        island,
                                        collectSupportTips(draft, modelId, phase4SpikeTwigExclude),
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
                                            existingSameLayerTips: sameLayerStartTips(collectSupportTips(draft, modelId, phase4SpikeTwigExclude), island.baseZ),
                                        },
                                    );
                                    applyContactTipCaps(rescueCandidates, resolvedMesh, autoSettings.tipContactMarginScale, autoSettings);
                                    for (const rc of rescueCandidates) {
                                        if (!tryPlacePostCullCandidate(rc, 'start-recov')) continue;
                                        const after = assessStartSupport(
                                            island,
                                            collectSupportTips(draft, modelId, phase4SpikeTwigExclude),
                                            resolvedMesh,
                                            { tipDiameterMm: activeBand.tipContactDiameterMm },
                                        );
                                        if (!after.pancakeRisk) break;
                                    }
                                }

                                // Non-start post-cull re-closure (matches REGION_COVERAGE_TARGET = 0.95 for overhangs,
                                // 0.90 for discrete/point islands, honoring spikeTwigExclude).
                                // Restrict re-scanned islands to those whose XY bbox overlaps at least one culled
                                // cross-orphan support XY (±6.0 mm margin), and skip steepFlat faces.
                                const POST_CULL_REGION_COVERAGE_TARGET = 0.95;
                                const POST_CULL_BBOX_MARGIN_MM = 6.0;
                                const islandOverlapsCulledCrossOrphan = (isl: DetectedIsland): boolean => {
                                    if (culledCrossOrphanXY.length === 0) return false;
                                    let minX = isl.contact.x;
                                    let maxX = isl.contact.x;
                                    let minY = isl.contact.y;
                                    let maxY = isl.contact.y;
                                    const bounds = isl.contactVoxels && isl.contactVoxels.count > 0
                                        ? footprintBounds(isl.contactVoxels)
                                        : null;
                                    if (bounds) {
                                        minX = bounds.minX;
                                        maxX = bounds.maxX;
                                        minY = bounds.minY;
                                        maxY = bounds.maxY;
                                    } else if (isl.subApexes) {
                                        for (const ap of isl.subApexes) {
                                            if (ap.x < minX) minX = ap.x;
                                            if (ap.x > maxX) maxX = ap.x;
                                            if (ap.y < minY) minY = ap.y;
                                            if (ap.y > maxY) maxY = ap.y;
                                        }
                                    }
                                    for (let ci = 0; ci < culledCrossOrphanXY.length; ci++) {
                                        const pt = culledCrossOrphanXY[ci];
                                        if (
                                            pt.x >= minX - POST_CULL_BBOX_MARGIN_MM
                                            && pt.x <= maxX + POST_CULL_BBOX_MARGIN_MM
                                            && pt.y >= minY - POST_CULL_BBOX_MARGIN_MM
                                            && pt.y <= maxY + POST_CULL_BBOX_MARGIN_MM
                                        ) {
                                            return true;
                                        }
                                    }
                                    return false;
                                };
                                const postCullNonStarts = culledCrossOrphanXY.length === 0
                                    ? []
                                    : islandsToCover.filter(
                                        (isl) =>
                                            isl.startIsland !== true
                                            && !isl.grounded
                                            && !isl.interior
                                            && !isl.steepFlat
                                            && !intentionallyUncoveredIds.has(isl.id)
                                            && !skippedMicroIds.has(isl.id)
                                            && (
                                                startFootprintAreaMm2(isl) >= minClosureAreaMm2
                                                || isl.source === 'minima'
                                                || isPolicyProtectedIsland(isl, placementPolicy)
                                            )
                                            && islandOverlapsCulledCrossOrphan(isl),
                                    );
                                const isNonStartCovered = (
                                    isl: DetectedIsland,
                                    allTips: Array<{ x: number; y: number; z: number }>,
                                    nonSpikeTwigTips: Array<{ x: number; y: number; z: number }>,
                                    nonSpikeIndex?: TipIndex,
                                    allIndex?: TipIndex,
                                ): { covered: boolean; eligible: Array<{ x: number; y: number; z: number }>; radius: number; target: number } => {
                                    const useNonSpike = isl.source === 'overhang' || isl.coveredByOverhangId !== undefined;
                                    const islandTips = useNonSpike ? nonSpikeTwigTips : allTips;
                                    const radius = isl.source === 'overhang' ? coverageRadiusForRegion(isl) : TIP_COVERAGE_RADIUS_MM;
                                    const target = isl.source === 'overhang' ? POST_CULL_REGION_COVERAGE_TARGET : 0.90;
                                    if (isPolicyProtectedIsland(isl, placementPolicy) && isl.source !== 'overhang') {
                                        return {
                                            covered: isProtectedDiscreteIslandCoveredByTips(
                                                isl,
                                                islandTips,
                                                placementPolicy.tipContactDiameterMm,
                                                resolvedMesh,
                                            ),
                                            eligible: islandTips,
                                            radius,
                                            target,
                                        };
                                    }
                                    if (isl.contactVoxels && isl.contactVoxels.count > 0) {
                                        const cov = computeRegionCoverage(
                                            isl,
                                            islandTips,
                                            radius,
                                            resolvedMesh,
                                            useNonSpike ? nonSpikeIndex : allIndex,
                                        );
                                        return { covered: cov >= target, eligible: islandTips, radius, target };
                                    }
                                    const eligible = islandTips.filter((tip) => tip.z <= Math.max(isl.baseZ, isl.contact.z) + 0.5);
                                    const contacts = countIslandContacts(isl, eligible, radius, resolvedMesh);
                                    const bridged = contacts > 0 && (
                                        (isl.source === 'minima' || (isl.areaMm2 ?? 0) <= 2.0)
                                        || eligible.some((tip) =>
                                            Math.hypot(tip.x - isl.contact.x, tip.y - isl.contact.y) <= radius
                                            && tip.z <= isl.contact.z + 0.35
                                            && isl.contact.z - tip.z <= 1.5
                                            && hasSolidSurfaceBridge(resolvedMesh, tip, isl.contact),
                                        )
                                    );
                                    return { covered: bridged, eligible, radius, target };
                                };

                                if (postCullNonStarts.length > 0) {
                                    let allTips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                                    let nonSpikeTwigTips = collectSupportTips(draft, modelId, phase4SpikeTwigExclude);
                                    let allTipIndex = allTips.length > 0 ? new TipIndex(allTips, TIP_COVERAGE_RADIUS_MM) : undefined;
                                    let nonSpikeTipIndex = nonSpikeTwigTips.length > 0 ? new TipIndex(nonSpikeTwigTips, TIP_COVERAGE_RADIUS_MM) : undefined;
                                    const postCullPlacedByRegion = countPlacedByRegion();

                                    for (const isl of postCullNonStarts) {
                                        const initialCov = isNonStartCovered(isl, allTips, nonSpikeTwigTips, nonSpikeTipIndex, allTipIndex);
                                        if (initialCov.covered) continue;

                                        const isProtectedPostCullDiscrete =
                                            isPolicyProtectedIsland(isl, placementPolicy) && isl.source !== 'overhang';
                                        let recovCandidates: CandidatePoint[];
                                        if (isProtectedPostCullDiscrete) {
                                            const allApexes = isl.subApexes && isl.subApexes.length > 0
                                                ? [isl.contact, ...isl.subApexes]
                                                : [isl.contact];
                                            const uncoveredApexes = allApexes.filter(
                                                (ap) => !isProtectedApexCoveredByTips(ap, initialCov.eligible, placementPolicy.tipContactDiameterMm, resolvedMesh),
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
                                                    regionBudgets,
                                                    placedCountByRegion: postCullPlacedByRegion,
                                                    zRange: modelZRange,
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
                                        for (const rc of recovCandidates) {
                                            if (!tryPlacePostCullCandidate(rc, 'postcull', Boolean(rc.preResolved))) continue;
                                            postCullPlacedByRegion.set(isl.id, (postCullPlacedByRegion.get(isl.id) ?? 0) + 1);
                                            allTips = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                                            nonSpikeTwigTips = collectSupportTips(draft, modelId, phase4SpikeTwigExclude);
                                            allTipIndex = allTips.length > 0 ? new TipIndex(allTips, TIP_COVERAGE_RADIUS_MM) : undefined;
                                            nonSpikeTipIndex = nonSpikeTwigTips.length > 0 ? new TipIndex(nonSpikeTwigTips, TIP_COVERAGE_RADIUS_MM) : undefined;
                                            if (isNonStartCovered(isl, allTips, nonSpikeTwigTips, nonSpikeTipIndex, allTipIndex).covered) break;
                                        }
                                    }
                                }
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
                const resyncLegacy = rehostLegacyKnots(draft, modelId);
                if (resyncLegacy !== draft) draft = resyncLegacy;
                bumpDraftVersion(draft);
                const preResyncTrunks = draft.trunks;
                const resynced = computeForestDiameterProfile(draft, modelId);
                if (resynced !== draft) {
                    let candidateResync = resynced;
                    if (resolvedMesh) {
                        let safeResyncTrunks: SupportState['trunks'] | null = null;
                        for (const [tid, trunk] of Object.entries(resynced.trunks)) {
                            if (trunk.modelId !== modelId) continue;
                            const prevTrunk = preResyncTrunks[tid];
                            if (!prevTrunk || trunk === prevTrunk) continue;
                            const prevMaxDia = Math.max(0, ...prevTrunk.segments.map((s) => s.diameter ?? 0));
                            const nextMaxDia = Math.max(0, ...trunk.segments.map((s) => s.diameter ?? 0));
                            if (nextMaxDia <= prevMaxDia + 1e-4) continue;
                            if (isHostShaftBlocked(trunk, resolvedMesh)) {
                                if (!safeResyncTrunks) safeResyncTrunks = { ...resynced.trunks };
                                safeResyncTrunks[tid] = prevTrunk;
                            }
                        }
                        if (safeResyncTrunks) {
                            candidateResync = { ...resynced, trunks: safeResyncTrunks };
                        }
                    }
                    const resyncCheck = validateAndCullOrphans(candidateResync, resolvedMesh ?? undefined, modelId, cavityTester);
                    const blockingAfterResync = resyncCheck.orphans.filter(
                        (o) => o.reason === 'cross' || o.reason === 'hostBlocked',
                    );
                    if (blockingAfterResync.length > 0) {
                        const revertHostIds = new Set<string>();
                        for (const bo of blockingAfterResync) {
                            if (bo.hostId) revertHostIds.add(bo.hostId);
                            if (bo.reason === 'hostBlocked') revertHostIds.add(bo.id);
                        }
                        const revertedTrunks = { ...candidateResync.trunks };
                        for (const [tid, trunk] of Object.entries(candidateResync.trunks)) {
                            if (trunk.modelId !== modelId) continue;
                            const prevTrunk = preResyncTrunks[tid];
                            if (!prevTrunk || trunk === prevTrunk) continue;
                            if (revertHostIds.size === 0 || revertHostIds.has(tid)) {
                                revertedTrunks[tid] = prevTrunk;
                            }
                        }
                        candidateResync = { ...candidateResync, trunks: revertedTrunks };
                        const verifyFallback = validateAndCullOrphans(candidateResync, resolvedMesh ?? undefined, modelId, cavityTester);
                        if (verifyFallback.orphans.some((o) => o.reason === 'cross' || o.reason === 'hostBlocked')) {
                            candidateResync = { ...candidateResync, trunks: preResyncTrunks };
                        }
                    }
                    draft = candidateResync;
                    bumpDraftVersion(draft);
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
            const coneSynced = syncContactConeDiameters(draft, modelId, autoSettings, resolvedMesh);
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
            const finalCoverage = computeCoverageAnalyticsSnapshot(
                draft,
                islands,
                modelId,
                resolvedMesh,
                spikeTwigEntityIds,
            );
            analytics = {
                ...analytics,
                islandsCovered: finalCoverage.islandsCovered,
                islandsUncovered: finalCoverage.islandsUncovered,
                areaCoverage: finalCoverage.areaCoverage,
            };
            const forestReport = buildForestReport(draft, forestLedger, modelId);
            const bySource = { voxel: 0, minima: 0, intersection: 0, overhang: 0 };
            for (const island of islands) {
                (bySource as Record<string, number>)[island.source] = ((bySource as Record<string, number>)[island.source] ?? 0) + 1;
            }
            const scanTotalAreaMm2 = islands.reduce((sum, island) => sum + (island.areaMm2 ?? 0), 0);
            forestReport.scan = {
                islands: islands.length,
                bySource,
                overhangRegions: overhangIslands.length,
                anchorClusters: 0,
                anchorRegions: 0,
                candidates: candidates.length,
                totalAreaMm2: scanTotalAreaMm2,
                coveragePercent: analytics.areaCoverage * 100,
                uncoveredIslands: analytics.islandsUncovered,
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
            };
            // Report only: what a deficit budget would add and cull, in mm² of
            // unsupported surface. Nothing here changes the forest.
            const postCullContacts = collectPlacedContactsForBudget(draft, forestLedger, modelId);
            forestReport.loadBudget = computeLoadBudget({
                islands,
                contacts: postCullContacts,
                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                bandShaftDiameterMm: activeBand.shaftDiameterMm * autoSettings.sizeScale,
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
                        undefined,
                        { maxZBySurfaceId: buildForceBudgetMaxZBySurfaceId(forceBudgetSurfaces, slenderPart) },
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
            const startSupportTips = collectSupportTips(
                draft,
                modelId,
                spikeTwigEntityIds.size > 0 ? { excludeEntityIds: spikeTwigEntityIds } : undefined,
            );
            const allStartIslands = islands.filter(
                (island) => island.startIsland === true && !island.interior && !island.grounded,
            );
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

    if (changed && !autoSettings.debugSkipAutoBracing) {
        console.log(LOG_PREFIX, 'Running auto-brace...');
        try {
            perfMark('bracing:auto');
            // C1: Phase 5 stress struts intentionally co-locate without tipIndex rejection
            const braceResult = buildAutoBracedSnapshot(draft, getSettings().autoBracing, { modelId });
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
                let frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                    areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                    supportStrengthMpa,
                    memberStrengthMpa,
                    ...(plateContacts ? { plateContacts } : {}),
                    taperedConeStress: true,
                });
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
                const stressReinforcedEntityIds = new Set<string>();
                const autoBracingSettings = getSettings().autoBracing;
                for (let pass = 0; pass < MAX_STRESS_REINFORCE_PASSES; pass++) {
                    const tipOverTarget = frameStress.maxTipUtilizationPct > STRESS_TARGET_UTIL_PCT;
                    const memberOverTarget = frameStress.maxMemberUtilizationPct > STRESS_TARGET_UTIL_PCT;
                    const rockingOver = frameStress.maxTipRockingMm > ROCKING_THRESHOLD_MM;
                    if (!tipOverTarget && !memberOverTarget && !rockingOver) break;

                    let changedThisPass = false;
                    let reinforcedThisPass = 0;
                    let bracedThisPass = 0;
                    let bracedIds: ReadonlySet<string> = new Set();
                    const cappedStrutTargets: Array<{ entityId: string; entityKind: SupportTypeId }> = [];
                    // Reset per pass: a member braced in pass 1 may still be
                    // over after the verification solve and can be thickened in
                    // pass 2.
                    const structurallyAddressed = new Set<string>();

                    const isConeOnlyOverload = (entityId: string): boolean => {
                        const overloadedRoles = frameStress.memberSegments
                            .filter((seg) => seg.entityId === entityId && seg.utilizationPct > STRESS_TARGET_UTIL_PCT)
                            .map((seg) => seg.role ?? 'shaft');
                        return overloadedRoles.length > 0 && overloadedRoles.every((role) => role === 'cone');
                    };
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
                            },
                        )) {
                            if (action.kind === 'brace-rocking') {
                                if (requests.length >= MAX_STRESS_BRACES_PER_PASS) continue;
                                requests.push({
                                    aEntityId: action.aEntityId,
                                    bEntityId: action.bEntityId,
                                    atZMm: action.layerZMm,
                                });
                            } else if (action.kind === 'brace-member') {
                                if (
                                    !isConeOnlyOverload(action.entityId)
                                    && memberAtReinforcementCap(draft, action.entityKind, action.entityId)
                                ) {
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
                                            synthesisMaxAngleDeg: memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
                                            synthesisGridConfig: gridEnabled
                                                ? { enabled: true, spacingMm: getSettings().grid?.spacingMm ?? 2.0 }
                                                : undefined,
                                            gridEnabled: Boolean(gridEnabled),
                                            cavityTester,
                                        },
                                    );
                                    if (standalone.promoted) {
                                        draft = standalone.draft;
                                        if (standalone.gridFallback) diagnostics.gridFallbacks++;
                                        structurallyAddressed.add(action.entityId);
                                        if (standalone.trunkId) {
                                            replaceConsolidatedLedgerHost(forestLedger, action.entityId, 'trunk', standalone.trunkId);
                                            stressReinforcedEntityIds.add(standalone.trunkId);
                                        }
                                        stressReinforcedEntityIds.add(action.entityId);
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
                                        if (promoted.branchId) {
                                            replaceConsolidatedLedgerHost(forestLedger, action.entityId, 'branch', promoted.branchId);
                                            stressReinforcedEntityIds.add(promoted.branchId);
                                        }
                                        stressReinforcedEntityIds.add(action.entityId);
                                        promotedThisPass++;
                                        stressLeafPromotions++;
                                        changedThisPass = true;
                                    } else if (promoted.reason) {
                                        promotionSkips[promoted.reason] = (promotionSkips[promoted.reason] ?? 0) + 1;
                                    }
                                } else if (requests.length < MAX_STRESS_BRACES_PER_PASS) {
                                    const capped = !isConeOnlyOverload(action.entityId)
                                        && memberAtReinforcementCap(draft, action.entityKind, action.entityId);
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
                                    if (
                                        !isConeOnlyOverload(action.entityId)
                                        && memberAtReinforcementCap(draft, action.entityKind, action.entityId)
                                    ) {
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
                            { modelId },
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
                        );
                        if (braced.added > 0) {
                            draft = braced.snapshot;
                            stressBracesAdded += braced.added;
                            bracedThisPass = braced.added;
                            bracedIds = new Set(braced.bracedEntityIds);
                            for (const bid of braced.bracedEntityIds) stressReinforcedEntityIds.add(bid);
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
                                if (!trunkId) continue;
                                const entry = targetTrunks.get(trunkId) ?? { z: request.atZMm, entityIds: [] };
                                entry.entityIds.push(entityId);
                                targetTrunks.set(trunkId, entry);
                            }
                        }
                        for (const target of cappedStrutTargets) {
                            if (target.entityKind !== 'trunk') continue;
                            if (targetTrunks.has(target.entityId)) continue;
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
                            stressReinforcedEntityIds.add(trunkId);
                            for (const eid of target.entityIds) stressReinforcedEntityIds.add(eid);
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

                    // Closed-loop Tip & Tapered-Cone Reinforcement (85% target ceiling):
                    // Step A: upsize tip contact & cone-neck body diameter on overloaded
                    // tips and tapered cones BEFORE shaft capOverrides or model-to-model bridges.
                    interface FlankSpawnTarget {
                        entityId: string;
                        pos: Vec3;
                        origin?: SupportOrigin;
                        targetCapMm: number;
                        peakUtilPct: number;
                    }
                    const flankSpawnTargets: FlankSpawnTarget[] = [];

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
                            if ((seg.role === 'cone' || seg.entityKind === 'leaf') && seg.utilizationPct > STRESS_TARGET_UTIL_PCT) {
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

                        for (const eid of tipConeHotspotIds) {
                            const entity = draft.trunks[eid]
                                ?? draft.branches[eid]
                                ?? draft.leaves[eid]
                                ?? draft.stumps?.[eid];
                            const cone = entity?.contactCone;
                            if (!entity || !cone?.pos || !cone.profile) continue;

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

                            const stumpTarget = draft.stumps?.[eid];
                            const leafTarget = !stumpTarget ? draft.leaves[eid] : undefined;
                            const hostShaftDia = !stumpTarget
                                ? (draft.trunks[eid]?.segments[draft.trunks[eid]!.segments.length - 1]?.diameter
                                    ?? draft.branches[eid]?.segments[draft.branches[eid]!.segments.length - 1]?.diameter
                                    ?? (leafTarget ? resolveLeafHostShaftDiameter(draft, leafTarget) : undefined))
                                : undefined;
                            const effectiveBodyDia = stumpTarget
                                ? reconcileStumpConeBodyWithHost(stumpTarget, desiredBodyDia, resolvedMesh ?? undefined)
                                : (hostShaftDia !== undefined
                                    ? Math.min(desiredBodyDia, Math.max(desiredTipDia, hostShaftDia))
                                    : desiredBodyDia);

                            if (desiredTipDia > curTipDia + 0.005 || Math.abs(effectiveBodyDia - curBodyDia) > 0.005) {
                                cone.profile.contactDiameterMm = desiredTipDia;
                                cone.profile.bodyDiameterMm = effectiveBodyDia;
                                if (leafTarget) {
                                    const parentKnot = draft.knots[leafTarget.parentKnotId];
                                    if (parentKnot) {
                                        const minKnotDia = effectiveBodyDia + REINFORCE_JOINT_OFFSET_MM;
                                        if ((parentKnot.diameter ?? 0) < minKnotDia - 1e-6) {
                                            parentKnot.diameter = minKnotDia;
                                        }
                                    }
                                }
                                stressReinforcedEntityIds.add(eid);
                                stressTipUpsizes++;
                                changedThisPass = true;
                            }

                            const areaGain = (desiredTipDia / Math.max(0.1, curTipDia)) ** 2;
                            const estTipU = tipU / areaGain;
                            const estConeU = coneU / Math.max(areaGain, (effectiveBodyDia / Math.max(0.2, curBodyDia)) ** 3);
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
                    }

                    // Bounded cap exception (1.9 mm trunk / 1.5 branch / 1.45 leaf) and shaft
                    // thickening run BEFORE model-to-model bridges so capped shafts thicken
                    // before spawning secondary stick/twig struts.
                    const capOverrides = new Map<string, number>();
                    const preThickDiaById = new Map<string, number>();
                    for (const target of cappedStrutTargets) {
                        if (isConeOnlyOverload(target.entityId)) continue;
                        if (target.entityKind === 'trunk') capOverrides.set(target.entityId, MAX_CAPPED_EXCEPTION_DIA_MM);
                        else if (target.entityKind === 'branch') capOverrides.set(target.entityId, 1.5);
                        else if (target.entityKind === 'leaf') capOverrides.set(target.entityId, 1.45);
                        const descriptor = getSupportTypeDescriptor(target.entityKind);
                        const ent = (draft[descriptor.location.key] as unknown as Record<string, { segments?: Segment[] }>)[target.entityId];
                        const maxD = ent?.segments?.reduce((m, s) => Math.max(m, s.diameter), 0) ?? 0;
                        preThickDiaById.set(target.entityId, maxD);
                    }
                    if (capOverrides.size > 0) {
                        console.log(LOG_PREFIX,
                            `Stress cap exception: ${capOverrides.size} capped shaft(s) take a bounded diameter step`);
                    }

                    const thickenedByCapOverride = new Set<string>();
                    if (memberOverTarget && autoSettings.modelScaleEnabled !== false) {
                        const preReinforceDraft = draft;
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
                            for (const seg of frameStress.memberSegments) {
                                if (seg.utilizationPct <= memberReinforceThresholdPct) continue;
                                const collKey = getSupportTypeDescriptor(seg.entityKind).location.key;
                                const beforeEnt = (preReinforceDraft[collKey] as unknown as Record<string, unknown> | undefined)?.[seg.entityId];
                                const afterEnt = (draft[collKey] as unknown as Record<string, unknown> | undefined)?.[seg.entityId];
                                if (beforeEnt !== afterEnt) {
                                    stressReinforcedEntityIds.add(seg.entityId);
                                }
                            }
                            for (const target of cappedStrutTargets) {
                                const prevD = preThickDiaById.get(target.entityId);
                                if (prevD === undefined) continue;
                                const descriptor = getSupportTypeDescriptor(target.entityKind);
                                const ent = (draft[descriptor.location.key] as unknown as Record<string, { segments?: Segment[] }>)[target.entityId];
                                const nextD = ent?.segments?.reduce((m, s) => Math.max(m, s.diameter), 0) ?? 0;
                                if (nextD > prevD + 0.005) {
                                    thickenedByCapOverride.add(target.entityId);
                                }
                            }
                        }
                    }

                    // Step B: spawn Voronoi-gap (2D overhangs) or nearby flank ring (discrete point-only)
                    // load-sharing supports strictly ordered: 1) straight Trunk -> 2) buildSilhouetteDoglegCore ->
                    // 3) fanLeafToHost / Branch (allowing hotspotOwnerTrunkId when shaft util <= 80%) ->
                    // 4) buildCavityBridge (guarded by MAX_CAVITY_BRIDGE_MM, cavityTester, leafConeCrossesSupports).
                    let flankTrunksSpawnedThisPass = 0;
                    if (autoSettings.debugSkipAutoBracing !== true && resolvedMesh && flankSpawnTargets.length > 0) {
                        const maxSpawnsPerPass = computeStressReinforcePassCap(
                            tractionProfile?.peakAreaMm2 ?? 0,
                            autoSettings.areaPerSupportMm2,
                        );
                        let spawnedThisPass = 0;
                        const existingTips: Vec3[] = collectSupportTips(draft, modelId, { includeNonBridgingTwigs: true });
                        let fanPool: FanShaftPoint[] | null = null;
                        const maxShaftUtilByEntity = new Map<string, number>();
                        for (const seg of frameStress.memberSegments) {
                            if (seg.role === 'cone') continue;
                            const prev = maxShaftUtilByEntity.get(seg.entityId) ?? 0;
                            if (seg.utilizationPct > prev) maxShaftUtilByEntity.set(seg.entityId, seg.utilizationPct);
                        }

                        const placedByRegionFlank = countPlacedByRegion();
                        const overhangByIdFlank = new Map(overhangIslands.map((o) => [o.id, o]));
                        const ledgerByEntityId = new Map(forestLedger.map((e) => [e.entityId, e]));
                        const resolveRegionIdForEntity = (eid: string): string | undefined => {
                            const entry = ledgerByEntityId.get(eid);
                            if (!entry) return undefined;
                            if (entry.islandId) return entry.islandId;
                            for (const r of overhangIslands) {
                                if (entry.displayId.includes(`-${r.id}-`) || entry.displayId.endsWith(`-${r.id}`) || entry.displayId === r.id) {
                                    return r.id;
                                }
                            }
                            return undefined;
                        };
                        for (const target of flankSpawnTargets) {
                            if (spawnedThisPass >= maxSpawnsPerPass) break;
                            const spawnTipDia = Math.min(target.targetCapMm, Math.max(activeBand.tipContactDiameterMm, 0.42));
                            const spawnBodyDia = Math.min(1.35, Math.max(activeBand.shaftDiameterMm, Number((spawnTipDia * 2.0).toFixed(2))));
                            const minSpacing = Math.max(0.85, 1.35 * spawnTipDia);
                            const minSpacingSq = minSpacing * minSpacing;

                            const ringCandidates: Array<{ pos: Vec3; normal: Vec3; minDistSq: number; regionId?: string; minSpacingMm?: number }> = [];
                            // 1. Prioritize nearby uncovered deferred islands or under-Z-target overhangs first (ascending Z).
                            const nearbyUncovered = [...deferredIslands, ...overhangIslands]
                                .filter((isl) => {
                                    if (isl.interior) return false;
                                    const placedCnt = placedByRegionFlank.get(isl.id) ?? 0;
                                    const rb = regionBudgets.get(isl.id);
                                    const underTarget = placedCnt === 0 || (rb !== undefined && placedCnt < rb.nZTarget);
                                    if (!underTarget) return false;
                                    if (rb && placedCnt >= rb.nMaxStructural) return false;
                                    if (isl.baseZ > target.pos.z + 1.0) return false;
                                    const dxy = Math.hypot(isl.contact.x - target.pos.x, isl.contact.y - target.pos.y);
                                    return dxy <= CAVITY_FAN_RADIUS_MM;
                                })
                                .sort((a, b) => a.baseZ - b.baseZ);
                            for (const isl of nearbyUncovered) {
                                const pt = { x: isl.contact.x, y: isl.contact.y, z: isl.contact.z };
                                if (pt.z < 0.4) continue;
                                if (cavityTester && cavityTester.distanceToSurface(pt, modelId) <= 0.15) continue;
                                let minD2 = Infinity;
                                for (const et of existingTips) {
                                    const d2 = (et.x - pt.x) ** 2 + (et.y - pt.y) ** 2 + (et.z - pt.z) ** 2;
                                    if (d2 < minD2) minD2 = d2;
                                }
                                if (minD2 < minSpacingSq) continue;
                                ringCandidates.push({
                                    pos: pt,
                                    normal: isl.surfaceNormal ?? { x: 0, y: 0, z: -1 },
                                    minDistSq: minD2 + 1000, // sort ahead of tight ring probes
                                    regionId: isl.id,
                                });
                            }

                            // 2. Route 2D overhangs into Voronoi gaps via Z-weighted `selectForceCoveragePoints`
                            // (`minSpacing >= 0.85 * sPresetFlat`), while preserving the `[1.2, 1.8, 2.3]` flank
                            // ring fallback for `!has2DFootprint` discrete islands (`O9.4`).
                            const targetRegionId = resolveRegionIdForEntity(target.entityId);
                            const targetRegion = targetRegionId ? overhangByIdFlank.get(targetRegionId) : undefined;
                            const targetBudget = targetRegionId ? regionBudgets.get(targetRegionId) : undefined;
                            const targetPlaced = targetRegionId ? (placedByRegionFlank.get(targetRegionId) ?? 0) : 0;
                            const reinforcePlan = planPhase5StressReinforceCandidates({
                                targetPos: target.pos,
                                targetUtilizationPct: target.peakUtilPct,
                                targetRegion,
                                targetRegionBudget: targetBudget,
                                targetRegionPlacedCount: targetPlaced,
                                existingTips,
                                baseMinSpacingMm: minSpacing,
                                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                                passRemaining: maxSpawnsPerPass - spawnedThisPass,
                                zRange: modelZRange,
                                maxZMm: targetRegion?.steepFlat ? steepFlatAnchorBandTop(targetRegion, slenderPart) : undefined,
                                coverageRadiusMm: targetRegion ? coverageRadiusForRegion(targetRegion) : undefined,
                            });

                            if (reinforcePlan.maxSpawnsForTarget > 0) {
                                if (reinforcePlan.mode === 'voronoi2d') {
                                    const voronoiSpacingSq = reinforcePlan.effectiveMinSpacingMm * reinforcePlan.effectiveMinSpacingMm;
                                    for (const vp of reinforcePlan.voronoiPoints) {
                                        if (vp.z < 0.4) continue;
                                        const res = resolveSurfaceNormal({ x: vp.x, y: vp.y, z: vp.z }, resolvedMesh, synthesisOpts);
                                        const pt = res.hit && Math.abs(res.point.z - vp.z) <= 2.5
                                            ? res.point
                                            : { x: vp.x, y: vp.y, z: vp.z };
                                        if (pt.z < 0.4) continue;
                                        const rawNz = res.hit ? (res.rawNormal?.z ?? res.normal.z) : (targetRegion?.surfaceNormal?.z ?? -1);
                                        if (rawNz > -0.15) continue;
                                        if (cavityTester && cavityTester.distanceToSurface(pt, modelId) <= 0.15) continue;
                                        let minD2 = Infinity;
                                        for (const et of existingTips) {
                                            const d2 = (et.x - pt.x) ** 2 + (et.y - pt.y) ** 2 + (et.z - pt.z) ** 2;
                                            if (d2 < minD2) minD2 = d2;
                                        }
                                        if (minD2 < voronoiSpacingSq) continue;
                                        ringCandidates.push({
                                            pos: pt,
                                            normal: res.hit ? res.normal : (targetRegion?.surfaceNormal ?? { x: 0, y: 0, z: -1 }),
                                            minDistSq: minD2,
                                            regionId: targetRegionId,
                                            minSpacingMm: reinforcePlan.effectiveMinSpacingMm,
                                        });
                                    }
                                } else {
                                    for (const radius of [1.2, 1.8, 2.3]) {
                                        for (let k = 0; k < 12; k++) {
                                            const theta = (k * Math.PI * 2) / 12 + (pass * 0.25);
                                            const probe: Vec3 = {
                                                x: target.pos.x + Math.cos(theta) * radius,
                                                y: target.pos.y + Math.sin(theta) * radius,
                                                z: target.pos.z,
                                            };
                                            const res = resolveSurfaceNormal(probe, resolvedMesh, synthesisOpts);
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
                                                normal: res.normal,
                                                minDistSq: minD2,
                                                regionId: targetRegionId,
                                            });
                                        }
                                    }
                                }
                            }
                            ringCandidates.sort((a, b) => b.minDistSq - a.minDistSq);

                            const maxSpawnsForTarget = reinforcePlan.maxSpawnsForTarget > 0
                                ? reinforcePlan.maxSpawnsForTarget
                                : 2;
                            let spawnedForTarget = 0;
                            const hotspotOwnerTrunkId = owningTrunkId(draft, target.entityId);
                            const ownerShaftUtil = hotspotOwnerTrunkId ? (maxShaftUtilByEntity.get(hotspotOwnerTrunkId) ?? 0) : Infinity;
                            for (const rc of ringCandidates) {
                                if (spawnedForTarget >= maxSpawnsForTarget || spawnedThisPass >= maxSpawnsPerPass) break;
                                const rcMinSpacing = rc.minSpacingMm ?? minSpacing;
                                const rcMinSpacingSq = rcMinSpacing * rcMinSpacing;
                                if (existingTips.some((et) =>
                                    (et.x - rc.pos.x) ** 2 + (et.y - rc.pos.y) ** 2 + (et.z - rc.pos.z) ** 2 < rcMinSpacingSq,
                                )) {
                                    continue;
                                }

                                // 1. Try independent straight Trunk
                                let placedFlank = false;
                                try {
                                    const straight = buildTrunkData({
                                        tipPos: rc.pos,
                                        tipNormal: rc.normal,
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
                                        const flankGridSpacing = getSettings().grid?.spacingMm ?? 2.0;
                                        const gridOk = !gridEnabled || flankGridSpacing <= 0 || Math.hypot(
                                            straight.root.transform.pos.x - Math.round(straight.root.transform.pos.x / flankGridSpacing) * flankGridSpacing,
                                            straight.root.transform.pos.y - Math.round(straight.root.transform.pos.y / flankGridSpacing) * flankGridSpacing,
                                        ) <= 0.05;
                                        const rootOk = gridOk && !Object.values(draft.roots).some((r) =>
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
                                            stressReinforcedEntityIds.add(nextTrunk.id);
                                            existingTips.push(rc.pos);
                                            fanPool = null;
                                            flankTrunksSpawnedThisPass++;
                                            placedFlank = true;
                                        }
                                    }
                                } catch {
                                    // Fall through to dogleg fallback.
                                }

                                // 2. Fallback: silhouette dogleg Trunk
                                if (!placedFlank) {
                                    try {
                                        const doglegCand: CandidatePoint = {
                                            id: `stress-flank-dogleg-${pass}-${spawnedThisPass}`,
                                            modelId,
                                            source: 'overhang',
                                            tipPos: rc.pos,
                                            tipNormal: rc.normal,
                                            islandAreaMm2: 10,
                                            zHeight: rc.pos.z,
                                            priority: 0,
                                            tipDiameterMm: spawnTipDia,
                                        };
                                        const dogleg = buildSilhouetteDoglegCore({
                                            candidate: doglegCand,
                                            draftForRoots: draft,
                                            resolvedMesh,
                                            autoSettings,
                                            modelCtx,
                                            synthesisMaxAngleDeg: memberMaxAngleFromVerticalDeg(Boolean(gridEnabled)),
                                            synthesisGridConfig: gridEnabled
                                                ? { enabled: true, spacingMm: getSettings().grid?.spacingMm ?? 2.0 }
                                                : undefined,
                                            gridEnabled: Boolean(gridEnabled),
                                            cavityTester,
                                        });
                                        if (dogleg) {
                                            const nextTrunk: Trunk = {
                                                ...dogleg.trunk,
                                                origin: target.origin ?? 'overhang',
                                                generatedBy: 'stressReinforce',
                                            };
                                            draft = draftAddPrimitive(draft, 'roots', dogleg.root);
                                            draft = draftAddEntity(draft, 'trunk', nextTrunk);
                                            stressReinforcedEntityIds.add(nextTrunk.id);
                                            existingTips.push(rc.pos);
                                            fanPool = null;
                                            flankTrunksSpawnedThisPass++;
                                            placedFlank = true;
                                        }
                                    } catch {
                                        // Fall through to fan fallback.
                                    }
                                }

                                // 3. Fallback: fanLeafToHost / Branch (allow hotspotOwnerTrunkId when shaft util <= 80%)
                                if (!placedFlank) {
                                    try {
                                        if (!fanPool) fanPool = collectFanShaftPoints(draft);
                                        const allowOwner = hotspotOwnerTrunkId !== null && ownerShaftUtil <= 80;
                                        const altPool = hotspotOwnerTrunkId && !allowOwner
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
                                                { relaxedProtectedPacking: true },
                                            );
                                            if (fan.ok && fan.entityId) {
                                                draft = fan.draft;
                                                const colKey = getSupportTypeDescriptor(fan.kind).location.key;
                                                const col = draft[colKey] as unknown as Record<string, { generatedBy?: string }> | undefined;
                                                if (col?.[fan.entityId]) col[fan.entityId].generatedBy = 'stressReinforce';
                                                stressReinforcedEntityIds.add(fan.entityId);
                                                existingTips.push(rc.pos);
                                                placedFlank = true;
                                            }
                                        }
                                    } catch {
                                        // Fall through to bridge fallback.
                                    }
                                }

                                // 4. Last resort: guarded buildCavityBridge
                                if (!placedFlank) {
                                    try {
                                        const bridge = buildCavityBridge(
                                            rc.pos,
                                            rc.normal,
                                            modelId,
                                            resolvedMesh,
                                            {
                                                shaftDiameterMm: activeBand.shaftDiameterMm,
                                                maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(draft, modelId, activeBand.shaftDiameterMm),
                                                tipContactDiameterMm: spawnTipDia,
                                                origin: target.origin ?? 'overhang',
                                            },
                                        );
                                        if (bridge) {
                                            const record = bridge.entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
                                            let maxSpanMm = 0;
                                            let farEnd: Vec3 | null = null;
                                            for (const { field } of contactEndpointsFor(bridge.kind)) {
                                                const p = record[field]?.pos;
                                                if (!p) continue;
                                                const dLen = Math.hypot(p.x - rc.pos.x, p.y - rc.pos.y, p.z - rc.pos.z);
                                                if (dLen > maxSpanMm) {
                                                    maxSpanMm = dLen;
                                                    farEnd = p;
                                                }
                                            }
                                            const clearCav = !cavityTester
                                                || !crossesCavityBoundary(memberCavityPaths(draft, bridge.kind, bridge.entity), cavityTester, modelId);
                                            const bridgeR = (activeBand.shaftDiameterMm) * 0.5;
                                            const clearSup = !farEnd
                                                || !leafConeCrossesSupports(rc.pos, farEnd, bridgeR, bridgeR, draft, null, { marginMm: 0.05 });
                                            if (maxSpanMm <= MAX_CAVITY_BRIDGE_MM && clearCav && clearSup) {
                                                (bridge.entity as { generatedBy?: string }).generatedBy = 'stressReinforce';
                                                draft = draftAddEntity(draft, bridge.kind, bridge.entity);
                                                stressReinforcedEntityIds.add(bridge.entity.id);
                                                existingTips.push(rc.pos);
                                                placedFlank = true;
                                            }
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
                                    if (rc.regionId) {
                                        placedByRegionFlank.set(rc.regionId, (placedByRegionFlank.get(rc.regionId) ?? 0) + 1);
                                    }
                                }
                            }
                        }
                    }

                    if ((promotedTrunksThisPass > 0 || flankTrunksSpawnedThisPass > 0) && autoSettings.debugSkipAutoBracing !== true) {
                        const rebracedAfterFlank = buildAutoBracedSnapshot(
                            draft,
                            { ...autoBracingSettings, removeExistingBracing: false },
                            { modelId },
                        );
                        if (rebracedAfterFlank.generatedBraceCount > 0) {
                            draft = rebracedAfterFlank.snapshot;
                            stressBracesAdded += rebracedAfterFlank.generatedBraceCount;
                            bracedThisPass += rebracedAfterFlank.generatedBraceCount;
                            changedThisPass = true;
                        }
                    }

                    // Remaining capped shaft members whose brace/thickening did not land
                    // get a guarded model-coupled twig/stick strut as last resort.
                    let twigStrutsThisPass = 0;
                    if (resolvedMesh) {
                        for (const target of cappedStrutTargets) {
                            if (
                                bracedIds.has(target.entityId)
                                || struttedEntityIds.has(target.entityId)
                                || thickenedByCapOverride.has(target.entityId)
                                || isConeOnlyOverload(target.entityId)
                            ) continue;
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
                            const strutMaxShaftMm = Math.min(
                                shaftDiameterMm,
                                activeModelTrunkShaftCeilingMm(draft, modelId, shaftDiameterMm),
                            );
                            const bridge = buildCavityBridge(
                                cone.pos,
                                cone.surfaceNormal ?? cone.normal ?? { x: 0, y: 0, z: -1 },
                                modelId,
                                resolvedMesh,
                                {
                                    shaftDiameterMm,
                                    maxShaftDiameterMm: strutMaxShaftMm,
                                    tipContactDiameterMm: cone.profile?.maxContactDiameterMm
                                        ?? activeSizingBand(autoSettings).tipContactDiameterMm,
                                    origin: 'spike',
                                },
                            );
                            if (!bridge) continue;
                            const record = bridge.entity as unknown as Record<string, { pos?: Vec3 } | undefined>;
                            let maxSpanMm = 0;
                            let farEnd: Vec3 | null = null;
                            for (const { field } of contactEndpointsFor(bridge.kind)) {
                                const p = record[field]?.pos;
                                if (!p) continue;
                                const dLen = Math.hypot(p.x - cone.pos.x, p.y - cone.pos.y, p.z - cone.pos.z);
                                if (dLen > maxSpanMm) {
                                    maxSpanMm = dLen;
                                    farEnd = p;
                                }
                            }
                            if (maxSpanMm > MAX_CAVITY_BRIDGE_MM) continue;
                            if (
                                cavityTester
                                && crossesCavityBoundary(memberCavityPaths(draft, bridge.kind, bridge.entity), cavityTester, modelId)
                            ) continue;
                            if (
                                farEnd
                                && leafConeCrossesSupports(cone.pos, farEnd, shaftDiameterMm * 0.5, shaftDiameterMm * 0.5, draft, null, { marginMm: 0.05 })
                            ) continue;
                            draft = draftAddEntity(draft, bridge.kind, bridge.entity);
                            struttedEntityIds.add(target.entityId);
                            stressReinforcedEntityIds.add(target.entityId);
                            stressReinforcedEntityIds.add(bridge.entity.id);
                            twigStrutsThisPass++;
                            stressTwigStruts++;
                            changedThisPass = true;
                        }
                        if (twigStrutsThisPass > 0) {
                            console.log(LOG_PREFIX,
                                `Stress strut: ${twigStrutsThisPass} model-coupled twig/stick(s) for capped members`);
                        }
                    }

                    if (!changedThisPass) break;
                    supportGraph = buildSupportGraph(draft, modelId);
                    frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                        areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                        supportStrengthMpa,
                        memberStrengthMpa,
                        ...(plateContacts ? { plateContacts } : {}),
                        taperedConeStress: true,
                    });
                    console.log(LOG_PREFIX,
                        `Stress feedback pass ${pass + 1}: reinforced ${reinforcedThisPass} member(s), `
                        + `braced ${bracedThisPass} pair/member(s), buttressed ${kickstandsThisPass} trunk(s) → `
                        + `${frameStress.overloadedMembers} member(s), ${frameStress.overloadedTips} tip(s) over, `
                        + `tip max ${frameStress.maxTipUtilizationPct.toFixed(0)}%, member max ${frameStress.maxMemberUtilizationPct.toFixed(0)}%, `
                        + `rocking ${frameStress.maxTipRockingMm.toFixed(3)}mm`);
                }
                if (reinforcedTotal > 0) {
                    frameStress = { ...frameStress, reinforcedCount: reinforcedTotal };
                }
                if (stressTipUpsizes > 0 || reinforcedTotal > 0 || stressLeafPromotions > 0 || stressFlankSpawns > 0) {
                    const postStressSynced = syncContactConeDiameters(
                        draft,
                        modelId,
                        autoSettings,
                        resolvedMesh,
                        { preserveWidenedLeafBodies: true },
                    );
                    if (postStressSynced !== draft) {
                        bumpDraftVersion(postStressSynced);
                        draft = postStressSynced;
                        const reinforcedCount = frameStress.reinforcedCount;
                        supportGraph = buildSupportGraph(draft, modelId);
                        if (supportGraph.rootCount > 0 && supportGraph.tipCount > 0) {
                            frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                                supportStrengthMpa,
                                memberStrengthMpa,
                                ...(plateContacts ? { plateContacts } : {}),
                                taperedConeStress: true,
                            });
                            if (reinforcedCount !== undefined) {
                                frameStress = { ...frameStress, reinforcedCount };
                            }
                        }
                    }
                }
                // Leaf promotions, flank spawns, and stress struts build cones after the
                // resize pass safeguarded them: re-run the edge safeguards.
                if (effective.edgeSafeguards && resolvedMesh && (stressLeafPromotions > 0 || stressTwigStruts > 0 || stressFlankSpawns > 0)) {
                    const safeguarded = applyEdgeSafeguardsToDraftCones(draft, modelId, resolvedMesh, effective);
                    if (safeguarded.draft !== draft) {
                        bumpDraftVersion(safeguarded.draft);
                        draft = safeguarded.draft;
                        const reinforcedCount = frameStress.reinforcedCount;
                        supportGraph = buildSupportGraph(draft, modelId);
                        if (supportGraph.rootCount > 0 && supportGraph.tipCount > 0) {
                            frameStress = solveSupportFrameStress(supportGraph, tractionProfile, {
                                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                                supportStrengthMpa,
                                memberStrengthMpa,
                                ...(plateContacts ? { plateContacts } : {}),
                                taperedConeStress: true,
                            });
                            if (reinforcedCount !== undefined) {
                                frameStress = { ...frameStress, reinforcedCount };
                            }
                        }
                    }
                    concaveFloorCount = safeguarded.concaveFloorCount;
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
                // Post-FEA top-to-bottom de-densification of low-utilization overhang
                // supports (interior `grid-*`, consolidated `Leaf` / childless `Branch`,
                // and bracketed `fill-*`) scoped per region with `1.15 * sRegion`
                // anti-sag neighbor-gap guard, convex-corner guard, orphan-knot cleanup,
                // and per-region local FEA delta rollback.
                {
                    const bracedEntityIds = new Set<string>();
                    const segOwnerById = new Map<string, string>();
                    for (const t of Object.values(draft.trunks ?? {})) {
                        for (const s of t.segments ?? []) segOwnerById.set(s.id, t.id);
                    }
                    for (const b of Object.values(draft.branches ?? {})) {
                        for (const s of b.segments ?? []) segOwnerById.set(s.id, b.id);
                    }
                    const { countsByHostKey: deDensAttachmentCounts } = buildAttachmentCountsByHostKey(draft);
                    for (const br of Object.values(draft.braces ?? {})) {
                        const ka = draft.knots?.[br.startKnotId];
                        const kb = draft.knots?.[br.endKnotId];
                        if (ka?.parentShaftId) {
                            const o = segOwnerById.get(ka.parentShaftId);
                            if (o) bracedEntityIds.add(o);
                        }
                        if (kb?.parentShaftId) {
                            const o = segOwnerById.get(kb.parentShaftId);
                            if (o) bracedEntityIds.add(o);
                        }
                    }
                    for (const ks of Object.values(draft.kickstands ?? {})) {
                        if (ks.hostSegmentId) {
                            const o = segOwnerById.get(ks.hostSegmentId);
                            if (o) bracedEntityIds.add(o);
                        }
                        if (ks.hostKnotId) {
                            const kk = draft.knots?.[ks.hostKnotId];
                            if (kk?.parentShaftId) {
                                const o = segOwnerById.get(kk.parentShaftId);
                                if (o) {
                                    bracedEntityIds.add(o);
                                    const hostKey = draft.trunks?.[o]
                                        ? `trunk:${o}`
                                        : draft.branches?.[o]
                                            ? `branch:${o}`
                                            : undefined;
                                    if (hostKey) {
                                        deDensAttachmentCounts.set(hostKey, (deDensAttachmentCounts.get(hostKey) ?? 0) + 1);
                                    }
                                }
                            }
                        }
                    }
                    const leafHostedKnotOwners = new Set<string>();
                    const leafById = draft.leaves ?? {};
                    for (const k of Object.values(draft.knots ?? {})) {
                        const ps = k.parentShaftId;
                        if (!ps) continue;
                        if (leafById[ps]) {
                            leafHostedKnotOwners.add(ps);
                        } else if (ps.endsWith('_cone')) {
                            const lid = ps.slice(0, -5);
                            if (leafById[lid]) leafHostedKnotOwners.add(lid);
                        } else {
                            const parsedHost = parseKnotHostId(ps);
                            if (parsedHost && parsedHost.typeId === 'leaf' && leafById[parsedHost.entityId]) {
                                leafHostedKnotOwners.add(parsedHost.entityId);
                            }
                        }
                    }

                    const tipUtilByEntity = new Map<string, number>();
                    for (const tip of frameStress.tipPoints ?? []) {
                        const prev = tipUtilByEntity.get(tip.entityId) ?? 0;
                        if (tip.utilizationPct > prev) tipUtilByEntity.set(tip.entityId, tip.utilizationPct);
                    }
                    const memberUtilByEntity = new Map<string, number>();
                    for (const seg of frameStress.memberSegments ?? []) {
                        const prev = memberUtilByEntity.get(seg.entityId) ?? 0;
                        if (seg.utilizationPct > prev) memberUtilByEntity.set(seg.entityId, seg.utilizationPct);
                    }

                    const overhangById = new Map(overhangIslands.map((oh) => [oh.id, oh]));
                    const resolveEntryRegionId = (entry: ForestLedgerEntry): string | undefined => {
                        if (entry.islandId) return entry.islandId;
                        for (const r of overhangIslands) {
                            if (entry.displayId.includes(`-${r.id}-`) || entry.displayId.endsWith(`-${r.id}`)) {
                                return r.id;
                            }
                        }
                        return undefined;
                    };

                    const entityRegionById = new Map<string, string>();
                    for (const entry of forestLedger) {
                        const rid = resolveEntryRegionId(entry);
                        if (rid) entityRegionById.set(entry.entityId, rid);
                    }
                    const overloadedRegions = new Set<string>();
                    const overloadedTrunkIds = new Set<string>();
                    const checkEntityOverloaded = (eid: string, utilPct: number): void => {
                        if (utilPct <= 100) return;
                        const rid = entityRegionById.get(eid);
                        if (rid) overloadedRegions.add(rid);
                        const tid = owningTrunkId(draft, eid);
                        if (tid) overloadedTrunkIds.add(tid);
                    };
                    for (const [eid, u] of tipUtilByEntity) checkEntityOverloaded(eid, u);
                    for (const [eid, u] of memberUtilByEntity) checkEntityOverloaded(eid, u);
                    if (overloadedTrunkIds.size > 0) {
                        for (const entry of forestLedger) {
                            const tid = owningTrunkId(draft, entry.entityId);
                            if (tid && overloadedTrunkIds.has(tid)) {
                                const rid = entityRegionById.get(entry.entityId);
                                if (rid) overloadedRegions.add(rid);
                            }
                        }
                    }

                    const placedByRegionDeDens = countPlacedByRegion();
                    const regionSpacingById = new Map<string, number>();
                    for (const oh of overhangIslands) {
                        regionSpacingById.set(oh.id, computeRegionSpacing(oh, autoSettings));
                    }

                    const deDensCandidates: DeDensifyRegionCandidate[] = [];
                    for (const entry of forestLedger) {
                        if (isDeDensifyExcludedDisplayId(entry.displayId)) continue;
                        if (slimSpikeCandidateIds.has(entry.displayId)) continue;
                        if (entry.kind !== 'trunk' && entry.kind !== 'leaf' && entry.kind !== 'branch') continue;
                        if (gridEnabled && gridHostIds.has(entry.entityId)) continue;
                        if (bracedEntityIds.has(entry.entityId)) continue;
                        if (stressReinforcedEntityIds.has(entry.entityId)) continue;
                        if (entry.kind === 'leaf' && leafHostedKnotOwners.has(entry.entityId)) continue;

                        let entity: { modelId?: string; origin?: SupportOrigin; generatedBy?: string; contactCone?: { pos?: Vec3 }; rootId?: string; parentKnotId?: string } | undefined;
                        if (entry.kind === 'trunk') {
                            const t = draft.trunks?.[entry.entityId];
                            if (t && (deDensAttachmentCounts.get(`trunk:${t.id}`) ?? 0) === 0) entity = t;
                        } else if (entry.kind === 'leaf') {
                            entity = draft.leaves?.[entry.entityId];
                        } else if (entry.kind === 'branch') {
                            const b = draft.branches?.[entry.entityId];
                            if (b && (deDensAttachmentCounts.get(`branch:${b.id}`) ?? 0) === 0) entity = b;
                        }
                        if (!entity || entity.modelId !== modelId) continue;
                        if (entity.origin !== 'overhang') continue;
                        if (entity.generatedBy === 'forceBudget' || entity.generatedBy === 'stressReinforce') continue;
                        const tipPos = entity.contactCone?.pos;
                        if (!tipPos) continue;

                        const regionId = entityRegionById.get(entry.entityId);
                        if (!regionId) continue;
                        if (overloadedRegions.has(regionId)) continue;
                        if (columnBaseByIslandId.has(regionId)) {
                            const colRegion = overhangById.get(regionId);
                            if (!colRegion || (colRegion.areaMm2 ?? 0) <= 64) continue;
                        }
                        const rb = regionBudgets.get(regionId);
                        if (!rb) continue;

                        const overhangGuard = evaluateDeDensifyOverhangGuard(
                            entry.displayId,
                            overhangById.get(regionId),
                            tipPos.z,
                            modelZRange.zMin,
                            baseWindowMm,
                        );
                        if (overhangGuard.excluded) continue;
                        const isBracketedRimFill = overhangGuard.isBracketedRimFill;

                        const zNorm = computeZNorm(tipPos.z, modelZRange.zMin, modelZRange.zMax);
                        const uTip = tipUtilByEntity.get(entry.entityId) ?? 0;
                        const uMember = memberUtilByEntity.get(entry.entityId) ?? 0;
                        const uTipMax = 18.0 + 24.0 * zNorm;
                        const uMemberMax = (entry.kind === 'leaf' || entry.kind === 'branch')
                            ? (42.0 + 18.0 * zNorm)
                            : (22.0 + 24.0 * zNorm);
                        if (uTip > uTipMax || uMember > uMemberMax) continue;
                        const uPeak = Math.max(uTip, uMember);

                        deDensCandidates.push({
                            entityId: entry.entityId,
                            kind: entry.kind,
                            regionId,
                            tipPos,
                            uPeak,
                            uTip,
                            rootId: entity.rootId,
                            parentKnotId: entity.parentKnotId,
                            ...(isBracketedRimFill ? { isBracketedRimFill: true } : {}),
                        });
                    }

                    const activeTipsByRegion = new Map<string, DeDensifyActiveTip[]>();
                    for (const entry of forestLedger) {
                        const ent = entry.kind === 'trunk'
                            ? draft.trunks?.[entry.entityId]
                            : entry.kind === 'leaf'
                                ? draft.leaves?.[entry.entityId]
                                : entry.kind === 'branch'
                                    ? draft.branches?.[entry.entityId]
                                    : entry.kind === 'stump'
                                        ? draft.stumps?.[entry.entityId]
                                        : undefined;
                        if (!ent?.contactCone?.pos) continue;
                        const rid = entityRegionById.get(entry.entityId);
                        if (!rid) continue;
                        let list = activeTipsByRegion.get(rid);
                        if (!list) {
                            list = [];
                            activeTipsByRegion.set(rid, list);
                        }
                        list.push({
                            entityId: entry.entityId,
                            pos: ent.contactCone.pos,
                            uTip: tipUtilByEntity.get(entry.entityId) ?? 0,
                        });
                    }

                    const baseTipUtilByEntity = new Map(tipUtilByEntity);
                    const baseMemberUtilByEntity = new Map(memberUtilByEntity);
                    const deDensBaseline: DeDensifyStressBaseline = {
                        overloadedTips: frameStress.overloadedTips,
                        overloadedMembers: frameStress.overloadedMembers,
                        maxTipRockingMm: frameStress.maxTipRockingMm,
                        baseTipUtilByEntity,
                        baseMemberUtilByEntity,
                    };

                    let latestVerifiedStress: typeof frameStress | undefined;
                    const deDensResult = deDensifyLowUtilSupportsTopDown({
                        draft,
                        candidates: deDensCandidates,
                        activeTipsByRegion,
                        placedByRegion: placedByRegionDeDens,
                        regionBudgets,
                        regionSpacingById,
                        verifyStress: (nextDraft) => {
                            const verifyGraph = buildSupportGraph(nextDraft, modelId);
                            if (verifyGraph.rootCount <= 0 || verifyGraph.tipCount <= 0) {
                                return { ok: false };
                            }
                            const verifyStress = solveSupportFrameStress(verifyGraph, tractionProfile, {
                                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                                supportStrengthMpa,
                                memberStrengthMpa,
                                ...(plateContacts ? { plateContacts } : {}),
                                taperedConeStress: true,
                            });
                            const ok = isDeDensifyStressDeltaSafe(verifyStress, deDensBaseline);
                            if (ok) latestVerifiedStress = verifyStress;
                            return {
                                ok,
                                maxTipUtilizationPct: verifyStress.maxTipUtilizationPct,
                                maxMemberUtilizationPct: verifyStress.maxMemberUtilizationPct,
                                maxTipRockingMm: verifyStress.maxTipRockingMm,
                            };
                        },
                    });

                    if (deDensResult.removedIds.size > 0) {
                        draft = deDensResult.draft;
                        bumpDraftVersion(draft);
                        forestLedger = forestLedger.filter((e) => !deDensResult.removedIds.has(e.entityId));
                        for (const eid of deDensResult.removedIds) {
                            unregisterEntityTips(tipIndex, eid);
                        }
                        const refreshedCoverage = computeCoverageAnalyticsSnapshot(
                            draft,
                            islands,
                            modelId,
                            resolvedMesh,
                            spikeTwigEntityIds,
                        );
                        analytics.islandsCovered = refreshedCoverage.islandsCovered;
                        analytics.islandsUncovered = refreshedCoverage.islandsUncovered;
                        analytics.areaCoverage = refreshedCoverage.areaCoverage;
                        if (analytics.forestReport.scan) {
                            analytics.forestReport.scan.coveragePercent = analytics.areaCoverage * 100;
                            analytics.forestReport.scan.uncoveredIslands = analytics.islandsUncovered;
                        }
                        const refreshedForest = buildForestReport(draft, forestLedger, modelId);
                        analytics.forestReport.hostCount = refreshedForest.hostCount;
                        analytics.forestReport.stumpCount = refreshedForest.stumpCount;
                        analytics.forestReport.leafCount = refreshedForest.leafCount;
                        analytics.forestReport.branchCount = refreshedForest.branchCount;
                        analytics.forestReport.stickCount = refreshedForest.stickCount;
                        analytics.forestReport.twigCount = refreshedForest.twigCount;
                        analytics.forestReport.trees = refreshedForest.trees;
                        analytics.forestReport.bareHosts = refreshedForest.bareHosts;
                        if (latestVerifiedStress) {
                            frameStress = {
                                ...latestVerifiedStress,
                                ...(frameStress.reinforcedCount !== undefined ? { reinforcedCount: frameStress.reinforcedCount } : {}),
                            };
                            console.log(LOG_PREFIX,
                                `Post-FEA top-down de-densification: pruned ${deDensResult.removedIds.size} low-utilization overhang support(s) ` +
                                `across ${deDensResult.removedByRegion.size} region(s) ` +
                                `(max tip ${latestVerifiedStress.maxTipUtilizationPct.toFixed(0)}%, member ${latestVerifiedStress.maxMemberUtilizationPct.toFixed(0)}%)`);
                        }
                    }
                }

                analytics.forestReport.frameStress = frameStress;
                // Solved-demand topple margin about the pose's worst edge: the
                // per-layer Stefan force at its own CoP, not the nominal
                // area-drag moment, with the frame's compliance as the rocking
                // check.
                const edgeNormal = poseStability?.worstEdgeNormal;
                if (resolvedMesh && poseStability?.worstEdgePoint && edgeNormal
                    && Math.hypot(edgeNormal.x, edgeNormal.y) > 1e-6) {
                    let postCentroid: { x: number; y: number; z?: number } | null = poseStability.worldCentroid ?? null;
                    if (!postCentroid) {
                        const localCentroid = geometryCentroidMm(resolvedMesh.geometry);
                        if (localCentroid) {
                            const worldCentroid = new THREE.Vector3(localCentroid.x, localCentroid.y, localCentroid.z)
                                .applyMatrix4(resolvedMesh.matrixWorld);
                            postCentroid = { x: worldCentroid.x, y: worldCentroid.y, z: worldCentroid.z };
                        }
                    }
                    if (postCentroid) {
                        const placedTipsForTopple: Array<{ pos: Vec3; contactDiameterMm: number }> = [];
                        for (const t of Object.values(draft.trunks ?? {})) {
                            if (t.modelId === modelId && t.contactCone?.pos) {
                                placedTipsForTopple.push({ pos: t.contactCone.pos, contactDiameterMm: t.contactCone.profile?.contactDiameterMm ?? 0.30 });
                            }
                        }
                        for (const b of Object.values(draft.branches ?? {})) {
                            if (b.modelId === modelId && b.contactCone?.pos) {
                                placedTipsForTopple.push({ pos: b.contactCone.pos, contactDiameterMm: b.contactCone.profile?.contactDiameterMm ?? 0.30 });
                            }
                        }
                        for (const l of Object.values(draft.leaves ?? {})) {
                            if (l.modelId === modelId && l.contactCone?.pos) {
                                placedTipsForTopple.push({ pos: l.contactCone.pos, contactDiameterMm: l.contactCone.profile?.contactDiameterMm ?? 0.30 });
                            }
                        }
                        for (const s of Object.values(draft.stumps ?? {})) {
                            if (s.modelId === modelId && s.contactCone?.pos) {
                                placedTipsForTopple.push({ pos: s.contactCone.pos, contactDiameterMm: s.contactCone.profile?.contactDiameterMm ?? 0.30 });
                            }
                        }
                        const toppleRisk = evaluateToppleRisk({
                            profile: tractionProfile,
                            centroid: postCentroid,
                            edge: { point: poseStability.worstEdgePoint, normal: edgeNormal },
                            bearingAreaMm2: poseStability.bearingAreaMm2,
                            contactDepthMm: poseStability.contactDepthMm,
                            bearingHull: poseStability.bearingHull,
                            frameRockingMm: frameStress.maxTipRockingMm,
                            placedTips: placedTipsForTopple,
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
                console.log(LOG_PREFIX,
                    `Frame stress (${frameStress.solverMode}): `
                    + `${frameStress.nodeCount} nodes · ${frameStress.memberCount} beams (${frameStress.braceCount} braces) · `
                    + `peak ${frameStress.peakLayerPeelForceN.toFixed(2)}N @ Z${frameStress.peakLayerZMm.toFixed(1)}mm · `
                    + `tip max ${frameStress.maxTipUtilizationPct.toFixed(0)}% (${frameStress.overloadedTips} over) · `
                    + `member max ${frameStress.maxMemberUtilizationPct.toFixed(0)}% (${frameStress.overloadedMembers} over) · `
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

    const result: AutoPlaceResult = {
        ...makeResult(placed, rejectedCount, changed, 'placed'),
        analytics,
    };

    console.log(LOG_PREFIX,
        `Placed ${SUPPORT_TYPES.map((d) => `${placed[d.id]} ${d.label.toLowerCase()}`).join(', ')}. ` +
        `${rejectedCount} rejected. ` +
        `Coverage: ${analytics.islandsCovered}/${islands.length} islands ` +
        `(${(analytics.areaCoverage * 100).toFixed(0)}%).`);

    return {
        before,
        support: draft,
        analytics,
        result,
    };
}

/**
 * Targeted closure for detached islands reported by post-placement slice
 * verification on `Model ∪ Supports`. Mutates an owned draft of `plan.support`
 * while leaving `plan.before` intact so the whole run commits atomically.
 */
export function closeResidualSliceIslands(
    plan: AutoSupportPlan,
    residualIslands: DetectedIsland[],
    modelId: string,
    mesh: THREE.Mesh,
    settingsOverride?: Partial<AutoSupportSettings>,
): { plan: AutoSupportPlan; placed: number; unresolved: DetectedIsland[] } {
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
    const gridCfg = appSettings.grid;
    const gridEnabled = Boolean(gridCfg?.enabled);
    const gridSpacingMm = Math.max(0.5, gridCfg?.spacingMm ?? 2.5);
    const isOnWorldGrid = (x: number, y: number): boolean => {
        if (!gridEnabled) return false;
        const gx = Math.round(x / gridSpacingMm) * gridSpacingMm;
        const gy = Math.round(y / gridSpacingMm) * gridSpacingMm;
        return Math.hypot(x - gx, y - gy) <= 0.02;
    };
    const synthesisMaxAngleDeg = Math.min(
        autoSettings.leafFanMaxAngleDeg ?? LEAF_FAN_MAX_ANGLE_DEG,
        memberMaxAngleFromVerticalDeg(gridEnabled),
    );

    let draft: SupportState = createOwnedDraft(plan.support);
    const placedCounts = { ...plan.result.placed };
    let placedHere = 0;
    let newTrunksSpawned = 0;
    const unresolved: DetectedIsland[] = [];
    const gridHostIds = new Set<string>();
    if (gridEnabled) {
        for (const trunk of Object.values(draft.trunks)) {
            if (trunk.modelId !== modelId) continue;
            const root = draft.roots[trunk.rootId];
            if (root && isOnWorldGrid(root.transform.pos.x, root.transform.pos.y)) {
                gridHostIds.add(trunk.id);
            }
        }
    }
    let shaftPool = collectFanShaftPoints(draft);

    const tryAttachPoint = (
        island: DetectedIsland,
        tipPos: Vec3,
        tipNormal: Vec3,
        tipDiameterMm: number,
        suffix: string,
    ): boolean => {
        if (shaftPool.length > 0) {
            const fan = fanLeafToHost(
                tipPos,
                modelId,
                shaftPool,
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
            );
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
        const placedCandidate = placeOneCandidate(
            candidate,
            draft,
            autoSettings,
            gridHostIds,
            mesh,
            undefined,
            !gridEnabled,
            undefined,
            false,
            undefined,
            synthesisOpts,
        );
        if (placedCandidate.kind !== 'reject') {
            draft = placedCandidate.draft;
            placedCounts[placedCandidate.kind]++;
            placedHere++;
            if (placedCandidate.kind === 'trunk') {
                newTrunksSpawned++;
                if (gridEnabled && placedCandidate.entityId) {
                    const placedTrunk = draft.trunks[placedCandidate.entityId];
                    const placedRoot = placedTrunk ? draft.roots[placedTrunk.rootId] : undefined;
                    if (placedRoot && isOnWorldGrid(placedRoot.transform.pos.x, placedRoot.transform.pos.y)) {
                        gridHostIds.add(placedCandidate.entityId);
                    }
                }
            }
            shaftPool = collectFanShaftPoints(draft);
            return true;
        }

        const bridge = buildCavityBridge(tipPos, tipNormal, modelId, mesh, {
            shaftDiameterMm: band.shaftDiameterMm,
            maxShaftDiameterMm: activeModelTrunkShaftCeilingMm(draft, modelId, band.shaftDiameterMm),
            tipContactDiameterMm: tipDiameterMm,
        });
        if (bridge) {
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

    for (const island of residualIslands) {
        if (island.interior || island.grounded) continue;
        const resolved = resolveSurfaceNormal(island.contact, mesh, synthesisOpts);
        const hitDistXY = resolved.hit
            ? Math.hypot(resolved.point.x - island.contact.x, resolved.point.y - island.contact.y)
            : 0;
        const keepDiscreteAnchor = resolved.hit
            && (
                hitDistXY > 0.22
                || Math.abs(resolved.point.z - island.contact.z) > 0.10
            );
        const primaryPos: Vec3 = keepDiscreteAnchor
            ? { x: island.contact.x, y: island.contact.y, z: island.contact.z }
            : resolved.point;
        const primaryNormal: Vec3 = keepDiscreteAnchor
            ? clampDiscreteAnchorNormal(resolved.normal, hitDistXY)
            : resolved.normal;
        const tipDiam = Math.max(MIN_CONTACT_TIP_DIAMETER_MM, smallIslandTipDiameterMm());

        if (tryAttachPoint(island, primaryPos, primaryNormal, tipDiam, '')) {
            continue;
        }

        let rescued = false;
        for (let i = 0; i < microOffsets.length; i++) {
            const [ox, oy] = microOffsets[i];
            const probed = resolveSurfaceNormal(
                { x: island.contact.x + ox, y: island.contact.y + oy, z: island.contact.z },
                mesh,
                synthesisOpts,
            );
            if (!probed.hit) continue;
            if (Math.hypot(probed.point.x - island.contact.x, probed.point.y - island.contact.y) > 0.22) continue;
            if (Math.abs(probed.point.z - island.contact.z) > 0.08) continue;
            if (tryAttachPoint(island, probed.point, probed.normal, tipDiam, `-m${i}`)) {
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

    if (
        newTrunksSpawned > 0
        && autoSettings.debugSkipAutoBracing !== true
    ) {
        const rebraced = buildAutoBracedSnapshot(
            draft,
            { ...appSettings.autoBracing, removeExistingBracing: false },
            { modelId },
        );
        if (rebraced.generatedBraceCount > 0) {
            draft = rebraced.snapshot;
            placedCounts.brace += rebraced.generatedBraceCount;
        }
    }

    // Reconcile orphans, placedCounts, and post-closure forestReport (loadBudget / frameStress / toppleRisk).
    const culled = validateAndCullOrphans(draft, mesh, modelId);
    draft = culled.draft;

    for (const descriptor of SUPPORT_STATE_TYPES) {
        if (!descriptor.isAutoPlaced) continue;
        const key = descriptor.location.key;
        const beforeColl = (plan.before[key] ?? {}) as Record<string, unknown>;
        const finalColl = (draft[key] ?? {}) as Record<string, { modelId?: string }>;
        let netRunCount = 0;
        for (const [id, ent] of Object.entries(finalColl)) {
            if (id in beforeColl) continue;
            if (ent.modelId !== modelId) continue;
            netRunCount++;
        }
        placedCounts[descriptor.id] = netRunCount;
    }

    let nextAnalytics = plan.analytics;
    const prevForest = plan.analytics.forestReport;
    if (prevForest) {
        const rebuiltForest = buildForestReport(draft, [], modelId);
        const mergedOrphans = [
            ...(prevForest.orphans ?? []),
            ...culled.orphans,
        ];
        const nextForest: ForestReport = {
            ...prevForest,
            ...rebuiltForest,
            ...(mergedOrphans.length > 0 ? { orphans: mergedOrphans } : {}),
            ...(prevForest.scan ? { scan: prevForest.scan } : {}),
            ...(prevForest.diagnostics ? { diagnostics: prevForest.diagnostics } : {}),
            ...(prevForest.sliceVerification ? { sliceVerification: prevForest.sliceVerification } : {}),
            ...(prevForest.forceBudget ? { forceBudget: prevForest.forceBudget } : {}),
        };
        if (prevForest.loadBudget) {
            const postClosureContacts = collectPlacedContactsForBudget(draft, [], modelId);
            nextForest.loadBudget = computeLoadBudget({
                islands: residualIslands,
                contacts: postClosureContacts,
                areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                bandShaftDiameterMm: activeSizingBand(autoSettings).shaftDiameterMm * autoSettings.sizeScale,
                toppleCoverageNeeded: false,
            });
        }
        const postGraph = buildSupportGraph(draft, modelId);
        if (postGraph.rootCount > 0 && postGraph.tipCount > 0 && (prevForest.frameStress || placedHere > 0)) {
            try {
                const postStress = solveSupportFrameStress(postGraph, undefined, {
                    areaPerSupportMm2: autoSettings.areaPerSupportMm2,
                    taperedConeStress: true,
                });
                nextForest.frameStress = postStress;
                if (prevForest.toppleRisk) {
                    const prevTopple = prevForest.toppleRisk;
                    const rockingExceeded = postStress.maxTipRockingMm > ROCKING_THRESHOLD_MM;
                    nextForest.toppleRisk = {
                        ...prevTopple,
                        complianceMm: postStress.maxTipRockingMm,
                        outcome: prevTopple.outcome === 'pastEdge'
                            ? 'pastEdge'
                            : (rockingExceeded ? 'rocking' : (prevTopple.outcome === 'rocking' ? 'adhesionBound' : prevTopple.outcome)),
                    };
                }
            } catch (e) {
                console.warn(LOG_PREFIX,
                    `Post-closure frame stress refresh failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
            }
        }
        nextAnalytics = {
            ...plan.analytics,
            forestReport: nextForest,
        };
    }

    const nextResult: AutoPlaceResult = {
        ...plan.result,
        placed: placedCounts,
        changed: plan.result.changed || placedHere > 0,
        analytics: nextAnalytics,
    };

    return {
        plan: {
            ...plan,
            support: draft,
            analytics: nextAnalytics,
            result: nextResult,
        },
        placed: placedHere,
        unresolved,
    };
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
