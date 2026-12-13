import * as THREE from 'three';
import type {
  ColorSlotIndex,
  ModifierStageConfig,
  PaintRegion,
  PipelineExecutionResult,
  RejectedCandidate,
  SlotPipelineConfig,
  StageExecutionMetric,
  SupportCandidate,
} from '../core/types';
import { processInfill, type InfillMinimaSeed } from './InfillProcessor';
import { processMinima, type ExistingTrunkRef } from './MinimaProcessor';
import { processPerimeter } from './PerimeterProcessor';
import { SuppressionIndex } from './SuppressionIndex';
import type { FullMeshVertexTopology } from './worldRoiExtractor';

export interface PipelineExecutionInput {
  worldGeometry: THREE.BufferGeometry;
  slotConfigs: Record<ColorSlotIndex, SlotPipelineConfig> | SlotPipelineConfig[];
  regionFaceIndices?: Map<string, number[]>;
  regions?: PaintRegion[];
  slotFaceIndices?: Map<ColorSlotIndex, number[]>;
  fullMeshTopology?: FullMeshVertexTopology;
  existingTrunks?: ExistingTrunkRef[];
  zBounds?: { zMin: number; zMax: number };
  seed?: number;
}

interface ResolvedRegionUnit {
  regionId?: string;
  faceIds: number[];
}

interface ResolvedSlotWork {
  slotId: ColorSlotIndex;
  config: SlotPipelineConfig;
  regionUnits: ResolvedRegionUnit[];
  overrideKey?: string;
}

function normalizeSlotConfigMap(
  configs: Record<ColorSlotIndex, SlotPipelineConfig> | SlotPipelineConfig[],
): Map<ColorSlotIndex, SlotPipelineConfig> {
  const map = new Map<ColorSlotIndex, SlotPipelineConfig>();
  if (Array.isArray(configs)) {
    for (let i = 0; i < configs.length; i++) map.set(configs[i].slotId, configs[i]);
  } else {
    const keys = Object.keys(configs);
    for (let i = 0; i < keys.length; i++) {
      const cfg = configs[Number(keys[i]) as ColorSlotIndex];
      if (cfg) map.set(cfg.slotId, cfg);
    }
  }
  return map;
}

function computeGeometryZBounds(geometry: THREE.BufferGeometry): { zMin: number; zMax: number } {
  const pos = geometry.getAttribute('position');
  if (!pos || pos.count === 0) return { zMin: 0, zMax: 0 };
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    if (z < zMin) zMin = z;
    if (z > zMax) zMax = z;
  }
  return Number.isFinite(zMin) ? { zMin, zMax } : { zMin: 0, zMax: 0 };
}

function runModifierOperation(
  op: ModifierStageConfig,
  slotId: ColorSlotIndex,
  unit: ResolvedRegionUnit,
  input: PipelineExecutionInput,
  zMin: number,
  zMax: number,
  seed: number,
  minimaSeeds?: readonly InfillMinimaSeed[],
): SupportCandidate[] {
  const common = {
    geometry: input.worldGeometry,
    triangleIds: unit.faceIds,
    transferCurve: op.transferCurve,
    zMin,
    zMax,
    baseSpacingMm: op.transferCurve.baseSpacingMm,
    slotId,
    regionId: unit.regionId,
    stageId: op.id,
    presetId: op.presetId ?? null,
  };

  switch (op.type) {
    case 'minima':
      return processMinima({
        ...common,
        fullMeshTopology: input.fullMeshTopology,
        maxNormalZ: op.maxNormalZ ?? -0.05,
        branchConsolidation: op.branchConsolidation,
        existingTrunks: input.existingTrunks,
      });
    case 'perimeter':
      return processPerimeter({
        ...common,
        zMin: input.zBounds?.zMin,
        zMax: input.zBounds?.zMax,
        placementMode: op.placementMode ?? 'boundary',
        insetDistanceMm: op.insetDistanceMm ?? 0,
        wrapFraction: op.wrapFraction ?? 1.0,
        ridgeAngleThresholdDeg: op.ridgeAngleThresholdDeg ?? 20.0,
        inflectionSensitivity: op.inflectionSensitivity ?? 0.5,
      });
    case 'infill':
      return processInfill(
        {
          ...common,
          pattern: op.infillPattern ?? 'poisson',
          insetMarginMm: op.insetMarginMm ?? 0,
          minOverhangNormalZ: op.minOverhangNormalZ,
          seed,
          minimaSeeds,
        },
        minimaSeeds,
      );
  }
}

/**
 * Executes the ordered ROI candidate generation pipeline across all painted slots:
 * ingests Slot 0 blocker triangles into `SuppressionIndex`, executes each enforcer
 * slot's ordered `operations: ModifierStageConfig[]` in sequence, and collects
 * accepted, suppressed, blocked candidates and per-operation execution metrics.
 */
export function executePipeline(input: PipelineExecutionInput): PipelineExecutionResult {
  const pipelineStart = performance.now();
  const configMap = normalizeSlotConfigMap(input.slotConfigs);
  const { zMin, zMax } = input.zBounds ?? computeGeometryZBounds(input.worldGeometry);
  const seed = input.seed ?? 42;

  // Assemble per-slot & per-region triangle indices from regionFaceIndices+regions or legacy slotFaceIndices.
  const facesBySlot = new Map<ColorSlotIndex, Set<number>>();
  const primaryRegionBySlot = new Map<ColorSlotIndex, string>();
  const regionUnitsBySlot = new Map<ColorSlotIndex, ResolvedRegionUnit[]>();
  const overrideWorkItems: ResolvedSlotWork[] = [];
  const faceToRegionId = new Map<number, string>();

  const addSlotFaces = (slotId: ColorSlotIndex, faces: number[], regionId?: string) => {
    let bucket = facesBySlot.get(slotId);
    if (!bucket) {
      bucket = new Set<number>();
      facesBySlot.set(slotId, bucket);
    }
    for (let i = 0; i < faces.length; i++) bucket.add(faces[i]);
    if (regionId && !primaryRegionBySlot.has(slotId)) {
      primaryRegionBySlot.set(slotId, regionId);
    }
  };

  if (input.regions && input.regionFaceIndices) {
    for (let i = 0; i < input.regions.length; i++) {
      const region = input.regions[i];
      if (!region.visible) continue;
      const faces = input.regionFaceIndices.get(region.id);
      if (!faces || faces.length === 0) continue;
      for (let f = 0; f < faces.length; f++) faceToRegionId.set(faces[f], region.id);
      const baseCfg = configMap.get(region.slotId);
      if (region.stackOverride && region.slotId !== 0 && baseCfg && !baseCfg.isBlocker) {
        const ov = region.stackOverride;
        overrideWorkItems.push({
          slotId: region.slotId,
          overrideKey: region.id.slice(0, 8),
          config: {
            ...baseCfg,
            supportPresetId: ov.supportPresetId !== undefined ? ov.supportPresetId : baseCfg.supportPresetId,
            autoBrace: ov.autoBrace !== undefined ? ov.autoBrace : baseCfg.autoBrace,
            operations: ov.operations,
          },
          regionUnits: [{ regionId: region.id, faceIds: faces }],
        });
        continue;
      }
      addSlotFaces(region.slotId, faces, region.id);
      let units = regionUnitsBySlot.get(region.slotId);
      if (!units) {
        units = [];
        regionUnitsBySlot.set(region.slotId, units);
      }
      units.push({ regionId: region.id, faceIds: faces });
    }
  }

  if (input.slotFaceIndices) {
    input.slotFaceIndices.forEach((faces, slotId) => {
      if (faces.length === 0) return;
      addSlotFaces(slotId, faces);
      const existing = regionUnitsBySlot.get(slotId);
      if (!existing || existing.length === 0) {
        regionUnitsBySlot.set(slotId, [{ regionId: undefined, faceIds: faces }]);
      } else {
        const extra = faces.filter((f) => !faceToRegionId.has(f));
        if (extra.length > 0) existing.push({ regionId: undefined, faceIds: extra });
      }
    });
  }

  const suppressionIndex = new SuppressionIndex();

  // 1. Ingest Slot 0 / blocker slots into SuppressionIndex before running enforcers.
  facesBySlot.forEach((faceSet, slotId) => {
    const cfg = configMap.get(slotId);
    if (!cfg || !cfg.isBlocker) return;
    suppressionIndex.insertBlockerMesh(
      input.worldGeometry,
      faceSet,
      cfg.blockerBufferMm,
      slotId,
      primaryRegionBySlot.get(slotId),
    );
  });

  // 2. Collect ordered enforcer slots (ascending slotId).
  const enforcerSlots: ResolvedSlotWork[] = [];
  facesBySlot.forEach((faceSet, slotId) => {
    const cfg = configMap.get(slotId);
    if (!cfg || cfg.isBlocker || faceSet.size === 0) return;
    const units = regionUnitsBySlot.get(slotId);
    enforcerSlots.push({
      slotId,
      config: cfg,
      regionUnits: units && units.length > 0
        ? units
        : [{ regionId: primaryRegionBySlot.get(slotId), faceIds: Array.from(faceSet) }],
    });
  });
  for (let i = 0; i < overrideWorkItems.length; i++) enforcerSlots.push(overrideWorkItems[i]);
  enforcerSlots.sort((a, b) => (a.slotId - b.slotId) || (a.overrideKey ? 1 : 0) - (b.overrideKey ? 1 : 0));

  const acceptedCandidates: SupportCandidate[] = [];
  const suppressedCandidates: RejectedCandidate[] = [];
  const blockedCandidates: RejectedCandidate[] = [];
  const stageMetrics: StageExecutionMetric[] = [];

  // 3. Execute each slot's ordered operations per ROI unit while sharing SuppressionIndex across the slot.
  for (let sIdx = 0; sIdx < enforcerSlots.length; sIdx++) {
    const work = enforcerSlots[sIdx];
    const enabledOps = work.config.operations.filter((o) => o.enabled);
    const orderedOps = [
      ...enabledOps.filter((o) => o.type !== 'infill'),
      ...enabledOps.filter((o) => o.type === 'infill'),
    ];
    const workMinimaSeeds: InfillMinimaSeed[] = [];

    for (let opIdx = 0; opIdx < orderedOps.length; opIdx++) {
      const op = orderedOps[opIdx];

      const stageStart = performance.now();
      let stageSeq = 0;
      let generatedCount = 0;
      let acceptedCount = 0;
      let suppressedCount = 0;
      let blockedCount = 0;

      for (let regIdx = 0; regIdx < work.regionUnits.length; regIdx++) {
        const regUnit = work.regionUnits[regIdx];
        const regionMinimaSeeds = op.type === 'infill' && workMinimaSeeds.length > 0
          ? (regUnit.regionId !== undefined
              ? workMinimaSeeds.filter((s) => s.regionId === regUnit.regionId)
              : workMinimaSeeds)
          : undefined;
        const rawCandidates = runModifierOperation(
          op,
          work.slotId,
          regUnit,
          input,
          zMin,
          zMax,
          seed + work.slotId * 131 + sIdx * 53 + opIdx * 17 + regIdx * 31,
          regionMinimaSeeds,
        );
        generatedCount += rawCandidates.length;

        for (let c = 0; c < rawCandidates.length; c++) {
          const cand = rawCandidates[c];
          cand.regionId = faceToRegionId.get(cand.faceId) ?? regUnit.regionId ?? cand.regionId;
          cand.id = work.overrideKey ? `${op.id}_s${work.slotId}_${work.overrideKey}_${++stageSeq}` : `${op.id}_s${work.slotId}_${++stageSeq}`;
          const res = suppressionIndex.tryInsert(cand, op.suppression);
          if (res.accepted) {
            acceptedCandidates.push(cand);
            acceptedCount++;
            if (op.type === 'minima') {
              workMinimaSeeds.push({
                position: cand.position.clone(),
                normal: cand.normal.clone(),
                regionId: cand.regionId,
                keepOutMm: cand.spacingMm * (op.suppression.radiusMultiplier ?? 1.0),
              });
            }
          } else if (res.reason === 'culled_by_blocker') {
            blockedCandidates.push({
              candidate: cand,
              reason: 'culled_by_blocker',
              blockerFaceId: res.blockerFaceId,
              distanceMm: res.distanceMm,
            });
            blockedCount++;
          } else {
            suppressedCandidates.push({
              candidate: cand,
              reason: res.reason ?? 'suppressed_by_priority',
              suppressingCandidateId: res.suppressingCandidateId,
              distanceMm: res.distanceMm,
            });
            suppressedCount++;
          }
        }
      }

      stageMetrics.push({
        stageId: op.id,
        type: op.type,
        slotId: work.slotId,
        generatedCount,
        acceptedCount,
        suppressedCount,
        blockedCount,
        durationMs: performance.now() - stageStart,
      });
    }
  }

  return {
    acceptedCandidates,
    suppressedCandidates,
    blockedCandidates,
    stageMetrics,
    totalDurationMs: performance.now() - pipelineStart,
  };
}

/**
 * Merges a partial ROI rebuild/preview result into a previous full-model result,
 * retaining untouched valid ROIs while replacing entries for `replacedRegionIds`.
 */
export function mergePartialPipelineResult(
  prev: PipelineExecutionResult | null,
  next: PipelineExecutionResult,
  replacedRegionIds: ReadonlySet<string>,
  validRegionIds: ReadonlySet<string>,
): PipelineExecutionResult {
  if (!prev) return next;
  const keepPrev = (regionId: string | undefined): boolean =>
    Boolean(regionId && validRegionIds.has(regionId) && !replacedRegionIds.has(regionId));

  const acceptedCandidates = [
    ...prev.acceptedCandidates.filter((c) => keepPrev(c.regionId)),
    ...next.acceptedCandidates,
  ];
  const suppressedCandidates = [
    ...prev.suppressedCandidates.filter((r) => keepPrev(r.candidate.regionId)),
    ...next.suppressedCandidates,
  ];
  const blockedCandidates = [
    ...prev.blockedCandidates.filter((r) => keepPrev(r.candidate.regionId)),
    ...next.blockedCandidates,
  ];

  const metricMeta = new Map<string, StageExecutionMetric>();
  for (const m of prev.stageMetrics) {
    metricMeta.set(`${m.slotId}:${m.stageId}`, { ...m, generatedCount: 0, acceptedCount: 0, suppressedCount: 0, blockedCount: 0 });
  }
  for (const m of next.stageMetrics) {
    metricMeta.set(`${m.slotId}:${m.stageId}`, { ...m, generatedCount: 0, acceptedCount: 0, suppressedCount: 0, blockedCount: 0 });
  }
  const bump = (slotId: ColorSlotIndex, stageId: string, field: 'acceptedCount' | 'suppressedCount' | 'blockedCount') => {
    const entry = metricMeta.get(`${slotId}:${stageId}`);
    if (!entry) return;
    entry[field]++;
    entry.generatedCount++;
  };
  for (const c of acceptedCandidates) bump(c.slotId, c.stageId, 'acceptedCount');
  for (const r of suppressedCandidates) bump(r.candidate.slotId, r.candidate.stageId, 'suppressedCount');
  for (const r of blockedCandidates) bump(r.candidate.slotId, r.candidate.stageId, 'blockedCount');

  return {
    acceptedCandidates,
    suppressedCandidates,
    blockedCandidates,
    stageMetrics: Array.from(metricMeta.values()),
    totalDurationMs: next.totalDurationMs,
  };
}

export class PipelineExecutor {
  public execute(input: PipelineExecutionInput): PipelineExecutionResult {
    return executePipeline(input);
  }
}
