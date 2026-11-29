'use client';

import React from 'react';
import { Plural, Trans } from '@lingui/react/macro';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { createPortal } from 'react-dom';
import { useEscapeToClose } from '@/hotkeys/useEscapeToClose';
import { tankMaterialShape, tankMaterialValueMatches, tankMaterialsDisagree } from '@/features/profiles/tankMaterialCompatibility';
import { AlertTriangle, Box, Check, Crown, Square, ChevronDown, ChevronLeft, ChevronRight, Copy, Download, Edit3, FlaskConical, Frown, ImagePlus, Info, LayoutGrid, Link2, Lock, OctagonAlert, Plus, Printer, RefreshCw, Search, Trash2, Unlock, Upload, Wifi, WifiOff, X } from 'lucide-react';
import { Button, IconButton, IconChip, Spinner, FadeText } from '@/components/atoms';
import FleetManagement from '@/components/settings/FleetManagement';
import { NumberInput } from '@/components/ui/NumberInput';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { Tooltip } from '@/components/ui/Tooltip';
import {
  PrinterVariantPickerModal,
  type PrinterVariantPickerNetworkContext,
} from '@/components/printers/PrinterVariantPickerModal';
import {
  applyOfficialMaterialProfileUpdate,
  applyOfficialPrinterProfileUpdate,
  DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
  addMaterialProfile,
  addPrinterProfileFromPreset,
  disconnectPrinterNetworkDevice,
  duplicatePrinterProfileAsCustom,
  getActivePrinterProfile,
  getAvailablePrinterPresets,
  getLibraryPrinterPresets,
  getPrinterPresetVariants,
  getOfficialMaterialProfileUpdates,
  getOfficialPrinterProfileUpdates,
  getMaterialProfilesForPrinter,
  getProfileStoreSnapshot,
  getProfileStoreServerSnapshot,
  importPrinterBundle,
  removePrinterNetworkDevice,
  removeMaterialProfile,
  removePrinterProfile,
  movePrinterProfile,
  setActiveMaterialProfile,
  setActivePrinterProfile,
  setMaterialProfileLocked,
  selectPrinterNetworkDevice,
  subscribeToProfileStore,
  upsertPrinterNetworkDevice,
  updateMaterialProfile,
  updatePrinterNetworkConnectionStatus,
  updatePrinterNetworkSettings,
  updatePrinterProfile,
  type MaterialProfile,
  type PrinterNetworkDevice,
  type PrinterNetworkSupport,
  type PrinterOutputFormat,
  type PrinterPreset,
  type PrinterProfile,
} from '@/features/profiles/profileStore';
import {
  getAvailableProfileNetworkModes,
  getDefaultProfileNetworkUiAdapter,
  getRuntimeMaterialPresets,
  getProfileLocalMaterialSettingsAdapter,
  getProfileNetworkUiAdapter,
  type MaterialPreset,
} from '@/features/plugins/pluginRegistry';
import {
  getAvailableOutputFormatOptions,
  getAvailableFormatVersionOptions,
  outputFormatSupportsMultiTank,
  getAvailableSettingsModeOptions,
  resolveOutputFormatVersion,
  resolveOutputSettingsMode,
  printerPresetNeedsInitialSetup,
  printerPresetRequiresNetworkConnection,
} from '@/features/slicing/formats/registry';
import {
  getSideloadedOutputFormatsSnapshot,
  subscribeSideloadedFileTypes,
} from '@/features/plugins/sideloadedFileTypeRegistry';
import {
  getPrinterReachabilityServerSnapshot,
  getPrinterReachabilitySnapshot,
  subscribeToPrinterReachability,
} from '@/features/network/printerReachabilityStore';
import {
  pickOpenFilesWithNativeDialog,
  readPrintArtifactBytesFromPath,
  savePrintArtifactWithNativeDialog,
} from '@/features/slicing/tauri/nativeSlicerBridge';
import {
  buildAdvancedRemoteMaterialSections,
  buildBasicRemoteMaterialSections,
  buildRemoteMaterialChips,
  buildSortedRemoteMaterialDraftEntries,
  formatRemoteMaterialFieldLabel,
  isLikelyNumericRemoteMaterialField,
  type RemoteMaterialEditDraft,
  type RemoteMaterialProfile,
} from '@/features/plugins/remoteMaterialUiUtils';
import { pluginNetworkFetch } from '@/utils/pluginNetworkBridge';
import { stripFamilyPrefix } from '@/utils/materialLabel';
import {
  RESIN_FAMILY_COLOR,
  RESIN_FAMILY_OPTIONS,
  CURRENCY_OPTIONS,
  type MaterialDraft,
  type LocalSettingsByOutputDraft,
  FieldTagChip,
  LabeledInput,
  LabeledNumberInput,
  LabeledTwoStageNumberInput,
  LabeledSelectInput,
  LabeledToggleInput,
  DefaultOptionChip,
  MODIFIED_FIELD_STYLE,
  LabeledResinFamilySelect,
  LabeledCurrencySelect,
  MaterialProfileFormSections,
  MaterialAntiAliasingSection,
  MaterialProfileIdentitySection,
  PluginLocalMaterialSettingsSections,
  ReplacementMaterialEditorShell,
  clampNonNegativeNumber,
} from './profileFormAtoms';

const tankMaterialsMatchMessage = msg({
  message: 'Tank materials have compatible settings.',
  comment: 'Tooltip on the green link between two Multi-Tank tank labels whose materials agree.',
});
function materialSharingPrinters(printers: PrinterProfile[], ownerId: string | undefined): PrinterProfile[] {
  const owner = ownerId ? printers.find((printer) => printer.id === ownerId) : undefined;
  if (!owner) return printers;
  return printers.filter((printer) => printer.id === owner.id || (
    printer.display.outputFormat === owner.display.outputFormat
    && (printer.display.settingsMode ?? '') === (owner.display.settingsMode ?? '')
  ));
}

const materialOwnedByMessage = (ownerName: string) => msg`Owned by ${ownerName}`;
const materialSharedWithMessage = (machineNames: string) => msg`Shared with ${machineNames}`;
const tankMaterialsMismatchMessage = msg({
  message: 'Tank materials have incompatible settings. Please click to resolve mismatches.',
  comment: 'Tooltip on the warning between two Multi-Tank tank labels whose materials would print different layer stacks.',
});
/** Module scope so React Compiler does not rename the interpolated material name. */
const tankMaterialSettingsMessage = (materialName: string) => msg`Use ${materialName}`;

/** The material's full display name: brand, resin family and name, as the tank menu reads it. */
function fullMaterialName(material: Pick<MaterialProfile, 'name' | 'brand' | 'resinFamily'>): string {
  const name = material.name.trim();
  const brand = material.brand.trim();
  const family = RESIN_FAMILY_OPTIONS.find((option) => option.value === material.resinFamily)?.label;
  const nameWithFamily = family && !name.toLowerCase().startsWith(family.toLowerCase())
    ? `${family} ${name}`
    : name;
  if (!brand || nameWithFamily.toLowerCase().startsWith(brand.toLowerCase())) return nameWithFamily;
  return `${brand} ${nameWithFamily}`;
}


type ProfileSettingsModalProps = {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: 'printer' | 'material';
  openPrinterLibraryToken?: number;
  openNetworkSettingsToken?: number;
  openMaterialAntiAliasingToken?: number;
};

type DeleteConfirmTarget =
  | { kind: 'printer'; id: string; name: string }
  | { kind: 'material'; id: string; name: string };

type RemoteMaterialsCacheEntry = {
  materials: RemoteMaterialProfile[];
  selectedMaterialId: string;
  fetchedAt: number;
};


const REMOTE_MATERIAL_BY_PRINTER_STORAGE_KEY = 'dragonfruit.network.remoteMaterialByPrinter.v1';
const MATERIAL_EDITOR_TAB_BY_PRINTER_STORAGE_KEY = 'dragonfruit.materialSettings.activeTabByPrinterProfile.v1';

function readRemoteMaterialByPrinter(): Record<string, string> {
  try {
    const raw = localStorage.getItem(REMOTE_MATERIAL_BY_PRINTER_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
        result[k.trim()] = v.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeRemoteMaterialByPrinter(printerId: string, materialId: string): void {
  try {
    const current = readRemoteMaterialByPrinter();
    const next = { ...current, [printerId]: materialId };
    localStorage.setItem(REMOTE_MATERIAL_BY_PRINTER_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function readMaterialEditorTabByPrinter(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(MATERIAL_EDITOR_TAB_BY_PRINTER_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [printerId, tabId] of Object.entries(parsed)) {
      if (typeof printerId === 'string' && typeof tabId === 'string' && printerId.trim() && tabId.trim()) {
        result[printerId.trim()] = tabId.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeMaterialEditorTabByPrinter(printerId: string, tabId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const next = { ...readMaterialEditorTabByPrinter(), [printerId]: tabId };
    window.localStorage.setItem(MATERIAL_EDITOR_TAB_BY_PRINTER_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

const WEBCAM_ROTATION_OPTIONS = [
  { value: '0', label: '0°' },
  { value: '90', label: '90°' },
  { value: '180', label: '180°' },
  { value: '270', label: '270°' },
];

function normalizeNetworkDiscoveryName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeNetworkDiscoveryToken(value: unknown): string {
  return normalizeNetworkDiscoveryName(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function looksLikeGenericNetworkDiscoveryName(
  value: unknown,
  options?: {
    modeLabel?: string;
    networkSupport?: string | null;
    printerModel?: string;
  },
): boolean {
  const normalized = normalizeNetworkDiscoveryToken(value);
  if (!normalized) return true;

  const modeLabel = normalizeNetworkDiscoveryToken(options?.modeLabel);
  const networkSupport = normalizeNetworkDiscoveryToken(options?.networkSupport);
  const printerModel = normalizeNetworkDiscoveryToken(options?.printerModel);

  const genericCandidates = new Set<string>([
    'printer',
    networkSupport,
    networkSupport ? `${networkSupport} printer` : '',
    modeLabel,
    modeLabel ? `${modeLabel} printer` : '',
    printerModel,
  ].filter((candidate) => candidate.length > 0));

  if (genericCandidates.has(normalized)) return true;

  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length <= 2 && normalized.endsWith(' printer')) return true;

  return false;
}

function resolveNetworkDiscoveryDisplayName(options: {
  printerName?: unknown;
  hostName?: unknown;
  printerModel?: unknown;
  modeLabel?: string;
  networkSupport?: string | null;
  fallbackName: string;
}): string {
  const printerName = normalizeNetworkDiscoveryName(options.printerName);
  const hostName = normalizeNetworkDiscoveryName(options.hostName);
  const printerModel = normalizeNetworkDiscoveryName(options.printerModel);

  const genericContext = {
    modeLabel: options.modeLabel,
    networkSupport: options.networkSupport,
    printerModel,
  };

  const preferredPrinterName = printerName && !looksLikeGenericNetworkDiscoveryName(printerName, genericContext)
    ? printerName
    : '';
  if (preferredPrinterName) return preferredPrinterName;

  const preferredHostName = hostName && !looksLikeGenericNetworkDiscoveryName(hostName, genericContext)
    ? hostName
    : '';
  if (preferredHostName) return preferredHostName;

  return printerName || hostName || options.fallbackName;
}

function resolveOfficialPresetIdFromProfile(profile: PrinterProfile): string | null {
  if (profile.officialPresetId && profile.officialPresetId.trim().length > 0) {
    return profile.officialPresetId.trim();
  }
  if (typeof profile.id === 'string' && profile.id.startsWith('printer-default-')) {
    return profile.id.slice('printer-default-'.length);
  }
  return null;
}

type BuildDimensionEditMode = 'manual' | 'auto';
type PrinterRailViewMode = 'profiles' | 'fleet';
type ManualBuildDimensions = {
  width: number;
  depth: number;
};

function computeBuildDimensionMm(resolutionPx: number, pixelSizeUm: number): number {
  const safeResolution = Math.max(1, Math.round(resolutionPx));
  const safePixelSize = Math.max(0.001, Number(pixelSizeUm) || 0.001);
  return Number(((safeResolution * safePixelSize) / 1000).toFixed(3));
}

/**
 * Tooltip for a profile whose contributing plugin was removed. Module scope on
 * purpose: an interpolated message inside a component desyncs from the catalog when
 * React Compiler renames the local.
 */
const missingPluginMessage = (pluginName: string) => msg`The "${pluginName}" plugin is missing.`;

function resolveDefaultLocalSettingsForOutput(
  outputFormat: string,
  settingsMode?: string,
): LocalSettingsByOutputDraft {
  const adapter = getProfileLocalMaterialSettingsAdapter(outputFormat, settingsMode);
  if (!adapter) return {};

  const normalizedOutput = outputFormat.trim().toLowerCase();
  const defaults: Record<string, string | number | boolean> = {};
  adapter.fields.forEach((field) => {
    defaults[field.key] = field.defaultValue;
  });

  return Object.keys(defaults).length > 0 ? { [normalizedOutput]: defaults } : {};
}

function mergeWithLocalSettingsDefaults(
  outputFormat: string,
  settingsMode: string | undefined,
  source?: MaterialProfile['localSettingsByOutput'],
): LocalSettingsByOutputDraft {
  const normalizedOutput = outputFormat.trim().toLowerCase();
  const existing = source && typeof source === 'object' ? source : {};
  const base: LocalSettingsByOutputDraft = Object.entries(existing).reduce<LocalSettingsByOutputDraft>((acc, [key, value]) => {
    if (!value || typeof value !== 'object') return acc;
    acc[key.trim().toLowerCase()] = { ...(value as Record<string, string | number | boolean>) };
    return acc;
  }, {});

  const adapter = getProfileLocalMaterialSettingsAdapter(normalizedOutput, settingsMode);
  if (!adapter) return base;

  const outputValues = { ...(base[normalizedOutput] ?? {}) };
  adapter.fields.forEach((field) => {
    if (!Object.prototype.hasOwnProperty.call(outputValues, field.key)) {
      outputValues[field.key] = field.defaultValue;
    }
  });
  base[normalizedOutput] = outputValues;

  return base;
}

export function ProfileSettingsModal({
  isOpen,
  onClose,
  initialTab = 'printer',
  openPrinterLibraryToken = 0,
  openNetworkSettingsToken = 0,
  openMaterialAntiAliasingToken = 0,
}: ProfileSettingsModalProps) {
  const logNetworkScanDebug = React.useCallback((scope: string, details: Record<string, unknown>) => {
    try {
      console.info(`[NetworkSettings][AutoScan][${scope}]`, details);
    } catch {
      // no-op
    }
  }, []);

  const profileState = React.useSyncExternalStore(subscribeToProfileStore, getProfileStoreSnapshot, getProfileStoreServerSnapshot);
  const { _ } = useLingui();
  const [selectedPrinterId, setSelectedPrinterId] = React.useState<string | null>(null);
  const lastSyncedActivePrinterRef = React.useRef<string | null>(null);
  const [selectedMaterialId, setSelectedMaterialId] = React.useState<string | null>(null);
  const [selectedManufacturer, setSelectedManufacturer] = React.useState<string | null>(null);
  const [selectedResinFamily, setSelectedResinFamily] = React.useState<MaterialProfile['resinFamily'] | null>(null);
  const [isCreateMaterialOpen, setIsCreateMaterialOpen] = React.useState(false);
  const [showMaterialPresetPicker, setShowMaterialPresetPicker] = React.useState(false);
  const [showMaterialLibraryExplainer, setShowMaterialLibraryExplainer] = React.useState(false);
  const [dontShowMaterialLibraryExplainerAgain, setDontShowMaterialLibraryExplainerAgain] = React.useState(false);
  const [materialPresetSearch, setMaterialPresetSearch] = React.useState('');
  const [selectedMaterialPresetBrand, setSelectedMaterialPresetBrand] = React.useState<string>('');
  const [selectedMaterialPresetLayerHeight, setSelectedMaterialPresetLayerHeight] = React.useState<number | null>(null);
  const [isMaterialBrandExpanded, setIsMaterialBrandExpanded] = React.useState(true);
  const [isMaterialEditorOpen, setIsMaterialEditorOpen] = React.useState(false);
  const [materialEditorTab, setMaterialEditorTab] = React.useState<string>('meta');
  const [showOfficialLockDialog, setShowOfficialLockDialog] = React.useState(false);
  const [officialLockedProfileId, setOfficialLockedProfileId] = React.useState<string | null>(null);
  const [showOfficialMaterialLockDialog, setShowOfficialMaterialLockDialog] = React.useState(false);
  const [materialLockDialogIsOfficial, setMaterialLockDialogIsOfficial] = React.useState(true);
  const [isNetworkSettingsOpen, setIsNetworkSettingsOpen] = React.useState(false);
  const [isAddingNetworkPrinter, setIsAddingNetworkPrinter] = React.useState(false);
  const [networkDiscoveryEnabled, setNetworkDiscoveryEnabled] = React.useState(true);
  const [networkIpAddress, setNetworkIpAddress] = React.useState('');
  const [isNetworkScanning, setIsNetworkScanning] = React.useState(false);
  const [networkScanProgressPct, setNetworkScanProgressPct] = React.useState(0);
  const [networkScanPhaseLabel, setNetworkScanPhaseLabel] = React.useState('');
  const [isNetworkConnecting, setIsNetworkConnecting] = React.useState(false);
  const [networkConnectionMessage, setNetworkConnectionMessage] = React.useState('');
  const [discoveredPrinters, setDiscoveredPrinters] = React.useState<Array<{ id: string; name: string; ipAddress: string; status: 'online' | 'reachable' }>>([]);
  const [cachedDiscoveredPrinters, setCachedDiscoveredPrinters] = React.useState<Array<{ id: string; name: string; ipAddress: string; status: 'online' | 'reachable' }>>([]);
  const [remoteMaterials, setRemoteMaterials] = React.useState<RemoteMaterialProfile[]>([]);
  const [isLoadingRemoteMaterials, setIsLoadingRemoteMaterials] = React.useState(false);
  const [remoteMaterialsError, setRemoteMaterialsError] = React.useState<string | null>(null);
  const [selectedRemoteMaterialId, setSelectedRemoteMaterialId] = React.useState<string>('');
  const [isRemoteMaterialEditDialogOpen, setIsRemoteMaterialEditDialogOpen] = React.useState(false);
  const [remoteMaterialEditTab, setRemoteMaterialEditTab] = React.useState<'basic' | 'advanced'>('basic');
  const [isSavingRemoteMaterialEdit, setIsSavingRemoteMaterialEdit] = React.useState(false);
  const [remoteMaterialEditDraft, setRemoteMaterialEditDraft] = React.useState<RemoteMaterialEditDraft>({});
  const [deleteConfirmTarget, setDeleteConfirmTarget] = React.useState<DeleteConfirmTarget | null>(null);
  const [tankMismatchPair, setTankMismatchPair] = React.useState<{ leftId: string; rightId: string } | null>(null);
  const [editMaterialDraft, setEditMaterialDraft] = React.useState<MaterialDraft>({
    name: 'Standard 405nm',
    brand: 'Default',
    currencyCode: 'USD',
    bottlePrice: 24.99,
    bottleCapacityMl: 1000,
    resinFamily: 'standard',
    scaleCompensationPct: { x: 0, y: 0, z: 0 },
    layerHeightMm: 0.05,
    normalExposureSec: 2.5,
    bottomExposureSec: 28,
    bottomLayerCount: 5,
    liftDistanceMm: 6,
    liftSpeedMmMin: 60,
    retractSpeedMmMin: 150,
    minimumAaAlphaPercent: 35,
    antiAliasingSettings: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
  });
  const [newMaterialDraft, setNewMaterialDraft] = React.useState<Omit<MaterialProfile, 'id' | 'printerProfileId'>>({
    name: 'New Material',
    brand: 'Default',
    currencyCode: 'USD',
    bottlePrice: 0,
    bottleCapacityMl: 1000,
    resinFamily: 'standard',
    scaleCompensationPct: { x: 0, y: 0, z: 0 },
    layerHeightMm: 0.05,
    normalExposureSec: 2.5,
    bottomExposureSec: 28,
    bottomLayerCount: 5,
    liftDistanceMm: 6,
    liftSpeedMmMin: 60,
    retractSpeedMmMin: 150,
    minimumAaAlphaPercent: 35,
    antiAliasingSettings: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
  });
  const [editMaterialLocalSettingsByOutput, setEditMaterialLocalSettingsByOutput] = React.useState<LocalSettingsByOutputDraft>({});
  const [newMaterialLocalSettingsByOutput, setNewMaterialLocalSettingsByOutput] = React.useState<LocalSettingsByOutputDraft>({});
  const [isEditingPrinter, setIsEditingPrinter] = React.useState(false);
  const [uploadTargetPrinterId, setUploadTargetPrinterId] = React.useState<string | null>(null);
  const [showPresetPicker, setShowPresetPicker] = React.useState(false);
  const [presetSearch, setPresetSearch] = React.useState('');
  const [selectedPresetManufacturer, setSelectedPresetManufacturer] = React.useState<string>('');
  const [selectedLibraryPresetIds, setSelectedLibraryPresetIds] = React.useState<Set<string>>(new Set());
  const [variantChooserPreset, setVariantChooserPreset] = React.useState<PrinterPreset | null>(null);
  const [selectedLibraryMaterialKeys, setSelectedLibraryMaterialKeys] = React.useState<Set<string>>(new Set());
  const [manualBuildDimensionsByPrinterId, setManualBuildDimensionsByPrinterId] = React.useState<Record<string, ManualBuildDimensions>>({});
  const [printerRailViewMode, setPrinterRailViewMode] = React.useState<PrinterRailViewMode>('profiles');
  const [isEditFleetUnitModalOpen, setIsEditFleetUnitModalOpen] = React.useState(false);
  const [editingFleetUnitId, setEditingFleetUnitId] = React.useState<string | null>(null);
  const [editingFleetUnitNickname, setEditingFleetUnitNickname] = React.useState('');
  const [editingFleetUnitImageDataUrl, setEditingFleetUnitImageDataUrl] = React.useState<string | null>(null);
  const [showPrinterUpdateDiffModal, setShowPrinterUpdateDiffModal] = React.useState(false);
  const [printerDragId, setPrinterDragId] = React.useState<string | null>(null);
  const imageUploadInputRef = React.useRef<HTMLInputElement | null>(null);
  const fleetUnitImageUploadInputRef = React.useRef<HTMLInputElement | null>(null);
  const printerReachabilityByDeviceId = React.useSyncExternalStore(
    subscribeToPrinterReachability,
    getPrinterReachabilitySnapshot,
    getPrinterReachabilityServerSnapshot,
  );
  const [isLightTheme, setIsLightTheme] = React.useState<boolean>(() => {
    if (typeof document === 'undefined') return false;
    const explicitTheme = document.documentElement.getAttribute('data-theme');
    if (explicitTheme === 'light') return true;
    if (explicitTheme === 'dark') return false;
    return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: light)').matches;
  });

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const resolveLightTheme = () => {
      const explicitTheme = document.documentElement.getAttribute('data-theme');
      if (explicitTheme === 'light') return true;
      if (explicitTheme === 'dark') return false;
      return window.matchMedia('(prefers-color-scheme: light)').matches;
    };

    const syncTheme = () => setIsLightTheme(resolveLightTheme());
    syncTheme();

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.attributeName === 'data-theme') {
          syncTheme();
          return;
        }
      }
    });

    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', syncTheme);
    } else {
      mediaQuery.addListener(syncTheme);
    }

    return () => {
      observer.disconnect();
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', syncTheme);
      } else {
        mediaQuery.removeListener(syncTheme);
      }
    };
  }, []);

  const availablePrinterPresets = React.useMemo(() => getAvailablePrinterPresets(), [profileState]);
  // Library grid shows family presets only; hidden variants remain available
  // for the networkFilter-hint resolution above via `availablePrinterPresets`.
  const libraryPrinterPresets = React.useMemo(() => getLibraryPrinterPresets(), [profileState]);
  const variantChooserVariants = React.useMemo(
    () => (variantChooserPreset ? getPrinterPresetVariants(variantChooserPreset.presetId) : []),
    [variantChooserPreset],
  );
  const officialPrinterUpdates = React.useMemo(() => getOfficialPrinterProfileUpdates(profileState), [profileState]);
  const officialPrinterUpdateIds = React.useMemo(
    () => new Set(officialPrinterUpdates.map((update) => update.printerProfileId)),
    [officialPrinterUpdates],
  );
  const officialMaterialUpdates = React.useMemo(() => getOfficialMaterialProfileUpdates(profileState), [profileState]);

  const presetManufacturers = React.useMemo(() => {
    const uniq = new Set(libraryPrinterPresets.map((preset) => preset.manufacturer));
    const sorted = Array.from(uniq)
      .filter(m => m.toLowerCase() !== 'generic')
      .sort((a, b) => a.localeCompare(b));
    const generic = Array.from(uniq).filter(m => m.toLowerCase() === 'generic');
    return [...sorted, ...generic];
  }, [libraryPrinterPresets]);

  const filteredPrinterPresets = React.useMemo(() => {
    const search = presetSearch.trim().toLowerCase();
    return libraryPrinterPresets.filter((preset) => {
      const manufacturerMatch = search.length > 0 || preset.manufacturer === selectedPresetManufacturer;
      const searchMatch =
        search.length === 0
        || preset.name.toLowerCase().includes(search)
        || preset.manufacturer.toLowerCase().includes(search)
        || (preset.family ?? '').toLowerCase().includes(search);
      return manufacturerMatch && searchMatch;
    });
  }, [libraryPrinterPresets, presetSearch, selectedPresetManufacturer]);

  const isSearching = presetSearch.trim().length > 0;

  const groupedFilteredPrinterPresets = React.useMemo(() => {
    const grouped = new Map<string, typeof filteredPrinterPresets>();
    // Track first-appearance order so families display in manifest order.
    const familyOrder = new Map<string, number>();
    filteredPrinterPresets.forEach((preset) => {
      const family = (preset.family ?? '').trim() || 'Other';
      const current = grouped.get(family);
      if (current) {
        current.push(preset);
      } else {
        grouped.set(family, [preset]);
        familyOrder.set(family, familyOrder.size);
      }
    });

    return Array.from(grouped.entries())
      .sort(([a], [b]) => (familyOrder.get(a) ?? 999) - (familyOrder.get(b) ?? 999))
      .map(([family, presets]) => ({ family, presets }));
  }, [filteredPrinterPresets, selectedPresetManufacturer]);

  const addedOfficialPresetIds = React.useMemo(() => {
    const set = new Set<string>();
    profileState.printerProfiles.forEach((profile) => {
      if (!profile.isOfficial) return;
      const presetId = resolveOfficialPresetIdFromProfile(profile);
      if (presetId) set.add(presetId);
    });
    return set;
  }, [profileState.printerProfiles]);

  // Initialize first manufacturer selection when presetManufacturers becomes available
  React.useLayoutEffect(() => {
    if (selectedPresetManufacturer === '' && presetManufacturers.length > 0) {
      setSelectedPresetManufacturer(presetManufacturers[0]);
    }
  }, [presetManufacturers, selectedPresetManufacturer]);

  const selectedPrinter = React.useMemo(() => {
    if (profileState.printerProfiles.length === 0) return null;
    const fallback = getActivePrinterProfile(profileState);
    if (!selectedPrinterId) return fallback;
    return profileState.printerProfiles.find((profile) => profile.id === selectedPrinterId) ?? fallback;
  }, [profileState, selectedPrinterId]);

  const printerDitherBitDepth = React.useMemo<number | null>(() => {
    const printerBitDepth = Number(selectedPrinter?.bitDepth?.bits);
    if (!Number.isFinite(printerBitDepth) || printerBitDepth <= 0) {
      return null;
    }
    // 8-bit (or higher) displays don't need dithering.
    if (Math.round(printerBitDepth) >= 8) return null;
    return Math.max(2, Math.min(7, Math.round(printerBitDepth)));
  }, [selectedPrinter?.bitDepth?.bits]);

  // Raw declared depth: lets the AA section tell an 8-bit-or-deeper panel (where
  // dithering is forced off) apart from a printer that declares nothing.
  const printerPanelBitDepth = React.useMemo<number | null>(() => {
    const printerBitDepth = Number(selectedPrinter?.bitDepth?.bits);
    if (!Number.isFinite(printerBitDepth) || printerBitDepth <= 0) return null;
    return Math.round(printerBitDepth);
  }, [selectedPrinter?.bitDepth?.bits]);

  // Reinstalling a package can add output versions to a format; the profile
  // editor has to re-read the snapshot when that happens.
  const sideloadedFormats = React.useSyncExternalStore(
    subscribeSideloadedFileTypes,
    getSideloadedOutputFormatsSnapshot,
    getSideloadedOutputFormatsSnapshot,
  );
  const supportsMultiTankFormat = React.useMemo(() => {
    // The plugin format registry is loaded after the profile store on a cold start,
    // so this has to recompute when that snapshot arrives instead of pinning the
    // answer to the extension string alone.
    void sideloadedFormats;
    return outputFormatSupportsMultiTank(selectedPrinter?.display.outputFormat);
  }, [selectedPrinter?.display.outputFormat, sideloadedFormats]);
  // Multi-Tank assigns materials per tank; the Material Settings list is then a
  // library, not a chooser, so rows carry no selection of their own.
  const multiTankMaterialPicker = supportsMultiTankFormat && selectedPrinter?.materialMode === 'multiTank';
  const selectedFormatVersionOptions = React.useMemo(() => {
    if (!selectedPrinter) return [] as Array<{ value: string; label: string; isDefault?: boolean }>;
    void sideloadedFormats;
    return getAvailableFormatVersionOptions(selectedPrinter.display.outputFormat);
  }, [selectedPrinter, sideloadedFormats]);

  const selectedResolvedFormatVersion = React.useMemo(() => {
    if (!selectedPrinter) return undefined;
    return resolveOutputFormatVersion(
      selectedPrinter.display.outputFormat,
      selectedPrinter.display.formatVersion,
    );
  }, [selectedPrinter]);

  // Which official profile this is, so the editable fields can say what the preset
  // shipped and flag the ones the user changed away from it.
  const selectedOfficialPreset = React.useMemo(() => {
    if (!selectedPrinter?.isOfficial) return null;
    const presetId = typeof selectedPrinter.officialPresetId === 'string'
      ? selectedPrinter.officialPresetId.trim()
      : '';
    if (!presetId) return null;
    return availablePrinterPresets.find((preset) => preset.presetId === presetId) ?? null;
  }, [availablePrinterPresets, selectedPrinter]);

  const officialFieldDefaults = React.useMemo(() => {
    if (!selectedOfficialPreset) return null;
    const display = selectedOfficialPreset.display as {
      formatVersion?: unknown;
      settingsMode?: unknown;
      webcamRotationDeg?: unknown;
      webcamOrientation?: unknown;
    } & typeof selectedOfficialPreset.display;
    const rotation = Number(display.webcamRotationDeg ?? display.webcamOrientation);
    const formatVersion = typeof display.formatVersion === 'string' && display.formatVersion.trim().length > 0
      ? display.formatVersion.trim()
      : undefined;
    const settingsMode = typeof display.settingsMode === 'string' && display.settingsMode.trim().length > 0
      ? display.settingsMode.trim()
      : undefined;
    return {
      materialMode: selectedOfficialPreset.materialMode ?? 'single',
      outputFormat: (selectedOfficialPreset.display.outputFormat ?? '').trim().toLowerCase(),
      networkSupport: (selectedOfficialPreset.networkSupport ?? '').trim().toLowerCase(),
      hasCamera: selectedOfficialPreset.hasCamera !== false,
      webcamRotationDeg: Number.isFinite(rotation) ? rotation : 0,
      formatVersion,
      settingsMode,
    };
  }, [selectedOfficialPreset]);

  const selectedSettingsModeOptions = React.useMemo(() => {
    if (!selectedPrinter) return [] as Array<{ value: string; label: string; isDefault?: boolean }>;
    return getAvailableSettingsModeOptions(selectedPrinter.display.outputFormat);
  }, [selectedPrinter]);

  const selectedResolvedSettingsMode = React.useMemo(() => {
    if (!selectedPrinter) return undefined;
    return resolveOutputSettingsMode(
      selectedPrinter.display.outputFormat,
      selectedPrinter.display.settingsMode,
    );
  }, [selectedPrinter]);

  const officialFieldsModified = React.useMemo(() => {
    if (!officialFieldDefaults || !selectedPrinter) return null;
    const defaultFormatVersion = officialFieldDefaults.formatVersion ?? selectedFormatVersionOptions[0]?.value ?? '';
    const currentFormatVersion = selectedResolvedFormatVersion ?? selectedFormatVersionOptions[0]?.value ?? '';
    const defaultSettingsMode = officialFieldDefaults.settingsMode ?? selectedSettingsModeOptions[0]?.value ?? '';
    const currentSettingsMode = selectedResolvedSettingsMode ?? selectedSettingsModeOptions[0]?.value ?? '';
    return {
      materialMode: (selectedPrinter.materialMode ?? 'single') !== officialFieldDefaults.materialMode,
      outputFormat: (selectedPrinter.display.outputFormat ?? '').trim().toLowerCase() !== officialFieldDefaults.outputFormat,
      networkSupport: (selectedPrinter.networkSupport ?? '').trim().toLowerCase() !== officialFieldDefaults.networkSupport,
      hasCamera: (selectedPrinter.hasCamera !== false) !== officialFieldDefaults.hasCamera,
      webcamRotationDeg: Number(selectedPrinter.display.webcamRotationDeg ?? 0) !== officialFieldDefaults.webcamRotationDeg,
      formatVersion: currentFormatVersion !== defaultFormatVersion,
      settingsMode: currentSettingsMode !== defaultSettingsMode,
    };
  }, [
    officialFieldDefaults,
    selectedPrinter,
    selectedFormatVersionOptions,
    selectedResolvedFormatVersion,
    selectedSettingsModeOptions,
    selectedResolvedSettingsMode,
  ]);

  const selectedLocalMaterialSettingsAdapter = React.useMemo(() => {
    if (!selectedPrinter) return null;
    return getProfileLocalMaterialSettingsAdapter(
      selectedPrinter.display.outputFormat,
      selectedResolvedSettingsMode,
    );
  }, [selectedPrinter, selectedResolvedSettingsMode]);

  const usePluginLocalSettingsAsReplacement = Boolean(
    selectedLocalMaterialSettingsAdapter?.replacesDefaultMaterialSettings,
  );

  const replacementMaterialEditorTabs = React.useMemo(() => {
    if (!usePluginLocalSettingsAsReplacement || !selectedLocalMaterialSettingsAdapter) return [] as Array<{ id: string; title: string; order: number }>;
    const declared = [...(selectedLocalMaterialSettingsAdapter.tabs ?? [])]
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((tab, index) => ({ id: tab.id, title: tab.title, order: tab.order ?? (index + 1) * 10 }));
    return [
      ...declared,
      { id: 'meta', title: 'Meta', order: 1000 },
      { id: 'anti-aliasing', title: 'Anti-Aliasing', order: 1010 },
    ];
  }, [selectedLocalMaterialSettingsAdapter, usePluginLocalSettingsAsReplacement]);

  const replacementMaterialEditorDefaultTab = React.useMemo(() => {
    if (!usePluginLocalSettingsAsReplacement) return 'meta';
    return replacementMaterialEditorTabs[0]?.id ?? 'meta';
  }, [replacementMaterialEditorTabs, selectedResolvedSettingsMode, usePluginLocalSettingsAsReplacement]);

  const replacementMaterialModalLabel = React.useMemo(() => {
    if (!selectedPrinter || !usePluginLocalSettingsAsReplacement) return null;
    const normalized = selectedPrinter.display.outputFormat.replace(/^\./, '').trim();
    if (!normalized) return null;
    return normalized.toUpperCase();
  }, [selectedPrinter, usePluginLocalSettingsAsReplacement]);

  const selectedBuildDimensionMode: BuildDimensionEditMode = React.useMemo(() => {
    if (!selectedPrinter) return 'manual';
    return selectedPrinter.buildDimensionMode === 'auto' ? 'auto' : 'manual';
  }, [selectedPrinter]);

  const selectedPrinterSafetyMargins = React.useMemo(() => {
    return {
      front: clampNonNegativeNumber(selectedPrinter?.safetyMarginMm?.front ?? 0),
      back: clampNonNegativeNumber(selectedPrinter?.safetyMarginMm?.back ?? 0),
      left: clampNonNegativeNumber(selectedPrinter?.safetyMarginMm?.left ?? 0),
      right: clampNonNegativeNumber(selectedPrinter?.safetyMarginMm?.right ?? 0),
    };
  }, [
    selectedPrinter?.safetyMarginMm?.front,
    selectedPrinter?.safetyMarginMm?.back,
    selectedPrinter?.safetyMarginMm?.left,
    selectedPrinter?.safetyMarginMm?.right,
  ]);

  const applyAutoBuildDimensions = React.useCallback((printer: PrinterProfile, overrides?: {
    resolutionX?: number;
    resolutionY?: number;
    pixelSizeX?: number;
    pixelSizeY?: number;
  }) => {
    const resolutionX = overrides?.resolutionX ?? printer.display.resolutionX;
    const resolutionY = overrides?.resolutionY ?? printer.display.resolutionY;
    const pixelSizeX = overrides?.pixelSizeX ?? printer.pixelSize?.x ?? 1;
    const pixelSizeY = overrides?.pixelSizeY ?? printer.pixelSize?.y ?? 1;

    return {
      ...printer.buildVolumeMm,
      width: computeBuildDimensionMm(resolutionX, pixelSizeX),
      depth: computeBuildDimensionMm(resolutionY, pixelSizeY),
    };
  }, []);

  const setBuildDimensionMode = React.useCallback((mode: BuildDimensionEditMode) => {
    if (!selectedPrinter) return;
    if (mode === selectedBuildDimensionMode) return;

    const currentManualDimensions: ManualBuildDimensions = {
      width: selectedPrinter.buildVolumeMm.width,
      depth: selectedPrinter.buildVolumeMm.depth,
    };

    if (selectedBuildDimensionMode === 'manual' && mode === 'auto') {
      setManualBuildDimensionsByPrinterId((prev) => ({
        ...prev,
        [selectedPrinter.id]: currentManualDimensions,
      }));
    }

    if (mode === 'auto') {
      updatePrinterProfile(selectedPrinter.id, {
        buildDimensionMode: 'auto',
        buildVolumeMm: applyAutoBuildDimensions(selectedPrinter),
      });
    }

    if (mode === 'manual') {
      const remembered = manualBuildDimensionsByPrinterId[selectedPrinter.id];
      if (remembered) {
        updatePrinterProfile(selectedPrinter.id, {
          buildDimensionMode: 'manual',
          buildVolumeMm: {
            ...selectedPrinter.buildVolumeMm,
            width: remembered.width,
            depth: remembered.depth,
          },
        });
        return;
      }

      updatePrinterProfile(selectedPrinter.id, {
        buildDimensionMode: 'manual',
      });
    }
  }, [applyAutoBuildDimensions, manualBuildDimensionsByPrinterId, selectedBuildDimensionMode, selectedPrinter]);

  React.useEffect(() => {
    if (!selectedPrinter) return;
    if (selectedBuildDimensionMode !== 'manual') return;

    const nextManualDimensions: ManualBuildDimensions = {
      width: selectedPrinter.buildVolumeMm.width,
      depth: selectedPrinter.buildVolumeMm.depth,
    };

    setManualBuildDimensionsByPrinterId((prev) => {
      const current = prev[selectedPrinter.id];
      if (current && current.width === nextManualDimensions.width && current.depth === nextManualDimensions.depth) {
        return prev;
      }
      return {
        ...prev,
        [selectedPrinter.id]: nextManualDimensions,
      };
    });
  }, [selectedBuildDimensionMode, selectedPrinter]);

  const handlePrinterDisplayChange = React.useCallback((partialDisplay: Partial<PrinterProfile['display']>) => {
    if (!selectedPrinter) return;

    const nextDisplay: PrinterProfile['display'] = {
      ...selectedPrinter.display,
      ...partialDisplay,
    };

    nextDisplay.formatVersion = resolveOutputFormatVersion(
      nextDisplay.outputFormat,
      partialDisplay.formatVersion ?? nextDisplay.formatVersion,
    );
    nextDisplay.settingsMode = resolveOutputSettingsMode(
      nextDisplay.outputFormat,
      partialDisplay.settingsMode ?? nextDisplay.settingsMode,
    );

    updatePrinterProfile(selectedPrinter.id, {
      display: nextDisplay,
      buildVolumeMm: selectedBuildDimensionMode === 'auto'
        ? applyAutoBuildDimensions(selectedPrinter, {
          resolutionX: nextDisplay.resolutionX,
          resolutionY: nextDisplay.resolutionY,
        })
        : selectedPrinter.buildVolumeMm,
    });
  }, [applyAutoBuildDimensions, selectedBuildDimensionMode, selectedPrinter]);

  const handlePrinterPixelSizeChange = React.useCallback((axis: 'x' | 'y', value: number) => {
    if (!selectedPrinter) return;

    const safeValue = Math.max(0.001, Number(value) || 0.001);
    const currentPixelX = selectedPrinter.pixelSize?.x ?? 1;
    const currentPixelY = selectedPrinter.pixelSize?.y ?? 1;

    const nextPixelSize = {
      x: axis === 'x' ? safeValue : currentPixelX,
      y: axis === 'y' ? safeValue : currentPixelY,
    };

    updatePrinterProfile(selectedPrinter.id, {
      pixelSize: nextPixelSize,
      buildVolumeMm: selectedBuildDimensionMode === 'auto'
        ? applyAutoBuildDimensions(selectedPrinter, {
          pixelSizeX: nextPixelSize.x,
          pixelSizeY: nextPixelSize.y,
        })
        : selectedPrinter.buildVolumeMm,
    });
  }, [applyAutoBuildDimensions, selectedBuildDimensionMode, selectedPrinter]);

  const handlePrinterBitDepthChange = React.useCallback((value: number) => {
    if (!selectedPrinter) return;
    const bits = Math.max(1, Math.round(value));
    updatePrinterProfile(selectedPrinter.id, {
      bitDepth: {
        bits,
        description: selectedPrinter.bitDepth?.description,
      },
    });
  }, [selectedPrinter]);

  const printerMaterials = React.useMemo(() => {
    if (!selectedPrinter) return [];
    return getMaterialProfilesForPrinter(selectedPrinter.id, profileState);
  }, [profileState, selectedPrinter]);

  /** The material in each tank, in tank order; null where the tank is unassigned. */
  const tankAssignedMaterials = React.useMemo(() => {
    const tankCount = selectedPrinter?.tankCount ?? 0;
    const assignments = selectedPrinter?.tankMaterials ?? [];
    return Array.from({ length: tankCount }, (_, index) => (
      printerMaterials.find((material) => material.id === assignments[index]) ?? null
    ));
  }, [printerMaterials, selectedPrinter?.tankCount, selectedPrinter?.tankMaterials]);

  const tankMismatchMaterials = React.useMemo(() => {
    if (!tankMismatchPair) return null;
    const left = printerMaterials.find((material) => material.id === tankMismatchPair.leftId);
    const right = printerMaterials.find((material) => material.id === tankMismatchPair.rightId);
    return left && right ? { left, right } : null;
  }, [printerMaterials, tankMismatchPair]);

  /** The first adjacent assigned pair whose layer stacks disagree, in tank order. */
  const unresolvedTankMismatch = React.useMemo(() => {
    if (!multiTankMaterialPicker || !selectedPrinter) return null;
    const assigned = tankAssignedMaterials.filter((material): material is MaterialProfile => material !== null);
    for (let leftIndex = 0; leftIndex < assigned.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < assigned.length; rightIndex += 1) {
        const left = assigned[leftIndex];
        const right = assigned[rightIndex];
        if (tankMaterialsDisagree(left, right, selectedPrinter.display.outputFormat)) {
          return { leftId: left.id, rightId: right.id };
        }
      }
    }
    return null;
  }, [multiTankMaterialPicker, selectedPrinter, tankAssignedMaterials]);

  const tankMismatchShapes = React.useMemo(() => {
    if (!tankMismatchMaterials) return null;
    const outputFormat = selectedPrinter?.display.outputFormat;
    return {
      left: tankMaterialShape(tankMismatchMaterials.left, outputFormat),
      right: tankMaterialShape(tankMismatchMaterials.right, outputFormat),
    };
  }, [selectedPrinter?.display.outputFormat, tankMismatchMaterials]);

  const materialIsLocked = React.useCallback((material: MaterialProfile): boolean => (
    material.locked === true || Boolean(material.officialTemplateId?.trim())
  ), []);

  const applyTankMaterialSettings = React.useCallback((source: MaterialProfile, target: MaterialProfile) => {
    const outputFormat = (selectedPrinter?.display.outputFormat ?? '').trim();
    const normalized = outputFormat.replace(/^\./, '');
    const targetSettings = target.localSettingsByOutput ?? {};
    const settingsKey = Object.keys(targetSettings).find((key) => (
      key === outputFormat || key === normalized
    )) ?? outputFormat;
    const settings = targetSettings[settingsKey] ?? {};
    const transitionKeys = ['traLayers', 'transitionLayers', 'transitionLayerCount'];
    const transitionKey = transitionKeys.find((key) => Object.prototype.hasOwnProperty.call(settings, key))
      ?? transitionKeys.find((key) => Object.prototype.hasOwnProperty.call(
        source.localSettingsByOutput?.[settingsKey] ?? {},
        key,
      ))
      ?? 'transitionLayerCount';
    const sourceShape = tankMaterialShape(source, outputFormat);

    updateMaterialProfile(target.id, {
      layerHeightMm: source.layerHeightMm,
      bottomLayerCount: source.bottomLayerCount,
      localSettingsByOutput: {
        ...targetSettings,
        [settingsKey]: {
          ...settings,
          [transitionKey]: sourceShape.transitionLayers,
        },
      },
    });
    setTankMismatchPair(null);
  }, [selectedPrinter?.display.outputFormat]);

  const tankMismatchRowStyle = React.useCallback((left: number, right: number) => ({
    borderColor: 'var(--border-subtle)',
    color: tankMaterialValueMatches(left, right) ? 'var(--success)' : 'var(--danger)',
  }), []);

  // The tank menus group by manufacturer, because a printer can carry resins from
  // several brands and a flat list stops being scannable past a handful.
  const tankMaterialOptions = React.useMemo(() => {
    const groups = new Map<string, typeof printerMaterials>();
    for (const material of printerMaterials) {
      const brand = (material.brand || 'Default').trim() || 'Default';
      groups.set(brand, [...(groups.get(brand) ?? []), material]);
    }
    const options: Array<{ value: string; label: string; heading?: boolean }> = [];
    for (const brand of [...groups.keys()].sort((left, right) => left.localeCompare(right))) {
      options.push({ value: `__brand__:${brand}`, label: brand, heading: true });
      for (const material of [...(groups.get(brand) ?? [])].sort((left, right) => left.name.localeCompare(right.name))) {
        // Brand is the group, so the row only has to carry the type, in front of the
        // name ("Standard Blue"). A name that already opens with its family ("Standard
        // 405nm") is left alone rather than stuttering.
        const familyLabel = RESIN_FAMILY_OPTIONS.find((option) => option.value === material.resinFamily)?.label;
        const nameStartsWithFamily = Boolean(familyLabel)
          && material.name.toLowerCase().startsWith(familyLabel!.toLowerCase());
        options.push({
          value: material.id,
          label: familyLabel && !nameStartsWithFamily ? `${familyLabel} ${material.name}` : material.name,
          ...(material.color
            ? {
              icon: (
                <span
                  className="h-3.5 w-3.5 rounded-[4px]"
                  style={{
                    background: material.color,
                    boxShadow: 'inset 0 0 0 1px rgba(0, 0, 0, 0.35), 0 0 0 1px var(--border-subtle)',
                  }}
                />
              ),
            }
            : {}),
        });
      }
    }
    // Clearing a tank is the destructive choice, so it sits last behind a rule rather
    // than at the top where a stray click would hit it.
    options.push({ value: '__unassign-rule__', label: '', divider: true } as never);
    options.push({
      value: '',
      label: 'Unassign Tank',
      icon: <Trash2 className="h-3.5 w-3.5" />,
      tone: 'danger',
      action: true,
    } as never);
    return options;
  }, [printerMaterials]);

  const availableMaterialPresets = React.useMemo(() => {
    const printerPresetId = selectedPrinter?.officialPresetId?.trim() ?? '';
    return getRuntimeMaterialPresets(printerPresetId.length > 0 ? printerPresetId : undefined);
  }, [profileState, selectedPrinter?.officialPresetId]);

  const materialPresetBrands = React.useMemo(() => {
    const uniq = new Set(availableMaterialPresets.map((preset) => (preset.brand || 'Default').trim() || 'Default'));
    return Array.from(uniq).sort((a, b) => a.localeCompare(b));
  }, [availableMaterialPresets]);

  const materialPresetLayerHeights = React.useMemo(() => {
    const candidatePresets = selectedMaterialPresetBrand
      ? availableMaterialPresets.filter((preset) => ((preset.brand || 'Default').trim() || 'Default') === selectedMaterialPresetBrand)
      : availableMaterialPresets;
    const uniq = new Set(candidatePresets.map((preset) => preset.layerHeightMm));
    return Array.from(uniq).sort((a, b) => a - b);
  }, [availableMaterialPresets, selectedMaterialPresetBrand]);

  const filteredMaterialPresets = React.useMemo(() => {
    const search = materialPresetSearch.trim().toLowerCase();
    return availableMaterialPresets.filter((preset) => {
      const presetBrand = (preset.brand || 'Default').trim() || 'Default';
      const brandMatch = search.length > 0 || selectedMaterialPresetBrand.length === 0 || presetBrand === selectedMaterialPresetBrand;
      const layerHeightMatch = search.length > 0 || selectedMaterialPresetLayerHeight == null || preset.layerHeightMm === selectedMaterialPresetLayerHeight;
      const searchMatch =
        search.length === 0
        || preset.name.toLowerCase().includes(search)
        || presetBrand.toLowerCase().includes(search)
        || preset.resinFamily.toLowerCase().includes(search);
      return brandMatch && layerHeightMatch && searchMatch;
    });
  }, [availableMaterialPresets, materialPresetSearch, selectedMaterialPresetBrand, selectedMaterialPresetLayerHeight]);

  const groupedFilteredMaterialPresets = React.useMemo(() => {
    const grouped = new Map<string, typeof filteredMaterialPresets>();
    filteredMaterialPresets.forEach((preset) => {
      const family = RESIN_FAMILY_OPTIONS.find((option) => option.value === preset.resinFamily)?.label ?? 'Other';
      const current = grouped.get(family);
      if (current) current.push(preset);
      else grouped.set(family, [preset]);
    });

    return Array.from(grouped.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([family, presets]) => ({ family, presets }));
  }, [filteredMaterialPresets]);

  const isSearchingMaterialPresets = materialPresetSearch.trim().length > 0;

  const addedOfficialMaterialTemplateIds = React.useMemo(() => {
    const set = new Set<string>();
    printerMaterials.forEach((material) => {
      const templateId = typeof material.officialTemplateId === 'string' ? material.officialTemplateId.trim() : '';
      if (templateId.length > 0) set.add(templateId);
    });
    return set;
  }, [printerMaterials]);

  const availableManufacturers = React.useMemo(() => {
    return Array.from(new Set(printerMaterials.map((material) => material.brand || 'Default'))).sort((a, b) => a.localeCompare(b));
  }, [printerMaterials]);

  const selectedManufacturerValue = React.useMemo(() => {
    if (availableManufacturers.length === 0) return null;
    if (selectedManufacturer && availableManufacturers.includes(selectedManufacturer)) return selectedManufacturer;
    return availableManufacturers[0];
  }, [availableManufacturers, selectedManufacturer]);

  const availableResinTypes = React.useMemo(() => {
    if (!selectedManufacturerValue) return [];
    return Array.from(
      new Set(
        printerMaterials
          .filter((material) => (material.brand || 'Default') === selectedManufacturerValue)
          .map((material) => material.resinFamily),
      ),
    );
  }, [printerMaterials, selectedManufacturerValue]);

  const selectedResinFamilyValue = React.useMemo(() => {
    if (availableResinTypes.length === 0) return null;
    if (selectedResinFamily && availableResinTypes.includes(selectedResinFamily)) return selectedResinFamily;
    return availableResinTypes[0];
  }, [availableResinTypes, selectedResinFamily]);

  const filteredMaterialProfiles = React.useMemo(() => {
    if (!selectedManufacturerValue || !selectedResinFamilyValue) return [];
    return printerMaterials.filter(
      (material) => (material.brand || 'Default') === selectedManufacturerValue && material.resinFamily === selectedResinFamilyValue,
    );
  }, [printerMaterials, selectedManufacturerValue, selectedResinFamilyValue]);

  const selectedMaterial = React.useMemo(() => {
    if (filteredMaterialProfiles.length === 0) return null;
    if (!selectedMaterialId) return filteredMaterialProfiles[0];
    return filteredMaterialProfiles.find((material) => material.id === selectedMaterialId) ?? filteredMaterialProfiles[0];
  }, [filteredMaterialProfiles, selectedMaterialId]);
  const isSelectedMaterialOfficial = typeof selectedMaterial?.officialTemplateId === 'string'
    && selectedMaterial.officialTemplateId.trim().length > 0;
  const selectedMaterialIsShared = Boolean(
    selectedMaterial
    && selectedPrinter
    && selectedMaterial.printerProfileId !== selectedPrinter.id,
  );
  const selectedMaterialOwnerName = selectedMaterial
    ? profileState.printerProfiles.find((printer) => printer.id === selectedMaterial.printerProfileId)?.name
    : undefined;
  const editMaterialSharingPrinters = React.useMemo(
    () => materialSharingPrinters(profileState.printerProfiles, selectedMaterial?.printerProfileId),
    [profileState.printerProfiles, selectedMaterial?.printerProfileId],
  );
  const newMaterialSharingPrinters = React.useMemo(
    () => materialSharingPrinters(profileState.printerProfiles, selectedPrinter?.id),
    [profileState.printerProfiles, selectedPrinter?.id],
  );
  const editShareablePrinterIds = React.useMemo(
    () => editMaterialSharingPrinters.map((printer) => printer.id),
    [editMaterialSharingPrinters],
  );
  const newShareablePrinterIds = React.useMemo(
    () => newMaterialSharingPrinters.map((printer) => printer.id),
    [newMaterialSharingPrinters],
  );

  const selectedPrinterUpdate = React.useMemo(() => {
    if (!selectedPrinter) return null;
    return officialPrinterUpdates.find((update) => update.printerProfileId === selectedPrinter.id) ?? null;
  }, [officialPrinterUpdates, selectedPrinter]);
  const isSelectedPrinterOfficial = selectedPrinter?.isOfficial === true;

  const selectedMaterialUpdate = React.useMemo(() => {
    if (!selectedMaterial) return null;
    return officialMaterialUpdates.find((update) => update.materialProfileId === selectedMaterial.id) ?? null;
  }, [officialMaterialUpdates, selectedMaterial]);

  const selectedPrinterSupportsNetworkSettings = Boolean(selectedPrinter?.networkSupport);
  const registeredNetworkModeOptions = React.useMemo<Array<{ value: PrinterOutputFormat; label: string }>>(() => {
    const modes = getAvailableProfileNetworkModes();
    return [
      { value: '', label: 'None (Local only)' },
      ...modes.map((mode) => ({
        value: mode.mode,
        label: mode.displayName,
      })),
    ];
    // A package installed in this session registers its mode after this modal
    // mounted; the profile snapshot moves with the registry, so it is the dep
    // that makes the list current. An empty dep list pinned the list at mount and
    // showed "Unknown (<mode>)" for a mode that was registered a second later.
  }, [profileState]);
  const selectedPrinterNetworkModeOptions = React.useMemo<Array<{ value: PrinterOutputFormat; label: string }>>(() => {
    const currentMode = (selectedPrinter?.networkSupport ?? '').trim().toLowerCase();
    if (!currentMode) return registeredNetworkModeOptions;
    if (registeredNetworkModeOptions.some((option) => option.value === currentMode)) return registeredNetworkModeOptions;
    return [
      ...registeredNetworkModeOptions,
      { value: currentMode, label: `Unknown (${currentMode})` },
    ];
  }, [registeredNetworkModeOptions, selectedPrinter?.networkSupport]);
  const networkUiAdapter = React.useMemo(
    () => getProfileNetworkUiAdapter(selectedPrinter?.networkSupport),
    [profileState, selectedPrinter?.networkSupport],
  );
  const effectiveNetworkUiAdapter = React.useMemo(
    () => networkUiAdapter ?? getDefaultProfileNetworkUiAdapter(),
    [networkUiAdapter],
  );
  const supportsRemoteMaterialProfiles = Boolean(
    networkUiAdapter && networkUiAdapter.supportsRemoteMaterialProfiles !== false,
  );
  const selectedNetworkModeLabel = networkUiAdapter?.displayName ?? 'Unknown';
  const selectedActiveNetworkDeviceReachability = selectedPrinter?.activeNetworkDeviceId
    ? printerReachabilityByDeviceId[selectedPrinter.activeNetworkDeviceId]
    : null;
  const shouldUseRemoteOnDeviceMaterials = Boolean(
    supportsRemoteMaterialProfiles
    && selectedPrinter?.networkConnection?.connected
    && (selectedPrinter?.networkConnection?.ipAddress || selectedPrinter?.network?.ipAddress)
    && selectedActiveNetworkDeviceReachability !== false,
  );

  const selectedRemoteMaterial = React.useMemo(() => {
    if (!selectedRemoteMaterialId) return null;
    return remoteMaterials.find((material) => material.id === selectedRemoteMaterialId) ?? null;
  }, [remoteMaterials, selectedRemoteMaterialId]);

  const selectedRemoteMaterialIdRef = React.useRef('');
  const remoteMaterialsCacheRef = React.useRef<Map<string, RemoteMaterialsCacheEntry>>(new Map());
  const lastHandledOpenPrinterLibraryTokenRef = React.useRef(0);
  const lastHandledOpenNetworkSettingsTokenRef = React.useRef(0);
  const lastHandledOpenMaterialAntiAliasingTokenRef = React.useRef(0);
  const materialEditorInitialTabOverrideRef = React.useRef<string | null>(null);
  const wasOpenRef = React.useRef(false);
  const materialSelectionInitializedRef = React.useRef(false);
  const lastInitializedNetworkPrinterIdRef = React.useRef<string | null>(null);
  const discoveryInFlightRef = React.useRef(false);
  const discoveryRunIdRef = React.useRef(0);

  React.useEffect(() => {
    selectedRemoteMaterialIdRef.current = selectedRemoteMaterialId;
  }, [selectedRemoteMaterialId]);

  const persistedRemoteMaterialIdForSelectedPrinter = React.useMemo(() => {
    if (!selectedPrinter) return '';

    const normalize = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

    const fromConnection = normalize(selectedPrinter.networkConnection?.selectedMaterialId);
    if (fromConnection.length > 0) return fromConnection;

    const fleet = Array.isArray(selectedPrinter.networkFleet) ? selectedPrinter.networkFleet : [];
    const activeNetworkDeviceId = normalize(selectedPrinter.activeNetworkDeviceId);
    if (activeNetworkDeviceId.length > 0) {
      const fromActiveDevice = normalize(
        fleet.find((device) => device.id === activeNetworkDeviceId)?.selectedMaterialId,
      );
      if (fromActiveDevice.length > 0) return fromActiveDevice;
    }

    const normalizedHost = normalize(selectedPrinter.networkConnection?.ipAddress || selectedPrinter.network?.ipAddress).toLowerCase();
    if (normalizedHost.length > 0) {
      const fromHostMatchedDevice = normalize(
        fleet.find((device) => (device.ipAddress || '').trim().toLowerCase() === normalizedHost)?.selectedMaterialId,
      );
      if (fromHostMatchedDevice.length > 0) return fromHostMatchedDevice;
    }

    return normalize(fleet.find((device) => normalize(device.selectedMaterialId).length > 0)?.selectedMaterialId);
  }, [selectedPrinter]);

  React.useEffect(() => {
    setSelectedRemoteMaterialId((current) => (
      current === persistedRemoteMaterialIdForSelectedPrinter
        ? current
        : persistedRemoteMaterialIdForSelectedPrinter
    ));
  }, [persistedRemoteMaterialIdForSelectedPrinter, selectedPrinter?.id]);

  const selectedPrinterResolvedId = selectedPrinter?.id ?? '';
  const selectedPrinterNetworkSupportMode = selectedPrinter?.networkSupport ?? null;
  const selectedRemoteMaterialHost = (selectedPrinter?.networkConnection?.ipAddress || selectedPrinter?.network?.ipAddress || '').trim();
  const remoteMaterialsCacheKey = React.useMemo(() => {
    if (!networkUiAdapter) return '';
    if (!selectedPrinterResolvedId) return '';
    const normalizedHost = selectedRemoteMaterialHost.trim().toLowerCase();
    if (!normalizedHost) return '';
    return `${networkUiAdapter.pluginId}::${selectedPrinterResolvedId}::${normalizedHost}`;
  }, [networkUiAdapter, selectedPrinterResolvedId, selectedRemoteMaterialHost]);
  const selectedPrinterPreset = React.useMemo(() => {
    if (!selectedPrinter) return null;
    const presetId = resolveOfficialPresetIdFromProfile(selectedPrinter);
    if (presetId) {
      return availablePrinterPresets.find((preset) => preset.presetId === presetId) ?? null;
    }

    const normalizedPrinterName = (selectedPrinter.name ?? '').trim().toLowerCase();
    const normalizedPrinterManufacturer = (selectedPrinter.manufacturer ?? '').trim().toLowerCase();

    if (!normalizedPrinterName) return null;

    const exactMatch = availablePrinterPresets.find((preset) => (
      (preset.name ?? '').trim().toLowerCase() === normalizedPrinterName
      && (preset.manufacturer ?? '').trim().toLowerCase() === normalizedPrinterManufacturer
    ));
    if (exactMatch) return exactMatch;

    const fuzzyMatch = availablePrinterPresets.find((preset) => {
      const presetName = (preset.name ?? '').trim().toLowerCase();
      const presetFamily = (preset.family ?? '').trim().toLowerCase();
      const manufacturerMatches = !normalizedPrinterManufacturer
        || (preset.manufacturer ?? '').trim().toLowerCase() === normalizedPrinterManufacturer;
      if (!manufacturerMatches) return false;
      return (
        presetName === normalizedPrinterName
        || presetName.includes(normalizedPrinterName)
        || normalizedPrinterName.includes(presetName)
        || (presetFamily.length > 0 && normalizedPrinterName.includes(presetFamily))
      );
    });

    return fuzzyMatch ?? null;
  }, [availablePrinterPresets, selectedPrinter]);
  const selectedPrinterUpdateDiffItems = React.useMemo(() => {
    if (!selectedPrinter || !selectedPrinterPreset || !selectedPrinterUpdate) return [] as Array<{ label: string; current: string; next: string }>;

    const preset = selectedPrinterPreset as any;
    const profile = selectedPrinter;

    const normalizeOutputFormat = (value: unknown): string => {
      if (typeof value !== 'string') return '.lys';
      const trimmed = value.trim().toLowerCase();
      if (!trimmed) return '.lys';
      return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    };

    const nextComparable = {
      name: preset.name,
      manufacturer: preset.manufacturer,
      imageDataUrl: typeof preset.imageAssetPath === 'string' && preset.imageAssetPath.trim().length > 0
        ? preset.imageAssetPath
        : profile.imageDataUrl,
      antiAliasing: typeof preset.antiAliasing === 'boolean' ? preset.antiAliasing : undefined,
      networkSupport: typeof preset.networkSupport === 'string' && preset.networkSupport.trim().length > 0
        ? preset.networkSupport.trim().toLowerCase()
        : undefined,
      hasCamera: typeof preset.hasCamera === 'boolean' ? preset.hasCamera : undefined,
      networkFilter: typeof preset.networkFilter === 'string' && preset.networkFilter.trim().length > 0
        ? preset.networkFilter.trim()
        : undefined,
      platformBadge: preset.platformBadge,
      pixelSize: preset.pixelSize,
      bitDepth: preset.bitDepth,
      buildDimensionMode: preset.buildDimensionMode === 'auto' || preset.buildDimensionMode === 'manual'
        ? preset.buildDimensionMode
        : 'manual',
      officialPresetId: preset.presetId,
      officialPresetVersion: selectedPrinterUpdate.latestVersion,
      isOfficial: true,
      isCustom: false,
      buildVolumeMm: preset.buildVolumeMm,
      display: {
        resolutionX: Number(preset.display?.resolutionX),
        resolutionY: Number(preset.display?.resolutionY),
        outputFormat: normalizeOutputFormat(preset.display?.outputFormat),
        formatVersion: preset.display?.formatVersion,
        settingsMode: preset.display?.settingsMode,
        mirrorX: typeof preset.display?.mirrorX === 'boolean' ? preset.display.mirrorX : false,
        mirrorY: typeof preset.display?.mirrorY === 'boolean' ? preset.display.mirrorY : false,
      },
    };

    const currentComparable = {
      name: profile.name,
      manufacturer: profile.manufacturer,
      imageDataUrl: profile.imageDataUrl,
      antiAliasing: profile.antiAliasing,
      networkSupport: profile.networkSupport,
      hasCamera: profile.hasCamera,
      networkFilter: profile.networkFilter,
      platformBadge: profile.platformBadge,
      pixelSize: profile.pixelSize,
      bitDepth: profile.bitDepth,
      buildDimensionMode: profile.buildDimensionMode,
      officialPresetId: profile.officialPresetId,
      officialPresetVersion: profile.officialPresetVersion,
      isOfficial: profile.isOfficial,
      isCustom: profile.isCustom,
      buildVolumeMm: profile.buildVolumeMm,
      display: {
        resolutionX: profile.display.resolutionX,
        resolutionY: profile.display.resolutionY,
        outputFormat: profile.display.outputFormat,
        formatVersion: profile.display.formatVersion,
        settingsMode: profile.display.settingsMode,
        mirrorX: profile.display.mirrorX,
        mirrorY: profile.display.mirrorY,
      },
    };

    const isPlainObject = (value: unknown): value is Record<string, unknown> => {
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    };

    const toDisplayString = (value: unknown): string => {
      if (value == null) return '—';
      if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
      if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
      if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : '—';
      }
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    };

    const toFieldLabel = (path: string): string => {
      return path
        .split('.')
        .map((segment) => segment
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/[_-]+/g, ' ')
          .replace(/^./, (char) => char.toUpperCase()))
        .join(' › ');
    };

    const rows: Array<{ label: string; current: string; next: string }> = [];

    const walkDiff = (currentValue: unknown, nextValue: unknown, path: string): void => {
      if (isPlainObject(currentValue) && isPlainObject(nextValue)) {
        const keys = Array.from(new Set([...Object.keys(currentValue), ...Object.keys(nextValue)])).sort((a, b) => a.localeCompare(b));
        keys.forEach((key) => {
          walkDiff(
            (currentValue as Record<string, unknown>)[key],
            (nextValue as Record<string, unknown>)[key],
            path ? `${path}.${key}` : key,
          );
        });
        return;
      }

      const currentSerialized = toDisplayString(currentValue);
      const nextSerialized = toDisplayString(nextValue);
      if (currentSerialized === nextSerialized) return;

      rows.push({
        label: toFieldLabel(path),
        current: currentSerialized,
        next: nextSerialized,
      });
    };

    walkDiff(currentComparable, nextComparable, '');
    return rows;
  }, [selectedPrinter, selectedPrinterPreset, selectedPrinterUpdate]);
  const selectedPrinterNetworkFilterHint = React.useMemo(() => {
    const explicit = selectedPrinter?.networkFilter?.trim() || '';
    if (explicit.length > 0) return explicit;

    const presetFilter = selectedPrinterPreset?.networkFilter?.trim() || '';
    if (presetFilter.length > 0) return presetFilter;

    if (!selectedPrinter) return '';

    const normalizedName = (selectedPrinter.name ?? '').trim().toLowerCase();
    const normalizedManufacturer = (selectedPrinter.manufacturer ?? '').trim().toLowerCase();
    const resolutionX = Number(selectedPrinter.display?.resolutionX ?? 0);
    const resolutionY = Number(selectedPrinter.display?.resolutionY ?? 0);
    const pixelX = Number(selectedPrinter.pixelSize?.x ?? 0);
    const pixelY = Number(selectedPrinter.pixelSize?.y ?? 0);

    const candidates = availablePrinterPresets
      .filter((preset) => preset.networkSupport === selectedPrinter?.networkSupport)
      .filter((preset) => typeof preset.networkFilter === 'string' && preset.networkFilter.trim().length > 0);

    const byDisplayAndPixel = candidates.find((preset) => {
      const presetResolutionX = Number(preset.display?.resolutionX ?? 0);
      const presetResolutionY = Number(preset.display?.resolutionY ?? 0);
      const presetPixelX = Number((preset as any)?.pixelSize?.x ?? 0);
      const presetPixelY = Number((preset as any)?.pixelSize?.y ?? 0);

      const resolutionMatch = resolutionX > 0 && resolutionY > 0
        && presetResolutionX === resolutionX
        && presetResolutionY === resolutionY;

      const pixelMatch = pixelX > 0 && pixelY > 0
        && Math.abs(presetPixelX - pixelX) < 0.001
        && Math.abs(presetPixelY - pixelY) < 0.001;

      return resolutionMatch && pixelMatch;
    });
    if (byDisplayAndPixel?.networkFilter) return byDisplayAndPixel.networkFilter;

    const byDisplayOnly = candidates.find((preset) => {
      const presetResolutionX = Number(preset.display?.resolutionX ?? 0);
      const presetResolutionY = Number(preset.display?.resolutionY ?? 0);
      return resolutionX > 0 && resolutionY > 0
        && presetResolutionX === resolutionX
        && presetResolutionY === resolutionY;
    });
    if (byDisplayOnly?.networkFilter) return byDisplayOnly.networkFilter;

    const exactByNameAndManufacturer = candidates.find((preset) => (
      (preset.name ?? '').trim().toLowerCase() === normalizedName
      && (preset.manufacturer ?? '').trim().toLowerCase() === normalizedManufacturer
    ));
    if (exactByNameAndManufacturer?.networkFilter) return exactByNameAndManufacturer.networkFilter;

    const exactByName = candidates.find((preset) => (
      (preset.name ?? '').trim().toLowerCase() === normalizedName
    ));
    if (exactByName?.networkFilter) return exactByName.networkFilter;

    const containsByName = candidates.find((preset) => {
      const presetName = (preset.name ?? '').trim().toLowerCase();
      if (!presetName || !normalizedName) return false;
      return normalizedName.includes(presetName) || presetName.includes(normalizedName);
    });
    if (containsByName?.networkFilter) return containsByName.networkFilter;

    const containsByFamily = candidates.find((preset) => {
      const presetFamily = (preset.family ?? '').trim().toLowerCase();
      if (!presetFamily || !normalizedName) return false;
      return normalizedName.includes(presetFamily);
    });
    if (containsByFamily?.networkFilter) return containsByFamily.networkFilter;

    return '';
  }, [availablePrinterPresets, selectedPrinter, selectedPrinter?.networkFilter, selectedPrinterPreset?.networkFilter]);
  const selectedPrinterModelHint = React.useMemo(() => {
    const source = [
      selectedPrinterNetworkFilterHint,
      selectedPrinter?.name ?? '',
      selectedPrinterPreset?.name ?? '',
      selectedPrinterPreset?.family ?? '',
    ]
      .filter((value) => typeof value === 'string' && value.trim().length > 0)
      .join(' ')
      .toLowerCase();

    if (!source) return undefined;
    if (/\bathena\s*(ii|2)\b/.test(source) || source.includes('athena2')) return 'athena-2' as const;
    if (source.includes('athena')) return 'athena' as const;
    return undefined;
  }, [selectedPrinter?.name, selectedPrinterNetworkFilterHint, selectedPrinterPreset?.family, selectedPrinterPreset?.name]);
  const managedNetworkPrinters = React.useMemo(() => selectedPrinter?.networkFleet ?? [], [selectedPrinter?.networkFleet]);
  const connectedManagedNetworkPrinterCount = React.useMemo(
    () => managedNetworkPrinters.filter((device) => device.connected).length,
    [managedNetworkPrinters],
  );
  const selectedPrinterFleetCount = managedNetworkPrinters.length;
  const canShowFleetRailMode = selectedPrinterSupportsNetworkSettings && selectedPrinterFleetCount > 0;
  const shouldRenderFleetRail = selectedPrinterSupportsNetworkSettings && printerRailViewMode === 'fleet';
  const printerRailEntryCount = shouldRenderFleetRail ? managedNetworkPrinters.length : profileState.printerProfiles.length;
  const shouldConstrainPrinterRailHeight = printerRailEntryCount > 8;
  const selectedPrinterRailIndex = React.useMemo(
    () => profileState.printerProfiles.findIndex((profile) => profile.id === selectedPrinter?.id),
    [profileState.printerProfiles, selectedPrinter?.id],
  );
  const networkSettingsActionLabel = connectedManagedNetworkPrinterCount > 0 ? 'Manage Fleet' : 'Network Settings';
  const shouldShowFleetSwitchAction = selectedPrinterSupportsNetworkSettings && selectedPrinterFleetCount > 0;
  const regularNetworkActionLabel = shouldShowFleetSwitchAction ? 'Show Fleet' : 'Network Settings';
  const accentSecondaryActionColor = isLightTheme
    ? 'color-mix(in srgb, #4f8a08, var(--text-strong) 30%)'
    : 'var(--accent-secondary)';
  const accentSecondaryActionBorderColor = isLightTheme
    ? 'color-mix(in srgb, #6aa20d, var(--border-subtle) 34%)'
    : 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)';
  const accentSecondaryActionBackground92 = isLightTheme
    ? 'color-mix(in srgb, #6aa20d, var(--surface-1) 80%)'
    : 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 92%)';
  const accentSecondaryActionBackground93 = isLightTheme
    ? 'color-mix(in srgb, #6aa20d, var(--surface-1) 82%)'
    : 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 93%)';
  const accentSecondaryActionStyle92: React.CSSProperties = {
    color: accentSecondaryActionColor,
    borderColor: accentSecondaryActionBorderColor,
    background: accentSecondaryActionBackground92,
  };
  const accentSecondaryActionStyle93: React.CSSProperties = {
    color: accentSecondaryActionColor,
    borderColor: accentSecondaryActionBorderColor,
    background: accentSecondaryActionBackground93,
  };
  const printerImageWellBackground = isLightTheme
    ? 'color-mix(in srgb, var(--surface-2), white 20%)'
    : '#1c2027';
  const printerSectionTitle = shouldRenderFleetRail
    ? `${selectedPrinter?.name ?? 'Printer'} Fleet`
    : '3D Printer';
  const moveDraggedPrinter = React.useCallback((draggedId: string, beforeId?: string | null) => {
    if (!draggedId) return;
    movePrinterProfile(draggedId, beforeId ?? undefined);
  }, []);
  const moveSelectedPrinterInRail = React.useCallback((direction: -1 | 1) => {
    if (!selectedPrinter || shouldRenderFleetRail) return;
    if (selectedPrinterRailIndex < 0) return;

    const targetIndex = selectedPrinterRailIndex + direction;
    const targetPrinter = profileState.printerProfiles[targetIndex];
    if (!targetPrinter) return;

    movePrinterProfile(selectedPrinter.id, direction > 0 ? profileState.printerProfiles[targetIndex + 1]?.id : targetPrinter.id);
  }, [profileState.printerProfiles, selectedPrinter, selectedPrinterRailIndex, shouldRenderFleetRail]);
  const renderPrinterRailCard = React.useCallback((options: {
    key: string;
    active: boolean;
    /** Greyed out and inert: the profile's plugin is gone. */
    muted?: boolean;
    draggable?: boolean;
    dragging?: boolean;
    onClick: () => void;
    onDoubleClick?: () => void;
    onDragStart?: React.DragEventHandler<HTMLDivElement>;
    onDragEnd?: React.DragEventHandler<HTMLDivElement>;
    onDragOver?: React.DragEventHandler<HTMLDivElement>;
    onDrop?: React.DragEventHandler<HTMLDivElement>;
    imageDataUrl?: string;
    imageAlt: string;
    imageFallback: React.ReactNode;
    imageOverlay?: React.ReactNode;
    useTrimmedImage?: boolean;
    imageFitClassName?: string;
    imageInsetClassName?: string;
    topBadge?: React.ReactNode;
    bottomRightBadge?: React.ReactNode;
    title: string;
    subtitle: string;
    footer?: React.ReactNode;
    activeStyles: React.CSSProperties;
    inactiveStyles: React.CSSProperties;
  }) => {
    const {
      key,
      active,
      muted,
      draggable,
      dragging,
      onClick,
      onDoubleClick,
      onDragStart,
      onDragEnd,
      onDragOver,
      onDrop,
      imageDataUrl,
      imageAlt,
      imageFallback,
      imageOverlay,
      useTrimmedImage = true,
      imageFitClassName = 'object-contain',
      imageInsetClassName = 'inset-1',
      topBadge,
      bottomRightBadge,
      title,
      subtitle,
      footer,
      activeStyles,
      inactiveStyles,
    } = options;

    return (
      <div
        key={key}
        draggable={draggable}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragOver={onDragOver}
        onDrop={onDrop}
        className={`min-w-0 w-full rounded-md border p-2 transition-all duration-150 ${draggable ? (dragging ? 'opacity-60' : 'cursor-grab active:cursor-grabbing') : ''}`}
        aria-disabled={muted || undefined}
        onDoubleClick={onDoubleClick}
        style={active ? activeStyles : inactiveStyles}
      >
        <button
          type="button"
          onClick={muted ? undefined : onClick}
          aria-disabled={muted || undefined}
          className={muted ? 'w-full text-left leading-none cursor-not-allowed' : 'w-full text-left leading-none'}
        >
          <div
            className={`h-[128px] min-h-[128px] max-h-[128px] shrink-0 rounded-md border overflow-hidden relative ${muted ? 'opacity-60 grayscale' : ''}`}
            style={{
              borderColor: 'var(--border-subtle)',
              background: printerImageWellBackground,
              height: 128,
              minHeight: 128,
              maxHeight: 128,
            }}
          >
            {imageDataUrl ? (
              <div className={`absolute ${imageInsetClassName}`}>
                {useTrimmedImage ? (
                  <AutoTrimmedImage src={imageDataUrl} alt={imageAlt} className={`h-full w-full ${imageFitClassName}`} />
                ) : (
                  <img src={imageDataUrl} alt={imageAlt} className={`h-full w-full ${imageFitClassName} transition-opacity duration-150 opacity-100`} />
                )}
              </div>
            ) : (
              <div className="absolute inset-0 flex items-center justify-center px-2" style={{ color: 'var(--text-muted)' }}>
                <div className="flex flex-col items-center justify-center gap-1 text-[11px] text-center leading-tight">
                  {imageFallback}
                </div>
              </div>
            )}
            {imageOverlay}
            {topBadge}
            {bottomRightBadge && (
              <div className="absolute bottom-1 right-1 z-10">
                {bottomRightBadge}
              </div>
            )}
          </div>
        </button>

        <div className="mt-0.5 flex items-center justify-between gap-1.5">
          <button
            type="button"
            onClick={muted ? undefined : onClick}
            aria-disabled={muted || undefined}
            className={`min-w-0 flex-1 text-left ${muted ? 'opacity-60 grayscale cursor-not-allowed' : ''}`}
          >
            <div className="flex items-center gap-1.5">
              <div className="text-xs leading-snug font-semibold truncate min-w-0" style={{ color: 'var(--text-strong)' }}>
                {title}
              </div>
            </div>
            <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
              {subtitle}
            </div>
          </button>
          {footer}
        </div>
      </div>
    );
  }, [printerImageWellBackground]);
  const activeManagedNetworkPrinter = React.useMemo(
    () => managedNetworkPrinters.find((device) => device.id === selectedPrinter?.activeNetworkDeviceId) ?? null,
    [managedNetworkPrinters, selectedPrinter?.activeNetworkDeviceId],
  );
  const editingFleetUnit = React.useMemo(
    () => managedNetworkPrinters.find((device) => device.id === editingFleetUnitId) ?? null,
    [editingFleetUnitId, managedNetworkPrinters],
  );
  const isSelectedRemoteMaterialPrinterOffline = React.useMemo(() => {
    if (!supportsRemoteMaterialProfiles) return false;
    if (!selectedRemoteMaterialHost) return false;

    if (activeManagedNetworkPrinter) {
      if (printerReachabilityByDeviceId[activeManagedNetworkPrinter.id] === false) return true;
      return activeManagedNetworkPrinter.connected !== true;
    }

    if (selectedPrinter?.activeNetworkDeviceId && selectedActiveNetworkDeviceReachability === false) {
      return true;
    }

    return selectedPrinter?.networkConnection?.connected === false;
  }, [
    activeManagedNetworkPrinter,
    selectedActiveNetworkDeviceReachability,
    selectedPrinter?.activeNetworkDeviceId,
    supportsRemoteMaterialProfiles,
    printerReachabilityByDeviceId,
    selectedRemoteMaterialHost,
    selectedPrinter?.networkConnection?.connected,
  ]);
  const hasConfiguredRemoteMaterialTarget = Boolean(
    selectedRemoteMaterialHost
    || selectedPrinter?.activeNetworkDeviceId
    || activeManagedNetworkPrinter,
  );
  const shouldShowRemoteMaterialSelectedPrinterOfflineState = Boolean(
    supportsRemoteMaterialProfiles
    && !shouldUseRemoteOnDeviceMaterials
    && hasConfiguredRemoteMaterialTarget
    && isSelectedRemoteMaterialPrinterOffline,
  );
  const shouldShowRemoteMaterialConnectInfo = Boolean(
    supportsRemoteMaterialProfiles
    && !shouldUseRemoteOnDeviceMaterials
    && !shouldShowRemoteMaterialSelectedPrinterOfflineState,
  );
  const shouldShowRemoteMaterialsPanel = shouldUseRemoteOnDeviceMaterials || shouldShowRemoteMaterialSelectedPrinterOfflineState;
  /**
   * A format that only ever ships to the machine has no file to fall back to, so while its
   * printer is offline nothing here can reach it. Said once at the top of the surface — this is
   * a header, not a gate: every profile below stays editable.
   */
  const showPrinterRequiresNetworkNotice = Boolean(
    selectedPrinter
    && printerPresetRequiresNetworkConnection(selectedPrinter)
    && selectedPrinter.networkConnection?.connected !== true,
  );

  const primaryEditFields = effectiveNetworkUiAdapter.primaryEditFields;
  const basicEditSections = effectiveNetworkUiAdapter.basicSections;
  const advancedEditSectionsDefs = effectiveNetworkUiAdapter.advancedSections;

  const remoteMaterialPrimaryFieldByKey = React.useMemo(() => {
    const map = new Map<string, (typeof primaryEditFields)[number]>();
    primaryEditFields.forEach((field) => {
      map.set(field.key, field);
    });
    return map;
  }, [primaryEditFields]);

  const sortedRemoteMaterialDraftEntries = React.useMemo(() => {
    return buildSortedRemoteMaterialDraftEntries(remoteMaterialEditDraft, primaryEditFields);
  }, [remoteMaterialEditDraft, primaryEditFields]);

  const basicRemoteMaterialSections = React.useMemo(() => {
    return buildBasicRemoteMaterialSections(
      remoteMaterialEditDraft,
      primaryEditFields,
      basicEditSections,
    );
  }, [basicEditSections, primaryEditFields, remoteMaterialEditDraft]);

  const advancedRemoteMaterialSections = React.useMemo(() => {
    return buildAdvancedRemoteMaterialSections(
      sortedRemoteMaterialDraftEntries,
      primaryEditFields,
      advancedEditSectionsDefs,
      effectiveNetworkUiAdapter.resolveAdvancedSectionId,
    );
  }, [advancedEditSectionsDefs, effectiveNetworkUiAdapter.resolveAdvancedSectionId, primaryEditFields, sortedRemoteMaterialDraftEntries]);

  const isRemoteMaterialDynamicWaitEnabledState = React.useMemo(() => {
    return effectiveNetworkUiAdapter.isDynamicWaitEnabled(remoteMaterialEditDraft);
  }, [remoteMaterialEditDraft, effectiveNetworkUiAdapter]);

  React.useEffect(() => {
    if (!selectedPrinterSupportsNetworkSettings) {
      setPrinterRailViewMode('profiles');
      return;
    }

    if (selectedPrinterFleetCount > 0) {
      return;
    }

    if (printerRailViewMode === 'fleet') {
      setPrinterRailViewMode('profiles');
    }
  }, [printerRailViewMode, selectedPrinterFleetCount, selectedPrinterSupportsNetworkSettings]);

  React.useLayoutEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      materialSelectionInitializedRef.current = false;
      return;
    }

    const justOpened = !wasOpenRef.current;
    if (!justOpened) {
      return;
    }
    wasOpenRef.current = true;
    materialSelectionInitializedRef.current = false;

    const shouldOpenPrinterLibrary =
      initialTab === 'printer'
      && openPrinterLibraryToken > 0
      && openPrinterLibraryToken > lastHandledOpenPrinterLibraryTokenRef.current;

    const shouldOpenNetworkSettings =
      initialTab === 'printer'
      && openNetworkSettingsToken > 0
      && openNetworkSettingsToken > lastHandledOpenNetworkSettingsTokenRef.current;

    const shouldOpenMaterialAntiAliasing =
      initialTab === 'material'
      && openMaterialAntiAliasingToken > 0
      && openMaterialAntiAliasingToken > lastHandledOpenMaterialAntiAliasingTokenRef.current;

    if (shouldOpenPrinterLibrary) {
      lastHandledOpenPrinterLibraryTokenRef.current = openPrinterLibraryToken;
    }

    if (shouldOpenNetworkSettings) {
      lastHandledOpenNetworkSettingsTokenRef.current = openNetworkSettingsToken;
    }

    if (shouldOpenMaterialAntiAliasing) {
      lastHandledOpenMaterialAntiAliasingTokenRef.current = openMaterialAntiAliasingToken;
    }

    setSelectedPrinterId(profileState.activePrinterProfileId);
    lastSyncedActivePrinterRef.current = profileState.activePrinterProfileId;
    setIsMaterialEditorOpen(false);
    setIsEditingPrinter(false);
    setIsNetworkSettingsOpen(shouldOpenNetworkSettings);
    setShowPresetPicker(shouldOpenPrinterLibrary && !shouldOpenNetworkSettings);
    setPresetSearch('');
    if (presetManufacturers.length > 0) setSelectedPresetManufacturer(presetManufacturers[0]);
    const materials = getMaterialProfilesForPrinter(profileState.activePrinterProfileId, profileState);
    const activeMaterial = materials.find((material) => material.id === profileState.activeMaterialProfileId)
      ?? materials[0]
      ?? null;
    setSelectedMaterialId(activeMaterial?.id ?? null);
    setSelectedManufacturer(activeMaterial?.brand ?? null);
    setSelectedResinFamily(activeMaterial?.resinFamily ?? null);
    if (shouldOpenMaterialAntiAliasing && activeMaterial) {
      const isOfficial = typeof activeMaterial.officialTemplateId === 'string' && activeMaterial.officialTemplateId.trim().length > 0;
      if (isOfficial || activeMaterial.locked === true) {
        setMaterialLockDialogIsOfficial(isOfficial);
        setShowOfficialMaterialLockDialog(true);
      } else {
        materialEditorInitialTabOverrideRef.current = 'anti-aliasing';
        setIsMaterialEditorOpen(true);
      }
    }
  }, [
    initialTab,
    isOpen,
    openMaterialAntiAliasingToken,
    openNetworkSettingsToken,
    openPrinterLibraryToken,
    profileState.activeMaterialProfileId,
    profileState.activePrinterProfileId,
    profileState,
    presetManufacturers,
  ]);

  React.useLayoutEffect(() => {
    if (selectedMaterialPresetBrand.length === 0 && materialPresetBrands.length > 0) {
      setSelectedMaterialPresetBrand(materialPresetBrands[0]);
    }
  }, [materialPresetBrands, selectedMaterialPresetBrand]);

  React.useEffect(() => {
    if (!showMaterialPresetPicker) return;
    try {
      const dismissed = typeof window !== 'undefined' ? window.localStorage.getItem('dragonfruit.materialLibraryExplainerDismissed') : null;
      if (dismissed === 'true') return;
    } catch {}
    setShowMaterialLibraryExplainer(true);
  }, [showMaterialPresetPicker]);

  React.useLayoutEffect(() => {
    if (materialPresetLayerHeights.length === 0) {
      if (selectedMaterialPresetLayerHeight !== null) setSelectedMaterialPresetLayerHeight(null);
      return;
    }
    if (selectedMaterialPresetLayerHeight == null || !materialPresetLayerHeights.includes(selectedMaterialPresetLayerHeight)) {
      setSelectedMaterialPresetLayerHeight(materialPresetLayerHeights[0]);
    }
  }, [materialPresetLayerHeights, selectedMaterialPresetLayerHeight]);

  React.useEffect(() => {
    if (!isOpen) return;

    const sources = availablePrinterPresets
      .map((preset) => preset.imageAssetPath)
      .filter((path): path is string => typeof path === 'string' && path.trim().length > 0);

    const uniqueSources = Array.from(new Set(sources));
    uniqueSources.forEach((source) => {
      const image = new Image();
      image.decoding = 'async';
      image.src = source;
      void image.decode().catch(() => {
        // Ignore decode failures during prefetch.
      });
    });
  }, [isOpen, availablePrinterPresets]);

  React.useEffect(() => {
    if (!isOpen) return;
    if (!selectedPrinter) {
      materialSelectionInitializedRef.current = false;
      setSelectedMaterialId(null);
      setSelectedManufacturer(null);
      setSelectedResinFamily(null);
      return;
    }

    if (availableManufacturers.length === 0) {
      materialSelectionInitializedRef.current = false;
      setSelectedMaterialId(null);
      setSelectedManufacturer(null);
      setSelectedResinFamily(null);
      return;
    }

    if (selectedManufacturerValue && selectedManufacturerValue !== selectedManufacturer) {
      setSelectedManufacturer(selectedManufacturerValue);
    }

    if (selectedResinFamilyValue && selectedResinFamilyValue !== selectedResinFamily) {
      setSelectedResinFamily(selectedResinFamilyValue);
    }

    if (!selectedMaterialId || !filteredMaterialProfiles.some((material) => material.id === selectedMaterialId)) {
      const shouldRestoreRememberedSelection = !materialSelectionInitializedRef.current;
      const mappedMaterialIdForPrinter = typeof profileState.activeMaterialProfileIdByPrinterId?.[selectedPrinter.id] === 'string'
        ? profileState.activeMaterialProfileIdByPrinterId[selectedPrinter.id]!.trim()
        : '';
      const fallbackActiveMaterialId = typeof profileState.activeMaterialProfileId === 'string'
        ? profileState.activeMaterialProfileId.trim()
        : '';
      const rememberedMaterialId = [mappedMaterialIdForPrinter, fallbackActiveMaterialId]
        .find((materialId) => materialId.length > 0 && printerMaterials.some((material) => material.id === materialId))
        ?? '';

      const nextSelectedMaterialId = shouldRestoreRememberedSelection
        ? (
          rememberedMaterialId
          || filteredMaterialProfiles[0]?.id
          || printerMaterials[0]?.id
          || null
        )
        : (filteredMaterialProfiles[0]?.id ?? null);
      setSelectedMaterialId(nextSelectedMaterialId);

      const nextMaterial = nextSelectedMaterialId
        ? printerMaterials.find((material) => material.id === nextSelectedMaterialId) ?? null
        : null;
      if (nextMaterial && shouldRestoreRememberedSelection) {
        setSelectedManufacturer(nextMaterial.brand ?? null);
        setSelectedResinFamily(nextMaterial.resinFamily ?? null);
      }

      if (nextSelectedMaterialId) {
        if (shouldRestoreRememberedSelection) {
          materialSelectionInitializedRef.current = true;
        } else {
          setActiveMaterialProfile(nextSelectedMaterialId);
        }
      }
      return;
    }

    materialSelectionInitializedRef.current = true;

    if (profileState.activeMaterialProfileId !== selectedMaterialId) {
      setActiveMaterialProfile(selectedMaterialId);
    }
  }, [
    isOpen,
    profileState.activeMaterialProfileId,
    selectedPrinter,
    availableManufacturers,
    selectedManufacturer,
    selectedManufacturerValue,
    selectedResinFamily,
    selectedResinFamilyValue,
    filteredMaterialProfiles,
    selectedMaterialId,
  ]);

  const assignedTankCount = React.useMemo(() => {
    if (!multiTankMaterialPicker || !selectedPrinter) return 0;
    const count = selectedPrinter.tankCount ?? 2;
    const assignments = selectedPrinter.tankMaterials ?? [];
    let assigned = 0;
    for (let index = 0; index < count; index += 1) {
      if (assignments[index]) assigned += 1;
    }
    return assigned;
  }, [multiTankMaterialPicker, selectedPrinter]);

  const [showUnassignedTanksWarning, setShowUnassignedTanksWarning] = React.useState(false);

  // One assigned tank is enough to be useful — a profile is allowed to carry tanks
  // nobody uses yet. Only leaving with nothing assigned at all is worth interrupting.
  const requestClose = React.useCallback(() => {
    // A mismatch has to be resolved before the profile editor can be left: the
    // values decide the layer stack, so closing would hide a broken setup.
    if (unresolvedTankMismatch) {
      setTankMismatchPair(unresolvedTankMismatch);
      return;
    }
    if (multiTankMaterialPicker && assignedTankCount === 0) {
      setShowUnassignedTanksWarning(true);
      return;
    }
    onClose();
  }, [assignedTankCount, multiTankMaterialPicker, onClose, unresolvedTankMismatch]);

  // Escape unwinds this modal's own nested dialogs one at a time before it
  // closes the modal itself; nested dialogs of their own take precedence.
  useEscapeToClose(isOpen, () => {
    const closedNestedDialog = ((): boolean => {
      if (tankMismatchPair) {
        setTankMismatchPair(null);
        return true;
      }

      if (showUnassignedTanksWarning) {
        setShowUnassignedTanksWarning(false);
        return true;
      }

      if (deleteConfirmTarget) {
        setDeleteConfirmTarget(null);
        return true;
      }

      if (showOfficialMaterialLockDialog) {
        setShowOfficialMaterialLockDialog(false);
        return true;
      }

      if (showOfficialLockDialog) {
        setShowOfficialLockDialog(false);
        setOfficialLockedProfileId(null);
        return true;
      }

      if (showPrinterUpdateDiffModal) {
        setShowPrinterUpdateDiffModal(false);
        return true;
      }

      if (isEditFleetUnitModalOpen) {
        setIsEditFleetUnitModalOpen(false);
        return true;
      }

      if (isRemoteMaterialEditDialogOpen) {
        if (!isSavingRemoteMaterialEdit) {
          setIsRemoteMaterialEditDialogOpen(false);
        }
        return true;
      }

      if (isNetworkSettingsOpen) {
        setIsNetworkSettingsOpen(false);
        return true;
      }

      if (variantChooserPreset) {
        setVariantChooserPreset(null);
        return true;
      }

      if (showPresetPicker) {
        setShowPresetPicker(false);
        return true;
      }

      if (showMaterialPresetPicker) {
        setShowMaterialPresetPicker(false);
        return true;
      }

      if (isMaterialEditorOpen) {
        setIsMaterialEditorOpen(false);
        return true;
      }

      if (isCreateMaterialOpen) {
        setIsCreateMaterialOpen(false);
        return true;
      }

      if (isEditingPrinter) {
        setIsEditingPrinter(false);
        return true;
      }

      return false;
    })();

    if (closedNestedDialog) return;
    requestClose();
  });

  React.useEffect(() => {
    if (!selectedPrinter) {
      setIsMaterialEditorOpen(false);
      setIsCreateMaterialOpen(false);
    }
  }, [selectedPrinter]);

  React.useEffect(() => {
    if (!selectedPrinter) {
      setIsEditingPrinter(false);
    }
  }, [selectedPrinter]);

  React.useEffect(() => {
    if (!selectedPrinter) {
      setIsNetworkSettingsOpen(false);
      setIsAddingNetworkPrinter(false);
      lastInitializedNetworkPrinterIdRef.current = null;
      return;
    }

    if (lastInitializedNetworkPrinterIdRef.current === selectedPrinter.id) {
      return;
    }
    lastInitializedNetworkPrinterIdRef.current = selectedPrinter.id;

    setNetworkDiscoveryEnabled(selectedPrinter.network?.discoveryEnabled ?? true);
    setNetworkIpAddress(selectedPrinter.network?.ipAddress ?? '');
    setCachedDiscoveredPrinters(discoveredPrinters);
    setDiscoveredPrinters([]);
    setNetworkConnectionMessage(selectedPrinter.networkConnection?.statusText ?? '');
    setIsAddingNetworkPrinter((selectedPrinter.networkFleet?.length ?? 0) === 0);
  }, [discoveredPrinters, selectedPrinter]);

  React.useEffect(() => {
    if (!selectedPrinterSupportsNetworkSettings) {
      setIsNetworkSettingsOpen(false);
    }
  }, [selectedPrinterSupportsNetworkSettings]);

  React.useEffect(() => {
    if (!selectedPrinterUpdate) {
      setShowPrinterUpdateDiffModal(false);
    }
  }, [selectedPrinterUpdate]);

  const loadRemoteMaterials = React.useCallback(async (options?: { background?: boolean }) => {
    if (!selectedPrinterResolvedId) return;
    if (!networkUiAdapter) return;

    const host = selectedRemoteMaterialHost;
    if (!host) {
      setRemoteMaterials([]);
      setIsLoadingRemoteMaterials(false);
      setRemoteMaterialsError(`Connect to a ${selectedNetworkModeLabel} printer to load on-device materials.`);
      return;
    }

    const useBackgroundRefresh = options?.background === true;
    const cachedEntry = remoteMaterialsCacheKey
      ? remoteMaterialsCacheRef.current.get(remoteMaterialsCacheKey) ?? null
      : null;

    if (cachedEntry?.materials?.length) {
      setRemoteMaterials(cachedEntry.materials);
      if (!selectedRemoteMaterialIdRef.current && cachedEntry.selectedMaterialId) {
        setSelectedRemoteMaterialId(cachedEntry.selectedMaterialId);
      }
    }

    setIsLoadingRemoteMaterials(true);
    if (!useBackgroundRefresh) {
      setRemoteMaterialsError(null);
    }

    try {
      const response = await pluginNetworkFetch({
        pluginId: networkUiAdapter.pluginId,
        operation: networkUiAdapter.operations.materials,
        host,
      });

      const payload = await response.json().catch(() => null) as any;
      const materials = Array.isArray(payload?.materials)
        ? payload.materials.filter((item: any) => typeof item?.id === 'string' && typeof item?.name === 'string')
        : [];

      setRemoteMaterials(materials);

      const storedId = selectedPrinterResolvedId ? (readRemoteMaterialByPrinter()[selectedPrinterResolvedId] ?? '') : '';
      const preferredId = storedId
        || persistedRemoteMaterialIdForSelectedPrinter
        || selectedRemoteMaterialIdRef.current;
      const nextSelected = materials.find((item: any) => item.id === preferredId)
        ?? materials.find((item: any) => item.locked !== true)
        ?? materials[0]
        ?? null;

      if (nextSelected) {
        const processValues = effectiveNetworkUiAdapter.resolveMaterialProcessValues((nextSelected as RemoteMaterialProfile).meta ?? {});
        setSelectedRemoteMaterialId(nextSelected.id);
        updatePrinterNetworkConnectionStatus(selectedPrinterResolvedId, {
          selectedMaterialId: nextSelected.id,
          selectedMaterialName: nextSelected.name,
          selectedMaterialLayerHeightMm: processValues.layerHeightMm,
          selectedMaterialNormalExposureSec: processValues.normalExposureSec,
          selectedMaterialBottomExposureSec: processValues.bottomExposureSec,
          selectedMaterialBottomLayerCount: processValues.bottomLayerCount,
        });
      } else {
        setSelectedRemoteMaterialId('');
      }

      if (remoteMaterialsCacheKey) {
        remoteMaterialsCacheRef.current.set(remoteMaterialsCacheKey, {
          materials,
          selectedMaterialId: nextSelected?.id ?? '',
          fetchedAt: Date.now(),
        });
      }

      const errorMessage = typeof payload?.error === 'string' ? payload.error : '';
      if (errorMessage) {
        setRemoteMaterialsError(errorMessage);
      } else {
        setRemoteMaterialsError(null);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `Failed to load ${selectedNetworkModeLabel} materials.`;
      if (!cachedEntry?.materials?.length) {
        setRemoteMaterials([]);
      }
      setRemoteMaterialsError(message);
    } finally {
      setIsLoadingRemoteMaterials(false);
    }
  }, [effectiveNetworkUiAdapter, networkUiAdapter, remoteMaterialsCacheKey, selectedNetworkModeLabel, selectedRemoteMaterialHost, selectedPrinterResolvedId]);

  React.useEffect(() => {
    if (!shouldUseRemoteOnDeviceMaterials || !selectedPrinterResolvedId) {
      setRemoteMaterials([]);
      setSelectedRemoteMaterialId('');
      setIsRemoteMaterialEditDialogOpen(false);
      setRemoteMaterialsError(null);
      return;
    }

    const cachedEntry = remoteMaterialsCacheKey
      ? remoteMaterialsCacheRef.current.get(remoteMaterialsCacheKey) ?? null
      : null;
    if (cachedEntry?.materials?.length) {
      setRemoteMaterials(cachedEntry.materials);
      if (!selectedRemoteMaterialIdRef.current && cachedEntry.selectedMaterialId) {
        setSelectedRemoteMaterialId(cachedEntry.selectedMaterialId);
      }
    }

    void loadRemoteMaterials({ background: true });
  }, [loadRemoteMaterials, remoteMaterialsCacheKey, selectedPrinterResolvedId, shouldUseRemoteOnDeviceMaterials]);

  const handleSelectRemoteMaterial = React.useCallback((material: RemoteMaterialProfile) => {
    if (!selectedPrinter) return;
    const processValues = effectiveNetworkUiAdapter.resolveMaterialProcessValues(material.meta ?? {});
    setSelectedRemoteMaterialId(material.id);
    writeRemoteMaterialByPrinter(selectedPrinter.id, material.id);
    if (remoteMaterialsCacheKey) {
      const cachedEntry = remoteMaterialsCacheRef.current.get(remoteMaterialsCacheKey);
      if (cachedEntry) {
        remoteMaterialsCacheRef.current.set(remoteMaterialsCacheKey, {
          ...cachedEntry,
          selectedMaterialId: material.id,
        });
      }
    }
    updatePrinterNetworkConnectionStatus(selectedPrinter.id, {
      selectedMaterialId: material.id,
      selectedMaterialName: material.name,
      selectedMaterialLayerHeightMm: processValues.layerHeightMm,
      selectedMaterialNormalExposureSec: processValues.normalExposureSec,
      selectedMaterialBottomExposureSec: processValues.bottomExposureSec,
      selectedMaterialBottomLayerCount: processValues.bottomLayerCount,
    });
  }, [effectiveNetworkUiAdapter, remoteMaterialsCacheKey, selectedPrinter]);

  const openRemoteMaterialEditDialog = React.useCallback(() => {
    if (effectiveNetworkUiAdapter.remoteMaterialEditingWipNotice) return;
    if (!selectedRemoteMaterial) return;
    setRemoteMaterialEditDraft(effectiveNetworkUiAdapter.resolveEditDraftFromMeta(selectedRemoteMaterial.meta ?? {}));
    setRemoteMaterialEditTab('basic');
    setIsRemoteMaterialEditDialogOpen(true);
  }, [effectiveNetworkUiAdapter, selectedRemoteMaterial]);

  const openRemoteMaterialEditDialogForMaterial = React.useCallback((material: RemoteMaterialProfile) => {
    if (effectiveNetworkUiAdapter.remoteMaterialEditingWipNotice) return;
    if (material.locked) return;
    handleSelectRemoteMaterial(material);
    setRemoteMaterialEditDraft(effectiveNetworkUiAdapter.resolveEditDraftFromMeta(material.meta ?? {}));
    setRemoteMaterialEditTab('basic');
    setIsRemoteMaterialEditDialogOpen(true);
  }, [effectiveNetworkUiAdapter, handleSelectRemoteMaterial]);

  const handleSaveRemoteMaterialEdits = React.useCallback(async () => {
    if (!selectedPrinter) return;
    if (!selectedRemoteMaterial) return;
    if (!networkUiAdapter) return;

    const host = (selectedPrinter.networkConnection?.ipAddress || selectedPrinter.network?.ipAddress || '').trim();
    const profileId = Number(selectedRemoteMaterial.id);
    if (!host || !Number.isFinite(profileId) || profileId <= 0) return;

    setIsSavingRemoteMaterialEdit(true);
    setRemoteMaterialsError(null);

    try {
      const response = await pluginNetworkFetch({
        pluginId: networkUiAdapter.pluginId,
        operation: networkUiAdapter.operations.materialsEdit,
        host,
        profileId,
        fields: effectiveNetworkUiAdapter.denormalizeEditDraftForBackend(remoteMaterialEditDraft),
      });

      const payload = await response.json().catch(() => null) as any;
      if (!response.ok || payload?.ok !== true) {
        throw new Error(typeof payload?.error === 'string' ? payload.error : `Failed to save ${selectedNetworkModeLabel} material profile.`);
      }

      setIsRemoteMaterialEditDialogOpen(false);
      setNetworkConnectionMessage(`${selectedNetworkModeLabel} profile updated. Refreshing materials…`);
      await loadRemoteMaterials();
    } catch (error) {
      const message = error instanceof Error ? error.message : `Failed to save ${selectedNetworkModeLabel} profile.`;
      setRemoteMaterialsError(message);
      setNetworkConnectionMessage(message);
    } finally {
      setIsSavingRemoteMaterialEdit(false);
    }
  }, [effectiveNetworkUiAdapter, loadRemoteMaterials, remoteMaterialEditDraft, networkUiAdapter, selectedRemoteMaterial, selectedPrinter]);

  const handleRunNetworkDiscovery = React.useCallback(async () => {
    if (!selectedPrinter) return;
    if (!networkUiAdapter) return;

    if (discoveryInFlightRef.current) {
      logNetworkScanDebug('discover/skip-concurrent', {
        printerId: selectedPrinter.id,
        reason: 'scan-already-running',
      });
      return;
    }

    discoveryInFlightRef.current = true;
    const runId = ++discoveryRunIdRef.current;
    const isCurrentRun = () => discoveryRunIdRef.current === runId;

    setIsNetworkScanning(true);
    setNetworkScanPhaseLabel('Resolving friendly .local hostnames…');
    setNetworkConnectionMessage('Resolving friendly .local hostnames…');
    setNetworkScanProgressPct(8);

    try {
      const configuredHost = networkIpAddress.trim();
      const seedDevices: Array<{ id: string; name: string; ipAddress: string; status: 'online' | 'reachable' }> = [];
      const carryForwardDiscovered = [...discoveredPrinters, ...cachedDiscoveredPrinters].filter((item, index, array) => (
        array.findIndex((candidate) => candidate.ipAddress === item.ipAddress) === index
      ));

      if (isCurrentRun() && carryForwardDiscovered.length > 0) {
        setDiscoveredPrinters(carryForwardDiscovered);
      }

      logNetworkScanDebug('discover/request', {
        printerId: selectedPrinter.id,
        printerName: selectedPrinter.name,
        printerManufacturer: selectedPrinter.manufacturer ?? null,
        printerOfficialPresetId: resolveOfficialPresetIdFromProfile(selectedPrinter),
        printerResolutionX: selectedPrinter.display?.resolutionX ?? null,
        printerResolutionY: selectedPrinter.display?.resolutionY ?? null,
        printerPixelX: selectedPrinter.pixelSize?.x ?? null,
        printerPixelY: selectedPrinter.pixelSize?.y ?? null,
        scanScope: 'local-hostnames+subnet(progressive)',
        configuredHost,
        networkFilter: selectedPrinterNetworkFilterHint || null,
        modelHint: selectedPrinterModelHint ?? null,
        localHostnamesPresetCount: effectiveNetworkUiAdapter.defaultLocalHostnames.length,
      });

      if (configuredHost.length > 0) {
        const connectResponse = await pluginNetworkFetch({
          pluginId: networkUiAdapter.pluginId,
          operation: networkUiAdapter.operations.connect,
          host: configuredHost,
          networkFilter: selectedPrinterNetworkFilterHint || undefined,
          modelHint: selectedPrinterModelHint,
        });

        const connectPayload = await connectResponse.json().catch(() => null) as any;
        logNetworkScanDebug('connect/configured-host-response', {
          ok: connectResponse.ok,
          status: connectResponse.status,
          requestHost: configuredHost,
          requestedNetworkFilter: selectedPrinterNetworkFilterHint || null,
          requestedModelHint: selectedPrinterModelHint ?? null,
          connected: connectPayload?.connected === true,
          ipAddress: connectPayload?.ipAddress,
          hostName: connectPayload?.hostName,
          printerName: connectPayload?.printerName,
          printerModel: connectPayload?.printerModel,
          statusText: connectPayload?.statusText,
        });
        if (connectPayload?.connected === true && typeof connectPayload?.ipAddress === 'string') {
          const resolvedName = resolveNetworkDiscoveryDisplayName({
            printerName: connectPayload.printerName,
            hostName: connectPayload.hostName,
            printerModel: connectPayload.printerModel,
            modeLabel: selectedNetworkModeLabel,
            networkSupport: selectedPrinter.networkSupport,
            fallbackName: typeof connectPayload.ipAddress === 'string' && connectPayload.ipAddress.trim().length > 0
              ? connectPayload.ipAddress.trim()
              : configuredHost,
          });

          seedDevices.push({
            id: `${selectedPrinter.id}-configured-host`,
            name: resolvedName,
            ipAddress: connectPayload.ipAddress,
            status: 'online',
          });
        }
      }

      const localHostnameCandidates = Array.from(new Set([
        ...effectiveNetworkUiAdapter.defaultLocalHostnames,
        (selectedPrinter.name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '.local',
        configuredHost.toLowerCase().endsWith('.local') ? configuredHost.toLowerCase() : '',
      ].filter((value) => value && value.endsWith('.local'))));

      const localResponse = await pluginNetworkFetch({
        pluginId: networkUiAdapter.pluginId,
        operation: networkUiAdapter.operations.discover,
        mode: selectedPrinter.networkSupport,
        scanScope: 'local-hostnames',
        host: networkIpAddress.trim() || undefined,
        networkFilter: selectedPrinterNetworkFilterHint || undefined,
        modelHint: selectedPrinterModelHint,
        debugNetworkFilter: true,
        localHostnames: localHostnameCandidates,
        ports: [80, 8080],
      });

      const localPayload = await localResponse.json().catch(() => null) as any;
      logNetworkScanDebug('discover/local-response', {
        ok: localResponse.ok,
        status: localResponse.status,
        requestedNetworkFilter: selectedPrinterNetworkFilterHint || null,
        requestedModelHint: selectedPrinterModelHint ?? null,
        localHostnames: localHostnameCandidates,
        foundCount: Array.isArray(localPayload?.devices) ? localPayload.devices.length : 0,
        devices: Array.isArray(localPayload?.devices)
          ? localPayload.devices.map((device: any) => ({
            ipAddress: device?.ipAddress,
            hostName: device?.hostName,
            printerName: device?.printerName,
            printerModel: device?.printerModel,
            statusText: device?.statusText,
          }))
          : [],
      });
      const localDevices: any[] = Array.isArray(localPayload?.devices) ? localPayload.devices : [];
      const localDiscovered = localDevices.map((device, index) => {
        const hostName = typeof device?.hostName === 'string' ? device.hostName.trim() : '';
        const printerName = typeof device?.printerName === 'string' ? device.printerName.trim() : '';
        const printerModel = typeof device?.printerModel === 'string' ? device.printerModel.trim() : '';
        const ipAddress = typeof device?.ipAddress === 'string' ? device.ipAddress.trim() : '';

        return {
          id: `${selectedPrinter.id}-local-scan-${index}`,
          name: resolveNetworkDiscoveryDisplayName({
            printerName,
            hostName,
            printerModel,
            modeLabel: selectedNetworkModeLabel,
            networkSupport: selectedPrinter.networkSupport,
            fallbackName: `${selectedNetworkModeLabel} Printer`,
          }),
          ipAddress,
          status: 'online' as const,
        };
      }).filter((item) => item.ipAddress.length > 0);

      const baseDiscovered = [...seedDevices, ...localDiscovered].filter((item, index, array) => (
        array.findIndex((candidate) => candidate.ipAddress === item.ipAddress) === index
      ));

      setNetworkScanProgressPct(44);
      setNetworkScanPhaseLabel('Scanning local subnet…');
      setNetworkConnectionMessage(`Scanning local subnet for ${selectedNetworkModeLabel} devices…`);
            setNetworkScanProgressPct(42);
            setNetworkScanPhaseLabel('Verifying previously discovered printers…');
            setNetworkConnectionMessage('Checking if previously discovered printers are still available…');

            const verifiedCachedPrinters: typeof baseDiscovered = [];
            if (carryForwardDiscovered.length > 0) {
              for (const cachedPrinter of carryForwardDiscovered) {
                try {
                  const reachResponse = await pluginNetworkFetch({
                    pluginId: networkUiAdapter.pluginId,
                    operation: networkUiAdapter.operations.connect,
                    host: cachedPrinter.ipAddress,
                    networkFilter: selectedPrinterNetworkFilterHint || undefined,
                    modelHint: selectedPrinterModelHint,
                  });

                  const reachPayload = await reachResponse.json().catch(() => null) as any;
                  if (reachPayload?.connected === true) {
                    verifiedCachedPrinters.push({
                      ...cachedPrinter,
                      status: 'online',
                    });
                    logNetworkScanDebug('discover/cached-printer-verified', {
                      ipAddress: cachedPrinter.ipAddress,
                      name: cachedPrinter.name,
                    });
                  } else {
                    logNetworkScanDebug('discover/cached-printer-unreachable', {
                      ipAddress: cachedPrinter.ipAddress,
                      name: cachedPrinter.name,
                      reachable: false,
                    });
                  }
                } catch (err) {
                  logNetworkScanDebug('discover/cached-printer-check-error', {
                    ipAddress: cachedPrinter.ipAddress,
                    name: cachedPrinter.name,
                    error: err instanceof Error ? err.message : 'Unknown error',
                  });
                }
              }
            }

            const baseWithVerifiedCache = [...verifiedCachedPrinters, ...baseDiscovered].filter((item, index, array) => (
              array.findIndex((candidate) => candidate.ipAddress === item.ipAddress) === index
            ));
            if (isCurrentRun() && baseWithVerifiedCache.length > 0) setDiscoveredPrinters(baseWithVerifiedCache);

      setNetworkScanProgressPct(56);

      const subnetDiscovered: Array<{ id: string; name: string; ipAddress: string; status: 'online' | 'reachable' }> = [];
      let subnetPayloadLast: any = null;
      let subnetBatchStart = 0;
      let subnetTotalEndpoints = 0;
      let subnetScannedEndpoints = 0;

      while (true) {
        const response = await pluginNetworkFetch({
          pluginId: networkUiAdapter.pluginId,
          operation: networkUiAdapter.operations.discover,
          mode: selectedPrinter.networkSupport,
          scanScope: 'subnet',
          progressive: true,
          batchStart: subnetBatchStart,
          batchSize: 96,
          probeTimeoutMs: 1200,
          subnetConcurrency: 84,
          host: networkIpAddress.trim() || undefined,
          networkFilter: selectedPrinterNetworkFilterHint || undefined,
          modelHint: selectedPrinterModelHint,
          debugNetworkFilter: true,
          excludeHosts: localDiscovered.map((item) => item.ipAddress),
          seedIps: localDiscovered.map((item) => item.ipAddress),
          ports: [80, 8080],
        });

        const payload = await response.json().catch(() => null) as any;
        subnetPayloadLast = payload;
        logNetworkScanDebug('discover/subnet-batch-response', {
          ok: response.ok,
          status: response.status,
          batchStart: subnetBatchStart,
          nextBatchStart: payload?.nextBatchStart,
          done: payload?.done === true,
          scannedEndpoints: payload?.scannedEndpoints,
          totalEndpoints: payload?.totalEndpoints,
          requestedNetworkFilter: selectedPrinterNetworkFilterHint || null,
          requestedModelHint: selectedPrinterModelHint ?? null,
          foundCount: Array.isArray(payload?.devices) ? payload.devices.length : 0,
          devices: Array.isArray(payload?.devices)
            ? payload.devices.map((device: any) => ({
              ipAddress: device?.ipAddress,
              hostName: device?.hostName,
              printerName: device?.printerName,
              printerModel: device?.printerModel,
              statusText: device?.statusText,
            }))
            : [],
        });

        const devices: any[] = Array.isArray(payload?.devices) ? payload.devices : [];
        const discoveredBatch = devices.map((device, index) => {
          const hostName = typeof device?.hostName === 'string' ? device.hostName.trim() : '';
          const printerName = typeof device?.printerName === 'string' ? device.printerName.trim() : '';
          const printerModel = typeof device?.printerModel === 'string' ? device.printerModel.trim() : '';
          const ipAddress = typeof device?.ipAddress === 'string' ? device.ipAddress.trim() : '';

          return {
            id: `${selectedPrinter.id}-scan-batch-${subnetBatchStart}-${index}`,
            name: resolveNetworkDiscoveryDisplayName({
              printerName,
              hostName,
              printerModel,
              modeLabel: selectedNetworkModeLabel,
              networkSupport: selectedPrinter.networkSupport,
              fallbackName: `${selectedNetworkModeLabel} Printer`,
            }),
            ipAddress,
            status: 'online' as const,
          };
        }).filter((item) => item.ipAddress.length > 0);

        subnetDiscovered.push(...discoveredBatch);

        const liveMerged = [...baseWithVerifiedCache, ...subnetDiscovered].filter((item, index, array) => (
          array.findIndex((candidate) => candidate.ipAddress === item.ipAddress) === index
        ));
        if (isCurrentRun()) setDiscoveredPrinters(liveMerged);

        subnetTotalEndpoints = Number.isFinite(Number(payload?.totalEndpoints)) ? Number(payload.totalEndpoints) : subnetTotalEndpoints;
        subnetScannedEndpoints = Number.isFinite(Number(payload?.scannedEndpoints)) ? Number(payload.scannedEndpoints) : subnetScannedEndpoints;

        const subnetProgressRatio = subnetTotalEndpoints > 0
          ? Math.min(1, subnetScannedEndpoints / subnetTotalEndpoints)
          : 1;
        const progressPct = Math.round(56 + (subnetProgressRatio * 42));

        setNetworkScanProgressPct(Math.max(56, Math.min(98, progressPct)));
        setNetworkScanPhaseLabel(`Scanning local subnet… ${subnetScannedEndpoints}/${subnetTotalEndpoints || 0} endpoints`);

        const done = payload?.done === true;
        const nextBatchStart = Number.isFinite(Number(payload?.nextBatchStart)) ? Number(payload.nextBatchStart) : subnetScannedEndpoints;
        if (done || nextBatchStart <= subnetBatchStart) {
          break;
        }

        subnetBatchStart = nextBatchStart;
      }

      const scannedHosts = Number.isFinite(Number(subnetPayloadLast?.scannedHosts)) ? Number(subnetPayloadLast.scannedHosts) : 0;
      const scannedEndpoints = subnetScannedEndpoints;
      const scannedLocalHostnames = Number.isFinite(Number(localPayload?.scannedLocalHostnames)) ? Number(localPayload.scannedLocalHostnames) : localHostnameCandidates.length;
      const scannedSubnetHosts = Number.isFinite(Number(subnetPayloadLast?.scannedSubnetHosts)) ? Number(subnetPayloadLast.scannedSubnetHosts) : scannedHosts;

      const merged = [...baseWithVerifiedCache, ...subnetDiscovered].filter((item, index, array) => (
        array.findIndex((candidate) => candidate.ipAddress === item.ipAddress) === index
      ));

      if (isCurrentRun()) {
        setDiscoveredPrinters(merged);
        setNetworkScanProgressPct(100);
        setNetworkScanPhaseLabel('Scan complete');
        setCachedDiscoveredPrinters(merged);
      }

      logNetworkScanDebug('discover/summary', {
        mergedCount: merged.length,
        scannedHosts,
        scannedEndpoints,
        scannedLocalHostnames,
        scannedSubnetHosts,
      });

      if (merged.length > 0) {
        if (isCurrentRun()) {
          setNetworkConnectionMessage(
            `Found ${merged.length} ${selectedNetworkModeLabel} device${merged.length === 1 ? '' : 's'} (resolved ${scannedLocalHostnames} .local hostnames, scanned ${scannedSubnetHosts} subnet hosts / ${scannedEndpoints} endpoints).`,
          );
        }
      } else {
        if (isCurrentRun()) {
          setNetworkConnectionMessage(
            scannedSubnetHosts > 0 || scannedLocalHostnames > 0
              ? `No ${selectedNetworkModeLabel} devices found (resolved ${scannedLocalHostnames} .local hostnames, scanned ${scannedSubnetHosts} subnet hosts / ${scannedEndpoints} endpoints).`
              : 'No local IPv4 subnet detected by the scanner. Try entering printer IP and scanning again.',
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Discovery failed';
      logNetworkScanDebug('discover/error', {
        message,
        requestedNetworkFilter: selectedPrinterNetworkFilterHint || null,
        requestedModelHint: selectedPrinterModelHint ?? null,
      });
      if (isCurrentRun()) {
        setNetworkConnectionMessage(message);
        setNetworkScanPhaseLabel('Scan failed');
        setNetworkScanProgressPct(100);
      }
    } finally {
      if (isCurrentRun()) {
        setIsNetworkScanning(false);
        window.setTimeout(() => {
          if (!isCurrentRun()) return;
          setNetworkScanProgressPct(0);
          setNetworkScanPhaseLabel('');
        }, 500);
      }
      discoveryInFlightRef.current = false;
    }
  }, [
    cachedDiscoveredPrinters,
    discoveredPrinters,
    discoveryInFlightRef,
    discoveryRunIdRef,
    effectiveNetworkUiAdapter,
    logNetworkScanDebug,
    networkDiscoveryEnabled,
    networkIpAddress,
    networkUiAdapter,
    selectedPrinter,
    selectedPrinterModelHint,
    selectedPrinterNetworkFilterHint,
  ]);

  const handleConnectNetworkPrinter = React.useCallback(async (options?: { host?: string; closeOnSuccess?: boolean; preferredName?: string }) => {
    if (!selectedPrinter || !networkUiAdapter) return;

    const host = (options?.host ?? networkIpAddress).trim();
    const normalizeAddress = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');
    const normalizeName = normalizeNetworkDiscoveryName;

    const normalizedHost = host.toLowerCase();
    const preferredOptionName = normalizeName(options?.preferredName);
    const debugSentinelHost = '192.168.999.999';
    if (!host) {
      const now = new Date().toISOString();
      setNetworkConnectionMessage('Enter a printer IP address or host first.');
      updatePrinterNetworkConnectionStatus(selectedPrinter.id, {
        mode: selectedPrinter.networkSupport,
        connected: false,
        hostName: '',
        ipAddress: '',
        port: 80,
        lastCheckedAt: now,
        statusText: 'Missing printer host/IP.',
      });
      return false;
    }

    if (normalizedHost === debugSentinelHost) {
      const now = new Date().toISOString();
      const debugPrimaryIp = '192.168.999.999';
      const debugSecondaryIp = '192.168.999.998';

      upsertPrinterNetworkDevice(selectedPrinter.id, {
        ipAddress: debugPrimaryIp,
        hostName: 'Debug Dummy Athena A',
        connected: true,
        mode: selectedPrinter.networkSupport,
        port: 80,
        lastCheckedAt: now,
        statusText: 'Debug printer seeded',
        displayName: 'Debug Dummy Athena A',
      }, { select: true });

      upsertPrinterNetworkDevice(selectedPrinter.id, {
        ipAddress: debugSecondaryIp,
        hostName: 'Debug Dummy Athena B',
        connected: true,
        mode: selectedPrinter.networkSupport,
        port: 80,
        lastCheckedAt: now,
        statusText: 'Debug printer seeded',
        displayName: 'Debug Dummy Athena B',
      }, { select: false });

      updatePrinterNetworkSettings(selectedPrinter.id, {
        discoveryEnabled: networkDiscoveryEnabled,
        ipAddress: debugPrimaryIp,
      });

      updatePrinterNetworkConnectionStatus(selectedPrinter.id, {
        mode: selectedPrinter.networkSupport,
        connected: true,
        hostName: 'Debug Dummy Athena A',
        ipAddress: debugPrimaryIp,
        port: 80,
        lastCheckedAt: now,
        statusText: 'Debug fleet seeded',
      });

      setNetworkIpAddress(debugPrimaryIp);
      setNetworkConnectionMessage('Debug mode: seeded 2 dummy printers (Athena A + Athena B).');
      setIsAddingNetworkPrinter(false);
      return true;
    }

    setIsNetworkConnecting(true);
    setNetworkConnectionMessage(`Connecting to ${selectedNetworkModeLabel} host…`);

    try {
      const response = await pluginNetworkFetch({
        pluginId: effectiveNetworkUiAdapter.pluginId,
        operation: effectiveNetworkUiAdapter.operations.connect,
        host,
        networkFilter: selectedPrinterNetworkFilterHint || undefined,
        modelHint: selectedPrinterModelHint,
      });

      const payload = await response.json().catch(() => null) as any;
      const now = new Date().toISOString();

      if (payload?.connected === true) {
        const resolvedIpAddress = typeof payload.ipAddress === 'string' ? payload.ipAddress : host;
        const normalizedResolvedIp = normalizeAddress(resolvedIpAddress);
        const normalizedRequestedHost = normalizeAddress(host);

        const knownDevice = managedNetworkPrinters.find((device) => {
          const deviceIp = normalizeAddress(device.ipAddress);
          return deviceIp.length > 0 && (deviceIp === normalizedResolvedIp || deviceIp === normalizedRequestedHost);
        });

        const discoveredDevice = discoveredPrinters.find((device) => {
          const candidateIp = normalizeAddress((device as any)?.ipAddress);
          return candidateIp.length > 0 && (candidateIp === normalizedResolvedIp || candidateIp === normalizedRequestedHost);
        });

        const preferredKnownName = [
          normalizeName(knownDevice?.displayName),
          normalizeName(knownDevice?.hostName),
          normalizeName((discoveredDevice as any)?.name),
        ].find((value) => value.length > 0 && !looksLikeGenericNetworkDiscoveryName(value, {
          modeLabel: selectedNetworkModeLabel,
          networkSupport: selectedPrinter.networkSupport,
          printerModel: normalizeName(payload.printerModel),
        }));

        const preferredPayloadName = [
          normalizeName(payload.printerName),
          normalizeName(payload.hostName),
        ].find((value) => {
          if (!value) return false;
          if (looksLikeGenericNetworkDiscoveryName(value, {
            modeLabel: selectedNetworkModeLabel,
            networkSupport: selectedPrinter.networkSupport,
            printerModel: normalizeName(payload.printerModel),
          })) return false;
          const normalizedValue = normalizeAddress(value);
          return normalizedValue !== normalizedRequestedHost && normalizedValue !== normalizedResolvedIp;
        });

        const fallbackPayloadName = resolveNetworkDiscoveryDisplayName({
          printerName: payload.printerName,
          hostName: payload.hostName,
          printerModel: payload.printerModel,
          modeLabel: selectedNetworkModeLabel,
          networkSupport: selectedPrinter.networkSupport,
          fallbackName: resolvedIpAddress,
        });

        const resolvedHostName = preferredPayloadName
          || (preferredOptionName && !looksLikeGenericNetworkDiscoveryName(preferredOptionName, {
            modeLabel: selectedNetworkModeLabel,
            networkSupport: selectedPrinter.networkSupport,
            printerModel: normalizeName(payload.printerModel),
          }) ? preferredOptionName : '')
          || preferredKnownName
          || fallbackPayloadName
          || host;

        upsertPrinterNetworkDevice(selectedPrinter.id, {
          ipAddress: resolvedIpAddress,
          hostName: resolvedHostName,
          connected: true,
          mode: selectedPrinter.networkSupport,
          port: Number.isFinite(Number(payload.port)) ? Number(payload.port) : 80,
          lastCheckedAt: now,
          statusText: typeof payload.statusText === 'string' ? payload.statusText : 'Connected',
          displayName: resolvedHostName,
        }, { select: true });

        updatePrinterNetworkSettings(selectedPrinter.id, {
          discoveryEnabled: networkDiscoveryEnabled,
          ipAddress: resolvedIpAddress,
        });

        setNetworkIpAddress(resolvedIpAddress);

        updatePrinterNetworkConnectionStatus(selectedPrinter.id, {
          mode: selectedPrinter.networkSupport,
          connected: true,
          hostName: resolvedHostName,
          ipAddress: resolvedIpAddress,
          port: Number.isFinite(Number(payload.port)) ? Number(payload.port) : 80,
          lastCheckedAt: now,
          statusText: typeof payload.statusText === 'string' ? payload.statusText : 'Connected',
        });

        setNetworkConnectionMessage(`Connected to ${resolvedHostName}`);
        setIsAddingNetworkPrinter(false);
        if (options?.closeOnSuccess) {
          setIsNetworkSettingsOpen(false);
        }
        return true;
      } else {
        const statusText = typeof payload?.statusText === 'string'
          ? payload.statusText
          : `${selectedNetworkModeLabel} host unreachable.`;

        updatePrinterNetworkConnectionStatus(selectedPrinter.id, {
          mode: selectedPrinter.networkSupport,
          connected: false,
          hostName: '',
          ipAddress: host,
          port: Number.isFinite(Number(payload?.port)) ? Number(payload.port) : 80,
          lastCheckedAt: now,
          statusText,
        });

        setNetworkConnectionMessage(statusText);
        return false;
      }
    } catch (error) {
      const now = new Date().toISOString();
      const statusText = error instanceof Error ? error.message : 'Connection failed';

      updatePrinterNetworkConnectionStatus(selectedPrinter.id, {
        mode: selectedPrinter.networkSupport,
        connected: false,
        hostName: '',
        ipAddress: host,
        port: 80,
        lastCheckedAt: now,
        statusText,
      });

      setNetworkConnectionMessage(statusText);
      return false;
    } finally {
      setIsNetworkConnecting(false);
    }
  }, [
    discoveredPrinters,
    effectiveNetworkUiAdapter,
    managedNetworkPrinters,
    networkDiscoveryEnabled,
    networkIpAddress,
    networkUiAdapter,
    selectedNetworkModeLabel,
    selectedPrinter,
    selectedPrinterModelHint,
    selectedPrinterNetworkFilterHint,
  ]);

  const handleSelectManagedPrinter = React.useCallback((device: PrinterNetworkDevice) => {
    if (!selectedPrinter) return;
    selectPrinterNetworkDevice(selectedPrinter.id, device.id);
    setNetworkIpAddress(device.ipAddress);
    setNetworkConnectionMessage(`Selected ${device.displayName || device.hostName || device.ipAddress}`);
  }, [selectedPrinter]);

  const handleDisconnectManagedPrinter = React.useCallback((device: PrinterNetworkDevice) => {
    if (!selectedPrinter) return;
    disconnectPrinterNetworkDevice(selectedPrinter.id, device.id);
    setNetworkConnectionMessage(`Disconnected ${device.displayName || device.hostName || device.ipAddress}`);
  }, [selectedPrinter]);

  const handleRemoveManagedPrinter = React.useCallback((device: PrinterNetworkDevice) => {
    if (!selectedPrinter) return;
    removePrinterNetworkDevice(selectedPrinter.id, device.id);
    if (networkIpAddress.trim() === device.ipAddress.trim()) {
      setNetworkIpAddress('');
    }
    setNetworkConnectionMessage(`Removed ${device.displayName || device.hostName || device.ipAddress} from this profile fleet.`);
  }, [networkIpAddress, selectedPrinter]);

  const handleOpenNetworkSettings = React.useCallback(() => {
    if (!selectedPrinter) return;
    setNetworkDiscoveryEnabled(selectedPrinter.network?.discoveryEnabled ?? true);
    setNetworkIpAddress(selectedPrinter.network?.ipAddress ?? '');
    setIsAddingNetworkPrinter((selectedPrinter.networkFleet?.length ?? 0) === 0);
    setIsNetworkSettingsOpen(true);
  }, [selectedPrinter]);

  const handleOpenEditFleetUnitModal = React.useCallback(() => {
    if (!selectedPrinter) return;
    const target = activeManagedNetworkPrinter ?? managedNetworkPrinters[0] ?? null;
    if (!target) return;
    setEditingFleetUnitId(target.id);
    setEditingFleetUnitNickname(target.displayName || target.hostName || target.ipAddress || '');
    setEditingFleetUnitImageDataUrl(target.imageDataUrl ?? null);
    setIsEditFleetUnitModalOpen(true);
  }, [activeManagedNetworkPrinter, managedNetworkPrinters, selectedPrinter]);

  const handleSaveFleetUnitEdits = React.useCallback(() => {
    if (!selectedPrinter) return;
    if (!editingFleetUnit) return;

    const nextDisplayName = editingFleetUnitNickname.trim()
      || editingFleetUnit.hostName
      || editingFleetUnit.ipAddress
      || 'Printer';

    upsertPrinterNetworkDevice(selectedPrinter.id, {
      id: editingFleetUnit.id,
      ipAddress: editingFleetUnit.ipAddress,
      displayName: nextDisplayName,
      imageDataUrl: editingFleetUnitImageDataUrl?.trim() ?? '',
    });

    setIsEditFleetUnitModalOpen(false);
  }, [editingFleetUnit, editingFleetUnitImageDataUrl, editingFleetUnitNickname, selectedPrinter]);

  const handleResetFleetUnitDraft = React.useCallback(() => {
    if (!editingFleetUnit) return;
    setEditingFleetUnitNickname(editingFleetUnit.hostName || editingFleetUnit.ipAddress || 'Printer');
    setEditingFleetUnitImageDataUrl(null);
  }, [editingFleetUnit]);

  const handleFleetUnitImageUploadChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return;

    const reader = new FileReader();
    reader.onload = async () => {
      const result = reader.result;
      if (typeof result !== 'string') return;
      const normalized = await normalizeUploadedPrinterImageDataUrl(result);
      setEditingFleetUnitImageDataUrl(normalized);
    };
    reader.readAsDataURL(file);
  }, []);

  React.useEffect(() => {
    if (!isMaterialEditorOpen || !selectedMaterial) return;
    const rememberedTab = selectedPrinter
      ? readMaterialEditorTabByPrinter()[selectedPrinter.id]
      : undefined;
    const validRememberedTab = rememberedTab
      && replacementMaterialEditorTabs.some((tab) => tab.id === rememberedTab)
      ? rememberedTab
      : null;
    setMaterialEditorTab(
      materialEditorInitialTabOverrideRef.current
      ?? validRememberedTab
      ?? replacementMaterialEditorDefaultTab,
    );
    materialEditorInitialTabOverrideRef.current = null;
    setEditMaterialDraft({
      name: selectedMaterial.name,
      brand: selectedMaterial.brand,
      // The colour is part of the material meta: without it here, an edit that changed
      // it saved nothing and the profile reopened on the old value.
      color: selectedMaterial.color,
      currencyCode: selectedMaterial.currencyCode || 'USD',
      bottlePrice: selectedMaterial.bottlePrice,
      bottleCapacityMl: selectedMaterial.bottleCapacityMl,
      resinFamily: selectedMaterial.resinFamily,
      scaleCompensationPct: {
        x: selectedMaterial.scaleCompensationPct.x,
        y: selectedMaterial.scaleCompensationPct.y,
        z: selectedMaterial.scaleCompensationPct.z,
      },
      layerHeightMm: selectedMaterial.layerHeightMm,
      normalExposureSec: selectedMaterial.normalExposureSec,
      bottomExposureSec: selectedMaterial.bottomExposureSec,
      bottomLayerCount: selectedMaterial.bottomLayerCount,
      liftDistanceMm: selectedMaterial.liftDistanceMm,
      liftSpeedMmMin: selectedMaterial.liftSpeedMmMin,
      retractSpeedMmMin: selectedMaterial.retractSpeedMmMin,
      minimumAaAlphaPercent: selectedMaterial.minimumAaAlphaPercent,
      antiAliasingSettings: selectedMaterial.antiAliasingSettings ?? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
      compatiblePrinterProfileIds: selectedMaterial.compatiblePrinterProfileIds,
    });
    if (selectedPrinter) {
      setEditMaterialLocalSettingsByOutput(
        mergeWithLocalSettingsDefaults(
          selectedPrinter.display.outputFormat,
          selectedResolvedSettingsMode,
          selectedMaterial.localSettingsByOutput,
        ),
      );
    }
  }, [isMaterialEditorOpen, replacementMaterialEditorDefaultTab, replacementMaterialEditorTabs, selectedMaterial, selectedPrinter, selectedResolvedSettingsMode]);

  const handlePickPrinter = React.useCallback((printerId: string) => {
    materialSelectionInitializedRef.current = false;
    setSelectedPrinterId(printerId);
    setIsEditingPrinter(false);
    setActivePrinterProfile(printerId);
    const snapshot = getProfileStoreSnapshot();
    const materials = getMaterialProfilesForPrinter(printerId, snapshot);
    const mappedId = typeof snapshot.activeMaterialProfileIdByPrinterId?.[printerId] === 'string'
      ? snapshot.activeMaterialProfileIdByPrinterId[printerId]!.trim()
      : '';
    const restored = materials.find((material) => material.id === mappedId)
      ?? materials.find((material) => material.id === snapshot.activeMaterialProfileId)
      ?? materials[0]
      ?? null;
    setSelectedMaterialId(restored?.id ?? null);
    if (restored) {
      setSelectedManufacturer((restored.brand || 'Default').trim() || 'Default');
      setSelectedResinFamily(restored.resinFamily);
    }
  }, []);

  // The active printer can change outside this modal (for example "Keep" on the
  // scene-material prompt). Keep the local selection following the store.
  React.useEffect(() => {
    if (!isOpen) {
      lastSyncedActivePrinterRef.current = null;
      return;
    }
    const activeId = profileState.activePrinterProfileId;
    if (!activeId || lastSyncedActivePrinterRef.current === activeId) return;
    lastSyncedActivePrinterRef.current = activeId;

    setSelectedPrinterId(activeId);
    const materials = getMaterialProfilesForPrinter(activeId, profileState);
    const mappedId = typeof profileState.activeMaterialProfileIdByPrinterId?.[activeId] === 'string'
      ? profileState.activeMaterialProfileIdByPrinterId[activeId]!.trim()
      : '';
    const restored = materials.find((material) => material.id === mappedId)
      ?? materials.find((material) => material.id === profileState.activeMaterialProfileId)
      ?? materials[0]
      ?? null;
    setSelectedMaterialId(restored?.id ?? null);
    if (restored) {
      setSelectedManufacturer((restored.brand || 'Default').trim() || 'Default');
      setSelectedResinFamily(restored.resinFamily);
    }
  }, [isOpen, profileState]);

  const handleAddPrinter = React.useCallback(() => {
    setSelectedLibraryPresetIds(new Set());
    setShowPresetPicker(true);
  }, []);

  const handleAddPrinterFromPreset = React.useCallback((presetId: string) => {
    const newId = addPrinterProfileFromPreset(presetId);
    handlePickPrinter(newId);
    setShowPresetPicker(false);
    setPresetSearch('');
    if (presetManufacturers.length > 0) setSelectedPresetManufacturer(presetManufacturers[0]);
  }, [handlePickPrinter, presetManufacturers]);

  const handleAddSelectedPrinterPresets = React.useCallback(() => {
    if (selectedLibraryPresetIds.size === 0) return;
    let lastId: string | null = null;
    for (const presetId of selectedLibraryPresetIds) {
      lastId = addPrinterProfileFromPreset(presetId);
    }
    if (lastId) handlePickPrinter(lastId);
    setShowPresetPicker(false);
    setPresetSearch('');
    setSelectedLibraryPresetIds(new Set());
    if (presetManufacturers.length > 0) setSelectedPresetManufacturer(presetManufacturers[0]);
  }, [selectedLibraryPresetIds, handlePickPrinter, presetManufacturers]);

  const handleResolveVariant = React.useCallback((
    variantPresetId: string,
    networkContext?: PrinterVariantPickerNetworkContext,
  ) => {
    if (networkContext) {
      // Network-resolved: create the profile immediately, connected and ready.
      const newId = addPrinterProfileFromPreset(variantPresetId);
      const displayName = networkContext.printerName?.trim() || networkContext.host;
      upsertPrinterNetworkDevice(newId, {
        ipAddress: networkContext.host,
        port: networkContext.port ?? 80,
        connected: true,
        mode: networkContext.mode as PrinterNetworkSupport | undefined,
        hostName: displayName,
        lastCheckedAt: new Date().toISOString(),
        statusText: 'Connected',
        displayName,
      }, { select: true });
      handlePickPrinter(newId);
      setVariantChooserPreset(null);
      setShowPresetPicker(false);
      setPresetSearch('');
      setSelectedLibraryPresetIds(new Set());
      if (presetManufacturers.length > 0) setSelectedPresetManufacturer(presetManufacturers[0]);
      return;
    }
    // Manual-resolved: join the pending multi-select set (added on "Add").
    setSelectedLibraryPresetIds((prev) => {
      const next = new Set(prev);
      if (next.has(variantPresetId)) next.delete(variantPresetId);
      else next.add(variantPresetId);
      return next;
    });
    setVariantChooserPreset(null);
  }, [handlePickPrinter, presetManufacturers]);

  const requestDeleteSelectedPrinter = React.useCallback(() => {
    if (!selectedPrinter) return;
    setDeleteConfirmTarget({ kind: 'printer', id: selectedPrinter.id, name: selectedPrinter.name });
  }, [selectedPrinter]);

  const handleAddMaterial = React.useCallback(() => {
    if (!selectedPrinter) return;
    setMaterialEditorTab('meta');
    setNewMaterialDraft({
      name: `Material ${printerMaterials.length + 1}`,
      brand: selectedManufacturerValue ?? 'Default',
      currencyCode: 'USD',
      bottlePrice: 0,
      bottleCapacityMl: 1000,
      resinFamily: selectedResinFamilyValue ?? 'standard',
      scaleCompensationPct: { x: 0, y: 0, z: 0 },
      layerHeightMm: 0.05,
      normalExposureSec: 2.5,
      bottomExposureSec: 28,
      bottomLayerCount: 5,
      liftDistanceMm: 6,
      liftSpeedMmMin: 60,
      retractSpeedMmMin: 150,
      minimumAaAlphaPercent: 35,
      antiAliasingSettings: DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
    });
    setNewMaterialLocalSettingsByOutput(
      resolveDefaultLocalSettingsForOutput(
        selectedPrinter.display.outputFormat,
        selectedResolvedSettingsMode,
      ),
    );
    setIsCreateMaterialOpen(true);
  }, [printerMaterials.length, replacementMaterialEditorDefaultTab, selectedPrinter, selectedManufacturerValue, selectedResinFamilyValue, selectedResolvedSettingsMode]);

  const handleApplyMaterialLibraryPreset = React.useCallback((preset: MaterialPreset) => {
    if (!selectedPrinter) return;
    setShowMaterialPresetPicker(false);
    setMaterialEditorTab('meta');
    setNewMaterialDraft({
      name: preset.name,
      brand: preset.brand ?? 'Default',
      currencyCode: preset.currencyCode ?? 'USD',
      bottlePrice: preset.bottlePrice ?? 0,
      bottleCapacityMl: preset.bottleCapacityMl ?? 1000,
      resinFamily: preset.resinFamily ?? 'standard',
      scaleCompensationPct: preset.scaleCompensationPct ?? { x: 0, y: 0, z: 0 },
      layerHeightMm: preset.layerHeightMm ?? 0.05,
      normalExposureSec: preset.normalExposureSec ?? 2.5,
      bottomExposureSec: preset.bottomExposureSec ?? 28,
      bottomLayerCount: preset.bottomLayerCount ?? 5,
      liftDistanceMm: preset.liftDistanceMm ?? 6,
      liftSpeedMmMin: preset.liftSpeedMmMin ?? 60,
      retractSpeedMmMin: preset.retractSpeedMmMin ?? 150,
      minimumAaAlphaPercent: preset.minimumAaAlphaPercent ?? 35,
      antiAliasingSettings: preset.antiAliasingSettings ?? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
      ...(preset.templateId ? { officialTemplateId: preset.templateId } : {}),
      ...(preset.profileVersion != null ? { officialTemplateVersion: preset.profileVersion } : {}),
    });
    setNewMaterialLocalSettingsByOutput(
      preset.localSettingsByOutput
        ? (preset.localSettingsByOutput as Record<string, Record<string, string | number | boolean>>)
        : resolveDefaultLocalSettingsForOutput(
            selectedPrinter.display.outputFormat,
            selectedResolvedSettingsMode,
          ),
    );
    setIsCreateMaterialOpen(true);
  }, [selectedPrinter, selectedResolvedSettingsMode]);

  const handleOpenMaterialLibrary = React.useCallback(() => {
    setSelectedLibraryMaterialKeys(new Set());
    setShowMaterialPresetPicker(true);
    setMaterialPresetSearch('');
    if (materialPresetBrands.length > 0) setSelectedMaterialPresetBrand(materialPresetBrands[0]);
  }, [materialPresetBrands]);

  const handleAddSelectedMaterialPresets = React.useCallback(() => {
    if (!selectedPrinter || selectedLibraryMaterialKeys.size === 0) return;
    let lastId: string | null = null;
    let lastBrand = 'Default';
    let lastFamily = 'standard';
    for (const key of selectedLibraryMaterialKeys) {
      const preset = availableMaterialPresets.find(
        (p) => (p.templateId ?? `${p.brand}::${p.name}`) === key,
      );
      if (!preset) continue;
      const newId = addMaterialProfile(selectedPrinter.id, {
        name: preset.name,
        brand: (preset.brand ?? 'Default').trim() || 'Default',
        currencyCode: preset.currencyCode ?? 'USD',
        bottlePrice: preset.bottlePrice ?? 0,
        bottleCapacityMl: preset.bottleCapacityMl ?? 1000,
        resinFamily: preset.resinFamily ?? 'standard',
        scaleCompensationPct: preset.scaleCompensationPct ?? { x: 0, y: 0, z: 0 },
        layerHeightMm: preset.layerHeightMm ?? 0.05,
        normalExposureSec: preset.normalExposureSec ?? 2.5,
        bottomExposureSec: preset.bottomExposureSec ?? 28,
        bottomLayerCount: preset.bottomLayerCount ?? 5,
        liftDistanceMm: preset.liftDistanceMm ?? 6,
        liftSpeedMmMin: preset.liftSpeedMmMin ?? 60,
        retractSpeedMmMin: preset.retractSpeedMmMin ?? 150,
        minimumAaAlphaPercent: preset.minimumAaAlphaPercent ?? 35,
        antiAliasingSettings: preset.antiAliasingSettings ?? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
        ...(preset.templateId ? { officialTemplateId: preset.templateId } : {}),
        ...(preset.profileVersion != null ? { officialTemplateVersion: preset.profileVersion } : {}),
        localSettingsByOutput: preset.localSettingsByOutput
          ? (preset.localSettingsByOutput as Record<string, Record<string, string | number | boolean>>)
          : resolveDefaultLocalSettingsForOutput(selectedPrinter.display.outputFormat, selectedResolvedSettingsMode),
      });
      lastId = newId;
      lastBrand = (preset.brand ?? 'Default').trim() || 'Default';
      lastFamily = preset.resinFamily ?? 'standard';
    }
    if (lastId) {
      setSelectedManufacturer(lastBrand);
      setSelectedResinFamily(lastFamily as 'standard' | 'abs-like' | 'tough' | 'flexible' | 'engineering' | 'other');
      setSelectedMaterialId(lastId);
      setActiveMaterialProfile(lastId);
    }
    setShowMaterialPresetPicker(false);
    setSelectedLibraryMaterialKeys(new Set());
  }, [selectedPrinter, selectedLibraryMaterialKeys, availableMaterialPresets, selectedResolvedSettingsMode]);

  const handleCreateMaterial = React.useCallback(() => {
    if (!selectedPrinter) return;

    const newId = addMaterialProfile(selectedPrinter.id, {
      ...newMaterialDraft,
      name: newMaterialDraft.name.trim() || `Material ${printerMaterials.length + 1}`,
      brand: newMaterialDraft.brand.trim() || 'Default',
      localSettingsByOutput: newMaterialLocalSettingsByOutput,
    });

    setSelectedManufacturer((newMaterialDraft.brand || 'Default').trim() || 'Default');
    setSelectedResinFamily(newMaterialDraft.resinFamily);
    setSelectedMaterialId(newId);
    setActiveMaterialProfile(newId);
    setIsCreateMaterialOpen(false);
  }, [newMaterialDraft, newMaterialLocalSettingsByOutput, printerMaterials.length, selectedPrinter]);

  const requestDeleteSelectedMaterial = React.useCallback(() => {
    if (!selectedMaterial || selectedMaterialIsShared) return;
    setDeleteConfirmTarget({ kind: 'material', id: selectedMaterial.id, name: selectedMaterial.name });
  }, [selectedMaterial, selectedMaterialIsShared]);

  const openSelectedMaterialEditor = React.useCallback(() => {
    if (!selectedMaterial) return;
    const isOfficial = typeof selectedMaterial.officialTemplateId === 'string' && selectedMaterial.officialTemplateId.trim().length > 0;
    if (isOfficial || selectedMaterial.locked === true) {
      setMaterialLockDialogIsOfficial(isOfficial);
      setShowOfficialMaterialLockDialog(true);
      return;
    }
    materialEditorInitialTabOverrideRef.current = null;
    setIsMaterialEditorOpen(true);
  }, [selectedMaterial]);

  const handleConfirmDelete = React.useCallback(() => {
    if (!deleteConfirmTarget) return;

    if (deleteConfirmTarget.kind === 'printer') {
      removePrinterProfile(deleteConfirmTarget.id);
      // Removing the last printer profile should surface the first-run
      // onboarding (shown whenever there are no printer profiles) — close the
      // modal rather than leaving its empty "Welcome" state open.
      if (getProfileStoreSnapshot().printerProfiles.length === 0) {
        onClose();
      }
    } else {
      removeMaterialProfile(deleteConfirmTarget.id);
    }

    setDeleteConfirmTarget(null);
  }, [deleteConfirmTarget, onClose]);

  const handleSaveMaterialEdits = React.useCallback(() => {
    if (!selectedMaterial) return;

    updateMaterialProfile(selectedMaterial.id, {
      ...editMaterialDraft,
      name: editMaterialDraft.name.trim() || selectedMaterial.name,
      brand: editMaterialDraft.brand.trim() || 'Default',
      currencyCode: editMaterialDraft.currencyCode.trim().toUpperCase() || 'USD',
      localSettingsByOutput: editMaterialLocalSettingsByOutput,
    });

    setIsMaterialEditorOpen(false);
  }, [editMaterialDraft, editMaterialLocalSettingsByOutput, selectedMaterial]);

  const handleMaterialEditorTabChange = React.useCallback((tab: string) => {
    setMaterialEditorTab(tab);
    if (selectedPrinter) writeMaterialEditorTabByPrinter(selectedPrinter.id, tab);
  }, [selectedPrinter]);

  const handleApplySelectedPrinterOfficialUpdate = React.useCallback(() => {
    if (!selectedPrinterUpdate) return;
    applyOfficialPrinterProfileUpdate(selectedPrinterUpdate.printerProfileId);
  }, [selectedPrinterUpdate]);

  const handleApplySelectedMaterialOfficialUpdate = React.useCallback(() => {
    if (!selectedMaterialUpdate) return;
    applyOfficialMaterialProfileUpdate(selectedMaterialUpdate.materialProfileId);
  }, [selectedMaterialUpdate]);

  const handleDuplicateSelectedPrinterAsCustom = React.useCallback(() => {
    if (!selectedPrinter) return;
    const newId = duplicatePrinterProfileAsCustom(selectedPrinter.id);
    handlePickPrinter(newId);
    setIsEditingPrinter(true);
  }, [handlePickPrinter, selectedPrinter]);

  const showOfficialProfileDialog = React.useCallback((profileId: string) => {
    setOfficialLockedProfileId(profileId);
    setShowOfficialLockDialog(true);
  }, []);

  const handleDuplicateOfficialProfile = React.useCallback(() => {
    if (!officialLockedProfileId) return;
    const newId = duplicatePrinterProfileAsCustom(officialLockedProfileId);
    handlePickPrinter(newId);
    setShowOfficialLockDialog(false);
    setOfficialLockedProfileId(null);
    setIsEditingPrinter(true);
  }, [officialLockedProfileId, handlePickPrinter]);

  const duplicateSelectedMaterial = React.useCallback((openEditor: boolean) => {
    if (!selectedMaterial || !selectedPrinter) return;
    const baseName = selectedMaterial.name.includes('Custom') ? selectedMaterial.name : `${selectedMaterial.name} Custom`;
    const newId = addMaterialProfile(selectedPrinter.id, {
      name: baseName,
      brand: selectedMaterial.brand,
      currencyCode: selectedMaterial.currencyCode,
      bottlePrice: selectedMaterial.bottlePrice,
      bottleCapacityMl: selectedMaterial.bottleCapacityMl,
      resinFamily: selectedMaterial.resinFamily,
      scaleCompensationPct: selectedMaterial.scaleCompensationPct,
      layerHeightMm: selectedMaterial.layerHeightMm,
      normalExposureSec: selectedMaterial.normalExposureSec,
      bottomExposureSec: selectedMaterial.bottomExposureSec,
      bottomLayerCount: selectedMaterial.bottomLayerCount,
      liftDistanceMm: selectedMaterial.liftDistanceMm,
      liftSpeedMmMin: selectedMaterial.liftSpeedMmMin,
      retractSpeedMmMin: selectedMaterial.retractSpeedMmMin,
      minimumAaAlphaPercent: selectedMaterial.minimumAaAlphaPercent,
      antiAliasingSettings: selectedMaterial.antiAliasingSettings ?? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
      compatiblePrinterProfileIds: selectedMaterial.compatiblePrinterProfileIds,
      localSettingsByOutput: selectedMaterial.localSettingsByOutput,
      officialTemplateId: undefined,
      officialTemplateVersion: undefined,
      locked: false,
    });
    setSelectedMaterialId(newId);
    setActiveMaterialProfile(newId);
    setShowOfficialMaterialLockDialog(false);
    if (openEditor) {
      materialEditorInitialTabOverrideRef.current = null;
      setIsMaterialEditorOpen(true);
    }
  }, [selectedMaterial, selectedPrinter]);

  const handleDuplicateMaterialAsCustom = React.useCallback(() => {
    duplicateSelectedMaterial(true);
  }, [duplicateSelectedMaterial]);

  const handleDuplicateSelectedMaterial = React.useCallback(() => {
    duplicateSelectedMaterial(true);
  }, [duplicateSelectedMaterial]);

  const handleToggleMaterialLock = React.useCallback(() => {
    if (!selectedMaterial) return;
    const isOfficial = typeof selectedMaterial.officialTemplateId === 'string' && selectedMaterial.officialTemplateId.trim().length > 0;
    if (isOfficial) return;
    setMaterialProfileLocked(selectedMaterial.id, selectedMaterial.locked !== true);
  }, [selectedMaterial]);

  const triggerImageUpload = React.useCallback((printerId: string) => {
    setUploadTargetPrinterId(printerId);
    imageUploadInputRef.current?.click();
  }, []);

  const handleImageUploadChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const printerId = uploadTargetPrinterId;
    const file = event.target.files?.[0];
    event.currentTarget.value = '';
    if (!printerId || !file) return;
    if (!file.type.startsWith('image/')) return;

    const reader = new FileReader();
    reader.onload = async () => {
      const result = reader.result;
      if (typeof result !== 'string') return;
      const normalized = await normalizeUploadedPrinterImageDataUrl(result);
      updatePrinterProfile(printerId, { imageDataUrl: normalized });
    };
    reader.readAsDataURL(file);
  }, [uploadTargetPrinterId]);

  const handleExportSelectedPrinterBundle = React.useCallback(() => {
    void (async () => {
      if (!selectedPrinter) return;
      const snapshot = getProfileStoreSnapshot();
      const printer = snapshot.printerProfiles.find((item) => item.id === selectedPrinter.id);
      if (!printer) return;

      const materials = getMaterialProfilesForPrinter(printer.id, snapshot);
      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        printer,
        materials,
      };

      const safeName = printer.name.replace(/[^a-z0-9-_]+/gi, '_').toLowerCase();
      const suggestedFilename = `${safeName || 'printer-profile'}-bundle.json`;
      const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));

      try {
        await savePrintArtifactWithNativeDialog(bytes, suggestedFilename);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (message.toLowerCase().includes('cancel')) return;
        throw error;
      }
    })();
  }, [selectedPrinter]);

  const handleImportSelectedPrinterBundle = React.useCallback(() => {
    void (async () => {
      try {
        const picked = await pickOpenFilesWithNativeDialog('bundle', false);
        const sourcePath = picked[0]?.path?.trim();
        if (!sourcePath) return;

        const bytes = await readPrintArtifactBytesFromPath(sourcePath);
        const payload = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        importPrinterBundle(payload);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (message.toLowerCase().includes('cancel')) return;
        console.warn('[ProfileSettingsModal] Failed to import printer bundle', error);
      }
    })();
  }, []);

  const handleExportSelectedMaterialBundle = React.useCallback(() => {
    void (async () => {
      if (!selectedMaterial) return;

      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        material: selectedMaterial,
      };

      const safeName = selectedMaterial.name.replace(/[^a-z0-9-_]+/gi, '_').toLowerCase();
      const suggestedFilename = `${safeName || 'material-profile'}-bundle.json`;
      const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));

      try {
        await savePrintArtifactWithNativeDialog(bytes, suggestedFilename);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (message.toLowerCase().includes('cancel')) return;
        throw error;
      }
    })();
  }, [selectedMaterial]);

  const handleImportSelectedMaterialBundle = React.useCallback(() => {
    void (async () => {
      try {
        if (!selectedPrinter) return;

        const picked = await pickOpenFilesWithNativeDialog('bundle', false);
        const sourcePath = picked[0]?.path?.trim();
        if (!sourcePath) return;

        const bytes = await readPrintArtifactBytesFromPath(sourcePath);
        const payload = JSON.parse(new TextDecoder().decode(bytes)) as {
          material?: Partial<MaterialProfile>;
        };

        const source = payload?.material;
        if (!source || typeof source !== 'object') {
          throw new Error('[ProfileSettingsModal] Invalid material bundle payload');
        }

        const importedId = addMaterialProfile(selectedPrinter.id, {
          officialTemplateId: typeof source.officialTemplateId === 'string' && source.officialTemplateId.trim().length > 0
            ? source.officialTemplateId.trim()
            : undefined,
          officialTemplateVersion: Number.isFinite(Number(source.officialTemplateVersion))
            ? Number(source.officialTemplateVersion)
            : undefined,
          name: typeof source.name === 'string' && source.name.trim().length > 0
            ? source.name.trim()
            : `Material ${printerMaterials.length + 1}`,
          brand: typeof source.brand === 'string' && source.brand.trim().length > 0
            ? source.brand.trim()
            : 'Default',
          currencyCode: typeof source.currencyCode === 'string' && source.currencyCode.trim().length > 0
            ? source.currencyCode.trim().toUpperCase()
            : 'USD',
          bottlePrice: Number.isFinite(Number(source.bottlePrice)) ? Number(source.bottlePrice) : 0,
          bottleCapacityMl: Number.isFinite(Number(source.bottleCapacityMl)) ? Number(source.bottleCapacityMl) : 1000,
          resinFamily: (source.resinFamily ?? 'standard') as MaterialProfile['resinFamily'],
          scaleCompensationPct: {
            x: Number(source.scaleCompensationPct?.x ?? 0),
            y: Number(source.scaleCompensationPct?.y ?? 0),
            z: Number(source.scaleCompensationPct?.z ?? 0),
          },
          layerHeightMm: Number.isFinite(Number(source.layerHeightMm)) ? Number(source.layerHeightMm) : 0.05,
          normalExposureSec: Number.isFinite(Number(source.normalExposureSec)) ? Number(source.normalExposureSec) : 2.5,
          bottomExposureSec: Number.isFinite(Number(source.bottomExposureSec)) ? Number(source.bottomExposureSec) : 28,
          bottomLayerCount: Number.isFinite(Number(source.bottomLayerCount)) ? Math.max(1, Math.round(Number(source.bottomLayerCount))) : 5,
          liftDistanceMm: Number.isFinite(Number(source.liftDistanceMm)) ? Number(source.liftDistanceMm) : 6,
          liftSpeedMmMin: Number.isFinite(Number(source.liftSpeedMmMin)) ? Number(source.liftSpeedMmMin) : 60,
          retractSpeedMmMin: Number.isFinite(Number(source.retractSpeedMmMin)) ? Number(source.retractSpeedMmMin) : 150,
          minimumAaAlphaPercent: Number.isFinite(Number(source.minimumAaAlphaPercent))
            ? Math.max(0, Math.min(100, Number(source.minimumAaAlphaPercent)))
            : 35,
          antiAliasingSettings: source.antiAliasingSettings ?? DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
          localSettingsByOutput: source.localSettingsByOutput
            ? (source.localSettingsByOutput as Record<string, Record<string, string | number | boolean>>)
            : resolveDefaultLocalSettingsForOutput(selectedPrinter.display.outputFormat, selectedResolvedSettingsMode),
        });

        const importedBrand = typeof source.brand === 'string' && source.brand.trim().length > 0
          ? source.brand.trim()
          : 'Default';
        const importedFamily = (source.resinFamily ?? 'standard') as MaterialProfile['resinFamily'];
        setSelectedManufacturer(importedBrand);
        setSelectedResinFamily(importedFamily);
        setSelectedMaterialId(importedId);
        setActiveMaterialProfile(importedId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (message.toLowerCase().includes('cancel')) return;
        console.warn('[ProfileSettingsModal] Failed to import material bundle', error);
      }
    })();
  }, [printerMaterials.length, selectedPrinter, selectedResolvedSettingsMode]);

  const renderPresetLibraryCard = React.useCallback((preset: (typeof availablePrinterPresets)[number]) => {
    const variantIds = preset.modelVariants ?? [];
    const isFamilyPreset = variantIds.length > 0;
    const isAlreadyAdded = isFamilyPreset
      ? variantIds.every((id) => addedOfficialPresetIds.has(id))
      : addedOfficialPresetIds.has(preset.presetId);
    const isSelected = isFamilyPreset
      ? variantIds.some((id) => selectedLibraryPresetIds.has(id))
      : selectedLibraryPresetIds.has(preset.presetId);
    const isGenericPreset = preset.manufacturer.toLowerCase() === 'generic'
      || preset.name.toLowerCase().includes('generic');
    const platformBadge = preset.platformBadge?.text?.trim()
      ? preset.platformBadge
      : undefined;
    const bitDepthBits = Number.isFinite(Number(preset.bitDepth?.bits))
      ? Math.round(Number(preset.bitDepth?.bits))
      : null;
    const bitDepthLabel = bitDepthBits != null && bitDepthBits !== 8
      ? `${bitDepthBits} Bit`
      : null;

    const handleToggle = () => {
      if (isAlreadyAdded) return;
      // Variant families, network-detect presets (e.g. Athena) and network-only
      // formats (no exportable file) open the Initial Setup flow.
      if (printerPresetNeedsInitialSetup(preset)) {
        setVariantChooserPreset(preset);
        return;
      }
      setSelectedLibraryPresetIds((prev) => {
        const next = new Set(prev);
        if (next.has(preset.presetId)) next.delete(preset.presetId);
        else next.add(preset.presetId);
        return next;
      });
    };

    return (
      <button
        key={preset.presetId}
        type="button"
        disabled={isAlreadyAdded}
        onClick={handleToggle}
        className="rounded-md border p-2.5 text-left disabled:opacity-55 transition-[background-color,box-shadow,opacity] duration-150"
        style={{
          borderColor: 'var(--border-subtle)',
          background: isAlreadyAdded
            ? 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 93%)'
            : isSelected
              ? 'color-mix(in srgb, var(--accent), var(--surface-1) 86%)'
              : 'var(--surface-1)',
          boxShadow: isAlreadyAdded
            ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 45%)'
            : isSelected
              ? 'inset 0 0 0 1.5px color-mix(in srgb, var(--accent), transparent 40%)'
              : 'inset 0 0 0 0 transparent',
        }}
      >
        <div className="h-[132px] rounded-md border overflow-hidden flex items-center justify-center relative" style={{ borderColor: 'var(--border-subtle)', background: '#2b3039' }}>
          {preset.imageAssetPath ? (
            <img
              src={preset.imageAssetPath}
              alt={preset.name}
              className="h-full w-full object-contain"
              loading="eager"
              decoding="async"
              draggable={false}
            />
          ) : (
            isGenericPreset
              ? <Printer className="w-5 h-5" style={{ color: 'var(--text-muted)' }} />
              : <ImagePlus className="w-5 h-5" style={{ color: 'var(--text-muted)' }} />
          )}
          {isSelected && (
            <span
              className="pointer-events-none absolute top-1 left-1 z-10 inline-flex h-5 w-5 items-center justify-center rounded-full"
              style={{ background: 'var(--accent)', color: '#0a0f0a' }}
            >
              <Check className="w-3 h-3" strokeWidth={3} />
            </span>
          )}
          {platformBadge && (
            <span
              className="pointer-events-none absolute top-1 right-1 z-10 inline-flex h-[18px] min-w-[44px] items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[9px] font-bold leading-none"
              style={{
                background: `linear-gradient(135deg, color-mix(in srgb, ${platformBadge.color || '#0ea5e9'}, white 14%), color-mix(in srgb, ${platformBadge.color || '#0ea5e9'}, black 18%))`,
                color: '#ffffff',
                letterSpacing: '0.04em',
              }}
            >
              <span className="relative top-[0.5px]">{platformBadge.text}</span>
            </span>
          )}
          {bitDepthLabel && (
            <span
              className="pointer-events-none absolute bottom-1 right-1 z-10 inline-flex h-[18px] items-center justify-center whitespace-nowrap rounded-md border px-1.5 text-[9px] font-bold leading-none"
              style={{
                borderColor: bitDepthBits === 8
                  ? 'color-mix(in srgb, #22c55e, white 22%)'
                  : bitDepthBits === 3
                    ? 'color-mix(in srgb, #ef4444, white 18%)'
                    : 'color-mix(in srgb, var(--accent-secondary), white 20%)',
                color: '#f8fafc',
                background: bitDepthBits === 8
                  ? 'linear-gradient(135deg, color-mix(in srgb, #22c55e, #111827 56%), color-mix(in srgb, #22c55e, #0b1220 72%))'
                  : bitDepthBits === 3
                    ? 'linear-gradient(135deg, color-mix(in srgb, #ef4444, #111827 56%), color-mix(in srgb, #ef4444, #0b1220 72%))'
                    : 'linear-gradient(135deg, color-mix(in srgb, var(--accent-secondary), #111827 52%), color-mix(in srgb, var(--accent-secondary), #0b1220 68%))',
              }}
              title={preset.bitDepth?.description || `${bitDepthLabel} display`}
            >
              {bitDepthLabel}
            </span>
          )}
        </div>
        <div className="mt-2.5 min-w-0">
          <div className="truncate text-[12px] font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}>
            {preset.libraryDisplayName ?? preset.name}
          </div>
          <div className="mt-0.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <div className="min-w-0 truncate text-xs" style={{ color: 'var(--text-muted)' }}>
              {preset.manufacturer}
            </div>
            <span className="shrink-0 inline-flex min-w-[52px] items-center justify-end">
              <span
                className="inline-flex h-[18px] min-w-[44px] items-center justify-center rounded border px-1.5 text-[11px]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 35%)',
                  color: 'var(--accent-secondary)',
                  visibility: isAlreadyAdded ? 'visible' : 'hidden',
                }}
                aria-hidden={!isAlreadyAdded}
              >
                Added
              </span>
            </span>
          </div>
        </div>
      </button>
    );
  }, [addedOfficialPresetIds, availablePrinterPresets, selectedLibraryPresetIds]);

  if (!isOpen) return null;
  const hasPrinters = profileState.printerProfiles.length > 0;
  const isCustomSelectedPrinter = Boolean(selectedPrinter?.isCustom && !selectedPrinter?.isOfficial);

  return (
    <div
      className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/58 backdrop-blur-sm p-5 ui-modal-backdrop-enter"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        className={`w-full max-w-[1120px] flex flex-col rounded-xl border shadow-2xl overflow-hidden ui-modal-panel-enter ${hasPrinters ? 'h-full' : 'self-center h-[700px] max-h-[94vh]'}`}
        style={{
          background: 'var(--surface-0)',
          borderColor: 'var(--border-strong)',
          boxShadow: '0 26px 54px rgba(0,0,0,0.48)',
        }}
      >
        <div className="flex items-center justify-between px-3 py-3 border-b" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
          <div className="flex items-center gap-2.5">
            <span
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent), var(--surface-1) 86%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%))',
              }}
            >
              <Box className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            </span>
            <h2 className="text-base font-semibold" style={{ color: 'var(--text-strong)' }}>
                  Printer & Material Profiles
            </h2>
          </div>
          <IconButton
            variant="surface"
            size="sm"
            onClick={requestClose}
            aria-label="Close"
            type="button"
          >
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        <div className={`px-3 py-3 custom-scrollbar ${hasPrinters ? 'flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex' : 'flex-1 min-h-0 overflow-hidden flex'}`}>
          <div className={`flex flex-col gap-3 ${hasPrinters ? 'w-full min-h-full' : 'w-full h-full min-h-0'}`}>
          {isCustomSelectedPrinter && (
            <div
              className="rounded-md border px-3 py-2 text-xs flex items-start gap-2"
              style={{
                borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 30%)',
                background: 'color-mix(in srgb, #d97706, var(--surface-1) 92%)',
                color: 'var(--text-muted)',
              }}
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" style={{ color: '#d97706' }} />
              <span>
                <strong style={{ color: 'var(--text-strong)' }}>Safety warning:</strong> Custom, non-official profiles may increase the risk of print failure and can potentially damage the machine or cause personal injury. Verify all settings carefully before printing.
              </span>
            </div>
          )}
          {!hasPrinters && (
            <div
              className="rounded-md border flex-1 h-full min-h-0 flex items-center justify-center px-4 py-10"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'linear-gradient(180deg, color-mix(in srgb, var(--surface-2), transparent 4%), color-mix(in srgb, var(--surface-2), black 8%))',
              }}
            >
              <div className="text-center max-w-[520px]">
                <div
                  className="inline-flex h-14 w-14 items-center justify-center rounded-full border mb-3"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 22%)',
                    background: 'color-mix(in srgb, var(--accent), var(--surface-1) 88%)',
                  }}
                >
                  <Printer className="w-6 h-6" style={{ color: 'var(--accent)' }} />
                </div>

                <h4 className="text-2xl font-semibold" style={{ color: 'var(--text-strong)' }}>
                  Welcome to Printer Profiles
                </h4>
                <p className="mt-2 text-sm leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Add your first printer from the library to unlock a tailored materials list and printer-specific defaults.
                </p>

                <Button
                  type="button"
                  onClick={handleAddPrinter}
                  variant="secondary" size="auto" className="mt-5 !h-10 !px-4 !py-0 text-sm inline-flex items-center justify-center gap-1.5 rounded-md"
                  style={accentSecondaryActionStyle92}
                >
                  <Plus className="w-4 h-4" />
                  <Trans>Add printer</Trans>
                </Button>
              </div>
            </div>
          )}

          {hasPrinters && (
          <section className="rounded-md border overflow-hidden shrink-0" style={{ borderColor: 'var(--border-subtle)', background: 'linear-gradient(180deg, color-mix(in srgb, var(--surface-1), transparent 8%), var(--surface-1))' }}>
            <div className="p-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold flex items-center gap-2" style={{ color: 'var(--text-strong)' }}>
                    <Box className="w-4 h-4" />
                    {printerSectionTitle}
                  </h3>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    {shouldRenderFleetRail
                      ? `Showing connected devices for ${selectedPrinter?.name ?? 'selected profile'}.`
                      : 'Each printer can store its own image and has a dedicated set of compatible material profiles.'}
                  </p>
                </div>

                {!shouldRenderFleetRail && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      type="button"
                      onClick={() => moveSelectedPrinterInRail(-1)}
                      disabled={!selectedPrinter || selectedPrinterRailIndex <= 0}
                      variant="secondary" size="auto" className="!h-8 !w-8 !px-0 !py-0 inline-flex items-center justify-center rounded-md disabled:opacity-45"
                      style={{
                        color: 'var(--text-muted)',
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--surface-1)',
                      }}
                      aria-label="Move selected printer left"
                      title="Move selected printer left"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      type="button"
                      onClick={() => moveSelectedPrinterInRail(1)}
                      disabled={!selectedPrinter || selectedPrinterRailIndex < 0 || selectedPrinterRailIndex >= profileState.printerProfiles.length - 1}
                      variant="secondary" size="auto" className="!h-8 !w-8 !px-0 !py-0 inline-flex items-center justify-center rounded-md disabled:opacity-45"
                      style={{
                        color: 'var(--text-muted)',
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--surface-1)',
                      }}
                      aria-label="Move selected printer right"
                      title="Move selected printer right"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      type="button"
                      onClick={handleAddPrinter}
                      variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md shrink-0"
                      style={shouldShowFleetSwitchAction
                        ? accentSecondaryActionStyle92
                        : accentSecondaryActionStyle93}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <Trans>Add printer</Trans>
                    </Button>
                  </div>
                )}
              </div>
            </div>

            <div className="p-3">
              <div
                className={`grid grid-cols-5 gap-2.5 pb-1 ${shouldConstrainPrinterRailHeight ? 'max-h-[392px] overflow-y-auto pr-1' : ''}`}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (printerDragId) {
                    moveDraggedPrinter(printerDragId, null);
                    setPrinterDragId(null);
                  }
                }}
              >
                {shouldRenderFleetRail
                  ? managedNetworkPrinters.map((device) => {
                    const active = selectedPrinter?.activeNetworkDeviceId === device.id;
                    const reachable = printerReachabilityByDeviceId[device.id] !== false;
                    const online = device.connected === true && reachable;
                    const cardTitle = device.displayName || device.hostName || device.ipAddress;
                    const statusLabel = online ? 'Online' : device.connected ? 'Limited' : 'Offline';

                    return renderPrinterRailCard({
                      key: device.id,
                      active,
                      onClick: () => handleSelectManagedPrinter(device),
                      onDoubleClick: () => {
                        handleSelectManagedPrinter(device);
                        setIsEditingPrinter(true);
                      },
                      imageDataUrl: device.imageDataUrl,
                      imageAlt: cardTitle,
                      useTrimmedImage: false,
                      imageFitClassName: 'object-cover',
                      imageInsetClassName: 'inset-0',
                      imageFallback: (
                        <>
                          {online ? <Wifi className="w-5 h-5 mx-auto mb-1" /> : <WifiOff className="w-5 h-5 mx-auto mb-1" />}
                          {online ? 'Online' : 'Offline'}
                        </>
                      ),
                      imageOverlay: (
                        <div className="pointer-events-none absolute top-1 left-1 z-10 inline-flex h-7 w-7 items-center justify-center rounded-full border"
                          style={{
                            borderColor: online
                              ? 'color-mix(in srgb, #22c55e, white 12%)'
                              : 'color-mix(in srgb, var(--border-subtle), #ef4444 18%)',
                            background: online
                              ? 'color-mix(in srgb, #22c55e, #0f172a 40%)'
                              : 'color-mix(in srgb, #ef4444, #0f172a 78%)',
                          }}
                        >
                          {online
                            ? <Wifi className="w-3.5 h-3.5" style={{ color: '#dcfce7' }} />
                            : <WifiOff className="w-3.5 h-3.5" style={{ color: '#fecaca' }} />}
                        </div>
                      ),
                      topBadge: (
                        <span
                          className="pointer-events-none absolute top-1 right-1 z-10 inline-flex h-[18px] min-w-[44px] items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[9px] font-bold leading-none"
                          style={online
                            ? {
                                background: 'linear-gradient(135deg, #22c55e, #15803d)',
                                color: '#ffffff',
                                letterSpacing: '0.04em',
                              }
                            : {
                                background: 'linear-gradient(135deg, #ef4444, #b91c1c)',
                                color: '#ffffff',
                                letterSpacing: '0.04em',
                              }}
                        >
                          <span className="relative top-[0.5px]">{statusLabel}</span>
                        </span>
                      ),
                      bottomRightBadge: null,
                      title: cardTitle,
                      subtitle: device.ipAddress,
                      footer: null,
                      activeStyles: {
                        borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 28%)',
                        background: 'color-mix(in srgb, var(--accent), var(--surface-1) 88%)',
                      },
                      inactiveStyles: {
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--surface-2)',
                      },
                    });
                  })
                  : profileState.printerProfiles.map((printer) => {
                  const active = printer.id === selectedPrinter?.id;
                  const missingPlugin = printer.missingPlugin;
                  const isGenericPrinter = (printer.manufacturer ?? '').toLowerCase() === 'generic'
                    || printer.name.toLowerCase().includes('generic');
                  const activeDeviceReachability = printer.activeNetworkDeviceId
                    ? printerReachabilityByDeviceId[printer.activeNetworkDeviceId]
                    : null;
                  const hasConfiguredNetworkTarget = Boolean(
                    printer.networkSupport
                    && (printer.networkConnection?.ipAddress || printer.network?.ipAddress || printer.activeNetworkDeviceId),
                  );
                  const isNetworkConnected = printer.networkConnection?.connected === true && activeDeviceReachability !== false;
                  const isNetworkOffline = hasConfiguredNetworkTarget && !isNetworkConnected;
                  const supportsNetworkFleet = Boolean(printer.networkSupport);
                  const fleetCount = printer.networkFleet?.length ?? 0;
                  const platformBadge = printer.platformBadge?.text?.trim()
                    ? printer.platformBadge
                    : undefined;
                  const hasOfficialUpdate = officialPrinterUpdateIds.has(printer.id);
                  const cardBadgeText = printer.isCustom
                    ? 'CUSTOM'
                    : platformBadge?.text;
                  const resolvedCardBadgeText = hasOfficialUpdate ? 'UPDATE' : cardBadgeText;
                  const bitDepthBits = Number.isFinite(Number(printer.bitDepth?.bits))
                    ? Math.round(Number(printer.bitDepth?.bits))
                    : null;
                  const bitDepthLabel = bitDepthBits != null && bitDepthBits !== 8
                    ? `${bitDepthBits} Bit`
                    : null;

                  const card = renderPrinterRailCard({
                    key: printer.id,
                    active,
                    muted: Boolean(missingPlugin),
                    draggable: !missingPlugin,
                    dragging: printerDragId === printer.id,
                    onClick: () => { if (!missingPlugin) handlePickPrinter(printer.id); },
                    onDoubleClick: missingPlugin ? undefined : () => {
                      handlePickPrinter(printer.id);
                      setIsEditingPrinter(true);
                    },
                    onDragStart: (event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', printer.id);
                      setPrinterDragId(printer.id);
                    },
                    onDragEnd: () => setPrinterDragId(null),
                    onDragOver: (event) => event.preventDefault(),
                    onDrop: (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      if (printerDragId && printerDragId !== printer.id) {
                        moveDraggedPrinter(printerDragId, printer.id);
                      }
                      setPrinterDragId(null);
                    },
                    imageDataUrl: printer.imageDataUrl,
                    imageAlt: printer.name,
                    useTrimmedImage: true,
                    imageFitClassName: 'object-contain',
                    bottomRightBadge: bitDepthLabel ? (
                      <span
                        className="inline-flex h-[18px] items-center justify-center whitespace-nowrap rounded-md border px-1.5 text-[9px] font-bold leading-none"
                        style={{
                          borderColor: bitDepthBits === 3
                            ? 'color-mix(in srgb, #ef4444, white 18%)'
                            : 'color-mix(in srgb, var(--accent-secondary), white 20%)',
                          color: '#f8fafc',
                          background: bitDepthBits === 3
                            ? 'linear-gradient(135deg, color-mix(in srgb, #ef4444, #111827 56%), color-mix(in srgb, #ef4444, #0b1220 72%))'
                            : 'linear-gradient(135deg, color-mix(in srgb, var(--accent-secondary), #111827 52%), color-mix(in srgb, var(--accent-secondary), #0b1220 68%))',
                        }}
                        title={printer.bitDepth?.description || `${bitDepthLabel} display`}
                      >
                        <span className="relative top-[0.5px]">{bitDepthLabel}</span>
                      </span>
                    ) : null,
                    imageFallback: isGenericPrinter ? <><Printer className="w-5 h-5 mx-auto mb-1" />Generic</> : <><ImagePlus className="w-5 h-5 mx-auto mb-1" />No image</>,
                    imageOverlay: (isNetworkConnected || isNetworkOffline) ? (
                      <span
                        className="pointer-events-none absolute top-1 left-1 z-10 inline-flex h-7 w-7 items-center justify-center rounded-full border"
                        title={isNetworkConnected
                          ? `Connected to ${printer.networkConnection?.hostName || printer.networkConnection?.ipAddress || 'network printer'}`
                          : 'Printer not connected'}
                        style={isNetworkConnected
                          ? {
                              borderColor: 'color-mix(in srgb, #22c55e, white 12%)',
                              background: 'color-mix(in srgb, #22c55e, #0f172a 40%)',
                              color: '#dcfce7',
                            }
                          : {
                              borderColor: 'color-mix(in srgb, var(--border-subtle), #ef4444 18%)',
                              background: 'color-mix(in srgb, #ef4444, #0f172a 78%)',
                              color: '#fecaca',
                            }}
                      >
                        {isNetworkConnected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
                      </span>
                    ) : null,
                    topBadge: resolvedCardBadgeText ? (
                      <span
                        className="pointer-events-none absolute top-1 right-1 z-10 inline-flex h-[18px] min-w-[44px] items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[9px] font-bold leading-none"
                        style={hasOfficialUpdate
                          ? {
                              background: 'linear-gradient(135deg, #22c55e, #15803d)',
                              color: '#ffffff',
                              letterSpacing: '0.04em',
                            }
                          : printer.isCustom
                          ? {
                              background: 'linear-gradient(135deg, #ef4444, #b91c1c)',
                              color: '#ffffff',
                              letterSpacing: '0.04em',
                            }
                          : {
                              background: `linear-gradient(135deg, color-mix(in srgb, ${platformBadge?.color || '#0ea5e9'}, white 14%), color-mix(in srgb, ${platformBadge?.color || '#0ea5e9'}, black 18%))`,
                              color: '#ffffff',
                              letterSpacing: '0.04em',
                            }}
                      >
                        <span className="relative top-[0.5px]">{resolvedCardBadgeText}</span>
                      </span>
                    ) : null,
                    title: printer.name,
                    subtitle: printer.manufacturer || 'Generic',
                    footer: missingPlugin ? (
                      <Button
                        type="button"
                        aria-label={_(msg`Delete printer`)}
                        onClick={(event) => {
                          event.stopPropagation();
                          setDeleteConfirmTarget({ kind: 'printer', id: printer.id, name: printer.name });
                        }}
                        variant="tinted-danger" size="auto" className="!h-7 !w-7 !px-0 !py-0 inline-flex items-center justify-center rounded-md shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    ) : supportsNetworkFleet ? (
                      <Button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          handlePickPrinter(printer.id);
                          if (fleetCount > 0) {
                            setPrinterRailViewMode('fleet');
                            return;
                          }
                          setPrinterRailViewMode('profiles');
                          setIsAddingNetworkPrinter(true);
                          setIsNetworkSettingsOpen(true);
                        }}
                        aria-label={fleetCount > 0 ? `Open fleet view (${fleetCount})` : 'Set up network'}
                        variant="secondary" size="auto" className="!h-7 !w-7 !px-0 !py-0 text-sm inline-flex items-center justify-center rounded-md shrink-0"
                        style={fleetCount > 0
                          ? {
                              color: 'var(--text-strong)',
                              borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 42%)',
                              background: 'color-mix(in srgb, var(--accent), var(--surface-1) 90%)',
                            }
                          : accentSecondaryActionStyle93}
                        title={fleetCount > 0 ? `Switch to fleet view (${fleetCount})` : 'Set up network'}
                      >
                        {fleetCount > 0 ? (
                          <span className="grid h-full w-full place-items-center text-[12px] font-semibold leading-none tabular-nums">{fleetCount}</span>
                        ) : (
                          <Wifi className="w-3.5 h-3.5" />
                        )}
                      </Button>
                    ) : null,
                    activeStyles: {
                      borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 28%)',
                      background: 'color-mix(in srgb, var(--accent), var(--surface-1) 88%)',
                    },
                    inactiveStyles: {
                      borderColor: 'var(--border-subtle)',
                      background: 'var(--surface-2)',
                    },
                  });

                  if (!missingPlugin) return card;
                  return (
                    <Tooltip
                      key={`missing-${printer.id}`}
                      content={_(missingPluginMessage(missingPlugin.name))}
                      wrapperClassName="block"
                    >
                      {card}
                    </Tooltip>
                  );
                  })}
              </div>

              {shouldRenderFleetRail && managedNetworkPrinters.length === 0 && (
                <div
                  className="mt-2 rounded-md border px-3 py-5 text-center"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    background: 'color-mix(in srgb, var(--surface-2), transparent 8%)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <div className="text-xs">No fleet devices saved for this printer profile yet.</div>
                  <Button
                    type="button"
                    onClick={() => {
                      setIsAddingNetworkPrinter(true);
                      setIsNetworkSettingsOpen(true);
                    }}
                    variant="secondary" size="auto" className="mt-2 !h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                    style={accentSecondaryActionStyle93}
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add First Device
                  </Button>
                </div>
              )}

              {hasPrinters && (
              <div className="mt-2.5 rounded-md border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-2), transparent 8%)' }}>
                <div className="flex flex-wrap items-center gap-2">
                  {shouldRenderFleetRail ? (
                    <>
                      <Button
                        type="button"
                        onClick={() => setPrinterRailViewMode('profiles')}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                        style={accentSecondaryActionStyle93}
                      >
                        Return to Printers
                      </Button>
                      <Button
                        type="button"
                        onClick={handleOpenNetworkSettings}
                        disabled={!hasPrinters || !selectedPrinter}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                        style={{ color: 'var(--text-strong)' }}
                      >
                        <Search className="w-3.5 h-3.5" />
                        Manage Fleet
                      </Button>
                      <Button
                        type="button"
                        onClick={handleOpenEditFleetUnitModal}
                        disabled={!activeManagedNetworkPrinter}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                        style={{ color: 'var(--text-strong)' }}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Edit Unit
                      </Button>
                    </>
                  ) : (
                    <>
                      {selectedPrinterSupportsNetworkSettings && (
                        <Button
                          type="button"
                          onClick={() => {
                            if (shouldShowFleetSwitchAction) {
                              setPrinterRailViewMode('fleet');
                              return;
                            }
                            handleOpenNetworkSettings();
                          }}
                          disabled={!hasPrinters || !selectedPrinter}
                          variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                          style={shouldShowFleetSwitchAction
                            ? accentSecondaryActionStyle92
                            : { color: 'var(--text-strong)' }}
                        >
                          {shouldShowFleetSwitchAction ? <LayoutGrid className="w-3.5 h-3.5" /> : <Search className="w-3.5 h-3.5" />}
                          {regularNetworkActionLabel}
                        </Button>
                      )}
                      {selectedPrinterUpdate && (
                        <Button
                          type="button"
                          onClick={() => setShowPrinterUpdateDiffModal(true)}
                          variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                          style={accentSecondaryActionStyle92}
                          title={`Update v${selectedPrinterUpdate.currentVersion} to v${selectedPrinterUpdate.latestVersion}`}
                        >
                          <Download className="w-3.5 h-3.5" />
                          Update Printer
                        </Button>
                      )}
                      <Button
                        type="button"
                        onClick={() => {
                          if (!selectedPrinter || !hasPrinters) return;
                          setIsEditingPrinter(true);
                        }}
                        disabled={!hasPrinters}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                        style={{ color: 'var(--text-strong)' }}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        Edit
                      </Button>
                      <Button
                        type="button"
                        onClick={handleImportSelectedPrinterBundle}
                        disabled={!hasPrinters}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                        style={{ color: 'var(--text-strong)' }}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        Import
                      </Button>
                      <Button
                        type="button"
                        onClick={handleExportSelectedPrinterBundle}
                        disabled={!hasPrinters}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                        style={{ color: 'var(--text-strong)' }}
                      >
                        <Download className="w-3.5 h-3.5" />
                        Export
                      </Button>
                      <Button
                        type="button"
                        onClick={requestDeleteSelectedPrinter}
                        disabled={!hasPrinters}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45 ml-auto"
                        style={{ color: !hasPrinters ? 'var(--text-muted)' : 'var(--danger)' }}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Remove
                      </Button>
                    </>
                  )}
                </div>
              </div>
              )}
            </div>
          </section>
          )}

          {hasPrinters && selectedPrinter && multiTankMaterialPicker && (
          <section
            className="rounded-md border overflow-hidden flex flex-col shrink-0"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'linear-gradient(180deg, color-mix(in srgb, var(--surface-1), transparent 8%), var(--surface-1))',
            }}
          >
            <div className="p-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
              <div>
                <h3 className="text-sm font-semibold flex items-center gap-2" style={{ color: 'var(--text-strong)' }}>
                  <FlaskConical className="w-4 h-4" />
                  Multi-Tank
                </h3>
              </div>
            </div>

            <div className="p-3">
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-2.5">
                {Array.from({ length: Math.max(4, selectedPrinter.tankCount ?? 2) }, (_unused, index) => {
                  const assignments = selectedPrinter.tankMaterials ?? [];
                  const tankCount = selectedPrinter.tankCount ?? 2;
                  const isTank = index < tankCount;
                  const assignedId = isTank ? assignments[index] ?? '' : '';
                  const previousMaterial = index > 0 ? tankAssignedMaterials[index - 1] : null;
                  const currentMaterial = tankAssignedMaterials[index] ?? null;
                  const linkState = previousMaterial && currentMaterial
                    ? (tankMaterialsDisagree(previousMaterial, currentMaterial, selectedPrinter.display.outputFormat)
                      ? 'mismatch'
                      : 'match')
                    : null;
                  const linkMessage = linkState === 'mismatch'
                    ? _(tankMaterialsMismatchMessage)
                    : _(tankMaterialsMatchMessage);
                  const linkColor = linkState === 'mismatch' ? 'var(--danger)' : 'var(--success)';
                  return (
                    <div key={`tank-${index}`} className="space-y-1 block">
                      <span className="ui-label font-medium inline-flex w-full justify-center text-center relative">
                        {linkState && (
                          <Tooltip
                            content={linkMessage}
                            wrapperClassName="absolute left-0 top-1/2 -translate-x-1/2 -translate-y-1/2 z-10"
                          >
                            <span
                              className="relative inline-flex items-center gap-1.5 whitespace-nowrap"
                              style={{ color: linkColor }}
                            >
                              <svg
                                aria-hidden
                                className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 overflow-visible"
                                width={200}
                                height={64}
                                viewBox="-100 -32 200 64"
                              >
                                <path
                                  d="M -20 0 H -70 A 6 6 0 0 0 -76 6 V 9"
                                  fill="none"
                                  stroke={linkColor}
                                  strokeWidth={2}
                                  strokeLinecap="round"
                                />
                                <path
                                  d="M 20 0 H 70 A 6 6 0 0 1 76 6 V 9"
                                  fill="none"
                                  stroke={linkColor}
                                  strokeWidth={2}
                                  strokeLinecap="round"
                                />
                              </svg>
                              {linkState === 'mismatch' ? (
                                <button
                                  type="button"
                                  aria-label={linkMessage}
                                  onClick={() => {
                                    if (!previousMaterial || !currentMaterial) return;
                                    setTankMismatchPair({ leftId: previousMaterial.id, rightId: currentMaterial.id });
                                  }}
                                  className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                                  style={{ outlineColor: 'var(--danger)' }}
                                >
                                  <OctagonAlert className="h-6 w-6" />
                                </button>
                              ) : (
                                <span role="img" aria-label={linkMessage} className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
                                  <Link2 className="h-6 w-6" />
                                </span>
                              )}
                            </span>
                          </Tooltip>
                        )}
                        {`Tank ${index + 1}`}
                      </span>
                      <SelectDropdown
                        value={assignedId}
                        disabled={!isTank}
                        options={tankMaterialOptions}
                        // An unassigned tank is the thing to fix: a leading warning
                        // icon, and the dash centred rather than sitting on the left.
                        // A disabled spare centres its own dash the same way.
                        leadingDisplay={isTank && assignedId.length === 0
                          ? <AlertTriangle className="h-3.5 w-3.5" style={{ color: 'var(--danger)' }} />
                          : undefined}
                        hideSelectedText={!isTank || assignedId.length === 0}
                        selectedDisplay={(!isTank || assignedId.length === 0)
                          ? <span style={{ color: isTank ? 'var(--danger)' : 'var(--text-muted)' }}>—</span>
                          : undefined}
                        selectedDisplayAlignment="center"
                        selectedTextAlign="center"
                        selectStyle={isTank && assignedId.length === 0 ? { color: 'var(--danger)' } : undefined}
                        selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
                        onChange={(value) => {
                          if (!isTank) return;
                          const next = Array.from({ length: tankCount }, (_, slot) => assignments[slot] ?? '');
                          next[index] = value;
                          updatePrinterProfile(selectedPrinter.id, { tankMaterials: next });
                        }}
                      />
                    </div>
                  );
                })}
              </div>
              {printerMaterials.length === 0 && (
                <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                  Add a material profile to assign it to a tank.
                </p>
              )}
            </div>
          </section>
          )}

          {hasPrinters && selectedPrinter && (
          <section
            className="rounded-md border overflow-hidden flex flex-col min-h-[320px] flex-1 shrink-0"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'linear-gradient(180deg, color-mix(in srgb, var(--surface-1), transparent 8%), var(--surface-1))',
            }}
          >
            <div className="p-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>

              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold flex items-center gap-2" style={{ color: 'var(--text-strong)' }}>
                    <FlaskConical className="w-4 h-4" />
                    Material Settings
                  </h3>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    {shouldUseRemoteOnDeviceMaterials
                      ? <>Connected {selectedNetworkModeLabel} profiles are loaded directly from <span style={{ color: 'var(--text-strong)' }}>{selectedPrinter.name}</span>. Selection is read-only for now.</>
                      : shouldShowRemoteMaterialSelectedPrinterOfflineState
                        ? <>Printer not connected. Reconnect the selected machine in Fleet Management, then refresh on-device materials.</>
                        : shouldShowRemoteMaterialConnectInfo
                          ? <>Connect to a machine to view on-device material profiles.</>
                          : <>Profiles below are bound to <span style={{ color: 'var(--text-strong)' }}>{selectedPrinter.name}</span> and follow the selected printer hardware.</>}
                  </p>
                  {selectedMaterialUpdate && (
                    <p className="text-xs mt-1" style={{ color: 'var(--accent-secondary)' }}>
                      Update available for selected material profile (v{selectedMaterialUpdate.currentVersion} → v{selectedMaterialUpdate.latestVersion}).
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {shouldUseRemoteOnDeviceMaterials && (
                    <>
                      {effectiveNetworkUiAdapter.remoteMaterialEditingWipNotice ? (
                        <div className="relative group">
                          <Button
                            type="button"
                            disabled
                            aria-label="Edit material (work in progress)"
                            variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md opacity-35 cursor-not-allowed"
                            style={{ color: 'var(--text-strong)', pointerEvents: 'none' }}
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            Edit
                          </Button>
                          <div
                            className="pointer-events-none absolute right-0 top-full mt-2 z-[70] w-[220px] rounded-md border px-2.5 py-2 text-[11px] leading-tight opacity-0 -translate-y-1 transition-all duration-150 group-hover:opacity-100 group-hover:translate-y-0"
                            style={{
                              borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 35%)',
                              background: 'color-mix(in srgb, var(--surface-0), black 10%)',
                              color: 'var(--text-muted)',
                              boxShadow: '0 10px 24px rgba(0,0,0,0.28)',
                            }}
                            role="tooltip"
                            aria-hidden="true"
                          >
                            <div className="font-semibold mb-0.5" style={{ color: 'var(--text-strong)' }}>Work in progress</div>
                            <div>{effectiveNetworkUiAdapter.remoteMaterialEditingWipNotice}</div>
                          </div>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          onClick={openRemoteMaterialEditDialog}
                          disabled={!selectedRemoteMaterial}
                          variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                          style={{ color: 'var(--text-strong)' }}
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                          Edit
                        </Button>
                      )}
                      <Button
                        type="button"
                        onClick={() => { void loadRemoteMaterials(); }}
                        disabled={isLoadingRemoteMaterials || !selectedRemoteMaterialHost}
                        variant="secondary" size="auto" className="!h-8 !w-8 !p-0 inline-flex items-center justify-center rounded-md disabled:opacity-45"
                        style={{ color: 'var(--text-strong)' }}
                        title="Refresh remote materials"
                        aria-label="Refresh remote materials"
                      >
                        {isLoadingRemoteMaterials ? <Spinner size="sm" /> : <RefreshCw className="w-3.5 h-3.5" />}
                      </Button>
                    </>
                  )}
                  {!shouldUseRemoteOnDeviceMaterials && !shouldShowRemoteMaterialSelectedPrinterOfflineState && !shouldShowRemoteMaterialConnectInfo && (
                    <>
                      <Button
                        type="button"
                        onClick={handleOpenMaterialLibrary}
                        variant="secondary" size="auto" className="!h-8 !px-2.5 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                        style={{
                          color: 'var(--accent)',
                          borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 42%)',
                          background: 'color-mix(in srgb, var(--accent), var(--surface-1) 92%)',
                        }}
                      >
                        <FlaskConical className="w-3.5 h-3.5" />
                        Library
                      </Button>
                      <Button
                        type="button"
                        onClick={handleAddMaterial}
                        variant="secondary" size="auto" className="!h-8 !px-2.5 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                        style={accentSecondaryActionStyle93}
                      >
                        <Plus className="w-3.5 h-3.5" />
                        New
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="p-3 flex flex-col gap-3 flex-1 min-h-0">
              {showPrinterRequiresNetworkNotice && (
                // Below the header, above the profile card: the constraint is
                // about the printer this section is bound to.
                <div
                  className="flex items-center gap-2.5 rounded-md border px-3 py-2"
                  style={{
                    borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 72%)',
                    background: 'color-mix(in srgb, #d97706, var(--surface-1) 94%)',
                  }}
                >
                  <AlertTriangle className="h-5 w-5 shrink-0" style={{ color: '#d97706' }} />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium" style={{ color: 'var(--text-strong)' }}>
                      {_(msg`Printer not connected`)}
                    </div>
                    <div className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`This printer works over the network only. Connect it to upload or print.`)}
                    </div>
                  </div>
                  <Button
                    type="button"
                    onClick={handleOpenNetworkSettings}
                    variant="secondary"
                    size="auto"
                    className="!h-7 !px-2.5 !py-0 text-[11px] inline-flex items-center justify-center gap-1 rounded-md shrink-0"
                    style={accentSecondaryActionStyle93}
                  >
                    <Search className="w-3.5 h-3.5" />
                    {_(msg`Connect Now`)}
                  </Button>
                </div>
              )}
              {shouldUseRemoteOnDeviceMaterials ? (
                <>
                  <div className="rounded-md border overflow-hidden flex flex-col flex-1 min-h-0" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                    <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-2 space-y-1.5">
                      {isLoadingRemoteMaterials && remoteMaterials.length === 0 ? (
                        <div className="h-full flex items-center justify-center text-xs" style={{ color: 'var(--text-muted)' }}>
                          Loading materials from printer…
                        </div>
                      ) : remoteMaterials.length === 0 ? (
                        <div className="h-full flex items-center justify-center text-xs" style={{ color: 'var(--text-muted)' }}>
                          {remoteMaterialsError || `No on-device materials were returned by this ${selectedNetworkModeLabel} host.`}
                        </div>
                      ) : (
                        remoteMaterials.map((material) => {
                          const active = selectedRemoteMaterialId === material.id;
                          const chips = buildRemoteMaterialChips(material, effectiveNetworkUiAdapter.resolveMaterialProcessValues);
                          return (
                            <button
                              key={material.id}
                              type="button"
                              onClick={() => handleSelectRemoteMaterial(material)}
                              onDoubleClick={effectiveNetworkUiAdapter.remoteMaterialEditingWipNotice
                                ? undefined
                                : () => openRemoteMaterialEditDialogForMaterial(material)}
                              className="w-full rounded-md border px-2.5 py-2 text-left"
                              style={active
                                ? {
                                    borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 30%)',
                                    background: 'color-mix(in srgb, var(--accent), var(--surface-1) 89%)',
                                    color: 'var(--text-strong)',
                                  }
                                : {
                                    borderColor: 'var(--border-subtle)',
                                    background: 'var(--surface-1)',
                                    color: 'var(--text-muted)',
                                  }}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-sm font-semibold">
                                  {material.locked && <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: '#fbbf24' }} />}
                                  <span className="truncate">{material.name}</span>
                                </span>
                                {chips.length > 0 && (
                                  <span className="flex shrink-0 items-center gap-1">
                                    {chips.map((chip) => (
                                      <span
                                        key={`${material.id}-${chip}`}
                                        className="text-[11px] rounded-full border px-1.5 py-0.5 whitespace-nowrap"
                                        style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                                      >
                                        {chip}
                                      </span>
                                    ))}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                </>
              ) : shouldShowRemoteMaterialSelectedPrinterOfflineState ? (
                <div className="rounded-md border flex-1 min-h-0 flex items-center justify-center px-4 py-5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="text-center max-w-[520px]">
                    <div className="inline-flex h-12 w-12 items-center justify-center rounded-full border mb-3" style={{ borderColor: 'color-mix(in srgb, var(--danger), var(--border-subtle) 30%)', background: 'color-mix(in srgb, var(--danger), var(--surface-1) 90%)' }}>
                      <WifiOff className="w-5 h-5" style={{ color: 'var(--danger)' }} />
                    </div>
                    <h4 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                      Printer Not Connected
                    </h4>
                    <p className="mt-1 text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
                      A network printer is configured, but it is not responding right now. Reconnect it in Fleet Management, then refresh to load on-device materials.
                    </p>
                    {selectedPrinterSupportsNetworkSettings && (
                      <Button
                        type="button"
                        onClick={handleOpenNetworkSettings}
                        variant="secondary" size="auto" className="mt-3 !h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                        style={accentSecondaryActionStyle93}
                      >
                        <Search className="w-3.5 h-3.5" />
                        Open Fleet Management
                      </Button>
                    )}
                    {remoteMaterialsError && (
                      <div className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                        {remoteMaterialsError}
                      </div>
                    )}
                  </div>
                </div>
              ) : shouldShowRemoteMaterialConnectInfo ? (
                <div className="rounded-md border flex-1 min-h-0 flex items-center justify-center px-4 py-5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="text-center max-w-[520px]">
                    <div className="inline-flex h-12 w-12 items-center justify-center rounded-full border mb-3" style={{ borderColor: 'color-mix(in srgb, var(--danger), var(--border-subtle) 30%)', background: 'color-mix(in srgb, var(--danger), var(--surface-1) 90%)' }}>
                      <WifiOff className="w-5 h-5" style={{ color: 'var(--danger)' }} />
                    </div>
                    <h4 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                      Connect to a Machine
                    </h4>
                    <p className="mt-1 text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
                      Connect to a machine to view on-device material profiles.
                    </p>
                    {selectedPrinterSupportsNetworkSettings && (
                      <Button
                        type="button"
                        onClick={handleOpenNetworkSettings}
                        variant="secondary" size="auto" className="mt-3 !h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                        style={accentSecondaryActionStyle93}
                      >
                        <Search className="w-3.5 h-3.5" />
                        Connect Now
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <>
              <div className="rounded-md border overflow-hidden flex flex-col flex-1 min-h-0" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.25fr)] flex-1 min-h-0 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                  <div className="border-r min-h-0 flex flex-col" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="px-2.5 py-2 text-sm font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Manufacturer</div>
                    <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-1.5 space-y-1">
                      {availableManufacturers.map((manufacturer) => {
                        const active = selectedManufacturerValue === manufacturer;
                        return (
                          <button
                            key={manufacturer}
                            type="button"
                            onClick={() => {
                              setSelectedManufacturer(manufacturer);
                              setSelectedResinFamily(null);
                              setSelectedMaterialId(null);
                            }}
                            className="w-full rounded-md border px-2.5 py-2 text-left text-sm"
                            style={active
                              ? {
                                  borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 28%)',
                                  background: 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%)',
                                  color: 'var(--text-strong)',
                                }
                              : {
                                  borderColor: 'var(--border-subtle)',
                                  background: 'var(--surface-1)',
                                  color: 'var(--text-muted)',
                                }}
                          >
                            {manufacturer}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="border-r min-h-0 flex flex-col" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="px-2.5 py-2 text-sm font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Material Type</div>
                    <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-1.5 space-y-1">
                      {availableResinTypes.map((resinType) => {
                        const active = selectedResinFamilyValue === resinType;
                        const resinLabel = RESIN_FAMILY_OPTIONS.find((option) => option.value === resinType)?.label ?? resinType;
                        return (
                          <button
                            key={resinType}
                            type="button"
                            onClick={() => {
                              setSelectedResinFamily(resinType);
                              setSelectedMaterialId(null);
                            }}
                            className="w-full rounded-md border px-2.5 py-2 text-left text-sm"
                            style={active
                              ? {
                                  borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 30%)',
                                  background: 'color-mix(in srgb, var(--accent), var(--surface-1) 89%)',
                                  color: 'var(--text-strong)',
                                }
                              : {
                                  borderColor: 'var(--border-subtle)',
                                  background: 'var(--surface-1)',
                                  color: 'var(--text-muted)',
                                }}
                          >
                            {resinLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="min-w-0 min-h-0 flex flex-col">
                    <div className="px-2.5 py-2 text-sm font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Profile</div>
                    <div className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar p-1.5 space-y-1">
                      {filteredMaterialProfiles.map((material) => {
                        const active = selectedMaterial?.id === material.id;
                        const isOfficial = typeof material.officialTemplateId === 'string' && material.officialTemplateId.trim().length > 0;
                        const isLocked = isOfficial || material.locked === true;
                        const isOwnerMaterial = material.printerProfileId === selectedPrinter?.id;
                        const isActivelyShared = (material.compatiblePrinterProfileIds?.length ?? 0) > 0;
                        const sharedMachineNames = (material.compatiblePrinterProfileIds ?? [])
                          .map((id) => profileState.printerProfiles.find((printer) => printer.id === id)?.name)
                          .filter((name): name is string => Boolean(name))
                          .join(', ');
                        return (
                          <button
                            key={material.id}
                            type="button"
                            onClick={() => {
                              // In Multi-Tank the row is picked for the Edit/Duplicate
                              // buttons, not as the job's material: the tanks own that.
                              setSelectedMaterialId(material.id);
                              if (!multiTankMaterialPicker) setActiveMaterialProfile(material.id);
                            }}
                            onDoubleClick={() => {
                              setSelectedMaterialId(material.id);
                              if (!multiTankMaterialPicker) setActiveMaterialProfile(material.id);
                              if (isLocked) {
                                setMaterialLockDialogIsOfficial(isOfficial);
                                setShowOfficialMaterialLockDialog(true);
                              } else {
                                setIsMaterialEditorOpen(true);
                              }
                            }}
                            className="w-full rounded-md border px-2.5 py-2 text-left text-sm"
                            style={active
                              ? {
                                  borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 30%)',
                                  background: 'color-mix(in srgb, var(--accent), var(--surface-1) 89%)',
                                  color: 'var(--text-strong)',
                                }
                              : {
                                  borderColor: 'var(--border-subtle)',
                                  background: 'var(--surface-1)',
                                  color: 'var(--text-muted)',
                                }}
                          >
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <span className="flex min-w-0 flex-1 items-center gap-1.5 font-semibold">
                                {isOwnerMaterial ? (
                                  isActivelyShared && (
                                    <Tooltip content={_(materialSharedWithMessage(sharedMachineNames))}>
                                      <Crown className="h-3.5 w-3.5 shrink-0" style={{ color: '#fbbf24' }} />
                                    </Tooltip>
                                  )
                                ) : (
                                  <Tooltip content={_(materialOwnedByMessage(
                                    profileState.printerProfiles.find((printer) => printer.id === material.printerProfileId)?.name ?? 'another printer',
                                  ))}>
                                    <Link2 className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-secondary)' }} />
                                  </Tooltip>
                                )}
                                {isLocked && <Lock className="w-3.5 h-3.5 shrink-0" />}
                                <FadeText className="min-w-0 flex-1">{material.name}</FadeText>
                              </span>
                              <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums">
                                {material.color && (
                                  <span
                                    className="h-3.5 w-3.5 rounded-[4px]"
                                    style={{
                                      background: material.color,
                                      boxShadow: 'inset 0 0 0 1px rgba(0, 0, 0, 0.35), 0 0 0 1px var(--border-subtle)',
                                    }}
                                    aria-hidden="true"
                                  />
                                )}
                                {Math.round(material.layerHeightMm * 1000)} μm
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-md border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-2), transparent 8%)' }}>
                <div className="flex flex-wrap items-center gap-2">
                  {selectedMaterialUpdate && (
                    <Button
                      type="button"
                      onClick={handleApplySelectedMaterialOfficialUpdate}
                      variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                      style={{
                        color: 'var(--accent-secondary)',
                        borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)',
                        background: 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 92%)',
                      }}
                      title={`Update v${selectedMaterialUpdate.currentVersion} to v${selectedMaterialUpdate.latestVersion}`}
                    >
                      <Download className="w-3.5 h-3.5" />
                      Update Material
                    </Button>
                  )}
                  <Button
                    type="button"
                    onClick={openSelectedMaterialEditor}
                    disabled={!selectedMaterial}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                    style={{ color: 'var(--text-strong)' }}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    Edit
                  </Button>
                  <Button
                    type="button"
                    onClick={handleDuplicateSelectedMaterial}
                    disabled={!selectedMaterial}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                    style={{ color: 'var(--text-strong)' }}
                    title="Duplicate this material profile as a new editable copy"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    Duplicate
                  </Button>
                  <Button
                    type="button"
                    onClick={handleImportSelectedMaterialBundle}
                    disabled={!selectedPrinter}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                    style={{ color: 'var(--text-strong)' }}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Import
                  </Button>
                  <Button
                    type="button"
                    onClick={handleExportSelectedMaterialBundle}
                    disabled={!selectedMaterial}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45"
                    style={{ color: 'var(--text-strong)' }}
                  >
                    <Download className="w-3.5 h-3.5" />
                    Export
                  </Button>
                  {selectedMaterial && !isSelectedMaterialOfficial && (
                    <Button
                      type="button"
                      onClick={handleToggleMaterialLock}
                      variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md"
                      style={{ color: 'var(--text-strong)' }}
                      title={selectedMaterial.locked === true ? 'Unlock this material profile' : 'Lock this material profile to prevent accidental edits'}
                    >
                      {selectedMaterial.locked === true
                        ? <><Unlock className="w-3.5 h-3.5" /> Unlock</>
                        : <><Lock className="w-3.5 h-3.5" /> Lock</>}
                    </Button>
                  )}
                  <Tooltip
                    wrapperClassName="ml-auto"
                    content={selectedMaterialIsShared
                      ? _(materialOwnedByMessage(selectedMaterialOwnerName ?? 'another printer'))
                      : undefined}
                  >
                    <Button
                      type="button"
                      onClick={requestDeleteSelectedMaterial}
                      disabled={!selectedMaterial || printerMaterials.length <= 1 || selectedMaterialIsShared}
                      variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center justify-center gap-1 rounded-md disabled:opacity-45 ml-auto"
                      style={{ color: !selectedMaterial || printerMaterials.length <= 1 || selectedMaterialIsShared ? 'var(--text-muted)' : 'var(--danger)' }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Delete
                    </Button>
                  </Tooltip>
                </div>
              </div>

                </>
              )}
            </div>
          </section>
          )}
          </div>
        </div>

        <input
          ref={imageUploadInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleImageUploadChange}
        />

        <input
          ref={fleetUnitImageUploadInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleFleetUnitImageUploadChange}
        />

        {isEditFleetUnitModalOpen && selectedPrinter && editingFleetUnit && (
          <div className="fixed inset-0 z-[72] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsEditFleetUnitModalOpen(false);
          }}>
            <div className="w-full max-w-[760px] rounded-xl border shadow-2xl overflow-hidden ui-modal-panel-enter" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-0)' }}>
              <div className="px-4 py-3 border-b flex items-center justify-between" style={{ borderColor: 'var(--border-subtle)' }}>
                <div>
                  <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>Edit Unit</h3>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Customize nickname and card thumbnail for this fleet unit in DragonFruit.
                  </p>
                </div>
                <IconButton
                  variant="surface"
                  size="sm"
                  type="button"
                  onClick={() => setIsEditFleetUnitModalOpen(false)}
                  aria-label="Close Edit Unit"
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>

              <div className="p-3">
                <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_340px] gap-3">
                  <div className="rounded-md border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 5%)' }}>
                    <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Unit Identity</div>
                    <div className="grid grid-cols-1 gap-2">
                      <LabeledInput
                        label="Nickname"
                        value={editingFleetUnitNickname}
                        onChange={setEditingFleetUnitNickname}
                      />
                      <LabeledInput
                        label="IP Address"
                        value={editingFleetUnit.ipAddress}
                        disabled
                        onChange={() => {}}
                      />
                    </div>

                    <div className="mt-2 rounded-md border px-2 py-1.5 text-xs" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)', background: 'color-mix(in srgb, var(--surface-2), transparent 6%)' }}>
                      Reset will clear custom nickname + thumbnail and fall back to the device hostname/IP.
                    </div>
                  </div>

                  <div className="rounded-md border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 5%)' }}>
                    <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Card Thumbnail</div>
                    <div className="h-[220px] w-full rounded-md border overflow-hidden flex items-center justify-center" style={{ borderColor: 'var(--border-subtle)', background: printerImageWellBackground }}>
                      {editingFleetUnitImageDataUrl ? (
                        <AutoTrimmedImage src={editingFleetUnitImageDataUrl} alt={editingFleetUnitNickname || editingFleetUnit.displayName || 'Fleet unit'} className="h-full w-full object-cover" />
                      ) : (
                        <div className="text-xs text-center px-3" style={{ color: 'var(--text-muted)' }}>
                          No custom image
                        </div>
                      )}
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <Button
                        type="button"
                        onClick={() => fleetUnitImageUploadInputRef.current?.click()}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-md"
                        style={{ color: 'var(--text-strong)' }}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        Upload Image
                      </Button>
                      <Button
                        type="button"
                        onClick={() => setEditingFleetUnitImageDataUrl(null)}
                        variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-md"
                        style={{ color: editingFleetUnitImageDataUrl ? 'var(--danger)' : 'var(--text-muted)' }}
                        disabled={!editingFleetUnitImageDataUrl}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Clear
                      </Button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="px-3 py-3 border-t flex items-center justify-between gap-2 shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
                <Button
                  type="button"
                  onClick={handleResetFleetUnitDraft}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-md"
                  style={{ color: 'var(--danger)' }}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Reset Unit
                </Button>
                <div className="flex items-center gap-2">
                <Button
                  type="button"
                  onClick={() => setIsEditFleetUnitModalOpen(false)}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-xs rounded-md"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={handleSaveFleetUnitEdits}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-md"
                  style={{
                    color: 'var(--accent-secondary)',
                    borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)',
                    background: 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 92%)',
                  }}
                >
                  <Check className="w-3.5 h-3.5" />
                  Save Unit
                </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {showPresetPicker && (
          <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowPresetPicker(false);
          }}>
            <div
              className="w-full max-w-[1040px] min-h-0 rounded-xl border shadow-2xl overflow-hidden ui-modal-panel-enter flex flex-col"
              style={{
                borderColor: 'var(--border-strong)',
                background: 'var(--surface-0)',
                height: 'min(90vh, 1066px)',
                maxHeight: 'calc(100vh - 2rem)',
              }}
            >
              <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
                <div className="flex items-center gap-2.5">
                  <span
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md border shrink-0"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent-secondary), var(--surface-1) 84%), color-mix(in srgb, var(--accent), var(--surface-1) 90%))',
                    }}
                  >
                    <Printer className="w-4 h-4" style={{ color: 'var(--accent-secondary)' }} />
                  </span>
                  <div>
                    <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>Printer Library</h3>
                    <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>Choose an official printer preset to add.</p>
                  </div>
                </div>
                <IconButton
                  variant="surface"
                  size="sm"
                  type="button"
                  onClick={() => setShowPresetPicker(false)}
                  aria-label="Close printer library"
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>

              <div className="grid grid-cols-[220px_minmax(0,1fr)] grid-rows-[1fr] flex-1 min-h-0 overflow-hidden">
                <div className="border-r flex flex-col min-h-0" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
                  <div className="p-2 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="relative">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                      <input
                        value={presetSearch}
                        onChange={(event) => setPresetSearch(event.target.value)}
                        placeholder="Search printers"
                        className="ui-input w-full h-8 text-xs"
                        style={{ paddingLeft: '2.5rem', paddingRight: '0.625rem' }}
                      />
                    </div>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-1.5 space-y-1">
                    {presetManufacturers.map((manufacturer) => (
                      <button
                        key={manufacturer}
                        type="button"
                        onClick={() => setSelectedPresetManufacturer(manufacturer)}
                        className="w-full rounded-md border px-2.5 py-2 text-left text-sm font-semibold"
                        style={selectedPresetManufacturer === manufacturer
                          ? {
                              borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 35%)',
                              background: 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 88%)',
                              color: 'var(--text-strong)',
                            }
                          : {
                              borderColor: 'var(--border-subtle)',
                              background: 'var(--surface-1)',
                              color: 'var(--text-muted)',
                            }}
                      >
                        {manufacturer}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="p-3 overflow-y-auto custom-scrollbar min-h-0">
                  {isSearching ? (
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(176px,1fr))] gap-2.5">
                      {filteredPrinterPresets.map(renderPresetLibraryCard)}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {groupedFilteredPrinterPresets.map((group) => (
                        <section key={`${selectedPresetManufacturer}-${group.family}`}>
                          <div className="mb-2 flex items-center gap-3">
                            <div
                              className="h-px flex-1"
                              style={{
                                background: 'linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--border-subtle), transparent 52%) 18%, color-mix(in srgb, var(--text-muted), white 28%) 100%)',
                              }}
                              aria-hidden="true"
                            />
                            <span
                              className="shrink-0 text-sm font-semibold tracking-[0.08em]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {group.family}
                            </span>
                            <div
                              className="h-px flex-1"
                              style={{
                                background: 'linear-gradient(90deg, color-mix(in srgb, var(--text-muted), white 28%) 0%, color-mix(in srgb, var(--border-subtle), transparent 52%) 82%, transparent 100%)',
                              }}
                              aria-hidden="true"
                            />
                          </div>
                          <div className="grid grid-cols-[repeat(auto-fill,minmax(176px,1fr))] gap-2.5">
                            {group.presets.map(renderPresetLibraryCard)}
                          </div>
                        </section>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Printer Library footer */}
              <div className="flex items-center justify-between gap-3 px-3 py-3 border-t shrink-0" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
                <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  {selectedLibraryPresetIds.size > 0
                    ? `${selectedLibraryPresetIds.size} printer${selectedLibraryPresetIds.size !== 1 ? 's' : ''} selected`
                    : 'Select printers to add'}
                </span>
                <Button
                  type="button"
                  aria-disabled={selectedLibraryPresetIds.size === 0}
                  onClick={selectedLibraryPresetIds.size > 0 ? handleAddSelectedPrinterPresets : undefined}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1.5 rounded-md aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                  style={selectedLibraryPresetIds.size > 0 ? accentSecondaryActionStyle92 : undefined}
                >
                  <Plus className="w-3.5 h-3.5" />
                  {selectedLibraryPresetIds.size > 0
                    ? <Plural value={selectedLibraryPresetIds.size} one="Add # printer" other="Add # printers" />
                    : <Trans>Add printers</Trans>}
                </Button>
              </div>
            </div>
          </div>
        )}

        {variantChooserPreset && (
          <PrinterVariantPickerModal
            preset={variantChooserPreset}
            variants={variantChooserVariants}
            addedPresetIds={addedOfficialPresetIds}
            onSelect={handleResolveVariant}
            onClose={() => setVariantChooserPreset(null)}
          />
        )}

        {isMaterialEditorOpen && selectedMaterial && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsMaterialEditorOpen(false);
          }}>
            <div className="w-full max-w-[920px] max-h-[88vh] rounded-xl border shadow-2xl ui-modal-panel-enter flex flex-col" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-0)' }}>
              <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                <div>
                  <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                    {usePluginLocalSettingsAsReplacement && replacementMaterialModalLabel
                      ? `Edit ${replacementMaterialModalLabel} Material Profile`
                      : 'Material Profile Settings'}
                  </h3>
                  <p className="ui-meta">{selectedMaterial.name} • {selectedMaterial.brand}</p>
                </div>
                <IconButton
                  variant="surface"
                  size="sm"
                  type="button"
                  onClick={() => setIsMaterialEditorOpen(false)}
                  aria-label="Close material editor"
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>

              <div className="p-3 space-y-3 overflow-y-auto custom-scrollbar flex-1 flex flex-col">
                {usePluginLocalSettingsAsReplacement ? (
                  <ReplacementMaterialEditorShell
                    tabs={replacementMaterialEditorTabs}
                    activeTabId={materialEditorTab}
                    onActiveTabChange={handleMaterialEditorTabChange}
                    activeTabStyle={accentSecondaryActionStyle92}
                    draft={editMaterialDraft}
                    onDraftChange={setEditMaterialDraft}
                    printerDitherBitDepth={printerDitherBitDepth}
                    printerPanelBitDepth={printerPanelBitDepth}
                    isMultiTankPrinter={selectedPrinter?.materialMode === 'multiTank'}
                    outputFormat={selectedPrinter?.display.outputFormat ?? '.lys'}
                    settingsMode={selectedResolvedSettingsMode}
                    adapter={selectedLocalMaterialSettingsAdapter}
                    localSettingsByOutput={editMaterialLocalSettingsByOutput}
                    onLocalSettingsByOutputChange={setEditMaterialLocalSettingsByOutput}
                    printerProfiles={profileState.printerProfiles}
                    shareablePrinterIds={editShareablePrinterIds}
                    ownerPrinterId={selectedMaterial?.printerProfileId}
                  />
                ) : (
                  <>
                    <MaterialProfileFormSections
                      draft={editMaterialDraft}
                      onChange={setEditMaterialDraft}
                      printerProfiles={profileState.printerProfiles}
                      shareablePrinterIds={editShareablePrinterIds}
                      ownerPrinterId={selectedMaterial?.printerProfileId}
                    />
                    <MaterialAntiAliasingSection
                      draft={editMaterialDraft}
                      onChange={setEditMaterialDraft}
                      printerDitherBitDepth={printerDitherBitDepth}
                      printerPanelBitDepth={printerPanelBitDepth}
                      isMultiTankPrinter={selectedPrinter?.materialMode === 'multiTank'}
                    />
                    <PluginLocalMaterialSettingsSections
                      outputFormat={selectedPrinter?.display.outputFormat ?? '.lys'}
                      settingsMode={selectedResolvedSettingsMode}
                      adapter={selectedLocalMaterialSettingsAdapter}
                      localSettingsByOutput={editMaterialLocalSettingsByOutput}
                      onChange={setEditMaterialLocalSettingsByOutput}
                      replacementMode={usePluginLocalSettingsAsReplacement}
                    />
                  </>
                )}
              </div>

              <div className="px-3 py-3 border-t flex items-center justify-between gap-2 shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
                <Tooltip content={selectedMaterialIsShared
                  ? _(materialOwnedByMessage(selectedMaterialOwnerName ?? 'another printer'))
                  : undefined}>
                  <Button
                    type="button"
                    onClick={() => {
                      requestDeleteSelectedMaterial();
                      setIsMaterialEditorOpen(false);
                    }}
                    disabled={!selectedMaterial || printerMaterials.length <= 1 || selectedMaterialIsShared}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-full disabled:opacity-45"
                    style={{ color: !selectedMaterial || printerMaterials.length <= 1 || selectedMaterialIsShared ? 'var(--text-muted)' : 'var(--danger)' }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete Material
                  </Button>
                </Tooltip>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    onClick={() => setIsMaterialEditorOpen(false)}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-xs rounded-full"
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    onClick={handleSaveMaterialEdits}
                    variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-full"
                    style={accentSecondaryActionStyle92}
                  >
                    <Check className="w-3.5 h-3.5" />
                    Save Material
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {isEditingPrinter && selectedPrinter && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsEditingPrinter(false);
          }}>
            <div className="w-full max-w-[960px] max-h-[88vh] rounded-xl border shadow-2xl ui-modal-panel-enter flex flex-col" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-0)' }}>
              <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                <div>
                  <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                    Printer Profile Settings
                  </h3>
                  <p className="ui-meta">{selectedPrinter.name} • {selectedPrinter.manufacturer || 'Generic'}</p>
                </div>
                <IconButton
                  variant="surface"
                  size="sm"
                  type="button"
                  onClick={() => setIsEditingPrinter(false)}
                  aria-label="Close printer editor"
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>

              <div className="p-3 space-y-3 overflow-y-auto custom-scrollbar flex-1 flex flex-col">
                {isSelectedPrinterOfficial && (
                  <div className="rounded-md border px-3 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5" style={{ borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 36%)', background: 'color-mix(in srgb, #d97706, var(--surface-1) 92%)' }}>
                    <div className="flex-1 min-w-[240px]">
                      <div className="text-sm font-semibold inline-flex items-center gap-1.5" style={{ color: 'var(--text-strong)' }}>
                        <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: '#d97706' }} />
                        Official Profile — Edits Limited
                      </div>
                      <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                        Only some fields are editable here; everything else unlocks with a custom copy. Custom copies may increase the risk of print failure or injury.
                      </p>
                    </div>
                    <Button
                      type="button"
                      onClick={() => {
                        void handleDuplicateSelectedPrinterAsCustom();
                      }}
                      variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-md shrink-0"
                      style={accentSecondaryActionStyle92}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Create Custom Copy
                    </Button>
                  </div>
                )}

                <div className="rounded-md border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Identity</div>
                  <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_220px] gap-3 md:items-stretch">
                    <div className="space-y-3">
                      <LabeledInput
                        label="Printer Name"
                        value={selectedPrinter.name}
                        disabled={isSelectedPrinterOfficial}
                        onChange={(value) => updatePrinterProfile(selectedPrinter.id, { name: value })}
                      />

                      <LabeledInput
                        label="Manufacturer"
                        value={selectedPrinter.manufacturer ?? ''}
                        disabled={isSelectedPrinterOfficial}
                        onChange={(value) => updatePrinterProfile(selectedPrinter.id, { manufacturer: value })}
                      />

                      <LabeledInput
                        label="User Notes"
                        value={selectedPrinter.notes ?? ''}
                        onChange={(value) => updatePrinterProfile(selectedPrinter.id, { notes: value })}
                      />
                    </div>

                    {/* The well is the control: empty means "click to upload", a
                        picture carries its own clear affordance. */}
                    <div
                      role={selectedPrinter.imageDataUrl ? undefined : 'button'}
                      tabIndex={selectedPrinter.imageDataUrl || isSelectedPrinterOfficial ? undefined : 0}
                      aria-label={selectedPrinter.imageDataUrl ? undefined : 'Upload profile image'}
                      onClick={() => {
                        if (selectedPrinter.imageDataUrl || isSelectedPrinterOfficial) return;
                        triggerImageUpload(selectedPrinter.id);
                      }}
                      onKeyDown={(event) => {
                        if (selectedPrinter.imageDataUrl || isSelectedPrinterOfficial) return;
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        triggerImageUpload(selectedPrinter.id);
                      }}
                      className={`relative w-full min-h-[190px] rounded-md border overflow-hidden flex items-center justify-center ${selectedPrinter.imageDataUrl || isSelectedPrinterOfficial ? '' : 'cursor-pointer'}`}
                      style={{ borderColor: 'var(--border-subtle)', background: printerImageWellBackground }}
                    >
                      {selectedPrinter.imageDataUrl ? (
                        <AutoTrimmedImage src={selectedPrinter.imageDataUrl} alt={selectedPrinter.name} className="h-full w-full object-contain" />
                      ) : (
                        <div className="text-xs text-center px-3" style={{ color: 'var(--text-muted)' }}>
                          <ImagePlus className="w-6 h-6 mx-auto mb-1" />
                          {isSelectedPrinterOfficial ? 'No preview image' : 'Click to add a profile image'}
                        </div>
                      )}

                      {/* An official profile's picture comes from its preset: there is
                          nothing here to clear, so no control is offered. */}
                      {selectedPrinter.imageDataUrl && !isSelectedPrinterOfficial && (
                        <IconButton
                          variant="surface"
                          size="sm"
                          type="button"
                          aria-label="Clear profile image"
                          className="absolute top-1.5 right-1.5 z-10"
                          onClick={(event) => {
                            event.stopPropagation();
                            updatePrinterProfile(selectedPrinter.id, { imageDataUrl: undefined });
                          }}
                        >
                          <Trash2 className="w-3.5 h-3.5" style={{ color: '#fca5a5' }} />
                        </IconButton>
                      )}
                    </div>
                  </div>
                </div>

                <div className="rounded-md border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Build Volume</div>
                  <div
                    className="mb-3 rounded-md border p-2.5 flex flex-wrap items-center justify-between gap-2"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: 'color-mix(in srgb, var(--surface-1), transparent 7%)',
                    }}
                  >
                    <div>
                      <div className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                        Auto-Calculate Width/Depth
                      </div>
                      <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        Uses Resolution × Pixel Size. Non-destructive: switching back restores previous manual width/depth.
                      </div>
                    </div>
                    <Button
                      type="button"
                      role="switch"
                      aria-checked={selectedBuildDimensionMode === 'auto'}
                      onClick={() => setBuildDimensionMode(selectedBuildDimensionMode === 'auto' ? 'manual' : 'auto')}
                      disabled={isSelectedPrinterOfficial}
                      variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-xs rounded-md disabled:opacity-55 disabled:cursor-not-allowed"
                      style={selectedBuildDimensionMode === 'auto'
                        ? accentSecondaryActionStyle92
                        : { color: 'var(--text-strong)' }}
                    >
                      {selectedBuildDimensionMode === 'auto' ? 'Auto' : 'Manual'}
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <LabeledNumberInput
                      label="Build Width (mm)"
                      disabled={selectedBuildDimensionMode === 'auto' || isSelectedPrinterOfficial}
                      value={selectedPrinter.buildVolumeMm.width}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        buildVolumeMm: {
                          ...selectedPrinter.buildVolumeMm,
                          width: value,
                        },
                      })}
                    />
                    <LabeledNumberInput
                      label="Build Depth (mm)"
                      disabled={selectedBuildDimensionMode === 'auto' || isSelectedPrinterOfficial}
                      value={selectedPrinter.buildVolumeMm.depth}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        buildVolumeMm: {
                          ...selectedPrinter.buildVolumeMm,
                          depth: value,
                        },
                      })}
                    />
                    <LabeledNumberInput
                      label="Build Height (mm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinter.buildVolumeMm.height}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        buildVolumeMm: {
                          ...selectedPrinter.buildVolumeMm,
                          height: value,
                        },
                      })}
                    />
                  </div>

                  <div className="mt-2.5 grid grid-cols-2 md:grid-cols-4 gap-2.5">
                    <LabeledNumberInput
                      label="Front Margin (mm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinterSafetyMargins.front}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        safetyMarginMm: {
                          ...selectedPrinterSafetyMargins,
                          front: value,
                        },
                      })}
                    />
                    <LabeledNumberInput
                      label="Back Margin (mm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinterSafetyMargins.back}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        safetyMarginMm: {
                          ...selectedPrinterSafetyMargins,
                          back: value,
                        },
                      })}
                    />
                    <LabeledNumberInput
                      label="Left Margin (mm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinterSafetyMargins.left}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        safetyMarginMm: {
                          ...selectedPrinterSafetyMargins,
                          left: value,
                        },
                      })}
                    />
                    <LabeledNumberInput
                      label="Right Margin (mm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinterSafetyMargins.right}
                      onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                        safetyMarginMm: {
                          ...selectedPrinterSafetyMargins,
                          right: value,
                        },
                      })}
                    />
                  </div>
                </div>

                <div className="rounded-md border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Display</div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <LabeledNumberInput
                      label="Resolution X (px)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinter.display.resolutionX}
                      onChange={(value) => handlePrinterDisplayChange({
                        resolutionX: Math.max(1, Math.round(value)),
                      })}
                    />
                    <LabeledNumberInput
                      label="Resolution Y (px)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinter.display.resolutionY}
                      onChange={(value) => handlePrinterDisplayChange({
                        resolutionY: Math.max(1, Math.round(value)),
                      })}
                    />
                    <LabeledNumberInput
                      label="Bit Depth"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinter.bitDepth?.bits ?? 8}
                      onChange={handlePrinterBitDepthChange}
                    />

                    <LabeledNumberInput
                      label="Pixel Size X (μm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinter.pixelSize?.x ?? 1}
                      onChange={(value) => handlePrinterPixelSizeChange('x', value)}
                    />
                    <LabeledNumberInput
                      label="Pixel Size Y (μm)"
                      disabled={isSelectedPrinterOfficial}
                      value={selectedPrinter.pixelSize?.y ?? 1}
                      onChange={(value) => handlePrinterPixelSizeChange('y', value)}
                    />

                    <LabeledToggleInput
                      label="Anti-Aliasing"
                      disabled={isSelectedPrinterOfficial}
                      checked={selectedPrinter.antiAliasing === true}
                      onChange={(checked) => updatePrinterProfile(selectedPrinter.id, { antiAliasing: checked })}
                    />
                  </div>
                </div>

                <div className="rounded-md border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Output</div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                    <LabeledSelectInput
                      label="Output Format"
                      value={selectedPrinter.display.outputFormat}
                      options={getAvailableOutputFormatOptions()}
                      defaultValue={officialFieldDefaults?.outputFormat}
                      highlight={officialFieldsModified?.outputFormat === true}
                      onChange={(value) => handlePrinterDisplayChange({ outputFormat: value })}
                    />

                    <LabeledSelectInput
                      label="Network Support"
                      value={selectedPrinter.networkSupport ?? ''}
                      options={selectedPrinterNetworkModeOptions}
                      defaultValue={officialFieldDefaults?.networkSupport}
                      highlight={officialFieldsModified?.networkSupport === true}
                      onChange={(value) => {
                        const nextMode = value.trim().toLowerCase();
                        const normalizedMode = nextMode.length > 0 ? nextMode : undefined;
                        updatePrinterProfile(selectedPrinter.id, { networkSupport: normalizedMode });
                        if (!normalizedMode) {
                          setIsNetworkSettingsOpen(false);
                          setIsAddingNetworkPrinter(false);
                        }
                      }}
                    />

                    <LabeledToggleInput
                      label="Webcam Support"
                      checked={selectedPrinter.hasCamera !== false}
                      highlight={officialFieldsModified?.hasCamera === true}
                      onChange={(checked) => updatePrinterProfile(selectedPrinter.id, { hasCamera: checked })}
                    />

                    {selectedPrinter.hasCamera !== false && (
                      <LabeledSelectInput
                        label="Webcam Rotation"
                        value={String(selectedPrinter.display.webcamRotationDeg ?? 0)}
                        options={WEBCAM_ROTATION_OPTIONS}
                        defaultValue={officialFieldDefaults ? String(officialFieldDefaults.webcamRotationDeg) : undefined}
                        highlight={officialFieldsModified?.webcamRotationDeg === true}
                        onChange={(value) => {
                          const parsed = Number(value);
                          const nextRotation = (parsed === 0 || parsed === 90 || parsed === 180 || parsed === 270)
                            ? parsed
                            : 0;
                          handlePrinterDisplayChange({ webcamRotationDeg: nextRotation as NonNullable<PrinterProfile['display']['webcamRotationDeg']> });
                        }}
                      />
                    )}

                    {selectedFormatVersionOptions.length > 0 && (
                      <SelectDropdown
                        label="Format Version"
                        value={selectedResolvedFormatVersion ?? selectedFormatVersionOptions[0].value}
                        options={officialFieldDefaults
                          ? selectedFormatVersionOptions.map((option) => (
                            option.value === (officialFieldDefaults.formatVersion ?? selectedFormatVersionOptions[0]?.value)
                              ? { ...option, rightContent: <DefaultOptionChip /> }
                              : option
                          ))
                          : selectedFormatVersionOptions}
                        selectStyle={officialFieldsModified?.formatVersion ? MODIFIED_FIELD_STYLE : undefined}
                        onChange={(value) => handlePrinterDisplayChange({ formatVersion: value })}
                      />
                    )}

                    {selectedSettingsModeOptions.length > 0 && (
                      <SelectDropdown
                        label="Settings Mode"
                        value={selectedResolvedSettingsMode ?? selectedSettingsModeOptions[0].value}
                        options={officialFieldDefaults
                          ? selectedSettingsModeOptions.map((option) => (
                            option.value === (officialFieldDefaults.settingsMode ?? selectedSettingsModeOptions[0]?.value)
                              ? { ...option, rightContent: <DefaultOptionChip /> }
                              : option
                          ))
                          : selectedSettingsModeOptions}
                        selectStyle={officialFieldsModified?.settingsMode ? MODIFIED_FIELD_STYLE : undefined}
                        onChange={(value) => handlePrinterDisplayChange({ settingsMode: value })}
                      />
                    )}

                    <LabeledToggleInput
                      label="Mirror X"
                      disabled={isSelectedPrinterOfficial}
                      checked={selectedPrinter.display.mirrorX === true}
                      onChange={(checked) => handlePrinterDisplayChange({ mirrorX: checked })}
                    />

                    <LabeledToggleInput
                      label="Mirror Y"
                      disabled={isSelectedPrinterOfficial}
                      checked={selectedPrinter.display.mirrorY === true}
                      onChange={(checked) => handlePrinterDisplayChange({ mirrorY: checked })}
                    />

                    {/* Multi-material controls sit last in Output: they describe the
                        machine's tanks, not the format settings above them. */}
                    {supportsMultiTankFormat && (
                      <>
                        <LabeledSelectInput
                          label="Material Mode"
                          value={selectedPrinter.materialMode ?? 'single'}
                          options={[
                            { value: 'single', label: 'Single Material' },
                            { value: 'multiTank', label: 'Multi-Tank' },
                          ]}
                          defaultValue={officialFieldDefaults?.materialMode}
                          highlight={officialFieldsModified?.materialMode === true}
                          onChange={(value) => {
                            const nextMode = value === 'multiTank' ? 'multiTank' : 'single';
                            updatePrinterProfile(selectedPrinter.id, {
                              materialMode: nextMode,
                              ...(nextMode === 'multiTank' ? { tankCount: selectedPrinter.tankCount ?? 2 } : {}),
                            });
                          }}
                        />

                        {selectedPrinter.materialMode === 'multiTank' && (
                          <LabeledNumberInput
                            label="Amount of Tanks"
                            value={selectedPrinter.tankCount ?? 2}
                            step={1}
                            precision={0}
                            min={2}
                            max={16}
                            onChange={(value) => updatePrinterProfile(selectedPrinter.id, {
                              tankCount: Math.round(value),
                            })}
                          />
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="px-3 py-3 border-t flex items-center justify-between gap-2 shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Changes are applied immediately.
                </span>
                <Button
                  type="button"
                  onClick={() => setIsEditingPrinter(false)}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-full"
                  style={accentSecondaryActionStyle92}
                >
                  <Check className="w-3.5 h-3.5" />
                  Done
                </Button>
              </div>
            </div>
          </div>
        )}

        {showMaterialPresetPicker && selectedPrinter && (
          <div
            className="fixed inset-0 z-[65] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setShowMaterialPresetPicker(false);
            }}
          >
            <div
              className="w-full max-w-[1040px] min-h-0 rounded-xl border shadow-2xl overflow-hidden ui-modal-panel-enter flex flex-col"
              style={{
                borderColor: 'var(--border-strong)',
                background: 'var(--surface-0)',
                height: 'min(90vh, 1066px)',
                maxHeight: 'calc(100vh - 2rem)',
              }}
            >
              <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
                <div className="flex items-center gap-2.5">
                  <span
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md border shrink-0"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: 'linear-gradient(135deg, color-mix(in srgb, var(--accent), var(--surface-1) 86%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%))',
                    }}
                  >
                    <FlaskConical className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                  </span>
                  <div>
                    <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>Material Library{selectedPrinter ? ` for ${selectedPrinter.manufacturer} ${selectedPrinter.name}` : ''}</h3>
                    <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>Choose an official material preset to add.</p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <IconButton
                    variant="surface"
                    size="sm"
                    type="button"
                    onClick={() => setShowMaterialLibraryExplainer(true)}
                    aria-label="About material presets"
                    title="About material presets"
                  >
                    <Info className="w-4 h-4" />
                  </IconButton>
                  <IconButton
                    variant="surface"
                    size="sm"
                    type="button"
                    onClick={() => setShowMaterialPresetPicker(false)}
                    aria-label="Close material library"
                  >
                    <X className="w-4 h-4" />
                  </IconButton>
                </div>
              </div>
              <div className="grid grid-cols-[220px_minmax(0,1fr)] grid-rows-[1fr] flex-1 min-h-0 overflow-hidden">
                <div className="border-r flex flex-col min-h-0" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
                  <div className="p-2 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                    <div className="relative">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                      <input
                        value={materialPresetSearch}
                        onChange={(event) => setMaterialPresetSearch(event.target.value)}
                        placeholder="Search materials"
                        className="ui-input w-full h-8 text-xs"
                        style={{ paddingLeft: '2.5rem', paddingRight: '0.625rem' }}
                      />
                    </div>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-1.5 space-y-1">
                    {materialPresetBrands.length > 0 && (
                      <div className="space-y-1">
                        <button
                          type="button"
                          onClick={() => setIsMaterialBrandExpanded((v) => !v)}
                          className="w-full flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-left text-sm font-semibold transition-colors"
                          style={
                            isMaterialBrandExpanded
                              ? {
                                  borderColor: 'transparent',
                                  background: 'transparent',
                                  color: 'var(--accent-secondary)',
                                }
                              : {
                                  borderColor: 'var(--border-subtle)',
                                  background: 'var(--surface-1)',
                                  color: 'var(--text-muted)',
                                }
                          }
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            <ChevronDown className={`w-3 h-3 shrink-0 transition-transform ${isMaterialBrandExpanded ? '' : '-rotate-90'}`} />
                            <span className="truncate">{materialPresetBrands[0] ?? 'Siraya Tech'}</span>
                          </span>
                          <span className="shrink-0 text-[11px] font-bold tabular-nums px-1 py-0.5 rounded" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
                            {availableMaterialPresets.filter((p) => ((p.brand || 'Default').trim() || 'Default') === (materialPresetBrands[0] ?? 'Siraya Tech')).length}
                          </span>
                        </button>
                        {isMaterialBrandExpanded && materialPresetLayerHeights.length > 0 && (
                          <div className="ml-4 pl-4 border-l space-y-1" style={{ borderColor: selectedMaterialPresetLayerHeight != null ? 'var(--accent)' : 'var(--border-subtle)' }}>
                            {materialPresetLayerHeights.map((h) => {
                              const isActive = selectedMaterialPresetLayerHeight === h;
                              const count = availableMaterialPresets.filter((p) => p.layerHeightMm === h && ((p.brand || 'Default').trim() || 'Default') === (materialPresetBrands[0] ?? 'Siraya Tech')).length;
                              return (
                                <button
                                    key={h}
                                  type="button"
                                  onClick={() => setSelectedMaterialPresetLayerHeight(h)}
                                  className="w-full flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-left text-xs font-medium transition-colors"
                                  style={
                                    isActive
                                      ? {
                                          borderColor: 'transparent',
                                          background: 'transparent',
                                          color: 'var(--accent)',
                                        }
                                      : {
                                          borderColor: 'var(--border-subtle)',
                                          background: 'var(--surface-0)',
                                          color: 'var(--text-muted)',
                                        }
                                  }
                                >
                                  <span className="whitespace-nowrap">{Math.round(h * 1000) + 'μm'}</span>
                                  <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                                    {count}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="py-2 px-2 overflow-y-auto custom-scrollbar min-h-0">
                  {availableMaterialPresets.length === 0 ? (
                    <div className="h-full min-h-[320px] flex flex-col items-center justify-center text-center px-6">
                      <Frown className="w-16 h-16 mb-3" style={{ color: 'var(--text-muted)' }} strokeWidth={1.5} />
                      <div className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                        No presets here yet
                      </div>
                      <p className="mt-1 text-xs leading-snug max-w-[340px]" style={{ color: 'var(--text-muted)' }}>
                        We searched high and low, but there are no material presets for {selectedPrinter.name} yet. We're working on adding some soon.
                      </p>
                    </div>
                  ) : (
                  (() => {
                    const renderMaterialPresetRow = (preset: MaterialPreset, index: number, groupKey: string, showFamily = false) => {
                      const templateId = typeof preset.templateId === 'string' ? preset.templateId.trim() : '';
                      const selectionKey = templateId || `${preset.brand ?? 'Default'}::${preset.name}`;
                      const isAlreadyAdded = templateId.length > 0 && addedOfficialMaterialTemplateIds.has(templateId);
                      const isSelected = !isAlreadyAdded && selectedLibraryMaterialKeys.has(selectionKey);
                      const resinFamilyLabel = RESIN_FAMILY_OPTIONS.find((option) => option.value === preset.resinFamily)?.label ?? preset.resinFamily;
                      const familyColor = RESIN_FAMILY_COLOR[preset.resinFamily] ?? '#94a3b8';

                      const handleToggle = () => {
                        if (isAlreadyAdded) return;
                        setSelectedLibraryMaterialKeys((prev) => {
                          const next = new Set(prev);
                          if (next.has(selectionKey)) next.delete(selectionKey);
                          else next.add(selectionKey);
                          return next;
                        });
                      };

                      return (
                        <button
                          key={templateId || `${groupKey}-${preset.brand || 'Default'}-${preset.name}-${index}`}
                          type="button"
                          disabled={isAlreadyAdded}
                          onClick={handleToggle}
                          className="w-full rounded-md border text-left transition-colors overflow-hidden disabled:opacity-60"
                          style={
                            isAlreadyAdded
                              ? {
                                  borderColor: `color-mix(in srgb, ${familyColor}, var(--border-subtle) 30%)`,
                                  background: `color-mix(in srgb, ${familyColor}, var(--surface-1) 88%)`,
                                }
                              : isSelected
                                ? {
                                    borderColor: familyColor,
                                    background: `color-mix(in srgb, ${familyColor}, var(--surface-1) 82%)`,
                                  }
                                : {
                                    borderColor: `color-mix(in srgb, ${familyColor}, transparent 62%)`,
                                    background: `color-mix(in srgb, ${familyColor}, var(--surface-1) 92%)`,
                                  }
                          }
                        >
                          <div className="flex-1 min-w-0 px-2.5 py-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-sm font-semibold truncate" style={{ color: 'var(--text-strong)' }}>{stripFamilyPrefix(preset.name.replace(/^Siraya Tech\s*-\s*/i, ''), resinFamilyLabel)}</span>
                              <div className="shrink-0 flex items-center gap-1.5">
                                {showFamily && !isAlreadyAdded && !isSelected && (
                                  <span
                                    className="text-[11px] rounded-full border px-1.5 py-0.5 font-medium whitespace-nowrap"
                                    style={{ borderColor: `color-mix(in srgb, ${familyColor}, transparent 45%)`, color: familyColor, background: `color-mix(in srgb, ${familyColor}, var(--surface-0) 88%)` }}
                                  >
                                    {resinFamilyLabel}
                                  </span>
                                )}
                                {isSelected && (
                                  <span
                                    className="inline-flex h-5 w-5 items-center justify-center rounded-full"
                                    style={{ background: 'var(--accent)', color: '#0a0f0a' }}
                                  >
                                    <Check className="w-3 h-3" strokeWidth={3} />
                                  </span>
                                )}
                                {isAlreadyAdded && (
                                  <span
                                    className="text-[11px] rounded-full border px-1.5 py-0.5 font-semibold whitespace-nowrap"
                                    style={{ borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 35%)', color: 'var(--accent-secondary)' }}
                                  >
                                    Added
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </button>
                      );
                    };

                    if (isSearchingMaterialPresets) {
                      return (
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-1.5">
                          {filteredMaterialPresets.map((preset, index) => renderMaterialPresetRow(preset, index, 'search', true))}
                        </div>
                      );
                    }

                    return (
                      <div className="space-y-4">
                        {groupedFilteredMaterialPresets.map((group) => {
                          const familyColor = RESIN_FAMILY_COLOR[group.family] ?? '#94a3b8';
                          return (
                          <section key={`${selectedMaterialPresetBrand}-${group.family}`}>
                            <div className="flex items-center gap-2 mb-1.5 px-0.5">
                              <div className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: familyColor }} />
                              <span className="text-[11px] font-bold uppercase tracking-widest" style={{ color: familyColor }}>
                                {group.family}
                              </span>
                            </div>
                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-1.5">
                              {group.presets.map((preset, index) => renderMaterialPresetRow(preset, index, group.family))}
                            </div>
                          </section>
                          );
                        })}
                      </div>
                    );
                  })()
                  )}
                </div>
              </div>

              {/* Material Library footer */}
              <div className="flex items-center justify-between gap-3 px-3 py-3 border-t shrink-0" style={{ borderColor: 'var(--border-subtle)', background: 'color-mix(in srgb, var(--surface-1), transparent 8%)' }}>
                <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  {selectedLibraryMaterialKeys.size > 0
                    ? `${selectedLibraryMaterialKeys.size} material${selectedLibraryMaterialKeys.size !== 1 ? 's' : ''} selected`
                    : 'Select materials to add'}
                </span>
                <Button
                  type="button"
                  aria-disabled={selectedLibraryMaterialKeys.size === 0}
                  onClick={selectedLibraryMaterialKeys.size > 0 ? handleAddSelectedMaterialPresets : undefined}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1.5 rounded-md aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                  style={selectedLibraryMaterialKeys.size > 0 ? accentSecondaryActionStyle92 : undefined}
                >
                  <Plus className="w-3.5 h-3.5" />
                  {selectedLibraryMaterialKeys.size > 0
                    ? `Add ${selectedLibraryMaterialKeys.size} Material${selectedLibraryMaterialKeys.size !== 1 ? 's' : ''}`
                    : 'Add Materials'}
                </Button>
              </div>
            </div>
            {showMaterialLibraryExplainer && typeof document !== 'undefined' && createPortal(
              <div
                className="fixed inset-0 z-[220] flex items-center justify-center bg-black/55 backdrop-blur-sm px-3"
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) setShowMaterialLibraryExplainer(false);
                }}
                role="dialog"
                aria-modal="true"
                aria-label="Material presets disclaimer"
              >
                <div
                  className="w-full max-w-lg overflow-hidden rounded-xl border shadow-2xl"
                  style={{
                    background: 'var(--surface-0)',
                    borderColor: 'var(--border-subtle)',
                    boxShadow: '0 24px 46px rgba(0,0,0,0.42)',
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center gap-4 border-b px-5 py-4" style={{ borderColor: 'var(--border-subtle)' }}>
                    <IconChip
                      size="lg"
                      icon={Info}
                      style={{
                        borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 50%)',
                        background: 'color-mix(in srgb, var(--accent), var(--surface-1) 85%)',
                        color: 'var(--accent)',
                      }}
                    />
                    <div className="min-w-0 pr-2">
                      <h2 className="text-base font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}>
                        Heads up about presets
                      </h2>
                      <p className="mt-0.5 text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                        Good baselines, still calibrate.
                      </p>
                    </div>
                  </div>
                  <div className="space-y-4 p-5">
                    <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      All material presets are good baselines and generally tested on hardware, but we still recommend individual calibration for the best results. Exposure, lift and temperature can vary by machine, resin batch and environment.
                    </p>
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <Button
                        type="button"
                        variant="tinted-warning"
                        size="md"
                        className="w-full gap-1.5"
                        onClick={() => setDontShowMaterialLibraryExplainerAgain((v) => !v)}
                      >
                        {dontShowMaterialLibraryExplainerAgain ? (
                          <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} style={{ color: '#fde68a' }} />
                        ) : (
                          <Square className="h-3.5 w-3.5 shrink-0" style={{ color: '#f59e0b' }} strokeWidth={1.5} />
                        )}
                        Do not show again
                      </Button>
                      <Button
                        type="button"
                        variant="tinted-accent"
                        size="md"
                        className="w-full gap-1.5"
                        onClick={() => {
                          if (dontShowMaterialLibraryExplainerAgain) {
                            try { window.localStorage.setItem('dragonfruit.materialLibraryExplainerDismissed', 'true'); } catch {}
                          }
                          setShowMaterialLibraryExplainer(false);
                        }}
                      >
                        Got it
                      </Button>
                    </div>
                  </div>
                </div>
              </div>,
              document.body
            )}
          </div>
        )}

        {isCreateMaterialOpen && selectedPrinter && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsCreateMaterialOpen(false);
          }}>
            <div className="w-full max-w-[920px] max-h-[88vh] rounded-xl border shadow-2xl ui-modal-panel-enter flex flex-col" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-0)' }}>
              <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
                <div>
                  <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                    {usePluginLocalSettingsAsReplacement && replacementMaterialModalLabel
                      ? `Create ${replacementMaterialModalLabel} Material Profile`
                      : 'Create Material Profile'}
                  </h3>
                  <p className="ui-meta">{selectedPrinter.name}</p>
                </div>
                <IconButton
                  variant="surface"
                  size="sm"
                  type="button"
                  onClick={() => setIsCreateMaterialOpen(false)}
                  aria-label="Close create material dialog"
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>

              <div className="p-3 space-y-3 overflow-y-auto custom-scrollbar flex-1 flex flex-col">
                {usePluginLocalSettingsAsReplacement ? (
                  <ReplacementMaterialEditorShell
                    tabs={replacementMaterialEditorTabs}
                    activeTabId={materialEditorTab}
                    onActiveTabChange={handleMaterialEditorTabChange}
                    activeTabStyle={accentSecondaryActionStyle92}
                    draft={newMaterialDraft}
                    onDraftChange={setNewMaterialDraft}
                    printerDitherBitDepth={printerDitherBitDepth}
                    printerPanelBitDepth={printerPanelBitDepth}
                    isMultiTankPrinter={selectedPrinter?.materialMode === 'multiTank'}
                    outputFormat={selectedPrinter.display.outputFormat}
                    settingsMode={selectedResolvedSettingsMode}
                    adapter={selectedLocalMaterialSettingsAdapter}
                    localSettingsByOutput={newMaterialLocalSettingsByOutput}
                    onLocalSettingsByOutputChange={setNewMaterialLocalSettingsByOutput}
                    printerProfiles={profileState.printerProfiles}
                    shareablePrinterIds={newShareablePrinterIds}
                    ownerPrinterId={selectedPrinter?.id}
                  />
                ) : (
                  <>
                    <MaterialProfileFormSections
                      draft={newMaterialDraft}
                      onChange={setNewMaterialDraft}
                      printerProfiles={profileState.printerProfiles}
                      shareablePrinterIds={newShareablePrinterIds}
                      ownerPrinterId={selectedPrinter?.id}
                    />
                    <MaterialAntiAliasingSection
                      draft={newMaterialDraft}
                      onChange={setNewMaterialDraft}
                      printerDitherBitDepth={printerDitherBitDepth}
                      printerPanelBitDepth={printerPanelBitDepth}
                      isMultiTankPrinter={selectedPrinter?.materialMode === 'multiTank'}
                    />
                    <PluginLocalMaterialSettingsSections
                      outputFormat={selectedPrinter.display.outputFormat}
                      settingsMode={selectedResolvedSettingsMode}
                      adapter={selectedLocalMaterialSettingsAdapter}
                      localSettingsByOutput={newMaterialLocalSettingsByOutput}
                      onChange={setNewMaterialLocalSettingsByOutput}
                      replacementMode={usePluginLocalSettingsAsReplacement}
                    />
                  </>
                )}
              </div>

              <div className="px-3 py-3 border-t flex items-center justify-end gap-2" style={{ borderColor: 'var(--border-subtle)' }}>
                <Button
                  type="button"
                  onClick={() => setIsCreateMaterialOpen(false)}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-xs rounded-full"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={handleCreateMaterial}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-full"
                  style={accentSecondaryActionStyle92}
                >
                  <Check className="w-3.5 h-3.5" />
                  Save Material
                </Button>
              </div>
            </div>
          </div>
        )}

        {isNetworkSettingsOpen && selectedPrinter && selectedPrinterSupportsNetworkSettings && (
          <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsNetworkSettingsOpen(false);
          }}>
            <FleetManagement
              printerName={selectedPrinter.name}
              managedPrinters={managedNetworkPrinters}
              printerReachabilityByDeviceId={printerReachabilityByDeviceId}
              activePrinterId={selectedPrinter.activeNetworkDeviceId ?? null}
              showAddPrinterFlow={isAddingNetworkPrinter || managedNetworkPrinters.length === 0}
              onEnterAddPrinterFlow={() => {
                setIsAddingNetworkPrinter(true);
              }}
              onExitAddPrinterFlow={() => {
                setIsAddingNetworkPrinter(false);
              }}
              onRunDiscovery={() => { void handleRunNetworkDiscovery(); }}
              isNetworkScanning={isNetworkScanning}
              networkScanPhaseLabel={networkScanPhaseLabel}
              discoveredPrinters={discoveredPrinters}
              isNetworkConnecting={isNetworkConnecting}
              onConnectDiscovered={(entry) => {
                void handleConnectNetworkPrinter({
                  host: entry.ipAddress,
                  preferredName: entry.name,
                  closeOnSuccess: false,
                });
              }}
              onSelectManagedPrinter={handleSelectManagedPrinter}
              onReconnectManagedPrinter={(device) => {
                void handleConnectNetworkPrinter({
                  host: device.ipAddress,
                  preferredName: device.displayName || device.hostName || device.ipAddress,
                  closeOnSuccess: false,
                });
              }}
              onDisconnectManagedPrinter={handleDisconnectManagedPrinter}
              onRemoveManagedPrinter={handleRemoveManagedPrinter}
              networkIpAddress={networkIpAddress}
              onNetworkIpAddressChange={setNetworkIpAddress}
              onConnectManual={() => { void handleConnectNetworkPrinter(); }}
              activePrinterSummary={activeManagedNetworkPrinter?.connected
                ? `Active: ${activeManagedNetworkPrinter.displayName || activeManagedNetworkPrinter.hostName || activeManagedNetworkPrinter.ipAddress}`
                : activeManagedNetworkPrinter
                  ? `Selected: ${activeManagedNetworkPrinter.displayName || activeManagedNetworkPrinter.ipAddress}`
                  : 'No active printer selected'}
              onClose={() => setIsNetworkSettingsOpen(false)}
            />
          </div>
        )}

        <RemoteMaterialEditDialog
          isOpen={isRemoteMaterialEditDialogOpen}
          material={selectedRemoteMaterial}
          networkModeLabel={selectedNetworkModeLabel}
          isSaving={isSavingRemoteMaterialEdit}
          editTab={remoteMaterialEditTab}
          onEditTabChange={setRemoteMaterialEditTab}
          basicSections={basicRemoteMaterialSections}
          advancedSections={advancedRemoteMaterialSections}
          primaryFieldByKey={remoteMaterialPrimaryFieldByKey}
          isDynamicWaitEnabledState={isRemoteMaterialDynamicWaitEnabledState}
          resolveFieldHelpText={effectiveNetworkUiAdapter.getFieldHelpText}
          onDraftChange={setRemoteMaterialEditDraft}
          onClose={() => setIsRemoteMaterialEditDialogOpen(false)}
          onSave={() => { void handleSaveRemoteMaterialEdits(); }}
        />

        {showPrinterUpdateDiffModal && selectedPrinter && selectedPrinterUpdate && (
          <div className="fixed inset-0 z-[74] flex items-center justify-center bg-black/60 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setShowPrinterUpdateDiffModal(false);
            }
          }}>
            <div className="w-full max-w-[860px] max-h-[88vh] rounded-xl border shadow-2xl ui-modal-panel-enter flex flex-col overflow-hidden" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-0)' }}>
              <div className="px-4 py-3 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border-subtle)' }}>
                <div>
                  <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
                    Official Printer Update
                  </h3>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {selectedPrinter.name} • v{selectedPrinterUpdate.currentVersion} → v{selectedPrinterUpdate.latestVersion}
                  </p>
                </div>
                <IconButton
                  variant="surface"
                  size="sm"
                  type="button"
                  onClick={() => setShowPrinterUpdateDiffModal(false)}
                  aria-label="Close update preview"
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </div>

              <div className="p-3 overflow-y-auto custom-scrollbar flex-1 min-h-0 space-y-3">
                <div className="rounded-md border px-3 py-2 text-xs" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-muted)' }}>
                  Review the incoming changes before applying this official profile update.
                </div>

                {selectedPrinterUpdateDiffItems.length > 0 ? (
                  <div className="rounded-md border overflow-hidden" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}>
                    <div className="grid grid-cols-[170px_minmax(0,1fr)_minmax(0,1fr)] gap-0 border-b text-[11px] font-semibold uppercase tracking-wide" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
                      <div className="px-2.5 py-2" style={{ borderRight: '1px solid var(--border-subtle)' }}>Field</div>
                      <div className="px-2.5 py-2" style={{ borderRight: '1px solid var(--border-subtle)' }}>Current</div>
                      <div className="px-2.5 py-2">Update</div>
                    </div>
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {selectedPrinterUpdateDiffItems.map((item) => (
                        <div key={item.label} className="grid grid-cols-[170px_minmax(0,1fr)_minmax(0,1fr)] text-xs">
                          <div className="px-2.5 py-2 font-semibold" style={{ color: 'var(--text-strong)', borderRight: '1px solid var(--border-subtle)' }}>{item.label}</div>
                          <div className="px-2.5 py-2" style={{ color: 'var(--text-muted)', borderRight: '1px solid var(--border-subtle)' }}>{item.current}</div>
                          <div className="px-2.5 py-2" style={{ color: 'var(--accent-secondary)' }}>{item.next}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-md border px-3 py-3 text-xs" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)', color: 'var(--text-muted)' }}>
                    No profile field-level changes were detected, but the official version marker will still advance to v{selectedPrinterUpdate.latestVersion}.
                  </div>
                )}
              </div>

              <div className="px-4 py-4 border-t flex items-center justify-end gap-2" style={{ borderColor: 'var(--border-subtle)' }}>
                <Button
                  type="button"
                  onClick={() => setShowPrinterUpdateDiffModal(false)}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-xs rounded-md"
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    handleApplySelectedPrinterOfficialUpdate();
                    setShowPrinterUpdateDiffModal(false);
                  }}
                  variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-md"
                  style={accentSecondaryActionStyle92}
                >
                  <Download className="w-3.5 h-3.5" />
                  Apply Update
                </Button>
              </div>
            </div>
          </div>
        )}

        {showOfficialLockDialog && (
          <StructuredDialogModal
            open={showOfficialLockDialog}
            ariaLabel="Official profile locked"
            title="Official Profile Locked"
            subtitle="Official slicer profiles can't be edited directly."
            icon={<Lock className="h-4 w-4" />}
            iconTone="warning"
            zIndexClassName="z-[75]"
            closeAriaLabel="Close official profile lock dialog"
            onClose={() => {
              setShowOfficialLockDialog(false);
              setOfficialLockedProfileId(null);
            }}
            actions={(
              <>
                <Button
                  type="button"
                  variant="secondary" size="md" className="whitespace-nowrap"
                  onClick={() => {
                    setShowOfficialLockDialog(false);
                    setOfficialLockedProfileId(null);
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={handleDuplicateOfficialProfile}
                  variant="secondary" size="md" className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                  style={accentSecondaryActionStyle92}
                >
                  <Lock className="w-3.5 h-3.5" />
                  Make Custom Copy
                </Button>
              </>
            )}
          >
            <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
              For safety reasons, official slicer profiles cannot be modified directly.
              <br />
              Choose <strong>Make Custom Copy</strong> to duplicate and edit safely.
              <br />
              <strong>Warning:</strong> Custom, non-official profiles may increase print-failure risk and can potentially damage the machine or cause personal injury.
            </p>
          </StructuredDialogModal>
        )}

        <StructuredDialogModal
          open={showOfficialMaterialLockDialog && Boolean(selectedMaterial)}
          ariaLabel="Material profile locked"
          title={materialLockDialogIsOfficial ? 'Official Profile Locked' : 'Profile Locked'}
          subtitle={materialLockDialogIsOfficial
            ? "Official material profiles can't be edited directly."
            : 'This material profile is locked to prevent accidental edits.'}
          icon={<Lock className="h-4 w-4" />}
          iconTone="warning"
          zIndexClassName="z-[75]"
          closeAriaLabel="Close material profile lock dialog"
          onClose={() => setShowOfficialMaterialLockDialog(false)}
          actions={(
            <>
              <Button
                type="button"
                variant="secondary" size="md" className="whitespace-nowrap"
                onClick={() => setShowOfficialMaterialLockDialog(false)}
              >
                Cancel
              </Button>
              {!materialLockDialogIsOfficial && (
                <Button
                  type="button"
                  onClick={() => {
                    handleToggleMaterialLock();
                    setShowOfficialMaterialLockDialog(false);
                  }}
                  variant="secondary" size="md" className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                  style={accentSecondaryActionStyle92}
                >
                  <Unlock className="w-3.5 h-3.5" />
                  Unlock
                </Button>
              )}
              <Button
                type="button"
                onClick={handleDuplicateMaterialAsCustom}
                variant="secondary" size="md" className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
                style={accentSecondaryActionStyle92}
              >
                <Copy className="w-3.5 h-3.5" />
                Make Custom Copy
              </Button>
            </>
          )}
        >
          {materialLockDialogIsOfficial ? (
            <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
              Official material profiles cannot be edited directly.
              <br />
              Choose <strong>Make Custom Copy</strong> to duplicate and adjust exposure settings safely.
              <br />
              <br />
              <strong style={{ color: 'var(--danger)' }}>Warning:</strong> Custom exposure settings may affect print quality and could damage the machine or cause personal injury.
            </p>
          ) : (
            <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
              This material profile is locked, so its settings are read-only.
              <br />
              Choose <strong>Unlock</strong> to edit it directly, or <strong>Make Custom Copy</strong> to duplicate it as a new editable profile.
            </p>
          )}
        </StructuredDialogModal>

        <StructuredDialogModal
          open={Boolean(tankMismatchMaterials && tankMismatchShapes)}
          ariaLabel={_(msg`Tank material settings do not match`)}
          title={<Trans>Tank material settings do not match</Trans>}
          subtitle={tankMismatchMaterials
            ? `${fullMaterialName(tankMismatchMaterials.left)} · ${fullMaterialName(tankMismatchMaterials.right)}`
            : undefined}
          icon={<OctagonAlert className="h-4 w-4" />}
          iconTone="warning"
          zIndexClassName="z-[100]"
          maxWidthClassName="max-w-xl"
          closeAriaLabel={_(msg`Close tank material comparison`)}
          onClose={() => setTankMismatchPair(null)}
          actions={tankMismatchMaterials ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={materialIsLocked(tankMismatchMaterials.right)}
                title={materialIsLocked(tankMismatchMaterials.right)
                  ? _(msg`This material is locked. Unlock it or make a custom copy before applying settings.`)
                  : undefined}
                onClick={() => applyTankMaterialSettings(tankMismatchMaterials.left, tankMismatchMaterials.right)}
              >
                {_(tankMaterialSettingsMessage(fullMaterialName(tankMismatchMaterials.left)))}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={materialIsLocked(tankMismatchMaterials.left)}
                title={materialIsLocked(tankMismatchMaterials.left)
                  ? _(msg`This material is locked. Unlock it or make a custom copy before applying settings.`)
                  : undefined}
                onClick={() => applyTankMaterialSettings(tankMismatchMaterials.right, tankMismatchMaterials.left)}
              >
                {_(tankMaterialSettingsMessage(fullMaterialName(tankMismatchMaterials.right)))}
              </Button>
            </>
          ) : undefined}
        >
          {tankMismatchMaterials && tankMismatchShapes && (
            <div className="space-y-3">
              <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
                <Trans>Layer height, bottom layer count and transition layers must match across tanks. Choose which material supplies all three.</Trans>
              </p>
              <div className="overflow-hidden rounded-md border" style={{ borderColor: 'var(--border-subtle)' }}>
                <table className="w-full border-collapse text-left text-xs">
                  <thead style={{ background: 'var(--surface-1)', color: 'var(--text-muted)' }}>
                    <tr>
                      <th scope="col" className="p-2 font-medium"><Trans>Setting</Trans></th>
                      <th scope="col" className="p-2 font-medium" style={{ color: 'var(--text-strong)' }}>
                        {fullMaterialName(tankMismatchMaterials.left)}
                      </th>
                      <th scope="col" className="p-2 font-medium" style={{ color: 'var(--text-strong)' }}>
                        {fullMaterialName(tankMismatchMaterials.right)}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-t" style={tankMismatchRowStyle(tankMismatchShapes.left.layerHeightMm, tankMismatchShapes.right.layerHeightMm)}>
                      <th scope="row" className="p-2 font-normal" style={{ color: 'var(--text-muted)' }}><Trans>Layer height (mm)</Trans></th>
                      <td className="p-2 tabular-nums">{tankMismatchShapes.left.layerHeightMm}</td>
                      <td className="p-2 tabular-nums">{tankMismatchShapes.right.layerHeightMm}</td>
                    </tr>
                    <tr className="border-t" style={tankMismatchRowStyle(tankMismatchShapes.left.initialLayers, tankMismatchShapes.right.initialLayers)}>
                      <th scope="row" className="p-2 font-normal" style={{ color: 'var(--text-muted)' }}><Trans>Bottom layer count</Trans></th>
                      <td className="p-2 tabular-nums">{tankMismatchShapes.left.initialLayers}</td>
                      <td className="p-2 tabular-nums">{tankMismatchShapes.right.initialLayers}</td>
                    </tr>
                    <tr className="border-t" style={tankMismatchRowStyle(tankMismatchShapes.left.transitionLayers, tankMismatchShapes.right.transitionLayers)}>
                      <th scope="row" className="p-2 font-normal" style={{ color: 'var(--text-muted)' }}><Trans>Transition layers</Trans></th>
                      <td className="p-2 tabular-nums">{tankMismatchShapes.left.transitionLayers}</td>
                      <td className="p-2 tabular-nums">{tankMismatchShapes.right.transitionLayers}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {(materialIsLocked(tankMismatchMaterials.left) || materialIsLocked(tankMismatchMaterials.right)) && (
                <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
                  <Trans>Locked materials cannot be changed. Unlock or make a custom copy before applying settings.</Trans>
                </p>
              )}
            </div>
          )}
        </StructuredDialogModal>

        <StructuredDialogModal
          open={showUnassignedTanksWarning}
          ariaLabel="Unassigned tanks"
          title="Tanks are unassigned"
          subtitle={selectedPrinter?.name}
          icon={<AlertTriangle className="h-4 w-4" />}
          iconTone="warning"
          zIndexClassName="z-[100]"
          maxWidthClassName="max-w-md"
          closeAriaLabel="Close warning"
          onClose={() => setShowUnassignedTanksWarning(false)}
          actions={(
            <>
              <Button variant="secondary" onClick={() => setShowUnassignedTanksWarning(false)}>
                Keep editing
              </Button>
              <Button
                variant="tinted-danger"
                onClick={() => {
                  setShowUnassignedTanksWarning(false);
                  onClose();
                }}
              >
                Close anyway
              </Button>
            </>
          )}
        >
          <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
            No tank has a material assigned yet, so a Multi-Tank print would not know which
            resin it is holding. Assign at least one tank, or close anyway.
          </p>
        </StructuredDialogModal>

        <StructuredDialogModal
          open={Boolean(deleteConfirmTarget)}
          ariaLabel="Confirm delete"
          title={deleteConfirmTarget?.kind === 'printer' ? 'Delete Printer Profile' : 'Delete Material Profile'}
          subtitle="This action cannot be undone."
          icon={<AlertTriangle className="h-4 w-4" />}
          iconTone="warning"
          zIndexClassName="z-[76]"
          onClose={() => setDeleteConfirmTarget(null)}
          closeAriaLabel="Close delete confirmation dialog"
          actions={(
            <>
              <Button
                type="button"
                variant="secondary" size="md"
                onClick={() => setDeleteConfirmTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleConfirmDelete}
                variant="tinted-danger"
                size="md"
                className="gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete
              </Button>
            </>
          )}
        >
          {deleteConfirmTarget ? (
            <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
              {deleteConfirmTarget.kind === 'printer'
                ? <>Delete <strong style={{ color: 'var(--text-strong)' }}>{deleteConfirmTarget.name}</strong> and remove all material profiles linked to it?</>
                : <>Delete material profile <strong style={{ color: 'var(--text-strong)' }}>{deleteConfirmTarget.name}</strong>?</>}
            </p>
          ) : null}
        </StructuredDialogModal>
      </div>
    </div>
  );
}

type RemoteMaterialEditDialogProps = {
  isOpen: boolean;
  material: RemoteMaterialProfile | null;
  networkModeLabel: string;
  isSaving: boolean;
  editTab: 'basic' | 'advanced';
  onEditTabChange: (tab: 'basic' | 'advanced') => void;
  basicSections: Array<{
    id: string;
    title: string;
    entries: Array<readonly [string, string]>;
  }>;
  advancedSections: Array<{
    id: string;
    title: string;
    entries: Array<readonly [string, string]>;
  }>;
  primaryFieldByKey: Map<string, { label: string; description?: string }>;
  isDynamicWaitEnabledState: boolean;
  resolveFieldHelpText: (fieldKey: string) => string;
  onDraftChange: React.Dispatch<React.SetStateAction<RemoteMaterialEditDraft>>;
  onClose: () => void;
  onSave: () => void;
};

function RemoteMaterialEditDialog({
  isOpen,
  material,
  networkModeLabel,
  isSaving,
  editTab,
  onEditTabChange,
  basicSections,
  advancedSections,
  primaryFieldByKey,
  isDynamicWaitEnabledState,
  resolveFieldHelpText,
  onDraftChange,
  onClose,
  onSave,
}: RemoteMaterialEditDialogProps) {
  if (!isOpen || !material) return null;

  return (
    <div className="fixed inset-0 z-[71] flex items-center justify-center bg-black/55 p-4 ui-modal-backdrop-enter" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !isSaving) onClose();
    }}>
      <div className="w-full max-w-[920px] max-h-[88vh] rounded-xl border shadow-2xl overflow-hidden flex flex-col ui-modal-panel-enter" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface-0)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
          <div>
            <h3 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>Edit {networkModeLabel} Material Profile</h3>
            <p className="ui-meta">{material.name} • Profile ID {material.id}</p>
          </div>
          <IconButton
            variant="surface"
            size="sm"
            type="button"
            onClick={onClose}
            disabled={isSaving}
            aria-label={`Close ${networkModeLabel} edit dialog`}
          >
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        <div className="p-3 space-y-3 flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="flex items-center gap-1.5 border-b pb-2" style={{ borderColor: 'var(--border-subtle)' }}>
            <Button
              type="button"
              onClick={() => onEditTabChange('basic')}
              variant="secondary" size="auto" className="!h-7 !px-2.5 !py-0 text-xs rounded-md"
              style={editTab === 'basic'
                ? { color: 'var(--accent-secondary)', borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)' }
                : { color: 'var(--text-muted)' }}
            >
              Basic
            </Button>
            <Button
              type="button"
              onClick={() => onEditTabChange('advanced')}
              variant="secondary" size="auto" className="!h-7 !px-2.5 !py-0 text-xs rounded-md"
              style={editTab === 'advanced'
                ? { color: 'var(--accent-secondary)', borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)' }
                : { color: 'var(--text-muted)' }}
            >
              Advanced
            </Button>
          </div>

          {editTab === 'basic' ? (
            <div className="space-y-2.5">
              {basicSections.map((section) => (
                <div
                  key={section.id}
                  className="rounded-md border p-3"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
                >
                  <div className="ui-meta font-semibold uppercase tracking-wide mb-2 flex items-center justify-between gap-2">
                    <span>{section.title}</span>
                    {section.id === 'timing' && isDynamicWaitEnabledState && (
                      <span
                        className="text-[11px] rounded-full border px-2 py-0.5 normal-case tracking-normal"
                        style={{
                          borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 45%)',
                          background: 'color-mix(in srgb, #d97706, var(--surface-2) 88%)',
                          color: '#d97706',
                        }}
                        title="Dynamic Wait is controlling Wait Before Print fields"
                      >
                        Dynamic Wait active
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {section.entries.map(([key, value]) => {
                      const field = primaryFieldByKey.get(key);
                      const isDynamicWaitLockedField = isDynamicWaitEnabledState && (key === 'SupportBeforeWait' || key === 'BeforeWait');
                      const dynamicWaitHelp = isDynamicWaitLockedField
                        ? 'Controlled by Dynamic Wait. Disable Dynamic Wait in Advanced settings to edit this value.'
                        : undefined;
                      const numericValue = Number(value);
                      const isNumeric = Number.isFinite(numericValue);
                      if (isNumeric) {
                        return (
                          <LabeledNumberInput
                            key={key}
                            label={field?.label ?? formatRemoteMaterialFieldLabel(key)}
                            helpText={dynamicWaitHelp ?? field?.description}
                            disabled={isDynamicWaitLockedField}
                            value={numericValue}
                            onChange={(next) => onDraftChange((prev) => ({
                              ...prev,
                              [key]: key === 'SupportLayerNumber' || key === 'TransitionalLayer'
                                ? String(Math.max(0, Math.round(next)))
                                : String(next),
                            }))}
                          />
                        );
                      }

                      return (
                        <LabeledInput
                          key={key}
                          label={field?.label ?? formatRemoteMaterialFieldLabel(key)}
                          helpText={dynamicWaitHelp ?? field?.description}
                          disabled={isDynamicWaitLockedField}
                          value={value}
                          onChange={(next) => onDraftChange((prev) => ({ ...prev, [key]: next }))}
                        />
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-2.5">
              {advancedSections.length > 0 ? (
                advancedSections.map((section) => (
                  <div
                    key={section.id}
                    className="rounded-md border p-3"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
                  >
                    <div className="ui-meta font-semibold uppercase tracking-wide mb-2">{section.title}</div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      {section.entries.map(([key, value]) => {
                        const numericValue = Number(value);
                        const useNumericInput = Number.isFinite(numericValue)
                          || (value.trim().length === 0 && isLikelyNumericRemoteMaterialField(key, value));

                        if (useNumericInput) {
                          return (
                            <LabeledNumberInput
                              key={key}
                              label={formatRemoteMaterialFieldLabel(key)}
                              helpText={resolveFieldHelpText(key)}
                              value={Number.isFinite(numericValue) ? numericValue : 0}
                              onChange={(next) => onDraftChange((prev) => ({ ...prev, [key]: String(next) }))}
                            />
                          );
                        }

                        return (
                          <LabeledInput
                            key={key}
                            label={formatRemoteMaterialFieldLabel(key)}
                            helpText={resolveFieldHelpText(key)}
                            value={value}
                            onChange={(next) => onDraftChange((prev) => ({ ...prev, [key]: next }))}
                          />
                        );
                      })}
                    </div>
                  </div>
                ))
              ) : (
                <div className="rounded-md border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    No additional advanced controls were found for this profile.
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div
          className="px-3 py-3 border-t flex items-center justify-between gap-2 shrink-0 sticky bottom-0"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'color-mix(in srgb, var(--surface-0), transparent 4%)',
            backdropFilter: 'blur(8px)',
          }}
        >
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {`Applies to ${networkModeLabel} profile on the printer (all scalar parameters from this profile).`}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-xs rounded-full"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={onSave}
              disabled={isSaving}
              variant="secondary" size="auto" className="!h-8 !px-3 !py-0 text-sm inline-flex items-center gap-1 rounded-full disabled:opacity-60"
              style={{ color: 'var(--accent-secondary)' }}
            >
              {isSaving ? <Spinner size="sm" /> : <Check className="w-3.5 h-3.5" />}
              {isSaving ? 'Saving…' : `Save to ${networkModeLabel}`}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

type AutoTrimmedImageProps = {
  src: string;
  alt: string;
  className?: string;
};

const TRIMMED_IMAGE_CACHE_STORAGE_KEY = 'dragonfruit.trimmedImageCache.v1';
const TRIMMED_IMAGE_CACHE_MAX_ENTRIES = 48;
const TRIMMED_IMAGE_CACHE_MAX_PERSISTED_LENGTH = 350_000;

const trimmedImageMemoryCache = new Map<string, string>();
let hasHydratedTrimmedImageCache = false;

function canPersistTrimmedImage(src: string, value: string): boolean {
  if (!src || src.startsWith('data:')) return false;
  return value.length <= TRIMMED_IMAGE_CACHE_MAX_PERSISTED_LENGTH;
}

function persistTrimmedImageCacheToStorage() {
  if (typeof window === 'undefined') return;

  try {
    const entries = Array.from(trimmedImageMemoryCache.entries()).slice(-TRIMMED_IMAGE_CACHE_MAX_ENTRIES);
    const persistableEntries = entries.filter(([key, value]) => canPersistTrimmedImage(key, value));
    localStorage.setItem(TRIMMED_IMAGE_CACHE_STORAGE_KEY, JSON.stringify(persistableEntries));
  } catch {
    // Ignore cache persistence failures (e.g. quota exceeded).
  }
}

function hydrateTrimmedImageCacheFromStorage() {
  if (hasHydratedTrimmedImageCache || typeof window === 'undefined') return;
  hasHydratedTrimmedImageCache = true;

  try {
    const raw = localStorage.getItem(TRIMMED_IMAGE_CACHE_STORAGE_KEY);
    if (!raw) return;

    const entries = JSON.parse(raw) as unknown;
    if (!Array.isArray(entries)) return;

    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [key, value] = entry;
      if (typeof key !== 'string' || typeof value !== 'string') continue;
      trimmedImageMemoryCache.set(key, value);
    }
  } catch {
    // Ignore corrupted cache payloads.
  }
}

function cacheTrimmedImage(src: string, value: string) {
  trimmedImageMemoryCache.set(src, value);

  while (trimmedImageMemoryCache.size > TRIMMED_IMAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = trimmedImageMemoryCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    trimmedImageMemoryCache.delete(oldestKey);
  }

  persistTrimmedImageCacheToStorage();
}

type Rgba = { r: number; g: number; b: number; a: number };

function readPixelRgba(pixels: Uint8ClampedArray, width: number, x: number, y: number): Rgba {
  const index = (y * width + x) * 4;
  return {
    r: pixels[index],
    g: pixels[index + 1],
    b: pixels[index + 2],
    a: pixels[index + 3],
  };
}

function rgbaDelta(a: Rgba, b: Rgba): number {
  return Math.max(
    Math.abs(a.r - b.r),
    Math.abs(a.g - b.g),
    Math.abs(a.b - b.b),
    Math.abs(a.a - b.a),
  );
}

function resolveUniformBackgroundColor(width: number, height: number, pixels: Uint8ClampedArray): Rgba | null {
  if (!width || !height) return null;
  const corners = [
    readPixelRgba(pixels, width, 0, 0),
    readPixelRgba(pixels, width, width - 1, 0),
    readPixelRgba(pixels, width, 0, height - 1),
    readPixelRgba(pixels, width, width - 1, height - 1),
  ];

  if (corners.some((corner) => corner.a < 220)) return null;

  const base = corners[0];
  const isUniform = corners.every((corner) => rgbaDelta(corner, base) <= 24);
  if (!isUniform) return null;

  const avg = corners.reduce((acc, corner) => ({
    r: acc.r + corner.r,
    g: acc.g + corner.g,
    b: acc.b + corner.b,
    a: acc.a + corner.a,
  }), { r: 0, g: 0, b: 0, a: 0 });

  return {
    r: Math.round(avg.r / corners.length),
    g: Math.round(avg.g / corners.length),
    b: Math.round(avg.b / corners.length),
    a: Math.round(avg.a / corners.length),
  };
}

function isLikelyBackgroundPixel(pixel: Rgba, background: Rgba | null): boolean {
  if (pixel.a <= 8) return true;
  if (!background) return false;

  const colorDelta = Math.max(
    Math.abs(pixel.r - background.r),
    Math.abs(pixel.g - background.g),
    Math.abs(pixel.b - background.b),
  );
  return pixel.a >= 220 && colorDelta <= 20;
}

async function normalizeUploadedPrinterImageDataUrl(src: string): Promise<string> {
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = src;
    await image.decode();

    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height) return src;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return src;

    ctx.drawImage(image, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    const pixels = imageData.data;
    const background = resolveUniformBackgroundColor(width, height, pixels);

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const pixel = readPixelRgba(pixels, width, x, y);
        if (!isLikelyBackgroundPixel(pixel, background)) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (maxX < minX || maxY < minY) return src;

    const trimmedWidth = maxX - minX + 1;
    const trimmedHeight = maxY - minY + 1;
    const pad = Math.max(2, Math.round(Math.max(trimmedWidth, trimmedHeight) * 0.04));
    const paddedMinX = Math.max(0, minX - pad);
    const paddedMinY = Math.max(0, minY - pad);
    const paddedMaxX = Math.min(width - 1, maxX + pad);
    const paddedMaxY = Math.min(height - 1, maxY + pad);
    const paddedWidth = paddedMaxX - paddedMinX + 1;
    const paddedHeight = paddedMaxY - paddedMinY + 1;

    if (paddedWidth >= width * 0.99 && paddedHeight >= height * 0.99) return src;

    const trimmedCanvas = document.createElement('canvas');
    trimmedCanvas.width = paddedWidth;
    trimmedCanvas.height = paddedHeight;
    const trimmedCtx = trimmedCanvas.getContext('2d');
    if (!trimmedCtx) return src;

    trimmedCtx.drawImage(
      canvas,
      paddedMinX,
      paddedMinY,
      paddedWidth,
      paddedHeight,
      0,
      0,
      paddedWidth,
      paddedHeight,
    );

    return trimmedCanvas.toDataURL('image/png');
  } catch {
    return src;
  }
}

function AutoTrimmedImage({ src, alt, className }: AutoTrimmedImageProps) {
  const [displaySrc, setDisplaySrc] = React.useState(src);
  const [isLoading, setIsLoading] = React.useState(true);

  const sourceCandidates = React.useMemo(() => {
    const trimmed = src.trim();
    const candidates = [trimmed];

    if (trimmed.startsWith('/api/profile-assets/')) {
      candidates.push(`/${trimmed.slice('/api/profile-assets/'.length)}`);
    } else if (trimmed.startsWith('/plugins/')) {
      candidates.push(`/api/profile-assets/${trimmed.slice('/'.length)}`);
    }

    return Array.from(new Set(candidates.filter((candidate) => candidate.length > 0)));
  }, [src]);

  React.useEffect(() => {
    let cancelled = false;

    const process = async () => {
      hydrateTrimmedImageCacheFromStorage();

      for (const candidate of sourceCandidates) {
        const cached = trimmedImageMemoryCache.get(candidate) ?? trimmedImageMemoryCache.get(src);
        if (cached) {
          if (!cancelled) {
            setDisplaySrc(cached);
            setIsLoading(false);
          }
          return;
        }

        if (!cancelled) {
          setDisplaySrc(candidate);
          setIsLoading(true);
        }

        try {
          const image = new Image();
          image.decoding = 'async';
          image.src = candidate;
          await image.decode();

          const width = image.naturalWidth;
          const height = image.naturalHeight;
          if (!width || !height) {
            cacheTrimmedImage(src, candidate);
            cacheTrimmedImage(candidate, candidate);
            if (!cancelled) {
              setDisplaySrc(candidate);
              setIsLoading(false);
            }
            return;
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            cacheTrimmedImage(src, candidate);
            cacheTrimmedImage(candidate, candidate);
            if (!cancelled) {
              setDisplaySrc(candidate);
              setIsLoading(false);
            }
            return;
          }

          ctx.drawImage(image, 0, 0);
          const imageData = ctx.getImageData(0, 0, width, height);
          const pixels = imageData.data;
          const background = resolveUniformBackgroundColor(width, height, pixels);

          let minX = width;
          let minY = height;
          let maxX = -1;
          let maxY = -1;

          for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
              const pixel = readPixelRgba(pixels, width, x, y);
              if (!isLikelyBackgroundPixel(pixel, background)) {
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
              }
            }
          }

          if (maxX < minX || maxY < minY) {
            cacheTrimmedImage(src, candidate);
            cacheTrimmedImage(candidate, candidate);
            if (!cancelled) {
              setDisplaySrc(candidate);
              setIsLoading(false);
            }
            return;
          }

          const trimmedWidth = maxX - minX + 1;
          const trimmedHeight = maxY - minY + 1;

          const pad = Math.max(2, Math.round(Math.max(trimmedWidth, trimmedHeight) * 0.04));
          const paddedMinX = Math.max(0, minX - pad);
          const paddedMinY = Math.max(0, minY - pad);
          const paddedMaxX = Math.min(width - 1, maxX + pad);
          const paddedMaxY = Math.min(height - 1, maxY + pad);
          const paddedWidth = paddedMaxX - paddedMinX + 1;
          const paddedHeight = paddedMaxY - paddedMinY + 1;

          if (
            paddedWidth >= width * 0.99
            && paddedHeight >= height * 0.99
          ) {
            cacheTrimmedImage(src, candidate);
            cacheTrimmedImage(candidate, candidate);
            if (!cancelled) {
              setDisplaySrc(candidate);
              setIsLoading(false);
            }
            return;
          }

          const trimmedCanvas = document.createElement('canvas');
          trimmedCanvas.width = paddedWidth;
          trimmedCanvas.height = paddedHeight;
          const trimmedCtx = trimmedCanvas.getContext('2d');
          if (!trimmedCtx) {
            cacheTrimmedImage(src, candidate);
            cacheTrimmedImage(candidate, candidate);
            if (!cancelled) {
              setDisplaySrc(candidate);
              setIsLoading(false);
            }
            return;
          }

          trimmedCtx.drawImage(
            canvas,
            paddedMinX,
            paddedMinY,
            paddedWidth,
            paddedHeight,
            0,
            0,
            paddedWidth,
            paddedHeight,
          );

          const next = trimmedCanvas.toDataURL('image/png');
          cacheTrimmedImage(src, next);
          cacheTrimmedImage(candidate, next);
          if (!cancelled) {
            setDisplaySrc(next);
            setIsLoading(false);
          }
          return;
        } catch {
          continue;
        }
      }

      cacheTrimmedImage(src, src);
      if (!cancelled) {
        setDisplaySrc(src);
        setIsLoading(false);
      }
    };

    void process();

    return () => {
      cancelled = true;
    };
  }, [sourceCandidates, src]);

  return (
    <div className="relative h-full w-full min-h-0 overflow-hidden">
      {isLoading && (
        <div className="absolute inset-0 z-[1] flex items-center justify-center" style={{ background: 'color-mix(in srgb, #151923, transparent 32%)' }}>
          <Spinner size="md" style={{ color: 'var(--accent-secondary)' }} />
        </div>
      )}
      <img
        src={displaySrc}
        alt={alt}
        className={`absolute inset-0 ${className ?? ''} transition-opacity duration-150 opacity-100`}
      />
    </div>
  );
}
