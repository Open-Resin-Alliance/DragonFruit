import type * as THREE from 'three';
import type { SupportSettings } from '../Settings/types';
import type { TrunkBuildInput } from '../SupportTypes/Trunk/trunkBuilder';

/**
 * External placement guidance resolved at a surface hit (e.g., Support Painter
 * ROI slot presets, per-slot sizing overrides, or Slot 0 No-Go blockers).
 *
 * Mirrors `supportBlockers.ts`'s inverted callback-provider pattern so
 * `src/supports/` stays completely decoupled from feature modules.
 */
export interface SupportPlacementGuidanceResult {
    roiId: string | null;
    slotId: number | null;
    isBlocker: boolean;
    presetId?: string | null;
    overrides?: TrunkBuildInput['overrides'];
    effectiveSettings?: SupportSettings;
}

export interface ExternalSupportPlacementGuidanceProvider {
    resolveGuidanceAtHit: (
        modelId: string,
        geometry: THREE.BufferGeometry | null | undefined,
        faceIndex: number | null | undefined,
        localPoint: THREE.Vector3 | null | undefined,
        mesh?: THREE.Mesh,
    ) => SupportPlacementGuidanceResult | null;
}

const _providers = new Set<ExternalSupportPlacementGuidanceProvider>();

/**
 * Register an external placement guidance provider; returns an idempotent
 * unregister callback.
 */
export function registerSupportPlacementGuidanceProvider(
    provider: ExternalSupportPlacementGuidanceProvider,
): () => void {
    _providers.add(provider);
    return () => {
        _providers.delete(provider);
    };
}

/**
 * Query registered external guidance providers for a model surface hit.
 * Any blocker result takes priority over non-blocking guidance; returns `null`
 * when no provider is registered or none match the hit.
 */
export function resolveExternalSupportPlacementGuidance(
    modelId: string,
    geometry: THREE.BufferGeometry | null | undefined,
    faceIndex: number | null | undefined,
    localPoint: THREE.Vector3 | null | undefined,
    mesh?: THREE.Mesh,
): SupportPlacementGuidanceResult | null {
    if (_providers.size === 0) return null;

    let firstMatch: SupportPlacementGuidanceResult | null = null;
    for (const provider of _providers) {
        const result = provider.resolveGuidanceAtHit(
            modelId,
            geometry,
            faceIndex,
            localPoint,
            mesh,
        );
        if (!result) continue;
        if (result.isBlocker) return result;
        if (!firstMatch) firstMatch = result;
    }

    return firstMatch;
}
