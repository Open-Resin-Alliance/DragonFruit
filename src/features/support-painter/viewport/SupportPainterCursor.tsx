'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Line } from '@react-three/drei';
import { getSceneClip } from '@/features/slicing/sceneClipStore';
import { getIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { getCachedClipAwareMeshHit } from '../brushes/clipAwareRaycast';
import { getOrBuildAdjacencyMap, getOrScheduleMacroNormals } from '../brushes/meshAdjacency';
import { SmartFillHoverCache } from '../brushes/smartFillHoverCache';
import { buildCameraTangentFrame } from '../brushes/stamp2dClassifiers';
import { mmPerMeshUnit } from '../core/geometryUtils';
import { DEFAULT_COLOR_SLOTS, isSmartFillBrushShape, type BrushSettings } from '../core/types';
import { getOrBuildOverhangComponentIndex } from '../state/islandPromotion';
import { useSupportPainterStore } from '../state/store';
import { isSupportPainterStrokeActive } from '../state/strokeLock';
import {
  createIdleGateSnapshot,
  fillStamp2DCursorLoopPositions,
  hideCursorNodes,
  isPointReticleShape,
  matchesIdleGate,
  STAMP2D_MAX_LOOP_VERTS,
  updateCursorNodes,
  writeIdleGate,
  type IdleGateSnapshot,
} from './cursorReticleMath';
import {
  setPainterHoverState,
  useEphemeralEraseHeld,
  useLassoPreviewState,
  useOverhangPromoteMode,
} from './viewportHoverState';
import { getNdcFromClientPoint } from './strokeSamplingHelpers';
import { isViewportCameraMoving } from './viewportCameraMotion';

export * from './cursorReticleMath';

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
const _normalMat = new THREE.Matrix3();
const _localPoint = new THREE.Vector3();
const _hitWorldNormal = new THREE.Vector3();
const _camRight = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _camFwd = new THREE.Vector3();

function syncAndDiffMat16(prev: Float32Array | null, curr: ArrayLike<number>): { next: Float32Array; changed: boolean } {
  if (!prev) {
    const next = new Float32Array(16);
    for (let i = 0; i < 16; i++) next[i] = curr[i];
    return { next, changed: false };
  }
  let changed = false;
  for (let i = 0; i < 16; i++) {
    if (Math.abs(prev[i] - curr[i]) > 1e-6) {
      changed = true;
      prev[i] = curr[i];
    }
  }
  return { next: prev, changed };
}

export function computeCursorHoverFaces(
  brush: BrushSettings, hitFace: number, mesh: THREE.Mesh, smartFillCache: SmartFillHoverCache,
): { faceIds: number[]; cacheHit: boolean; truncated: boolean } {
  if (brush.toolMode === 'select' || brush.toolMode === 'eyedropper' || useSupportPainterStore.getState().eyedropper.active) {
    return { faceIds: [], cacheHit: false, truncated: false };
  }
  if (isSmartFillBrushShape(brush.shape)) {
    const effectiveBrush = brush.shape === 'smartFill' ? { ...brush, smartFillMode: 'planar' as const } : brush;
    const map = getOrBuildAdjacencyMap(mesh.geometry);
    const res = smartFillCache.query({
      geometryUuid: mesh.geometry.uuid, map, hitFace, brush: effectiveBrush, matrixWorld: mesh.matrixWorld,
    });
    return { faceIds: res.faces, cacheHit: res.cacheHit, truncated: res.truncated };
  }
  return { faceIds: brush.shape === 'facet' ? [hitFace] : [], cacheHit: false, truncated: false };
}

export const SupportPainterCursor: React.FC<SupportPainterCursorProps> = ({
  modelId,
  meshRef,
  position,
  visible = true,
}) => {
  const { camera, gl, raycaster, size } = useThree();
  const pointerPosRef = useRef<THREE.Vector2 | null>(null);
  const cursorGroupRef = useRef<THREE.Group>(null);
  const centerDotGroupRef = useRef<THREE.Group>(null);
  const stampLoopRef = useRef<THREE.LineLoop>(null);
  const chalkPinGroupRef = useRef<THREE.Group>(null);
  const ringMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const areaRingMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const lastHoverFaceRef = useRef<number | null>(null);
  const lastHoverSourceRef = useRef<'smartFill' | 'other' | null>(null);
  const smartFillCacheRef = useRef<SmartFillHoverCache | null>(null);
  const idleGateRef = useRef<IdleGateSnapshot | null>(null);
  const prevCamWorldRef = useRef<Float32Array | null>(null);
  const prevCamProjRef = useRef<Float32Array | null>(null);
  const [liveHoverPoint, setLiveHoverPoint] = useState<THREE.Vector3 | null>(null);
  const stampLoopGeo = useMemo(() => {
    const geo = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(new Float32Array(STAMP2D_MAX_LOOP_VERTS * 3), 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', attr);
    geo.setDrawRange(0, 0);
    return geo;
  }, []);
  useEffect(() => () => { stampLoopGeo.dispose(); }, [stampLoopGeo]);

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
  const isErasePreview = brush.toolMode === 'erase' || (brush.toolMode === 'paint' && ephemeralEraseHeld);
  const brushColor = isErasePreview ? '#FF2222' : (activeSlot?.color ?? '#38BDF8');
  const isPointReticle = overhangPromoteMode || isPointReticleShape(brush.shape);
  const showCursor = !eyedropperActive && (overhangPromoteMode || (brush.toolMode !== 'select' && brush.toolMode !== 'eyedropper'));
  const reticleColor = overhangPromoteMode ? '#FFA500' : brushColor;
  const needsLiveHover = Boolean(visible && (chalkAnchor || (lassoSession && lassoSession.localPoints.length > 0)));
  const hoverPoint = needsLiveHover ? liveHoverPoint : null;

  const chalkQuaternion = useMemo(() => {
    if (!chalkAnchor) return new THREE.Quaternion();
    const n = chalkAnchor.normal.clone();
    return new THREE.Quaternion().setFromUnitVectors(Z_UP, n.lengthSq() < 1e-8 ? Z_UP : n.normalize());
  }, [chalkAnchor]);

  useEffect(() => {
    lastHoverFaceRef.current = null;
    lastHoverSourceRef.current = null;
    if (idleGateRef.current) idleGateRef.current.valid = false;
  }, [brush, eyedropperActive, modelId, overhangPromoteMode]);

  useEffect(() => {
    if (!visible) {
      pointerPosRef.current = null;
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      if (lastHoverFaceRef.current !== null) {
        lastHoverFaceRef.current = null;
        lastHoverSourceRef.current = null;
        if (currentModelId === modelId) setPainterHoverState(null);
      }
      return;
    }

    const canvas = gl.domElement;
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 6) !== 0 || isViewportCameraMoving()) return;
      const target = pointerPosRef.current ?? new THREE.Vector2();
      const ndc = getNdcFromClientPoint(canvas, e.clientX, e.clientY, target);
      if (!ndc) return;
      pointerPosRef.current = ndc;
    };
    const onLeave = () => {
      pointerPosRef.current = null;
      if (idleGateRef.current) idleGateRef.current.valid = false;
      setLiveHoverPoint(null);
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; lastHoverSourceRef.current = null; setPainterHoverState(null); }
    };

    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerleave', onLeave);
    return () => {
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; lastHoverSourceRef.current = null; setPainterHoverState(null); }
    };
  }, [currentModelId, gl.domElement, modelId, visible]);

  useFrame((frameState) => {
    if (!visible) {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      return;
    }
    const strokeActive = isSupportPainterStrokeActive();
    if (ringMatRef.current) ringMatRef.current.opacity = 0.75 + 0.25 * Math.sin(frameState.clock.getElapsedTime() * 8.0);
    if (areaRingMatRef.current) areaRingMatRef.current.opacity = strokeActive ? 0.45 : 0.92;

    const mesh = meshRef.current;
    if (chalkPinGroupRef.current && mesh) {
      chalkPinGroupRef.current.scale.setScalar(Math.max(0.01, brush.radiusMm / mmPerMeshUnit(mesh)));
    }
    camera.updateMatrixWorld();
    const camW = camera.matrixWorld.elements;
    const camP = camera.projectionMatrix.elements;
    const wDiff = syncAndDiffMat16(prevCamWorldRef.current, camW);
    prevCamWorldRef.current = wDiff.next;
    const pDiff = syncAndDiffMat16(prevCamProjRef.current, camP);
    prevCamProjRef.current = pDiff.next;
    if (isViewportCameraMoving() || wDiff.changed || pDiff.changed) {
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      return;
    }

    const pointerPos = pointerPosRef.current;
    if (!pointerPos || !mesh || !mesh.geometry) {
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; setPainterHoverState(null); }
      return;
    }

    mesh.updateMatrixWorld();
    const clip = getSceneClip();
    if (!idleGateRef.current) idleGateRef.current = createIdleGateSnapshot();
    const gate = idleGateRef.current;
    const meshW = mesh.matrixWorld.elements;
    const activeNormalsRef = isSmartFillBrushShape(brush.shape) && brush.useMacroNormals
      ? getOrScheduleMacroNormals(getOrBuildAdjacencyMap(mesh.geometry)).normals
      : null;

    if (matchesIdleGate(gate, mesh, pointerPos, brush, activeNormalsRef, clip.lower, clip.upper, activeSlotId, overhangPromoteMode, strokeActive, camW, camP, meshW)) {
      return;
    }
    if (gate.normalsRef !== activeNormalsRef) lastHoverFaceRef.current = null;
    writeIdleGate(gate, mesh, pointerPos, brush, activeNormalsRef, clip.lower, clip.upper, activeSlotId, overhangPromoteMode, strokeActive, camW, camP, meshW);

    const hit = getCachedClipAwareMeshHit(raycaster, mesh, pointerPos.x, pointerPos.y, camera, clip.lower, clip.upper);
    if (!hit) {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; lastHoverSourceRef.current = null; setPainterHoverState(null); }
      return;
    }

    _invMatrix.copy(mesh.matrixWorld).invert();
    _localPoint.copy(hit.point).applyMatrix4(_invMatrix);

    if (needsLiveHover) {
      const nextPt = _localPoint.clone();
      setLiveHoverPoint((prev) => (!prev || prev.distanceToSquared(nextPt) > 1e-4 ? nextPt : prev));
    }

    const brushRadiusLocal = Math.max(0.01, brush.radiusMm / mmPerMeshUnit(mesh));
    if (showCursor && !isPointReticle && brush.shape === 'stamp2d') {
      updateCursorNodes(null, centerDotGroupRef.current, _localPoint, hit.point, brushRadiusLocal, false, brush.shape, mesh, camera, size.height, hit.face?.normal);
      if (cursorGroupRef.current?.visible) cursorGroupRef.current.visible = false;
      if (stampLoopRef.current) {
        _normalMat.getNormalMatrix(mesh.matrixWorld);
        _hitWorldNormal.copy(hit.face?.normal ?? Z_UP).applyMatrix3(_normalMat).normalize();
        camera.matrixWorld.extractBasis(_camRight, _camUp, _camFwd);
        const frame = buildCameraTangentFrame(_hitWorldNormal, _camRight.normalize(), _camUp.normalize(), brush.stampRotationDeg);
        const posAttr = stampLoopGeo.getAttribute('position') as THREE.BufferAttribute;
        const count = fillStamp2DCursorLoopPositions(posAttr.array as Float32Array, hit.point, frame, brush, _invMatrix);
        stampLoopGeo.setDrawRange(0, count);
        posAttr.needsUpdate = true;
        stampLoopRef.current.visible = count >= 3;
      }
    } else if (showCursor) {
      if (stampLoopRef.current?.visible) stampLoopRef.current.visible = false;
      updateCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, _localPoint, hit.point, brushRadiusLocal, isPointReticle, brush.shape, mesh, camera, size.height, hit.face?.normal);
    } else {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, stampLoopRef.current);
    }

    // Suppress SmartFill / hover flood work during active paint/erase drag strokes
    if (strokeActive) {
      if (lastHoverFaceRef.current !== null) {
        lastHoverFaceRef.current = null;
        lastHoverSourceRef.current = null;
        setPainterHoverState(null);
      }
      return;
    }

    const hitFace = hit.faceIndex;
    if (hitFace !== undefined && hitFace !== null && hitFace !== lastHoverFaceRef.current) {
      lastHoverFaceRef.current = hitFace;
      if (overhangPromoteMode) {
        lastHoverSourceRef.current = 'other';
        const snap = getIslandAnalysisSnapshot(modelId);
        const compIdx = snap && snap.overhangIslands.length > 0
          ? getOrBuildOverhangComponentIndex(mesh.geometry, snap.overhangIslands, mesh.matrixWorld)
          : null;
        const cId = compIdx ? compIdx.faceToComponent[hitFace] : -1;
        const faceIds = compIdx && cId >= 0 ? compIdx.components[cId].faceIds : [];
        setPainterHoverState({ modelId, faceIds, point: _localPoint.clone(), normal: hit.face?.normal?.clone(), faceIndex: hitFace });
      } else {
        if (!smartFillCacheRef.current) smartFillCacheRef.current = new SmartFillHoverCache();
        const res = computeCursorHoverFaces(brush, hitFace, mesh, smartFillCacheRef.current);
        if (res.cacheHit && lastHoverSourceRef.current === 'smartFill') return;
        lastHoverSourceRef.current = isSmartFillBrushShape(brush.shape) ? 'smartFill' : 'other';
        setPainterHoverState({
          modelId, faceIds: res.faceIds, point: _localPoint.clone(),
          normal: hit.face?.normal?.clone(), faceIndex: hitFace, truncated: res.truncated,
        });
      }
    }
  });

  const lassoPolyline = useMemo(() => {
    if (!visible || !lassoSession || lassoSession.localPoints.length === 0) return null;
    const pts = hoverPoint ? [...lassoSession.localPoints, hoverPoint] : lassoSession.localPoints;
    return pts.length >= 2 ? pts : null;
  }, [hoverPoint, lassoSession, visible]);

  const lassoCloseSegment = useMemo(() => {
    if (!visible || !lassoSession || lassoSession.localPoints.length < 2 || !hoverPoint) return null;
    return [hoverPoint, lassoSession.localPoints[0]] as [THREE.Vector3, THREE.Vector3];
  }, [hoverPoint, lassoSession, visible]);

  return (
    <group position={position} visible={visible} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
      <group ref={cursorGroupRef} visible={false} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
        {isPointReticle ? (
          <>
            <mesh scale={1.0} raycast={NOOP_RAYCAST} renderOrder={1001} userData={NO_STENCIL_USER_DATA}>
              <circleGeometry args={[1, 28]} />
              <meshBasicMaterial color="#0B0F14" transparent opacity={0.88} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
            <mesh scale={0.78} raycast={NOOP_RAYCAST} renderOrder={1002} userData={NO_STENCIL_USER_DATA}>
              <circleGeometry args={[1, 28]} />
              <meshBasicMaterial color="#FFFFFF" transparent opacity={0.96} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
            <mesh scale={0.58} raycast={NOOP_RAYCAST} renderOrder={1003} userData={NO_STENCIL_USER_DATA}>
              <circleGeometry args={[1, 28]} />
              <meshBasicMaterial color={reticleColor} transparent opacity={1.0} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
          </>
        ) : brush.shape === 'sphere' ? (
          <mesh raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
            <sphereGeometry args={[1, 24, 24]} />
            <meshBasicMaterial color={reticleColor} transparent opacity={0.35} depthTest={false} depthWrite={false} />
          </mesh>
        ) : (
          <>
            {brush.shape === 'circle' && (
              <mesh raycast={NOOP_RAYCAST} renderOrder={999} userData={NO_STENCIL_USER_DATA}>
                <circleGeometry args={[1, 48]} />
                <meshBasicMaterial color={reticleColor} transparent opacity={0.32} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
              </mesh>
            )}
            <mesh raycast={NOOP_RAYCAST} renderOrder={1000} userData={NO_STENCIL_USER_DATA}>
              <ringGeometry args={[0.92, 1, 48]} />
              <meshBasicMaterial ref={areaRingMatRef} color={reticleColor} transparent opacity={0.92} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
            </mesh>
          </>
        )}
      </group>

      {!isPointReticle && brush.shape !== 'sphere' && (
        <group ref={centerDotGroupRef} visible={false} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
          <mesh scale={1.0} raycast={NOOP_RAYCAST} renderOrder={1001} userData={NO_STENCIL_USER_DATA}>
            <circleGeometry args={[1, 20]} />
            <meshBasicMaterial color="#0B0F14" transparent opacity={0.85} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
          <mesh scale={0.62} raycast={NOOP_RAYCAST} renderOrder={1002} userData={NO_STENCIL_USER_DATA}>
            <circleGeometry args={[1, 20]} />
            <meshBasicMaterial color={reticleColor} transparent opacity={0.96} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
        </group>
      )}

      <lineLoop ref={stampLoopRef} geometry={stampLoopGeo} visible={false} raycast={NOOP_RAYCAST} renderOrder={1000} userData={NO_STENCIL_USER_DATA}>
        <lineBasicMaterial color={reticleColor} transparent opacity={0.95} depthTest={false} depthWrite={false} toneMapped={false} />
      </lineLoop>

      {visible && chalkAnchor && (
        <group ref={chalkPinGroupRef} position={chalkAnchor.point} quaternion={chalkQuaternion} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
          <mesh position={[0, 0, 0.02]} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
            <ringGeometry args={[1.05, 1.25, 48]} />
            <meshBasicMaterial ref={ringMatRef} color={brushColor} transparent opacity={0.85} depthTest={false} side={THREE.DoubleSide} />
          </mesh>
          <mesh position={[0, 0, 0.05]} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
            <sphereGeometry args={[0.25, 16, 16]} />
            <meshBasicMaterial color="#FFFFFF" depthTest={false} />
          </mesh>
        </group>
      )}

      {visible && chalkAnchor && hoverPoint && (
        <Line points={[chalkAnchor.point, hoverPoint]} color={brushColor} lineWidth={2.5} dashed dashScale={4} dashSize={6} gapSize={3} depthTest={false} transparent opacity={0.85} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA} />
      )}

      {visible && lassoSession && lassoSession.localPoints.map((pt, idx) => (
        <mesh key={idx} position={pt} raycast={NOOP_RAYCAST} renderOrder={1003} userData={NO_STENCIL_USER_DATA}>
          <sphereGeometry args={[idx === 0 ? 0.45 : 0.3, 12, 12]} />
          <meshBasicMaterial color={idx === 0 ? '#FFFFFF' : brushColor} depthTest={false} />
        </mesh>
      ))}

      {lassoPolyline && (
        <Line points={lassoPolyline} color={brushColor} lineWidth={2.5} depthTest={false} transparent opacity={0.92} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA} />
      )}
      {lassoCloseSegment && (
        <Line points={lassoCloseSegment} color={brushColor} lineWidth={1.75} dashed dashScale={4} dashSize={5} gapSize={3} depthTest={false} transparent opacity={0.6} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA} />
      )}
    </group>
  );
};
