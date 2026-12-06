import * as THREE from 'three';
import { Vec3 } from '../types';

export const MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG = 30;

export function normalizeVectorOrFallback(vector: THREE.Vector3, fallback: THREE.Vector3): THREE.Vector3 {
    if (vector.lengthSq() < 0.000001) {
        return fallback.clone().normalize();
    }
    return vector.clone().normalize();
}

function normalizeOrFallback(vector: Vec3, fallback: Vec3): THREE.Vector3 {
    const candidate = new THREE.Vector3(vector.x, vector.y, vector.z);
    if (candidate.lengthSq() < 1e-10) {
        return new THREE.Vector3(fallback.x, fallback.y, fallback.z).normalize();
    }
    return candidate.normalize();
}

export function clampConeAxisDeviationFromSurfaceNormal(
    surfaceNormal: Vec3,
    desiredConeAxis: Vec3,
    maxDeviationDeg: number = MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG,
): Vec3 {
    const normal = normalizeOrFallback(surfaceNormal, { x: 0, y: 0, z: 1 });
    let coneAxisVec = normalizeOrFallback(desiredConeAxis, surfaceNormal);

    const maxDeviationRad = THREE.MathUtils.degToRad(maxDeviationDeg);
    const deviationRad = coneAxisVec.angleTo(normal);
    if (deviationRad <= maxDeviationRad + 1e-6) {
        return { x: coneAxisVec.x, y: coneAxisVec.y, z: coneAxisVec.z };
    }

    const rotationAxis = new THREE.Vector3().crossVectors(normal, coneAxisVec);
    if (rotationAxis.lengthSq() < 1e-10) {
        rotationAxis.copy(new THREE.Vector3(0, 0, 1).cross(normal));
        if (rotationAxis.lengthSq() < 1e-10) {
            rotationAxis.copy(new THREE.Vector3(1, 0, 0).cross(normal));
        }
    }
    rotationAxis.normalize();
    coneAxisVec = normal.clone().applyAxisAngle(rotationAxis, maxDeviationRad).normalize();
    return { x: coneAxisVec.x, y: coneAxisVec.y, z: coneAxisVec.z };
}

export interface ConeAxisPolicyInput {
    surfaceNormal: Vec3;
    coneAngleMode: 'normal' | 'locked' | 'adaptive';
    adaptiveConeAngleOffsetDeg?: number;
}

export interface ConeAxisPolicyResult {
    surfaceAngleFromUpDeg: number;
    minAllowedSurfaceAngleFromUpDeg: number;
    coneAxis: Vec3;
}

export function resolveConeAxisPolicy(input: ConeAxisPolicyInput): ConeAxisPolicyResult {
    const { surfaceNormal, coneAngleMode, adaptiveConeAngleOffsetDeg } = input;

    const normal = normalizeOrFallback(surfaceNormal, { x: 0, y: 0, z: 1 });
    const up = new THREE.Vector3(0, 0, 1);

    const surfaceAngleFromUpDeg = normal.angleTo(up) * (180 / Math.PI);

    const minAllowedSurfaceAngleFromUpDeg = coneAngleMode === 'normal' ? 90 : 85;

    let coneAxisVec = normal.clone();

    if (coneAngleMode === 'locked') {
        // Intentional discrete step transitions for 'locked' mode (math unchanged):
        // snap [110°, 140°] to 140° (up to +30° at 110°) and [85°, 110°) to 110° (up to +25° at 85°).
        let forcedAngleFromUpDeg: number | null = null;

        if (surfaceAngleFromUpDeg >= 110 && surfaceAngleFromUpDeg <= 140) {
            forcedAngleFromUpDeg = 140;
        } else if (surfaceAngleFromUpDeg >= 85 && surfaceAngleFromUpDeg < 110) {
            forcedAngleFromUpDeg = 110;
        }

        if (forcedAngleFromUpDeg !== null) {
            const horizontalDir = new THREE.Vector3(normal.x, normal.y, 0);
            if (horizontalDir.lengthSq() > 1e-10) {
                horizontalDir.normalize();

                const forcedRad = THREE.MathUtils.degToRad(forcedAngleFromUpDeg);
                const horizontalMag = Math.sin(forcedRad);
                const vertical = Math.cos(forcedRad);

                coneAxisVec = horizontalDir
                    .multiplyScalar(horizontalMag)
                    .add(up.clone().multiplyScalar(vertical))
                    .normalize();
            }
        }
    } else if (coneAngleMode === 'adaptive') {
        const horizontalDir = new THREE.Vector3(normal.x, normal.y, 0);
        if (horizontalDir.lengthSq() > 1e-10) {
            horizontalDir.normalize();

            const rampStartDeg = 90;
            const rampEndDeg = 180;
            const rawOffset = adaptiveConeAngleOffsetDeg ?? 30;
            // Cap effective offset at MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG (30°) so
            // d(forced)/dS >= 2/3 > 0 across [90°, 180°] without clipping into a plateau when callers pass 60.
            const maxOffsetDeg = THREE.MathUtils.clamp(
                rawOffset,
                0,
                MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG,
            );

            const t = THREE.MathUtils.clamp(
                (surfaceAngleFromUpDeg - rampStartDeg) / (rampEndDeg - rampStartDeg),
                0,
                1
            );
            const offsetDeg = maxOffsetDeg * (1 - t);
            const forcedAngleFromUpDeg = Math.min(180, surfaceAngleFromUpDeg + offsetDeg);

            const forcedRad = THREE.MathUtils.degToRad(forcedAngleFromUpDeg);
            const horizontalMag = Math.sin(forcedRad);
            const vertical = Math.cos(forcedRad);

            coneAxisVec = horizontalDir
                .multiplyScalar(horizontalMag)
                .add(up.clone().multiplyScalar(vertical))
                .normalize();
        }
    } else {
        // Intentional 'normal' band transition (math unchanged): apply a fixed +10° downward tilt in [90°, 95°].
        if (surfaceAngleFromUpDeg >= 90 && surfaceAngleFromUpDeg <= 95) {
            const horizontal = new THREE.Vector3(normal.x, normal.y, 0);
            if (horizontal.lengthSq() > 1e-10) {
                horizontal.normalize();
                const tiltRad = THREE.MathUtils.degToRad(10);
                const down = new THREE.Vector3(0, 0, -1);
                coneAxisVec = horizontal
                    .multiplyScalar(Math.cos(tiltRad))
                    .add(down.multiplyScalar(Math.sin(tiltRad)))
                    .normalize();
            }
        }
    }

    const coneAxis = clampConeAxisDeviationFromSurfaceNormal(
        { x: normal.x, y: normal.y, z: normal.z },
        { x: coneAxisVec.x, y: coneAxisVec.y, z: coneAxisVec.z },
    );

    // Never let the cone axis point upward — in resin printing the cone must
    // point toward the build plate (negative Z).  If the computed axis has a
    // positive Z component, project it to horizontal with a slight downward tilt.
    const clampedAxis = clampAxisDownward(coneAxis);

    return {
        surfaceAngleFromUpDeg,
        minAllowedSurfaceAngleFromUpDeg,
        coneAxis: clampedAxis,
    };
}

/**
 * Lean from vertical (`-Z`) in degrees for a cone's rendered axis:
 * `0°` points straight at the plate (`-Z`), `90°` lies horizontal, and
 * `(90°, 180°]` points upward (`+Z`).
 */
export function renderedConeLeanFromVerticalDeg(coneAxis: Vec3): number {
    const axis = normalizeOrFallback(coneAxis, { x: 0, y: 0, z: -1 });
    return (Math.atan2(Math.hypot(axis.x, axis.y), -axis.z) * 180) / Math.PI;
}

/**
 * How far the cone a contact will actually render leans from vertical, in
 * degrees: 0 is a cone pointing straight at the plate, 90 one lying flat
 * sideways.
 *
 * Measured on the resolved axis, not on the surface normal, because the policy
 * can rotate the axis away from the normal — `adaptive` ramps it further out
 * past 90° and `locked` forces 110/140 — so a guard reading the normal accepts
 * contacts whose cone renders sideways, and refuses contacts whose cone does not.
 */
export function coneAxisLeanFromVerticalDeg(
    surfaceNormal: Vec3,
    coneAngleMode: 'normal' | 'locked' | 'adaptive',
    adaptiveConeAngleOffsetDeg?: number,
): number {
    const { coneAxis } = resolveConeAxisPolicy({
        surfaceNormal,
        coneAngleMode,
        adaptiveConeAngleOffsetDeg,
    });
    return renderedConeLeanFromVerticalDeg(coneAxis);
}

/**
 * Steepest lean from vertical a contact's rendered cone may take. Past this the
 * cone lies within 15° of flat: it pushes the model sideways rather than holding
 * it up, and it reads as a near-horizontal whisker off the model.
 */
export const MAX_SIDE_WALL_CONTACT_LEAN_DEG = 75;

/**
 * Whether an already-resolved rendered `cone.normal` leans past the side-wall
 * bound. Measured directly without re-running `resolveConeAxisPolicy`.
 */
export function isRenderedConeSideWall(coneNormal: Vec3): boolean {
    return renderedConeLeanFromVerticalDeg(coneNormal) > MAX_SIDE_WALL_CONTACT_LEAN_DEG;
}

/**
 * Whether a contact's cone renders too close to flat to place on. The contact
 * disk stays on the surface, so a near-vertical face forces a near-horizontal
 * cone whichever way the shaft leaves — the member cannot hold the part up, and
 * the shaft reads as a whisker off the model.
 */
export function isSideWallContact(
    surfaceNormal: Vec3,
    coneAngleMode: 'normal' | 'locked' | 'adaptive',
    adaptiveConeAngleOffsetDeg?: number,
): boolean {
    return coneAxisLeanFromVerticalDeg(surfaceNormal, coneAngleMode, adaptiveConeAngleOffsetDeg)
        > MAX_SIDE_WALL_CONTACT_LEAN_DEG;
}

/**
 * Whether a cone keeps its contact the highest point of the support.
 *
 * A support hangs from the point it touches the model at: nothing it is made of
 * sits above that point. The contact cone is the piece that can break it — the
 * cone ends at its socket, a body of radius `bodyDiameterMm / 2` standing on the
 * axis — so an axis swung far enough off vertical lifts the socket's own rim
 * over the tip, and the member reads as a cone pointing down with the support
 * growing out of the top of it.
 *
 * Measured on the axis and the socket that axis lands, not on the surface
 * normal: a deviation walk moves the socket anywhere inside its budget, and
 * where it lands is what renders.
 */
/** Largest cone body whose socket rim still sits below the contact tip. */
export function maxConeBodyDiameterForContact(args: {
    coneAxis: Vec3;
    socketPos: Vec3;
    tipPos: Vec3;
}): number {
    const axis = normalizeOrFallback(args.coneAxis, { x: 0, y: 0, z: -1 });
    const leanSin = Math.hypot(axis.x, axis.y);
    if (leanSin <= 1e-9) return Number.POSITIVE_INFINITY;
    return Math.max(0, (2 * (args.tipPos.z - args.socketPos.z)) / leanSin);
}

export function coneKeepsContactHighest(args: {
    coneAxis: Vec3;
    socketPos: Vec3;
    tipPos: Vec3;
    bodyDiameterMm: number;
}): boolean {
    const axis = normalizeOrFallback(args.coneAxis, { x: 0, y: 0, z: -1 });
    const socketRimRiseMm = (args.bodyDiameterMm / 2) * Math.hypot(axis.x, axis.y);
    return args.socketPos.z + socketRimRiseMm <= args.tipPos.z + 1e-6;
}

/**
 * Ensures a cone axis never points upward (positive Z).
 * Projects upward-pointing axes to horizontal with a 5° downward tilt.
 */
function clampAxisDownward(axis: Vec3): Vec3 {
    if (axis.z <= 0) return axis;

    const hLen = Math.sqrt(axis.x * axis.x + axis.y * axis.y);
    if (hLen < 0.001) {
        return { x: 0, y: 0, z: -1 };
    }
    const tiltRad = Math.PI / 36; // 5°
    const scale = 1 / hLen;
    return {
        x: axis.x * scale * Math.cos(tiltRad),
        y: axis.y * scale * Math.cos(tiltRad),
        z: -Math.sin(tiltRad),
    };
}
