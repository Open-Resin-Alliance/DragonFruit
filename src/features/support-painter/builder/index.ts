export {
  getSlot0MacroTriangles,
  isPointInSlot0Blocker,
  registerPainterHostBridges,
  resolveEffectiveSupportPresetId,
  resolvePainterGuidanceAtHit,
  resolveSlotAndStageSettings,
} from './presetMapping';
export type { PainterGuidanceAtHit, ResolvedSlotStageSettings } from './presetMapping';

export {
  refineCandidateContact,
  tryGetMeshSDFCache,
  tryPerturbFailedCandidate,
} from './candidateContactRefiner';
export type { PerturbedCandidateContact, RefinedCandidateContact } from './candidateContactRefiner';

export {
  PAINTER_BUILD_HISTORY_MSG,
  buildSupportsFromPainter,
  isEffectiveRegionVisible,
  placeSingleCandidateOnDraft,
  previewSupportsFromPainter,
} from './painterSupportBuilder';
export {
  ISLAND_SUPPRESSION_DISTANCE_MM,
  SUPPORT_ISLANDS_HISTORY_MSG,
  isVirtualIslandsRegion,
  supportSelectedIslands,
} from './islandSupportBuilder';
export type {
  SupportIslandsOptions,
  SupportIslandsOutcome,
} from './islandSupportBuilder';
export type {
  PainterBuildOptions,
  PainterBuildOutcome,
  PainterPreviewOptions,
} from './painterSupportBuilder';
export {
  autoBraceRoiSupportsInDraft,
  consolidateSupportsInDraft,
  expandTargetRoisForCascadedDependents,
  purgeRoiSupportsAndRepairHostsInDraft,
} from './supportConsolidation';
export type {
  ConsolidateSupportsArgs,
  ConsolidateSupportsResult,
} from './supportConsolidation';
