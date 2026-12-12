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
import { processInfill } from './InfillProcessor';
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

interface ResolvedSlotWork {
  slotId: ColorSlotIndex;
  config: SlotPipelineConfig;
  faceIds: number[];
  primaryRegionId?: string;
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
  work: ResolvedSlotWork,
  input: PipelineExecutionInput,
  zMin: number,
  zMax: number,
  seed: number,
): SupportCandidate[] {
  const common = {
    geometry: input.worldGeometry,
    triangleIds: work.faceIds,
    transferCurve: op.transferCurve,
    zMin,
    zMax,
    baseSpacingMm: op.transferCurve.baseSpacingMm,
    slotId: work.slotId,
    regionId: work.primaryRegionId,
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
        placementMode: op.placementMode ?? 'boundary',
        insetDistanceMm: op.insetDistanceMm ?? 0,
        wrapFraction: op.wrapFraction ?? 1.0,
        ridgeAngleThresholdDeg: op.ridgeAngleThresholdDeg ?? 20.0,
        inflectionSensitivity: op.inflectionSensitivity ?? 0.5,
      });
    case 'infill':
      return processInfill({
        ...common,
        pattern: op.infillPattern ?? 'poisson',
        insetMarginMm: op.insetMarginMm ?? 0,
        minOverhangNormalZ: op.minOverhangNormalZ,
        seed,
      });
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

  // Assemble per-slot triangle indices from either regionFaceIndices+regions or slotFaceIndices.
  const facesBySlot = new Map<ColorSlotIndex, Set<number>>();
  const primaryRegionBySlot = new Map<ColorSlotIndex, string>();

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
      if (faces && faces.length > 0) addSlotFaces(region.slotId, faces, region.id);
    }
  }

  if (input.slotFaceIndices) {
    input.slotFaceIndices.forEach((faces, slotId) => {
      if (faces.length > 0) addSlotFaces(slotId, faces);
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
    enforcerSlots.push({
      slotId,
      config: cfg,
      faceIds: Array.from(faceSet),
      primaryRegionId: primaryRegionBySlot.get(slotId),
    });
  });
  enforcerSlots.sort((a, b) => a.slotId - b.slotId);

  const acceptedCandidates: SupportCandidate[] = [];
  const suppressedCandidates: RejectedCandidate[] = [];
  const blockedCandidates: RejectedCandidate[] = [];
  const stageMetrics: StageExecutionMetric[] = [];

  // 3. Execute each slot's ordered operations array directly (multiple cards per type supported).
  for (let sIdx = 0; sIdx < enforcerSlots.length; sIdx++) {
    const work = enforcerSlots[sIdx];
    const ops = work.config.operations;

    for (let opIdx = 0; opIdx < ops.length; opIdx++) {
      const op = ops[opIdx];
      if (!op.enabled) continue;

      const stageStart = performance.now();
      const rawCandidates = runModifierOperation(
        op,
        work,
        input,
        zMin,
        zMax,
        seed + work.slotId * 131 + opIdx * 17,
      );

      let acceptedCount = 0;
      let suppressedCount = 0;
      let blockedCount = 0;

      for (let c = 0; c < rawCandidates.length; c++) {
        const cand = rawCandidates[c];
        const res = suppressionIndex.tryInsert(cand, op.suppression);
        if (res.accepted) {
          acceptedCandidates.push(cand);
          acceptedCount++;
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

      stageMetrics.push({
        stageId: op.id,
        type: op.type,
        slotId: work.slotId,
        generatedCount: rawCandidates.length,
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

export class PipelineExecutor {
  public execute(input: PipelineExecutionInput): PipelineExecutionResult {
    return executePipeline(input);
  }
}
