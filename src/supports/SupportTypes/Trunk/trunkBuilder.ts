/**
 * Trunk Builder
 * 
 * Defines what a trunk is made of and builds the data structure.
 * Used for both preview and placement (same function, no duplication).
 */

import * as THREE from 'three';
import { v4 as uuidv4 } from 'uuid';
import { Vec3, Roots, Trunk, Segment, Joint } from '../../types';
import type { ContactCone, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
import { getContactConeLowestZ, getFinalSocketPosition, getSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import { calculateDiskThickness } from '../../SupportPrimitives/ContactDisk/contactDiskUtils';
// Direct, not through the barrel: the barrel re-exports renderers and their
// React hooks, which a server route cannot import.
import { recomputeContactConeForMovedDisk } from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { getJointDiameter } from '../../constants';
import { getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { getScopedTipConeOverrides, getSettings } from '../../Settings/state';
import {
    buildNativeTrunk,
    type NativeTrunkBuildRequestDto,
    type NativeTrunkBuildResultDto,
} from '../../autoSupport/nativePlacementSession';
import { applySizingOverridesToSettings } from '../../autoSupport/parameterSizing';
import type { SupportData } from '../../rendering/SupportBuilder';
import { calculateStandardPlacement, type TrunkPlacementResult } from '../../PlacementLogic/StandardPlacement';
import { calculateSmartPlacementV3 } from '../../PlacementLogicV3/SmartPlacementV3';
import type { LimitationCode, WarningCode } from '../../types';
import type { SnappedTrunkRouteResult, TrunkRouteResult } from './trunkRouteTypes';
import { gridSnappedXYFromKey } from '../../PlacementLogic/Grid/gridMath';
import { normalizeFirstConstructionJoint, withCentralStraightSupportJoint } from './trunkConstructionJoints';
import { encodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import { perfMark, perfMeasureWithSpike } from '../../PlacementLogic/Pathfinding/pathfindingPerf';

const JOINT_CHAIN_Z_EPSILON = 0.0001;
const BUILD_PLATE_Z_EPSILON_MM = 1e-6;

function getAscendingJointPenalty(joints: Vec3[], lowerBoundZ: number, upperBoundZ: number): number {
    let penalty = 0;
    let previousZ = lowerBoundZ;

    for (const joint of joints) {
        if (joint.z <= previousZ + JOINT_CHAIN_Z_EPSILON) {
            penalty += (previousZ + JOINT_CHAIN_Z_EPSILON) - joint.z + 1;
        }
        if (joint.z >= upperBoundZ - JOINT_CHAIN_Z_EPSILON) {
            penalty += joint.z - (upperBoundZ - JOINT_CHAIN_Z_EPSILON) + 1;
        }
        previousZ = Math.max(previousZ, joint.z);
    }

    return penalty;
}

function orientJointsBaseToSocket(joints: Vec3[], lowerBoundZ: number, upperBoundZ: number): Vec3[] {
    if (joints.length < 2) {
        return [...joints];
    }

    const forward = [...joints];
    const reversed = [...joints].reverse();
    const forwardPenalty = getAscendingJointPenalty(forward, lowerBoundZ, upperBoundZ);
    const reversedPenalty = getAscendingJointPenalty(reversed, lowerBoundZ, upperBoundZ);

    return reversedPenalty < forwardPenalty ? reversed : forward;
}

function filterStrictlyAscendingJoints(joints: Vec3[], lowerBoundZ: number, upperBoundZ: number): Vec3[] {
    const result: Vec3[] = [];
    let previousZ = lowerBoundZ;

    for (const joint of joints) {
        if (joint.z <= previousZ + JOINT_CHAIN_Z_EPSILON) {
            continue;
        }
        if (joint.z >= upperBoundZ - JOINT_CHAIN_Z_EPSILON) {
            continue;
        }

        result.push(joint);
        previousZ = joint.z;
    }

    return result;
}

function normalizeTrunkJointChain(args: {
    rootTopZ: number;
    socketPos: Vec3;
    routeJoints: Vec3[];
    constructionJoints: Vec3[];
}): { routeJoints: Vec3[]; constructionJoints: Vec3[] } {
    const { rootTopZ, socketPos } = args;
    const orientedConstruction = orientJointsBaseToSocket(args.constructionJoints, rootTopZ, socketPos.z);
    const normalizedConstruction = filterStrictlyAscendingJoints(orientedConstruction, rootTopZ, socketPos.z);

    const routeLowerBoundZ = normalizedConstruction[normalizedConstruction.length - 1]?.z ?? rootTopZ;
    const orientedRoute = orientJointsBaseToSocket(args.routeJoints, routeLowerBoundZ, socketPos.z);
    const normalizedRoute = filterStrictlyAscendingJoints(orientedRoute, routeLowerBoundZ, socketPos.z);

    return {
        constructionJoints: normalizedConstruction,
        routeJoints: normalizedRoute,
    };
}

/** The rendered cone start: the contact point plus the disk standoff. */
function renderedConeStart(cone: ContactCone): Vec3 {
    const normal = cone.surfaceNormal ?? cone.normal;
    const thickness = cone.diskLengthOverride ?? (
        cone.profile.type === 'disk'
            ? calculateDiskThickness(normal, cone.normal, cone.profile)
            : 0
    );
    return {
        x: cone.pos.x + normal.x * thickness,
        y: cone.pos.y + normal.y * thickness,
        z: cone.pos.z + normal.z * thickness,
    };
}

/**
 * True when any shaft segment of the built trunk enters the model. The router
 * clears the column against the coarse collision grid, and a segment that
 * threads a thin wall between its cells still renders through the part.
 * Samples stop `skipFromSocketMm` below the socket: the contact cone owns that
 * zone, and it is touching the model by design.
 */
function trunkSegmentsEnterModel(
    segments: readonly Segment[],
    rootTop: Vec3,
    mesh: THREE.Mesh,
    skipFromSocketMm: number,
    shaftRadiusMm: number,
): boolean {
    const sdf = getOrCreateSDFCache(mesh);
    const STEP_MM = 0.4;
    let next = rootTop;
    const tip = segments[segments.length - 1]?.topJoint?.pos;
    for (const seg of segments) {
        const start = seg.bottomJoint?.pos ?? next;
        const end = seg.topJoint?.pos;
        if (!end) break;
        const len = Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
        const steps = Math.max(1, Math.ceil(len / STEP_MM));
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const x = start.x + (end.x - start.x) * t;
            const y = start.y + (end.y - start.y) * t;
            const z = start.z + (end.z - start.z) * t;
            if (tip && skipFromSocketMm > 0 && Math.hypot(x - tip.x, y - tip.y, z - tip.z) < skipFromSocketMm) continue;
            if (sdf.exactSignedDistanceAt(x, y, z, 2.0) < shaftRadiusMm) return true;
        }
        next = end;
    }
    return false;
}

/**
 * Exact cone-body check after the builder applies sizing overrides.
 *
 * The routing gate sees the unsized tip profile; this is the cone that actually
 * renders. Skip the tip/disk region, where the cone is meant to meet the model,
 * and reject only a body that intersects the mesh.
 */
function sizedConeClipsModel(
    cone: ContactCone,
    mesh: THREE.Mesh | undefined,
): boolean {
    if (!mesh) return false;
    const start = renderedConeStart(cone);
    const socket = getFinalSocketPosition(cone);
    const dx = socket.x - start.x;
    const dy = socket.y - start.y;
    const dz = socket.z - start.z;
    const length = Math.hypot(dx, dy, dz);
    if (length < 1e-6) return false;
    const contactR = cone.profile.contactDiameterMm / 2;
    const bodyR = cone.profile.bodyDiameterMm / 2;
    // The disk owns the first millimetre: it is the surface the tip lands on.
    const skipMm = Math.max(0.9, contactR + 0.3);
    if (skipMm >= length) return false;
    // Exact samples, not the collision grid: a cone that sinks millimetres into
    // the part reads as clear in a 0.5 mm cell wherever the cell straddles the
    // wall it is cutting through.
    const sdf = getOrCreateSDFCache(mesh);
    const STEP_MM = 0.4;
    const steps = Math.max(1, Math.ceil((length - skipMm) / STEP_MM));
    for (let i = 0; i <= steps; i++) {
        const along = skipMm + ((length - skipMm) * i) / steps;
        const t = along / length;
        const radius = contactR + (bodyR - contactR) * t;
        const d = sdf.exactSignedDistanceAt(
            start.x + dx * t,
            start.y + dy * t,
            start.z + dz * t,
            2.0,
        );
        if (d < radius * 0.85) return true;
    }
    return false;
}

export function buildTipProfile(
    settings: ReturnType<typeof getSettings>,
    overrides: TrunkBuildInput['overrides'],
): SupportTipProfile {
    return {
        type: 'disk',
        contactDiameterMm: overrides?.tipContactDiameterMm ?? settings.tip.contactDiameterMm,
        bodyDiameterMm: overrides?.tipBodyDiameterMm ?? settings.tip.bodyDiameterMm,
        lengthMm: overrides?.tipLengthMm ?? settings.tip.lengthMm,
        penetrationMm: overrides?.tipPenetrationMm ?? settings.tip.penetrationMm,
        diskThicknessMm: settings.tip.diskThicknessMm ?? 0.1,
        maxStandoffMm: settings.tip.maxStandoffMm ?? 1.5,
        standoffAngleThreshold: settings.tip.standoffAngleThreshold ?? (Math.PI / 4),
    };
}
export interface TrunkBuildInput {
    tipPos: Vec3;
    tipNormal: Vec3;
    modelId: string;
    mesh?: THREE.Mesh;
    /** When true, uses a fast first-pass preview search and then parity-checks
     *  collision outcomes against click-time tolerances before surfacing errors. */
    isPreview?: boolean;
    overrides?: {
        rootsDiameterMm?: number;
        rootsDiskHeightMm?: number;
        rootsConeHeightMm?: number;
        shaftDiameterMm?: number;
        tipContactDiameterMm?: number;
        tipBodyDiameterMm?: number;
        tipLengthMm?: number;
        tipPenetrationMm?: number;
        tipDiskLengthOverrideMm?: number;
    };
    /** Small islands (voxel/minima <5mm² or z<15) bypass SDF — true straight, no central joint */
    isSmallIsland?: boolean;
    /**
     * Build as if grid mode were off: the base is routed to wherever the model
     * allows instead of snapping to a lattice node. The auto run's fallback for a
     * candidate the grid could not serve uses this, so the rescued support is an
     * ordinary free-standing pillar rather than a node placement that failed its
     * own gates.
     */
    ignoreGrid?: boolean;
}
export interface TrunkBuildResult {
    root: Roots;
    trunk: Trunk;
    // For SupportBuilder (generic format)
    supportData: SupportData;
    route: TrunkRouteResult | SnappedTrunkRouteResult;
    error?: LimitationCode;
    warning?: WarningCode;
    /** True if the pathfinder stagnated (trapped in a cavity). */
    stagnated?: boolean;
    /** True if V2 exhausted its expansion budget without reaching the goal. */
    exhaustedBudget?: boolean;
}

/**
 * Build trunk data from a tip position and normal.
 * 
 * A trunk consists of:
 * - Roots (disk + cone + sphere at base)
 * - Route-driven shaft segments and joints
 * - ContactCone at the tip
 */
function nativeTrunkResult(
    input: TrunkBuildInput,
    placement?: TrunkPlacementResult,
): TrunkBuildResult | null {
    const mesh = input.mesh;
    if (!mesh) return null;
    const settings = getSettings();
    const overrides = input.overrides;
    const tipProfile = buildTipProfile(settings, overrides);
    const diskHeight = overrides?.rootsDiskHeightMm ?? settings.roots.diskHeightMm;
    const coneHeight = overrides?.rootsConeHeightMm ?? settings.roots.coneHeightMm;
    const rootsDiameter = overrides?.rootsDiameterMm ?? settings.roots.diameterMm;
    const rawShaft = overrides?.shaftDiameterMm ?? settings.shaft.diameterMm;
    const scoped = getScopedTipConeOverrides();
    const route: NativeTrunkBuildRequestDto['route'] = {
        tipPos: input.tipPos,
        tipNormal: input.tipNormal,
        tipProfile,
        rootsTopZ: diskHeight + coneHeight,
        shaftDiameterMm: settings.shaft.diameterMm,
        rootsDiameterMm: settings.roots.diameterMm,
        diskHeightMm: settings.roots.diskHeightMm,
        coneHeightMm: settings.roots.coneHeightMm,
        gridEnabled: Boolean(settings.grid.enabled),
        gridSpacingMm: settings.grid.spacingMm,
        minRoutedTrunkAngleDeg: settings.grid.minRoutedTrunkAngleDeg,
        coneAngleMode: settings.tip.coneAngleMode ?? 'normal',
        adaptiveConeAngleOffsetDeg: settings.tip.adaptiveConeAngleOffsetDeg ?? 30,
        ignoreGrid: Boolean(input.ignoreGrid),
        ...(scoped?.maxConeAxisDeviationDeg !== undefined
            ? { scopedMaxConeAxisDeviationDeg: scoped.maxConeAxisDeviationDeg }
            : {}),
        ...(scoped?.minAllowedSurfaceAngleFromUpDeg !== undefined
            ? { scopedMinAllowedSurfaceAngleFromUpDeg: scoped.minAllowedSurfaceAngleFromUpDeg }
            : {}),
    };
    const placementDto = placement ? {
        basePos: placement.basePos,
        socketPos: placement.socketPos,
        ...(placement.unsnappedBottomPos ? { unsnappedBottomPos: placement.unsnappedBottomPos } : {}),
        snappedNodeKey: placement.snappedNodeKey ?? null,
        joints: placement.joints ?? [],
        constructionJoints: placement.constructionJoints ?? [],
        ...(placement.error !== undefined ? { error: placement.error } : {}),
        ...(placement.warning !== undefined ? { warning: placement.warning } : {}),
        ...(placement.angle !== undefined ? { angle: placement.angle } : {}),
        ...(placement.coneAxis !== undefined ? { coneAxis: placement.coneAxis } : {}),
        gridIgnored: Boolean(placement.gridIgnored),
        probes: 0,
        rootsChecks: 0,
        rootsSamples: 0,
    } : undefined;
    const request: NativeTrunkBuildRequestDto = {
        modelId: input.modelId,
        tipPos: input.tipPos,
        tipNormal: input.tipNormal,
        tipProfile,
        ...(placementDto ? { placement: placementDto } : {}),
        route,
        shaftDiameterMm: rawShaft,
        rootsDiameterMm: rootsDiameter,
        diskHeightMm: diskHeight,
        coneHeightMm: coneHeight,
        ...(overrides?.tipDiskLengthOverrideMm !== undefined
            ? { tipDiskLengthOverrideMm: overrides.tipDiskLengthOverrideMm }
            : {}),
        isSmallIsland: Boolean(input.isSmallIsland),
        edgeSafeguards: Boolean(!overrides),
        gridEnabled: Boolean(settings.grid.enabled),
        settingsCodeHex: encodeSupportSettingsHex(applySizingOverridesToSettings(settings, overrides)),
    };
    const built: NativeTrunkBuildResultDto | null = buildNativeTrunk(mesh, request);
    if (!built) return null;
    const root = built.root as unknown as Roots;
    const trunk = built.trunk as unknown as Trunk;
    const routeResult = built.route as unknown as TrunkRouteResult | SnappedTrunkRouteResult;
    const error = built.error as LimitationCode | undefined;
    const warning = built.warning as WarningCode | undefined;
    const supportData: SupportData = {
        id: trunk.id,
        roots: root,
        segments: trunk.segments,
        contactCone: trunk.contactCone,
        error,
        warning,
        angle: built.route.angle,
    };
    return {
        root,
        trunk,
        supportData,
        route: routeResult,
        error,
        warning,
        stagnated: Boolean(built.stagnated),
        exhaustedBudget: Boolean(built.exhaustedBudget),
    };
}

export function buildTrunkData(input: TrunkBuildInput): TrunkBuildResult {
    const { tipPos, tipNormal, modelId, mesh, overrides, isPreview } = input;

    // Read current settings
    const settings = getSettings();
    const tipProfile = buildTipProfile(settings, overrides);
    const diskHeight = overrides?.rootsDiskHeightMm ?? settings.roots.diskHeightMm;
    const coneHeight = overrides?.rootsConeHeightMm ?? settings.roots.coneHeightMm;

    // Roots dimensions
    const rootsTopZ = diskHeight + coneHeight; // Where the Roots sphere center is

    // Calculate Placement
    // If mesh is provided, use SmartPlacement (which handles collision).
    // Otherwise fallback to StandardPlacement.
    const placementInput = {
        tipPos,
        tipNormal,
        tipProfile,
        rootsTopZ,
        isSmallIsland: input.isSmallIsland,
    };

    let placement: TrunkPlacementResult;
    // Small islands keep the construction-joint bypass below, but they no
    // longer bypass the pathfinder: an elevated small feature (a jaw overhang
    // above the chest) dropped as a straight pillar either pierces the model
    // or clears so tightly that the post-thickening cull kills it (#591
    // follow-up: Puck jaw/mouth lost all supports this way).
    if (mesh) {
        // V3 router (SDF-backed, bounded).
        // Both preview and click use FULL collision checks to ensure consistent safety.
        // One deterministic search, every time. Hover and click run the same
        // code on the same inputs, so a preview cannot promise a route the click
        // then refuses. V3 costs a few dozen SDF probes (measured ~0.04mm warm),
        // which is not worth a cache that can only make the two paths disagree.
        perfMark('trunk:v3-placement');
        placement = calculateSmartPlacementV3(
            { ...placementInput, mesh, modelId, isPreview },
            input.ignoreGrid ? { ignoreGrid: true } : undefined,
        );
        perfMeasureWithSpike('trunk:v3-placement', 'trunk:v3-placement');
    } else {
        placement = calculateStandardPlacement(placementInput);
    }

    perfMark('trunk:build-from-placement');
    const built = buildTrunkDataFromPlacement(input, placement);
    perfMeasureWithSpike('trunk:build-from-placement', 'trunk:build-from-placement');
    return built;
}

export function buildTrunkDataFromPlacement(input: TrunkBuildInput, placement: TrunkPlacementResult): TrunkBuildResult {
    const nativeResult = nativeTrunkResult(input, placement);
    if (nativeResult) return nativeResult;
    const { tipPos, tipNormal, modelId, overrides, mesh } = input;
    const settings = getSettings();
    // Hex must describe the geometry actually built — tier overrides applied
    // (auto supports) — or Support Studio loads the global parameters instead
    // of the support's own.
    const settingsCodeHex = encodeSupportSettingsHex(applySizingOverridesToSettings(settings, overrides));
    const tipProfile = buildTipProfile(settings, overrides);
    const tipDiskLengthOverrideMm = overrides?.tipDiskLengthOverrideMm;
    const rawShaftDiameter = overrides?.shaftDiameterMm ?? settings.shaft.diameterMm;
    const shaftDiameter = Math.max(tipProfile.contactDiameterMm, rawShaftDiameter);
    const rootsDiameter = overrides?.rootsDiameterMm ?? settings.roots.diameterMm;
    const diskHeight = overrides?.rootsDiskHeightMm ?? settings.roots.diskHeightMm;
    const coneHeight = overrides?.rootsConeHeightMm ?? settings.roots.coneHeightMm;
    const effectiveConeAxis = placement.coneAxis ?? tipNormal;
    const diskThickness = tipProfile.type === 'disk'
        ? (tipDiskLengthOverrideMm ?? calculateDiskThickness(tipNormal, effectiveConeAxis, tipProfile))
        : 0;

    const coneStartPos = {
        x: tipPos.x + tipNormal.x * diskThickness,
        y: tipPos.y + tipNormal.y * diskThickness,
        z: tipPos.z + tipNormal.z * diskThickness,
    };

    const liveSocketPos = getSocketPosition(coneStartPos, effectiveConeAxis, tipProfile);
    const solverSocketPos = placement.socketPos ?? liveSocketPos;
    const solverSocketDeltaSq =
        (solverSocketPos.x - liveSocketPos.x) ** 2
        + (solverSocketPos.y - liveSocketPos.y) ** 2
        + (solverSocketPos.z - liveSocketPos.z) ** 2;

    // When the solver shifted the socket (cone-clear seed, A* routing), the
    // actual cone axis is the direction from coneStartPos to solverSocketPos —
    // NOT the surface-normal-derived axis.  Use the actual geometric direction
    // so the cone renderer orients the cone body to match the real geometry.
    let actualConeAxis = effectiveConeAxis;
    if (solverSocketDeltaSq > 0.000001) {
        const deltaX = solverSocketPos.x - coneStartPos.x;
        const deltaY = solverSocketPos.y - coneStartPos.y;
        const deltaZ = solverSocketPos.z - coneStartPos.z;
        const deltaLen = Math.sqrt(deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ);
        if (deltaLen > 0.001) {
            actualConeAxis = {
                x: deltaX / deltaLen,
                y: deltaY / deltaLen,
                z: deltaZ / deltaLen,
            };
        }
    }

    const contactConeTemplate: ContactCone = recomputeContactConeForMovedDisk(
        {
            id: '__solver-authored-socket__',
            pos: tipPos,
            normal: actualConeAxis,
            surfaceNormal: tipNormal,
            diskLengthOverride: tipDiskLengthOverrideMm,
            profile: tipProfile,
        },
        tipPos,
        tipNormal,
        solverSocketPos,
        mesh,
        // Manual placement (no auto tier overrides) gets the Pen-A1 safeguards;
        // auto placement applies its own per-run edgeSafeguards setting.
        { edgeSafeguards: Boolean(mesh && !overrides) },
    );
    const resolvedSocketPos = getFinalSocketPosition(contactConeTemplate);
    const jointDiameter = getJointDiameter(shaftDiameter);
    const lowestContactZ = Math.min(
        getContactConeLowestZ(contactConeTemplate),
        resolvedSocketPos.z - jointDiameter / 2,
    );
    const buildError = placement.error
        ?? (lowestContactZ < -BUILD_PLATE_Z_EPSILON_MM ? 'OUT_OF_BOUNDS' : undefined);
    const rootsTopZ = diskHeight + coneHeight;
    const authoredRouteJoints = placement.joints ? [...placement.joints] : [];
    const authoredConstructionJoints = placement.constructionJoints ? [...placement.constructionJoints] : [];
    const normalizedAuthoredChains = normalizeTrunkJointChain({
        rootTopZ: rootsTopZ,
        socketPos: resolvedSocketPos,
        routeJoints: authoredRouteJoints,
        constructionJoints: authoredConstructionJoints,
    });
    const routeJoints = normalizedAuthoredChains.routeJoints;
    const isStraightSupport = routeJoints.length === 0;
    // Small islands: no central joint at all — true straight 1 segment even if grid offset 1mm is slanted slightly
    const initialConstructionJoints = input.isSmallIsland ? [] : normalizedAuthoredChains.constructionJoints;
    const fallbackConstructionJoints = isStraightSupport && !input.isSmallIsland
        ? withCentralStraightSupportJoint({
            basePos: placement.basePos,
            rootTopZ: rootsTopZ,
            socketPos: resolvedSocketPos,
        })
        : initialConstructionJoints;
    const normalizedConstructionJoints = normalizeFirstConstructionJoint({
        basePos: placement.basePos,
        rootTopZ: rootsTopZ,
        socketPos: resolvedSocketPos,
        routeJoints,
        constructionJoints: initialConstructionJoints.length > 0
            ? initialConstructionJoints
            : fallbackConstructionJoints,
    });
    const normalizedJointChains = normalizeTrunkJointChain({
        rootTopZ: rootsTopZ,
        socketPos: resolvedSocketPos,
        routeJoints,
        constructionJoints: normalizedConstructionJoints,
    });
    const finalRouteJoints = normalizedJointChains.routeJoints;
    const finalConstructionJoints = normalizedJointChains.constructionJoints;
    const finalIsStraightSupport = finalRouteJoints.length === 0;

    const routeBase: TrunkRouteResult = {
        kind: finalIsStraightSupport ? 'straight' : 'routed',
        basePos: placement.basePos,
        socketPos: resolvedSocketPos,
        unsnappedBottomPos: placement.unsnappedBottomPos ?? placement.basePos,
        joints: finalRouteJoints,
        constructionJoints: finalConstructionJoints,
        validity: buildError ? 'hard_invalid' : 'valid',
        error: buildError,
        warning: placement.warning,
        angle: placement.angle,
        coneAxis: effectiveConeAxis,
        gridIgnored: placement.gridIgnored,
    };
    const route: TrunkRouteResult | SnappedTrunkRouteResult = placement.snappedNodeKey
        ? {
            ...routeBase,
            snappedNodeKey: placement.snappedNodeKey,
            snappedRootPos: settings.grid.enabled
                ? {
                    ...gridSnappedXYFromKey(placement.snappedNodeKey, settings.grid.spacingMm),
                    z: routeBase.basePos.z,
                }
                : routeBase.basePos,
            snappedValidity: buildError
                ? 'hard_invalid'
                : routeBase.unsnappedBottomPos.x === routeBase.basePos.x && routeBase.unsnappedBottomPos.y === routeBase.basePos.y
                    ? 'valid'
                    : 'invalid_assisted',
            validity: buildError
                ? 'hard_invalid'
                : routeBase.unsnappedBottomPos.x === routeBase.basePos.x && routeBase.unsnappedBottomPos.y === routeBase.basePos.y
                    ? 'valid'
                    : 'route_invalid',
        }
        : routeBase;

    const { basePos, socketPos, joints, constructionJoints, error, warning, angle } = route;
    const routeJointPositions: Vec3[] = [...joints];
    const constructionJointPositions: Vec3[] = [...constructionJoints];
    const jointPositions: Vec3[] = [...constructionJointPositions, ...routeJointPositions];

    // Generate IDs
    const rootId = uuidv4();
    const trunkId = uuidv4();
    const contactConeId = uuidv4();
    // NEW: Generate a dedicated ID for the socket joint to ensure it is distinct from the knee.
    const socketJointId = uuidv4();

    // Build Joints and Segments
    // We need N joints and N+1 segments.
    // Strategy:
    // 1. Create Joint entities.
    // 2. Create Top Segment (connects to ContactCone, no topJoint).
    // 3. Create descending segments (each connects to the joint above it).

    const createdJoints: Joint[] = [];
    const createdSegments: Segment[] = [];

    // 1. Create Joints
    jointPositions.forEach(pos => {
        createdJoints.push({
            id: uuidv4(),
            pos,
            diameter: jointDiameter
        });
    });

    // NEW: Calculate Socket Joint Position and Create it
    const socketJoint: Joint = {
        id: socketJointId,
        pos: socketPos,
        diameter: jointDiameter
    };

    // 2. Create Segments
    if (finalIsStraightSupport && createdJoints.length === 1) {
        createdSegments.push({
            id: uuidv4(),
            diameter: shaftDiameter,
            topJoint: createdJoints[0]
        });
        createdSegments.push({
            id: uuidv4(),
            diameter: shaftDiameter,
            bottomJoint: createdJoints[0],
            topJoint: socketJoint
        });
    } else {
        createdJoints.forEach((joint, index) => {
            createdSegments.push({
                id: uuidv4(),
                diameter: shaftDiameter,
                bottomJoint: index > 0 ? createdJoints[index - 1] : undefined,
                topJoint: joint
            });
        });

        createdSegments.push({
            id: uuidv4(),
            diameter: shaftDiameter,
            bottomJoint: createdJoints.length > 0 ? createdJoints[createdJoints.length - 1] : undefined,
            topJoint: socketJoint
        });
    }

    // Build Root
    const root: Roots = {
        id: rootId,
        modelId: modelId, // Link to model
        transform: {
            pos: basePos,
            rot: { x: 0, y: 0, z: 0, w: 1 }
        },
        diameter: rootsDiameter,
        diskHeight: diskHeight,
        coneHeight: coneHeight
    };

    // Build ContactCone
    const contactCone: ContactCone = {
        ...contactConeTemplate,
        id: contactConeId,
        socketJointId: socketJointId,
    };

    const rootTopPos = {
        x: basePos.x,
        y: basePos.y,
        z: basePos.z + diskHeight + coneHeight,
    };
    const finalError: LimitationCode | undefined = error
        ?? (sizedConeClipsModel(contactCone, input.mesh)
            ? 'COLLISION_WITH_MODEL'
            : input.mesh && trunkSegmentsEnterModel(createdSegments, rootTopPos, input.mesh, 0.2, shaftDiameter * 0.5)
                ? 'COLLISION_WITH_MODEL'
                : undefined);

    // Build Trunk
    const trunk: Trunk = {
        id: trunkId,
        typeId: 'trunk',
        modelId: modelId, // Link to model
        settingsCodeHex,
        rootId: rootId,
        baseDiameterMm: shaftDiameter,
        segments: createdSegments,
        contactCone: contactCone
    };

    // Build generic SupportData for SupportBuilder
    const supportData: SupportData = {
        id: trunkId,
        roots: root,
        segments: createdSegments,
        contactCone: contactCone,
        error: finalError,
        warning: warning,
        angle: angle // Required for gradient color
    };

    return { root, trunk, supportData, route, error: finalError, warning, stagnated: placement.stagnated, exhaustedBudget: placement.exhaustedBudget };
}
