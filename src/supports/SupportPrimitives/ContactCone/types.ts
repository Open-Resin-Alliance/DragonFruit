import { Vec3 } from '../../types';

/**
 * ContactDiskProfile: "The Nib"
 * A flat cylinder with variable standoff thickness.
 */
export interface ContactDiskProfile {
    type: 'disk';
    diskThicknessMm: number;       // Minimum base thickness (flat surfaces)
    maxStandoffMm: number;         // Max extension length (steep surfaces)
    standoffAngleThreshold: number; // Angle (radians) where extension starts
    /**
     * Contact footprint diameter (the flat face against the model). The nib is
     * also the round tip's socket — the ball is centered on the nib's top face —
     * so the nib must be at least half this tall. Optional because the profile
     * reaches `calculateDiskThickness` as a bare `ContactDiskProfile` in a few
     * joints/twigs; when absent the nib keeps the pure angle-based thickness.
     */
    contactDiameterMm?: number;
    /**
     * Explicit per-point penetration depth ceiling (mm), e.g. from Pen-A1
     * thin-wall ray clamping so global tip offset never punches through thin ribs.
     */
    maxSafePenetrationMm?: number;
}

/**
 * ContactSphereProfile: "The Ball Joint"
 * A spherical buffer object.
 */
export interface ContactSphereProfile {
    type: 'sphere';
    sphereRadiusRatio: number;     // Multiplier of contact diameter (e.g. 1.5x)
}

/**
 * SupportTipProfile: Configuration for contact cone geometry.
 * Now a discriminated union based on `type`.
 */
export type SupportTipProfile = {
    contactDiameterMm: number;  // The actual contact footprint size
    /**
     * Explicit per-point contact ceiling (mm), populated strictly when a
     * small-island or SDF `localFreeWidthMm` cap applies so post-placement
     * shaft thickening (`syncContactConeDiameters`) never blows out narrow features.
     */
    maxContactDiameterMm?: number;
    /**
     * Explicit per-point body ceiling (mm), used when an open-plate spike falls
     * through to a slim Leaf so host thickening keeps cone body <= 0.50 mm.
     */
    maxBodyDiameterMm?: number;
    /**
     * Explicit per-point penetration depth ceiling (mm), e.g. from Pen-A1
     * thin-wall ray clamping so global tip offset never punches through thin ribs.
     */
    maxSafePenetrationMm?: number;
    bodyDiameterMm: number;     // Larger end (socket side)
    lengthMm: number;           // Total head length (excluding primitive offset)
    penetrationMm: number;      // Embed depth (legacy use, mostly for sphere now)
} & (ContactDiskProfile | ContactSphereProfile | { type?: undefined }); // Allow undefined for legacy compatibility

/**
 * Non-persisted runtime spherical-cap anchor metadata for O(1) leaf orbiting.
 * `.voxl` load leaves it undefined and falls back to `surfaceNormal`.
 */
export interface LeafCapAnchor {
    nMean: Vec3;
    baseNormal: Vec3;
    thetaSpreadRad: number;
    rimSlackRad: number;
    thetaCapRad: number;
    coneAngleLimitRad: number;
    isConcave: boolean;
    downwardTriCount: number;
    tipPos: Vec3;
}

/**
 * ContactCone: The terminal piece at the model interface.
 * - Contact face touches model
 * - Socket side connects directly to a Joint (never to a Shaft)
 */
export interface ContactCone {
    id: string;
    pos: Vec3;                  // Contact point on model surface
    normal: Vec3;               // Cone axis direction (points into model)
    surfaceNormal?: Vec3;       // ACTUAL surface normal (for disk alignment)
    capAnchor?: LeafCapAnchor;  // Runtime-only spherical-cap anchor for leaf orbiting
    diskLengthOverride?: number; // Override for disk thickness (e.g. from collision)
    placementSurface?: 'interior' | 'exterior';
    profile: SupportTipProfile;
    socketJointId?: string;      // The Joint this cone connects to (optional for Leaf)
}

/**
 * Default profile matching legacy behavior.
 * Defaults to Disk type for Phase 1.
 */
export const DEFAULT_TIP_PROFILE: SupportTipProfile = {
    type: 'disk',
    contactDiameterMm: 0.4,
    bodyDiameterMm: 1.2,
    lengthMm: 3.0,
    penetrationMm: 0.05,
    diskThicknessMm: 0.1,
    maxStandoffMm: 0.25, // Reduced from 1.5mm to prevent fragility
    standoffAngleThreshold: Math.PI / 4, // 45 degrees
};

/** Clamp contact tip penetration depth to a finite non-negative safety ceiling. */
export function clampContactPenetration(
    penetrationMm: number,
    maxSafePenetrationMm?: number,
): number {
    const base = Number.isFinite(penetrationMm) ? Math.max(0, penetrationMm) : 0;
    if (typeof maxSafePenetrationMm === 'number' && Number.isFinite(maxSafePenetrationMm)) {
        return Math.min(base, Math.max(0, maxSafePenetrationMm));
    }
    return base;
}
