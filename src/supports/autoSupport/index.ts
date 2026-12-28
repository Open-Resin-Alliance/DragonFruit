export type {
  CandidatePoint,
  AutoPlaceResult,
  AutoPlaceStatus,
  AutoPlaceAnalytics,
  SizingDebugInfo,
  RejectReason,
  ForestReport,
  ForestTree,
  ForestLedgerEntry,
  LeafCapRegimeSummary,
  LeafCapSplitMetrics,
} from "./types";

export {
  AUTO_SUPPORT_CONSTRAINTS,
  SIZING_BANDS,
  SIZING_BAND_CONSTRAINTS,
  MIN_CONTACT_TIP_DIAMETER_MM,
  DIAGNOSTIC_AUTO_SUPPORT_KEYS,
  createDefaultAutoSupportSettings,
  createDefaultAutoSupportBracingSettings,
  normalizeAutoSupportSettings,
  normalizeAutoSupportBracingSettings,
  normalizeSizingBand,
  normalizeStructureStyle,
  AUTO_SUPPORT_CATEGORY_CONSTRAINTS,
  AUTO_SUPPORT_SIZING_CATEGORIES,
  settingsForSizingCategory,
  toAutoBracingSettings,
  applyAutoSupportSettingsPatch,
  migrateLegacySizingPreset,
  resolveEffectiveAutoNormalSynthesis,
} from "./settings";
export type {
  AutoSupportSettings,
  AutoSupportBracingSettings,
  AutoSupportStructureStyle,
  AutoSupportDiagnosticKey,
  NumericConstraint,
  NumericAutoSupportSettingKey,
  SizingBand,
  SizingBandFieldKey,
  SizingPreset,
  AutoSupportSizingCategory,
  AutoSupportCategoryPreset,
} from "./settings";

export {
  generateCandidates,
  deduplicateCandidates,
  candidateFromIsland,
  candidatesFromIsland,
} from "./candidateGeneration";

export {
  sizeParameters,
  sizingBandFromSupportSettings,
  activeSizingBandForCandidate,
  sizingCategoryForCandidate,
} from "./parameterSizing";
export type { SizeOverrides } from "./parameterSizing";

export { runAutoPlace, commitAutoPlacePlan, forestReportToText, syncContactConeDiameters } from "./autoPlace";
export { runAutoPlaceInWorker } from "./autoPlaceWorkerClient";
export { setModelMesh, getModelMesh, subscribeModelMesh } from "./meshStore";
export { extractRepresentativeLayers } from "./tractionOptimization";
export type { RepresentativeLayer, RepresentativeLayerProfile } from "./tractionOptimization";
export type { LayerAreaSample, LayerGrowth, LayerGrowthGrid } from "./tractionOptimization";
export {
  planStressActions,
  DEFAULT_MEMBER_TARGET_PCT,
  DEFAULT_ROCKING_LIMIT_MM,
  DEFAULT_TRUNK_BRACE_PCT,
  type StressAction,
  type StressActionOptions,
} from "./stressActions";
export {
  buildSupportGraph,
  solveSupportFrameStress,
  reinforceOverloadedFrameMembers,
  computePeelLayerSamples,
  type PeelLayerSample,
  type ReinforceFrameMembersResult,
  type SupportFrameStressReport,
  type FrameStressHotspot,
  type LayerPeelPoint,
  type StressSegment,
  type StressTipPoint,
} from "./supportGraphStress";
export {
  getFrameStressSnapshot,
  subscribeFrameStress,
  setModelFrameStress,
  setModelPrintability,
  setModelAnalysisReports,
  hasPairedPrintability,
  setModelToppleRisk,
  clearModelToppleRisk,
  setModelSliceVerification,
  clearModelSliceVerification,
  isSliceVerifiedClosedForCollections,
  clearModelFrameStress,
  clearModelPrintability,
  getStressOverlayEnabled,
  setStressOverlayEnabled,
  getHoveredStressLayerZ,
  setHoveredStressLayerZ,
  subscribeHoveredStressLayerZ,
  getCachedRepresentativeLayers,
  type FrameStressStoreSnapshot,
  type SliceVerificationSnapshot,
} from "./frameStressState";
export {
  NOMINAL_PEEL_REFERENCE_AREA_MM2,
  peelTractionFactorForArea,
  peelPressureFromPullOff,
  greenModulusFromCantilever,
  greenUtsFromContactPullOff,
  roundBarInertiaMm4,
  type CantileverDeflectionMeasurement,
  type ContactPullOffMeasurement,
  type PullOffMeasurement,
} from "./greenMaterialCalibration";
export {
  evaluateToppleRisk,
  classifyToppleRisk,
  toppleRiskNeedsCoverage,
  ROCKING_THRESHOLD_MM,
  TOPPLE_ADHESION_THRESHOLD_MPA,
  type ToppleEdge,
  type ToppleOutcome,
  type ToppleRiskInput,
  type ToppleRiskReport,
} from "./toppleRisk";
export {
  evaluatePrintability,
  coverageCheckStatus,
  isResidualVoxelIsland,
  effectiveResidualVoxelAreaMm2,
  summarizeUnsupportedIslands,
  LARGE_RESIDUAL_VOXEL_ISLAND_MM2,
  MIN_MATERIAL_UNCOVERED_MM2,
  type CoverageCheckStatus,
  type SummarizeUnsupportedIslandsOptions,
  type UnsupportedIslandBreakdown,
  MAX_FREE_SPAN_MM,
  HIGH_LEVERAGE_SPAN_MM,
  type PeelOverlay,
  type PrintabilityInput,
  type PrintabilityRegion,
  type PrintabilityReport,
  type PrintabilitySeverity,
  type PrintabilityVerdict,
} from "./printability";
export {
  FLOATING_Z_THRESHOLD_MM,
  UTILIZATION_WARN_THRESHOLD_PCT,
  summarizeSupportStress,
  supportStressReportToText,
  type SupportStressPrimaryIssue,
  type SupportStressReportInput,
  type SupportStressStatusLevel,
  type SupportStressSummary,
} from "./supportStressReport";
