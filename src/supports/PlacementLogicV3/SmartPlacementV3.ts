/**
 * SmartPlacementV3 — the support trunk router.
 *
 * One entry point, one route shape, one collision oracle. It replaces the chain
 * of engines that grew here before it (a discrete A* on a lattice, a potential
 * field integration, a deterministic gradient march, and a rescue candidate
 * sweep, each with its own caches and its own idea of what a valid route is).
 * They disagreed often enough that a placement could be a two joint diagonal in
 * one code path and a five joint contour hug in another, and the argument cost
 * more than the answer.
 *
 * The shape it produces, which is what slicers actually print:
 *
 *     contact cone ──► one diagonal ──► joint ──► straight drop to the plate
 *
 * The diagonal leaves the socket at up to 45° from vertical and is lifted as
 * high as its column allows, so the tilt is as short as the geometry permits
 * and everything below the joint is vertical. A trunk is strongest as a
 * vertical pillar, so the router's whole job is to find the earliest point
 * where vertical becomes possible and get there in one move.
 *
 * Cost is bounded by construction: the search is a bounded outward walk with a
 * hard probe budget (see `EscapeJointSearch`), the roots volume is the only
 * other place that touches the mesh, and nothing here iterates to a fixed
 * point. There is no expansion budget, no warm start, no stagnation cache, and
 * no tuning profile, because there is no search that could stagnate.
 */

import * as THREE from 'three';
import type { Vec3 } from '../types';
import {
    calculateStandardPlacement,
    type TrunkPlacementInput,
    type TrunkPlacementResult,
} from '../PlacementLogic/StandardPlacement';
import { getScopedTipConeOverrides, getSettings } from '../Settings/state';
import { getPresetForPinnedSlot } from '../Settings/presets';
import { perfMark, perfMeasure } from '../PlacementLogic/Pathfinding/pathfindingPerf';
import { gridNodeKeyFromXY, gridSnappedXYFromKey } from '../PlacementLogic/Grid/gridMath';
import { buildNearestCandidateNodeKeys } from '../PlacementLogic/Grid/nearestCandidateNodeKeys';
import type { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';
import { getOrCreateSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { requestColumnClearanceMap } from '../PlacementLogic/Pathfinding/columnMapWorkerClient';
import { isContactConeBlocked } from '../PlacementLogic/CollisionAvoidance';
import { buildDirectionFan, findEscapeJoint, findGridJoint } from './EscapeJointSearch';
import {
    clampConeAxisDeviationFromSurfaceNormal,
    coneKeepsContactHighest,
    MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG,
    maxConeBodyDiameterForContact,
} from '../PlacementLogic/ConeAxisPolicy';
import { getSocketPosition } from '../SupportPrimitives/ContactCone';
import { calculateDiskThickness } from '../SupportPrimitives/ContactDisk/contactDiskUtils';
import type { SupportTipProfile } from '../SupportPrimitives/ContactCone/types';
import {
    distance3D,
    distanceXY,
    getLengthAwareMaxAngleFromVerticalDeg,
    segmentSatisfiesLengthAwareMaxAngleFromVertical,
    segmentSatisfiesMaxAngleFromVertical,
    spanLeanFromVerticalDeg,
    TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG,
} from '../PlacementLogic/smartPlacementSearchUtils';
import {
    getSupportPathfindingDebugEnabled,
    setSupportPathfindingDebugSnapshot,
} from '../PlacementLogic/Pathfinding/pathfindingDebugState';
import {
    routeNativeTrunksBatch,
    type NativeTrunkRouteRequestDto,
} from '../autoSupport/nativePlacementSession';

/**
 * What one placement asks the geometry, counted. The router's cost is the
 * *number* of questions it puts to the distance field (each is a walk along a
 * column, or a ring of samples around a root), not the cost of any one answer,
 * so the run report needs the counts to say which stage to attack. Reset per
 * run by `computeAutoSupportPlan`.
 */
export interface RouterStats {
    placements: number;
    /** Cones the straight-drop loop tested (the straight one plus deviations). */
    conesTested: number;
    /** Cone-vs-model checks that reached the distance field (memo misses). */
    coneGates: number;
    /** Sockets the routed fallback handed to the joint search. */
    jointSearches: number;
    /** SDF probes those searches spent, summed. */
    jointProbes: number;
    /** Root-volume checks that were not already memoized for their XY. */
    rootsChecks: number;
    /** SDF queries inside those checks (a slice centre plus its perimeter). */
    rootsSamples: number;
    /** Base positions the ring search tried. */
    baseCandidates: number;
    /** Placements whose column query found a prebuilt/installed clearance map. */
    columnMapHits: number;
    /** Placements that had to route without an active column-clearance map. */
    columnMapMisses: number;
    /**
     * How the joint searches ended: `found`, `never-cleared` (no column inside
     * the envelope) or `probe-budget` (the walk ran out of probes first). Which
     * one dominates says whether the reach is the limit or the model simply has
     * no route from that socket.
     */
    jointOutcomes: Record<string, number>;
    /**
     * Probes the searches that *found* a joint actually needed, bucketed by
     * powers of two (index 0 = up to 64 probes, 1 = up to 128, ...). This is
     * what a smaller probe budget would cost: everything to the right of the
     * bucket you cut at turns into a pillar instead of a routed support, and
     * nothing else changes.
     */
    foundProbeBuckets: number[];
    /**
     * The largest probe count any *successful* search spent, against the search's
     * hard budget. The buckets above are powers of two, so they cannot say how
     * much headroom the budget actually has; this can, and it is the number to
     * watch before raising `MAX_PROBES` or cutting it further.
     */
    maxFoundProbes: number;
}

const routerStats: RouterStats = {
    placements: 0,
    conesTested: 0,
    coneGates: 0,
    jointSearches: 0,
    jointProbes: 0,
    rootsChecks: 0,
    rootsSamples: 0,
    baseCandidates: 0,
    columnMapHits: 0,
    columnMapMisses: 0,
    jointOutcomes: {},
    foundProbeBuckets: [0, 0, 0, 0, 0],
    maxFoundProbes: 0,
};

const nativeTrunkRouteCache = new Map<string, {
    result: TrunkPlacementResult;
    probes: number;
    rootsChecks: number;
    rootsSamples: number;
}>();

export function buildTrunkRouteCacheKey(args: {
    tipPos: Vec3;
    tipNormal: Vec3;
    tipProfile: SupportTipProfile;
    rootsTopZ: number;
    shaftDiameterMm: number;
    rootsDiameterMm: number;
    diskHeightMm: number;
    coneHeightMm: number;
    gridEnabled: boolean;
    gridSpacingMm: number;
    minRoutedTrunkAngleDeg: number;
    coneAngleMode: string;
    adaptiveConeAngleOffsetDeg: number;
    ignoreGrid: boolean;
    scopedMaxConeAxisDeviationDeg?: number;
    scopedMinAllowedSurfaceAngleFromUpDeg?: number;
}): string {
    const f = (v: number | undefined) => (v === undefined ? '' : String(v));
    const profile = args.tipProfile as SupportTipProfile & {
        diskThicknessMm?: number;
        maxStandoffMm?: number;
        standoffAngleThreshold?: number;
        sphereRadiusRatio?: number;
    };
    return `${f(args.tipPos.x)},${f(args.tipPos.y)},${f(args.tipPos.z)}|`
        + `${f(args.tipNormal.x)},${f(args.tipNormal.y)},${f(args.tipNormal.z)}|`
        + `${profile.type ?? ''}:${f(profile.contactDiameterMm)}:${f(profile.bodyDiameterMm)}:${f(profile.lengthMm)}:${f(profile.penetrationMm)}:`
        + `${f(profile.maxContactDiameterMm)}:${f(profile.maxBodyDiameterMm)}:${f(profile.maxSafePenetrationMm)}:`
        + `${f(profile.diskThicknessMm)}:${f(profile.maxStandoffMm)}:${f(profile.standoffAngleThreshold)}:${f(profile.sphereRadiusRatio)}|`
        + `${f(args.rootsTopZ)}:${f(args.shaftDiameterMm)}:${f(args.rootsDiameterMm)}:${f(args.diskHeightMm)}:${f(args.coneHeightMm)}|`
        + `${args.gridEnabled ? 1 : 0}:${args.ignoreGrid ? 1 : 0}:${f(args.gridSpacingMm)}:${f(args.minRoutedTrunkAngleDeg)}|`
        + `${args.coneAngleMode}:${f(args.adaptiveConeAngleOffsetDeg)}|`
        + `${f(args.scopedMaxConeAxisDeviationDeg)}:${f(args.scopedMinAllowedSurfaceAngleFromUpDeg)}`;
}

export function clearNativeTrunkRouteCache(): void {
    nativeTrunkRouteCache.clear();
}

export function seedNativeTrunkRouteCache(
    key: string,
    entry: {
        result: TrunkPlacementResult;
        probes: number;
        rootsChecks: number;
        rootsSamples: number;
    },
): void {
    nativeTrunkRouteCache.set(key, entry);
}

export function getRouterStats(): RouterStats {
    return { ...routerStats };
}

export function resetRouterStats(): void {
    for (const key of Object.keys(routerStats) as Array<keyof RouterStats>) {
        if (key === 'jointOutcomes') routerStats.jointOutcomes = {};
        else if (key === 'foundProbeBuckets') routerStats.foundProbeBuckets = [0, 0, 0, 0, 0];
        else routerStats[key] = 0;
    }
}

export interface SmartPlacementV3Input extends TrunkPlacementInput {
    mesh: THREE.Mesh;
    modelId: string;
    /** Hover preview rather than a committed click. Reported to the debug overlay only. */
    isPreview?: boolean;
}

export interface SmartPlacementV3Context {
    /** Cached SDF for the model mesh. Reuse across placements for the same mesh. */
    sdfCache?: SDFCache;
    /**
     * Resolve as if the grid were off. Set only by the retry below: a grid
     * placement that cannot meet the shape rule is re-resolved without it.
     */
    ignoreGrid?: boolean;
}

// Standoff from model geometry, matching the shaft collision gate used
// everywhere else in the support system.
const COLLISION_AVOIDANCE_MM = 0.48;
/**
 * The clearance the router asks the column map for, from the shaft it clears.
 *
 * One function for both the ask and the prewarm below, so a prewarmed map cannot
 * miss the clearance the hover then asks for and rebuild anyway.
 */
export function columnClearanceMm(shaftDiameterMm: number): number {
    return shaftDiameterMm / 2 + COLLISION_AVOIDANCE_MM;
}

/** The column map's cell size, shared with the prewarm for the same reason. */
export const COLUMN_MAP_CELL_MM = 0.2;

/** How many preset slots the hotkeys can switch between. */
const PINNED_PRESET_SLOT_COUNT = 6;

/**
 * Column maps already built per cache, by the clearances they cover.
 *
 * The build walks every vertex of the mesh and takes tens of milliseconds, and
 * the clearance it is built for comes from the shaft diameter - so the hover
 * after a preset switch paid that for a map the switch had already decided on.
 * The pinned slots are known before the key is pressed, so their maps are built
 * while the thread is idle instead, one per idle callback.
 *
 * A no-op off the main thread: there is no idle there to use, and a worker's
 * caches belong to a single run.
 */
const prewarmedColumnMaps = new WeakMap<SDFCache, string>();

/**
 * `window.requestIdleCallback`, or null where there is no window to ask.
 *
 * Guarded, because a worker realm can expose a `window` that traps every
 * property read - the auto-support worker's own test builds one - and nothing
 * about an opportunistic prewarm is worth throwing over.
 */
function idleCallbackForPrewarm(): ((callback: () => void) => void) | null {
    try {
        if (typeof window === 'undefined') return null;
        const requestIdleCallback = window.requestIdleCallback;
        return typeof requestIdleCallback === 'function' ? requestIdleCallback.bind(window) : null;
    } catch {
        return null;
    }
}

/**
 * Build the distance field and the active preset's column map before the first
 * hover needs them.
 *
 * The first Support hover runs the router, which creates the pooled SDF and
 * builds a column map over every mesh vertex, measured in tens of milliseconds
 * on a detailed part. That cost belongs to the idle time after Support opens,
 * not the frame where the pointer first crosses the model.
 *
 * Safe to call repeatedly: the cache and a map for the current clearance are
 * reused, and a model move drops both (see `SDFCache.refreshMatrix`).
 */
export function prewarmSupportPlacement(mesh: THREE.Mesh): void {
    // The idle callback can run before the renderer has refreshed the world
    // matrix after a transform, and the router reads that matrix. Update it
    // here so the warmup bakes the pose the first hover will query.
    mesh.updateWorldMatrix(true, false);
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const settings = getSettings();
    sdf.enableColumnMap(columnClearanceMm(settings.shaft.diameterMm), COLUMN_MAP_CELL_MM);
}

/**
 * The clearance of every pinned preset, plus the active one.
 *
 * Shared by the idle prewarm and the worker prewarm, so the two cannot ask for
 * different maps.
 */
export function supportColumnMapClearances(): number[] {
    const clearances = [columnClearanceMm(getSettings().shaft.diameterMm)];
    for (let slot = 1; slot <= PINNED_PRESET_SLOT_COUNT; slot += 1) {
        const preset = getPresetForPinnedSlot(slot);
        const diameterMm = preset?.settings?.shaft?.diameterMm;
        if (typeof diameterMm !== 'number' || !Number.isFinite(diameterMm)) continue;
        const clearance = columnClearanceMm(diameterMm);
        if (!clearances.some((existing) => Math.abs(existing - clearance) < 1e-9)) {
            clearances.push(clearance);
        }
    }
    return clearances;
}

function prewarmPinnedPresetColumnMaps(sdf: SDFCache): void {
    const requestIdle = idleCallbackForPrewarm();
    if (!requestIdle) return;

    // The UI warms these maps in the column-map worker. Building them here as
    // well would race that work and put the same hundred-millisecond walks back
    // on the main thread the moment a hover arrives before the worker answers.
    if (typeof Worker !== 'undefined') return;

    // A worker may already have installed some of these maps. Do not rebuild
    // them on the main thread just because the idle prewarm has not run before.
    const clearances = supportColumnMapClearances()
        .filter((clearance) => !sdf.hasColumnMap(clearance, COLUMN_MAP_CELL_MM));
    if (clearances.length === 0) return;

    const signature = clearances.join('|');
    if (prewarmedColumnMaps.get(sdf) === signature) return;
    prewarmedColumnMaps.set(sdf, signature);

    const queue = clearances.slice();
    const buildNext = () => {
        const next = queue.shift();
        if (next === undefined) return;
        sdf.prewarmColumnMap(next, COLUMN_MAP_CELL_MM);
        // Deliberately no timeout: this is opportunistic, and a build forced
        // onto a busy thread is the hitch it exists to remove.
        if (queue.length > 0) requestIdle(buildNext);
    };
    requestIdle(buildNext);
}
/** Safety margin applied to the roots volume, as the rest of the system does. */
const ROOTS_DISK_SAFETY_MM = COLLISION_AVOIDANCE_MM;
/** Perimeter samples around the roots cross-section at each height slice. */
const ROOTS_DISK_PERIMETER_SAMPLES = 16;
/**
 * Ring search around the preferred base node when the grid is on. Grid mode
 * searches no rings at all: the joint already sits on a node, and walking the
 * base outwards to find one whose roots fit is what made a grid pillar lean
 * across to a distant node instead of tilting at the top and dropping onto a
 * node vertically. When the node under the joint cannot take the base, the
 * answer is a different joint, not a longer lean.
 */
const MAX_BASE_SEARCH_RINGS = 4;
const GRID_BASE_SEARCH_RINGS = 0;
// Shortest vertical leg worth putting below a joint.
const MIN_VERTICAL_LEG_MM = 1.0;
/** A base this far off the socket's column still counts as a straight drop. */
const STRAIGHT_BASE_TOLERANCE_MM = 0.05;
/** Lateral step of the outward walk. One SDF probe pair per step. */
const WALK_STEP_MM = 0.5;
/** Directions tried, in preference order, before the router gives up. */
const DIRECTION_COUNT = 12;
/**
 * How many lattice nodes the grid search may try, nearest first. The nearest
 * node is the answer unless the model blocks it, so this only bounds the case
 * where the tip sits in a pocket that forces the joint well outwards.
 */
const GRID_JOINT_NODE_BUDGET = 24;
/**
 * The vertical leg below the joint is the load-bearing span, so it obeys the
 * configured routed-trunk angle: a segment may sit up to the configured angle
 * (90 minus `grid.minRoutedTrunkAngleDeg`) and the length-aware tightening
 * floors there instead of at a fixed 15.
 */
const ROUTED_DETOUR_SLACK_DEG = 10;
const MIN_ALLOWED_ROUTED_ANGLE_DEG = 15;
/**
 * How far the cone may swing off the surface normal when the cone at the
 * nominal socket is blocked, and how many directions around the tip are tried
 * at each angle. Smallest deviation first, so the cone stays as short and as
 * near-normal as the geometry allows — the same preference the retired engine
 * scored its socket rescue by.
 */
const CONE_DEVIATION_ANGLES_DEG = [10, 20, 30];
const CONE_DEVIATION_DIRECTION_COUNT = 8;

/**
 * Roots volume check: does the disk + cone the root is made of intersect the model?
 *
 * Samples the cross-section the root actually occupies at each height and asks
 * whether that circle comes within the safety margin of the mesh, with the
 * bounding-ball early-out the 1-Lipschitz SDF allows (if the slice centre is
 * further than the slice radius + safety, no perimeter point can be blocked).
 */
function rootsVolumeBlocked(
    sdf: SDFCache,
    centerX: number,
    centerY: number,
    diskHeight: number,
    coneHeight: number,
    rootsRadius: number,
    shaftRadius: number,
): boolean {
    routerStats.rootsChecks++;
    const rootTopZ = diskHeight + coneHeight;
    const zSlices = Math.max(4, Math.ceil(rootTopZ / sdf.cellSize));
    for (let slice = 0; slice <= zSlices; slice++) {
        const z = (slice / zSlices) * rootTopZ;
        const radiusAtZ = z <= diskHeight
            ? rootsRadius
            : rootsRadius + ((z - diskHeight) / Math.max(coneHeight, 1e-6)) * (shaftRadius - rootsRadius);

        routerStats.rootsSamples++;
        const centerDist = sdf.distanceAt(centerX, centerY, z);
        if (centerDist >= radiusAtZ + ROOTS_DISK_SAFETY_MM) continue;
        if (centerDist < ROOTS_DISK_SAFETY_MM) return true;

        for (let i = 0; i < ROOTS_DISK_PERIMETER_SAMPLES; i++) {
            const angle = (i / ROOTS_DISK_PERIMETER_SAMPLES) * Math.PI * 2;
            routerStats.rootsSamples++;
            if (sdf.distanceAt(
                centerX + Math.cos(angle) * radiusAtZ,
                centerY + Math.sin(angle) * radiusAtZ,
                z,
            ) < ROOTS_DISK_SAFETY_MM) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Resolves the cone's axis and the shaft's top point together, because they are
 * one decision: the builder renders the cone along the direction from the cone
 * start to the socket, and both its direction and its length come from that
 * socket, so wherever the socket goes the cone points.
 *
 * With a joint to aim at, the socket moves onto the line from the cone start
 * toward that joint, so the cone and the first shaft segment form one line. The
 * move is clamped, because the contact disk is oriented along the surface
 * normal and the cone cannot point radically away from it, and it is dropped
 * outright when it would lift the cone's socket end over the tip: the contact is
 * the top of the member, and the socket the walk already cleared does not.
 * With no joint (a straight shaft) the socket stands and the axis follows it.
 */
function resolveConeSocketAndAxis(args: {
    socketPos: Vec3;
    joints: Vec3[];
    tipPos: Vec3;
    tipNormal: Vec3;
    tipProfile: SupportTipProfile;
    /** The pre-routing axis: used for the disk thickness, and as the fallback direction. */
    coneAxisHint: Vec3;
    coneBlockedAt: (socketPos: Vec3) => boolean;
    /** The cone body from the disk surface to the socket, against the model. */
    contactConeBlockedAt: (coneStartPos: Vec3, socketPos: Vec3) => boolean;
    segmentBlockedBetween: (from: Vec3, to: Vec3) => boolean;
}): { socketPos: Vec3; coneAxis: Vec3; coneStartPos: Vec3 } {
    const { socketPos, joints, tipPos, tipNormal, tipProfile, coneAxisHint } = args;

    const diskThickness = tipProfile.type === 'disk'
        ? calculateDiskThickness(tipNormal, coneAxisHint, tipProfile)
        : 0;
    const coneStartPos: Vec3 = {
        x: tipPos.x + tipNormal.x * diskThickness,
        y: tipPos.y + tipNormal.y * diskThickness,
        z: tipPos.z + tipNormal.z * diskThickness,
    };
    const hint = new THREE.Vector3(coneAxisHint.x, coneAxisHint.y, coneAxisHint.z);

    const scoped = getScopedTipConeOverrides();
    const maxDevDeg = scoped?.maxConeAxisDeviationDeg ?? MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG;
    const firstJoint = joints[0];
    if (firstJoint) {
        const alignedAxis = clampConeAxisDeviationFromSurfaceNormal(
            tipNormal,
            hint.clone().set(
                firstJoint.x - coneStartPos.x,
                firstJoint.y - coneStartPos.y,
                firstJoint.z - coneStartPos.z,
            ).normalize(),
            maxDevDeg,
        );
        const alignedSocket = getSocketPosition(coneStartPos, alignedAxis, tipProfile);
        const effectiveBodyDiaMm = scoped
            ? Math.max(
                tipProfile.contactDiameterMm,
                Math.min(
                    tipProfile.bodyDiameterMm,
                    maxConeBodyDiameterForContact({
                        coneAxis: alignedAxis,
                        socketPos: alignedSocket,
                        tipPos,
                    }) - 0.01,
                ),
            )
            : tipProfile.bodyDiameterMm;
        if (!args.coneBlockedAt(alignedSocket)
            && !args.contactConeBlockedAt(coneStartPos, alignedSocket)
            && !args.segmentBlockedBetween(alignedSocket, firstJoint)
            && coneKeepsContactHighest({
                coneAxis: alignedAxis,
                socketPos: alignedSocket,
                tipPos,
                bodyDiameterMm: effectiveBodyDiaMm,
            })) {
            return { socketPos: alignedSocket, coneAxis: alignedAxis, coneStartPos };
        }
    }

    return {
        socketPos,
        coneAxis: hint.clone().set(
            socketPos.x - coneStartPos.x,
            socketPos.y - coneStartPos.y,
            socketPos.z - coneStartPos.z,
        ).normalize(),
        coneStartPos,
    };
}

/**
 * Axes the cone can take to reach around geometry beside the tip.
 *
 * The contact disk stays flat on the surface, so the cone may only swing away
 * from the surface normal by `MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG`.
 * Inside that budget the socket walks around the contact point, which is what
 * lets a trunk leave a tip that sits in a pocket without leaning into the wall
 * beside it. Ordered smallest deviation first, then outward direction first, so
 * the first candidate that clears is the least-distorted cone.
 */
function buildConeDeviationAxes(tipNormal: Vec3, outwardHint: Vec3): Vec3[] {
    const normal = new THREE.Vector3(tipNormal.x, tipNormal.y, tipNormal.z);
    if (normal.lengthSq() < 1e-10) return [];
    normal.normalize();

    // The fan is generated in 2D and mapped onto the plane the cone can tilt in.
    const reference = Math.abs(normal.z) < 0.9
        ? new THREE.Vector3(0, 0, 1)
        : new THREE.Vector3(1, 0, 0);
    const tangentX = new THREE.Vector3().crossVectors(reference, normal).normalize();
    const tangentY = new THREE.Vector3().crossVectors(normal, tangentX).normalize();

    const hint = new THREE.Vector3(outwardHint.x, outwardHint.y, outwardHint.z);
    hint.addScaledVector(normal, -hint.dot(normal));
    const preferred = hint.lengthSq() > 1e-6
        ? { x: hint.dot(tangentX), y: hint.dot(tangentY) }
        : { x: 1, y: 0 };

    const maxDevDeg = getScopedTipConeOverrides()?.maxConeAxisDeviationDeg ?? MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG;
    const anglesDeg = maxDevDeg > MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG
        ? [...CONE_DEVIATION_ANGLES_DEG, maxDevDeg]
        : CONE_DEVIATION_ANGLES_DEG;
    const axes: Vec3[] = [];
    for (const angleDeg of anglesDeg) {
        const angleRad = THREE.MathUtils.degToRad(
            Math.min(angleDeg, maxDevDeg),
        );
        for (const direction of buildDirectionFan(preferred, CONE_DEVIATION_DIRECTION_COUNT)) {
            const tilt = tangentX.clone().multiplyScalar(direction.x).addScaledVector(tangentY, direction.y);
            // Rotating the normal about (normal × tilt) swings it toward tilt.
            const axis = normal.clone().applyAxisAngle(normal.clone().cross(tilt).normalize(), angleRad);
            axes.push({ x: axis.x, y: axis.y, z: axis.z });
        }
    }
    return axes;
}

/**
 * Resolves where the root lands and where the shaft's vertical leg ends.
 *
 * With the grid on, the base snaps to the nearest legal node: legal means the
 * roots volume fits there and the leg from the joint reaches it without
 * clipping. Among legal nodes the nearest to directly under the joint wins, so
 * the last leg stays as vertical as the grid allows. With the grid off the
 * preferred XY is continuous and is used as-is.
 */
function resolveBase(args: {
    preferredXY: { x: number; y: number };
    lastSegmentStart: Vec3;
    rootTopZ: number;
    spacingMm: number;
    gridEnabled: boolean;
    /** How many node rings to search around the preferred XY. 0 = that node only. */
    maxSearchRings: number;
    sdf: SDFCache;
    diskHeight: number;
    coneHeight: number;
    rootsRadius: number;
    shaftRadius: number;
    clearanceMm: number;
    baseFitsAt: (x: number, y: number) => boolean;
    segmentBlockedBetween: (from: Vec3, to: Vec3) => boolean;
}): { basePos: Vec3; rootTopTarget: Vec3; nodeKey: string | null } | null {
    const nodeKeys = args.gridEnabled
        ? buildNearestCandidateNodeKeys(
            gridNodeKeyFromXY(args.preferredXY.x, args.preferredXY.y, args.spacingMm),
            args.maxSearchRings,
        )
        : ['continuous'];

    let best: { basePos: Vec3; rootTopTarget: Vec3; nodeKey: string | null; lateralMm: number } | null = null;
    for (const nodeKey of nodeKeys) {
        routerStats.baseCandidates++;
        const xy = args.gridEnabled
            ? gridSnappedXYFromKey(nodeKey, args.spacingMm)
            : args.preferredXY;
        if (!args.baseFitsAt(xy.x, xy.y)) continue;

        const basePos: Vec3 = { x: xy.x, y: xy.y, z: 0 };
        const rootTopTarget: Vec3 = { x: xy.x, y: xy.y, z: args.rootTopZ };
        if (args.segmentBlockedBetween(args.lastSegmentStart, rootTopTarget)) continue;

        const lateralMm = Math.hypot(xy.x - args.lastSegmentStart.x, xy.y - args.lastSegmentStart.y);
        if (!best || lateralMm < best.lateralMm) {
            best = { basePos, rootTopTarget, nodeKey: args.gridEnabled ? nodeKey : null, lateralMm };
        }
    }
    return best;
}

/**
 * Whether a resolved chain holds the shape rule: every span from the socket down
 * to the base, measured against the 45 degrees a trunk's diagonal is built to.
 *
 * The router's own checks cover the diagonal it chose and the leg below it, but
 * not the *base* the grid moved: snapping the drop to a node leaves the socket
 * where the contact is, so the span under the tip can come out flatter than any
 * diagonal the router would ever have built. A tip low to the plate beside a node
 * a couple of millimetres out is the case: there is no height left for a 45°
 * diagonal, and the builder closes the gap with a near-horizontal elbow.
 */
function chainHoldsShapeRule(points: Vec3[], clearanceMm: number): boolean {
    for (let i = 0; i < points.length - 1; i++) {
        const start = points[i];
        const end = points[i + 1];
        if (distanceXY(start, end) <= Math.max(clearanceMm * 0.5, 0.05)) continue;
        const spanMm = distance3D(start, end);
        // The same allowance the router applies to the leg it built: short spans
        // may take the detour slack, longer ones tighten to the trunk's 45 degrees.
        const allowanceDeg = getLengthAwareMaxAngleFromVerticalDeg(
            spanMm,
            TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG,
            TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG,
        );
        if (spanLeanFromVerticalDeg(start, end) > allowanceDeg + 0.05) return false;
    }
    return true;
}

/**
 * Resolves a trunk placement: the socket the shaft leaves from, the chain that
 * gets it to the plate, and the cone that attaches it to the model.
 *
 * Returns a `COLLISION_WITH_MODEL` result rather than searching harder when the
 * socket's column is blocked and no joint in the envelope fixes it. A trunk
 * that cannot reach the plate in one diagonal is not a trunk, and the caller
 * has the cavity fallback for exactly that case.
 */
function routeNativeTrunk(
    input: SmartPlacementV3Input,
    context?: SmartPlacementV3Context,
): TrunkPlacementResult | null {
    if (getSupportPathfindingDebugEnabled()) return null;
    const settings = getSettings();
    const scoped = getScopedTipConeOverrides();
    const request: NativeTrunkRouteRequestDto = {
        tipPos: input.tipPos,
        tipNormal: input.tipNormal,
        tipProfile: input.tipProfile,
        rootsTopZ: input.rootsTopZ,
        shaftDiameterMm: settings.shaft.diameterMm,
        rootsDiameterMm: settings.roots.diameterMm,
        diskHeightMm: settings.roots.diskHeightMm,
        coneHeightMm: settings.roots.coneHeightMm,
        gridEnabled: Boolean(settings.grid.enabled),
        gridSpacingMm: settings.grid.spacingMm,
        minRoutedTrunkAngleDeg: settings.grid.minRoutedTrunkAngleDeg,
        coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
        adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
        ignoreGrid: Boolean(context?.ignoreGrid),
        ...(scoped?.maxConeAxisDeviationDeg !== undefined
            ? { scopedMaxConeAxisDeviationDeg: scoped.maxConeAxisDeviationDeg }
            : {}),
        ...(scoped?.minAllowedSurfaceAngleFromUpDeg !== undefined
            ? { scopedMinAllowedSurfaceAngleFromUpDeg: scoped.minAllowedSurfaceAngleFromUpDeg }
            : {}),
    };
    const results = routeNativeTrunksBatch(input.mesh, [request]);
    const r = results?.[0];
    if (!r) return null;
    routerStats.jointProbes += r.probes ?? 0;
    routerStats.rootsChecks += r.rootsChecks ?? 0;
    routerStats.rootsSamples += r.rootsSamples ?? 0;
    return {
        basePos: r.basePos,
        socketPos: r.socketPos,
        ...(r.unsnappedBottomPos ? { unsnappedBottomPos: r.unsnappedBottomPos } : {}),
        snappedNodeKey: r.snappedNodeKey ?? null,
        joints: r.joints ?? [],
        constructionJoints: r.constructionJoints ?? [],
        ...(r.error !== undefined ? { error: r.error as TrunkPlacementResult['error'] } : {}),
        ...(r.warning !== undefined ? { warning: r.warning as TrunkPlacementResult['warning'] } : {}),
        ...(r.angle !== undefined ? { angle: r.angle } : {}),
        ...(r.coneAxis !== undefined ? { coneAxis: r.coneAxis } : {}),
        gridIgnored: Boolean(r.gridIgnored),
    };
}

export function calculateSmartPlacementV3(
    input: SmartPlacementV3Input,
    context?: SmartPlacementV3Context,
): TrunkPlacementResult {
    routerStats.placements++;
    if (nativeTrunkRouteCache.size > 0 && !getSupportPathfindingDebugEnabled()) {
        const settings = getSettings();
        const scoped = getScopedTipConeOverrides();
        const cacheKey = buildTrunkRouteCacheKey({
            tipPos: input.tipPos,
            tipNormal: input.tipNormal,
            tipProfile: input.tipProfile,
            rootsTopZ: input.rootsTopZ,
            shaftDiameterMm: settings.shaft.diameterMm,
            rootsDiameterMm: settings.roots.diameterMm,
            diskHeightMm: settings.roots.diskHeightMm,
            coneHeightMm: settings.roots.coneHeightMm,
            gridEnabled: Boolean(settings.grid.enabled),
            gridSpacingMm: settings.grid.spacingMm,
            minRoutedTrunkAngleDeg: settings.grid.minRoutedTrunkAngleDeg,
            coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
            adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
            ignoreGrid: Boolean(context?.ignoreGrid),
            scopedMaxConeAxisDeviationDeg: scoped?.maxConeAxisDeviationDeg,
            scopedMinAllowedSurfaceAngleFromUpDeg: scoped?.minAllowedSurfaceAngleFromUpDeg,
        });
        const cached = nativeTrunkRouteCache.get(cacheKey);
        if (cached) {
            routerStats.jointProbes += cached.probes;
            routerStats.rootsChecks += cached.rootsChecks;
            routerStats.rootsSamples += cached.rootsSamples;
            return cached.result;
        }
    }
    const nativeRouted = routeNativeTrunk(input, context);
    if (nativeRouted) return nativeRouted;
    perfMark('router:standard');
    const standard = calculateStandardPlacement(input);
    perfMeasure('router:standard', 'router:standard');
    if (standard.error) return standard;

    const settings = getSettings();
    const sdf = context?.sdfCache ?? getOrCreateSDFCache(input.mesh);
    sdf.refreshMatrix();

    const rootTopZ = input.rootsTopZ;
    const shaftRadius = settings.shaft.diameterMm / 2;
    const clearanceMm = columnClearanceMm(settings.shaft.diameterMm);
    const rootsRadius = settings.roots.diameterMm / 2;
    const diskHeight = settings.roots.diskHeightMm;
    const coneHeight = settings.roots.coneHeightMm;
    const spacingMm = settings.grid.spacingMm;
    const ignoredGrid = Boolean(settings.grid.enabled && context?.ignoreGrid);
    const gridEnabled = settings.grid.enabled && !context?.ignoreGrid;

    // Two memos only: the roots volume (a disk + cone sweep, the most
    // expensive per-point check here) and the segment test the chain uses.
    const rootsMemo = new Map<string, boolean>();
    /** True when the roots volume at this XY is blocked by the model. */
    const rootsBlockedAt = (x: number, y: number): boolean => {
        const key = `${Math.round(x / 0.05)}|${Math.round(y / 0.05)}`;
        const cached = rootsMemo.get(key);
        if (cached !== undefined) return cached;
        perfMark('router:roots');
        const blocked = rootsVolumeBlocked(sdf, x, y, diskHeight, coneHeight, rootsRadius, shaftRadius);
        perfMeasure('router:roots', 'router:roots');
        rootsMemo.set(key, blocked);
        return blocked;
    };
    /**
     * Deliberately not memoized.
     *
     * It was, keyed by a six-number string, and the escape search calls it
     * twice per probe — 36M times on a part like the Titan. Measured: the key
     * plus the map lookup costs 356 ns, while `segmentBlocked` itself costs
     * 87 ns (the cell cache makes it ~2 reads per call). A memo has to be
     * cheaper than the call it memoizes, and this one was four times dearer, so
     * it was pure overhead on the run's hot path.
     */
    // The router's columns are the bulk of this run's distance-field reads, and
    // the exact column map answers them from one scalar per XY cell. The map is
    // warmed off the interaction path (`prewarmSupportPlacementAsync`), so this
    // only *activates* one — building it here put the whole walk on the hover
    // that opened Support, which is the placement latency it exists to avoid.
    // A missing map is requested from the worker and the next hover finds it.
    perfMark('placement:columnMap');
    const columnMapReady = sdf.tryUseColumnMap(clearanceMm, COLUMN_MAP_CELL_MM);
    if (columnMapReady) routerStats.columnMapHits++;
    else routerStats.columnMapMisses++;
    perfMeasure('placement:columnMap', 'placement:columnMap');
    if (!columnMapReady && typeof Worker !== 'undefined') {
        void requestColumnClearanceMap(input.mesh, clearanceMm, COLUMN_MAP_CELL_MM).catch(() => {
            // Opportunistic: the router runs without the map in the meantime.
        });
    }
    prewarmPinnedPresetColumnMaps(sdf);

    const segmentBlockedBetween = (from: Vec3, to: Vec3): boolean => (
        sdf.segmentBlocked(from.x, from.y, from.z, to.x, to.y, to.z, clearanceMm)
    );
    const coneBlockedAt = (socketPos: Vec3): boolean => (
        sdf.exactSignedDistanceAt(socketPos.x, socketPos.y, socketPos.z, clearanceMm + 0.5) < clearanceMm
    );
    /**
     * The cone body, not just the socket point: a cone can lean sideways into
     * geometry the socket itself clears, and the builder renders exactly the
     * cone the router blessed.
     *
     * Memoized per placement, like the roots and the segments: the cone gate is
     * the one check here that cannot use the quantized cell cache (its margins
     * are finer than the grid's error), and the router tests the *same* cone
     * geometry twice — once looking for a straight drop and again as a socket
     * candidate for the joint search — so half of these calls are repeats.
     */
    const coneGateMemo = new Map<string, boolean>();
    const contactConeBlockedAt = (coneStartPos: Vec3, socketPos: Vec3): boolean => {
        const key = [coneStartPos.x, coneStartPos.y, coneStartPos.z, socketPos.x, socketPos.y, socketPos.z]
            .map((value) => Math.round(value * 100))
            .join(',');
        const cached = coneGateMemo.get(key);
        if (cached !== undefined) return cached;
        routerStats.coneGates++;
        perfMark('router:cone-gate');
        const blocked = isContactConeBlocked(sdf, {
            start: coneStartPos,
            end: socketPos,
            startRadius: input.tipProfile.contactDiameterMm / 2,
            endRadius: input.tipProfile.bodyDiameterMm / 2,
        });
        perfMeasure('router:cone-gate', 'router:cone-gate');
        coneGateMemo.set(key, blocked);
        return blocked;
    };
    /** The same cone start, a different axis: the socket follows the axis. */
    const coneAtAxis = (coneStartPos: Vec3, axis: Vec3) => ({
        socketPos: getSocketPosition(coneStartPos, axis, input.tipProfile),
        coneAxis: axis,
        coneStartPos,
    });
    /**
     * The contact is the top of the member: no cone the router commits may lift
     * its own socket end over the tip. The axis the surface wants and every
     * deviation the walk around the tip tries pass through this gate, so the
     * geometry the builder renders never grows back up over its contact.
     */
    const coneKeepsContactOnTop = (cone: { coneAxis: Vec3; socketPos: Vec3 }): boolean => {
        const scoped = getScopedTipConeOverrides();
        const effectiveBodyDiaMm = scoped
            ? Math.max(
                input.tipProfile.contactDiameterMm,
                Math.min(
                    input.tipProfile.bodyDiameterMm,
                    maxConeBodyDiameterForContact({
                        coneAxis: cone.coneAxis,
                        socketPos: cone.socketPos,
                        tipPos: input.tipPos,
                    }) - 0.01,
                ),
            )
            : input.tipProfile.bodyDiameterMm;
        return coneKeepsContactHighest({
            coneAxis: cone.coneAxis,
            socketPos: cone.socketPos,
            tipPos: input.tipPos,
            bodyDiameterMm: effectiveBodyDiaMm,
        });
    };
    // Built only when the cone at the nominal socket is blocked: the walk around
    // the tip is the rare case, and the common one pays nothing for it.
    let deviationAxes: Vec3[] | null = null;
    const getDeviationCones = (coneStartPos: Vec3) => {
        deviationAxes ??= buildConeDeviationAxes(input.tipNormal, standard.coneAxis ?? input.tipNormal);
        return deviationAxes.map((axis) => coneAtAxis(coneStartPos, axis));
    };

    const socketPos = standard.socketPos;
    const verticalSpanMm = Math.max(0, socketPos.z - rootTopZ);
    const maxLateralMm = Math.min(72, Math.max(48, verticalSpanMm * 2.5));

    /**
     * Publishes what the router decided, for the pathfinding debug overlay. The
     * overlay used to be fed by the retired engine's snapshot publisher; this is
     * the only producer now, so a placement that stops calling it takes the
     * debug view with it.
     */
    const publishDebug = (args: {
        status: 'straight' | 'routed' | 'blocked';
        reason: string;
        resolvedSocketPos: Vec3;
        basePos?: Vec3;
        finalChain?: Vec3[];
        straightPreflightClear: boolean;
        rootsFitStraightDown: boolean;
        routerProbes: number;
    }): void => {
        if (!getSupportPathfindingDebugEnabled()) return;
        setSupportPathfindingDebugSnapshot({
            modelId: input.modelId,
            socketPos: args.resolvedSocketPos,
            nominalSocketPos: standard.socketPos,
            rootTopZ,
            clearanceMm,
            basePos: args.basePos,
            finalChain: args.finalChain,
            outcome: { status: args.status, reason: args.reason },
            envelope: { maxTotalLateralMm: maxLateralMm, rootTopZ, clearanceMm },
            events: [{
                stage: 'route',
                severity: args.status === 'blocked' ? 'warning' : 'success',
                message: args.reason,
                details: `${args.routerProbes} probes, diagonal lean ${TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG}deg`,
            }],
            updatedAtMs: Date.now(),
            isPreview: input.isPreview,
            maxSegmentAngleDeg: Math.max(MIN_ALLOWED_ROUTED_ANGLE_DEG, 90 - settings.grid.minRoutedTrunkAngleDeg),
            straightPreflightClear: args.straightPreflightClear,
            rootsFitStraightDown: args.rootsFitStraightDown,
            routerProbes: args.routerProbes,
        });
    };

    // The cone occupies the last `tipProfile.lengthMm` below the socket, so the
    // column test starts under it: sampling at the socket reads the model the
    // tip hangs from as an obstruction and refuses a straight drop that fits.
    const columnClearTopZ = Math.max(rootTopZ + 0.5, socketPos.z - Math.max(0, input.tipProfile.lengthMm));
    const columnClearTop = { x: socketPos.x, y: socketPos.y, z: columnClearTopZ };
    const straightPreflightClear = !segmentBlockedBetween(columnClearTop, { x: socketPos.x, y: socketPos.y, z: rootTopZ });
    const rootsFitStraightDown = !rootsBlockedAt(socketPos.x, socketPos.y);

    // 1. Straight: the column below the socket is clear and a root fits there.
    //    Nothing to route, and this is the strongest shape there is. The cone
    //    comes first and may walk around the tip, because a cone leaning into
    //    geometry beside it is not a placement; routing below gets its turn
    //    only when no deviation clears.
    const straightCone = resolveConeSocketAndAxis({
        socketPos,
        joints: [],
        tipPos: input.tipPos,
        tipNormal: input.tipNormal,
        tipProfile: input.tipProfile,
        coneAxisHint: standard.coneAxis ?? input.tipNormal,
        coneBlockedAt,
        contactConeBlockedAt,
        segmentBlockedBetween,
    });
    for (const candidate of [straightCone, ...getDeviationCones(straightCone.coneStartPos)]) {
        routerStats.conesTested++;
        if (contactConeBlockedAt(candidate.coneStartPos, candidate.socketPos)) continue;
        if (!coneKeepsContactOnTop(candidate)) continue;
        const columnEnd = { x: candidate.socketPos.x, y: candidate.socketPos.y, z: rootTopZ };
        if (segmentBlockedBetween(
            { x: candidate.socketPos.x, y: candidate.socketPos.y, z: Math.max(rootTopZ + 0.5, candidate.socketPos.z - Math.max(0, input.tipProfile.lengthMm)) },
            columnEnd,
        )) continue;
        if (rootsBlockedAt(candidate.socketPos.x, candidate.socketPos.y)) continue;
        perfMark('router:base');
        const base = resolveBase({
            preferredXY: { x: candidate.socketPos.x, y: candidate.socketPos.y },
            lastSegmentStart: candidate.socketPos,
            rootTopZ,
            spacingMm,
            gridEnabled,
            maxSearchRings: gridEnabled ? GRID_BASE_SEARCH_RINGS : MAX_BASE_SEARCH_RINGS,
            sdf,
            diskHeight,
            coneHeight,
            rootsRadius,
            shaftRadius,
            clearanceMm,
            baseFitsAt: (x, y) => !rootsBlockedAt(x, y),
            segmentBlockedBetween,
        });
        perfMeasure('router:base', 'router:base');
        // "Straight" means the column under the socket, and the grid is allowed to
        // move the base off it. That is not a straight drop any more: the builder
        // draws it as a vertical leg plus a short closing member, and with a low
        // contact that member comes out near-horizontal. A base the grid moved is
        // left to the routing below, which is where a diagonal belongs.
        const baseIsUnderSocket = Boolean(base) && Math.hypot(
            base!.basePos.x - candidate.socketPos.x,
            base!.basePos.y - candidate.socketPos.y,
        ) <= STRAIGHT_BASE_TOLERANCE_MM;
        if (!base || !baseIsUnderSocket) continue;

        const straightChain = [candidate.socketPos, base.rootTopTarget];
        if (gridEnabled && !chainHoldsShapeRule(straightChain, clearanceMm)) {
            return calculateSmartPlacementV3(input, { ...context, ignoreGrid: true });
        }
        publishDebug({
            status: 'straight',
            reason: candidate === straightCone
                ? 'socket column and roots are clear, no routing'
                : 'cone deviated clear of the model, straight drop',
            resolvedSocketPos: candidate.socketPos,
            basePos: base.basePos,
            finalChain: straightChain,
            straightPreflightClear,
            rootsFitStraightDown,
            routerProbes: 0,
        });
        return {
            ...standard,
            socketPos: candidate.socketPos,
            joints: [],
            constructionJoints: [],
            basePos: base.basePos,
            unsnappedBottomPos: candidate.socketPos,
            snappedNodeKey: base.nodeKey,
            coneAxis: candidate.coneAxis,
            error: undefined,
            gridIgnored: ignoredGrid,
        };
    }

    // 2. One diagonal to a column that clears, then straight down. The fan is
    //    ordered so the way off the surface the tip is attached to is tried
    //    first; every direction is tried before giving up.
    const configuredRoutedAngleDeg = Math.max(
        MIN_ALLOWED_ROUTED_ANGLE_DEG,
        90 - settings.grid.minRoutedTrunkAngleDeg,
    );
    const outward = new THREE.Vector3(
        (standard.coneAxis ?? input.tipNormal).x,
        (standard.coneAxis ?? input.tipNormal).y,
        0,
    );
    const jointSearchShared = {
        clearanceMm,
        maxLateralMm,
        leanFromVerticalDeg: TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG,
        minVerticalLegMm: MIN_VERTICAL_LEG_MM,
        baseFitsAt: (x: number, y: number) => !rootsBlockedAt(x, y),
    };
    /**
     * The cone decides which socket the chain starts from: a socket whose cone
     * buries the tip in geometry is not a starting point. So the cone is checked
     * first — it is the cheap test — and the joint search, which is the
     * expensive one, runs once per socket that clears. The walk starts at the
     * socket the cone policy picked and then goes around the tip within the
     * cone's deviation budget, which is what lets a trunk leave a contact that
     * sits in a pocket.
     */
    const socketCandidates = [
        { ...straightCone, deviated: false },
        ...getDeviationCones(straightCone.coneStartPos)
            .map((candidate) => ({ ...candidate, deviated: true })),
    ];
    let refusalReason = 'no cone clears the model at the socket';
    let refusalProbes = 0;
    for (const socketCandidate of socketCandidates) {
        const startSocket = socketCandidate.socketPos;
        routerStats.conesTested++;
        if (contactConeBlockedAt(socketCandidate.coneStartPos, startSocket)) continue;
        if (!coneKeepsContactOnTop(socketCandidate)) continue;

        // Grid mode searches the lattice: the drop has to land on a node, so the
        // node is chosen first and the joint derived from it. Every other mode
        // drops at the first column that clears.
        perfMark('router:joint-search');
        const found = gridEnabled
            ? findGridJoint(sdf, startSocket, rootTopZ, {
                ...jointSearchShared,
                minVerticalLegMm: 0.25,
                spacingMm,
                maxNodeCount: GRID_JOINT_NODE_BUDGET,
                // Keep leaving the way the cone points: the node nearest that
                // direction wins over an equally close node the other way.
                preferredDirection: outward.lengthSq() > 1e-6 ? { x: outward.x, y: outward.y } : null,
            })
            : findEscapeJoint(sdf, startSocket, rootTopZ, {
                ...jointSearchShared,
                stepMm: WALK_STEP_MM,
                directions: buildDirectionFan(
                    outward.lengthSq() > 1e-6 ? { x: outward.x, y: outward.y } : null,
                    DIRECTION_COUNT,
                ),
                native: {
                    roots: {
                        diskHeightMm: diskHeight,
                        coneHeightMm: coneHeight,
                        rootsRadiusMm: rootsRadius,
                        shaftRadiusMm: shaftRadius,
                        safetyMm: ROOTS_DISK_SAFETY_MM,
                        perimeterSamples: ROOTS_DISK_PERIMETER_SAMPLES,
                    },
                },
            });
        perfMeasure('router:joint-search', 'router:joint-search');
        routerStats.jointSearches++;
        routerStats.rootsChecks += found.rootsChecks ?? 0;
        routerStats.rootsSamples += found.rootsSamples ?? 0;
        routerStats.jointProbes += found.probes;
        routerStats.jointOutcomes[found.outcome] = (routerStats.jointOutcomes[found.outcome] ?? 0) + 1;
        if (found.joint) {
            const bucket = Math.min(
                routerStats.foundProbeBuckets.length - 1,
                Math.max(0, Math.floor(Math.log2(Math.max(1, found.probes))) - 6),
            );
            if (found.probes > routerStats.maxFoundProbes) routerStats.maxFoundProbes = found.probes;
            routerStats.foundProbeBuckets[bucket]++;
        }
        if (!found.joint) {
            // The grid could not serve this contact: no node left room for the drop
            // at a lean the shape rule allows. That is the case the grid is dropped
            // for, rather than refused: the contact is reachable, just not on a node.
            if (gridEnabled) {
                return calculateSmartPlacementV3(input, { ...context, ignoreGrid: true });
            }
            refusalReason = `no joint reached a clear column (${found.outcome}, ${found.probes} probes)`;
            refusalProbes = found.probes;
            continue;
        }

        const jointPos: Vec3 = found.joint.joint;
        const jointLeanDeg: number = found.joint.leanFromVerticalDeg;
        const joints: Vec3[] = [jointPos];
        // The cone the chain leaves from: aimed at the joint when that lines the
        // cone up with the shaft, otherwise the socket that cleared.
        const cone = resolveConeSocketAndAxis({
            socketPos: startSocket,
            joints,
            tipPos: input.tipPos,
            tipNormal: input.tipNormal,
            tipProfile: input.tipProfile,
            coneAxisHint: standard.coneAxis ?? input.tipNormal,
            coneBlockedAt,
            contactConeBlockedAt,
            segmentBlockedBetween,
        });
        // A deviated cone moved the socket, so its diagonal is judged against the
        // ceiling the joint search itself used: the joint's own lean was measured
        // from the socket that search started at.
        const diagonalWithinCeiling = (deviated: boolean): boolean => (
            segmentSatisfiesMaxAngleFromVertical(
                cone.socketPos,
                jointPos,
                (deviated ? TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG : jointLeanDeg) + 0.05,
            )
        );
        if (contactConeBlockedAt(cone.coneStartPos, cone.socketPos)) continue;
        if (segmentBlockedBetween(cone.socketPos, jointPos)) continue;
        if (!diagonalWithinCeiling(socketCandidate.deviated)) continue;

        perfMark('router:base');
        const base = resolveBase({
            preferredXY: { x: jointPos.x, y: jointPos.y },
            lastSegmentStart: jointPos,
            rootTopZ,
            spacingMm,
            gridEnabled,
            maxSearchRings: gridEnabled ? GRID_BASE_SEARCH_RINGS : MAX_BASE_SEARCH_RINGS,
            sdf,
            diskHeight,
            coneHeight,
            rootsRadius,
            shaftRadius,
            clearanceMm,
            baseFitsAt: (x, y) => !rootsBlockedAt(x, y),
            segmentBlockedBetween,
        });
        perfMeasure('router:base', 'router:base');
        if (!base) {
            refusalReason = 'no committed base under the joint';
            refusalProbes = found.probes;
            continue;
        }

        // 3. The chain is built from the socket the cone actually ends at, so the
        //    leg angles are checked against the real geometry. The diagonal is the
        //    one segment exempt from the length-aware tightening (its job is to get
        //    out from under the model, and the load-bearing span below it is
        //    vertical), and it is bounded by the lean ceiling instead.
        const verticalLegOk = !segmentBlockedBetween(jointPos, base.rootTopTarget)
            && segmentSatisfiesLengthAwareMaxAngleFromVertical(
                jointPos,
                base.rootTopTarget,
                Math.min(89, configuredRoutedAngleDeg + ROUTED_DETOUR_SLACK_DEG),
                configuredRoutedAngleDeg,
            );
        if (!verticalLegOk) {
            refusalReason = 'rejected chain: vertical leg blocked or too shallow';
            refusalProbes = found.probes;
            continue;
        }

        // Same rule, measured on the whole chain: the leg below the joint can be
        // the span the grid made flat, when the node it snapped to is off the
        // joint's column and the joint is low enough to leave no height for the lean.
        if (gridEnabled
            && !chainHoldsShapeRule([cone.socketPos, jointPos, base.rootTopTarget], clearanceMm)) {
            return calculateSmartPlacementV3(input, { ...context, ignoreGrid: true });
        }

        publishDebug({
            status: 'routed',
            reason: `one ${jointLeanDeg.toFixed(0)}° diagonal `
                + `${found.joint.lateralMm.toFixed(2)}mm out of the socket, then vertical`,
            resolvedSocketPos: cone.socketPos,
            basePos: base.basePos,
            finalChain: [cone.socketPos, jointPos, base.rootTopTarget],
            straightPreflightClear,
            rootsFitStraightDown,
            routerProbes: found.probes,
        });

        return {
            ...standard,
            socketPos: cone.socketPos,
            joints,
            constructionJoints: [],
            basePos: base.basePos,
            unsnappedBottomPos: { x: jointPos.x, y: jointPos.y, z: 0 },
            snappedNodeKey: base.nodeKey,
            coneAxis: cone.coneAxis,
            error: undefined,
            gridIgnored: ignoredGrid,
        };
    }

    // Nothing here can attach this contact: the caller has the cavity fallback
    // for exactly this case.
    publishDebug({
        status: 'blocked',
        reason: refusalReason,
        resolvedSocketPos: standard.socketPos,
        straightPreflightClear,
        rootsFitStraightDown,
        routerProbes: refusalProbes,
    });
    return { ...standard, error: 'COLLISION_WITH_MODEL' };
}
