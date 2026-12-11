import type {
  ComplexPluginDefinition,
  MaterialSettingsSource,
  PluginLocalMaterialSettingsAdapterContract,
} from '@/features/plugins/complexPluginContracts';
import { resolveDifferentialMaterialSettings } from '@/features/plugins/resolveDifferentialSettings';
import { CREALITY_PLUGIN_MANIFEST } from './pluginManifest';
import { CXDLPV4_FORMAT_DEFINITION } from './slicing/cxdlpv4FormatDefinition';
import cxdlpv4SimpleMaterialSettings from './materialSettings/settings_simple.json';
import cxdlpv4TwostageDiffMaterialSettings from './materialSettings/settings_twostage.diff.json';

function createCxdlpv4ModeSettingsAdapter(
  modeName: string,
  allModeSources: Record<string, MaterialSettingsSource>,
): PluginLocalMaterialSettingsAdapterContract {
  const source = allModeSources[modeName];
  if (!source) {
    throw new Error(`[Creality] Settings mode "${modeName}" not found in mode sources`);
  }
  const resolved = resolveDifferentialMaterialSettings(source, allModeSources);
  return {
    outputFormat: CXDLPV4_FORMAT_DEFINITION.outputFormat,
    ...resolved,
  };
}

const CXDLPV4_MODE_SOURCES: Record<string, MaterialSettingsSource> = {
  simple: cxdlpv4SimpleMaterialSettings as MaterialSettingsSource,
  twostage: cxdlpv4TwostageDiffMaterialSettings as MaterialSettingsSource,
};

const CXDLPV4_SIMPLE_ADAPTER = createCxdlpv4ModeSettingsAdapter('simple', CXDLPV4_MODE_SOURCES);
const CXDLPV4_TWOSTAGE_ADAPTER = createCxdlpv4ModeSettingsAdapter('twostage', CXDLPV4_MODE_SOURCES);

export const CREALITY_COMPLEX_PLUGIN_DEFINITION: ComplexPluginDefinition = {
  id: 'creality',
  manifest: CREALITY_PLUGIN_MANIFEST,
  capabilities: {
    networkOperations: false,
    uploadWithProgress: false,
    slicerEncoder: true,
    tauriRuntimePlugin: false,
  },
  slicingFormatsByOutput: {
    [CXDLPV4_FORMAT_DEFINITION.outputFormat]: CXDLPV4_FORMAT_DEFINITION,
  },
  localMaterialSettingsByOutput: {
    [CXDLPV4_FORMAT_DEFINITION.outputFormat]: CXDLPV4_TWOSTAGE_ADAPTER,
  },
  localMaterialSettingsByOutputAndMode: {
    [CXDLPV4_FORMAT_DEFINITION.outputFormat]: {
      simple: CXDLPV4_SIMPLE_ADAPTER,
      twostage: CXDLPV4_TWOSTAGE_ADAPTER,
    },
  },
};

export default CREALITY_COMPLEX_PLUGIN_DEFINITION;
