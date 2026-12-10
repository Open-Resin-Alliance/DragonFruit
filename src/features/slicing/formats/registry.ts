import type { PrinterOutputFormat, PrinterPreset } from '@/features/profiles/profileStore';
import type { ResolveSlicingFormatContext, SlicingFormatDefinition } from './types';
import { getBuiltinComplexPluginDefinitions } from '@/features/plugins/builtinComplexPlugins';
import { getProfileNetworkUiAdapter } from '@/features/plugins/pluginRegistry';
import { normalizeFormatVersion, normalizeSettingsMode } from '@/features/profiles/outputFormatUtils';
import { sideloadedOutputFormats } from '@/features/plugins/sideloadedFileTypeRegistry';
import { normalizeOutputFormat } from '@/features/profiles/outputFormatUtils';

/**
 * A sideloaded package's format, shaped like a definition so the slice path and
 * the settings that read definitions treat it like any other.
 *
 * The engine owns the real behaviour: the adapter registered for this extension
 * decides whether it wants runs or PNGs and what it writes. The fields below are
 * the ones a definition exists to carry in the renderer (identity, layer kind,
 * ownership), not a second source of truth.
 */
function resolveSideloadedSlicingFormat(
  outputFormat: PrinterOutputFormat,
): SlicingFormatDefinition | null {
  const token = normalizeOutputFormat(outputFormat);
  if (!token) return null;
  const match = sideloadedOutputFormats().find((format) => format.extension === token);
  if (!match) return null;
  return {
    id: token.replace(/^\./, ''),
    outputFormat: token,
    displayName: match.displayName,
    ownership: 'plugin',
    layerDataKind: 'png',
    pluginId: match.pluginId,
    rustModulePath: '',
    wasmExportName: '',
    supportsMultiTank: match.multiTank === true,
    formatVersions: match.formatVersions
      ?.filter((version) => version.id.trim().length > 0)
      .map((version) => ({
        value: version.id.trim(),
        label: version.label.trim() || version.id.trim(),
        isDefault: version.isDefault === true,
      })),
    fileExtensionFromVersion: match.fileExtensionFromVersion === true,
    fileExportable: match.fileExportable !== false,
    notes: 'Sideloaded plugin format: encoded by the package process.',
  };
}

function resolveBuiltinPluginSlicingFormat(
  outputFormat: PrinterOutputFormat,
  preferredPluginId?: string,
): SlicingFormatDefinition | null {
  if (preferredPluginId) {
    const preferred = getBuiltinComplexPluginDefinitions().find((definition) => definition.id === preferredPluginId);
    const preferredMatch = preferred?.slicingFormatsByOutput?.[outputFormat] as SlicingFormatDefinition | undefined;
    if (preferredMatch) return preferredMatch;
  }

  for (const definition of getBuiltinComplexPluginDefinitions()) {
    if (preferredPluginId && definition.id === preferredPluginId) continue;
    const formats = definition.slicingFormatsByOutput ?? {};
    const match = formats[outputFormat] as SlicingFormatDefinition | undefined;
    if (match) return match;
  }
  return null;
}

/**
 * Whether a format can carry more than one material. The printer profile's Material
 * Mode control only makes sense for those, so it is hidden everywhere else.
 */
export function outputFormatSupportsMultiTank(
  outputFormat: PrinterOutputFormat | string | null | undefined,
): boolean {
  if (!outputFormat) return false;
  const format = outputFormat as PrinterOutputFormat;
  const definition = resolveBuiltinPluginSlicingFormat(format) ?? resolveSideloadedSlicingFormat(format);
  return definition?.supportsMultiTank === true;
}

/**
 * Whether the sliced artifact for this format is something a user can keep.
 *
 * Formats backed by a device that only accepts network delivery answer false:
 * the bytes still exist for the uploader, but there is nothing to save.
 */
export function outputFormatIsFileExportable(
  outputFormat: PrinterOutputFormat | string | null | undefined,
): boolean {
  if (!outputFormat) return true;
  const definition = resolveBuiltinPluginSlicingFormat(outputFormat as PrinterOutputFormat)
    ?? resolveSideloadedSlicingFormat(outputFormat as PrinterOutputFormat);
  return definition?.fileExportable !== false;
}

/**
 * Whether a printer preset can only be driven over the network.
 *
 * The format decides, not the printer: a definition that is not file-exportable
 * exists solely to be delivered to the machine, so a local profile for it could
 * never produce anything a user can keep. The library therefore has to offer the
 * network connection flow instead of adding a file-based printer.
 */
export function printerPresetRequiresNetworkConnection(
  preset: Pick<PrinterPreset, 'display'> | null | undefined,
): boolean {
  if (!preset) return false;
  return !outputFormatIsFileExportable(preset.display?.outputFormat);
}

/**
 * Whether adding a preset has to run through Initial Setup — a variant choice or
 * a network connection — instead of creating the local profile directly.
 */
export function printerPresetNeedsInitialSetup(
  preset: Pick<PrinterPreset, 'display' | 'modelVariants' | 'modelVariantDetectPath'> | null | undefined,
): boolean {
  if (!preset) return false;
  if ((preset.modelVariants?.length ?? 0) > 0) return true;
  if (preset.modelVariantDetectPath) return true;
  return printerPresetRequiresNetworkConnection(preset);
}

export function outputFormatUsesPngLayers(outputFormat: PrinterOutputFormat | string | null | undefined): boolean {
  if (!outputFormat) return true;
  const format = outputFormat as PrinterOutputFormat;
  const definition = resolveBuiltinPluginSlicingFormat(format);
  if (!definition) return true;
  return definition.layerDataKind === 'png';
}

export function getAvailableOutputFormatOptions(): Array<{ value: PrinterOutputFormat; label: string }> {
  const formats = new Set<PrinterOutputFormat>();

  for (const definition of getBuiltinComplexPluginDefinitions()) {
    const pluginFormats = definition.slicingFormatsByOutput ?? {};
    for (const outputFormat of Object.keys(pluginFormats)) {
      if (typeof outputFormat === 'string' && outputFormat.trim().length > 0) {
        formats.add(outputFormat as PrinterOutputFormat);
      }
    }
  }

  // Installed packages add their encoder formats at runtime. Read here rather
  // than at module load: a package installed in this session has to appear in the
  // profile editor without a reload.
  const sideloadedLabels = new Map<string, string>();
  for (const format of sideloadedOutputFormats()) {
    formats.add(format.extension);
    // The picker names the format, not its versions: which file extension a
    // version writes is what the Format Version dropdown beside it says.
    sideloadedLabels.set(format.extension, format.displayName);
  }

  return Array.from(formats)
    .sort((a, b) => a.localeCompare(b))
    .map((format) => {
      const def = resolveBuiltinPluginSlicingFormat(format);
      return {
        value: format,
        label: def?.displayName ?? sideloadedLabels.get(format) ?? format,
      };
    });
}

/**
 * The definition a profile's output format resolves to, or `null` when no loaded
 * plugin claims that format.
 *
 * Null is a real answer and callers have to handle it: a format whose plugin is
 * missing cannot be encoded, and substituting another format's definition would
 * produce a file whose bytes disagree with its name. Every format DragonFruit can
 * write is declared by the plugin that writes it - there is no core format.
 */
export function resolveSlicingFormatDefinition(context: ResolveSlicingFormatContext): SlicingFormatDefinition | null {
  const format = context.printerProfile.display.outputFormat;
  const preferredPluginId = getProfileNetworkUiAdapter(context.printerProfile.networkSupport)?.pluginId;

  return (
    resolveBuiltinPluginSlicingFormat(format, preferredPluginId)
    ?? resolveSideloadedSlicingFormat(format)
  );
}

/** Resolves a format without a profile, for callers that only have the token. */
export function resolveSlicingFormatDefinitionByOutput(
  outputFormat: PrinterOutputFormat,
  preferredPluginId?: string,
): SlicingFormatDefinition | null {
  return (
    resolveBuiltinPluginSlicingFormat(outputFormat, preferredPluginId)
    ?? resolveSideloadedSlicingFormat(outputFormat)
  );
}

export function getAvailableFormatVersionOptions(
  outputFormat: PrinterOutputFormat | string | null | undefined,
  preferredPluginId?: string,
): Array<{ value: string; label: string; isDefault?: boolean }> {
  if (!outputFormat) return [];

  const definition = resolveSlicingFormatDefinitionByOutput(outputFormat as PrinterOutputFormat, preferredPluginId);
  return (definition?.formatVersions ?? []).map((entry) => ({
    value: entry.value,
    label: entry.label,
    isDefault: entry.isDefault,
  }));
}

export function resolveOutputFormatVersion(
  outputFormat: PrinterOutputFormat | string | null | undefined,
  requestedVersion: string | null | undefined,
  preferredPluginId?: string,
): string | undefined {
  const normalizedRequested = normalizeFormatVersion(requestedVersion);
  if (!outputFormat) return normalizedRequested;

  const options = getAvailableFormatVersionOptions(outputFormat, preferredPluginId);
  if (options.length === 0) {
    return normalizedRequested;
  }

  if (normalizedRequested) {
    const matched = options.find((entry) => entry.value.toLowerCase() === normalizedRequested.toLowerCase());
    if (matched) return matched.value;
  }

  const defaultOption = options.find((entry) => entry.isDefault);
  return (defaultOption ?? options[0])?.value;
}

export function getAvailableSettingsModeOptions(
  outputFormat: PrinterOutputFormat | string | null | undefined,
  preferredPluginId?: string,
): Array<{ value: string; label: string; isDefault?: boolean }> {
  if (!outputFormat) return [];

  const definition = resolveSlicingFormatDefinitionByOutput(outputFormat as PrinterOutputFormat, preferredPluginId);
  return (definition?.settingsModes ?? []).map((entry) => ({
    value: entry.value,
    label: entry.label,
    isDefault: entry.isDefault,
  }));
}

/**
 * Returns the file extension for a sliced output file.
 *
 * When the format declares `fileExtensionFromVersion`, the selected formatVersion
 * is the printer-specific extension (e.g. "pwmo", "pm7"). Otherwise the canonical
 * outputFormat itself is the extension (e.g. "ctb", "goo").
 */
export function resolveOutputFileExtension(
  outputFormat: PrinterOutputFormat | string | null | undefined,
  formatVersion?: string | null,
): string {
  const raw = (outputFormat ?? '').trim();
  const canonical = raw.startsWith('.') ? raw : `.${raw}`;
  if (canonical.length <= 1) return 'print';

  const formatVersionClean = (formatVersion ?? '').trim();
  if (formatVersionClean.length > 0) {
    const def = resolveSlicingFormatDefinitionByOutput(canonical as PrinterOutputFormat);
    if (def?.fileExtensionFromVersion) {
      return formatVersionClean;
    }
  }

  return canonical.replace(/^\./, '');
}

export function resolveOutputSettingsMode(
  outputFormat: PrinterOutputFormat | string | null | undefined,
  requestedMode: string | null | undefined,
  preferredPluginId?: string,
): string | undefined {
  const normalizedRequested = normalizeSettingsMode(requestedMode);
  if (!outputFormat) return normalizedRequested;

  const options = getAvailableSettingsModeOptions(outputFormat, preferredPluginId);
  if (options.length === 0) {
    return normalizedRequested;
  }

  if (normalizedRequested) {
    const matched = options.find((entry) => entry.value.toLowerCase() === normalizedRequested.toLowerCase());
    if (matched) return matched.value;
  }

  const defaultOption = options.find((entry) => entry.isDefault);
  return (defaultOption ?? options[0])?.value;
}
