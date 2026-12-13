import * as THREE from 'three';
import {
  captureGeometryTopologyStamp,
  matchesGeometryTopologyStamp,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';
import type { BrushSettings, SmartFillMode } from '../core/types';
import { getOrScheduleMacroNormals, type ClientAdjacencyMap } from './meshAdjacency';
import {
  walkSmartFillWithMeta,
  type RidgeConvexity,
  type SmartFillFloodResult,
  type SmartFillOptions,
} from './smartFillFlood';

export const DEFAULT_HOVER_MAX_DURATION_MS = 4.0;
export const DEFAULT_HOVER_MAX_FACES = 25_000;

export type SmartFillFloodRunner = (
  map: ClientAdjacencyMap,
  seed: number,
  options: SmartFillOptions,
) => SmartFillFloodResult;

export interface SmartFillHoverCacheConfig {
  maxDurationMs?: number;
  maxFaces?: number;
  floodRunner?: SmartFillFloodRunner;
}

export interface SmartFillHoverQuery {
  geometryUuid: string;
  geometry?: THREE.BufferGeometry;
  topologyStamp?: GeometryTopologyStamp | null;
  map: ClientAdjacencyMap;
  hitFace: number;
  brush: Pick<
    BrushSettings,
    | 'smartFillMode'
    | 'dihedralAngleDeg'
    | 'overhangOnly'
    | 'overhangAngleDeg'
    | 'ridgeAngleDeg'
    | 'ridgeConvexity'
    | 'infillSlivers'
    | 'infillHoles'
    | 'useMacroNormals'
  >;
  matrixWorld?: THREE.Matrix4;
  normalsOverride?: Float32Array;
}

export interface SmartFillHoverQueryResult {
  faces: number[];
  cacheHit: boolean;
  truncated: boolean;
}

interface CachedHoverEntry {
  geometryUuid: string;
  topologyStamp: GeometryTopologyStamp | null;
  mapRef: ClientAdjacencyMap;
  mode: SmartFillMode;
  dihedralAngleDeg: number;
  overhangOnly: boolean;
  overhangAngleDeg: number;
  ridgeAngleDeg: number;
  ridgeConvexity: RidgeConvexity;
  infillSlivers: boolean;
  infillHoles: boolean;
  useMacroNormals: boolean;
  normalsRef: Float32Array;
  matrixElements: Float64Array | null;
  faces: number[];
  coreStamp: Uint32Array;
  coreGen: number;
  truncated: boolean;
  seedNormal: [number, number, number];
  seedPlaneDist: number;
  maxSeedDevRad: number;
}

function matricesEqual(a: Float64Array | null, b?: THREE.Matrix4): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const el = b.elements;
  for (let i = 0; i < 16; i++) if (a[i] !== el[i]) return false;
  return true;
}

/**
 * O(1) core-stamp equivalence cache for SmartFill hover previews with a strict hover budget
 * (`4.0 ms` / `25,000` faces by default) so hovering over dense meshes never stalls rAF.
 */
export class SmartFillHoverCache {
  private readonly maxDurationMs: number;
  private readonly maxFaces: number;
  private readonly floodRunner: SmartFillFloodRunner;
  private entry: CachedHoverEntry | null = null;

  constructor(config: SmartFillHoverCacheConfig = {}) {
    this.maxDurationMs = config.maxDurationMs ?? DEFAULT_HOVER_MAX_DURATION_MS;
    this.maxFaces = config.maxFaces ?? DEFAULT_HOVER_MAX_FACES;
    this.floodRunner = config.floodRunner ?? walkSmartFillWithMeta;
  }

  public clear(): void {
    this.entry = null;
  }

  public invalidate(): void {
    this.clear();
  }

  public query(q: SmartFillHoverQuery): SmartFillHoverQueryResult {
    const { geometryUuid, geometry, topologyStamp, map, hitFace, brush, matrixWorld } = q;
    if (hitFace < 0 || hitFace >= map.faceCount) {
      return { faces: [], cacheHit: false, truncated: false };
    }

    if (this.entry) {
      const stampValid =
        geometry !== undefined
          ? matchesGeometryTopologyStamp(this.entry.topologyStamp, geometry)
          : topologyStamp !== undefined
            ? Boolean(
                this.entry.topologyStamp &&
                topologyStamp &&
                this.entry.topologyStamp.geometry === topologyStamp.geometry &&
                this.entry.topologyStamp.posArray === topologyStamp.posArray &&
                this.entry.topologyStamp.posVersion === topologyStamp.posVersion &&
                this.entry.topologyStamp.idxArray === topologyStamp.idxArray &&
                this.entry.topologyStamp.idxVersion === topologyStamp.idxVersion &&
                this.entry.topologyStamp.boundsTree === topologyStamp.boundsTree,
              )
            : this.entry.topologyStamp === null;
      if (this.entry.geometryUuid !== geometryUuid || this.entry.mapRef !== map || !stampValid) {
        this.clear();
      }
    }

    const mode = brush.smartFillMode;
    const dihedralAngleDeg = brush.dihedralAngleDeg;
    const overhangOnly = brush.overhangOnly;
    const overhangAngleDeg = brush.overhangAngleDeg;
    const ridgeAngleDeg = brush.ridgeAngleDeg ?? 30;
    const ridgeConvexity: RidgeConvexity = brush.ridgeConvexity ?? 'convex';
    const infillSlivers = brush.infillSlivers;
    const infillHoles = brush.infillHoles;
    const useMacroNormals = Boolean(brush.useMacroNormals);

    let normalsRef: Float32Array;
    let provisionalNormals = false;
    if (q.normalsOverride) {
      normalsRef = q.normalsOverride;
    } else if (useMacroNormals) {
      const scheduled = getOrScheduleMacroNormals(map);
      normalsRef = scheduled.normals;
      provisionalNormals = !scheduled.isReady;
    } else {
      normalsRef = map.flatNormals;
    }

    const cached = this.entry;
    if (
      cached &&
      !cached.truncated &&
      cached.geometryUuid === geometryUuid &&
      cached.mode === mode &&
      cached.dihedralAngleDeg === dihedralAngleDeg &&
      cached.overhangOnly === overhangOnly &&
      cached.overhangAngleDeg === overhangAngleDeg &&
      cached.ridgeAngleDeg === ridgeAngleDeg &&
      cached.ridgeConvexity === ridgeConvexity &&
      cached.infillSlivers === infillSlivers &&
      cached.infillHoles === infillHoles &&
      cached.useMacroNormals === useMacroNormals &&
      cached.normalsRef === normalsRef &&
      (!overhangOnly || matricesEqual(cached.matrixElements, matrixWorld)) &&
      hitFace < cached.coreStamp.length &&
      cached.coreStamp[hitFace] === cached.coreGen &&
      this.isSeedEquivalent(cached, map, normalsRef, hitFace)
    ) {
      return { faces: cached.faces, cacheHit: true, truncated: provisionalNormals };
    }

    const result = this.floodRunner(map, hitFace, {
      mode,
      dihedralAngleDeg,
      overhangOnly,
      overhangAngleDeg,
      matrixWorld,
      ridgeAngleDeg,
      ridgeConvexity,
      infillSlivers,
      infillHoles,
      useMacroNormals,
      normalsOverride: normalsRef,
      maxFaces: this.maxFaces,
      maxDurationMs: this.maxDurationMs,
    });

    const matrixElements = overhangOnly && matrixWorld ? Float64Array.from(matrixWorld.elements) : null;
    const entryStamp = topologyStamp ?? (geometry ? captureGeometryTopologyStamp(geometry) : null);
    this.entry = {
      geometryUuid,
      topologyStamp: entryStamp,
      mapRef: map,
      mode,
      dihedralAngleDeg,
      overhangOnly,
      overhangAngleDeg,
      ridgeAngleDeg,
      ridgeConvexity,
      infillSlivers,
      infillHoles,
      useMacroNormals,
      normalsRef,
      matrixElements,
      faces: result.faces,
      coreStamp: result.coreStamp,
      coreGen: result.coreGen,
      truncated: result.truncated,
      seedNormal: result.seedNormal,
      seedPlaneDist: result.seedPlaneDist,
      maxSeedDevRad: result.maxSeedDevRad,
    };

    return {
      faces: result.faces,
      cacheHit: false,
      truncated: result.truncated || provisionalNormals,
    };
  }

  private isSeedEquivalent(
    cached: CachedHoverEntry,
    map: ClientAdjacencyMap,
    normals: Float32Array,
    hitFace: number,
  ): boolean {
    if (cached.mode === 'shell' || cached.mode === 'smooth') return true;

    if (cached.mode === 'ridge') {
      // Undirected ridge crease adjacency is symmetric; directional convex/concave depends on seed orientation
      return cached.ridgeConvexity === 'both';
    }

    const b = hitFace * 3;
    const [snx, sny, snz] = cached.seedNormal;
    const dot = normals[b] * snx + normals[b + 1] * sny + normals[b + 2] * snz;

    if (cached.mode === 'coplanar') {
      if (dot < 1 - 1e-7) return false;
      const planeDist =
        map.flatCentroids[b] * snx + map.flatCentroids[b + 1] * sny + map.flatCentroids[b + 2] * snz;
      return Math.abs(planeDist - cached.seedPlaneDist) <= 1e-5;
    }

    // 'planar': exact coplanar match or within safe angular slack margin
    if (dot >= 1 - 1e-7) return true;
    const dihedralRad = cached.dihedralAngleDeg * THREE.MathUtils.DEG2RAD;
    if (cached.maxSeedDevRad >= dihedralRad) return false;
    const slackRad = Math.min(2.0 * THREE.MathUtils.DEG2RAD, 0.5 * (dihedralRad - cached.maxSeedDevRad));
    const clampedDot = dot > 1 ? 1 : dot < -1 ? -1 : dot;
    return Math.acos(clampedDot) <= slackRad;
  }
}
