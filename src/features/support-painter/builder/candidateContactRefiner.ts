import * as THREE from 'three';
import type { SupportSettings } from '@/supports/Settings/types';
import type { TrunkBuildInput } from '@/supports/SupportTypes/Trunk/trunkBuilder';
import type { Vec3 } from '@/supports/types';
import type { SDFCache } from '@/supports/PlacementLogic/Pathfinding/SDFCache';
import { getOrCreateSDFCache } from '@/supports/PlacementLogic/Pathfinding/SDFCachePool';
import {
  synthesizePlacementNormal,
  type PlacementNormalSynthesisOptions,
} from '@/supports/PlacementLogic/PlacementNormalSynthesis';
import { isSurfaceContactValid } from '@/supports/PlacementLogic/contactConeInvariant';
import { closestSurfaceNormal } from '@/supports/autoSupport/closestSurfaceNormal';
import { generateDiskCoveringPerturbations } from '@/supports/autoSupport/contactPerturbation';
import { applyContactTipCap } from '@/supports/autoSupport/contactTipCap';
import { applySizingOverridesToSettings } from '@/supports/autoSupport/parameterSizing';
import { isSupportBlockedContact } from '@/supports/autoSupport/supportBlockers';
import type { CandidatePoint } from '@/supports/autoSupport/types';
import { resolvePainterGeometry, resolvePainterSourceMesh } from '../core/geometryUtils';
import type { SlotPipelineConfig, SupportCandidate } from '../core/types';
import { resolveSlotAndStageSettings } from './presetMapping';

export interface RefinedCandidateContact {
  tipPos: Vec3;
  tipNormal: Vec3;
  presetId: string | null;
  overrides?: TrunkBuildInput['overrides'];
  effectiveSettings: SupportSettings;
  tipCapped: boolean;
}

export interface PerturbedCandidateContact {
  tipPos: Vec3;
  tipNormal: Vec3;
  offsetMm: number;
}

type ClosestPointTarget = {
  point: THREE.Vector3;
  distance: number;
  faceIndex: number;
};

type BvhLike = {
  closestPointToPoint: (
    point: THREE.Vector3,
    target: ClosestPointTarget,
    minThreshold?: number,
    maxThreshold?: number,
  ) => ClosestPointTarget | null;
};

const AZIMUTHS_8: ReadonlyArray<readonly [number, number]> = Array.from({ length: 8 }, (_, i) => {
  const angle = (i * Math.PI) / 4;
  return [Math.cos(angle), Math.sin(angle)] as const;
});

const _invMatrix = new THREE.Matrix4();
const _normMatrix = new THREE.Matrix3();
const _localProbe = new THREE.Vector3();
const _worldProbe = new THREE.Vector3();
const _normalVec = new THREE.Vector3();
const _refAxis = new THREE.Vector3();
const _tangent1 = new THREE.Vector3();
const _tangent2 = new THREE.Vector3();
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _triNorm = new THREE.Vector3();

function getMeshBvh(mesh: THREE.Mesh): BvhLike | undefined {
  return (resolvePainterGeometry(mesh) as (THREE.BufferGeometry & { boundsTree?: BvhLike }) | undefined)?.boundsTree;
}

/**
 * Returns the cached SDF for `mesh` if its geometry has an initialized BVH,
 * otherwise `null` (so unit tests with bare geometries degrade gracefully).
 */
export function tryGetMeshSDFCache(mesh: THREE.Mesh): SDFCache | null {
  const sourceMesh = resolvePainterSourceMesh(mesh);
  if (!getMeshBvh(sourceMesh)) return null;
  const sdf = getOrCreateSDFCache(sourceMesh);
  sdf.refreshMatrix();
  return sdf;
}

function normalizeOrDown(v: { x: number; y: number; z: number }): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (!(len > 1e-8) || !Number.isFinite(len)) return { x: 0, y: 0, z: -1 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function isTooCloseToPlacedTips(
  pos: Vec3,
  placedTips: readonly Vec3[],
  minSpacingMm: number,
): boolean {
  const minSq = minSpacingMm * minSpacingMm;
  for (let i = 0; i < placedTips.length; i++) {
    const p = placedTips[i];
    const dx = pos.x - p.x;
    const dy = pos.y - p.y;
    const dz = pos.z - p.z;
    if (dx * dx + dy * dy + dz * dz < minSq) return true;
  }
  return false;
}

/**
 * Refines a pipeline `SupportCandidate` before physical manual building:
 * - Resolves per-slot/stage `effectiveSettings` & `overrides` (without mutating `getSettings()`).
 * - Refines surface normal via `closestSurfaceNormal` / `synthesizePlacementNormal` when BVH exists.
 * - Applies `applyContactTipCap` on narrow ribs/teeth when SDF is available.
 */
export function refineCandidateContact(
  candidate: SupportCandidate,
  modelId: string,
  mesh: THREE.Mesh,
  sdf: SDFCache | null,
  slotConfig?: SlotPipelineConfig,
): RefinedCandidateContact {
  const resolved = resolveSlotAndStageSettings(modelId, candidate.slotId, candidate.presetId, slotConfig);
  let overrides = resolved.overrides ? { ...resolved.overrides } : undefined;
  let effectiveSettings = resolved.effectiveSettings;

  const tipPos: Vec3 = {
    x: candidate.position.x,
    y: candidate.position.y,
    z: candidate.position.z,
  };
  const fallbackNormal = normalizeOrDown(candidate.normal);
  let tipNormal: Vec3 = fallbackNormal;

  const sourceMesh = resolvePainterSourceMesh(mesh);
  if (getMeshBvh(sourceMesh)) {
    const synthesisOptions: PlacementNormalSynthesisOptions = {
      mode: 'bisector',
      contactRadiusMm: Math.max(0.15, effectiveSettings.tip.contactDiameterMm * 0.5),
    };
    const closest = closestSurfaceNormal(sourceMesh, candidate.position, synthesisOptions);
    if (closest && Number.isFinite(closest.x) && Number.isFinite(closest.y) && Number.isFinite(closest.z)) {
      const dot = closest.x * fallbackNormal.x + closest.y * fallbackNormal.y + closest.z * fallbackNormal.z;
      if (dot >= 0.15) {
        tipNormal = normalizeOrDown(closest);
      } else {
        const synth = synthesizePlacementNormal(sourceMesh, tipPos, fallbackNormal, synthesisOptions);
        if (synth.normal.lengthSq() > 1e-8) {
          tipNormal = normalizeOrDown(synth.normal);
        }
      }
    }
  }

  let tipCapped = false;
  if (sdf) {
    const initialTipDia = overrides?.tipContactDiameterMm ?? effectiveSettings.tip.contactDiameterMm;
    const probeCandidate: CandidatePoint = {
      id: candidate.id,
      tipPos,
      tipNormal,
      modelId,
      source: candidate.stage === 'minima' ? 'minima' : 'overhang',
      islandAreaMm2: 0,
      zHeight: tipPos.z,
      priority: candidate.priority,
      tipDiameterMm: initialTipDia,
    };
    applyContactTipCap(probeCandidate, sdf);
    if (
      probeCandidate.tipDiameterMm !== undefined &&
      Number.isFinite(probeCandidate.tipDiameterMm) &&
      probeCandidate.tipDiameterMm < initialTipDia - 1e-4
    ) {
      overrides = {
        ...(overrides ?? {}),
        tipContactDiameterMm: probeCandidate.tipDiameterMm,
      };
      effectiveSettings = applySizingOverridesToSettings(effectiveSettings, {
        tipContactDiameterMm: probeCandidate.tipDiameterMm,
      });
      tipCapped = true;
    }
  }

  return {
    tipPos,
    tipNormal,
    presetId: resolved.presetId,
    overrides,
    effectiveSettings,
    tipCapped,
  };
}

/**
 * Generates bounded, surface-validated perturbation contacts to rescue a
 * candidate that grazed a ledge or obstacle before cavity-bridge fallback.
 *
 * Combines `generateDiskCoveringPerturbations` with bounded 8-azimuth tangent
 * ring probes (`0.15 mm .. min(1.2 mm, 0.35 * spacingMm)`) validated via
 * `isSurfaceContactValid`.
 */
export function tryPerturbFailedCandidate(
  candidate: SupportCandidate,
  mesh: THREE.Mesh,
  sdf: SDFCache | null,
  effectiveSettings: SupportSettings,
  placedTips: readonly Vec3[],
  modelId?: string,
): PerturbedCandidateContact[] {
  const originPos: Vec3 = {
    x: candidate.position.x,
    y: candidate.position.y,
    z: candidate.position.z,
  };
  const tipDiaMm = effectiveSettings.tip.contactDiameterMm;
  const maxRadiusMm = Math.min(1.2, Math.max(0.25, 0.35 * Math.max(0.5, candidate.spacingMm)));
  const minTipSpacingMm = Math.max(0.35, 0.75 * tipDiaMm);
  const synthesisOptions: PlacementNormalSynthesisOptions = {
    mode: 'bisector',
    contactRadiusMm: Math.max(0.15, tipDiaMm * 0.5),
  };

  const sourceMesh = resolvePainterSourceMesh(mesh);
  const results: Array<PerturbedCandidateContact & { score: number }> = [];
  const acceptCandidate = (pos: Vec3, normal: Vec3, offsetMm: number, score: number): void => {
    if (offsetMm > maxRadiusMm + 1e-4) return;
    if (normal.z >= -0.05) return;
    if (isTooCloseToPlacedTips(pos, placedTips, minTipSpacingMm)) return;
    if (modelId && isSupportBlockedContact(modelId, sourceMesh, pos.x, pos.y, pos.z)) return;
    for (let i = 0; i < results.length; i++) {
      const r = results[i].tipPos;
      if (Math.hypot(pos.x - r.x, pos.y - r.y, pos.z - r.z) < 0.08) return;
    }
    results.push({ tipPos: pos, tipNormal: normal, offsetMm, score });
  };

  const bvh = getMeshBvh(sourceMesh);
  if (bvh) {
    const diskPerturbations = generateDiskCoveringPerturbations({
      originPos,
      tipDiameterMm: tipDiaMm,
      mesh: sourceMesh,
      synthesisOptions,
      maxCandidates: 6,
      extendedSearch: maxRadiusMm > 0.5,
    });
    for (let i = 0; i < diskPerturbations.length; i++) {
      const p = diskPerturbations[i];
      acceptCandidate(p.pos, normalizeOrDown(p.synthNormal), p.offsetMm, p.score);
    }
  }

  // Supplement with bounded 8-azimuth tangent ring probes validated by SDF surface contact.
  const sourceGeom = resolvePainterGeometry(sourceMesh);
  if (results.length < 4 && bvh && sdf && sourceGeom) {
    sourceMesh.updateMatrixWorld(false);
    const mw = sourceMesh.matrixWorld;
    _invMatrix.copy(mw).invert();
    _normMatrix.getNormalMatrix(mw);

    const baseNorm = normalizeOrDown(candidate.normal);
    _normalVec.set(baseNorm.x, baseNorm.y, baseNorm.z);
    _refAxis.set(0, 0, 1);
    if (Math.abs(_normalVec.z) > 0.9) _refAxis.set(1, 0, 0);
    _tangent1.crossVectors(_normalVec, _refAxis).normalize();
    _tangent2.crossVectors(_normalVec, _tangent1).normalize();

    const posAttr = sourceGeom.getAttribute('position');
    const idxAttr = sourceGeom.getIndex();
    const rings = maxRadiusMm <= 0.3
      ? [0.15, maxRadiusMm]
      : [0.15, Math.min(maxRadiusMm * 0.55, 0.6), maxRadiusMm];
    const target: ClosestPointTarget = {
      point: new THREE.Vector3(),
      distance: Infinity,
      faceIndex: -1,
    };

    for (let rIdx = 0; rIdx < rings.length; rIdx++) {
      const radius = rings[rIdx];
      for (let aIdx = 0; aIdx < AZIMUTHS_8.length; aIdx++) {
        const [ca, sa] = AZIMUTHS_8[aIdx];
        _worldProbe.set(
          originPos.x + (_tangent1.x * ca + _tangent2.x * sa) * radius,
          originPos.y + (_tangent1.y * ca + _tangent2.y * sa) * radius,
          originPos.z + (_tangent1.z * ca + _tangent2.z * sa) * radius,
        );
        _localProbe.copy(_worldProbe).applyMatrix4(_invMatrix);

        target.distance = Infinity;
        target.faceIndex = -1;
        if (!bvh.closestPointToPoint(_localProbe, target) || target.faceIndex < 0) continue;

        const fi = target.faceIndex;
        const i0 = idxAttr ? idxAttr.getX(fi * 3) : fi * 3;
        const i1 = idxAttr ? idxAttr.getX(fi * 3 + 1) : fi * 3 + 1;
        const i2 = idxAttr ? idxAttr.getX(fi * 3 + 2) : fi * 3 + 2;
        if (!posAttr || i2 >= posAttr.count) continue;

        _vA.fromBufferAttribute(posAttr, i0);
        _vB.fromBufferAttribute(posAttr, i1);
        _vC.fromBufferAttribute(posAttr, i2);
        _e1.subVectors(_vB, _vA);
        _e2.subVectors(_vC, _vA);
        _triNorm.crossVectors(_e1, _e2);
        if (_triNorm.lengthSq() <= 1e-14) continue;
        _triNorm.normalize().applyMatrix3(_normMatrix).normalize();

        _worldProbe.copy(target.point).applyMatrix4(mw);
        const pos: Vec3 = { x: _worldProbe.x, y: _worldProbe.y, z: _worldProbe.z };
        const rawNorm: Vec3 = { x: _triNorm.x, y: _triNorm.y, z: _triNorm.z };
        const offsetMm = Math.hypot(pos.x - originPos.x, pos.y - originPos.y, pos.z - originPos.z);
        if (offsetMm > maxRadiusMm || rawNorm.z >= -0.05) continue;
        if (!isSurfaceContactValid(sdf, pos, rawNorm)) continue;

        const synth = synthesizePlacementNormal(sourceMesh, pos, rawNorm, synthesisOptions);
        const synthNorm = synth.normal.lengthSq() > 1e-8 ? normalizeOrDown(synth.normal) : rawNorm;
        const score = -synthNorm.z * 1.5 - (offsetMm / Math.max(1e-6, maxRadiusMm)) * 0.6;
        acceptCandidate(pos, synthNorm, offsetMm, score);
      }
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, 8).map(({ tipPos, tipNormal, offsetMm }) => ({
    tipPos,
    tipNormal,
    offsetMm,
  }));
}
