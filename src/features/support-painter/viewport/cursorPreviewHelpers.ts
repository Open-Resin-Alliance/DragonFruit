import * as THREE from 'three';
import { getIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import { SmartFillHoverCache } from '../brushes/smartFillHoverCache';
import {
  captureGeometryTopologyStamp,
  formatSmartFillHoverSignature,
  getTriangleVertices,
  resolvePainterGeometry,
} from '../core/geometryUtils';
import { isSmartFillBrushShape, type BrushSettings, type PaintRegion, type PainterToolMode } from '../core/types';
import { getOrBuildOverhangComponentIndex } from '../state/islandPromotion';
import { peekOverlayTreeManager, useSupportPainterStore } from '../state/store';
import { computeScreenSpaceLocalRadius } from './cursorReticleMath';
import { setPainterHoverState, type LassoPreviewState } from './viewportHoverState';

/** NDC proximity threshold to snap-close a polygon lasso on vertex 0. */
export const LASSO_CLOSE_NDC_THRESHOLD = 0.035;

/** Top-layer render orders (above overlays `1001..1002`, staging `9997`, and X-ray StlMesh `10010`). */
export const CURSOR_RENDER_ORDER = {
  sphere: 10020,
  areaFill: 10020,
  areaRing: 10021,
  areaOutline: 10022,
  sphereRim: 10022,
  stampLoop: 10022,
  centerDotOuter: 10023,
  centerDotInner: 10024,
  lassoClose: 10024,
  rubberBand: 10025,
  pinRing: 10026,
  pinDot: 10027,
  reticleOuter: 10026,
  reticleMid: 10027,
  reticleCore: 10028,
} as const;

const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _vC = new THREE.Vector3();
const _bary = new THREE.Vector3();
const _meshWorldQuat = new THREE.Quaternion();
const _pinWorld = new THREE.Vector3();
const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};
const NO_STENCIL_USER_DATA = { noStencil: true } as const;

export interface PreviewLineBundle {
  chalkLine: THREE.Line;
  lassoPoly: THREE.Line;
  lassoClose: THREE.Line;
  chalkGeo: THREE.BufferGeometry;
  chalkMat: THREE.LineDashedMaterial;
  lassoGeo: THREE.BufferGeometry;
  lassoMat: THREE.LineBasicMaterial;
  closeGeo: THREE.BufferGeometry;
  closeMat: THREE.LineDashedMaterial;
}

function makeImperativeLine(geo: THREE.BufferGeometry, mat: THREE.Material, renderOrder: number): THREE.Line {
  const line = new THREE.Line(geo, mat);
  line.visible = false;
  line.frustumCulled = false;
  line.renderOrder = renderOrder;
  line.raycast = NOOP_RAYCAST;
  line.userData = { ...NO_STENCIL_USER_DATA };
  return line;
}

/** Allocates imperative Chalk Line and Lasso `THREE.Line` objects (zero React re-renders per frame). */
export function createPreviewLineBundle(): PreviewLineBundle {
  const chalkGeo = createDynamicLineGeometry(2);
  const chalkMat = new THREE.LineDashedMaterial({
    color: '#38BDF8', dashSize: 1.5, gapSize: 0.75, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const lassoGeo = createDynamicLineGeometry(32);
  const lassoMat = new THREE.LineBasicMaterial({
    color: '#38BDF8', transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const closeGeo = createDynamicLineGeometry(2);
  const closeMat = new THREE.LineDashedMaterial({
    color: '#38BDF8', dashSize: 1.25, gapSize: 0.75, transparent: true, opacity: 0.65, depthTest: false, depthWrite: false, toneMapped: false,
  });
  return {
    chalkLine: makeImperativeLine(chalkGeo, chalkMat, CURSOR_RENDER_ORDER.rubberBand),
    lassoPoly: makeImperativeLine(lassoGeo, lassoMat, CURSOR_RENDER_ORDER.rubberBand),
    lassoClose: makeImperativeLine(closeGeo, closeMat, CURSOR_RENDER_ORDER.lassoClose),
    chalkGeo, chalkMat, lassoGeo, lassoMat, closeGeo, closeMat,
  };
}

export function setPreviewLineBundleColor(bundle: PreviewLineBundle, color: string): void {
  bundle.chalkMat.color.set(color);
  bundle.lassoMat.color.set(color);
  bundle.closeMat.color.set(color);
}

export function disposePreviewLineBundle(bundle: PreviewLineBundle): void {
  bundle.chalkGeo.dispose(); bundle.chalkMat.dispose();
  bundle.lassoGeo.dispose(); bundle.lassoMat.dispose();
  bundle.closeGeo.dispose(); bundle.closeMat.dispose();
}

/** Creates a unit-radius XY circle `BufferGeometry` for crisp `LineLoop` outlines and billboard rims. */
export function createUnitCircleLoopGeometry(segments = 48): THREE.BufferGeometry {
  const positions = new Float32Array(segments * 3);
  for (let i = 0; i < segments; i++) {
    const a = (2 * Math.PI * i) / segments;
    positions[i * 3] = Math.cos(a);
    positions[i * 3 + 1] = Math.sin(a);
    positions[i * 3 + 2] = 0;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geo;
}

/** Creates a pre-allocated `DynamicDrawUsage` line `BufferGeometry` for zero-re-render rubber-bands. */
export function createDynamicLineGeometry(initialVerts: number): THREE.BufferGeometry {
  const cap = Math.max(2, initialVerts);
  const geo = new THREE.BufferGeometry();
  const attr = new THREE.BufferAttribute(new Float32Array(cap * 3), 3);
  attr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', attr);
  geo.setDrawRange(0, 0);
  return geo;
}

/** Imperatively updates the 2-vertex dashed `Chalk Line` rubber-band without React state updates. */
export function updateChalkRubberBand(
  line: THREE.Line | null,
  anchorLocal: THREE.Vector3 | null,
  hoverLocal: THREE.Vector3 | null,
): void {
  if (!line) return;
  if (!anchorLocal || !hoverLocal) {
    if (line.visible) line.visible = false;
    return;
  }
  const geo = line.geometry;
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
  const arr = posAttr.array as Float32Array;
  arr[0] = anchorLocal.x;
  arr[1] = anchorLocal.y;
  arr[2] = anchorLocal.z;
  arr[3] = hoverLocal.x;
  arr[4] = hoverLocal.y;
  arr[5] = hoverLocal.z;
  posAttr.needsUpdate = true;
  geo.setDrawRange(0, 2);
  geo.computeBoundingSphere();
  line.computeLineDistances();
  line.visible = true;
}

/** Imperatively updates the `Lasso` polyline and dashed closing segment without React re-renders. */
export function updateLassoRubberBands(
  polyLine: THREE.Line | null,
  closeLine: THREE.Line | null,
  localPoints: readonly THREE.Vector3[] | null,
  hoverLocal: THREE.Vector3 | null,
): void {
  if (!localPoints || localPoints.length === 0) {
    if (polyLine?.visible) polyLine.visible = false;
    if (closeLine?.visible) closeLine.visible = false;
    return;
  }
  const totalPts = hoverLocal ? localPoints.length + 1 : localPoints.length;
  if (polyLine) {
    if (totalPts < 2) {
      if (polyLine.visible) polyLine.visible = false;
    } else {
      const geo = polyLine.geometry;
      let posAttr = geo.getAttribute('position') as THREE.BufferAttribute;
      if (posAttr.count < totalPts) {
        const nextCap = Math.max(totalPts * 2, 32);
        posAttr = new THREE.BufferAttribute(new Float32Array(nextCap * 3), 3);
        posAttr.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute('position', posAttr);
      }
      const arr = posAttr.array as Float32Array;
      for (let i = 0; i < localPoints.length; i++) {
        const pt = localPoints[i];
        arr[i * 3] = pt.x;
        arr[i * 3 + 1] = pt.y;
        arr[i * 3 + 2] = pt.z;
      }
      if (hoverLocal) {
        const o = localPoints.length * 3;
        arr[o] = hoverLocal.x;
        arr[o + 1] = hoverLocal.y;
        arr[o + 2] = hoverLocal.z;
      }
      posAttr.needsUpdate = true;
      geo.setDrawRange(0, totalPts);
      geo.computeBoundingSphere();
      polyLine.visible = true;
    }
  }
  if (closeLine) {
    if (localPoints.length >= 2 && hoverLocal) {
      updateChalkRubberBand(closeLine, hoverLocal, localPoints[0]);
    } else if (closeLine.visible) {
      closeLine.visible = false;
    }
  }
}

/** Hides imperative rubber-band lines and optional billboard sphere rim in one pass. */
export function hidePreviewOverlays(
  chalkLine: THREE.Line | null,
  lassoPoly: THREE.Line | null,
  lassoClose: THREE.Line | null,
  sphereRim?: THREE.LineLoop | null,
): void {
  if (chalkLine?.visible) chalkLine.visible = false;
  if (lassoPoly?.visible) lassoPoly.visible = false;
  if (lassoClose?.visible) lassoClose.visible = false;
  if (sphereRim?.visible) sphereRim.visible = false;
}

/** Orients and scales the camera-facing billboard outer rim ring for the `Sphere` brush reticle. */
export function updateSphereRimNode(
  rim: THREE.LineLoop | null,
  show: boolean,
  localPoint: THREE.Vector3,
  brushRadiusLocal: number,
  mesh: THREE.Object3D,
  camera: THREE.Camera,
): void {
  if (!rim) return;
  if (!show) {
    if (rim.visible) rim.visible = false;
    return;
  }
  rim.visible = true;
  rim.position.copy(localPoint);
  mesh.getWorldQuaternion(_meshWorldQuat);
  rim.quaternion.copy(_meshWorldQuat).invert().multiply(camera.quaternion);
  rim.scale.setScalar(brushRadiusLocal);
}

/** Scales an anchor pin (chalk pin or lasso vertex pin) to a constant screen-space pixel radius. */
export function updateScreenSpacePinScale(
  pin: THREE.Object3D | null,
  localPos: THREE.Vector3,
  mesh: THREE.Object3D,
  camera: THREE.Camera,
  viewportHeightPx: number,
  radiusPx: number,
): void {
  if (!pin) return;
  _pinWorld.copy(localPos).applyMatrix4(mesh.matrixWorld);
  pin.scale.setScalar(computeScreenSpaceLocalRadius(camera, _pinWorld, viewportHeightPx, radiusPx, mesh));
}

/** Returns `true` when the pointer NDC is within snap-close range of lasso vertex 0. */
export function isCursorNearLassoStart(
  pointerNdc: THREE.Vector2 | null,
  ndcPoints: readonly { x: number; y: number }[] | undefined,
): boolean {
  if (!pointerNdc || !ndcPoints || ndcPoints.length < 3) return false;
  return Math.hypot(pointerNdc.x - ndcPoints[0].x, pointerNdc.y - ndcPoints[0].y) <= LASSO_CLOSE_NDC_THRESHOLD;
}

/** Computes barycentric coordinates of a local-space hit point on `faceIndex` without heap allocs. */
export function computeLocalHitBarycentric(
  localPoint: THREE.Vector3,
  faceIndex: number,
  geometry: THREE.BufferGeometry,
): [number, number, number] {
  if (!getTriangleVertices(geometry, faceIndex, _vA, _vB, _vC)) return [1 / 3, 1 / 3, 1 / 3];
  THREE.Triangle.getBarycoord(localPoint, _vA, _vB, _vC, _bary);
  if (!Number.isFinite(_bary.x) || !Number.isFinite(_bary.y) || !Number.isFinite(_bary.z)) {
    return [1 / 3, 1 / 3, 1 / 3];
  }
  return [_bary.x, _bary.y, _bary.z];
}

/** Resolves the painted `PaintRegion` under `(faceIndex, localPoint)` for `Select`-mode hover highlight. */
export function resolveHoveredSelectRegion(
  modelId: string,
  faceIndex: number,
  localPoint: THREE.Vector3,
  geometry: THREE.BufferGeometry,
): PaintRegion | null {
  const tree = peekOverlayTreeManager(modelId);
  if (!tree) return null;
  const regionId = tree.pickLeafRegion(faceIndex, computeLocalHitBarycentric(localPoint, faceIndex, geometry));
  if (!regionId) return null;
  const s = useSupportPainterStore.getState();
  const regions = s.currentModelId === modelId ? s.regions : s.regionsByModel.get(modelId);
  return regions?.find((r) => r.id === regionId) ?? null;
}

export interface CanvasCursorInput {
  activeDrag: boolean;
  toolMode: PainterToolMode;
  eyedropperActive: boolean;
  overhangPromoteMode: boolean;
  overMesh: boolean;
  activeSlotLocked: boolean;
  ephemeralEraseHeld: boolean;
  hoveringValidOverhang: boolean;
  hoveringPaintedRoi: boolean;
}

/** Pure resolver mapping active Support Painter mode and hover context to a CSS cursor value. */
export function resolvePainterCanvasCursor(input: CanvasCursorInput): string {
  if (input.activeDrag) return '';
  if (input.eyedropperActive || input.toolMode === 'eyedropper') return 'crosshair';
  if (input.overhangPromoteMode) return input.hoveringValidOverhang ? 'pointer' : 'crosshair';
  if (input.toolMode === 'select') return input.hoveringPaintedRoi ? 'pointer' : 'default';
  if (input.toolMode === 'paint' && input.activeSlotLocked && !input.ephemeralEraseHeld) return 'not-allowed';
  return input.overMesh ? 'crosshair' : 'default';
}

/** Applies `next` to `canvas.style.cursor` only when it differs from `lastCursorRef.current`. */
export function applyCanvasCursor(
  canvas: HTMLCanvasElement | null,
  next: string,
  lastCursorRef: { current: string },
): void {
  if (!canvas || lastCursorRef.current === next) return;
  lastCursorRef.current = next;
  canvas.style.cursor = next;
}

/** Computes hovered face set for SmartFill, ExtraFill, or Facet brushes (0 faces in Select/Eyedropper). */
export function computeCursorHoverFaces(
  brush: BrushSettings, hitFace: number, mesh: THREE.Mesh, smartFillCache: SmartFillHoverCache,
): { faceIds: number[]; cacheHit: boolean; truncated: boolean } {
  if (brush.toolMode === 'select' || brush.toolMode === 'eyedropper' || useSupportPainterStore.getState().eyedropper.active) {
    return { faceIds: [], cacheHit: false, truncated: false };
  }
  if (isSmartFillBrushShape(brush.shape)) {
    const ownGeom = resolvePainterGeometry(mesh);
    if (!ownGeom) return { faceIds: [], cacheHit: false, truncated: false };
    const effectiveBrush = brush.shape === 'smartFill' ? { ...brush, smartFillMode: 'planar' as const } : brush;
    const map = getOrBuildAdjacencyMap(ownGeom);
    const res = smartFillCache.query({
      geometryUuid: ownGeom.uuid, geometry: ownGeom, map, hitFace, brush: effectiveBrush, matrixWorld: mesh.matrixWorld,
    });
    return { faceIds: res.faces, cacheHit: res.cacheHit, truncated: res.truncated };
  }
  return { faceIds: brush.shape === 'facet' ? [hitFace] : [], cacheHit: false, truncated: false };
}

/** Scales Chalk Line anchor pin and Lasso vertex pins to constant screen-space pixel radii. */
export function updateCursorAnchorPins(
  mesh: THREE.Mesh,
  camera: THREE.Camera,
  viewportHeightPx: number,
  chalkPinGroup: THREE.Group | null,
  chalkAnchorPoint: THREE.Vector3 | null,
  lassoPinsGroup: THREE.Group | null,
  lassoSession: LassoPreviewState | null,
  pointerNdc: THREE.Vector2 | null,
): void {
  if (chalkAnchorPoint && chalkPinGroup) {
    updateScreenSpacePinScale(chalkPinGroup, chalkAnchorPoint, mesh, camera, viewportHeightPx, 4.0);
  }
  if (lassoSession && lassoPinsGroup) {
    const nearStart = isCursorNearLassoStart(pointerNdc, lassoSession.ndcPoints);
    const children = lassoPinsGroup.children;
    for (let i = 0; i < lassoSession.localPoints.length && i < children.length; i++) {
      updateScreenSpacePinScale(children[i], lassoSession.localPoints[i], mesh, camera, viewportHeightPx, i === 0 && nearStart ? 6.0 : 4.0);
    }
  }
}

export interface CursorHoverTracker {
  face: number | null;
  source: 'smartFill' | 'other' | null;
  selectRoiId: string | null;
  overhangValid: boolean;
  smartFillCache: SmartFillHoverCache | null;
}

export function createCursorHoverTracker(): CursorHoverTracker {
  return { face: null, source: null, selectRoiId: null, overhangValid: false, smartFillCache: null };
}

export function clearCursorHoverTracker(tracker: CursorHoverTracker, clearGlobalState: boolean): void {
  const hadHover = tracker.face !== null || tracker.selectRoiId !== null;
  tracker.face = null;
  tracker.source = null;
  tracker.selectRoiId = null;
  tracker.overhangValid = false;
  if (clearGlobalState && hadHover) setPainterHoverState(null);
}

/** Updates stationary Select ROI, Overhang Promote, or SmartFill/Facet hover highlight state. */
export function syncStationaryCursorHover(
  tracker: CursorHoverTracker,
  modelId: string,
  mesh: THREE.Mesh,
  hit: THREE.Intersection,
  localPoint: THREE.Vector3,
  brush: BrushSettings,
  overhangPromoteMode: boolean,
  eyedropperActive: boolean,
): void {
  const hitFace = hit.faceIndex;
  const ownGeom = resolvePainterGeometry(mesh);
  if (brush.toolMode === 'select' && !overhangPromoteMode && !eyedropperActive) {
    const hoveredRoi = typeof hitFace === 'number' && ownGeom
      ? resolveHoveredSelectRegion(modelId, hitFace, localPoint, ownGeom)
      : null;
    const nextRoiId = hoveredRoi?.id ?? null;
    if (nextRoiId !== tracker.selectRoiId) {
      tracker.selectRoiId = nextRoiId;
      tracker.face = hitFace ?? null;
      tracker.source = 'other';
      setPainterHoverState(hoveredRoi
        ? { modelId, faceIds: Array.from(hoveredRoi.faceIds), point: localPoint.clone(), normal: hit.face?.normal?.clone(), faceIndex: hitFace ?? undefined }
        : null);
    }
    return;
  }
  if (typeof hitFace !== 'number' || hitFace === tracker.face) return;
  tracker.face = hitFace;
  tracker.selectRoiId = null;
  if (overhangPromoteMode) {
    tracker.source = 'other';
    const snap = getIslandAnalysisSnapshot(modelId);
    const compIdx = ownGeom && snap && snap.overhangIslands.length > 0
      ? getOrBuildOverhangComponentIndex(ownGeom, snap.overhangIslands, mesh.matrixWorld)
      : null;
    const cId = compIdx ? compIdx.faceToComponent[hitFace] : -1;
    tracker.overhangValid = Boolean(compIdx && cId >= 0);
    const faceIds = compIdx && cId >= 0 ? compIdx.components[cId].faceIds : [];
    setPainterHoverState({ modelId, faceIds, point: localPoint.clone(), normal: hit.face?.normal?.clone(), faceIndex: hitFace });
    return;
  }
  tracker.overhangValid = false;
  if (!tracker.smartFillCache) tracker.smartFillCache = new SmartFillHoverCache();
  const res = computeCursorHoverFaces(brush, hitFace, mesh, tracker.smartFillCache);
  if (res.cacheHit && tracker.source === 'smartFill') return;
  tracker.source = isSmartFillBrushShape(brush.shape) ? 'smartFill' : 'other';
  setPainterHoverState({
    modelId, faceIds: res.faceIds, point: localPoint.clone(),
    normal: hit.face?.normal?.clone(), faceIndex: hitFace, truncated: res.truncated,
    topologyStamp: ownGeom ? captureGeometryTopologyStamp(ownGeom) : null,
    brushSignature: formatSmartFillHoverSignature(brush),
  });
}
