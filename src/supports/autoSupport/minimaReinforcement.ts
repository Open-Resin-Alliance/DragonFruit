import * as THREE from 'three';
import type { DetectedIsland } from '../../volumeAnalysis/Islands/types';
import type { AutoSupportSettings } from './settings';
import { calculateRawWorldNormal } from '../PlacementLogic/PlacementUtils';
import { isStartIsland } from './startIslands';
import {
    INITIAL_ISLAND_DEDUP_RADIUS_MM,
    INITIAL_ISLAND_LOWEST_BAND_MM,
    INITIAL_ISLAND_RING_COUNT,
    INITIAL_ISLAND_RING_FALLBACK_RADIUS_MM,
    INITIAL_ISLAND_RING_RADIUS_MM,
    MINIMA_RING_COUNT,
    MINIMA_RING_MIN_RISE_MM,
    MINIMA_RING_RADIUS_MM,
    OVERHANG_SELF_SUPPORT_ANGLE_DEG,
    REINFORCEMENT_DEDUP_RADIUS_MM,
} from './constants';

/** One reinforcement contact and the minima it rings. */
export interface MinimaReinforcementPoint {
    /** The minima island being reinforced. */
    islandId: string;
    x: number;
    y: number;
    z: number;
}

export interface MinimaReinforcementOptions {
    existingContacts?: ReadonlyArray<{ x: number; y: number; z: number }>;
    lowestZMm?: number;
}

const DOUBLE_SIDED_SURFACE_MATERIAL = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
type BvhRaycaster = THREE.Raycaster & { firstHitOnly?: boolean };

/**
 * A start island earns a support crown only when its footprint actually widens
 * above the contact that spawned it. Tiny flat starts are served by the recipe
 * contacts alone; an expanding root is the peel risk the crown exists for.
 */
export function shouldReinforceStartRoot(island: DetectedIsland): boolean {
    if (!isStartIsland(island)) return false;
    const peakArea = island.peakAreaMm2;
    if (peakArea === undefined || !Number.isFinite(peakArea)) return false;
    const birthArea = island.areaMm2 ?? 0;
    return peakArea >= 6 && peakArea - birthArea >= 2 && peakArea >= birthArea * 1.5;
}

export function computeMinimaReinforcementPoints(
    islands: DetectedIsland[],
    mesh: THREE.Mesh,
    settings: AutoSupportSettings,
    options?: MinimaReinforcementOptions,
): MinimaReinforcementPoint[] {
    const selfSupportAngleDeg =
        settings.overhangSelfSupportAngleDeg ?? OVERHANG_SELF_SUPPORT_ANGLE_DEG;
    const selfSupportTan = Math.tan((selfSupportAngleDeg * Math.PI) / 180);
    const dedupSq = REINFORCEMENT_DEDUP_RADIUS_MM * REINFORCEMENT_DEDUP_RADIUS_MM;
    const ringRadiusOverride = settings.reinforcementRingRadiusMm;
    const ringCountOverride = settings.reinforcementRingCount;

    let lowestStartZ = options?.lowestZMm !== undefined && Number.isFinite(options.lowestZMm)
        ? options.lowestZMm
        : Infinity;
    if (!Number.isFinite(lowestStartZ)) {
        for (const island of islands) {
            if (island.grounded || island.interior || island.source === 'overhang') continue;
            if (!isStartIsland(island)) continue;
            if (island.contact.z < lowestStartZ) lowestStartZ = island.contact.z;
        }
    }

    const existing = options?.existingContacts ?? [];
    const points: MinimaReinforcementPoint[] = [];

    const isTooClose = (x: number, y: number, z: number, minDistSq: number): boolean => {
        for (let k = 0; k < existing.length; k++) {
            const c = existing[k];
            const dx = c.x - x;
            const dy = c.y - y;
            const dz = c.z - z;
            if (dx * dx + dy * dy + dz * dz < minDistSq) return true;
        }
        for (let k = 0; k < points.length; k++) {
            const p = points[k];
            const dx = p.x - x;
            const dy = p.y - y;
            const dz = p.z - z;
            if (dx * dx + dy * dy + dz * dz < minDistSq) return true;
        }
        return false;
    };

    const raycaster = new THREE.Raycaster() as BvhRaycaster;
    raycaster.firstHitOnly = true;
    const origin = new THREE.Vector3();
    const up = new THREE.Vector3(0, 0, 1);
    raycaster.near = 0;

    const originalMaterial = mesh.material;
    mesh.material = DOUBLE_SIDED_SURFACE_MATERIAL;
    try {
        for (const island of islands) {
            if (island.grounded || island.interior || island.source === 'overhang') continue;
            const isStart = isStartIsland(island);
            const isMinima = island.source === 'minima';
            if (!isStart && !isMinima) continue;

            const isPrimaryInitial = isStart
                && Number.isFinite(lowestStartZ)
                && (island.contact.z - lowestStartZ <= INITIAL_ISLAND_LOWEST_BAND_MM);

            if (!isStart) {
                if (island.coveredByOverhangId != null) continue;
                if (
                    island.basinAreaMm2 !== undefined
                    && island.basinAreaMm2 < 1.5
                    && (island.persistenceMm ?? Infinity) < 0.5
                ) {
                    continue;
                }
                if (
                    island.lateralWallDistMm !== undefined
                    && Number.isFinite(island.lateralWallDistMm)
                    && island.lateralWallDistMm < (ringRadiusOverride ?? INITIAL_ISLAND_RING_RADIUS_MM)
                ) {
                    continue;
                }
            } else if (!isPrimaryInitial && !shouldReinforceStartRoot(island)) {
                continue;
            }
            const ringCount = ringCountOverride
                ?? (isStart ? INITIAL_ISLAND_RING_COUNT : MINIMA_RING_COUNT);
            const radii = ringRadiusOverride !== undefined
                ? [ringRadiusOverride]
                : isPrimaryInitial
                    ? [INITIAL_ISLAND_RING_RADIUS_MM, INITIAL_ISLAND_RING_FALLBACK_RADIUS_MM]
                    : isStart
                        ? [INITIAL_ISLAND_RING_RADIUS_MM, INITIAL_ISLAND_RING_FALLBACK_RADIUS_MM, MINIMA_RING_RADIUS_MM]
                        : [INITIAL_ISLAND_RING_RADIUS_MM, MINIMA_RING_RADIUS_MM];
            const islandDedupSq = isStart
                ? INITIAL_ISLAND_DEDUP_RADIUS_MM * INITIAL_ISLAND_DEDUP_RADIUS_MM
                : dedupSq;
            const minRiseMm = isPrimaryInitial
                ? -0.05
                : isStart
                    ? (island.coveredByOverhangId == null ? -0.05 : 0.05)
                    : MINIMA_RING_MIN_RISE_MM;

            const { x: cx, y: cy, z: cz } = island.contact;
            for (let i = 0; i < ringCount; i++) {
                const angle = (i / ringCount) * Math.PI * 2;
                const cosA = Math.cos(angle);
                const sinA = Math.sin(angle);
                for (const radius of radii) {
                    const maxRiseMm = Math.max(isStart ? 0.5 : 0, radius * selfSupportTan);
                    raycaster.far = maxRiseMm + 0.12;
                    const x = cx + cosA * radius;
                    const y = cy + sinA * radius;
                    origin.set(x, y, cz - 0.10);
                    raycaster.set(origin, up);
                    const firstHit = raycaster.intersectObject(mesh, false)[0];
                    if (!firstHit) continue;
                    const rise = firstHit.point.z - cz;
                    if (rise < minRiseMm || rise > maxRiseMm) continue;
                    if (calculateRawWorldNormal(firstHit).z >= -0.15) continue;
                    if (isTooClose(x, y, firstHit.point.z, islandDedupSq)) break;
                    points.push({ islandId: island.id, x, y, z: firstHit.point.z });
                    break;
                }
            }
        }
    } finally {
        mesh.material = originalMaterial;
    }
    return points;
}
