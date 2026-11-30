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
    contactConeTipIgnoreMm,
    getOrCreateCollisionSdf,
    isContactConeBlocked,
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
export function isSurfaceContactValid(sdf: ContactConeSdf, pos: Vec3, outwardNormal: Vec3): boolean {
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
export function isConeFrustumClear(
    sdf: ContactConeSdf,
    cone: ContactConeSweep,
    options?: ConeFrustumClearOptions,
): boolean {
    if (isContactConeBlocked(sdf, cone)) return false;
    const dx = cone.end.x - cone.start.x;
    const dy = cone.end.y - cone.start.y;
    const dz = cone.end.z - cone.start.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length <= 1e-6) return true;
    const windowT = Math.min(1, contactConeTipIgnoreMm(cone.startRadius) / length);
    const minClear = options?.tipAxisClearanceMm ?? 0;
    const steps = Math.max(1, Math.ceil((windowT * length) / TIP_WINDOW_SAMPLE_STEP_MM));
    for (let i = 0; i <= steps; i++) {
        const t = (windowT * i) / steps;
        if (sdf.exactSignedDistanceAt(cone.start.x + dx * t, cone.start.y + dy * t, cone.start.z + dz * t) <= minClear) {
            return false;
        }
    }
    return true;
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
export function isContactConeFrustumClearOnMesh(cone: ConeGeometry, mesh: THREE.Mesh, socketPos?: Vec3): boolean | null {
    const sdf = getOrCreateCollisionSdf(mesh);
    return sdf ? isConeFrustumClear(sdf, contactConeSweepOf(cone, socketPos)) : null;
}
