'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Line } from '@react-three/drei';
import { getSceneClip } from '@/features/slicing/sceneClipStore';
import { getIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { getCachedClipAwareMeshHit } from '../brushes/clipAwareRaycast';
import { getOrBuildAdjacencyMap, getOrScheduleMacroNormals } from '../brushes/meshAdjacency';
import { walkSmartSurface } from '../brushes/smartFillFlood';
import { SmartFillHoverCache } from '../brushes/smartFillHoverCache';
import { mmPerMeshUnit } from '../core/geometryUtils';
import { DEFAULT_COLOR_SLOTS, type BrushSettings } from '../core/types';
import { getOrBuildOverhangComponentIndex } from '../state/islandPromotion';
import { useSupportPainterStore } from '../state/store';
import { isSupportPainterStrokeActive } from '../state/strokeLock';
import { hideCursorNodes, isPointReticleShape, updateCursorNodes } from './cursorReticleMath';
import {
  setPainterHoverState,
  useEphemeralEraseHeld,
  useLassoPreviewState,
  useOverhangPromoteMode,
} from './viewportHoverState';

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
const _localPoint = new THREE.Vector3();
const _viewDirWorld = new THREE.Vector3();
const _cameraDirLocal = new THREE.Vector3();

interface IdleGateSnapshot {
  valid: boolean; meshUuid: string; ndcX: number; ndcY: number;
  camWorld: Float64Array; camProj: Float64Array; meshWorld: Float64Array;
  brushShape: BrushSettings['shape']; toolMode: BrushSettings['toolMode']; radiusMm: number;
  smartFillMode: BrushSettings['smartFillMode']; smartSurface: boolean; smartFillAngleDeg: number;
  overhangOnly: boolean; overhangAngleDeg: number; ridgeAngleDeg: number | undefined;
  ridgeConvexity: BrushSettings['ridgeConvexity']; useMacroNormals: boolean | undefined;
  normalsRef: Float32Array | null;
  clipLower: number | null; clipUpper: number | null; activeSlotId: number;
  overhangPromoteMode: boolean; strokeActive: boolean;
}

function createIdleGateSnapshot(): IdleGateSnapshot {
  return {
    valid: false, meshUuid: '', ndcX: NaN, ndcY: NaN,
    camWorld: new Float64Array(16), camProj: new Float64Array(16), meshWorld: new Float64Array(16),
    brushShape: 'smartFill', toolMode: 'paint', radiusMm: 0, smartFillMode: 'planar',
    smartSurface: true, smartFillAngleDeg: 0, overhangOnly: false, overhangAngleDeg: 0,
    ridgeAngleDeg: undefined, ridgeConvexity: undefined, useMacroNormals: undefined, normalsRef: null,
    clipLower: null, clipUpper: null, activeSlotId: -1, overhangPromoteMode: false, strokeActive: false,
  };
}

function mat16Eq(a: Float64Array, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

function mat16Set(dst: Float64Array, src: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) dst[i] = src[i];
}

function computeHoverFaces(
  brush: BrushSettings, hitFace: number, hitPointWorld: THREE.Vector3, localPoint: THREE.Vector3,
  rLocal: number, mesh: THREE.Mesh, camera: THREE.Camera, invMatrix: THREE.Matrix4,
  smartFillCache: SmartFillHoverCache,
): { faceIds: number[]; cacheHit: boolean; truncated: boolean } {
  if (brush.toolMode === 'select' || brush.toolMode === 'eyedropper') return { faceIds: [], cacheHit: false, truncated: false };
  if (brush.shape === 'circle' && brush.smartSurface) {
    _viewDirWorld.subVectors(hitPointWorld, camera.position).normalize();
    _cameraDirLocal.copy(_viewDirWorld).transformDirection(invMatrix).normalize();
    const walked = walkSmartSurface(hitFace, rLocal, localPoint.clone(), mesh, {
      dihedralAngleDeg: brush.dihedralAngleDeg, cameraDir: _cameraDirLocal,
      overhangOnly: brush.overhangOnly, overhangAngleDeg: brush.overhangAngleDeg, useMacroNormals: brush.useMacroNormals,
    });
    return { faceIds: Array.from(new Set([...walked.faceIds, ...walked.boundaryFaceIds])), cacheHit: false, truncated: false };
  }
  if (brush.shape === 'smartFill') {
    const map = getOrBuildAdjacencyMap(mesh.geometry);
    const res = smartFillCache.query({
      geometryUuid: mesh.geometry.uuid, map, hitFace, brush, matrixWorld: mesh.matrixWorld,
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
  const chalkPinGroupRef = useRef<THREE.Group>(null);
  const ringMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const areaRingMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const lastHoverFaceRef = useRef<number | null>(null);
  const lastHoverSourceRef = useRef<'smartFill' | 'other' | null>(null);
  const smartFillCacheRef = useRef<SmartFillHoverCache | null>(null);
  const idleGateRef = useRef<IdleGateSnapshot | null>(null);
  const [liveHoverPoint, setLiveHoverPoint] = useState<THREE.Vector3 | null>(null);

  const brush = useSupportPainterStore((s) => s.brush);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const slots = useSupportPainterStore((s) => (s.currentModelId === modelId ? s.slots : (s.slotsByModel.get(modelId) ?? DEFAULT_COLOR_SLOTS)));
  const activeSlotId = useSupportPainterStore((s) => (s.currentModelId === modelId ? s.activeSlotId : (s.activeSlotIdByModel.get(modelId) ?? 1)));
  const chalkAnchor = useSupportPainterStore((s) => s.chalkAnchor);

  const lassoSession = useLassoPreviewState(modelId);
  const ephemeralEraseHeld = useEphemeralEraseHeld();
  const overhangPromoteMode = useOverhangPromoteMode();

  const activeSlot = slots.find((s) => s.id === activeSlotId);
  const isErasePreview = brush.toolMode === 'erase' || (brush.toolMode === 'paint' && ephemeralEraseHeld);
  const brushColor = isErasePreview ? '#FF2222' : (activeSlot?.color ?? '#38BDF8');
  const isPointReticle = overhangPromoteMode || isPointReticleShape(brush.shape);
  const showCursor = overhangPromoteMode || (brush.toolMode !== 'select' && brush.toolMode !== 'eyedropper');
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
  }, [brush, modelId, overhangPromoteMode]);

  useEffect(() => {
    if (!visible) {
      pointerPosRef.current = null;
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current);
      if (lastHoverFaceRef.current !== null) {
        lastHoverFaceRef.current = null;
        lastHoverSourceRef.current = null;
        if (currentModelId === modelId) setPainterHoverState(null);
      }
      return;
    }

    const canvas = gl.domElement;
    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      if (!pointerPosRef.current) pointerPosRef.current = new THREE.Vector2(x, y);
      else pointerPosRef.current.set(x, y);
    };
    const onLeave = () => {
      pointerPosRef.current = null;
      if (idleGateRef.current) idleGateRef.current.valid = false;
      setLiveHoverPoint(null);
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current);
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
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current);
      return;
    }
    const strokeActive = isSupportPainterStrokeActive();
    if (ringMatRef.current) ringMatRef.current.opacity = 0.75 + 0.25 * Math.sin(frameState.clock.getElapsedTime() * 8.0);
    if (areaRingMatRef.current) areaRingMatRef.current.opacity = strokeActive ? 0.45 : 0.92;

    const mesh = meshRef.current;
    if (chalkPinGroupRef.current && mesh) {
      chalkPinGroupRef.current.scale.setScalar(Math.max(0.01, brush.radiusMm / mmPerMeshUnit(mesh)));
    }
    const pointerPos = pointerPosRef.current;
    if (!pointerPos || !mesh || !mesh.geometry) {
      if (idleGateRef.current) idleGateRef.current.valid = false;
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current);
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; setPainterHoverState(null); }
      return;
    }

    mesh.updateMatrixWorld();
    camera.updateMatrixWorld();
    const clip = getSceneClip();
    if (!idleGateRef.current) idleGateRef.current = createIdleGateSnapshot();
    const gate = idleGateRef.current;

    const camW = camera.matrixWorld.elements;
    const camP = camera.projectionMatrix.elements;
    const meshW = mesh.matrixWorld.elements;

    const activeNormalsRef = brush.shape === 'smartFill' && brush.useMacroNormals
      ? getOrScheduleMacroNormals(getOrBuildAdjacencyMap(mesh.geometry)).normals
      : null;

    // Stationary idle gate: skip raycast & hover work when pointer, camera, mesh, brush, clip & stroke state are unchanged
    if (
      gate.valid &&
      gate.meshUuid === mesh.uuid &&
      gate.ndcX === pointerPos.x &&
      gate.ndcY === pointerPos.y &&
      gate.brushShape === brush.shape &&
      gate.toolMode === brush.toolMode &&
      gate.radiusMm === brush.radiusMm &&
      gate.smartFillMode === brush.smartFillMode &&
      gate.smartSurface === brush.smartSurface &&
      gate.smartFillAngleDeg === brush.dihedralAngleDeg &&
      gate.overhangOnly === brush.overhangOnly &&
      gate.overhangAngleDeg === brush.overhangAngleDeg &&
      gate.ridgeAngleDeg === brush.ridgeAngleDeg &&
      gate.ridgeConvexity === brush.ridgeConvexity &&
      gate.useMacroNormals === brush.useMacroNormals &&
      gate.normalsRef === activeNormalsRef &&
      gate.clipLower === clip.lower &&
      gate.clipUpper === clip.upper &&
      gate.activeSlotId === activeSlotId &&
      gate.overhangPromoteMode === overhangPromoteMode &&
      gate.strokeActive === strokeActive &&
      mat16Eq(gate.camWorld, camW) &&
      mat16Eq(gate.camProj, camP) &&
      mat16Eq(gate.meshWorld, meshW)
    ) {
      return;
    }

    if (gate.normalsRef !== activeNormalsRef) lastHoverFaceRef.current = null;
    gate.valid = true;
    gate.meshUuid = mesh.uuid;
    gate.ndcX = pointerPos.x;
    gate.ndcY = pointerPos.y;
    gate.brushShape = brush.shape;
    gate.toolMode = brush.toolMode;
    gate.radiusMm = brush.radiusMm;
    gate.smartFillMode = brush.smartFillMode;
    gate.smartSurface = brush.smartSurface;
    gate.smartFillAngleDeg = brush.dihedralAngleDeg;
    gate.overhangOnly = brush.overhangOnly;
    gate.overhangAngleDeg = brush.overhangAngleDeg;
    gate.ridgeAngleDeg = brush.ridgeAngleDeg;
    gate.ridgeConvexity = brush.ridgeConvexity;
    gate.useMacroNormals = brush.useMacroNormals;
    gate.normalsRef = activeNormalsRef;
    gate.clipLower = clip.lower;
    gate.clipUpper = clip.upper;
    gate.activeSlotId = activeSlotId;
    gate.overhangPromoteMode = overhangPromoteMode;
    gate.strokeActive = strokeActive;
    mat16Set(gate.camWorld, camW);
    mat16Set(gate.camProj, camP);
    mat16Set(gate.meshWorld, meshW);

    const hit = getCachedClipAwareMeshHit(raycaster, mesh, pointerPos.x, pointerPos.y, camera, clip.lower, clip.upper);
    if (!hit) {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current);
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
    if (showCursor) {
      updateCursorNodes(cursorGroupRef.current, centerDotGroupRef.current, _localPoint, hit.point, brushRadiusLocal, isPointReticle, brush.shape, mesh, camera, size.height, hit.face?.normal);
    } else {
      hideCursorNodes(cursorGroupRef.current, centerDotGroupRef.current);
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
        const res = computeHoverFaces(brush, hitFace, hit.point, _localPoint, brushRadiusLocal, mesh, camera, _invMatrix, smartFillCacheRef.current);
        if (res.cacheHit && lastHoverSourceRef.current === 'smartFill') return;
        lastHoverSourceRef.current = brush.shape === 'smartFill' ? 'smartFill' : 'other';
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
          <mesh raycast={NOOP_RAYCAST} renderOrder={1000} userData={NO_STENCIL_USER_DATA}>
            <ringGeometry args={[0.92, 1, 48]} />
            <meshBasicMaterial ref={areaRingMatRef} color={reticleColor} transparent opacity={0.92} depthTest={false} depthWrite={false} toneMapped={false} side={THREE.DoubleSide} />
          </mesh>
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
        <Line points={[chalkAnchor.point, hoverPoint]} color={brushColor} lineWidth={2.5} dashed dashScale={4} dashSize={6} gapSize={3} depthTest={false} transparent opacity={0.85} userData={NO_STENCIL_USER_DATA} />
      )}

      {visible && lassoSession && lassoSession.localPoints.map((pt, idx) => (
        <mesh key={idx} position={pt} raycast={NOOP_RAYCAST} renderOrder={1003} userData={NO_STENCIL_USER_DATA}>
          <sphereGeometry args={[idx === 0 ? 0.45 : 0.3, 12, 12]} />
          <meshBasicMaterial color={idx === 0 ? '#FFFFFF' : brushColor} depthTest={false} />
        </mesh>
      ))}

      {lassoPolyline && (
        <Line points={lassoPolyline} color={brushColor} lineWidth={2.5} depthTest={false} transparent opacity={0.92} userData={NO_STENCIL_USER_DATA} />
      )}
      {lassoCloseSegment && (
        <Line points={lassoCloseSegment} color={brushColor} lineWidth={1.75} dashed dashScale={4} dashSize={5} gapSize={3} depthTest={false} transparent opacity={0.6} userData={NO_STENCIL_USER_DATA} />
      )}
    </group>
  );
};
