import type { MaterialProfile, PrinterProfile } from '@/features/profiles/profileStore';
import { getProfileLocalMaterialSettingsAdapter } from '@/features/plugins/pluginRegistry';
import {
  resolveOutputFormatVersion,
  resolveOutputSettingsMode,
  resolveSlicingFormatDefinition,
} from '@/features/slicing/formats/registry';
import { resolveLayerSettingsFields } from '@/features/slicing/formats/layerSettingsFields';
import type { PngCompressionStrategy } from '@/components/settings/performancePreferences';
import { resolveEffectiveDitherPolicy, type DitherPolicyInput } from '@/features/slicing/resolveEffectiveDitherPolicy';
import type { SlicingFormatDefinition } from '@/features/slicing/formats/types';
import type { AntiAliasingLevel } from '@/features/slicing/tauri/nativeSlicerBridge';
import {
  findUnsupportedLayerSetting,
  parseLayerSettingsRanges,
  type LayerSettingsRange,
} from '@/features/slicing/layerSettingsRanges';
import {
  resolveSliceJobAntiAliasing,
  type SliceJobAntiAliasing,
  type SliceJobAntiAliasingRequest,
} from '@/features/slicing/sliceAntiAliasing';

/**
 * Slice-job assembly: printer profile, material profile and scene facts in, the
 * fields of the native slice job and its `metadata_json` out.
 *
 * Pure on purpose: no React, Tauri, `window` or THREE. The app's export and the
 * `scene slice` CLI both build their job here, so the two cannot drift. See
 * docs/dev/slice-job-assembly.md.
 */

// The app, not the engine: format encoders stamp this as the slicer that made the
// file. Left out when unknown (e.g. under tests) so no encoder writes a guess.
export const SLICER_IDENTITY = {
  name: 'DragonFruit',
  version: process.env.NEXT_PUBLIC_APP_VERSION || undefined,
};

const MAX_CANVAS_PIXELS = 24_000_000;

export type SliceRasterSettings = {
  widthPx: number;
  heightPx: number;
  sourceResolutionX: number;
  sourceResolutionY: number;
  xPackingMode: 'none' | 'rgb8_div3' | 'gray3_div2';
  mirrorX: boolean;
  mirrorY: boolean;
  layerHeightMm: number;
  totalLayers: number;
  tallestObjectHeightMm: number;
};

function resolvePluginPackedWidth(printerProfile: PrinterProfile): {
  widthPx: number;
  sourceResolutionX: number;
  sourceResolutionY: number;
  xPackingMode: 'none' | 'rgb8_div3' | 'gray3_div2';
} {
  const sourceResolutionX = Math.max(1, Math.round(printerProfile.display.resolutionX));
  const sourceResolutionY = Math.max(1, Math.round(printerProfile.display.resolutionY));

  const explicitBitDepth = Number(printerProfile.bitDepth?.bits);
  let bitDepth = Number.isFinite(explicitBitDepth) && explicitBitDepth > 0
    ? Math.round(explicitBitDepth)
    : 0;

  if (bitDepth <= 0) {
    const fingerprint = [
      printerProfile.name,
      printerProfile.manufacturer,
      printerProfile.officialPresetId,
      printerProfile.id,
    ]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .join(' ')
      .toLowerCase();

    if (/\b3\s*[-_ ]?bit\b|\b3b\b|16k3b|gray3/.test(fingerprint)) {
      bitDepth = 3;
    } else if (/\b8\s*[-_ ]?bit\b|\b8b\b|rgb8/.test(fingerprint)) {
      bitDepth = 8;
    } else {
      const divisibleBy2 = sourceResolutionX % 2 === 0;
      const divisibleBy3 = sourceResolutionX % 3 === 0;

      if (divisibleBy2 && !divisibleBy3) {
        bitDepth = 3;
      } else if (divisibleBy3 && !divisibleBy2) {
        bitDepth = 8;
      } else if (divisibleBy2 && divisibleBy3) {
        // Ambiguous resolution: prefer Mono/3-bit path for Athena-class NanoDLP printers.
        bitDepth = /rgb|color/.test(fingerprint) ? 8 : 3;
      } else {
        // Failsafe: NanoDLP path should remain packed; default to 3-bit packing.
        bitDepth = 3;
      }
    }
  }

  if (bitDepth === 8) {
    // NanoDLP RGB 8-bit path packs 3 subpixels into 1 RGB output pixel on X.
    return {
      widthPx: Math.max(1, Math.floor(sourceResolutionX / 3)),
      sourceResolutionX,
      sourceResolutionY,
      xPackingMode: 'rgb8_div3',
    };
  }

  if (bitDepth === 3) {
    // NanoDLP 3-bit path packs 2 source subpixels into 1 grayscale output pixel on X.
    return {
      widthPx: Math.max(1, Math.floor(sourceResolutionX / 2)),
      sourceResolutionX,
      sourceResolutionY,
      xPackingMode: 'gray3_div2',
    };
  }

  // Unknown/unsupported bit-depth values still default to 3-bit packed path for NanoDLP.
  return {
    widthPx: Math.max(1, Math.floor(sourceResolutionX / 2)),
    sourceResolutionX,
    sourceResolutionY,
    xPackingMode: 'gray3_div2',
  };
}

export function resolveSliceRasterSettings(options: {
  printerProfile: PrinterProfile;
  materialProfile: MaterialProfile;
}): SliceRasterSettings {
  const sourceResolutionX = Math.max(1, Math.round(options.printerProfile.display.resolutionX));
  const sourceResolutionY = Math.max(1, Math.round(options.printerProfile.display.resolutionY));

  const resolvedFormat = resolveSlicingFormatDefinition({
    printerProfile: options.printerProfile,
    materialProfile: options.materialProfile,
  });
  // Same rule as the orchestrator: an unresolved format is an error, never another
  // format's settings. `resolveSliceRasterSettings` is reached from the same export.
  if (!resolvedFormat) {
    throw new Error(
      `No encoder is installed for "${options.printerProfile.display.outputFormat}".`,
    );
  }
  const usesPluginOwnedEncoding = resolvedFormat.ownership === 'plugin';
  const xPackingStrategy = resolvedFormat.xPackingStrategy ?? 'none';

  const packed = xPackingStrategy === 'bitdepth-packed-x'
    ? resolvePluginPackedWidth(options.printerProfile)
    : {
      widthPx: sourceResolutionX,
      sourceResolutionX,
      sourceResolutionY,
      xPackingMode: 'none' as const,
    };

  let widthPx = packed.widthPx;
  let heightPx = packed.sourceResolutionY;

  const pixelCount = widthPx * heightPx;
  if (pixelCount > MAX_CANVAS_PIXELS && !usesPluginOwnedEncoding) {
    const scale = Math.sqrt(MAX_CANVAS_PIXELS / pixelCount);
    widthPx = Math.max(1, Math.floor(widthPx * scale));
    heightPx = Math.max(1, Math.floor(heightPx * scale));
  }

  const layerHeightMm = Math.max(0.001, Number(options.materialProfile.layerHeightMm) || 0.05);

  return {
    widthPx,
    heightPx,
    sourceResolutionX: packed.sourceResolutionX,
    sourceResolutionY: packed.sourceResolutionY,
    xPackingMode: packed.xPackingMode,
    mirrorX: options.printerProfile.display.mirrorX === true,
    mirrorY: options.printerProfile.display.mirrorY === true,
    layerHeightMm,
    totalLayers: 1,
    tallestObjectHeightMm: layerHeightMm,
  };
}

function setMetadataPathValue(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path
    .split('.')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  if (segments.length === 0) return;

  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    const existing = cursor[segment];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }

  cursor[segments[segments.length - 1]] = value;
}

function coerceLocalMaterialSettingValue(
  rawValue: string | number | boolean,
  kind: 'number' | 'integer' | 'text' | 'textfield' | 'boolean' | 'select',
): string | number | boolean {
  if (kind === 'boolean') {
    if (typeof rawValue === 'boolean') return rawValue;
    if (typeof rawValue === 'string') {
      const normalized = rawValue.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
    return Boolean(rawValue);
  }

  if (kind === 'number' || kind === 'integer') {
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return kind === 'integer' ? 0 : 0;
    return kind === 'integer' ? Math.round(parsed) : parsed;
  }

  return String(rawValue);
}

export function mergeMetadataOverridesIntoMetadata(
  metadataJson: string,
  outputFormat: string,
  materialProfile: MaterialProfile,
  settingsMode?: string,
  printerOutputFormat?: string,
): string {
  try {
    const parsed = JSON.parse(metadataJson) as Record<string, unknown>;

    if (settingsMode) {
      const printer = (parsed.printer ?? {}) as Record<string, unknown>;
      parsed.printer = {
        ...printer,
        settingsMode,
      };

      const exportNode = (parsed.export ?? {}) as Record<string, unknown>;
      const formatKey = outputFormat.replace(/^\./, '').toLowerCase();
      const formatNode = (exportNode[formatKey] ?? {}) as Record<string, unknown>;
      exportNode[formatKey] = {
        ...formatNode,
        settingsMode,
      };
      parsed.export = exportNode;
    }

    const adapter = getProfileLocalMaterialSettingsAdapter(printerOutputFormat ?? outputFormat, settingsMode)
      ?? getProfileLocalMaterialSettingsAdapter(outputFormat, settingsMode);
    const fieldSchema = adapter?.fields ?? [];
    if (fieldSchema.length > 0) {
      const localForOutput = materialProfile.localSettingsByOutput?.[printerOutputFormat ?? outputFormat]
        ?? materialProfile.localSettingsByOutput?.[outputFormat]
        ?? {};

      fieldSchema.forEach((field) => {
        if (field.kind === 'spacer') return;

        const fieldValue = Object.prototype.hasOwnProperty.call(localForOutput, field.key)
          ? localForOutput[field.key]
          : field.defaultValue;

        const coercedValue = coerceLocalMaterialSettingValue(
          fieldValue,
          field.kind,
        );

        const targetPath = (field.metadataPath?.trim() || `material.${field.key}`);
        setMetadataPathValue(parsed, targetPath, coercedValue);
      });
    }

    return JSON.stringify(parsed);
  } catch {
    return metadataJson;
  }
}

/**
 * Layer count for a scene whose highest point is `maxZMm`, clipped to the
 * printer's build height.
 */
export function resolveSliceLayerCount(options: {
  maxZMm: number;
  printerProfile: PrinterProfile;
  layerHeightMm: number;
}): { totalLayers: number; tallestObjectHeightMm: number } {
  const buildHeight = Math.max(0, options.maxZMm);
  const maxBuildHeight = Math.max(0, Number(options.printerProfile.buildVolumeMm.height) || 0);
  const tallestObjectHeightMm = Math.min(buildHeight, maxBuildHeight);
  const totalLayers = Math.max(1, Math.ceil(tallestObjectHeightMm / options.layerHeightMm));
  return { totalLayers, tallestObjectHeightMm };
}

type Vec3Like = { x: number; y: number; z: number };

/** A model as the job metadata names it. Plain numbers, so callers without THREE can build one. */
export type SliceJobManifestModel = {
  id: string;
  name: string;
  polygonCount: number;
  transform: { position: Vec3Like; rotation: Vec3Like; scale: Vec3Like };
};

export function describeSliceJobModel(model: {
  id: string;
  name: string;
  polygonCount: number;
  transform: { position: Vec3Like; rotation: Vec3Like; scale: Vec3Like };
}): SliceJobManifestModel {
  return {
    id: model.id,
    name: model.name,
    polygonCount: model.polygonCount,
    transform: {
      position: { x: model.transform.position.x, y: model.transform.position.y, z: model.transform.position.z },
      rotation: { x: model.transform.rotation.x, y: model.transform.rotation.y, z: model.transform.rotation.z },
      scale: { x: model.transform.scale.x, y: model.transform.scale.y, z: model.transform.scale.z },
    },
  };
}

/** What the job needs to know about the scene, once its geometry has been prepared. */
export type SliceJobScene = {
  totalLayers: number;
  tallestObjectHeightMm: number;
  models: SliceJobManifestModel[];
  layerSettingsRanges?: readonly LayerSettingsRange[];
};

/** The printer, material and scene nodes every slice-job manifest carries. */
export function buildSliceJobManifestNodes(options: {
  printerProfile: PrinterProfile;
  materialProfile: MaterialProfile;
  settings: SliceRasterSettings;
  scene: SliceJobScene;
}) {
  const { printerProfile, materialProfile, settings, scene } = options;
  return {
    slicer: SLICER_IDENTITY,
    printer: {
      id: printerProfile.id,
      name: printerProfile.name,
      resolutionX: printerProfile.display.resolutionX,
      resolutionY: printerProfile.display.resolutionY,
      buildVolumeMm: printerProfile.buildVolumeMm,
      bitDepth: printerProfile.bitDepth,
      outputFormat: printerProfile.display.outputFormat,
      formatVersion: printerProfile.display.formatVersion,
      mirrorX: printerProfile.display.mirrorX === true,
      mirrorY: printerProfile.display.mirrorY === true,
    },
    material: {
      id: materialProfile.id,
      name: materialProfile.name,
      // The plugin's manifest needs the manufacturer separately: `MaterialName`
      // is the material class the printer shows, and the resin's own name goes
      // to the print setting. Empty when the profile has no brand.
      brand: materialProfile.brand ?? '',
      // The resin family qualifies the name in the job list: "Standard Red".
      resinFamily: materialProfile.resinFamily ?? '',
      layerHeightMm: materialProfile.layerHeightMm,
      normalExposureSec: materialProfile.normalExposureSec,
      bottomExposureSec: materialProfile.bottomExposureSec,
      bottomLayerCount: materialProfile.bottomLayerCount,
      liftDistanceMm: materialProfile.liftDistanceMm,
      liftSpeedMmMin: materialProfile.liftSpeedMmMin,
      retractSpeedMmMin: materialProfile.retractSpeedMmMin,
    },
    effective: {
      widthPx: settings.widthPx,
      heightPx: settings.heightPx,
      sourceResolutionX: settings.sourceResolutionX,
      sourceResolutionY: settings.sourceResolutionY,
      xPackingMode: settings.xPackingMode,
      mirrorX: settings.mirrorX,
      mirrorY: settings.mirrorY,
      layerHeightMm: settings.layerHeightMm,
      totalLayers: scene.totalLayers,
      tallestObjectHeightMm: scene.tallestObjectHeightMm,
    },
    models: scene.models,
  };
}

/** The slice-job fields decided by the profiles, plus the metadata the encoders read. */
export type AssembledSliceJob = {
  outputFormat: string;
  formatVersion?: string;
  settingsMode?: string;
  sourceWidthPx: number;
  sourceHeightPx: number;
  widthPx: number;
  heightPx: number;
  xPackingMode: SliceRasterSettings['xPackingMode'];
  mirrorX: boolean;
  mirrorY: boolean;
  buildWidthMm: number;
  buildDepthMm: number;
  layerHeightMm: number;
  totalLayers: number;
  ditherEnabled: boolean;
  ditherBitDepth: number;
  ditherDeviceGamma: number;
  /** The anti-aliasing fields; see `resolveSliceJobAntiAliasing`. */
  antiAliasing: SliceJobAntiAliasing;
  /** How the format's encoder takes its layers, which decides the PNG compression. */
  layerDataKind: SlicingFormatDefinition['layerDataKind'];
  metadataJson: string;
};

/** Reject incompatible fields in every saved range, including shadowed and beyond-EOF ranges. */
export function assertSliceLayerSettingsSupported(
  ranges: readonly LayerSettingsRange[],
  format: SlicingFormatDefinition,
  formatVersion?: string,
): void {
  const unsupported = findUnsupportedLayerSetting(ranges, resolveLayerSettingsFields(format, formatVersion));
  if (!unsupported) return;
  const range = ranges.find((entry) => entry.id === unsupported.rangeId)!;
  const bounds = range.unit === 'mm'
    ? `height ${range.startMm}..${range.endMm} mm`
    : `layers ${range.startLayer}..${range.endLayer}`;
  throw new Error(
    `${format.displayName} (${format.outputFormat}, version ${formatVersion ?? 'default'}) cannot encode layer setting `
    + `"${unsupported.field}" in layer settings range "${range.id}" (${bounds}). `
    + 'Remove the override or select a supported printer.',
  );
}

/**
 * Builds the profile-driven part of a native slice job.
 *
 * `printerProfile` must be resolved the way the profile store holds it (build
 * volume filled in, for instance), not a raw preset. Mesh transport and plugin
 * metadata payloads stay with the caller.
 */
export function assembleSliceJob(options: {
  printerProfile: PrinterProfile;
  materialProfile: MaterialProfile;
  scene: SliceJobScene;
  /** The user's dithering choice, when the caller has one; see `resolveEffectiveDitherPolicy`. */
  dither?: Pick<DitherPolicyInput, 'ditherEnabled' | 'ditherBitDepth' | 'ditherDeviceGamma'>;
  /** The user's anti-aliasing choice, when the caller has one; see `resolveSliceJobAntiAliasing`. */
  antiAliasing?: SliceJobAntiAliasingRequest;
  createdAt?: Date;
}): AssembledSliceJob {
  const { printerProfile, materialProfile, scene } = options;
  const format = resolveSlicingFormatDefinition({ printerProfile, materialProfile });
  if (!format) {
    throw new Error(`No encoder is installed for "${printerProfile.display.outputFormat}".`);
  }

  const formatVersion = resolveOutputFormatVersion(format.outputFormat, printerProfile.display.formatVersion, format.pluginId);
  const layerSettingsRanges = parseLayerSettingsRanges(scene.layerSettingsRanges);
  assertSliceLayerSettingsSupported(layerSettingsRanges, format, formatVersion);
  const settings = resolveSliceRasterSettings({ printerProfile, materialProfile });
  const settingsMode = resolveOutputSettingsMode(format.outputFormat, printerProfile.display.settingsMode);
  const manifest = {
    version: 2,
    createdAt: (options.createdAt ?? new Date()).toISOString(),
    mode: 'wasm_solid_slice_v0',
    notes: [
      'Solid cross-sections are generated in Rust/WASM from transformed triangle meshes.',
      'Container packaging is encoded by plugin-owned format encoders.',
    ],
    ...buildSliceJobManifestNodes({ printerProfile, materialProfile, settings, scene }),
  };
  const dither = resolveEffectiveDitherPolicy({ printerProfile, materialProfile, ...options.dither });
  const metadata = JSON.parse(mergeMetadataOverridesIntoMetadata(
    JSON.stringify(manifest),
    format.outputFormat,
    materialProfile,
    settingsMode,
    printerProfile.display.outputFormat,
  )) as Record<string, unknown>;
  // The scene owns this root key, never a material or plugin default.
  if (layerSettingsRanges.length > 0) {
    metadata.layerSettingsRanges = layerSettingsRanges;
  } else {
    delete metadata.layerSettingsRanges;
  }

  return {
    outputFormat: format.outputFormat,
    formatVersion,
    settingsMode,
    sourceWidthPx: settings.sourceResolutionX,
    sourceHeightPx: settings.sourceResolutionY,
    widthPx: settings.widthPx,
    heightPx: settings.heightPx,
    xPackingMode: settings.xPackingMode,
    mirrorX: settings.mirrorX,
    mirrorY: settings.mirrorY,
    buildWidthMm: Math.max(1, printerProfile.buildVolumeMm.width),
    buildDepthMm: Math.max(1, printerProfile.buildVolumeMm.depth),
    layerHeightMm: settings.layerHeightMm,
    totalLayers: scene.totalLayers,
    ditherEnabled: dither.ditherEnabled,
    ditherBitDepth: dither.ditherBitDepth,
    ditherDeviceGamma: dither.ditherDeviceGamma,
    antiAliasing: resolveSliceJobAntiAliasing({
      printerProfile,
      materialProfile,
      layerHeightMm: settings.layerHeightMm,
      request: options.antiAliasing,
    }),
    layerDataKind: format.layerDataKind,
    metadataJson: JSON.stringify(metadata),
  };
}

type PngCompression = Exclude<PngCompressionStrategy, 'auto'>;

/**
 * The PNG compression a job encodes with. `auto` compresses harder once
 * anti-aliasing adds gray edge pixels, which would otherwise balloon the file.
 */
export function resolvePngCompressionStrategy(
  mode: PngCompressionStrategy,
  antiAliasingLevel: AntiAliasingLevel,
  outputUsesPngLayers: boolean,
): PngCompression {
  if (!outputUsesPngLayers) return 'fastest';
  if (mode !== 'auto') return mode;
  return antiAliasingLevel === 'Off' ? 'fastest' : 'balanced';
}

export function resolveContainerCompressionLevel(strategy: PngCompression): number {
  switch (strategy) {
    case 'fastest': return 1;
    case 'balanced': return 3;
    case 'smallest': return 6;
    case 'optimal': return 9;
    default: return 2;
  }
}

/**
 * The native slice job an assembled job becomes, short of the mesh, the
 * thumbnail and the output path. The app's export and `scene slice` both send
 * this, so the two hand the engine the same job for the same profiles.
 */
export function buildNativeSliceJob(assembled: AssembledSliceJob, options: {
  /** The performance setting; `auto` unless the user picked one. */
  pngCompressionMode: PngCompressionStrategy;
  /** Used when the anti-aliasing request did not decide `aaOnSupports`. */
  aaOnSupportsFallback: boolean;
  modelTriangleCount: number;
}) {
  const antiAliasing = assembled.antiAliasing;
  const pngCompressionStrategy = resolvePngCompressionStrategy(
    options.pngCompressionMode,
    antiAliasing.antiAliasingLevel,
    assembled.layerDataKind === 'png',
  );
  return {
    outputFormat: assembled.outputFormat,
    formatVersion: assembled.formatVersion,
    settingsMode: assembled.settingsMode,
    sourceWidthPx: assembled.sourceWidthPx,
    sourceHeightPx: assembled.sourceHeightPx,
    widthPx: assembled.widthPx,
    heightPx: assembled.heightPx,
    xPackingMode: assembled.xPackingMode,
    pngCompressionStrategy,
    antiAliasingLevel: antiAliasing.antiAliasingLevel,
    antiAliasingMode: antiAliasing.antiAliasingMode,
    blurBrushRadiusPx: antiAliasing.blurBrushRadiusPx,
    blurBrushKernel: antiAliasing.blurBrushKernel,
    blurBrushSigmaX: antiAliasing.blurBrushSigmaX,
    blurBrushSigmaY: antiAliasing.blurBrushSigmaY,
    zBlurRadiusLayers: antiAliasing.zBlurRadiusLayers,
    zBlurKernel: antiAliasing.zBlurKernel,
    zBlurSigma: antiAliasing.zBlurSigma,
    zBlendLookBack: antiAliasing.zBlendLookBack,
    zBlendMinimumAlphaPercent: antiAliasing.zBlendMinimumAlphaPercent,
    zBlendMaxAlphaPercent: antiAliasing.zBlendMaxAlphaPercent,
    zBlendCustomLut: antiAliasing.zBlendCustomLut,
    zaaKernel: antiAliasing.zaaKernel,
    zaaPattern: antiAliasing.zaaPattern,
    zaaDuplicateZ: antiAliasing.zaaDuplicateZ,
    aaOnSupports: antiAliasing.aaOnSupports ?? options.aaOnSupportsFallback,
    ...(antiAliasing.aaPreserveMaterialBoundaries !== undefined
      ? { aaPreserveMaterialBoundaries: antiAliasing.aaPreserveMaterialBoundaries }
      : {}),
    minimumAaAlphaPercent: antiAliasing.minimumAaAlphaPercent,
    mirrorX: assembled.mirrorX,
    mirrorY: assembled.mirrorY,
    ditherEnabled: assembled.ditherEnabled,
    ditherBitDepth: assembled.ditherBitDepth,
    ditherDeviceGamma: assembled.ditherDeviceGamma,
    modelTriangleCount: options.modelTriangleCount,
    containerCompressionLevel: resolveContainerCompressionLevel(pngCompressionStrategy),
    buildWidthMm: assembled.buildWidthMm,
    buildDepthMm: assembled.buildDepthMm,
    layerHeightMm: assembled.layerHeightMm,
    totalLayers: assembled.totalLayers,
    metadataJson: assembled.metadataJson,
  };
}

/** The native job's fields that the mesh, the thumbnail and the output path do not decide. */
export type NativeSliceJobFields = ReturnType<typeof buildNativeSliceJob>;
