import type * as React from 'react';
import * as THREE from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { getTriangleCount, getTriangleVertexIndices, resolvePainterGeometry } from '../core/geometryUtils';
import type { PaintRegion } from '../core/types';

export interface PainterViewportContext {
  modelId: string;
  mesh: THREE.Mesh;
  camera: THREE.Camera;
  controls: OrbitControlsImpl | null;
  scene?: THREE.Scene;
}

export interface CameraFocusRefs {
  animatingRef: React.MutableRefObject<boolean>;
  preFocusPositionRef: React.MutableRefObject<THREE.Vector3 | null>;
  preFocusTargetRef: React.MutableRefObject<THREE.Vector3 | null>;
  preFocusZoomRef: React.MutableRefObject<number | null>;
}

export interface AnimateFocusToRoiOptions extends CameraFocusRefs {
  regionId: string;
  regions: readonly PaintRegion[] | ReadonlyMap<string, PaintRegion>;
  mesh: THREE.Mesh;
  camera: THREE.Camera;
  controls: OrbitControlsImpl;
  scene?: THREE.Scene;
  durationMs?: number;
}

export interface AnimateFocusToWorldPointOptions extends Partial<CameraFocusRefs> {
  normal?: THREE.Vector3;
  zoomDistanceMm?: number;
  durationMs?: number;
}

export interface AnimateRestoreCameraOptions extends CameraFocusRefs {
  camera: THREE.Camera;
  controls: OrbitControlsImpl;
  durationMs?: number;
}

export interface RoiSpatialBounds {
  centroid: THREE.Vector3;
  radius: number;
  normal: THREE.Vector3;
}

const viewportContexts = new Map<string, PainterViewportContext>();
let activeViewportModelId: string | null = null;

const sharedFocusRefs: CameraFocusRefs = {
  animatingRef: { current: false },
  preFocusPositionRef: { current: null },
  preFocusTargetRef: { current: null },
  preFocusZoomRef: { current: null },
};

export function registerPainterViewportContext(modelId: string, context: PainterViewportContext): () => void {
  viewportContexts.set(modelId, context);
  activeViewportModelId = modelId;
  return () => unregisterPainterViewportContext(modelId, context.mesh);
}

export function unregisterPainterViewportContext(modelId: string, mesh?: THREE.Mesh): void {
  const existing = viewportContexts.get(modelId);
  if (!existing || (mesh && existing.mesh !== mesh)) return;
  viewportContexts.delete(modelId);
  if (activeViewportModelId === modelId) {
    activeViewportModelId = viewportContexts.keys().next().value ?? null;
  }
}

export function getPainterViewportContext(modelId?: string | null): PainterViewportContext | null {
  const key = modelId ?? activeViewportModelId;
  return key ? (viewportContexts.get(key) ?? null) : null;
}

function scheduleRaf(cb: FrameRequestCallback): void {
  if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(cb);
  else setTimeout(() => cb(performance.now()), 16);
}

function resolveRegionById(
  regions: readonly PaintRegion[] | ReadonlyMap<string, PaintRegion>,
  regionId: string,
): PaintRegion | undefined {
  return regions instanceof Map ? regions.get(regionId) : (regions as readonly PaintRegion[]).find((r) => r.id === regionId);
}

function computeOrthoZoom(camera: THREE.OrthographicCamera, dist: number): number {
  const halfHeight = dist * Math.tan((50 * Math.PI) / 360);
  return THREE.MathUtils.clamp(camera.top / Math.max(1e-6, halfHeight), 0.0001, 200);
}

function runSphericalTransition(
  camera: THREE.Camera,
  controls: OrbitControlsImpl,
  endPos: THREE.Vector3,
  endTarget: THREE.Vector3,
  endZoom: number,
  animatingRef: React.MutableRefObject<boolean>,
  durationMs: number,
  onComplete?: () => void,
): void {
  const isOrtho = camera instanceof THREE.OrthographicCamera;
  const startPos = camera.position.clone();
  const startTarget = controls.target.clone();
  const startZoom = isOrtho ? camera.zoom : 1;

  const startRel = new THREE.Vector3().subVectors(startPos, endTarget);
  const rStart = startRel.length();
  const phiStart = Math.acos(Math.max(-1, Math.min(1, startRel.z / (rStart || 1))));
  const thetaStart = Math.atan2(startRel.y, startRel.x);

  const endRel = new THREE.Vector3().subVectors(endPos, endTarget);
  const rEnd = endRel.length();
  const phiEnd = Math.acos(Math.max(-1, Math.min(1, endRel.z / (rEnd || 1))));
  const thetaEnd = Math.atan2(endRel.y, endRel.x);

  const rawDiff = thetaEnd - thetaStart;
  const thetaDiff = Math.atan2(Math.sin(rawDiff), Math.cos(rawDiff));
  const startTime = performance.now();

  animatingRef.current = true;
  const step = () => {
    if (!animatingRef.current) return;
    const t = durationMs <= 0 ? 1 : Math.min((performance.now() - startTime) / durationMs, 1);
    const eased = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;

    const r = THREE.MathUtils.lerp(rStart, rEnd, eased);
    const phi = THREE.MathUtils.lerp(phiStart, phiEnd, eased);
    const theta = thetaStart + thetaDiff * eased;

    camera.position.set(
      endTarget.x + r * Math.sin(phi) * Math.cos(theta),
      endTarget.y + r * Math.sin(phi) * Math.sin(theta),
      endTarget.z + r * Math.cos(phi),
    );
    controls.target.lerpVectors(startTarget, endTarget, eased);
    if (isOrtho) {
      camera.zoom = THREE.MathUtils.lerp(startZoom, endZoom, eased);
      camera.updateProjectionMatrix();
    }
    controls.update();

    if (t < 1) scheduleRaf(step);
    else { animatingRef.current = false; onComplete?.(); }
  };
  scheduleRaf(step);
}

/** World-space area-weighted centroid, bounding radius, and normal of a painted ROI. */
export function computeRoiSpatialBounds(roi: PaintRegion, mesh: THREE.Mesh): RoiSpatialBounds {
  mesh.updateMatrixWorld(true);
  const geom = resolvePainterGeometry(mesh);
  const posAttr = geom?.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
  const centroid = new THREE.Vector3();
  const normalSum = new THREE.Vector3();
  let totalArea = 0;

  const triCount = geom && posAttr ? getTriangleCount(geom) : 0;
  if (!geom || !posAttr || triCount === 0 || roi.faceIds.size === 0) {
    if (roi.worldCenter) {
      centroid.set(roi.worldCenter[0], roi.worldCenter[1], roi.worldCenter[2]);
      const radius =
        typeof roi.boundingRadiusMm === 'number' && Number.isFinite(roi.boundingRadiusMm) && roi.boundingRadiusMm > 0
          ? roi.boundingRadiusMm
          : 4;
      return { centroid, radius, normal: new THREE.Vector3(0, 0, -1) };
    }
    mesh.getWorldPosition(centroid);
    return { centroid, radius: 10, normal: new THREE.Vector3(0, 0, -1) };
  }

  const vertices: THREE.Vector3[] = [];
  const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), cross = new THREE.Vector3();
  const faceCentroid = new THREE.Vector3();

  for (const faceId of roi.faceIds) {
    if (faceId < 0 || faceId >= triCount) continue;
    const [i0, i1, i2] = getTriangleVertexIndices(geom, faceId);
    if (i0 < 0 || i0 >= posAttr.count || i1 < 0 || i1 >= posAttr.count || i2 < 0 || i2 >= posAttr.count) continue;

    vA.fromBufferAttribute(posAttr, i0).applyMatrix4(mesh.matrixWorld);
    vB.fromBufferAttribute(posAttr, i1).applyMatrix4(mesh.matrixWorld);
    vC.fromBufferAttribute(posAttr, i2).applyMatrix4(mesh.matrixWorld);
    vertices.push(vA.clone(), vB.clone(), vC.clone());

    e1.subVectors(vB, vA);
    e2.subVectors(vC, vA);
    cross.crossVectors(e1, e2);
    const area = cross.length() * 0.5;
    if (area > 1e-7) {
      totalArea += area;
      faceCentroid.copy(vA).add(vB).add(vC).multiplyScalar(1 / 3);
      centroid.addScaledVector(faceCentroid, area);
      normalSum.addScaledVector(cross.normalize(), area);
    }
  }

  if (totalArea > 0) centroid.multiplyScalar(1 / totalArea);
  else mesh.getWorldPosition(centroid);

  let maxDistSq = 0;
  for (let i = 0; i < vertices.length; i++) {
    const dSq = vertices[i].distanceToSquared(centroid);
    if (dSq > maxDistSq) maxDistSq = dSq;
  }
  return {
    centroid,
    radius: Math.max(Math.sqrt(maxDistSq), 1.0),
    normal: normalSum.lengthSq() > 1e-6 ? normalSum.normalize() : new THREE.Vector3(0, 0, -1),
  };
}

/** Scores 42 candidate view directions by underside preference, normal alignment, and occlusion. */
export function findOptimalViewingDirection(
  targetCenter: THREE.Vector3,
  targetNormal: THREE.Vector3,
  testDistance: number,
  mesh: THREE.Mesh,
  isOrthographic: boolean,
  scene?: THREE.Scene,
): THREE.Vector3 {
  const candidates: THREE.Vector3[] = [new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -1)];
  for (const z of [-0.8, -0.4, 0.0, 0.4, 0.8]) {
    const rxy = Math.sqrt(Math.max(0, 1 - z * z));
    for (let i = 0; i < 8; i++) {
      const theta = (i * Math.PI * 2) / 8;
      candidates.push(new THREE.Vector3(rxy * Math.cos(theta), rxy * Math.sin(theta), z).normalize());
    }
  }

  const raycaster = new THREE.Raycaster();
  const targetMeshes: THREE.Mesh[] = [];
  scene?.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh && (obj.userData?.thumbnailTintTarget === 'modelMesh' || obj === mesh)) {
      targetMeshes.push(obj as THREE.Mesh);
    }
  });
  if (targetMeshes.length === 0) targetMeshes.push(mesh);

  let bestDir = targetNormal.clone().negate().normalize();
  if (bestDir.lengthSq() < 1e-6) bestDir = new THREE.Vector3(0, 0, -1);
  let highestScore = -Infinity;

  for (const dir of candidates) {
    const testPos = targetCenter.clone().addScaledVector(dir, testDistance);
    let score = (testPos.z < targetCenter.z ? 500 : 0) + dir.dot(targetNormal) * 80 + (1.0 - Math.abs(dir.z)) * 50;

    const rayOrigin = isOrthographic ? testPos.clone().addScaledVector(dir, 1000) : testPos.clone();
    raycaster.set(rayOrigin, targetCenter.clone().sub(rayOrigin).normalize());
    const hits = raycaster.intersectObjects(targetMeshes, false);
    if (hits.length > 0 && hits[0].distance < rayOrigin.distanceTo(targetCenter) - 0.5) score -= 10000;

    if (score > highestScore) { highestScore = score; bestDir = dir; }
  }
  return bestDir;
}

/** Smoothly orbits the camera along a spherical arc to frame the target ROI. */
export function animateFocusToRoi({
  regionId, regions, mesh, camera, controls, scene,
  animatingRef, preFocusPositionRef, preFocusTargetRef, preFocusZoomRef, durationMs = 450,
}: AnimateFocusToRoiOptions): void {
  const roi = resolveRegionById(regions, regionId);
  if (!roi || !controls) return;

  const isOrtho = camera instanceof THREE.OrthographicCamera;
  if (!preFocusPositionRef.current) {
    preFocusPositionRef.current = camera.position.clone();
    preFocusTargetRef.current = controls.target.clone();
    preFocusZoomRef.current = isOrtho ? camera.zoom : 1;
  }

  const { centroid, radius, normal } = computeRoiSpatialBounds(roi, mesh);
  const optimalDist = Math.max(radius * 3.0, 20.0);
  const bestDir = findOptimalViewingDirection(centroid, normal, optimalDist, mesh, isOrtho, scene);
  const endPos = centroid.clone().addScaledVector(bestDir, optimalDist);
  const endZoom = isOrtho ? computeOrthoZoom(camera, optimalDist) : 1;
  runSphericalTransition(camera, controls, endPos, centroid.clone(), endZoom, animatingRef, durationMs);
}

/** Smoothly flies camera to a world-space point (e.g. failed candidate diagnostics). */
export function animateFocusToWorldPoint(
  point: THREE.Vector3,
  camera: THREE.Camera,
  controls: OrbitControlsImpl,
  options: AnimateFocusToWorldPointOptions = {},
): void {
  if (!controls) return;
  const isOrtho = camera instanceof THREE.OrthographicCamera;
  const animatingRef = options.animatingRef ?? sharedFocusRefs.animatingRef;

  if (options.preFocusPositionRef && !options.preFocusPositionRef.current) {
    options.preFocusPositionRef.current = camera.position.clone();
    if (options.preFocusTargetRef) options.preFocusTargetRef.current = controls.target.clone();
    if (options.preFocusZoomRef) options.preFocusZoomRef.current = isOrtho ? camera.zoom : 1;
  }

  const zoomDist = Math.max(10.0, options.zoomDistanceMm ?? 45.0);
  const viewDir = new THREE.Vector3().subVectors(camera.position, controls.target);
  if (viewDir.lengthSq() < 1e-4) {
    viewDir.copy(options.normal && options.normal.lengthSq() > 1e-6 ? options.normal : new THREE.Vector3(0, -0.5, 1)).normalize();
  } else {
    viewDir.normalize();
  }

  const endPos = point.clone().addScaledVector(viewDir, zoomDist);
  const endZoom = isOrtho ? computeOrthoZoom(camera, zoomDist) : 1;
  runSphericalTransition(camera, controls, endPos, point.clone(), endZoom, animatingRef, options.durationMs ?? 450);
}

/** Restores camera position, target, and orthographic zoom to the pre-focus snapshot. */
export function animateRestoreCamera({
  camera, controls, animatingRef, preFocusPositionRef, preFocusTargetRef, preFocusZoomRef, durationMs = 450,
}: AnimateRestoreCameraOptions): void {
  if (!preFocusPositionRef.current || !preFocusTargetRef.current || !controls) {
    preFocusPositionRef.current = null;
    preFocusTargetRef.current = null;
    preFocusZoomRef.current = null;
    return;
  }

  const isOrtho = camera instanceof THREE.OrthographicCamera;
  const endPos = preFocusPositionRef.current.clone();
  const endTarget = preFocusTargetRef.current.clone();
  const endZoom = isOrtho ? (preFocusZoomRef.current ?? 1) : 1;

  runSphericalTransition(camera, controls, endPos, endTarget, endZoom, animatingRef, durationMs, () => {
    preFocusPositionRef.current = null;
    preFocusTargetRef.current = null;
    preFocusZoomRef.current = null;
  });
}

export function focusPainterRoiInViewport(regionId: string, regions: readonly PaintRegion[], modelId?: string | null): boolean {
  const ctx = getPainterViewportContext(modelId);
  if (!ctx || !ctx.controls) return false;
  animateFocusToRoi({ regionId, regions, mesh: ctx.mesh, camera: ctx.camera, controls: ctx.controls, scene: ctx.scene, ...sharedFocusRefs });
  return true;
}

export function focusPainterWorldPointInViewport(point: THREE.Vector3, normal?: THREE.Vector3, modelId?: string | null): boolean {
  const ctx = getPainterViewportContext(modelId);
  if (!ctx || !ctx.controls) return false;
  animateFocusToWorldPoint(point, ctx.camera, ctx.controls, { normal, ...sharedFocusRefs });
  return true;
}

export function restorePainterCameraInViewport(modelId?: string | null): boolean {
  const ctx = getPainterViewportContext(modelId);
  if (!ctx || !ctx.controls) return false;
  animateRestoreCamera({ camera: ctx.camera, controls: ctx.controls, ...sharedFocusRefs });
  return true;
}
