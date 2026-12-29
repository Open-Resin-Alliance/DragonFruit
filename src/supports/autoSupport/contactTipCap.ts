import * as THREE from 'three';
import { round } from '@/utils/math';
import type { SDFCache } from '../PlacementLogic/Pathfinding/SDFCache';
import { getOrCreateSDFCache, hasWarmSDFCache } from '../PlacementLogic/Pathfinding/SDFCachePool';
import { isUniformPositiveScaleSdf } from '../PlacementLogic/CollisionAvoidance';
import { callNativeSyncRpc, canUseNativeRpc } from './nativeRpcClient';
import type { CandidatePoint } from './types';
import { CONTACT_WIDTH_PROBE_MM } from './constants';
import { getSettings } from '../Settings/state';
import { AUTO_SUPPORT_CONSTRAINTS } from './settings';
import type { AutoSupportSettings, AutoSupportSizingCategory } from './settings';
import {
    activeSizingBandForCandidate,
    resolveEffectiveSizingBoundsForCandidate,
    sizingCategoryForCandidate,
    type ResolvedSizingBounds,
} from './parameterSizing';

/**
 * Tip contact cap by local free width.
 *
 * A contact tip is a rendered disc sitting on the model. It must FIT the
 * feature it lands on: a lattice cell that lands on a 0.5 mm tooth was taking
 * the full active-band contact (2–3× the tooth), so the disc spilled across
 * the neighbouring teeth and the printed contact smeared over the row. The
 * island path had no such check either — only sub-0.15 mm² specks got a shrunk
 * tip — and the lattice ignored it outright.
 *
 * The free width is the width of the free span at the contact: the largest
 * sphere that fits there, measured in the plane the tip lands on. For a contact
 * sitting at the middle of a feature that is exactly `2 ×` the distance to the
 * nearest obstructing geometry — the flank beside it — but the span is what the
 * disc has to fit inside, so the probe sums the two sides rather than taking
 * the nearer one. The difference matters at a silhouette edge, where the
 * nearest-geometry reading collapses to zero: a contact on the *rim* of a wide
 * face would floor every time, which is a placement-inset problem (the disc
 * hangs over the edge whatever its width) and not a width problem, and it would
 * churn the corpus's whole boundary ring for nothing.
 *
 * The SDF is the oracle the rest of placement already routes against, so this
 * queries the same field instead of introducing a second geometry source.
 *
 * The query cannot be made AT the contact point: a contact lies ON the surface
 * by construction, where the signed distance is 0 for a wide slab and a narrow
 * tooth alike (measured). The probe steps out along the tangent plane
 * (perpendicular to the contact normal) `CONTACT_WIDTH_PROBE_MM` in each of the
 * four tangent directions and reads how far it walked past the feature's
 * silhouette (`reach - d`); the sum over the two signs of the narrower axis is
 * the span the disc has to fit inside. A feature at least as wide as the reach
 * reads full width — no cap — which is the correct answer for anything wider
 * than the tip.
 */

/** Scratch vectors — the probe runs once per candidate on the placement hot path. */
const _normal = new THREE.Vector3();
const _reference = new THREE.Vector3();
const _tangent1 = new THREE.Vector3();
const _tangent2 = new THREE.Vector3();
const TANGENT_AZIMUTH_STEPS = 8;
const TANGENT_AZIMUTH_COS = Array.from({ length: TANGENT_AZIMUTH_STEPS }, (_, i) => Math.cos((i * Math.PI) / TANGENT_AZIMUTH_STEPS));
const TANGENT_AZIMUTH_SIN = Array.from({ length: TANGENT_AZIMUTH_STEPS }, (_, i) => Math.sin((i * Math.PI) / TANGENT_AZIMUTH_STEPS));

/** Local free width (mm) at a contact, from the shared distance field.
 *  When `curvatureDepthMm` is set, a tangent probe that exits a convex face is
 *  re-checked that distance behind the tangent plane (along `-normal`) so
 *  surface curvature is not mistaken for a narrow silhouette edge. */
export function localFreeWidthMm(
    sdf: SDFCache,
    x: number,
    y: number,
    z: number,
    normal: { x: number; y: number; z: number },
    options?: { curvatureDepthMm?: number; reachMm?: number },
): number {
    const curvatureDepthMm = options?.curvatureDepthMm ?? 0;
    _normal.set(normal.x, normal.y, normal.z);
    if (_normal.lengthSq() < 1e-12) _normal.set(0, 0, -1);
    _normal.normalize();

    // Any reference not parallel to the normal gives a tangent basis. The
    // probe runs in the plane the tip's disc lies in, not in world XY: a
    // contact on a face sloped past the self-support angle still measures
    // across its own surface.
    _reference.set(0, 0, 1);
    if (Math.abs(_normal.z) > 0.9) _reference.set(1, 0, 0);
    _tangent1.crossVectors(_normal, _reference).normalize();
    _tangent2.crossVectors(_normal, _tangent1).normalize();

    const reachMm = options?.reachMm;
    const reach = reachMm !== undefined && reachMm > 0 ? reachMm : CONTACT_WIDTH_PROBE_MM;
    let minSpanMm = 2 * reach;
    const cs = sdf.cellSize;
    const useGridPrune = cs > 0 && isUniformPositiveScaleSdf(sdf);
    // Sample 8 azimuths across [0, π) so ribs oriented diagonally to the
    // arbitrary (_tangent1, _tangent2) basis still measure their true narrowest
    // cross-section rather than a 45° diagonal chord.
    for (let axis = 0; axis < TANGENT_AZIMUTH_COS.length; axis++) {
        const ca = TANGENT_AZIMUTH_COS[axis];
        const sa = TANGENT_AZIMUTH_SIN[axis];
        const tx = _tangent1.x * ca + _tangent2.x * sa;
        const ty = _tangent1.y * ca + _tangent2.y * sa;
        const tz = _tangent1.z * ca + _tangent2.z * sa;
        let spanMm = 0;
        for (let sign = 1; sign >= -1; sign -= 2) {
            const px = x + tx * reach * sign;
            const py = y + ty * reach * sign;
            const pz = z + tz * reach * sign;
            let bound = Infinity;
            if (useGridPrune) {
                const cx = Math.round(px / cs) * cs;
                const cy = Math.round(py / cs) * cs;
                const cz = Math.round(pz / cs) * cs;
                const g = Math.hypot(px - cx, py - cy, pz - cz);
                const dGrid = sdf.distanceAt(cx, cy, cz);
                if (Number.isFinite(dGrid)) {
                    if (dGrid + g <= 0) {
                        spanMm += reach;
                        continue;
                    }
                    if (dGrid - g >= reach) {
                        continue;
                    }
                    bound = Math.abs(dGrid) + g + 1e-3;
                }
            }
            const d = sdf.exactSignedDistanceAt(px, py, pz, bound);
            if (Number.isFinite(d) && d > 0) {
                if (curvatureDepthMm > 0) {
                    const ix = px - _normal.x * curvatureDepthMm;
                    const iy = py - _normal.y * curvatureDepthMm;
                    const iz = pz - _normal.z * curvatureDepthMm;
                    const dIn = sdf.exactSignedDistanceAt(ix, iy, iz, d + curvatureDepthMm + 1e-3);
                    if (Number.isFinite(dIn) && dIn <= 0) {
                        spanMm += reach;
                        continue;
                    }
                }
                spanMm += Math.max(0, reach - d);
            } else {
                spanMm += reach;
            }
        }
        if (spanMm < minSpanMm) minSpanMm = spanMm;
    }
    return Math.max(0, minSpanMm);
}

/** Probe reach that can measure a feature wide enough to keep `ceilingMm` at
 *  `marginScale`: a feature that fits reads at least `ceilingMm / marginScale`,
 *  so the reach widens with larger contact ceilings and stays at
 *  {@link CONTACT_WIDTH_PROBE_MM} for the default band. */
function contactWidthProbeReachMm(ceilingMm: number, marginScale: number): number {
    const fitWidthMm = ceilingMm / Math.max(0.4, marginScale);
    return fitWidthMm > 2 * CONTACT_WIDTH_PROBE_MM
        ? Math.min(1.2, fitWidthMm * 0.55)
        : CONTACT_WIDTH_PROBE_MM;
}

function resolveMarginScale(
    tipContactMarginScaleOverride: number | undefined,
    autoSettings?: Partial<AutoSupportSettings>,
): number {
    return tipContactMarginScaleOverride !== undefined
        ? tipContactMarginScaleOverride
        : (autoSettings?.tipContactMarginScale
            ?? getSettings().autoSupport?.tipContactMarginScale
            ?? AUTO_SUPPORT_CONSTRAINTS.tipContactMarginScale.defaultValue);
}

/**
 * Clamp a candidate's tip contact by the local free width. Shrinks only:
 * `tipDiameterMm` stays unset when the cap is not binding, so a candidate with
 * room keeps the band sizing it had (shaft floor, angle factor and all) and
 * the change is a no-op wherever the tip already fits. Floored at the category's
 * resolved `minTipContactDiameterMm` (the hardware optical floor when it is
 * higher) so a capped tip stays a printable contact, and capped at its
 * `maxTipContactDiameterMm`. The measured span is stamped onto
 * `freeWidthMm` even when the cap does not bind, because sizing lifts a
 * demand-loaded contact only as far as the feature it lands on.
 *
 * A `localFreeWidthMm` of 0 is the probe finding no clearance in EITHER tangent
 * direction — a ridge, a crease or a rim read edge-on — which is inconclusive
 * rather than narrow, and capping on it floors the band tip on evidence the
 * probe does not have. Only a measured, non-zero width caps.
 */
export function applyContactTipCap(
    candidate: CandidatePoint,
    sdf: SDFCache,
    tipContactMarginScaleOverride?: number,
    autoSettings?: Partial<AutoSupportSettings>,
    mesh?: THREE.Mesh,
): void {
    void mesh; // Kept in the signature for callers; the single-item path stays on JS.
    const bounds = resolveEffectiveSizingBoundsForCandidate(candidate, autoSettings);
    const floorMm = bounds.minTipContactDiameterMm;
    const requestedCeilingMm = candidate.tipDiameterMm
        ?? activeSizingBandForCandidate(candidate, autoSettings).tipContactDiameterMm;
    const ceilingMm = Math.min(requestedCeilingMm, bounds.maxTipContactDiameterMm);
    if (ceilingMm <= floorMm) return;
    const marginScale = resolveMarginScale(tipContactMarginScaleOverride, autoSettings);
    // Always probe the JS distance field: a single-item native round-trip costs
    // more than the local probe on the placement hot path.
    const freeWidthMm = localFreeWidthMm(
        sdf,
        candidate.tipPos.x,
        candidate.tipPos.y,
        candidate.tipPos.z,
        candidate.tipNormal,
        { reachMm: contactWidthProbeReachMm(ceilingMm, marginScale) },
    );
    if (freeWidthMm <= 0) return;
    candidate.freeWidthMm = round(freeWidthMm, 3);
    const targetMm = round(Math.max(Math.min(ceilingMm, freeWidthMm * marginScale), floorMm), 3);
    if (targetMm >= ceilingMm && requestedCeilingMm <= bounds.maxTipContactDiameterMm) return;
    candidate.tipDiameterMm = targetMm;
}

const CONTACT_TIP_CAP_MAGIC = 0x5443_5341; // "ASCT" little-endian
const CONTACT_TIP_CAP_TEXT_ENCODER = new TextEncoder();

function computeNativeLocalFreeWidthsBatch(
    mesh: THREE.Mesh,
    candidates: ReadonlyArray<CandidatePoint>,
    reach: number,
): Float64Array | null {
    if (candidates.length === 0 || candidates.length > 50_000 || !canUseNativeRpc() || !hasWarmSDFCache(mesh)) {
        return null;
    }
    const cacheKey = getOrCreateSDFCache(mesh).getNativeQueryContext()?.cacheKey;
    if (!cacheKey) return null;

    const keyBytes = CONTACT_TIP_CAP_TEXT_ENCODER.encode(cacheKey);
    const keyEnd = (8 + keyBytes.byteLength + 7) & ~7;
    const headerEnd = keyEnd + 16;
    const request = new Uint8Array(headerEnd + candidates.length * 48);
    const view = new DataView(request.buffer);
    view.setUint32(0, CONTACT_TIP_CAP_MAGIC, true);
    view.setUint32(4, keyBytes.byteLength, true);
    request.set(keyBytes, 8);
    view.setFloat64(keyEnd, reach, true);
    view.setUint32(keyEnd + 8, candidates.length, true);
    view.setUint32(keyEnd + 12, 0, true);

    let offset = headerEnd;
    for (let i = 0; i < candidates.length; i += 1) {
        const c = candidates[i];
        view.setFloat64(offset, c.tipPos.x, true); offset += 8;
        view.setFloat64(offset, c.tipPos.y, true); offset += 8;
        view.setFloat64(offset, c.tipPos.z, true); offset += 8;
        view.setFloat64(offset, c.tipNormal.x, true); offset += 8;
        view.setFloat64(offset, c.tipNormal.y, true); offset += 8;
        view.setFloat64(offset, c.tipNormal.z, true); offset += 8;
    }

    const expectedBytes = 8 + candidates.length * 8;
    const response = callNativeSyncRpc('auto_support_contact_tip_cap_raw', request, expectedBytes);
    if (!response || response.byteLength < expectedBytes) return null;
    const rv = new DataView(response.buffer, response.byteOffset, response.byteLength);
    if (rv.getUint32(0, true) !== 0 || rv.getUint32(4, true) !== candidates.length) {
        return null;
    }
    const out = new Float64Array(candidates.length);
    for (let i = 0; i < candidates.length; i += 1) {
        out[i] = rv.getFloat64(8 + i * 8, true);
    }
    return out;
}

/**
 * Cap every candidate against the mesh's distance field.
 *
 * The mesh's geometry must carry a BVH — the SDF is built from it, and a
 * caller without one (unit fixtures, a bare geometry) keeps band sizing rather
 * than failing the run.
 */
export function applyContactTipCaps(
    candidates: CandidatePoint[],
    mesh?: THREE.Mesh,
    tipContactMarginScaleOverride?: number,
    autoSettings?: Partial<AutoSupportSettings>,
): void {
    const geometry = mesh?.geometry as (THREE.BufferGeometry & { boundsTree?: unknown }) | undefined;
    if (!mesh || !geometry?.boundsTree || candidates.length === 0) return;
    const sdf = getOrCreateSDFCache(mesh);
    sdf.refreshMatrix();
    const marginScale = resolveMarginScale(tipContactMarginScaleOverride, autoSettings);
    const boundsByCategory = new Map<AutoSupportSizingCategory, ResolvedSizingBounds>();
    const boundsFor = (candidate: CandidatePoint): ResolvedSizingBounds => {
        const category = sizingCategoryForCandidate(candidate);
        let bounds = boundsByCategory.get(category);
        if (!bounds) {
            bounds = resolveEffectiveSizingBoundsForCandidate(candidate, autoSettings);
            boundsByCategory.set(category, bounds);
        }
        return bounds;
    };

    const eligible: CandidatePoint[] = [];
    const ceilingsMm: number[] = [];
    const floorsMm: number[] = [];
    const reachesMm: number[] = [];
    const mustStamp: boolean[] = [];
    let uniformReach = -1;
    for (const candidate of candidates) {
        const bounds = boundsFor(candidate);
        const floorMm = bounds.minTipContactDiameterMm;
        const requestedCeilingMm = candidate.tipDiameterMm
            ?? activeSizingBandForCandidate(candidate, autoSettings).tipContactDiameterMm;
        const ceilingMm = Math.min(requestedCeilingMm, bounds.maxTipContactDiameterMm);
        if (ceilingMm <= floorMm) continue;
        const reachMm = contactWidthProbeReachMm(ceilingMm, marginScale);
        if (uniformReach < 0) uniformReach = reachMm;
        else if (reachMm !== uniformReach) uniformReach = Number.NaN;
        eligible.push(candidate);
        ceilingsMm.push(ceilingMm);
        floorsMm.push(floorMm);
        reachesMm.push(reachMm);
        mustStamp.push(requestedCeilingMm > bounds.maxTipContactDiameterMm);
    }
    if (eligible.length === 0) return;

    const nativeWidths = eligible.length >= 8 && Number.isFinite(uniformReach)
        ? computeNativeLocalFreeWidthsBatch(mesh, eligible, uniformReach)
        : null;
    for (let i = 0; i < eligible.length; i += 1) {
        const candidate = eligible[i];
        const ceilingMm = ceilingsMm[i];
        const freeWidthMm = nativeWidths
            ? nativeWidths[i]
            : localFreeWidthMm(
                sdf,
                candidate.tipPos.x,
                candidate.tipPos.y,
                candidate.tipPos.z,
                candidate.tipNormal,
                { reachMm: reachesMm[i] },
            );
        if (freeWidthMm <= 0) continue;
        candidate.freeWidthMm = round(freeWidthMm, 3);
        const targetMm = round(Math.max(Math.min(ceilingMm, freeWidthMm * marginScale), floorsMm[i]), 3);
        if (targetMm >= ceilingMm && !mustStamp[i]) continue;
        candidate.tipDiameterMm = targetMm;
    }
}
