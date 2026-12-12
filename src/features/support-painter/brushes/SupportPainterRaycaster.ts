import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { getSceneClip } from '@/features/slicing/sceneClipStore';
import { getTriangleCount, getTriangleVertices, mmPerMeshUnit } from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { BrushSettings, BrushShape, SmartFillMode } from '../core/types';
import {
  intersectMeshClipAware,
  isLocalFaceCentroidClipped,
  isLocalTriangleFullyClipped,
} from './clipAwareRaycast';
import {
  getOrBuildAdjacencyMap,
  warmSupportPainterGeometry,
  type ClientAdjacencyMap,
  type SupportPainterBufferGeometry,
} from './meshAdjacency';
import {
  computeGeodesicFacePath,
  dilateFacesByRadiusMm,
  walkPolygonLasso,
  type Point2D,
  type PolygonLassoOptions,
} from './pointPathLasso';
import { walkSmartFill, walkSmartSurface } from './smartFillFlood';
import {
  paintStraightLineScreenSpace as executeStraightLineScreenSpace,
  type StraightLineOptions,
  type StraightLineStrokeStats,
} from './straightLineBrush';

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
  getHoverFaceIds?: () => number[] | undefined;
  onTreeMutated?: () => void;
}

export interface StrokeExecutionOptions {
  lockedRegionIds?: ReadonlySet<string>;
  touchedFacesOut?: Set<number>;
}

/**
 * Callback-decoupled raycaster orchestrating support-painter brushes (`circle`, `sphere`,
 * `facet`, `smartFill`, `chalkLine`, `lasso`) against an `OverlayTreeManager`.
 */
export class SupportPainterRaycaster {
  private raycaster = new THREE.Raycaster();
  public lastHoverFaceRef?: { current: number | null } | number | null;

  constructor(
    private treeManager: OverlayTreeManager,
    private callbacks?: SupportPainterRaycasterCallbacks,
  ) {}

  private computeHitBarycentric(hitPointWorld: THREE.Vector3, faceIndex: number, mesh: THREE.Mesh): [number, number, number] {
    const geom = mesh.geometry;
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

  private computeLocalDown(matrixWorld: THREE.Matrix4): THREE.Vector3 {
    const invNormal = new THREE.Matrix3().getNormalMatrix(matrixWorld).invert();
    return new THREE.Vector3(0, 0, -1).applyMatrix3(invNormal).normalize();
  }

  private recordTouched(faces: Iterable<number>, out?: Set<number>): void {
    if (!out) return;
    for (const f of faces) out.add(f);
  }

  private commitClassifiedFaces(
    fullFaces: number[], partialFaces: number[], touchedFaces: Set<number>,
    localCenter: THREE.Vector3, rLocal: number, geom: THREE.BufferGeometry,
    map: ClientAdjacencyMap, regionId: string, skipVersionIncrement: boolean,
    execOptions?: StrokeExecutionOptions,
  ): void {
    const locked = execOptions?.lockedRegionIds;
    if (fullFaces.length > 0) this.treeManager.paintMacroFacesBatch(fullFaces, regionId, locked);
    if (partialFaces.length > 0) {
      this.treeManager.subdivideAndPaintSphere(partialFaces, localCenter, rLocal, geom, regionId, map, 5, locked);
    }
    this.recordTouched(touchedFaces, execOptions?.touchedFacesOut);
    if (regionId) this.callbacks?.onSyncRegionTriangles?.(regionId, touchedFaces, regionId === 'erase' ? 'erase' : 'add');
    if (!skipVersionIncrement) this.callbacks?.onTreeMutated?.();
  }

  private filterClippedFacesByCentroid(faces: Iterable<number>, mesh: THREE.Mesh): number[] {
    const clip = getSceneClip();
    const list = Array.isArray(faces) ? faces : Array.from(faces);
    if ((clip.lower === null && clip.upper === null) || !mesh.geometry) return list;
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    const kept: number[] = [];
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (!getTriangleVertices(mesh.geometry, f, vA, vB, vC)) continue;
      if (!isLocalFaceCentroidClipped(vA, vB, vC, mesh.matrixWorld, clip)) kept.push(f);
    }
    return kept;
  }

  private shapecastSphereFaces(
    bvh: MeshBVH, localCenter: THREE.Vector3, rLocal: number,
    mesh: THREE.Mesh, settings: BrushSettings, towardsCam: THREE.Vector3 | null,
  ): { fullFaces: number[]; partialFaces: number[]; touchedFaces: Set<number> } {
    const localSphere = new THREE.Sphere(localCenter, rLocal);
    const localDown = this.computeLocalDown(mesh.matrixWorld);
    const cosOverhang = Math.cos(settings.overhangAngleDeg * THREE.MathUtils.DEG2RAD);
    const clip = getSceneClip();
    const faceNormal = new THREE.Vector3();
    const touchedFaces = new Set<number>(), fullFaces: number[] = [], partialFaces: number[] = [];

    bvh.shapecast({
      intersectsBounds: (box) => box.intersectsSphere(localSphere),
      intersectsTriangle: (tri, faceId) => {
        if (!tri.intersectsSphere(localSphere)) return false;
        if (isLocalTriangleFullyClipped(tri.a, tri.b, tri.c, mesh.matrixWorld, clip)) return false;
        if (towardsCam || settings.overhangOnly) {
          tri.getNormal(faceNormal);
          if (towardsCam && faceNormal.dot(towardsCam) <= 0.05) return false;
          if (settings.overhangOnly && faceNormal.dot(localDown) < cosOverhang - 1e-6) return false;
        }
        touchedFaces.add(faceId);
        const inside = tri.a.distanceTo(localCenter) <= rLocal && tri.b.distanceTo(localCenter) <= rLocal && tri.c.distanceTo(localCenter) <= rLocal;
        if (inside) fullFaces.push(faceId);
        else partialFaces.push(faceId);
        return false;
      },
    });
    return { fullFaces, partialFaces, touchedFaces };
  }

  /** Applies a single stroke at NDC mouse coordinates using the active brush settings. */
  public applyStroke(
    mouse: THREE.Vector2, camera: THREE.Camera, mesh: THREE.Mesh,
    settings: BrushSettings, regionId: string, skipVersionIncrement: boolean = false,
    execOptions?: StrokeExecutionOptions,
  ): void {
    mesh.updateMatrixWorld(true);
    this.raycaster.setFromCamera(mouse, camera);
    const hits = intersectMeshClipAware(this.raycaster, mesh);
    if (hits.length === 0) return;

    const hit = hits[0];
    if (hit.faceIndex === undefined || hit.faceIndex === null || !hit.face) return;

    if (settings.toolMode === 'select' || settings.toolMode === 'eyedropper') {
      const picked = this.treeManager.pickLeafRegion(hit.faceIndex, this.computeHitBarycentric(hit.point, hit.faceIndex, mesh));
      if (settings.toolMode === 'select') { if (picked) this.callbacks?.onSelectRegion?.(picked); }
      else this.callbacks?.onEyedropperPick?.({ faceIndex: hit.faceIndex, regionId: picked, point: hit.point, normal: hit.face.normal });
      return;
    }

    const effectiveRegionId = this.resolveRegion(settings, regionId);
    this.ensureRegionIfPaint(effectiveRegionId, settings.shape);

    if (settings.shape === 'facet') this.paintFacet(hit.faceIndex, mesh, settings, effectiveRegionId, skipVersionIncrement, execOptions);
    else if (settings.shape === 'smartFill') this.paintSmartFill(hit.faceIndex, mesh, settings, effectiveRegionId, skipVersionIncrement, execOptions);
    else if (settings.shape === 'sphere') this.paintSphere(hit.point, mesh, settings, effectiveRegionId, skipVersionIncrement, execOptions);
    else if (settings.shape === 'circle') {
      this.paintCircle(hit.point, camera, mesh, settings, effectiveRegionId, hit.faceIndex, skipVersionIncrement, execOptions);
    }
  }

  /** Samples mesh under cursor for selection, hover inspection, and eyedropper workflows. */
  public pickAtMouse(mouse: THREE.Vector2, camera: THREE.Camera, mesh: THREE.Mesh): EyedropperPickResult | null {
    mesh.updateMatrixWorld(true);
    this.raycaster.setFromCamera(mouse, camera);
    const hits = intersectMeshClipAware(this.raycaster, mesh);
    if (hits.length === 0) return null;
    const hit = hits[0];
    if (hit.faceIndex === undefined || hit.faceIndex === null || !hit.face) return null;
    const regionId = this.treeManager.pickLeafRegion(hit.faceIndex, this.computeHitBarycentric(hit.point, hit.faceIndex, mesh));
    return { faceIndex: hit.faceIndex, regionId, point: hit.point, normal: hit.face.normal };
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
      (hitWorldPoint, _hitWorldNormal, faceIndex) => {
        if (settings.shape === 'sphere') this.paintSphere(hitWorldPoint, mesh, settings, effectiveRegionId, true, execOptions);
        else this.paintCircle(hitWorldPoint, camera, mesh, settings, effectiveRegionId, faceIndex, true, execOptions);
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
    if (!mesh.geometry) return [];
    mesh.updateMatrixWorld(true);
    const rawFaces = walkPolygonLasso(mesh.geometry, mesh, camera, polygon2D, {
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
    if (!mesh.geometry) return [];
    mesh.updateMatrixWorld(true);
    const adj = getOrBuildAdjacencyMap(mesh.geometry);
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
    if (!mesh.geometry || faceIndex < 0 || faceIndex >= getTriangleCount(mesh.geometry)) return;
    if (settings.overhangOnly) {
      const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
      if (!getTriangleVertices(mesh.geometry, faceIndex, vA, vB, vC)) return;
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
    center: THREE.Vector3, mesh: THREE.Mesh, settings: BrushSettings, regionId: string,
    skipVersionIncrement: boolean, execOptions?: StrokeExecutionOptions,
  ): void {
    if (!mesh.geometry) return;
    const geom = mesh.geometry as SupportPainterBufferGeometry;
    if (!geom.boundsTree) warmSupportPainterGeometry(geom);
    if (!geom.boundsTree) return;

    mesh.updateMatrixWorld(true);
    const map = getOrBuildAdjacencyMap(geom);
    const localCenter = center.clone().applyMatrix4(new THREE.Matrix4().copy(mesh.matrixWorld).invert());
    const rLocal = settings.radiusMm / mmPerMeshUnit(mesh);
    const { fullFaces, partialFaces, touchedFaces } = this.shapecastSphereFaces(geom.boundsTree, localCenter, rLocal, mesh, settings, null);
    this.commitClassifiedFaces(fullFaces, partialFaces, touchedFaces, localCenter, rLocal, geom, map, regionId, skipVersionIncrement, execOptions);
  }

  private paintCircle(
    center: THREE.Vector3,
    camera: THREE.Camera | undefined,
    mesh: THREE.Mesh,
    settings: BrushSettings,
    regionId: string,
    seedFaceIndex: number | undefined,
    skipVersionIncrement: boolean,
    execOptions?: StrokeExecutionOptions,
  ): void {
    if (!mesh.geometry) return;
    const geom = mesh.geometry as SupportPainterBufferGeometry;
    if (!geom.boundsTree) warmSupportPainterGeometry(geom);
    if (!geom.boundsTree) return;

    mesh.updateMatrixWorld(true);
    const map = getOrBuildAdjacencyMap(geom);
    const invMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
    const localCenter = center.clone().applyMatrix4(invMatrix);
    const rLocal = settings.radiusMm / mmPerMeshUnit(mesh);
    const cameraDirLocal = camera
      ? new THREE.Vector3().subVectors(center, camera.position).normalize().transformDirection(invMatrix).normalize()
      : undefined;

    if (!settings.smartSurface || seedFaceIndex === undefined) {
      const towardsCam = cameraDirLocal ? cameraDirLocal.clone().negate() : null;
      const { fullFaces, partialFaces, touchedFaces } = this.shapecastSphereFaces(
        geom.boundsTree, localCenter, rLocal, mesh, settings, towardsCam,
      );
      this.commitClassifiedFaces(fullFaces, partialFaces, touchedFaces, localCenter, rLocal, geom, map, regionId, skipVersionIncrement, execOptions);
      return;
    }

    const touchedFaces = new Set<number>(), fullFaces: number[] = [], partialFaces: number[] = [];
    const cachedHover = this.callbacks?.getHoverFaceIds?.();
    const lastHover = this.getCachedLastHoverFace();

    if (cachedHover && cachedHover.length > 0 && (seedFaceIndex === lastHover || cachedHover.includes(seedFaceIndex))) {
      const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
      for (let i = 0; i < cachedHover.length; i++) {
        const f = cachedHover[i];
        if (!getTriangleVertices(geom, f, vA, vB, vC)) continue;
        touchedFaces.add(f);
        if (vA.distanceTo(localCenter) <= rLocal && vB.distanceTo(localCenter) <= rLocal && vC.distanceTo(localCenter) <= rLocal) {
          fullFaces.push(f);
        } else {
          partialFaces.push(f);
        }
      }
    } else {
      const walked = walkSmartSurface(seedFaceIndex, rLocal, localCenter, mesh, {
        dihedralAngleDeg: settings.dihedralAngleDeg,
        cameraDir: cameraDirLocal,
        overhangOnly: settings.overhangOnly,
        overhangAngleDeg: settings.overhangAngleDeg,
        useMacroNormals: settings.useMacroNormals,
      });
      for (const f of walked.faceIds) { touchedFaces.add(f); fullFaces.push(f); }
      for (const f of walked.boundaryFaceIds) { touchedFaces.add(f); partialFaces.push(f); }
    }

    this.commitClassifiedFaces(fullFaces, partialFaces, touchedFaces, localCenter, rLocal, geom, map, regionId, skipVersionIncrement, execOptions);
  }

  public paintSmartFill(
    seedTriangleIndex: number,
    mesh: THREE.Mesh,
    settings: BrushSettings,
    regionId: string,
    skipVersionIncrement: boolean = false,
    execOptions?: StrokeExecutionOptions,
  ): void {
    const cachedHover = this.callbacks?.getHoverFaceIds?.();
    const lastHover = this.getCachedLastHoverFace();
    let faces: Iterable<number> | null =
      cachedHover && cachedHover.length > 0 && (seedTriangleIndex === lastHover || cachedHover.includes(seedTriangleIndex))
        ? cachedHover
        : null;

    if (!faces) {
      if (!mesh.geometry) return;
      mesh.updateMatrixWorld(true);
      const map = getOrBuildAdjacencyMap(mesh.geometry);
      if (seedTriangleIndex < 0 || seedTriangleIndex >= map.faceCount) return;
      faces = walkSmartFill(map, seedTriangleIndex, {
        mode: settings.smartFillMode,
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
