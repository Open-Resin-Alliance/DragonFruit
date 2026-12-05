'use client';

import { DEFAULT_BAKED_OCCLUSION_INTENSITY } from '@/features/scene/bakedOcclusion';
import { MESH_SHADER_TYPES, type MatcapVariant, type MeshShaderType } from '@/features/shaders/mesh';

export type MeshAppearanceSettings = {
  /** The view mode the camera dropdown shows, which is also the shader the viewport renders. */
  shaderType: MeshShaderType;
  /** The type the Mesh settings tab is configuring. Independent of what the viewport renders. */
  configuredShaderType: MeshShaderType;
  matcapVariant: MatcapVariant;
  flatUseVertexColors: boolean;
  ambientIntensity: number;
  directionalIntensity: number;
  materialRoughness: number;
  /** Multiplier on the baked occlusion's strength; 0 disables the bake. */
  bakedAoIntensity: number;
  wireframeThicknessPx: number;
  xrayOpacity: number;
  heatmapMinAngle: number;
  heatmapMaxAngle: number;
  heatmapColors: string[];
  meshColor: string;
  hoverTintStrength: number;
  selectedTintStrength: number;
};

export const MESH_APPEARANCE_STORAGE_KEY = 'mesh-appearance-settings';
export const MESH_APPEARANCE_CHANGE_EVENT = 'dragonfruit://mesh-appearance-changed';

export const DEFAULT_MESH_COLOR = '#a3a3a3';
// Split so the Mesh tab's derived sliders read Lightness 1.40, Contrast 0.80
// (contrast = directional / (ambient + directional)).
export const DEFAULT_AMBIENT_INTENSITY = 0.28;
export const DEFAULT_DIRECTIONAL_INTENSITY = 1.12;
export const DEFAULT_MATERIAL_ROUGHNESS = 0.55;
export const DEFAULT_WIREFRAME_THICKNESS_PX = 1.5;
export const DEFAULT_XRAY_OPACITY = 0.25;
export const DEFAULT_HEATMAP_MIN_ANGLE = 0;
export const DEFAULT_HEATMAP_MAX_ANGLE = 45;
export const DEFAULT_HEATMAP_COLORS = ['#E55959', '#E5A559', '#D9D959', '#73D973', '#666666'];
export const DEFAULT_SHADER_TYPE: MeshShaderType = 'soft_clay';
export const DEFAULT_MATCAP_VARIANT: MatcapVariant = 'neutral';
export const DEFAULT_FLAT_USE_VERTEX_COLORS = true;
export const DEFAULT_HOVER_TINT_STRENGTH = 0.5;
export const DEFAULT_SELECTED_TINT_STRENGTH = 0.70;

export const DEFAULT_MESH_APPEARANCE: MeshAppearanceSettings = {
  shaderType: DEFAULT_SHADER_TYPE,
  configuredShaderType: DEFAULT_SHADER_TYPE,
  matcapVariant: DEFAULT_MATCAP_VARIANT,
  flatUseVertexColors: DEFAULT_FLAT_USE_VERTEX_COLORS,
  ambientIntensity: DEFAULT_AMBIENT_INTENSITY,
  directionalIntensity: DEFAULT_DIRECTIONAL_INTENSITY,
  materialRoughness: DEFAULT_MATERIAL_ROUGHNESS,
  bakedAoIntensity: DEFAULT_BAKED_OCCLUSION_INTENSITY,
  wireframeThicknessPx: DEFAULT_WIREFRAME_THICKNESS_PX,
  xrayOpacity: DEFAULT_XRAY_OPACITY,
  heatmapMinAngle: DEFAULT_HEATMAP_MIN_ANGLE,
  heatmapMaxAngle: DEFAULT_HEATMAP_MAX_ANGLE,
  heatmapColors: DEFAULT_HEATMAP_COLORS,
  meshColor: DEFAULT_MESH_COLOR,
  hoverTintStrength: DEFAULT_HOVER_TINT_STRENGTH,
  selectedTintStrength: DEFAULT_SELECTED_TINT_STRENGTH,
};

function clampNumber(input: unknown, min: number, max: number, fallback: number): number {
  const n = typeof input === 'number' ? input : Number(input);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampHexColor(input: unknown, fallback: string): string {
  if (typeof input !== 'string') return fallback;
  const s = input.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s) || /^#[0-9a-fA-F]{3}$/.test(s)) return s;
  return fallback;
}

function clampMatcapVariant(input: unknown, fallback: MatcapVariant): MatcapVariant {
  return input === 'neutral' || input === 'cool' || input === 'warm' ? input : fallback;
}

function clampMeshShaderType(input: unknown, fallback: MeshShaderType): MeshShaderType {
  return typeof input === 'string' && (MESH_SHADER_TYPES as readonly string[]).includes(input)
    ? (input as MeshShaderType)
    : fallback;
}

function clampBoolean(input: unknown, fallback: boolean): boolean {
  return typeof input === 'boolean' ? input : fallback;
}

export function normalizeMeshAppearance(
  value: Partial<MeshAppearanceSettings> | null | undefined,
): MeshAppearanceSettings {
  return {
    shaderType: clampMeshShaderType(value?.shaderType, DEFAULT_SHADER_TYPE),
    // Falls back to `shaderType` for records written before the two were split.
    configuredShaderType: clampMeshShaderType(
      value?.configuredShaderType ?? value?.shaderType,
      DEFAULT_SHADER_TYPE,
    ),
    matcapVariant: clampMatcapVariant(value?.matcapVariant, DEFAULT_MATCAP_VARIANT),
    flatUseVertexColors: clampBoolean(value?.flatUseVertexColors, DEFAULT_FLAT_USE_VERTEX_COLORS),
    ambientIntensity: clampNumber(value?.ambientIntensity, 0, 4, DEFAULT_AMBIENT_INTENSITY),
    directionalIntensity: clampNumber(value?.directionalIntensity, 0, 4, DEFAULT_DIRECTIONAL_INTENSITY),
    materialRoughness: clampNumber(value?.materialRoughness, 0, 1, DEFAULT_MATERIAL_ROUGHNESS),
    bakedAoIntensity: clampNumber(value?.bakedAoIntensity, 0, 2, DEFAULT_BAKED_OCCLUSION_INTENSITY),
    wireframeThicknessPx: clampNumber(value?.wireframeThicknessPx, 0.5, 6, DEFAULT_WIREFRAME_THICKNESS_PX),
    xrayOpacity: clampNumber(value?.xrayOpacity, 0.02, 0.85, DEFAULT_XRAY_OPACITY),
    heatmapMinAngle: clampNumber(value?.heatmapMinAngle, 0, 90, DEFAULT_HEATMAP_MIN_ANGLE),
    heatmapMaxAngle: clampNumber(value?.heatmapMaxAngle, 0, 90, DEFAULT_HEATMAP_MAX_ANGLE),
    heatmapColors: Array.isArray(value?.heatmapColors) && value.heatmapColors.length === 5
      ? value.heatmapColors
      : DEFAULT_HEATMAP_COLORS,
    meshColor: clampHexColor(value?.meshColor, DEFAULT_MESH_COLOR),
    hoverTintStrength: clampNumber(value?.hoverTintStrength, 0, 1, DEFAULT_HOVER_TINT_STRENGTH),
    selectedTintStrength: clampNumber(value?.selectedTintStrength, 0, 1, DEFAULT_SELECTED_TINT_STRENGTH),
  };
}

let cachedRawValue: string | null | undefined;
let cachedSnapshot: MeshAppearanceSettings = DEFAULT_MESH_APPEARANCE;

function settingsEqual(a: MeshAppearanceSettings, b: MeshAppearanceSettings): boolean {
  return a.shaderType === b.shaderType
    && a.configuredShaderType === b.configuredShaderType
    && a.matcapVariant === b.matcapVariant
    && a.flatUseVertexColors === b.flatUseVertexColors
    && a.ambientIntensity === b.ambientIntensity
    && a.directionalIntensity === b.directionalIntensity
    && a.materialRoughness === b.materialRoughness
    && a.bakedAoIntensity === b.bakedAoIntensity
    && a.wireframeThicknessPx === b.wireframeThicknessPx
    && a.xrayOpacity === b.xrayOpacity
    && a.heatmapMinAngle === b.heatmapMinAngle
    && a.heatmapMaxAngle === b.heatmapMaxAngle
    && a.meshColor === b.meshColor
    && a.hoverTintStrength === b.hoverTintStrength
    && a.selectedTintStrength === b.selectedTintStrength
    && a.heatmapColors.length === b.heatmapColors.length
    && a.heatmapColors.every((color, index) => color === b.heatmapColors[index]);
}

function cacheSettings(raw: string | null, next: MeshAppearanceSettings): MeshAppearanceSettings {
  cachedRawValue = raw;
  if (settingsEqual(cachedSnapshot, next)) {
    return cachedSnapshot;
  }
  cachedSnapshot = next;
  return cachedSnapshot;
}

export function getMeshAppearanceSnapshot(): MeshAppearanceSettings {
  if (typeof window === 'undefined') {
    return DEFAULT_MESH_APPEARANCE;
  }

  try {
    const raw = window.localStorage.getItem(MESH_APPEARANCE_STORAGE_KEY);
    if (raw === cachedRawValue) {
      return cachedSnapshot;
    }

    if (!raw) {
      return cacheSettings(raw, DEFAULT_MESH_APPEARANCE);
    }

    const parsed = JSON.parse(raw) as Partial<MeshAppearanceSettings>;
    return cacheSettings(raw, normalizeMeshAppearance(parsed));
  } catch {
    return cacheSettings(null, DEFAULT_MESH_APPEARANCE);
  }
}

export function getMeshAppearanceServerSnapshot(): MeshAppearanceSettings {
  return DEFAULT_MESH_APPEARANCE;
}

export function saveMeshAppearance(next: Partial<MeshAppearanceSettings>): MeshAppearanceSettings {
  const merged = normalizeMeshAppearance({
    ...getMeshAppearanceSnapshot(),
    ...next,
  });
  // `v` rides along for the records already in storage, which carry it.
  const mergedRaw = JSON.stringify({ v: 1, ...merged });

  if (typeof window !== 'undefined') {
    try {
      const currentRaw = window.localStorage.getItem(MESH_APPEARANCE_STORAGE_KEY);
      cacheSettings(currentRaw, merged);

      if (currentRaw !== mergedRaw) {
        window.localStorage.setItem(MESH_APPEARANCE_STORAGE_KEY, mergedRaw);
        cacheSettings(mergedRaw, merged);
        window.dispatchEvent(new CustomEvent(MESH_APPEARANCE_CHANGE_EVENT));
      }
    } catch {
      // Ignore localStorage write failures.
    }
  }

  return merged;
}

export function subscribeToMeshAppearance(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};

  const onChanged = () => listener();
  const onStorage = (event: StorageEvent) => {
    if (event.key === MESH_APPEARANCE_STORAGE_KEY) {
      listener();
    }
  };

  window.addEventListener(MESH_APPEARANCE_CHANGE_EVENT, onChanged as EventListener);
  window.addEventListener('storage', onStorage);

  return () => {
    window.removeEventListener(MESH_APPEARANCE_CHANGE_EVENT, onChanged as EventListener);
    window.removeEventListener('storage', onStorage);
  };
}
