import type * as THREE from 'three';

import { registerContactOverride, type PlacedSupport } from '../../supportTypeRegistry';
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone';
import { getOrCreateSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import type { SDFCache } from '../../PlacementLogic/Pathfinding/SDFCache';
import { buildStumpData, type StumpBuildResult } from './stumpBuilder';
import { clampConeAxisDeviationFromSurfaceNormal, resolveConeAxisPolicy } from '../../PlacementLogic/ConeAxisPolicy';
import { gridNodeKeyFromXY, snapToGridIndex } from '../../PlacementLogic/Grid/gridMath';
import { getRaftSettingsForModel } from '../../Rafts/Crenelated/RaftState';
import { getSettings } from '../../Settings/state';
import { crossesCavityBoundary } from '../../interiorSupportGeometry';
import type { Stump, Vec3 } from '../../types';

/** How close to the model a stump's body may come, in mm. */
const STUMP_COLLISION_SAFETY_MM = 0.05;
/** Length of the cone's tip region skipped when sampling, in mm. */
const STUMP_TIP_SKIP_MM = 0.35;
/** Samples along a body axis, and directions around it. */
const STUMP_BODY_SAMPLES = 5;
const STUMP_BODY_DIRECTIONS = 4;

/**
 * Does a tapered body between two world points reach the model?
 *
 * The body's *surface* is sampled, not its axis: a cone standing under a flat
 * ceiling is tangent there, and comparing an axis sample's distance against the
 * local radius reads that tangency as an intersection (the two are equal at the
 * widening rate a short cone has). Points on the surface, measured against the
 * face they actually sit on, answer the real question. `skipMm` steps past the
 * body's own attachment region — the contact disk is *on* the model.
 *
 * Distances come from the exact signed field rather than the quantized grid march
 * every shaft uses: the stump's margins are finer than the grid's cell-centre
 * substitution error (~0.25 mm at the 0.5 mm cell), which would flag bodies on
 * geometry they clear.
 */
function bodyReachesModel(
    sdf: SDFCache,
    from: Vec3,
    to: Vec3,
    fromRadius: number,
    toRadius: number,
    skipMm: number,
): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const length = Math.hypot(dx, dy, dz);
    if (length <= 1e-6) {
        return sdf.exactSignedDistanceAt(to.x, to.y, to.z) < Math.max(fromRadius, toRadius) + STUMP_COLLISION_SAFETY_MM;
    }

    // Two axes perpendicular to the body's own, for sampling around it.
    const ax = dx / length;
    const ay = dy / length;
    const az = dz / length;
    const helper = Math.abs(az) > 0.9
        ? { x: 1, y: 0, z: 0 }
        : { x: 0, y: 0, z: 1 };
    const side1 = {
        x: ay * helper.z - az * helper.y,
        y: az * helper.x - ax * helper.z,
        z: ax * helper.y - ay * helper.x,
    };
    const side1Length = Math.hypot(side1.x, side1.y, side1.z) || 1;
    side1.x /= side1Length; side1.y /= side1Length; side1.z /= side1Length;
    const side2 = {
        x: ay * side1.z - az * side1.y,
        y: az * side1.x - ax * side1.z,
        z: ax * side1.y - ay * side1.x,
    };

    const first = Math.min(1, skipMm / length);
    const span = 1 - first;
    const steps = Math.max(1, Math.min(STUMP_BODY_SAMPLES, Math.ceil((span * length) / 0.4) + 1));

    for (let i = 0; i <= steps; i += 1) {
        const t = first + (span * i) / steps;
        const radius = fromRadius + (toRadius - fromRadius) * t;
        const cx = from.x + dx * t;
        const cy = from.y + dy * t;
        const cz = from.z + dz * t;

        // Both ends of each direction: a cone under a ceiling is caught by its
        // upper side, one beside a wall by the side that faces it.
        for (let d = 0; d < STUMP_BODY_DIRECTIONS; d += 1) {
            const angle = (d / STUMP_BODY_DIRECTIONS) * Math.PI;
            const ux = side1.x * Math.cos(angle) + side2.x * Math.sin(angle);
            const uy = side1.y * Math.cos(angle) + side2.y * Math.sin(angle);
            const uz = side1.z * Math.cos(angle) + side2.z * Math.sin(angle);
            for (const sign of [1, -1]) {
                const px = cx + ux * radius * sign;
                const py = cy + uy * radius * sign;
                const pz = cz + uz * radius * sign;
                if (sdf.exactSignedDistanceAt(px, py, pz) < STUMP_COLLISION_SAFETY_MM) return true;
            }
        }
    }

    return false;
}

/** Does the joint ball at the socket reach the model? */
function jointReachesModel(sdf: SDFCache, socket: Vec3, radius: number): boolean {
    const margin = radius + STUMP_COLLISION_SAFETY_MM;
    if (sdf.exactSignedDistanceAt(socket.x, socket.y, socket.z) < margin) return true;

    for (const axis of [{ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }]) {
        for (const sign of [1, -1]) {
            const px = socket.x + axis.x * radius * sign;
            const py = socket.y + axis.y * radius * sign;
            const pz = socket.z + axis.z * radius * sign;
            if (sdf.exactSignedDistanceAt(px, py, pz) < STUMP_COLLISION_SAFETY_MM) return true;
        }
    }

    return false;
}

/**
 * Whether a built stump's body runs into the model.
 *
 * A stump is the one support that stands where the model is close to the plate,
 * and its socket end — the joint ball plus the cone's wide end — sits a fixed
 * millimetre above the plate. On an underside that clears the contact, that wide
 * end can still be inside the part, and the rendered stump then reads as a blob
 * with the surface cutting through it. The grid's own collision gate never sees a
 * stump: a type with its own contact override returns before the trunk checks, so
 * the check has to live here.
 *
 * The root column is checked from the plate to the joint rather than assumed
 * clear: a model on the plate can overhang the root's own column, and a root
 * printed inside the part is as wrong as a cone through it.
 */
function stumpModelCollision(stump: Stump, mesh: THREE.Mesh | undefined): 'COLLISION_WITH_MODEL' | null {
    if (!mesh) return null;

    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();

    const contact = stump.contactCone.pos;
    const coneSocket = stump.segments.length > 0
        ? getFinalSocketPosition(stump.contactCone)
        : stump.joint.pos;

    const coneReaches = bodyReachesModel(
        sdf,
        contact,
        coneSocket,
        Math.max(0.001, (stump.contactCone.profile.contactDiameterMm ?? 0.4) / 2),
        Math.max(0.001, (stump.contactCone.profile.bodyDiameterMm ?? 1.4) / 2),
        STUMP_TIP_SKIP_MM,
    );
    if (coneReaches) return 'COLLISION_WITH_MODEL';

    if (stump.segments.length > 0) {
        let segStart = stump.joint.pos;
        for (const seg of stump.segments) {
            if (seg.bottomJoint) {
                if (jointReachesModel(sdf, seg.bottomJoint.pos, Math.max(0.001, (seg.bottomJoint.diameter ?? 0) / 2))) {
                    return 'COLLISION_WITH_MODEL';
                }
                segStart = seg.bottomJoint.pos;
            }
            const segEnd = seg.topJoint?.pos ?? coneSocket;
            const segRadius = Math.max(0.001, (seg.diameter ?? 0.8) / 2);
            if (bodyReachesModel(sdf, segStart, segEnd, segRadius, segRadius, 0)) {
                return 'COLLISION_WITH_MODEL';
            }
            if (seg.topJoint && jointReachesModel(sdf, seg.topJoint.pos, Math.max(0.001, (seg.topJoint.diameter ?? 0) / 2))) {
                return 'COLLISION_WITH_MODEL';
            }
            segStart = segEnd;
        }
    }

    if (jointReachesModel(sdf, stump.joint.pos, Math.max(0.001, (stump.joint.diameter ?? 0) / 2))) {
        return 'COLLISION_WITH_MODEL';
    }

    const foot: Vec3 = { x: stump.rootPos.x, y: stump.rootPos.y, z: 0 };
    const rootReaches = bodyReachesModel(
        sdf,
        foot,
        stump.joint.pos,
        Math.max(0.001, (stump.rootBaseDiameter ?? 0) / 2),
        Math.max(0.001, (stump.rootTopDiameter ?? 0) / 2),
        0,
    );
    return rootReaches ? 'COLLISION_WITH_MODEL' : null;
}

/**
 * The stump's build, overriding auto-placement's default for its band.
 *
 * Auto-placement stands a trunk on a contact by default. A stump claims the
 * near-plate band through the `tipHeight` rule on its descriptor and puts a stub
 * there instead. Registered here, so the grid engine builds whatever a contact's
 * type declares without importing this module.
 */
registerContactOverride('stump', (request) => {
    const mesh = request.mesh as THREE.Mesh | undefined;
    const overrides = request.overrides;
    const validateBuiltStump = (built: StumpBuildResult): 'STUMP_BELOW_ROOT' | 'COLLISION_WITH_MODEL' | null => {
        const { stump } = built;
        const jointZ = stump.joint.pos.z;
        const segmentJointZs = stump.segments
            .flatMap((s) => [s.bottomJoint?.pos.z, s.topJoint?.pos.z])
            .filter((z): z is number => z !== undefined);
        const lowestShaftZ = Math.min(
            stump.contactCone.pos.z,
            getFinalSocketPosition(stump.contactCone).z,
            ...segmentJointZs,
        );
        if (lowestShaftZ < jointZ - 1e-3) {
            return 'STUMP_BELOW_ROOT';
        }
        const collision = stumpModelCollision(stump, mesh);
        if (collision) {
            return collision;
        }
        if (request.cavity) {
            const paths: Array<{ start: Vec3; end: Vec3 }> = [
                { start: stump.rootPos, end: stump.joint.pos },
            ];
            let prev = stump.joint.pos;
            for (const seg of stump.segments) {
                const start = seg.bottomJoint?.pos ?? prev;
                const end = seg.topJoint?.pos ?? getFinalSocketPosition(stump.contactCone);
                paths.push({ start, end });
                prev = end;
            }
            paths.push({ start: prev, end: stump.contactCone.pos });
            if (crossesCavityBoundary(paths, request.cavity, request.modelId)) {
                return 'COLLISION_WITH_MODEL';
            }
        }
        return null;
    };

    const toResult = (
        built: StumpBuildResult,
        refusal?: 'STUMP_BELOW_ROOT' | 'COLLISION_WITH_MODEL' | null,
    ) => {
        const { stump, supportData } = built;
        const placed: PlacedSupport = {
            // A stump declares no `edges`: its frustum root IS the support, so it
            // carries no separate primitive into the draft.
            typeId: 'stump',
            entity: stump,
            supplied: {},
        };
        if (refusal) {
            return {
                placed,
                refusal,
                supportData: { ...supportData, error: refusal },
            };
        }
        return { placed, supportData };
    };

    if (request.tipPos.z <= 0.15) {
        const built = buildStumpData({
            tipPos: request.tipPos,
            tipNormal: request.tipNormal,
            modelId: request.modelId,
            mesh,
            overrides,
        });
        return toResult(built, 'STUMP_BELOW_ROOT');
    }

    // Tier 1: World-grid lattice snap when enabled and reachable within cone/lean bounds.
    if (request.grid?.enabled && (request.grid.spacingMm ?? 0) > 0) {
        const s = request.grid.spacingMm!;
        const gx = snapToGridIndex(request.tipPos.x, s) * s;
        const gy = snapToGridIndex(request.tipPos.y, s) * s;
        const nodeKey = gridNodeKeyFromXY(gx, gy, s);
        const raft = getRaftSettingsForModel(request.modelId);
        const raftThickness = raft.thickness ?? 0;
        const nominalRootHeight = raft.bottomMode !== 'off' && raftThickness > 0
            ? Math.max(1.0, raftThickness + 0.5)
            : 1.0;
        let effectiveRootHeight = nominalRootHeight;
        if (overrides !== undefined && request.tipPos.z > 0.15) {
            const dShaft = overrides.shaftDiameterMm ?? getSettings().shaft.diameterMm;
            const jointDiameter = Math.min(1.5, Math.max(0.9, dShaft + 0.1));
            const minHeadroom = Math.max(0.30, jointDiameter * 0.5 + 0.10);
            if (
                (raft.bottomMode !== 'off' && raftThickness > 0 && request.tipPos.z < 0.1 + nominalRootHeight + 0.35)
                || request.tipPos.z <= 1.45
            ) {
                effectiveRootHeight = Math.max(
                    0.20,
                    Math.min(nominalRootHeight, request.tipPos.z - 0.1 - minHeadroom),
                );
            }
        }
        const targetSocketZ = 0.1 + effectiveRootHeight;
        const dz = request.tipPos.z - targetSocketZ;
        const maxSnapReach = overrides !== undefined
            ? Math.min(0.35, Math.max(0.20, Math.max(0, dz) * Math.tan((8 * Math.PI) / 180)))
            : dz;
        if (
            !request.occupiedGridNodes?.has(nodeKey)
            && request.tipPos.z > targetSocketZ + 0.05
            && Math.hypot(gx - request.tipPos.x, gy - request.tipPos.y) <= maxSnapReach
        ) {
            const snappedAttempt = buildStumpData({
                tipPos: request.tipPos,
                tipNormal: request.tipNormal,
                modelId: request.modelId,
                mesh,
                overrides,
                targetSocketXY: { x: gx, y: gy },
            });
            if (
                validateBuiltStump(snappedAttempt) === null
                && Math.hypot(snappedAttempt.stump.rootPos.x - gx, snappedAttempt.stump.rootPos.y - gy) <= 1e-3
            ) {
                return toResult(snappedAttempt, null);
            }
        }
    }

    // Tier 2: For auto-placed stumps (overrides !== undefined), evaluate -Z-steered
    // axes (<= 25° lean) first so unobstructed near-plate stumps drop vertically instead
    // of splaying along tilted normals. Manual stumps keep nominal policyAxis first.
    if (overrides !== undefined) {
        const tipSettings = getSettings().tip;
        const { coneAxis } = resolveConeAxisPolicy({
            surfaceNormal: request.tipNormal,
            coneAngleMode: tipSettings.coneAngleMode ?? 'normal',
            adaptiveConeAngleOffsetDeg: tipSettings.adaptiveConeAngleOffsetDeg ?? 30,
        });
        const policyAxis = coneAxis ?? request.tipNormal;
        const baseDownAxis = clampConeAxisDeviationFromSurfaceNormal(
            request.tipNormal,
            { x: 0, y: 0, z: -1 },
            30,
        );
        let down15Axis = baseDownAxis;
        if (request.tipNormal.z <= -0.75) {
            const cap15Rad = (15 * Math.PI) / 180;
            const cap15Nz = -Math.cos(cap15Rad);
            if (down15Axis.z > cap15Nz) {
                const hLen = Math.hypot(down15Axis.x, down15Axis.y);
                const hScale = hLen > 1e-6 ? Math.sin(cap15Rad) / hLen : 0;
                down15Axis = {
                    x: down15Axis.x * hScale,
                    y: down15Axis.y * hScale,
                    z: cap15Nz,
                };
            }
        }
        let down25Axis = baseDownAxis;
        // Cap down25Axis to <= 25° from -Z whenever the underside normal is not nearly vertical.
        const maxLeanRad = (25 * Math.PI) / 180;
        const maxNz = -Math.cos(maxLeanRad);
        if (request.tipNormal.z <= -0.50 && down25Axis.z > maxNz) {
            const hLen = Math.hypot(down25Axis.x, down25Axis.y);
            const hScale = hLen > 1e-6 ? Math.sin(maxLeanRad) / hLen : 0;
            down25Axis = {
                x: down25Axis.x * hScale,
                y: down25Axis.y * hScale,
                z: maxNz,
            };
        }
        const candidateAxes: Vec3[] = [
            down15Axis,
            down25Axis,
            ...[0.70, 0.35, 0.0].map((lambda) => ({
                x: policyAxis.x * (1 - lambda) + down25Axis.x * lambda,
                y: policyAxis.y * (1 - lambda) + down25Axis.y * lambda,
                z: policyAxis.z * (1 - lambda) + down25Axis.z * lambda,
            })),
        ];
        let firstAttempt: StumpBuildResult | null = null;
        let firstRefusal: 'STUMP_BELOW_ROOT' | 'COLLISION_WITH_MODEL' | null = null;
        for (const rawAxis of candidateAxes) {
            const blen = Math.hypot(rawAxis.x, rawAxis.y, rawAxis.z);
            if (blen <= 1e-6) continue;
            const attempt = buildStumpData({
                tipPos: request.tipPos,
                tipNormal: request.tipNormal,
                modelId: request.modelId,
                mesh,
                overrides,
                coneAxisOverride: { x: rawAxis.x / blen, y: rawAxis.y / blen, z: rawAxis.z / blen },
            });
            const refusal = validateBuiltStump(attempt);
            if (refusal === null) {
                return toResult(attempt, null);
            }
            if (!firstAttempt) {
                firstAttempt = attempt;
                firstRefusal = refusal;
            }
        }
        if (firstAttempt) {
            return toResult(firstAttempt, firstRefusal);
        }
    }

    // Manual Tier 2: Nominal policy axis (lambda = 0) followed by -Z cone steering if colliding with adjacent geometry.
    const baseAttempt = buildStumpData({
        tipPos: request.tipPos,
        tipNormal: request.tipNormal,
        modelId: request.modelId,
        mesh,
        overrides,
    });
    const baseRefusal = validateBuiltStump(baseAttempt);
    if (!baseRefusal) {
        return toResult(baseAttempt, null);
    }

    if (baseRefusal === 'COLLISION_WITH_MODEL' && mesh) {
        const tipSettings = getSettings().tip;
        const { coneAxis } = resolveConeAxisPolicy({
            surfaceNormal: request.tipNormal,
            coneAngleMode: tipSettings.coneAngleMode ?? 'normal',
            adaptiveConeAngleOffsetDeg: tipSettings.adaptiveConeAngleOffsetDeg ?? 30,
        });
        const policyAxis = coneAxis ?? request.tipNormal;
        const steepestDownAxis = clampConeAxisDeviationFromSurfaceNormal(
            request.tipNormal,
            { x: 0, y: 0, z: -1 },
            30,
        );
        const axisAlignment =
            policyAxis.x * steepestDownAxis.x
            + policyAxis.y * steepestDownAxis.y
            + policyAxis.z * steepestDownAxis.z;
        if (axisAlignment <= 0.9999) {
            for (const lambda of [0.35, 0.70, 1.0]) {
                const bx = policyAxis.x * (1 - lambda) + steepestDownAxis.x * lambda;
                const by = policyAxis.y * (1 - lambda) + steepestDownAxis.y * lambda;
                const bz = policyAxis.z * (1 - lambda) + steepestDownAxis.z * lambda;
                const blen = Math.hypot(bx, by, bz);
                if (blen <= 1e-6) continue;
                const steeredAttempt = buildStumpData({
                    tipPos: request.tipPos,
                    tipNormal: request.tipNormal,
                    modelId: request.modelId,
                    mesh,
                    overrides,
                    coneAxisOverride: { x: bx / blen, y: by / blen, z: bz / blen },
                });
                if (validateBuiltStump(steeredAttempt) === null) {
                    return toResult(steeredAttempt, null);
                }
            }
        }
    }

    return toResult(baseAttempt, baseRefusal);
});
