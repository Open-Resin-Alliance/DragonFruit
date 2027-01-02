import type * as THREE from 'three';
import { getOrCreateSDFCache } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import { ColumnClearanceMap } from '@/supports/PlacementLogic/Pathfinding/ColumnClearanceMap';
import type { NativeAutoSupportPrecompute } from './nativePrecomputeTypes';
import { noteNativePrecomputeInstalled } from './nativeDiagnostics';

export function hasUniformWorldScale(mesh: THREE.Mesh): boolean {
    const e = mesh.matrixWorld.elements;
    const sx = Math.hypot(e[0], e[1], e[2]);
    const sy = Math.hypot(e[4], e[5], e[6]);
    const sz = Math.hypot(e[8], e[9], e[10]);
    const maxScale = Math.max(sx, sy, sz);
    if (!(maxScale > 1e-9) || !Number.isFinite(maxScale)) return false;
    const tolerance = Math.max(1e-6, maxScale * 1e-6);
    return Math.abs(sx - sy) <= tolerance && Math.abs(sy - sz) <= tolerance;
}

/**
 * Install a run's native precomputed geometry into the mesh's pooled SDF cache.
 *
 * Column maps are registered for their clearances, not forced active; the
 * router activates the one matching the shaft it is currently routing.
 */
export function installNativePrecomputeOnMesh(
    mesh: THREE.Mesh,
    precompute: NativeAutoSupportPrecompute,
): { sdfGridInstalled: boolean; columnMapsInstalled: number } {
    const sdf = getOrCreateSDFCache(mesh);
    // A reused pooled cache may still describe an older pose; refresh before
    // installing wait-free world-space arrays keyed to this pose.
    sdf.refreshMatrix();
    let sdfGridInstalled = false;
    if (precompute.sdfGrid && hasUniformWorldScale(mesh)) {
        sdfGridInstalled = sdf.installNativeDistanceGrid(precompute.sdfGrid);
    }
    let columnMapsInstalled = 0;
    for (const entry of precompute.columnMaps) {
        const map = ColumnClearanceMap.fromSnapshot(entry.snapshot);
        sdf.installColumnMap(entry.clearanceMm, map);
        columnMapsInstalled++;
    }
    if (hasUniformWorldScale(mesh) && sdfGridInstalled && columnMapsInstalled > 0) {
        sdf.installNativeQueryContext(precompute.cacheKey);
    }
    const installed = { sdfGridInstalled, columnMapsInstalled };
    noteNativePrecomputeInstalled(precompute, installed);
    return installed;
}
