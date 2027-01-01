import type { SlicingFormatDefinition } from '@/features/slicing/formats/types';

export const CXDLPV4_FORMAT_DEFINITION: SlicingFormatDefinition = {
  id: 'creality.cxdlpv4.v4',
  outputFormat: '.cxdlpv4',
  displayName: 'Creality CXDLPv4',
  ownership: 'plugin',
  layerDataKind: 'raw-mask',
  pluginId: 'creality',
  formatVersions: [
    { value: 'v4', label: 'CXDLP v4', isDefault: true },
  ],
  settingsModes: [
    { value: 'twostage', label: 'Two-Stage (TSMC)', isDefault: true },
    { value: 'simple', label: 'Simple' },
  ],
  rustModulePath: 'formats::cxdlpv4',
  wasmExportName: 'encode_cxdlpv4_container',
  notes: 'Native Creality CXDLPv4 binary encoder using 7-bit RLE layers and CRC-32 verification.',
};
