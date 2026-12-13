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
  previewSupportsFromPainter,
} from './painterSupportBuilder';
export type {
  PainterBuildOptions,
  PainterBuildOutcome,
  PainterPreviewOptions,
} from './painterSupportBuilder';
