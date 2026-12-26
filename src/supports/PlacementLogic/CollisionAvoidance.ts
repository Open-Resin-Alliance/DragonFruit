import * as THREE from 'three';
import { Vec3 } from '../types';
import { checkShaftCollision } from './CollisionUtils';
import { SDFCache } from './Pathfinding/SDFCache';
import { getOrCreateSDFCache } from './Pathfinding/SDFCachePool';
const DEFAULT_FRUSTUM_SEGMENT_COUNT = 5;
/** Safety margin used only for contact-cone body sampling. */
const CONTACT_CONE_COLLISION_SAFETY_MM = 0.05;
/** Ignore the first tip-adjacent region so contact attachment is still allowed. */
const CONTACT_CONE_TIP_IGNORE_MM = 0.25;
/**
 * Extra margin for the first cone sample. The cone is tangent to the surface at
 * the tip, so the near-tip region is clear by construction — but the sphere
 * approximation only clears if the sample depth exceeds its radius. With a
 * fixed 0.25mm ignore the first sample's radius (~0.24mm) leaves 0.015mm of
 * clearance: pure SDF quantization noise, which flips to a false collision on
 * sloped geometry. Scale the ignore with the tip radius so the margin is robust.
 */
const CONE_TIP_SDF_MARGIN_MM = 0.15;
/** Target sampling stride for contact-cone checks (adaptive with SDF cell size). */
const CONTACT_CONE_COLLISION_SAMPLE_STEP_MM = 0.2;

export interface CollisionFrustumProfile {
    startRadius: number;
    endRadius: number;
    segmentCount?: number;
}

/** Pooled SDF for a mesh with a BVH, matrix refreshed; null when there is no BVH. */
export function getOrCreateCollisionSdf(mesh: THREE.Mesh): SDFCache | null {
    const geometry = mesh.geometry as any;
    if (!geometry?.boundsTree) {
        return null;
    }
    // Use the shared pool so every subsystem queries the same distance field.
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    return sdf;
}

function segmentBlockedWithBestAvailableMethod(
    startX: number, startY: number, startZ: number,
    endX: number, endY: number, endZ: number,
    collisionRadius: number,
    mesh: THREE.Mesh,
): boolean {
    const sdf = getOrCreateCollisionSdf(mesh);
    if (sdf) {
        return sdf.segmentBlocked(startX, startY, startZ, endX, endY, endZ, collisionRadius);
    }

    return checkShaftCollision(
        { x: startX, y: startY, z: startZ },
        { x: endX, y: endY, z: endZ },
        collisionRadius,
        mesh,
    ).hit;
}

export function isCollisionSegmentBlocked(
    start: Vec3,
    end: Vec3,
    collisionRadius: number,
    mesh: THREE.Mesh,
): boolean {
    return segmentBlockedWithBestAvailableMethod(start.x, start.y, start.z, end.x, end.y, end.z, collisionRadius, mesh);
}

/**
 * SDF-based shaft collision check — replaces BVH whisker-ray `checkShaftCollision`.
 *
 * Uses `sdf.segmentBlocked()` with adaptive sphere tracing, which is more
 * accurate than the 9-ray bundle and shares its cell cache with the router.
 * Falls back to BVH raycasting if no BVH/SDF is available.
 *
 * @param start  - Start of the shaft segment (world-space mm)
 * @param end    - End of the shaft segment (world-space mm)
 * @param shaftRadius - Shaft radius in mm (used as clearance margin)
 * @param mesh   - The model mesh
 */
export function isShaftBlocked(
    start: Vec3,
    end: Vec3,
    shaftRadius: number,
    mesh: THREE.Mesh,
): boolean {
    const sdf = getOrCreateCollisionSdf(mesh);
    if (sdf) {
        return sdf.segmentBlocked(
            start.x, start.y, start.z,
            end.x, end.y, end.z,
            shaftRadius,
        );
    }
    return checkShaftCollision(start, end, shaftRadius, mesh).hit;
}

export function isCollisionFrustumBlocked(
    start: Vec3,
    end: Vec3,
    startRadius: number,
    endRadius: number,
    mesh: THREE.Mesh,
    segmentCount: number = DEFAULT_FRUSTUM_SEGMENT_COUNT,
): boolean {
    const normalizedStartRadius = Math.max(0.001, startRadius);
    const normalizedEndRadius = Math.max(0.001, endRadius);

    if (Math.abs(normalizedStartRadius - normalizedEndRadius) <= 0.000001) {
        return segmentBlockedWithBestAvailableMethod(
            start.x, start.y, start.z,
            end.x, end.y, end.z,
            normalizedEndRadius,
            mesh,
        );
    }

    // Scalar slices: this is called per candidate per router step, and the
    // Vector3 clone/lerp pair per segment was pure allocation. The arithmetic
    // is the same `start + (end - start) * t` the lerp performed.
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dz = end.z - start.z;
    const segmentTotal = Math.max(1, Math.round(segmentCount));

    for (let i = 0; i < segmentTotal; i++) {
        const t0 = i / segmentTotal;
        const t1 = (i + 1) / segmentTotal;
        const radius0 = normalizedStartRadius + (normalizedEndRadius - normalizedStartRadius) * t0;
        const radius1 = normalizedStartRadius + (normalizedEndRadius - normalizedStartRadius) * t1;
        const sliceRadius = Math.max(radius0, radius1);

        if (segmentBlockedWithBestAvailableMethod(
            start.x + dx * t0,
            start.y + dy * t0,
            start.z + dz * t0,
            start.x + dx * t1,
            start.y + dy * t1,
            start.z + dz * t1,
            sliceRadius,
            mesh,
        )) {
            return true;
        }
    }

    return false;
}

/** The contact cone as a collision subject: disk surface in, socket out. */
export interface ContactConeSweep {
    /** Where the cone leaves the contact disk (tip side, small radius). */
    start: Vec3;
    /** The socket, where the cone meets the shaft (body side, large radius). */
    end: Vec3;
    startRadius: number;
    endRadius: number;
}

/** The exact distance queries the contact-cone gates need from an SDF. */
export type ContactConeSdf = Pick<SDFCache, 'cellSize'> & {
    exactSignedDistanceAt(wx: number, wy: number, wz: number, maxDistance?: number): number;
    distanceAt?: (wx: number, wy: number, wz: number) => number;
};

/**
 * True when the underlying mesh world transform has positive determinant and
 * uniform scale, so world-space Euclidean bounds map cleanly to local BVH bounds.
 * Mirrored or anisotropic transforms fall back to `Infinity` (safe pre-M3 path).
 */
export function isUniformPositiveScaleSdf(sdf: ContactConeSdf): boolean {
    const mesh = (sdf as unknown as { mesh?: THREE.Mesh }).mesh;
    if (!mesh) return false;
    const m = mesh.matrixWorld.elements;
    const det =
        m[0] * (m[5] * m[10] - m[6] * m[9])
        - m[4] * (m[1] * m[10] - m[2] * m[9])
        + m[8] * (m[1] * m[6] - m[2] * m[5]);
    if (!(det > 0)) return false;
    const sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]);
    const sz = Math.hypot(m[8], m[9], m[10]);
    if (!(sx > 1e-9)) return false;
    return Math.abs(sx - sy) + Math.abs(sy - sz) <= 1e-4 * sx;
}

/** Axis length from the cone start that the body sweep skips as tangent tip region. */
export function contactConeTipIgnoreMm(startRadius: number): number {
    return Math.max(
        CONTACT_CONE_TIP_IGNORE_MM,
        startRadius + CONTACT_CONE_COLLISION_SAFETY_MM + CONE_TIP_SDF_MARGIN_MM,
    );
}

/**
 * The contact cone's own collision gate: does the cone body intersect the model?
 *
 * `isCollisionFrustumBlocked` slices the frustum and asks the quantized grid,
 * which is right for a shaft but wrong for a cone: the cone's safety margin
 * (0.05mm) is far below the grid's cell-centre substitution error
 * (~cellSize·√3/2), so geometry the cone actually clears reads as intersecting.
 * Sample the axis and ask for the exact signed distance instead, and skip the
 * tangent tip region — the cone is tangent to its own attachment surface, so
 * those samples are clear by construction.
 *
 * @param sdf  - Distance field for the mesh the cone attaches to (matrix refreshed by the caller).
 * @param cone - Cone start, socket, and the two radii, in world space.
 * @returns true when the cone body intersects the model.
 */
export function isContactConeBlocked(sdf: ContactConeSdf, cone: ContactConeSweep): boolean {
    const dx = cone.end.x - cone.start.x;
    const dy = cone.end.y - cone.start.y;
    const dz = cone.end.z - cone.start.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(length > 0.000001)) {
        return false;
    }

    const minStep = Math.max(
        Math.min(CONTACT_CONE_COLLISION_SAMPLE_STEP_MM, sdf.cellSize * 0.8),
        0.1,
    );
    const tipIgnore = contactConeTipIgnoreMm(cone.startRadius);
    const startT = Math.min(1, tipIgnore / length);
    if (!Number.isFinite(startT)) return false;
    // Sphere-trace the axis instead of stepping it at a fixed 0.1 mm.
    //
    // This gate cannot use the quantized cell cache (its margins are smaller
    // than the grid's substitution error), so every sample is a fresh BVH
    // query, and the router runs the gate for the straight cone plus up to 24
    // deviations. The field is 1-Lipschitz, so from a sample with distance `d`
    // every point within `d - r` of it is at least `r` from the mesh: advancing
    // by `d - maxRadius` therefore skips only points the fixed-step loop would
    // also have found clear, and the verdict is the same while the queries drop
    // by an order of magnitude on a cone that is in the open.
    //
    // `maxRadius` is the largest radius over the remaining span, since the cone
    // widens towards the socket; the socket itself is always sampled, because
    // it is where the cone is widest.
    const maxRadius = cone.endRadius + CONTACT_CONE_COLLISION_SAFETY_MM;
    const cs = sdf.cellSize;
    const hasGrid = typeof sdf.distanceAt === 'function' && cs > 0;
    const canUseTightBound = hasGrid && isUniformPositiveScaleSdf(sdf);
    let t = startT;
    for (;;) {
        const radius = cone.startRadius
            + (cone.endRadius - cone.startRadius) * t
            + CONTACT_CONE_COLLISION_SAFETY_MM;
        const px = cone.start.x + dx * t;
        const py = cone.start.y + dy * t;
        const pz = cone.start.z + dz * t;

        if (hasGrid) {
            const cx = Math.round(px / cs) * cs;
            const cy = Math.round(py / cs) * cs;
            const cz = Math.round(pz / cs) * cs;
            const g = Math.hypot(px - cx, py - cy, pz - cz);
            const dGrid = sdf.distanceAt!(cx, cy, cz);

            // Guaranteed clear via 1-Lipschitz cell bound (0 exact BVH walks).
            if (dGrid - g >= radius) {
                if (t >= 1) break;
                const advanceMm = Math.max((dGrid - g) - maxRadius, minStep);
                t = Math.min(1, t + advanceMm / length);
                continue;
            }
            // Guaranteed blocked via 1-Lipschitz cell bound (catches deep solid interior with 0 BVH walks).
            if (dGrid + g < radius) {
                return true;
            }
            // Ambiguous band: pass interior-safe world bound B_stride(t) = max(r_max + 0.25, g - d_grid) + 1e-4
            // for positive-det uniform-scale meshes, else Infinity.
            const bound = canUseTightBound
                ? Math.max(maxRadius + 0.25, g - dGrid) + 1e-4
                : Infinity;
            const distance = sdf.exactSignedDistanceAt(px, py, pz, bound);
            if (distance < radius) {
                return true;
            }
            if (t >= 1) break;
            const advanceMm = Math.max(distance - maxRadius, minStep);
            t = Math.min(1, t + advanceMm / length);
        } else {
            const distance = sdf.exactSignedDistanceAt(px, py, pz);
            if (distance < radius) {
                return true;
            }
            if (t >= 1) break;
            const advanceMm = Math.max(distance - maxRadius, minStep);
            t = Math.min(1, t + advanceMm / length);
        }
    }

    return false;
}

export interface CalculateSafeOffsetOptions {
    useExactContactConeSweep?: boolean;
    exactConeRadii?: { startRadius: number; endRadius: number };
    shiftTargetRigidly?: boolean;
    maxOffsetScale?: number;
}

/**
 * Calculates the required standoff distance (offset) from a surface to ensure
 * a connecting element (like a cone) does not collide with the mesh.
 * 
 * @param surfacePos - The starting point on the model surface.
 * @param surfaceNormal - The normal vector at the surface point (direction to extend).
 * @param targetPos - The target position the element connects to (e.g., Socket).
 * @param collisionRadius - The radius of the element for collision checking (include safety margin).
 * @param mesh - The model mesh to check against.
 * @param minOffset - The minimum/starting offset to test.
 * @param maxOffset - The maximum allowable offset.
 * @param step - The increment for iterative testing (default: 0.2mm).
 * @returns The calculated safe offset distance.
 */
export function calculateSafeOffset(
    surfacePos: Vec3,
    surfaceNormal: Vec3,
    targetPos: Vec3,
    collisionRadius: number,
    mesh: THREE.Mesh,
    minOffset: number,
    maxOffset: number,
    step: number = 0.2,
    collisionFrustum?: CollisionFrustumProfile,
    options?: CalculateSafeOffsetOptions,
): number {
    return calculateSafeOffsetDetailed(
        surfacePos,
        surfaceNormal,
        targetPos,
        collisionRadius,
        mesh,
        minOffset,
        maxOffset,
        step,
        collisionFrustum,
        options,
    ).offset;
}

export function calculateSafeOffsetDetailed(
    surfacePos: Vec3,
    surfaceNormal: Vec3,
    targetPos: Vec3,
    collisionRadius: number,
    mesh: THREE.Mesh,
    minOffset: number,
    maxOffset: number,
    step: number = 0.2,
    collisionFrustum?: CollisionFrustumProfile,
    options?: CalculateSafeOffsetOptions,
): { offset: number; exactConeBlocked?: boolean } {
    const startX = surfacePos.x;
    const startY = surfacePos.y;
    const startZ = surfacePos.z;
    const nLen = Math.hypot(surfaceNormal.x, surfaceNormal.y, surfaceNormal.z);
    const nx = nLen > 0 ? surfaceNormal.x / nLen : 0;
    const ny = nLen > 0 ? surfaceNormal.y / nLen : 0;
    const nz = nLen > 0 ? surfaceNormal.z / nLen : 0;
    const normalizedStep = Math.max(0.025, step);
    const scale = (
        options?.maxOffsetScale !== undefined
        && Number.isFinite(options.maxOffsetScale)
        && options.maxOffsetScale > 0
    )
        ? options.maxOffsetScale
        : 1;
    const effectiveMaxOffset = Math.max(minOffset, maxOffset * scale);
    const exactConeRadii = options?.exactConeRadii;
    const useExactContactConeSweep = Boolean(options?.useExactContactConeSweep && exactConeRadii);
    const exactSdf = useExactContactConeSweep ? getOrCreateCollisionSdf(mesh) : null;
    let previousBlockedOffset = minOffset;
    const scratchStart: Vec3 = { x: 0, y: 0, z: 0 };
    const scratchEnd: Vec3 = { x: targetPos.x, y: targetPos.y, z: targetPos.z };
    const scratchConeSweep: ContactConeSweep = {
        start: scratchStart,
        end: scratchEnd,
        startRadius: exactConeRadii?.startRadius ?? 0,
        endRadius: exactConeRadii?.endRadius ?? 0,
    };

    const testOffset = (offset: number): boolean => {
        scratchStart.x = startX + nx * offset;
        scratchStart.y = startY + ny * offset;
        scratchStart.z = startZ + nz * offset;
        const deltaOffset = offset - minOffset;
        if (options?.shiftTargetRigidly) {
            scratchEnd.x = targetPos.x + nx * deltaOffset;
            scratchEnd.y = targetPos.y + ny * deltaOffset;
            scratchEnd.z = targetPos.z + nz * deltaOffset;
        } else {
            scratchEnd.x = targetPos.x;
            scratchEnd.y = targetPos.y;
            scratchEnd.z = targetPos.z;
        }

        if (useExactContactConeSweep && exactConeRadii) {
            return exactSdf
                ? isContactConeBlocked(exactSdf, scratchConeSweep)
                : isCollisionFrustumBlocked(
                    scratchStart,
                    scratchEnd,
                    exactConeRadii.startRadius,
                    exactConeRadii.endRadius,
                    mesh,
                );
        }

        if (collisionFrustum) {
            return isCollisionFrustumBlocked(
                scratchStart,
                scratchEnd,
                collisionFrustum.startRadius,
                collisionFrustum.endRadius,
                mesh,
                collisionFrustum.segmentCount,
            );
        }

        return segmentBlockedWithBestAvailableMethod(
            scratchStart.x, scratchStart.y, scratchStart.z,
            scratchEnd.x, scratchEnd.y, scratchEnd.z,
            collisionRadius,
            mesh,
        );
    };

    const hasExactVerdict = Boolean(useExactContactConeSweep && exactConeRadii && exactSdf);

    if (!testOffset(minOffset)) {
        return { offset: minOffset, ...(hasExactVerdict ? { exactConeBlocked: false } : {}) };
    }

    for (let t = minOffset + normalizedStep; previousBlockedOffset < effectiveMaxOffset - 1e-6; t += normalizedStep) {
        const clampedOffset = Math.min(t, effectiveMaxOffset);
        if (!testOffset(clampedOffset)) {
            let low = previousBlockedOffset;
            let high = clampedOffset;

            for (let i = 0; i < 6; i++) {
                const mid = (low + high) / 2;
                if (testOffset(mid)) {
                    low = mid;
                } else {
                    high = mid;
                }
            }

            return { offset: high, ...(hasExactVerdict ? { exactConeBlocked: false } : {}) };
        }

        previousBlockedOffset = clampedOffset;
        if (clampedOffset >= effectiveMaxOffset - 1e-9) {
            break;
        }
    }

    return { offset: effectiveMaxOffset, ...(hasExactVerdict ? { exactConeBlocked: true } : {}) };
}
