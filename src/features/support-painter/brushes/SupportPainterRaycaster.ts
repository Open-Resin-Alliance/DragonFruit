import * as THREE from 'three';
import { getSceneClip } from '@/features/slicing/sceneClipStore';
import { getTriangleCount, getTriangleVertices, mmPerMeshUnit, resolvePainterGeometry } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { createWorldSphereClassifier, MAX_TREE_DEPTH, type WorldBrushClassifier } from '../core/overlayTreeSubdivision';
import { isSmartFillBrushShape, type BrushSettings, type BrushShape, type SmartFillMode } from '../core/types';
import { getCachedClipAwareMeshHit, isLocalFaceCentroidClipped } from './clipAwareRaycast';
import { getOrBuildAdjacencyMap, type ClientAdjacencyMap } from './meshAdjacency';
import { computeGeodesicFacePath, dilateFacesByRadiusMm, walkPolygonLasso, type Point2D, type PolygonLassoOptions } from './pointPathLasso';
import { walkSmartFill } from './smartFillFlood';
import {
  buildCameraTangentFrame, collectSurfacePatchCandidates, collectWorldAabbFaces,
  computeStamp2DAabb, computeWorldBrushAabb, computeWorldCapsuleAabb,
  create2DCircleClassifier, createStamp2DClassifier, createSwept2DCapsuleClassifier,
  createSwept3DCapsuleClassifier, getCameraBasisWorld,
} from './stamp2dClassifiers';
import { paintStraightLineScreenSpace as executeStraightLineScreenSpace, type StraightLineOptions, type StraightLineStrokeStats } from './straightLineBrush';

export type { BrushSettings, BrushShape, SmartFillMode };

export interface EyedropperPickResult {
  faceIndex: number;
  regionId: string | null;
  point: THREE.Vector3;
  normal: THREE.Vector3;
}

export interface SupportPainterRaycasterCallbacks {
  onSelectRegion?: (regionId: string) => void;
  onEyedropperPick?: (pick: EyedropperPickResult) => void;
  onEnsureRegion?: (regionId: string, brushShape: BrushShape) => void;
  onSyncRegionTriangles?: (regionId: string, faceIds: Iterable<number>, mode: 'add' | 'erase') => void;
  getHoverFaceIds?: (seedFaceIndex?: number, settings?: BrushSettings, mesh?: THREE.Mesh) => number[] | undefined;
  onTreeMutated?: () => void;
}

export interface StrokeExecutionOptions {
  lockedRegionIds?: ReadonlySet<string>;
  touchedFacesOut?: Set<number>;
}

/**
 * Callback-decoupled raycaster orchestrating support-painter brushes (`circle`, `sphere`,
 * `stamp2d`, `facet`, `smartFill`, `chalkLine`, `lasso`) against an `OverlayTreeManager`.
 */
export class SupportPainterRaycaster {
  private raycaster = new THREE.Raycaster();
  public lastHoverFaceRef?: { current: number | null } | number | null;

  constructor(
    private treeManager: OverlayTreeManager,
    private callbacks?: SupportPainterRaycasterCallbacks,
  ) {}

  private computeHitBarycentric(hitPointWorld: THREE.Vector3, faceIndex: number, mesh: THREE.Mesh): [number, number, number] {
    const geom = resolvePainterGeometry(mesh);
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    if (!geom || !getTriangleVertices(geom, faceIndex, vA, vB, vC)) return [1 / 3, 1 / 3, 1 / 3];
    const invMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
    const bary = new THREE.Vector3();
    THREE.Triangle.getBarycoord(hitPointWorld.clone().applyMatrix4(invMatrix), vA, vB, vC, bary);
    if (!Number.isFinite(bary.x) || !Number.isFinite(bary.y) || !Number.isFinite(bary.z)) return [1 / 3, 1 / 3, 1 / 3];
    return [bary.x, bary.y, bary.z];
  }

  private getCachedLastHoverFace(): number | null | undefined {
    return typeof this.lastHoverFaceRef === 'object' && this.lastHoverFaceRef !== null
      ? this.lastHoverFaceRef.current
      : this.lastHoverFaceRef;
  }

  private resolveRegion(settings: Pick<BrushSettings, 'toolMode'>, regionId: string): string {
    return settings.toolMode === 'erase' ? 'erase' : regionId;
  }

  private ensureRegionIfPaint(regionId: string, shape: BrushShape): void {
    if (regionId && regionId !== 'erase') this.callbacks?.onEnsureRegion?.(regionId, shape);
  }

  private toWorldFaceNormal(localNormal: THREE.Vector3 | undefined, mesh: THREE.Mesh): THREE.Vector3 {
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
    const out = (localNormal ? localNormal.clone() : new THREE.Vector3(0, 0, 1)).applyMatrix3(normalMatrix);
    return out.lengthSq() > 1e-12 ? out.normalize() : new THREE.Vector3(0, 0, 1);
  }

  private recordTouched(faces: Iterable<number>, out?: Set<number>): void {
    if (!out) return;
    for (const f of faces) out.add(f);
  }

  private commitWorldClassifier(
    candidateFaces: number[],
    classifier: WorldBrushClassifier,
    mesh: THREE.Mesh,
    map: ClientAdjacencyMap,
    regionId: string,
    skipVersionIncrement: boolean,
    execOptions?: StrokeExecutionOptions,
  ): void {
    const geom = resolvePainterGeometry(mesh);
    if (!geom || candidateFaces.length === 0) return;
    const mutated = this.treeManager.subdivideAndPaintWorldClassifier(
      candidateFaces, classifier, geom, mesh.matrixWorld, regionId, map, MAX_TREE_DEPTH, execOptions?.lockedRegionIds,
    );
    const syncFaces = regionId === 'erase' ? candidateFaces : mutated;
    this.recordTouched(syncFaces, execOptions?.touchedFacesOut);
    if (regionId) this.callbacks?.onSyncRegionTriangles?.(regionId, syncFaces, regionId === 'erase' ? 'erase' : 'add');
    if (!skipVersionIncrement) this.callbacks?.onTreeMutated?.();
  }

  private filterClippedFacesByCentroid(faces: Iterable<number>, mesh: THREE.Mesh): number[] {
    const clip = getSceneClip();
    const list = Array.isArray(faces) ? faces : Array.from(faces);
    const geom = resolvePainterGeometry(mesh);
    if ((clip.lower === null && clip.upper === null) || !geom) return list;
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    const kept: number[] = [];
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (!getTriangleVertices(geom, f, vA, vB, vC)) continue;
      if (!isLocalFaceCentroidClipped(vA, vB, vC, mesh.matrixWorld, clip)) kept.push(f);
    }
    return kept;
  }

  /** Applies a single stroke at NDC mouse coordinates using the active brush settings. */
  public applyStroke(
    mouse: THREE.Vector2, camera: THREE.Camera, mesh: THREE.Mesh,
    settings: BrushSettings, regionId: string, skipVersionIncrement: boolean = false,
    execOptions?: StrokeExecutionOptions,
  ): void {
    mesh.updateWorldMatrix(true, false);
    const hit = getCachedClipAwareMeshHit(this.raycaster, mesh, mouse.x, mouse.y, camera);
    if (!hit || hit.faceIndex === undefined || hit.faceIndex === null || !hit.face) return;

    if (settings.toolMode === 'select' || settings.toolMode === 'eyedropper') {
      const picked = this.treeManager.pickLeafRegion(hit.faceIndex, this.computeHitBarycentric(hit.point, hit.faceIndex, mesh));
      if (settings.toolMode === 'select') { if (picked) this.callbacks?.onSelectRegion?.(picked); }
      else this.callbacks?.onEyedropperPick?.({ faceIndex: hit.faceIndex, regionId: picked, point: hit.point, normal: hit.face.normal });
      return;
    }

    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, settings.shape);
    const hitWorldNormal = this.toWorldFaceNormal(hit.face.normal, mesh);

    if (settings.shape === 'facet') this.paintFacet(hit.faceIndex, mesh, settings, effectiveRegionId, skipVersionIncrement, execOptions);
    else if (isSmartFillBrushShape(settings.shape)) {
      const fillSettings = settings.shape === 'smartFill' ? { ...settings, smartFillMode: 'planar' as const } : settings;
      this.paintSmartFill(hit.faceIndex, mesh, fillSettings, effectiveRegionId, skipVersionIncrement, execOptions);
    }
    else if (settings.shape === 'sphere') this.paintSphere(hit.point, mesh, settings, effectiveRegionId, skipVersionIncrement, execOptions);
    else if (settings.shape === 'stamp2d') {
      this.paintStamp2D(hit.point, hit.faceIndex, hitWorldNormal, camera, mesh, settings, effectiveRegionId, skipVersionIncrement, execOptions);
    } else if (settings.shape === 'circle') {
      this.paintCircle(hit.point, hitWorldNormal, camera, mesh, settings, effectiveRegionId, hit.faceIndex, skipVersionIncrement, execOptions);
    }
  }

  /** Samples mesh under cursor for selection, hover inspection, and eyedropper workflows. */
  public pickAtMouse(mouse: THREE.Vector2, camera: THREE.Camera, mesh: THREE.Mesh): EyedropperPickResult | null {
    mesh.updateWorldMatrix(true, false);
    const hit = getCachedClipAwareMeshHit(this.raycaster, mesh, mouse.x, mouse.y, camera);
    if (!hit || hit.faceIndex === undefined || hit.faceIndex === null || !hit.face) return null;
    const regionId = this.treeManager.pickLeafRegion(hit.faceIndex, this.computeHitBarycentric(hit.point, hit.faceIndex, mesh));
    return { faceIndex: hit.faceIndex, regionId, point: hit.point, normal: hit.face.normal };
  }

  /** Paints a continuous swept capsule (`circle` 2D tangent capsule or `sphere` 3D capsule). */
  public paintSweptStroke(
    p0World: THREE.Vector3, p1World: THREE.Vector3,
    hitFace0: number | undefined, hitFace1: number | undefined,
    hitNormalWorld: THREE.Vector3, camera: THREE.Camera | undefined,
    mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    skipVersionIncrement: boolean = false, execOptions?: StrokeExecutionOptions,
  ): void {
    const geom = resolvePainterGeometry(mesh);
    if (!geom) return;
    mesh.updateWorldMatrix(true, false);
    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, settings.shape);
    const map = getOrBuildAdjacencyMap(geom);

    if (settings.shape === 'sphere') {
      const aabb = computeWorldCapsuleAabb(p0World, p1World, settings.radiusMm);
      const candidates = collectWorldAabbFaces(mesh, aabb, settings);
      this.commitWorldClassifier(
        candidates, createSwept3DCapsuleClassifier(p0World, p1World, settings.radiusMm),
        mesh, map, effectiveRegionId, skipVersionIncrement, execOptions,
      );
      return;
    }

    const { right, up } = getCameraBasisWorld(camera);
    const frame = buildCameraTangentFrame(hitNormalWorld, right, up, 0);
    const extent = Math.max(settings.radiusMm, Math.max(1.5 * settings.radiusMm, 1.0));
    const aabb = computeWorldCapsuleAabb(p0World, p1World, extent);
    const seeds: number[] = [];
    if (typeof hitFace0 === 'number' && hitFace0 >= 0) seeds.push(hitFace0);
    if (typeof hitFace1 === 'number' && hitFace1 >= 0 && hitFace1 !== hitFace0) seeds.push(hitFace1);
    const candidates = seeds.length > 0
      ? collectSurfacePatchCandidates(mesh, map, seeds, frame.normal, aabb, {
          normalDotThreshold: 0.15, overhangOnly: settings.overhangOnly, overhangAngleDeg: settings.overhangAngleDeg,
        })
      : collectWorldAabbFaces(mesh, aabb, settings, frame.normal);
    this.commitWorldClassifier(
      candidates, createSwept2DCapsuleClassifier(p0World, p1World, frame, settings.radiusMm),
      mesh, map, effectiveRegionId, skipVersionIncrement, execOptions,
    );
  }

  /** Paints a discrete tangent-projected 2D Stamp (`rectangle`, `oval`, `ngon`, `star`). */
  public paintStamp2D(
    hitPointWorld: THREE.Vector3, hitFaceIndex: number, hitNormalWorld: THREE.Vector3,
    camera: THREE.Camera | undefined, mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    skipVersionIncrement: boolean = false, execOptions?: StrokeExecutionOptions,
  ): void {
    const geom = resolvePainterGeometry(mesh);
    if (!geom) return;
    mesh.updateWorldMatrix(true, false);
    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, 'stamp2d');
    const map = getOrBuildAdjacencyMap(geom);
    const { right, up } = getCameraBasisWorld(camera);
    const frame = buildCameraTangentFrame(hitNormalWorld, right, up, settings.stampRotationDeg);
    const aabb = computeStamp2DAabb(hitPointWorld, frame, settings);
    const candidates = collectSurfacePatchCandidates(mesh, map, [hitFaceIndex], frame.normal, aabb, {
      normalDotThreshold: 0.15, overhangOnly: settings.overhangOnly, overhangAngleDeg: settings.overhangAngleDeg,
    });
    this.commitWorldClassifier(
      candidates, createStamp2DClassifier(hitPointWorld, frame, settings),
      mesh, map, effectiveRegionId, skipVersionIncrement, execOptions,
    );
  }

  /** Delegates Chalk Line screen-space NDC stroke to `straightLineBrush.ts`. */
  public paintStraightLineScreenSpace(
    mesh: THREE.Mesh, startPoint: THREE.Vector3, endPoint: THREE.Vector3,
    settings: BrushSettings, regionId: string, camera: THREE.Camera,
    options?: StraightLineOptions, execOptions?: StrokeExecutionOptions,
  ): StraightLineStrokeStats {
    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, settings.shape);

    const stats = executeStraightLineScreenSpace(
      mesh, startPoint, endPoint, settings, camera,
      (hitWorldPoint, hitWorldNormal, faceIndex) => {
        if (settings.shape === 'sphere') this.paintSphere(hitWorldPoint, mesh, settings, effectiveRegionId, true, execOptions);
        else this.paintCircle(hitWorldPoint, hitWorldNormal, camera, mesh, settings, effectiveRegionId, faceIndex, true, execOptions);
      },
      options,
    );
    if (stats.paintedSamples > 0) this.callbacks?.onTreeMutated?.();
    return stats;
  }

  /** Delegates closed polygon Lasso selection to `pointPathLasso.ts` and commits matching faces. */
  public paintLasso(
    mesh: THREE.Mesh, camera: THREE.Camera | null | undefined, polygon2D: ReadonlyArray<Point2D>,
    settings: BrushSettings, regionId: string, options?: PolygonLassoOptions,
    skipVersionIncrement: boolean = false, execOptions?: StrokeExecutionOptions,
  ): number[] {
    const geom = resolvePainterGeometry(mesh);
    if (!geom) return [];
    mesh.updateWorldMatrix(true, false);
    const rawFaces = walkPolygonLasso(geom, mesh, camera, polygon2D, {
      overhangOnly: settings.overhangOnly, overhangAngleDeg: settings.overhangAngleDeg, ...options,
    });
    const faces = this.filterClippedFacesByCentroid(rawFaces, mesh);
    if (faces.length === 0) return [];
    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, 'lasso');
    this.paintFaces(faces, effectiveRegionId, skipVersionIncrement, execOptions);
    return faces;
  }

  /** Delegates point-to-point geodesic path painting with optional ribbon dilation to `pointPathLasso.ts`. */
  public paintGeodesicPath(
    mesh: THREE.Mesh, startFaceId: number, endFaceId: number, settings: BrushSettings,
    regionId: string, maxVisited?: number, skipVersionIncrement: boolean = false,
    execOptions?: StrokeExecutionOptions,
  ): number[] {
    const geom = resolvePainterGeometry(mesh);
    if (!geom) return [];
    mesh.updateWorldMatrix(true, false);
    const adj = getOrBuildAdjacencyMap(geom);
    const spine = computeGeodesicFacePath(adj, startFaceId, endFaceId, maxVisited);
    if (spine.length === 0) return [];
    const faces = settings.radiusMm > 0 ? dilateFacesByRadiusMm(adj, spine, settings.radiusMm, mmPerMeshUnit(mesh)) : spine;
    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, settings.shape);
    this.paintFaces(faces, effectiveRegionId, skipVersionIncrement, execOptions);
    return faces;
  }

  private paintFacet(
    faceIndex: number, mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    skipVersionIncrement: boolean, execOptions?: StrokeExecutionOptions,
  ): void {
    const geom = resolvePainterGeometry(mesh);
    if (!geom || faceIndex < 0 || faceIndex >= getTriangleCount(geom)) return;
    if (settings.overhangOnly) {
      const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
      if (!getTriangleVertices(geom, faceIndex, vA, vB, vC)) return;
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
      const worldNormal = new THREE.Vector3().crossVectors(vB.sub(vA), vC.sub(vA)).normalize().applyMatrix3(normalMatrix).normalize();
      if (worldNormal.angleTo(new THREE.Vector3(0, 0, -1)) * THREE.MathUtils.RAD2DEG > settings.overhangAngleDeg) return;
    }
    this.treeManager.paintMacroFace(faceIndex, regionId, execOptions?.lockedRegionIds);
    execOptions?.touchedFacesOut?.add(faceIndex);
    if (regionId) this.callbacks?.onSyncRegionTriangles?.(regionId, [faceIndex], regionId === 'erase' ? 'erase' : 'add');
    if (!skipVersionIncrement) this.callbacks?.onTreeMutated?.();
  }

  private paintSphere(
    centerWorld: THREE.Vector3, mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    skipVersionIncrement: boolean, execOptions?: StrokeExecutionOptions,
  ): void {
    const geom = resolvePainterGeometry(mesh);
    if (!geom) return;
    mesh.updateWorldMatrix(true, false);
    const map = getOrBuildAdjacencyMap(geom);
    const aabb = computeWorldBrushAabb(centerWorld, settings.radiusMm);
    const candidates = collectWorldAabbFaces(mesh, aabb, settings);
    this.commitWorldClassifier(
      candidates, createWorldSphereClassifier(centerWorld, settings.radiusMm),
      mesh, map, regionId, skipVersionIncrement, execOptions,
    );
  }

  private paintCircle(
    centerWorld: THREE.Vector3, hitNormalWorld: THREE.Vector3, camera: THREE.Camera | undefined,
    mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    seedFaceIndex: number | undefined, skipVersionIncrement: boolean, execOptions?: StrokeExecutionOptions,
  ): void {
    const geom = resolvePainterGeometry(mesh);
    if (!geom) return;
    mesh.updateWorldMatrix(true, false);
    const map = getOrBuildAdjacencyMap(geom);
    const { right, up } = getCameraBasisWorld(camera);
    const frame = buildCameraTangentFrame(hitNormalWorld, right, up, 0);
    const extent = Math.max(settings.radiusMm, Math.max(1.5 * settings.radiusMm, 1.0));
    const aabb = computeWorldBrushAabb(centerWorld, extent);
    const candidates = seedFaceIndex !== undefined
      ? collectSurfacePatchCandidates(mesh, map, [seedFaceIndex], frame.normal, aabb, {
          normalDotThreshold: 0.15, overhangOnly: settings.overhangOnly, overhangAngleDeg: settings.overhangAngleDeg,
        })
      : collectWorldAabbFaces(mesh, aabb, settings, frame.normal);
    this.commitWorldClassifier(
      candidates, create2DCircleClassifier(centerWorld, frame, settings.radiusMm),
      mesh, map, regionId, skipVersionIncrement, execOptions,
    );
  }

  public paintSmartFill(
    seedTriangleIndex: number, mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    skipVersionIncrement: boolean = false, execOptions?: StrokeExecutionOptions,
  ): void {
    const cachedHover = this.callbacks?.getHoverFaceIds?.(seedTriangleIndex, settings, mesh);
    const lastHover = this.getCachedLastHoverFace();
    let faces: Iterable<number> | null =
      cachedHover && cachedHover.length > 0 && (lastHover === undefined || lastHover === null || seedTriangleIndex === lastHover)
        ? cachedHover
        : null;

    if (!faces) {
      const geom = resolvePainterGeometry(mesh);
      if (!geom) return;
      mesh.updateWorldMatrix(true, false);
      const map = getOrBuildAdjacencyMap(geom);
      if (seedTriangleIndex < 0 || seedTriangleIndex >= map.faceCount) return;
      faces = walkSmartFill(map, seedTriangleIndex, {
        mode: settings.shape === 'smartFill' ? 'planar' : settings.smartFillMode,
        dihedralAngleDeg: settings.dihedralAngleDeg,
        overhangOnly: settings.overhangOnly,
        overhangAngleDeg: settings.overhangAngleDeg,
        matrixWorld: mesh.matrixWorld,
        ridgeAngleDeg: settings.ridgeAngleDeg,
        ridgeConvexity: settings.ridgeConvexity,
        infillSlivers: settings.infillSlivers,
        infillHoles: settings.infillHoles,
        useMacroNormals: settings.useMacroNormals,
      });
    }

    const filteredFaces = this.filterClippedFacesByCentroid(faces, mesh);
    if (filteredFaces.length === 0) return;
    this.treeManager.paintMacroFacesBatch(filteredFaces, regionId, execOptions?.lockedRegionIds);
    this.recordTouched(filteredFaces, execOptions?.touchedFacesOut);
    if (regionId) this.callbacks?.onSyncRegionTriangles?.(regionId, filteredFaces, regionId === 'erase' ? 'erase' : 'add');
    if (!skipVersionIncrement) this.callbacks?.onTreeMutated?.();
  }

  public paintFaces(
    faceIndices: number[], regionId: string, skipVersionIncrement: boolean = false,
    execOptions?: StrokeExecutionOptions,
  ): void {
    this.treeManager.paintMacroFacesBatch(faceIndices, regionId, execOptions?.lockedRegionIds);
    this.recordTouched(faceIndices, execOptions?.touchedFacesOut);
    if (regionId) this.callbacks?.onSyncRegionTriangles?.(regionId, faceIndices, regionId === 'erase' ? 'erase' : 'add');
    if (!skipVersionIncrement) this.callbacks?.onTreeMutated?.();
  }
}
