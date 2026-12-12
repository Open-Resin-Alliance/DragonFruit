'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Line } from '@react-three/drei';
import { getOrBuildAdjacencyMap } from '../brushes/meshAdjacency';
import { walkSmartFill, walkSmartSurface } from '../brushes/smartFillFlood';
import { mmPerMeshUnit } from '../core/geometryUtils';
import { DEFAULT_COLOR_SLOTS, type BrushSettings } from '../core/types';
import { useSupportPainterStore } from '../state/store';
import {
  setPainterHoverState,
  useEphemeralEraseHeld,
  useLassoPreviewState,
  usePainterHoverState,
} from './viewportHoverState';

export interface SupportPainterCursorProps {
  modelId: string;
  meshRef: React.RefObject<THREE.Mesh | null>;
  position?: [number, number, number] | THREE.Vector3;
  visible?: boolean;
}

const Z_UP = new THREE.Vector3(0, 0, 1);
const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};
const _invMatrix = new THREE.Matrix4();
const _localPoint = new THREE.Vector3();
const _viewDirWorld = new THREE.Vector3();
const _cameraDirLocal = new THREE.Vector3();
const _quat = new THREE.Quaternion();

function computeHoverFaces(
  brush: BrushSettings,
  hitFace: number,
  hitPointWorld: THREE.Vector3,
  localPoint: THREE.Vector3,
  rLocal: number,
  mesh: THREE.Mesh,
  camera: THREE.Camera,
  invMatrix: THREE.Matrix4,
): number[] {
  if (brush.toolMode === 'select' || brush.toolMode === 'eyedropper') return [];
  if (brush.shape === 'circle' && brush.smartSurface) {
    _viewDirWorld.subVectors(hitPointWorld, camera.position).normalize();
    _cameraDirLocal.copy(_viewDirWorld).transformDirection(invMatrix).normalize();
    const walked = walkSmartSurface(hitFace, rLocal, localPoint.clone(), mesh, {
      dihedralAngleDeg: brush.dihedralAngleDeg,
      cameraDir: _cameraDirLocal,
      overhangOnly: brush.overhangOnly,
      overhangAngleDeg: brush.overhangAngleDeg,
      useMacroNormals: brush.useMacroNormals,
    });
    return Array.from(new Set([...walked.faceIds, ...walked.boundaryFaceIds]));
  }
  if (brush.shape === 'smartFill') {
    const map = getOrBuildAdjacencyMap(mesh.geometry);
    return walkSmartFill(map, hitFace, {
      mode: brush.smartFillMode,
      dihedralAngleDeg: brush.dihedralAngleDeg,
      overhangOnly: brush.overhangOnly,
      overhangAngleDeg: brush.overhangAngleDeg,
      matrixWorld: mesh.matrixWorld,
      ridgeAngleDeg: brush.ridgeAngleDeg,
      ridgeConvexity: brush.ridgeConvexity,
      infillSlivers: brush.infillSlivers,
      infillHoles: brush.infillHoles,
      useMacroNormals: brush.useMacroNormals,
    });
  }
  return brush.shape === 'facet' ? [hitFace] : [];
}

function updateCursorNode(
  group: THREE.Group | null,
  localPoint: THREE.Vector3,
  rLocal: number,
  shape: BrushSettings['shape'],
  faceNormal?: THREE.Vector3,
): void {
  if (!group) return;
  group.visible = true;
  group.position.copy(localPoint);
  if (shape === 'sphere') group.quaternion.identity();
  else if (faceNormal) { _quat.setFromUnitVectors(Z_UP, faceNormal); group.quaternion.copy(_quat); }
  group.scale.setScalar(rLocal);
}

export const SupportPainterCursor: React.FC<SupportPainterCursorProps> = ({
  modelId,
  meshRef,
  position,
  visible = true,
}) => {
  const { camera, gl, raycaster } = useThree();
  const pointerPosRef = useRef<THREE.Vector2 | null>(null);
  const cursorGroupRef = useRef<THREE.Group>(null);
  const chalkPinGroupRef = useRef<THREE.Group>(null);
  const ringMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const lastHoverFaceRef = useRef<number | null>(null);
  const [liveHoverPoint, setLiveHoverPoint] = useState<THREE.Vector3 | null>(null);

  const brush = useSupportPainterStore((s) => s.brush);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const slots = useSupportPainterStore((s) => (s.currentModelId === modelId ? s.slots : (s.slotsByModel.get(modelId) ?? DEFAULT_COLOR_SLOTS)));
  const activeSlotId = useSupportPainterStore((s) => (s.currentModelId === modelId ? s.activeSlotId : (s.activeSlotIdByModel.get(modelId) ?? 1)));
  const chalkAnchor = useSupportPainterStore((s) => s.chalkAnchor);

  const hoverState = usePainterHoverState(modelId);
  const lassoSession = useLassoPreviewState(modelId);
  const ephemeralEraseHeld = useEphemeralEraseHeld();

  const activeSlot = slots.find((s) => s.id === activeSlotId);
  const isErasePreview = brush.toolMode === 'erase' || (brush.toolMode === 'paint' && ephemeralEraseHeld);
  const brushColor = isErasePreview ? '#FF2222' : (activeSlot?.color ?? '#38BDF8');
  const needsLiveHover = Boolean(visible && (chalkAnchor || (lassoSession && lassoSession.localPoints.length > 0)));
  const hoverPoint = (needsLiveHover ? liveHoverPoint : null) ?? hoverState?.point ?? null;

  const chalkQuaternion = useMemo(() => {
    if (!chalkAnchor) return new THREE.Quaternion();
    const n = chalkAnchor.normal.clone();
    return new THREE.Quaternion().setFromUnitVectors(Z_UP, n.lengthSq() < 1e-8 ? Z_UP : n.normalize());
  }, [chalkAnchor]);

  useEffect(() => { lastHoverFaceRef.current = null; }, [brush, modelId]);

  useEffect(() => {
    if (!visible) {
      pointerPosRef.current = null;
      if (cursorGroupRef.current) cursorGroupRef.current.visible = false;
      if (lastHoverFaceRef.current !== null) {
        lastHoverFaceRef.current = null;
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
      setLiveHoverPoint(null);
      if (cursorGroupRef.current) cursorGroupRef.current.visible = false;
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; setPainterHoverState(null); }
    };

    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerleave', onLeave);
    return () => {
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; setPainterHoverState(null); }
    };
  }, [currentModelId, gl.domElement, modelId, visible]);

  useFrame((frameState) => {
    if (!visible) {
      if (cursorGroupRef.current?.visible) cursorGroupRef.current.visible = false;
      return;
    }
    if (ringMatRef.current) {
      ringMatRef.current.opacity = 0.75 + 0.25 * Math.sin(frameState.clock.getElapsedTime() * 8.0);
    }

    const mesh = meshRef.current;
    if (chalkPinGroupRef.current && mesh) {
      chalkPinGroupRef.current.scale.setScalar(Math.max(0.01, brush.radiusMm / mmPerMeshUnit(mesh)));
    }
    if (!pointerPosRef.current || !mesh || !mesh.geometry) {
      if (cursorGroupRef.current?.visible) cursorGroupRef.current.visible = false;
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; setPainterHoverState(null); }
      return;
    }

    mesh.updateMatrixWorld();
    raycaster.setFromCamera(pointerPosRef.current, camera);
    const intersects = raycaster.intersectObject(mesh, false);
    if (intersects.length === 0) {
      if (cursorGroupRef.current?.visible) cursorGroupRef.current.visible = false;
      if (lastHoverFaceRef.current !== null) { lastHoverFaceRef.current = null; setPainterHoverState(null); }
      return;
    }

    const hit = intersects[0];
    _invMatrix.copy(mesh.matrixWorld).invert();
    _localPoint.copy(hit.point).applyMatrix4(_invMatrix);

    if (needsLiveHover) {
      const nextPt = _localPoint.clone();
      setLiveHoverPoint((prev) => (!prev || prev.distanceToSquared(nextPt) > 1e-4 ? nextPt : prev));
    }

    const rLocal = Math.max(0.01, brush.radiusMm / mmPerMeshUnit(mesh));
    if (brush.toolMode !== 'select' && brush.toolMode !== 'eyedropper') {
      updateCursorNode(cursorGroupRef.current, _localPoint, rLocal, brush.shape, hit.face?.normal);
    } else if (cursorGroupRef.current) {
      cursorGroupRef.current.visible = false;
    }

    const hitFace = hit.faceIndex;
    if (hitFace !== undefined && hitFace !== null && hitFace !== lastHoverFaceRef.current) {
      lastHoverFaceRef.current = hitFace;
      setPainterHoverState({
        modelId,
        faceIds: computeHoverFaces(brush, hitFace, hit.point, _localPoint, rLocal, mesh, camera, _invMatrix),
        point: _localPoint.clone(),
        normal: hit.face?.normal?.clone(),
        faceIndex: hitFace,
      });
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
    <group position={position} visible={visible} raycast={NOOP_RAYCAST}>
      <group ref={cursorGroupRef} visible={false} raycast={NOOP_RAYCAST}>
        {brush.shape === 'sphere' ? (
          <mesh raycast={NOOP_RAYCAST}>
            <sphereGeometry args={[1, 24, 24]} />
            <meshBasicMaterial color={brushColor} transparent opacity={0.35} depthTest={false} />
          </mesh>
        ) : (
          <mesh raycast={NOOP_RAYCAST}>
            <ringGeometry args={[0.92, 1, 48]} />
            <meshBasicMaterial color={brushColor} transparent opacity={0.8} depthTest={false} side={THREE.DoubleSide} />
          </mesh>
        )}
      </group>

      {visible && chalkAnchor && (
        <group ref={chalkPinGroupRef} position={chalkAnchor.point} quaternion={chalkQuaternion} raycast={NOOP_RAYCAST}>
          <mesh position={[0, 0, 0.02]} raycast={NOOP_RAYCAST}>
            <ringGeometry args={[1.05, 1.25, 48]} />
            <meshBasicMaterial ref={ringMatRef} color={brushColor} transparent opacity={0.85} depthTest={false} side={THREE.DoubleSide} />
          </mesh>
          <mesh position={[0, 0, 0.05]} raycast={NOOP_RAYCAST}>
            <sphereGeometry args={[0.25, 16, 16]} />
            <meshBasicMaterial color="#FFFFFF" depthTest={false} />
          </mesh>
        </group>
      )}

      {visible && chalkAnchor && hoverPoint && (
        <Line points={[chalkAnchor.point, hoverPoint]} color={brushColor} lineWidth={2.5} dashed dashScale={4} dashSize={6} gapSize={3} depthTest={false} transparent opacity={0.85} />
      )}

      {visible && lassoSession && lassoSession.localPoints.map((pt, idx) => (
        <mesh key={idx} position={pt} raycast={NOOP_RAYCAST} renderOrder={1003}>
          <sphereGeometry args={[idx === 0 ? 0.45 : 0.3, 12, 12]} />
          <meshBasicMaterial color={idx === 0 ? '#FFFFFF' : brushColor} depthTest={false} />
        </mesh>
      ))}

      {lassoPolyline && (
        <Line points={lassoPolyline} color={brushColor} lineWidth={2.5} depthTest={false} transparent opacity={0.92} />
      )}
      {lassoCloseSegment && (
        <Line points={lassoCloseSegment} color={brushColor} lineWidth={1.75} dashed dashScale={4} dashSize={5} gapSize={3} depthTest={false} transparent opacity={0.6} />
      )}
    </group>
  );
};
