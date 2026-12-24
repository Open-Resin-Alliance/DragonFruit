/**
 * Contact-cone non-penetration invariant over the exact signed distance field.
 *
 * `isContactConeBlocked` sphere-traces the cone body but skips the tangent tip
 * window; these helpers close the remaining gaps without a second sphere trace:
 * a contact must sit on the surface facing outward, the cone body may only be
 * as wide as the closed-form SDF clearance allows, and the tip window's axis
 * must stay outside the model.
 */
import type * as THREE from 'three';
import type { Vec3 } from '../types';
import type { ContactCone } from '../SupportPrimitives/ContactCone/types';
import { getFinalSocketPosition } from '../SupportPrimitives/ContactCone/contactConeUtils';
import { calculateDiskThickness } from '../SupportPrimitives/ContactDisk/contactDiskUtils';
import {
    checkConeFrustumClearNative,
    checkSurfaceContactValidNative,
} from '../autoSupport/nativePlacementSession';
import {
    contactConeTipIgnoreMm,
    getOrCreateCollisionSdf,
    isContactConeBlocked,
    isUniformPositiveScaleSdf,
    type ContactConeSdf,
    type ContactConeSweep,
} from './CollisionAvoidance';

const SURFACE_CONTACT_MAX_ABS_SDF_MM = 0.045;
const SURFACE_CONTACT_PROBE_MM = 0.15;
const SURFACE_CONTACT_MIN_OUTSIDE_MM = 0.05;
/** Axis stride for the closed-form body clamp. */
const BODY_CLAMP_SAMPLE_STEP_MM = 0.1;
/** Axis stride inside the tangent tip window (finer: thin spikes live here). */
const TIP_WINDOW_SAMPLE_STEP_MM = 0.025;

/**
 * A contact is on the surface and faces out of it: `|SDF(pos)| <= 0.045` and
 * `SDF(pos + 0.15 n) >= +0.05`.
 */
export function isSurfaceContactValid(
    sdf: ContactConeSdf,
    pos: Vec3,
    outwardNormal: Vec3,
    mesh?: THREE.Mesh,
): boolean {
    const nativeValid = mesh
        ? checkSurfaceContactValidNative(mesh, pos, outwardNormal)
        : null;
    if (nativeValid !== null) return nativeValid;
    const len = Math.hypot(outwardNormal.x, outwardNormal.y, outwardNormal.z);
    if (!(len > 1e-9)) return false;
    if (!(Math.abs(sdf.exactSignedDistanceAt(pos.x, pos.y, pos.z)) <= SURFACE_CONTACT_MAX_ABS_SDF_MM)) return false;
    const s = SURFACE_CONTACT_PROBE_MM / len;
    return sdf.exactSignedDistanceAt(
        pos.x + outwardNormal.x * s,
        pos.y + outwardNormal.y * s,
        pos.z + outwardNormal.z * s,
    ) >= SURFACE_CONTACT_MIN_OUTSIDE_MM;
}

/**
 * Widest socket-end radius the cone body may take and stay `safetyMm` clear:
 * the frustum radius at axis parameter t is `r0 (1 - t) + r1 t`, so clearance
 * `d(p(t)) >= r(t) + eps` gives `r1 <= (d(p(t)) - eps - r0 (1 - t)) / t`, and
 * the bound is its minimum over `t in [t0, 1]` (t0 skips the tangent tip window).
 */
export function maxClearConeBodyRadiusMm(
    sdf: ContactConeSdf,
    coneStart: Vec3,
    socketPos: Vec3,
    rContact: number,
    safetyMm = 0.035,
): number {
    const dx = socketPos.x - coneStart.x;
    const dy = socketPos.y - coneStart.y;
    const dz = socketPos.z - coneStart.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length <= 1e-6) return Infinity;
    const t0 = Math.min(1, contactConeTipIgnoreMm(rContact) / length);
    const steps = Math.max(1, Math.ceil(((1 - t0) * length) / BODY_CLAMP_SAMPLE_STEP_MM));
    let bound = Infinity;
    for (let i = 0; i <= steps; i++) {
        const t = t0 + ((1 - t0) * i) / steps;
        if (t <= 1e-9) continue;
        const d = sdf.exactSignedDistanceAt(coneStart.x + dx * t, coneStart.y + dy * t, coneStart.z + dz * t);
        bound = Math.min(bound, (d - safetyMm - rContact * (1 - t)) / t);
    }
    return Math.max(0, bound);
}

export interface ConeFrustumClearOptions {
    /** How far outside the model the tip-window axis must stay. Default 0. */
    tipAxisClearanceMm?: number;
}

/**
 * The cone body clears the model (`isContactConeBlocked`) and its axis through
 * the tangent tip window that sweep skips stays outside the model, so a thin
 * spike crossing the first tenths of a millimetre is caught too.
 */
export function isTipWindowAxisClear(
    sdf: ContactConeSdf,
    cone: ContactConeSweep,
    minClear = 0,
): boolean {
    const dx = cone.end.x - cone.start.x;
    const dy = cone.end.y - cone.start.y;
    const dz = cone.end.z - cone.start.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(length > 1e-6)) return true;
    const windowLen = Math.min(length, contactConeTipIgnoreMm(cone.startRadius));
    if (!Number.isFinite(windowLen)) return true;
    const reqClear = Math.max(0, minClear) + 1e-4;
    const cs = sdf.cellSize;
    const hasGrid = typeof sdf.distanceAt === 'function' && cs > 0;
    const canUseTightBound = hasGrid && isUniformPositiveScaleSdf(sdf);

    let s = 0;
    for (;;) {
        const t = s / length;
        const px = cone.start.x + dx * t;
        const py = cone.start.y + dy * t;
        const pz = cone.start.z + dz * t;
        let advanceMm: number;

        if (hasGrid) {
            const cx = Math.round(px / cs) * cs;
            const cy = Math.round(py / cs) * cs;
            const cz = Math.round(pz / cs) * cs;
            const g = Math.hypot(px - cx, py - cy, pz - cz);
            const dGrid = sdf.distanceAt!(cx, cy, cz);

            if (dGrid - g >= reqClear) {
                if (s >= windowLen) break;
                advanceMm = Math.max(TIP_WINDOW_SAMPLE_STEP_MM, (dGrid - g) - minClear);
                s = Math.min(windowLen, s + advanceMm);
                continue;
            }
            if (dGrid + g <= minClear) {
                return false;
            }
            const bound = canUseTightBound
                ? Math.max(reqClear, g - dGrid) + 1e-4
                : Infinity;
            const d = sdf.exactSignedDistanceAt(px, py, pz, bound);
            if (d <= minClear) {
                return false;
            }
            if (s >= windowLen) break;
            advanceMm = Math.max(TIP_WINDOW_SAMPLE_STEP_MM, d - minClear);
        } else {
            const d = sdf.exactSignedDistanceAt(px, py, pz);
            if (d <= minClear) {
                return false;
            }
            if (s >= windowLen) break;
            advanceMm = Math.max(TIP_WINDOW_SAMPLE_STEP_MM, d - minClear);
        }

        s = Math.min(windowLen, s + advanceMm);
    }
    return true;
}

export function isConeFrustumClear(
    sdf: ContactConeSdf,
    cone: ContactConeSweep,
    options?: ConeFrustumClearOptions,
): boolean {
    if (isContactConeBlocked(sdf, cone)) return false;
    return isTipWindowAxisClear(sdf, cone, options?.tipAxisClearanceMm ?? 0);
}

type ConeGeometry = Pick<ContactCone, 'pos' | 'normal' | 'surfaceNormal' | 'profile' | 'diskLengthOverride'>;

/** The built cone as a sweep: disk-offset start to its socket (or `socketPos`). */
export function contactConeSweepOf(cone: ConeGeometry, socketPos?: Vec3): ContactConeSweep {
    const n = cone.surfaceNormal ?? cone.normal;
    const thickness = cone.profile.type === 'disk'
        ? (cone.diskLengthOverride ?? calculateDiskThickness(n, cone.normal, cone.profile))
        : 0;
    return {
        start: { x: cone.pos.x + n.x * thickness, y: cone.pos.y + n.y * thickness, z: cone.pos.z + n.z * thickness },
        end: socketPos ?? getFinalSocketPosition(cone as ContactCone),
        startRadius: cone.profile.contactDiameterMm / 2,
        endRadius: cone.profile.bodyDiameterMm / 2,
    };
}

/** `isConeFrustumClear` for a built cone on a mesh; null when the mesh has no BVH/SDF. */
export function isContactConeFrustumClearOnMesh(
    cone: ConeGeometry,
    mesh: THREE.Mesh,
    socketPos?: Vec3,
    precomputedSdf?: ContactConeSdf | null,
): boolean | null {
    if (precomputedSdf === undefined) {
        const nativeClear = checkConeFrustumClearNative(
            mesh,
            contactConeSweepOf(cone, socketPos),
        );
        if (nativeClear !== null) return nativeClear;
    }
    const sdf = precomputedSdf !== undefined ? precomputedSdf : getOrCreateCollisionSdf(mesh);
    return sdf ? isConeFrustumClear(sdf, contactConeSweepOf(cone, socketPos)) : null;
}
