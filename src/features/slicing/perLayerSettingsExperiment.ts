'use client';

import { isExperimentEnabled } from '@/features/experiments/experimentsRegistry';
import type { MeshShaderType } from '@/features/shaders/mesh';
import type { LayerSettingsRange } from './layerSettingsRanges';
import { useLayerSettingsRangeColors } from './useLayerSettingsRangeColors';

export const PER_LAYER_SETTINGS_EXPERIMENT_ID = 'per-layer-settings';

const NO_RANGES: readonly LayerSettingsRange[] = Object.freeze([]);

export function isPerLayerSettingsEnabled(): boolean {
  return isExperimentEnabled(PER_LAYER_SETTINGS_EXPERIMENT_ID);
}

/** The ranges slicing and display use; saved ranges stay in the scene but are ignored while the experiment is off. */
export function perLayerSettingsRanges(ranges: readonly LayerSettingsRange[]): readonly LayerSettingsRange[] {
  return isPerLayerSettingsEnabled() ? ranges : NO_RANGES;
}

export function usePerLayerSettingsRanges(ranges: readonly LayerSettingsRange[]) {
  const active = perLayerSettingsRanges(ranges);
  return { ranges: active, colors: useLayerSettingsRangeColors(active) };
}

export function isMeshShaderAvailable(type: MeshShaderType): boolean {
  return type !== 'profile' || isPerLayerSettingsEnabled();
}
