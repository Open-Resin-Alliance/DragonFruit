'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import {
  STAGE_COLORS,
  type FailedPlacementCandidate,
  type RejectedCandidate,
  type SupportCandidate,
} from '../core/types';
import { useSupportPainterStore } from '../state/store';
import { animateFocusToWorldPoint, focusPainterWorldPointInViewport } from './cameraFocusHelper';
import { useModalPeeking } from './viewportHoverState';

const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};
const Z_AXIS = new THREE.Vector3(0, 0, 1);

export const CANDIDATE_PREVIEW_RADII_MM = {
  accepted: 0.21,
  suppressed: 0.13,
  blocked: 0.14,
  failed: 0.275,
} as const;

export const CANDIDATE_OCCLUDED_OPACITY = {
  default: 0.35,
  peeking: 0.62,
} as const;

const EMPTY_FAILED: readonly FailedPlacementCandidate[] = [];

export interface CandidateStagingOverlayProps {
  modelId?: string | null;
  visible?: boolean;
}

function matchesIsolatedStage(candidate: SupportCandidate, isolatedStage: string | null): boolean {
  if (!isolatedStage) return true;
  return candidate.stage === isolatedStage || candidate.stageId === isolatedStage;
}

function syncColoredInstances(
  mesh: THREE.InstancedMesh | null,
  candidates: readonly SupportCandidate[],
): void {
  if (!mesh) return;
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    dummy.position.copy(c.position);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    color.set(STAGE_COLORS[c.stage] ?? STAGE_COLORS.minima);
    mesh.setColorAt(i, color);
  }
  mesh.count = candidates.length;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.computeBoundingSphere();
}

function syncUniformInstances(
  mesh: THREE.InstancedMesh | null,
  positions: readonly THREE.Vector3[],
): void {
  if (!mesh) return;
  const dummy = new THREE.Object3D();
  for (let i = 0; i < positions.length; i++) {
    dummy.position.copy(positions[i]);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  mesh.count = positions.length;
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
}

function updatePulsingRing(mesh: THREE.Mesh | null, elapsedSeconds: number): void {
  if (!mesh) return;
  const cycle = (elapsedSeconds % 1.2) / 1.2;
  const scale = 0.25 + cycle * 2.15;
  mesh.scale.set(scale, scale, 1);
  const mat = mesh.material as THREE.MeshBasicMaterial | undefined;
  if (mat) mat.opacity = 1.0 - cycle;
}

function ActiveFailureCrosshair({ pos }: { pos: THREE.Vector3 }) {
  const positions = useMemo(() => {
    const s = 2.4;
    return new Float32Array([
      -s, 0, 0, s, 0, 0,
      0, -s, 0, 0, s, 0,
      0, 0, -s, 0, 0, s,
    ]);
  }, []);

  return (
    <lineSegments position={[pos.x, pos.y, pos.z]} raycast={NOOP_RAYCAST} renderOrder={9998}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[positions, 3]} />
      </bufferGeometry>
      <lineBasicMaterial color="#FF1111" transparent opacity={0.92} depthTest={false} depthWrite={false} />
    </lineSegments>
  );
}

function PulsingFailureRing({ pos, normal }: { pos: THREE.Vector3; normal: THREE.Vector3 }) {
  const ringRef = useRef<THREE.Mesh>(null);
  const quaternion = useMemo(() => {
    const n = normal.clone();
    if (n.lengthSq() < 1e-6) n.copy(Z_AXIS);
    else n.normalize();
    return new THREE.Quaternion().setFromUnitVectors(Z_AXIS, n);
  }, [normal]);

  useFrame(({ clock }) => {
    updatePulsingRing(ringRef.current, clock.getElapsedTime());
  });

  return (
    <mesh
      ref={ringRef}
      position={[pos.x, pos.y, pos.z]}
      quaternion={quaternion}
      raycast={NOOP_RAYCAST}
      renderOrder={9998}
    >
      <ringGeometry args={[1.2, 1.7, 32]} />
      <meshBasicMaterial
        color="#FF2222"
        transparent
        opacity={0.9}
        depthTest={false}
        depthWrite={false}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}

export const CandidateStagingOverlay: React.FC<CandidateStagingOverlayProps> = ({
  modelId,
  visible = true,
}) => {
  const { camera, controls } = useThree();
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const lastPipelineResult = useSupportPainterStore((s) => s.lastPipelineResult);
  const pipelineResultsByModel = useSupportPainterStore((s) => s.pipelineResultsByModel);
  const storeFailedCandidates = useSupportPainterStore((s) => s.failedCandidates);
  const failedCandidatesByModel = useSupportPainterStore((s) => s.failedCandidatesByModel);
  const activeFailureIndex = useSupportPainterStore((s) => s.activeFailureIndex);
  const setActiveFailureIndex = useSupportPainterStore((s) => s.setActiveFailureIndex);
  const isolatedStage = useSupportPainterStore((s) => s.isolatedStage);
  const showCandidatePreview = useSupportPainterStore((s) => s.showCandidatePreview);
  const isModalPeeking = useModalPeeking();

  const resolvedModelId = modelId ?? currentModelId;
  const pipelineResult =
    resolvedModelId && resolvedModelId !== currentModelId
      ? (pipelineResultsByModel.get(resolvedModelId) ?? null)
      : lastPipelineResult;
  const failedCandidates =
    resolvedModelId && resolvedModelId !== currentModelId
      ? (failedCandidatesByModel.get(resolvedModelId) ?? EMPTY_FAILED)
      : storeFailedCandidates;

  const acceptedCandidates = useMemo(() => {
    if (!showCandidatePreview || !pipelineResult) return [] as SupportCandidate[];
    return pipelineResult.acceptedCandidates.filter((c) => matchesIsolatedStage(c, isolatedStage));
  }, [isolatedStage, pipelineResult, showCandidatePreview]);

  const showRejected = showCandidatePreview && (isolatedStage !== null || failedCandidates.length > 0);
  const suppressedPositions = useMemo(() => {
    if (!showRejected || !pipelineResult) return [] as THREE.Vector3[];
    return pipelineResult.suppressedCandidates
      .filter((r: RejectedCandidate) => matchesIsolatedStage(r.candidate, isolatedStage))
      .map((r) => r.candidate.position);
  }, [isolatedStage, pipelineResult, showRejected]);

  const blockedPositions = useMemo(() => {
    if (!showRejected || !pipelineResult) return [] as THREE.Vector3[];
    return pipelineResult.blockedCandidates
      .filter((r: RejectedCandidate) => matchesIsolatedStage(r.candidate, isolatedStage))
      .map((r) => r.candidate.position);
  }, [isolatedStage, pipelineResult, showRejected]);

  const failedPositions = useMemo(
    () => failedCandidates.map((f) => f.candidate.position),
    [failedCandidates],
  );

  const activeFailure =
    activeFailureIndex !== null && activeFailureIndex >= 0 && activeFailureIndex < failedCandidates.length
      ? failedCandidates[activeFailureIndex]
      : null;

  const acceptedRef = useRef<THREE.InstancedMesh>(null);
  const acceptedOccludedRef = useRef<THREE.InstancedMesh>(null);
  const suppressedRef = useRef<THREE.InstancedMesh>(null);
  const blockedRef = useRef<THREE.InstancedMesh>(null);
  const failedRef = useRef<THREE.InstancedMesh>(null);
  const isCameraNavigatingRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onNavStart = () => {
      isCameraNavigatingRef.current = true;
    };
    const onNavEnd = () => {
      isCameraNavigatingRef.current = false;
    };
    window.addEventListener('picking-orbit-start', onNavStart);
    window.addEventListener('picking-pan-start', onNavStart);
    window.addEventListener('picking-zoom-start', onNavStart);
    window.addEventListener('picking-orbit-end', onNavEnd);
    window.addEventListener('picking-pan-end', onNavEnd);
    window.addEventListener('picking-zoom-end', onNavEnd);
    window.addEventListener('pointercancel', onNavEnd);
    window.addEventListener('blur', onNavEnd);
    return () => {
      window.removeEventListener('picking-orbit-start', onNavStart);
      window.removeEventListener('picking-pan-start', onNavStart);
      window.removeEventListener('picking-zoom-start', onNavStart);
      window.removeEventListener('picking-orbit-end', onNavEnd);
      window.removeEventListener('picking-pan-end', onNavEnd);
      window.removeEventListener('picking-zoom-end', onNavEnd);
      window.removeEventListener('pointercancel', onNavEnd);
      window.removeEventListener('blur', onNavEnd);
    };
  }, []);

  const failedRaycast = useMemo<THREE.InstancedMesh['raycast']>(() => {
    return (raycaster, intersects) => {
      if (isCameraNavigatingRef.current) return;
      const mesh = failedRef.current;
      if (!mesh) return;
      THREE.InstancedMesh.prototype.raycast.call(mesh, raycaster, intersects);
    };
  }, []);

  const acceptedGeom = useMemo(() => new THREE.SphereGeometry(CANDIDATE_PREVIEW_RADII_MM.accepted, 12, 10), []);
  const suppressedGeom = useMemo(() => new THREE.SphereGeometry(CANDIDATE_PREVIEW_RADII_MM.suppressed, 8, 8), []);
  const blockedGeom = useMemo(() => new THREE.SphereGeometry(CANDIDATE_PREVIEW_RADII_MM.blocked, 8, 8), []);
  const failedGeom = useMemo(() => new THREE.SphereGeometry(CANDIDATE_PREVIEW_RADII_MM.failed, 14, 12), []);

  useEffect(() => {
    return () => {
      acceptedGeom.dispose();
      suppressedGeom.dispose();
      blockedGeom.dispose();
      failedGeom.dispose();
    };
  }, [acceptedGeom, blockedGeom, failedGeom, suppressedGeom]);

  useEffect(() => {
    syncColoredInstances(acceptedRef.current, acceptedCandidates);
    syncColoredInstances(acceptedOccludedRef.current, acceptedCandidates);
  }, [acceptedCandidates]);

  useEffect(() => {
    syncUniformInstances(suppressedRef.current, suppressedPositions);
  }, [suppressedPositions]);

  useEffect(() => {
    syncUniformInstances(blockedRef.current, blockedPositions);
  }, [blockedPositions]);

  useEffect(() => {
    syncUniformInstances(failedRef.current, failedPositions);
  }, [failedPositions]);

  const handleFailedClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    const idx = e.instanceId;
    if (typeof idx !== 'number' || idx < 0 || idx >= failedCandidates.length) return;
    setActiveFailureIndex(idx);
    const target = failedCandidates[idx].candidate;
    const focused = focusPainterWorldPointInViewport(target.position, target.normal, resolvedModelId);
    if (!focused && controls) {
      animateFocusToWorldPoint(target.position, camera, controls as unknown as OrbitControlsImpl, {
        normal: target.normal,
      });
    }
  };

  if (
    !visible ||
    (acceptedCandidates.length === 0 &&
      suppressedPositions.length === 0 &&
      blockedPositions.length === 0 &&
      failedCandidates.length === 0)
  ) {
    return null;
  }

  return (
    <group name="support-painter-candidate-staging-overlay" renderOrder={1002}>
      {acceptedCandidates.length > 0 && (
        <>
          <instancedMesh
            key={`accepted-${acceptedCandidates.length}`}
            ref={acceptedRef}
            args={[acceptedGeom, undefined, acceptedCandidates.length]}
            raycast={NOOP_RAYCAST}
            renderOrder={1002}
          >
            <meshStandardMaterial roughness={0.35} metalness={0.15} depthWrite={false} transparent opacity={0.92} />
          </instancedMesh>
          <instancedMesh
            key={`accepted-occluded-${acceptedCandidates.length}`}
            ref={acceptedOccludedRef}
            args={[acceptedGeom, undefined, acceptedCandidates.length]}
            raycast={NOOP_RAYCAST}
            renderOrder={9996}
          >
            <meshBasicMaterial
              color="#ffffff"
              depthTest={true}
              depthFunc={THREE.GreaterDepth}
              depthWrite={false}
              transparent
              opacity={isModalPeeking ? CANDIDATE_OCCLUDED_OPACITY.peeking : CANDIDATE_OCCLUDED_OPACITY.default}
            />
          </instancedMesh>
        </>
      )}

      {suppressedPositions.length > 0 && (
        <instancedMesh
          key={`suppressed-${suppressedPositions.length}`}
          ref={suppressedRef}
          args={[suppressedGeom, undefined, suppressedPositions.length]}
          raycast={NOOP_RAYCAST}
          renderOrder={1002}
        >
          <meshBasicMaterial color="#94A3B8" transparent opacity={0.42} depthWrite={false} />
        </instancedMesh>
      )}

      {blockedPositions.length > 0 && (
        <instancedMesh
          key={`blocked-${blockedPositions.length}`}
          ref={blockedRef}
          args={[blockedGeom, undefined, blockedPositions.length]}
          raycast={NOOP_RAYCAST}
          renderOrder={1002}
        >
          <meshBasicMaterial color="#F87171" transparent opacity={0.45} depthWrite={false} />
        </instancedMesh>
      )}

      {failedCandidates.length > 0 && (
        <instancedMesh
          key={`failed-${failedCandidates.length}`}
          ref={failedRef}
          args={[failedGeom, undefined, failedCandidates.length]}
          raycast={failedRaycast}
          onClick={handleFailedClick}
          renderOrder={9997}
        >
          <meshBasicMaterial color="#EF4444" transparent opacity={0.85} depthTest={false} depthWrite={false} />
        </instancedMesh>
      )}

      {activeFailure && (
        <>
          <ActiveFailureCrosshair pos={activeFailure.candidate.position} />
          <PulsingFailureRing pos={activeFailure.candidate.position} normal={activeFailure.candidate.normal} />
        </>
      )}
    </group>
  );
};
