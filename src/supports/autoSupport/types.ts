import type { Vec3, SupportState } from '../types';
import { AUTO_PLACED_TYPE_IDS, type AutoPlacedTypeId, type ShaftHostedMemberTypeId, type SupportTypeId } from '../supportTypeRegistry';
import type { SupportFrameStressReport } from './supportGraphStress';
import type { ToppleRiskReport } from './toppleRisk';
import type { PrintabilityReport } from './printability';

export type { AutoPlacedTypeId };

export type PlacementNormalRegime = 'raw' | 'flat' | 'edge-bisector' | 'curved';

/** A type the ledger can report, from the registry's declared set. */
export type PlacedKind = AutoPlacedTypeId;
/** A hosted member auto-placement can attach: what the member walk visits. */
export type AttachmentKind = ShaftHostedMemberTypeId;
/** Which kind of entity was culled: any host type, or a hosted member. */
type OrphanKind = SupportTypeId;

/** What one candidate resolved to: a placed support type, or no placement. */
export type PlacementOutcomeKind = SupportTypeId | 'reject';

/** A single support placement candidate derived from island/minima detection. */
export interface CandidatePoint {
    /** Unique stable id from the source DetectedIsland. */
    id: string;
    /** Source DetectedIsland id (preserved even on split/sub-apex/fill candidates). */
    islandId?: string;
    /** Contact point on the model surface in world mm coordinates. */
    tipPos: Vec3;
    /** Surface normal at the contact point (world space, smoothed). */
    tipNormal: Vec3;
    /** Raw unsmoothed triangle surface normal prior to contact normal synthesis. */
    surfaceNormal?: Vec3;
    /** Regime reported by PlacementNormalSynthesis for tipNormal. */
    synthesisRegime?: PlacementNormalRegime;
    /** The model this candidate belongs to. */
    modelId: string;
    /** Which detector produced this candidate. */
    source: 'voxel' | 'minima' | 'intersection' | 'overhang' | 'stabilization' | 'reinforcement';
    /** Contact footprint area of the unsupported region (mm²). 0 for minima-only. */
    islandAreaMm2: number;
    /** Z-height above build plate (mm). */
    zHeight: number;
    /** Computed placement priority. Higher = place first. */
    priority: number;
    /** Per-point tip contact override (mm). Set for small-island candidates
     *  (fine detail gets a shrunk tip without dragging the shaft down) and for
     *  any candidate the free-width cap shrinks (see `contactTipCap.ts`);
     *  undefined = active band default (full contact for grid/overhang points),
     *  which is also what a candidate with room keeps. */
    tipDiameterMm?: number;
    /** Measured local free span width on the landing feature (mm) from SDF tangent probe. */
    freeWidthMm?: number;
    /** Integrated Voronoi Screened-Stefan peel demand for this candidate seed (N). */
    peelDemandN?: number;
    /** Density-grid point: must become its own standalone trunk (never merged
     *  into a nearby host) so flat regions get independent supports. */
    gridPoint?: boolean;
    /** The contact is on a cavity (internal) surface. A plate route would have
     *  to leave the cavity, so only a bridge that stays inside is allowed. */
    interior?: boolean;
    /** Base overhang within ANCHOR_HEIGHT_THRESHOLD_MM of the model's lowest Z.
     *  Preserves generated density on slightly sloped soles during dedup. */
    nearBase?: boolean;
    /** Detached slice start island (`isDetached`): never dropped by 0.5 mm dedup
     *  or Voronoi pruning; only merged onto a contact covering the same slice layer. */
    isStart?: boolean;
    /** Vertical Z prominence above minimum to nearest escaping saddle (mm). */
    prominenceMm?: number;
    /** Id of covering OverhangRegion when merged over/near an overhang patch. */
    coveredByOverhangId?: string;
    /** True when this discrete candidate represents or evicts an OverhangRegion. */
    backsOverhangRegion?: boolean;
    /** Peak pre-merge layer area across the island's Z span (mm²). */
    peakAreaMm2?: number;
    /** Unmerged vertical layer span height before merging into model bulk (mm). */
    unmergedSpanMm?: number;
    /** True when the enclosing solid component is mid-air detached. */
    isDetached?: boolean;
    /** True when tipPos/tipNormal were resolved directly against model triangles. */
    preResolved?: boolean;
    /** Id of a shallow overhang micro-texture attractor this candidate snapped onto. */
    snappedMicroIslandId?: string;
}

/** Why a candidate was rejected. */
export type RejectReason =
    | 'trunk_build_error'
    | 'grid_reject_collision'
    | 'grid_reject_no_attachment'
    | 'grid_reject_other'
    | 'already_supported'
    | 'exception';

/** The ledger's own type set, as values. */
export const LEDGER_KINDS: readonly PlacedKind[] = AUTO_PLACED_TYPE_IDS;

export { isAutoPlacedType as isLedgerKind } from '../supportTypeRegistry';

/** Per-placed-entity entry in the Forest Report ledger. */
export interface ForestLedgerEntry {
    displayId: string;
    kind: PlacedKind;
    entityId: string;
    islandId?: string;
    areaMm2: number;
    zHeight: number;
    preset: 'detail' | 'structure' | 'anchor';
    /** The active profile band's shaft Ø at placement (mm). */
    bandShaftMm: number;
}

/** One fan-out group in the Forest Report: a host trunk + its attachments. */
export interface ForestTree {
    hostId: string;
    hostZ: number;
    shaftDiameterMm: number;
    sizingNote: string;
    /** One attachment: id, kind, post-resize knot→tip span/angle, and the
     *  diameter the member itself contributes (see `memberDiameterOf`). */
    members: Array<{ id: string; kind: AttachmentKind; spanMm: number; angleDeg: number; diameterMm: number }>;
}

/** Input-side metrics from the island/overhang scan for the Forest Report. */
export interface ForestScanMetrics {
    /** Islands fed into the run (all sources). */
    islands: number;
    bySource: { voxel: number; minima: number; intersection: number; overhang: number };
    /** Overhang regions from the Rust scan (the organic/grid generators' input). */
    overhangRegions: number;
    /** Z-clusters of overhang regions; the lowest is the anchor band. */
    anchorClusters: number;
    /** Overhang regions inside the anchor band. */
    anchorRegions: number;
    /** Candidates after dedup + support filtering. */
    candidates: number;
    /** Sum of the island areas (mm²). */
    totalAreaMm2: number;
    /** Fraction of the island area covered by tips (0–100). */
    coveragePercent: number;
    /** Configured region-coverage target (%), shown beside the measured percentage. */
    coverageTargetPercent?: number;
    /** Islands with some support that still fall short of their target. */
    belowTargetIslands?: number;
    /** Islands still without a nearby support at the end of the run. */
    uncoveredIslands: number;
    /** Candidates collapsed onto a higher-priority neighbour before placement. */
    dedupedAway?: number;
    /** Candidates dropped because a support tip already sits within
     *  `ALREADY_SUPPORTED_RADIUS_MM` — including one BELOW the contact, which
     *  does not hold the surface the candidate is on. */
    alreadySupported?: number;
    /** Why each rejected candidate was rejected, by reason. */
    rejectionReasons?: Partial<Record<RejectReason, number>>;
    /** Candidates rejected during placement. */
    rejected: number;
}

/** Native accelerator activity recorded outside deterministic plan data. */
export interface NativeAccelerationTimings {
    precomputeCacheHit?: boolean;
    nativePrecomputeBuildMs?: number;
    sdfGridPrecomputed?: boolean;
    sdfGridInstalled: boolean;
    columnMapsPrecomputed?: number;
    columnMapsInstalled: number;
    columnMapHits?: number;
    columnMapMisses?: number;
    nativeSolverEnabled: boolean;
    frameNativeCalls: number;
    frameJsFallbacks: number;
    frameNativeSolveMs: number;
    coverageNativeCalls?: number;
    coverageNativeBatchCalls?: number;
    coverageNativeSingleCalls?: number;
    coverageJsFallbacks?: number;
    coverageNativeMs?: number;
}

/** Wall-clock and accelerator diagnostics attached to a forest report. */
export interface ForestReportSpeedDiagnostics {
    /** Whole run wall time from Generate/request start through verification preparation. */
    wallMs: number;
    /** Worker/planner timing total; excludes post-plan slice verification. */
    plannerTotalMs?: number;
    /** Post-plan slice verification wall time when it ran on the desktop bridge. */
    verificationMs?: number;
    /** Split of verification wall time into native scans and residual closure. */
    verification?: {
        scanMs: number;
        closeMs: number;
        scans: number;
        closures: number;
        cacheHit?: boolean;
        soupMs?: number;
        uploadMs?: number;
        uploadBytes?: number;
        uploadCount?: number;
        nativeScanMs?: number;
        dropMs?: number;
        closurePoolMs?: number;
        closureNormalMs?: number;
        closureFanMs?: number;
        closurePlaceMs?: number;
        closureBridgeMs?: number;
        nativeDetails?: Array<{
            patch: boolean;
            layers: number;
            dirtyLayers: number;
            modelOnlyHit: boolean;
            modelMasksMs: number;
            supportRasterMs: number;
            mergeMs: number;
            dirtyMs: number;
            rescanMs: number;
            trackerMs: number;
            finishMs: number;
            islands: number;
        }>;
    };
    phasesMs: Partial<{
        candidates: number;
        dedup: number;
        supportFilter: number;
        placement: number;
        consolidation: number;
        gapFill: number;
        analytics: number;
        fanning: number;
        surfaceCoverage: number;
        resize: number;
        report: number;
        bracing: number;
        verification: number;
    }>;
    /** Innermost measured work, ordered by duration (nested inside phases). */
    detail?: Array<{ label: string; durationMs: number; calls: number }>;
    native: NativeAccelerationTimings;
    meshes: {
        islandScanUploads: number;
        islandScanReuses: number;
        precomputeUploads: number;
        precomputeReuses: number;
        verificationUploads: number;
        verificationReuses: number;
        verificationSupportUploads: number;
    };
}

/** Structured per-run summary of the placed forest. */
export interface ForestReport {
    /** Model this report was assessed for; prevents cross-model reuse. */
    modelId?: string;
    /** All placed support contact tips on the assessed model. */
    tipCount?: number;
    /** Hosts the forest is built from, one count per declared host type. */
    hostCount: number;
    stumpCount: number;
    leafCount: number;
    branchCount: number;
    stickCount: number;
    twigCount: number;
    trees: ForestTree[];
    /** Hosts carrying no fan members. */
    bareHosts: Array<{ id: string; z: number; shaftDiameterMm: number; sizingNote: string }>;
    /** Input-side island/overhang scan metrics (set by the orchestrator). */
    scan?: ForestScanMetrics;
    /** Wall-clock and native-accelerator diagnostics; never part of geometry equality. */
    speed?: ForestReportSpeedDiagnostics;
    /** Post-placement `Model ∪ Supports` slice-verification closure summary. */
    sliceVerification?: {
        /** True when `residualCount` was measured on the final committed geometry. */
        verified: boolean;
        passes: number;
        residualCount: number;
        closedCount: number;
        unresolvedCount: number;
        /** Layer height used for the verification slice, when run. */
        layerHeightMm?: number;
        /** XY pixel pitch used for the verification raster, when run. */
        pxMm?: number;
        /** True when the verifier cannot exactly match the printer's pixel lattice. */
        approximateSampling?: boolean;
    };
    /**
     * Set when slice-closure added supports after the planner had already
     * computed its counts, coverage, stress and force budget: those fields
     * describe the pre-closure draft.
     */
    staleAfterSliceClosure?: boolean;
    /** Leaves/branches whose host knot drifted, crossed, or lost its host segment. */
    orphans?: OrphanInfo[];
    /** What a deficit budget would add and cull, when the run computed one. */
    loadBudget?: LoadBudgetReport;
    /** Per-support peel demand vs break capacity in newtons on critical layers. */
    forceBudget?: ForceBudgetReport;
    /** 3D support+brace beam-frame & rigid-body peel stress summary on critical layers. */
    frameStress?: SupportFrameStressReport;
    /** Solved-demand topple margin about the pose's worst bearing edge. */
    toppleRisk?: ToppleRiskReport;
    /** Live printability report computed alongside the final frame solve. */
    printability?: PrintabilityReport;
    /** Island starts (first cross-sections) and whether their recipe holds. */
    starts?: StartReport;
    /** Placement diagnostics: why trunks are where they are, fan/merge refusal counts */
    diagnostics?: {
        candidatesBySource: { voxel: number; minima: number; intersection: number; overhang: number; stabilization: number; reinforcement: number };
        hostsByKind: { gridInfill: number; coverageFill: number; standalone: number };
        fanRefusals: Partial<Record<string, number>>;
        mergeRefusals: Partial<Record<string, number>>;
        /** Candidates the grid refused and the fallback then placed without it. */
        gridFallbacks: number;
        /** Top overhang regions (by area) with their classification and placement status. */
        overhangSummary?: Array<{
            id: string;
            areaMm2: number;
            angleDeg: number;
            zMm: number;
            status: string;
            standoffMm?: number;
        }>;
        /** Trunk-build failures retried as wide fans after gap-fill. */
        trunkErrorRetries?: { attempted: number; rescued: number };
        /** Why consolidation (chunk fanning) refused candidates — sameZ means
         *  the surface is too flat for side-leaves at the consolidation
         *  angle (raft/connector territory). */
        consolidationRefusals: Partial<Record<string, number>>;
        /** Candidates whose trunk could not reach the plate and were bridged
         *  model-to-model instead, by whichever type registered a bridge
         *  builder. Tip = where the bridge starts. */
        cavityFallbacks: Array<{ id: string; kind: SupportTypeId; tip: { x: number; y: number; z: number }; fanRefusal?: string }>;
        /** Phase 1c representative-layer Voronoi traction optimization stats. */
        tractionOptimization?: {
            representativeLayers: number;
            peakCrossSectionMm2: number;
            added: number;
            pruned: number;
        };
        /** Force-budget add rounds: candidates generated and placed, split by
         *  formation overhang vs class-2 force-augmented steep flat. */
        forceBudgetAdds?: {
            attempted: number;
            placed: number;
            augmentedAttempted: number;
            augmentedPlaced: number;
        };
        /** Co-located trunk roots that were dissolved into a taller host, and
         *  why a pair could not be (`noHost`, `angle`, `blocked`, `capacity`,
         *  `cross`, `noTips`, `build`). */
        rootMerges?: {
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
        };
    };
}

/** One island start: its recipe, current same-layer coverage, and pancake risk. */
export interface StartReportRow {
    id: string;
    areaMm2: number;
    contacts: number;
    minContacts: number;
    coveragePct: number;
    uncoveredAreaMm2: number;
    zMm: number;
    /** Fewer contacts than the recipe, or coverage below the start target. */
    pancakeRisk: boolean;
}

export interface StartReport {
    count: number;
    underSupported: number;
    rows: StartReportRow[];
}

/** One orphaned leaf/branch — host knot missing, drifted, or path now crosses a thickened shaft. */
export interface OrphanInfo {
    id: string;
    kind: OrphanKind;
    reason: 'missingKnot' | 'missingHost' | 'missingSegment' | 'drift' | 'cross' | 'blocked' | 'hostBlocked' | 'cavityCrossing';
    hostId?: string;
    knotId?: string;
    detail?: string;
    /** True when this member was orphaned because its host shaft pierced the mesh and was culled. */
    hostCulled?: boolean;
}



/**
 * The load budget, as the report carries it. Report only: the run prints what a
 * deficit model would add and cull and moves nothing. See `loadBudget.ts` for the
 * units and why they are what they are.
 */
export interface LoadBudgetIsland {
    islandId: string;
    demandMm2: number;
    capacityMm2: number;
    deficitMm2: number;
}

export interface LoadBudgetReport {
    /** One row per island with an area of its own, in island order. */
    rows: LoadBudgetIsland[];
    totalDemandMm2: number;
    totalCapacityMm2: number;
    wouldAdd: number;
    wouldCull: number;
    islandsInDeficit: number;
    islandsInSurplus: number;
    islandsWithoutArea: number;
    worst: LoadBudgetIsland | null;
}

/** A down-facing surface point where an added contact removes load from an over-budget tip. */
export interface ForceBudgetAddPoint {
    islandId: string;
    /** True when the surface is a self-supporting steep flat (class-2 / force-augmented), not a formation overhang. */
    steepFlat: boolean;
    /** Contact point on the model surface (world mm). */
    pos: Vec3;
    /** Surface normal at that point (world space, away from the model). */
    normal: Vec3;
    /** Plan distance from the over-budget cell's far point to the snapped surface voxel (mm). */
    snapMm: number;
}

/** One placed tip's peel demand against its break capacity, at its worst layer. */
export interface ForceBudgetTipRow {
    entityId?: string;
    pos: Vec3;
    contactDiameterMm: number;
    /** Narrowest member section on the tip's own entity (mm), when known. */
    memberDiameterMm?: number;
    capacityN: number;
    demandN: number;
    utilizationPct: number;
    deficitN: number;
    /** The layer at which this tip's demand peaks (mm). */
    layerZMm: number;
    /** Distance from the tip to the farthest cell it carries (mm). */
    maxCellDistanceMm: number;
    addPoint?: ForceBudgetAddPoint;
}

/**
 * Per-support peel demand and break capacity in newtons, as the report carries
 * it. Report plus a list of addition points; placement decisions are made by
 * the caller. See `forceBudget.ts` for the allocation and capacity rules.
 */
export interface ForceBudgetReport {
    /** Worst utilization first; one row per placed model-contact tip. */
    rows: ForceBudgetTipRow[];
    layersEvaluated: number;
    /** Z of the layer whose peel force was highest (mm). */
    peakLayerZMm: number;
    /** Sum of each tip's peak demand — not a single physical layer total. */
    totalDemandN: number;
    totalCapacityN: number;
    overloadedTips: number;
    /** Layer force whose cells had no active tip below them, worst layer (N). */
    unattributedN: number;
    /** Over-budget tips with no down-facing surface within the snap radius. */
    skippedNoSurface: number;
    /** Strength the capacities were computed with (MPa). */
    strengthMpa: number;
    /** Nominal peel pressure the layer forces use (MPa). */
    referencePressureMpa: number;
    worst: ForceBudgetTipRow | null;
}

/** Competitive distribution bake-off result for anchor surfaces. */
export interface CompetitiveBakeoffAnalytics {
    /** Anchor regions that went through the bake-off. */
    anchorRegions: number;
    /** Anchor regions where grid won. */
    gridWins: number;
    /** Anchor regions where Poisson won. */
    poissonWins: number;
    /** Mean winner margin (absolute coverage delta) across bake-offs. */
    avgWinnerMargin: number;
}

/** Pre-constraint placement normal synthesis mode (CLI / A/B benchmark). */
export type PlacementNormalSynthesisMode = 'raw' | 'bisector' | 'crease-lock' | 'macro-smooth';

/** Support kind tracked in normal-synthesis telemetry (twigs excluded). */
export type NormalSynthesisSupportKind =
    | 'trunk'
    | 'branch'
    | 'leaf'
    | 'consolidationLeaf'
    | 'stump'
    | 'stick';

/** Disk thickness distribution and H3 attribution counters. */
export interface DiskThicknessDistribution {
    count: number;
    minMm: number;
    p50Mm: number;
    p90Mm: number;
    p99Mm: number;
    maxMm: number;
    meanMm: number;
    flushCount: number;
    angleDrivenCount: number;
    collisionDrivenCount: number;
    extendedOver025Count: number;
    maxClamped035Count: number;
}

/** Angular deviation between cone axis and surface normal (degrees). */
export interface AngularDeviationSummary {
    count: number;
    p50Deg: number;
    p90Deg: number;
    p99Deg: number;
    maxDeg: number;
    meanDeg: number;
}

/** Surface normal lean from downward (-Z) in degrees. */
export interface SurfaceLeanBuckets {
    downward0To30Count: number;
    oblique30To60Count: number;
    steep60To90Count: number;
    upwardOver90Count: number;
}

/** Leaf cap split telemetry summary for one surface curvature regime (H1-H2). */
export interface LeafCapRegimeSummary {
    count: number;
    flushCount: number;
    angleDrivenCount: number;
    collisionDrivenCount: number;
    capReachableCount: number;
    orbitedCount: number;
    concaveCount: number;
    meanOrbitShiftDeg: number;
    maxOrbitShiftDeg: number;
}

/** Leaf cap split across flat/smooth vs ridge/corner regimes (H1-H2). */
export interface LeafCapSplitMetrics {
    flatOrSmooth: LeafCapRegimeSummary;
    ridgeOrCorner: LeafCapRegimeSummary;
}

/** Pre-constraint normal-synthesis telemetry (H1-H4). */
export interface NormalSynthesisMetrics {
    mode: PlacementNormalSynthesisMode;
    leafCapOrbit: boolean;
    overall: DiskThicknessDistribution;
    byKind: Record<NormalSynthesisSupportKind, DiskThicknessDistribution>;
    coneDeviationFromSurfaceDeg: AngularDeviationSummary;
    surfaceLeanFromDownDeg: SurfaceLeanBuckets;
    consolidationCandidates: number;
    consolidationConvertedLeaves: number;
    consolidationConvertedBranches: number;
    consolidationBlockedCount: number;
    capSplit?: LeafCapSplitMetrics;
    thinWallClampedCount?: number;
    concaveFloorCount?: number;
}

/** Detailed analytics from an auto-place run. */
export interface AutoPlaceAnalytics {
    /** Number of islands that had at least one support placed near them. */
    islandsCovered: number;
    /** Number of islands that still have no nearby support. */
    islandsUncovered: number;
    /** Island starts (first cross-sections) found in this run. */
    startIslands: number;
    /** Starts below their recipe count or 99% coverage. */
    startsUnderSupported: number;
    /** Breakdown of candidates by assigned preset. */
    presets: { detail: number; structure: number; anchor: number };
    /** Breakdown of rejections by reason. */
    rejectionReasons: Partial<Record<RejectReason, number>>;
    /** Area coverage: sum of covered island areas / total island area (0–1). */
    areaCoverage: number;
    /** Placement-path breakdown — why trunks ended up where they did. */
    placement?: PlacementDiagnostics;
    /** Debug sizing info from the physics calculations. */
    sizingDebug?: SizingDebugInfo;
    /** Per-run forest summary: every support's id, size, and fan groups. */
    forestReport?: ForestReport;
    /** Where the run's wall-clock time went. Logged as one line per run. */
    timings?: AutoPlaceTimings;
    /** Pre-constraint normal-synthesis and disk-thickness telemetry (H1-H4). */
    normalSynthesisMetrics?: NormalSynthesisMetrics;
}

/**
 * Where a run spent its time.
 *
 * `phases` is the run's own coarse breakdown, in order. `detail` is the inner
 * work the perf module measures (`trunk:v3-placement`, `branch:cone-search`, …),
 * summed by label with its call count — those nest inside `phases`, so the two
 * do not add up to `totalMs` between them.
 */
export interface AutoPlaceTimings {
    totalMs: number;
    phases: Array<{ label: string; durationMs: number }>;
    detail: Array<{ label: string; durationMs: number; calls: number }>;
    /** Phases that exceeded the perf module's thresholds. */
    spikes: Array<{ label: string; durationMs: number; thresholdMs: number }>;
    /**
     * What the distance field did during the run. `cellReads` is the router's
     * probe volume and `bvhQueries` the part of it that was new geometry work:
     * the pair says whether the next win is fewer probes or a faster field.
     */
    sdf?: {
        cellReads: number;
        bvhQueries: number;
        cachedCells: number;
        /** Which cell store answered: the open-addressed table, or its Map fallback. */
        store?: string;
    };
    /**
     * What the router asked for. The cost of a placement is the number of
     * questions, not the cost of one answer, so these counts say which stage to
     * attack: cones tested, joint searches and their probes, root-volume checks
     * and their samples, base candidates.
     */
    router?: {
        placements: number;
        conesTested: number;
        coneGates: number;
        jointSearches: number;
        jointProbes: number;
        rootsChecks: number;
        rootsSamples: number;
        baseCandidates: number;
        columnMapHits: number;
        columnMapMisses: number;
        jointOutcomes: Record<string, number>;
        foundProbeBuckets: number[];
        /** Worst *successful* search's probe count, against the search budget. */
        maxFoundProbes: number;
    };
    /** Native accelerator counters from the worker/main run. */
    native?: NativeAccelerationTimings;
}

/** Why a fan-leaf attempt was refused. */
export type FanLeafRefusal =
    | 'noHost'      // no shaft point within the fan radius
    | 'sameZ'       // host and target at the same height (can't attach)
    | 'angle'       // too steep from vertical
    | 'blocked'     // straight path crosses the model
    | 'build'       // leaf geometry failed
    | 'cross'       // leaf would cross another support's shaft
    | 'capacity';   // host trunk is at its attachment limit

/** Why a trunk was placed standalone instead of fanning/merging. */
export interface PlacementDiagnostics {
    /** Candidate counts by detector source. */
    candidatesBySource: { voxel: number; minima: number; intersection: number; overhang: number; stabilization: number; reinforcement: number };
    /** Placed trunks by origin. */
    hostsByKind: {
        /** Fixed-density grid points (boundary ring + lattice infill). */
        gridInfill: number;
        /** Coverage-convergence gap-fill points. */
        coverageFill: number;
        /** Non-gridPoint candidates that neither fanned nor merged. */
        standalone: number;
    };
    /** Why overhang candidates failed to fan (leaf path). */
    fanRefusals: Partial<Record<FanLeafRefusal, number>>;
    /** Why candidates failed to merge (no host vs host rejected the attachment). */
    mergeRefusals: Partial<Record<'noHost' | 'rejected', number>>;
    /** Candidates the grid refused and the fallback then placed without it. */
    gridFallbacks: number;
    /** Trunk-build failures retried as wide fans after gap-fill. */
    trunkErrorRetries?: { attempted: number; rescued: number };
    /** Bare standalone overhang pillars removed because their island is not in
     *  load deficit without them. */
    loadCull?: { removed: number; ids: string[] };
    /** Candidates whose trunk could not reach the plate and were bridged
     *  model-to-model instead -- by whichever type registered a bridge
     *  builder. Tip = where the bridge
     *  starts; each entry is a candidate for elimination by better routing. */
    cavityFallbacks: Array<{ id: string; kind: SupportTypeId; tip: { x: number; y: number; z: number }; fanRefusal?: string }>;
}

/** Sizing debug data: what the run read, and the diameters that came out. */
export interface SizingDebugInfo {
    modelVolumeMm3: number;
    estimatedWeightG: number;
    totalCandidates: number;
    weightPerSupportG: number;
    /** Model extent (mm) the size term read. */
    modelSizeMm: number;
    /** Resin grams per support the load term read, at placement time. */
    loadShareG: number;
    /** Print-scale and mass-share factors on the profile band (each ≥ 1). */
    sizeFactor: number;
    loadFactor: number;
    avgIslandAreaMm2: number;
    /** Standalone trunks (neither fanned nor merged) — the over-supply signal. */
    standaloneHosts: number;
    /** Trunks from the fixed-density grid (boundary ring + infill + gap fill). */
    gridInfillHosts: number;
    shaftDiameterRange: { min: number; max: number; avg: number };
    tipContactRange: { min: number; max: number; avg: number };
}

/**
 * Outcome of an auto-place run, as a code rather than a sentence.
 *
 * The engine has no business producing display copy: it is imported by the unit
 * tests, which run under tsx with no Lingui macro transform, and a localized
 * string here would also freeze the language at call time. Callers turn the code
 * and the counts below into text.
 */
export type AutoPlaceStatus =
    /** Supports were placed; see the counts and `analytics`. */
    | 'placed'
    /** No island survived the area/angle filters, so there was nothing to try. */
    | 'no-candidates'
    /** Every candidate collapsed into another during deduplication. */
    | 'all-deduplicated'
    /** Every candidate position already carries a support. */
    | 'already-supported'
    /** Auto-support is switched off in the settings. */
    | 'disabled'
    /** The support state changed while the plan ran, so the plan was discarded. */
    | 'stale'
    /** The user cancelled the run before it was committed. */
    | 'cancelled';

/** Result returned by the auto-place orchestrator. */
export interface AutoPlaceResult {
    /**
     * Supports placed this run, one count per support type.
     *
     * Keyed by the registry's type ids, so every type reports and a type with
     * no placement path reports zero rather than going uncounted. Twigs are
     * placed as cavity fallbacks and were the type missing from the five
     * hand-written counters this replaced.
     */
    placed: Record<SupportTypeId, number>;
    rejectedCandidates: number;
    /** Whether any supports were actually added/removed. */
    changed: boolean;
    /** What happened, as a code the UI resolves into text. */
    status: AutoPlaceStatus;
    /** Detailed analytics (undefined for no-op runs). */
    analytics?: AutoPlaceAnalytics;
}

/**
 * A fully-computed auto-support run, ready to commit.
 *
 * The pipeline computes against a local draft (no store mutations) and
 * returns the before/after pair — one `setSnapshot` + `setKickstandSnapshot`
 * + a single undoable history entry is all the caller needs. This is the
 * worker boundary: the same object is serializable to/from a Web Worker.
 */
export interface AutoSupportPlan {
    /** Support state committed before the run (for the undo payload). */
    before: SupportState;
    /** Final braced support state, kickstands included. */
    support: SupportState;
    /** Placement + coverage analytics. */
    analytics: AutoPlaceAnalytics;
    /** Counts/status — what the panel reports. */
    result: AutoPlaceResult;
}
