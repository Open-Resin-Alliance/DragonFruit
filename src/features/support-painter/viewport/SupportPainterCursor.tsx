'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { getSceneClip } from '@/features/slicing/sceneClipStore';
import { getCachedClipAwareMeshHit } from '../brushes/clipAwareRaycast';
import { getOrBuildAdjacencyMap, getOrScheduleMacroNormals } from '../brushes/meshAdjacency';
import { matchesGeometryTopologyStamp, mmPerMeshUnit, resolvePainterGeometry } from '../core/geometryUtils';
import { DEFAULT_COLOR_SLOTS, isSmartFillBrushShape } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { isSupportPainterStrokeActive } from '../state/strokeLock';
import {
  applyCanvasCursor,
  clearCursorHoverTracker,
  createCursorHoverTracker,
  createDynamicLineGeometry,
  createPreviewLineBundle,
  createUnitCircleLoopGeometry,
  CURSOR_RENDER_ORDER,
  disposePreviewLineBundle,
  hidePreviewOverlays,
  resolvePainterCanvasCursor,
  setPreviewLineBundleColor,
  syncStationaryCursorHover,
  updateChalkRubberBand,
  updateCursorAnchorPins,
  updateLassoRubberBands,
  updateSphereRimNode,
} from './cursorPreviewHelpers';
import {
  createIdleGateSnapshot,
  hideCursorNodes,
  isPointReticleShape,
  matchesIdleGate,
  STAMP2D_MAX_LOOP_VERTS,
  syncAndDiffCameraMatrices,
  updateCursorNodes,
  updateStamp2DCursorLoop,
  writeIdleGate,
  type IdleGateSnapshot,
} from './cursorReticleMath';
import { getNdcFromClientPoint } from './strokeSamplingHelpers';
import { isViewportCameraMoving } from './viewportCameraMotion';
import {
  getPainterLiveClientPointer,
  setPainterLiveClientPointer,
  useEphemeralEraseHeld,
  useLassoPreviewState,
  useOverhangPromoteMode,
} from './viewportHoverState';

export * from './cursorReticleMath';
export { computeCursorHoverFaces } from './cursorPreviewHelpers';

export interface SupportPainterCursorProps {
  modelId: string;
  meshRef: React.RefObject<THREE.Mesh | null>;
  position?: [number, number, number] | THREE.Vector3;
  visible?: boolean;
}

const Z_UP = new THREE.Vector3(0, 0, 1);
const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};
const NO_STENCIL_USER_DATA = { noStencil: true } as const;
const _invMatrix = new THREE.Matrix4();
const _localPoint = new THREE.Vector3();

export const SupportPainterCursor: React.FC<SupportPainterCursorProps> = ({
  modelId,
  meshRef,
  position,
  visible = true,
}) => {
  const { camera, gl, raycaster, size, frameloop, invalidate } = useThree();
  const pointerPosRef = useRef<THREE.Vector2 | null>(null);
  const pointerButtonsRef = useRef(0);
  const lastCursorRef = useRef('');
  const cursorGroupRef = useRef<THREE.Group>(null);
  const centerDotGroupRef = useRef<THREE.Group>(null);
  const stampLoopRef = useRef<THREE.LineLoop>(null);
  const sphereRimRef = useRef<THREE.LineLoop>(null);
  const chalkPinGroupRef = useRef<THREE.Group>(null);
  const lassoPinsGroupRef = useRef<THREE.Group>(null);
  const ringMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const areaRingMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const hoverTrackerRef = useRef(createCursorHoverTracker());
  const idleGateRef = useRef<IdleGateSnapshot | null>(null);
  const prevCamWorldRef = useRef<Float64Array | null>(null);
  const prevCamProjRef = useRef<Float64Array | null>(null);
  const wasCameraMovingRef = useRef(false);

  const stampLoopGeo = useMemo(() => createDynamicLineGeometry(STAMP2D_MAX_LOOP_VERTS), []);
  const unitCircleGeo = useMemo(() => createUnitCircleLoopGeometry(48), []);
  const previewLines = useMemo(() => createPreviewLineBundle(), []);

  useEffect(() => () => {
    stampLoopGeo.dispose();
    unitCircleGeo.dispose();
    disposePreviewLineBundle(previewLines);
  }, [previewLines, stampLoopGeo, unitCircleGeo]);

  const brush = useSupportPainterStore((s) => s.brush);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const slots = useSupportPainterStore((s) => (s.currentModelId === modelId ? s.slots : (s.slotsByModel.get(modelId) ?? DEFAULT_COLOR_SLOTS)));
  const activeSlotId = useSupportPainterStore((s) => (s.currentModelId === modelId ? s.activeSlotId : (s.activeSlotIdByModel.get(modelId) ?? 1)));
  const chalkAnchor = useSupportPainterStore((s) => s.chalkAnchor);
  const eyedropperActive = useSupportPainterStore((s) => s.eyedropper.active);

  const lassoSession = useLassoPreviewState(modelId);
  const ephemeralEraseHeld = useEphemeralEraseHeld();
  const overhangPromoteMode = useOverhangPromoteMode();

  const activeSlot = slots.find((s) => s.id === activeSlotId);
  const activeSlotLocked = Boolean(activeSlot?.locked);
  const isErasePreview = brush.toolMode === 'erase' || (brush.toolMode === 'paint' && ephemeralEraseHeld);
  const brushColor = isErasePreview ? '#FF2222' : (activeSlot?.color ?? '#38BDF8');
  const isSelectOrEyedropper = brush.toolMode === 'select' || brush.toolMode === 'eyedropper' || eyedropperActive;
  const isPointReticle = overhangPromoteMode || isSelectOrEyedropper || isPointReticleShape(brush.shape);
  const reticleColor = overhangPromoteMode ? '#FFA500' : (isSelectOrEyedropper ? '#38BDF8' : brushColor);

  useEffect(() => {
    setPreviewLineBundleColor(previewLines, brushColor);
  }, [brushColor, previewLines]);

  const chalkQuaternion = useMemo(() => {
    if (!chalkAnchor) return new THREE.Quaternion();
    const n = chalkAnchor.normal.clone();
    return new THREE.Quaternion().setFromUnitVectors(Z_UP, n.lengthSq() < 1e-8 ? Z_UP : n.normalize());
  }, [chalkAnchor]);

  useEffect(() => {
    clearCursorHoverTracker(hoverTrackerRef.current, currentModelId === modelId);
    if (idleGateRef.current) idleGateRef.current.valid = false;
    if (frameloop === 'demand') invalidate();
  }, [brush, chalkAnchor, currentModelId, eyedropperActive, frameloop, invalidate, modelId, overhangPromoteMode]);

  useEffect(() => {
    const canvas = gl.domElement;
    const tracker = hoverTrackerRef.current;
    const hideAll = () => {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      hidePreviewOverlays(previewLines.chalkLine, previewLines.lassoPoly, previewLines.lassoClose, sphereRimRef.current);
    };
    if (!visible) {
      pointerPosRef.current = null;
      pointerButtonsRef.current = 0;
      applyCanvasCursor(canvas, '', lastCursorRef);
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideAll();
      clearCursorHoverTracker(tracker, currentModelId === modelId);
      return;
    }

    const live = getPainterLiveClientPointer();
    if (live.onCanvas) {
      const seeded = getNdcFromClientPoint(canvas, live.x, live.y, pointerPosRef.current ?? new THREE.Vector2());
      if (seeded) {
        pointerPosRef.current = seeded;
        if (frameloop === 'demand') invalidate();
      }
    }

    const onPointerUpdate = (e: PointerEvent) => {
      pointerButtonsRef.current = e.buttons;
      setPainterLiveClientPointer(e.clientX, e.clientY, true);
      const target = pointerPosRef.current ?? new THREE.Vector2();
      const ndc = getNdcFromClientPoint(canvas, e.clientX, e.clientY, target);
      if (ndc) pointerPosRef.current = ndc;
      if (frameloop === 'demand') invalidate();
    };
    const onLeave = () => {
      pointerPosRef.current = null;
      pointerButtonsRef.current = 0;
      setPainterLiveClientPointer(0, 0, false);
      applyCanvasCursor(canvas, '', lastCursorRef);
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideAll();
      clearCursorHoverTracker(tracker, true);
    };

    canvas.addEventListener('pointerenter', onPointerUpdate);
    canvas.addEventListener('pointermove', onPointerUpdate);
    canvas.addEventListener('pointerdown', onPointerUpdate);
    canvas.addEventListener('pointerup', onPointerUpdate);
    canvas.addEventListener('pointerleave', onLeave);
    return () => {
      canvas.removeEventListener('pointerenter', onPointerUpdate);
      canvas.removeEventListener('pointermove', onPointerUpdate);
      canvas.removeEventListener('pointerdown', onPointerUpdate);
      canvas.removeEventListener('pointerup', onPointerUpdate);
      canvas.removeEventListener('pointerleave', onLeave);
      applyCanvasCursor(canvas, '', lastCursorRef);
      clearCursorHoverTracker(tracker, true);
    };
  }, [currentModelId, frameloop, gl.domElement, invalidate, modelId, previewLines, visible]);

  useFrame((frameState) => {
    const hideAll = () => {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      hidePreviewOverlays(previewLines.chalkLine, previewLines.lassoPoly, previewLines.lassoClose, sphereRimRef.current);
    };
    if (!visible) { hideAll(); return; }

    const strokeActive = isSupportPainterStrokeActive();
    if (ringMatRef.current) ringMatRef.current.opacity = 0.75 + 0.25 * Math.sin(frameState.clock.getElapsedTime() * 8.0);
    if (areaRingMatRef.current) areaRingMatRef.current.opacity = strokeActive ? 0.45 : 0.92;

    const mesh = meshRef.current;
    camera.updateMatrixWorld();
    const camW = camera.matrixWorld.elements;
    const camP = camera.projectionMatrix.elements;
    const wDiff = syncAndDiffCameraMatrices(prevCamWorldRef.current, camW, true);
    prevCamWorldRef.current = wDiff.next;
    const pDiff = syncAndDiffCameraMatrices(prevCamProjRef.current, camP, false);
    prevCamProjRef.current = pDiff.next;

    const tracker = hoverTrackerRef.current;
    // Tier 1: Active RMB/MMB drag -> hide 3D reticles & restore viewport cursor
    if ((pointerButtonsRef.current & 6) !== 0) {
      if (idleGateRef.current) idleGateRef.current.valid = false;
      clearCursorHoverTracker(tracker, false);
      hideAll();
      applyCanvasCursor(gl.domElement, '', lastCursorRef);
      return;
    }

    const cameraInMotion = isViewportCameraMoving() || wDiff.changed || pDiff.changed;
    if (wasCameraMovingRef.current && !cameraInMotion && frameloop === 'demand') invalidate();
    wasCameraMovingRef.current = cameraInMotion;
    if (cameraInMotion) {
      if (idleGateRef.current) idleGateRef.current.valid = false;
      tracker.face = null;
      tracker.selectRoiId = null;
    }

    if (mesh) {
      mesh.updateWorldMatrix(true, false);
      updateCursorAnchorPins(
        mesh, camera, size.height,
        chalkPinGroupRef.current, chalkAnchor?.point ?? null,
        lassoPinsGroupRef.current, lassoSession, pointerPosRef.current,
      );
    }

    const pointerPos = pointerPosRef.current;
    const ownGeom = resolvePainterGeometry(mesh);
    if (!pointerPos || !mesh || !ownGeom) {
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideAll();
      clearCursorHoverTracker(tracker, true);
      return;
    }

    const clip = getSceneClip();
    if (!cameraInMotion) {
      if (!idleGateRef.current) idleGateRef.current = createIdleGateSnapshot();
      const gate = idleGateRef.current;
      const meshW = mesh.matrixWorld.elements;
      const activeNormalsRef = isSmartFillBrushShape(brush.shape) && brush.useMacroNormals
        ? getOrScheduleMacroNormals(getOrBuildAdjacencyMap(ownGeom)).normals
        : null;
      if (matchesIdleGate(gate, mesh, pointerPos, brush, activeNormalsRef, clip.lower, clip.upper, activeSlotId, overhangPromoteMode, strokeActive, camW, camP, meshW)) {
        return;
      }
      if (gate.normalsRef !== activeNormalsRef || !matchesGeometryTopologyStamp(gate.geomStamp, ownGeom)) {
        tracker.face = null;
        tracker.selectRoiId = null;
      }
      writeIdleGate(gate, mesh, pointerPos, brush, activeNormalsRef, clip.lower, clip.upper, activeSlotId, overhangPromoteMode, strokeActive, camW, camP, meshW);
    }

    const hit = getCachedClipAwareMeshHit(raycaster, mesh, pointerPos.x, pointerPos.y, camera, clip.lower, clip.upper);
    if (!hit) {
      hideAll();
      clearCursorHoverTracker(tracker, true);
      applyCanvasCursor(gl.domElement, resolvePainterCanvasCursor({
        activeDrag: false, toolMode: brush.toolMode, eyedropperActive, overhangPromoteMode,
        overMesh: false, activeSlotLocked, ephemeralEraseHeld, hoveringValidOverhang: false, hoveringPaintedRoi: false,
      }), lastCursorRef);
      return;
    }

    _invMatrix.copy(mesh.matrixWorld).invert();
    _localPoint.copy(hit.point).applyMatrix4(_invMatrix);
    updateChalkRubberBand(previewLines.chalkLine, chalkAnchor?.point ?? null, _localPoint);
    updateLassoRubberBands(previewLines.lassoPoly, previewLines.lassoClose, lassoSession?.localPoints ?? null, _localPoint);

    const brushRadiusLocal = Math.max(0.01, brush.radiusMm / mmPerMeshUnit(mesh));
    if (!isPointReticle && brush.shape === 'stamp2d') {
      updateCursorNodes(null, centerDotGroupRef.current, _localPoint, hit.point, brushRadiusLocal, false, brush.shape, mesh, camera, size.height, hit.face?.normal);
      if (cursorGroupRef.current?.visible) cursorGroupRef.current.visible = false;
      updateSphereRimNode(sphereRimRef.current, false, _localPoint, brushRadiusLocal, mesh, camera);
      updateStamp2DCursorLoop(stampLoopRef.current, stampLoopGeo, hit, mesh, camera, brush, _invMatrix);
    } else {
      if (stampLoopRef.current?.visible) stampLoopRef.current.visible = false;
      updateCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, _localPoint, hit.point, brushRadiusLocal, isPointReticle, brush.shape, mesh, camera, size.height, hit.face?.normal);
      updateSphereRimNode(sphereRimRef.current, !isPointReticle && brush.shape === 'sphere', _localPoint, brushRadiusLocal, mesh, camera);
    }

    // Tier 2: Camera moving (wheel zoom / coast) or active stroke -> keep reticle glued, skip expensive floods
    if (cameraInMotion || strokeActive) {
      if (strokeActive) clearCursorHoverTracker(tracker, true);
    } else {
      syncStationaryCursorHover(tracker, modelId, mesh, hit, _localPoint, brush, overhangPromoteMode, eyedropperActive);
    }

    applyCanvasCursor(gl.domElement, resolvePainterCanvasCursor({
      activeDrag: false, toolMode: brush.toolMode, eyedropperActive, overhangPromoteMode,
      overMesh: true, activeSlotLocked, ephemeralEraseHeld,
      hoveringValidOverhang: tracker.overhangValid,
      hoveringPaintedRoi: tracker.selectRoiId !== null,
    }), lastCursorRef);
  });

  return (
    <group position={position} visible={visible} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
      <group ref={cursorGroupRef} visible={false} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
        {isPointReticle ? (
          <>
            <mesh scale={1.0} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.reticleOuter} userData={NO_STENCIL_USER_DATA}>
              <circleGeometry args={[1, 28]} />
              <meshBasicMaterial color="#0B0F14" transparent opacity={0.88} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
            <mesh scale={0.78} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.reticleMid} userData={NO_STENCIL_USER_DATA}>
              <circleGeometry args={[1, 28]} />
              <meshBasicMaterial color="#FFFFFF" transparent opacity={0.96} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
            <mesh scale={0.58} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.reticleCore} userData={NO_STENCIL_USER_DATA}>
              <circleGeometry args={[1, 28]} />
              <meshBasicMaterial color={reticleColor} transparent opacity={1.0} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
          </>
        ) : brush.shape === 'sphere' ? (
          <mesh raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.sphere} userData={NO_STENCIL_USER_DATA}>
            <sphereGeometry args={[1, 24, 24]} />
            <meshBasicMaterial color={reticleColor} transparent opacity={0.28} depthTest={false} depthWrite={false} toneMapped={false} />
          </mesh>
        ) : (
          <>
            {brush.shape === 'circle' && (
              <mesh raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.areaFill} userData={NO_STENCIL_USER_DATA}>
                <circleGeometry args={[1, 48]} />
                <meshBasicMaterial color={reticleColor} transparent opacity={0.32} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
              </mesh>
            )}
            <mesh raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.areaRing} userData={NO_STENCIL_USER_DATA}>
              <ringGeometry args={[0.92, 1, 48]} />
              <meshBasicMaterial ref={areaRingMatRef} color={reticleColor} transparent opacity={0.92} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
            <lineLoop geometry={unitCircleGeo} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.areaOutline} userData={NO_STENCIL_USER_DATA}>
              <lineBasicMaterial color={reticleColor} transparent opacity={0.96} depthTest={false} depthWrite={false} toneMapped={false} />
            </lineLoop>
          </>
        )}
      </group>

      <lineLoop ref={sphereRimRef} geometry={unitCircleGeo} visible={false} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.sphereRim} userData={NO_STENCIL_USER_DATA}>
        <lineBasicMaterial color={reticleColor} transparent opacity={0.96} depthTest={false} depthWrite={false} toneMapped={false} />
      </lineLoop>

      {!isPointReticle && (
        <group ref={centerDotGroupRef} visible={false} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
          <mesh scale={1.0} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.centerDotOuter} userData={NO_STENCIL_USER_DATA}>
            <circleGeometry args={[1, 20]} />
            <meshBasicMaterial color="#0B0F14" transparent opacity={0.85} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
          <mesh scale={0.62} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.centerDotInner} userData={NO_STENCIL_USER_DATA}>
            <circleGeometry args={[1, 20]} />
            <meshBasicMaterial color={reticleColor} transparent opacity={0.96} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
        </group>
      )}

      <lineLoop ref={stampLoopRef} geometry={stampLoopGeo} visible={false} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.stampLoop} userData={NO_STENCIL_USER_DATA}>
        <lineBasicMaterial color={reticleColor} transparent opacity={0.95} depthTest={false} depthWrite={false} toneMapped={false} />
      </lineLoop>

      {visible && chalkAnchor && (
        <group ref={chalkPinGroupRef} position={chalkAnchor.point} quaternion={chalkQuaternion} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
          <mesh position={[0, 0, 0.02]} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.pinRing} userData={NO_STENCIL_USER_DATA}>
            <ringGeometry args={[0.75, 1.0, 32]} />
            <meshBasicMaterial ref={ringMatRef} color={brushColor} transparent opacity={0.85} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
          <mesh position={[0, 0, 0.05]} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.pinDot} userData={NO_STENCIL_USER_DATA}>
            <sphereGeometry args={[0.45, 16, 16]} />
            <meshBasicMaterial color="#FFFFFF" depthTest={false} depthWrite={false} toneMapped={false} />
          </mesh>
        </group>
      )}

      {visible && lassoSession && (
        <group ref={lassoPinsGroupRef} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
          {lassoSession.localPoints.map((pt, idx) => (
            <mesh key={idx} position={pt} raycast={NOOP_RAYCAST} renderOrder={CURSOR_RENDER_ORDER.pinDot} userData={NO_STENCIL_USER_DATA}>
              <sphereGeometry args={[1, 12, 12]} />
              <meshBasicMaterial color={idx === 0 ? '#FFFFFF' : brushColor} depthTest={false} depthWrite={false} toneMapped={false} />
            </mesh>
          ))}
        </group>
      )}

      <primitive object={previewLines.chalkLine} />
      <primitive object={previewLines.lassoPoly} />
      <primitive object={previewLines.lassoClose} />
    </group>
  );
};
