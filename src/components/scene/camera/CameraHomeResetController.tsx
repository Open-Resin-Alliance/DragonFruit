"use client";

import React from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { clearCursorPivotAnchor } from './orbitControlsPivot';
import { assignFields } from '@/utils/compilerControlFlow';

type CameraHomeResetControllerProps = {
  runId: number;
  homePosition: [number, number, number];
  homeTarget?: [number, number, number];
  onComplete?: (runId: number) => void;
};

type OrbitLikeControls = {
  target: THREE.Vector3;
  enabled?: boolean;
  enableRotate: boolean;
  enablePan: boolean;
  enableZoom: boolean;
  minPolarAngle?: number;
  maxPolarAngle?: number;
  enableDamping?: boolean;
  update: () => void;
};

function isOrbitLikeControls(value: unknown): value is OrbitLikeControls {
  if (!value || typeof value !== 'object') return false;
  const maybe = value as Partial<OrbitLikeControls>;
  return (
    !!maybe.target &&
    typeof maybe.enableRotate === 'boolean' &&
    typeof maybe.enablePan === 'boolean' &&
    typeof maybe.enableZoom === 'boolean' &&
    typeof maybe.update === 'function'
  );
}

export function CameraHomeResetController({
  runId,
  homePosition,
  homeTarget = [0, 0, 0],
  onComplete,
}: CameraHomeResetControllerProps) {
  const { camera, controls } = useThree();

  const animatingRef = React.useRef(false);
  const rafRef = React.useRef<number | null>(null);
  const activeRunIdRef = React.useRef<number>(0);
  const completedRunIdRef = React.useRef<number>(0);

  React.useLayoutEffect(() => {
    if (!runId) return;
    if (completedRunIdRef.current === runId) return;
    if (activeRunIdRef.current === runId) return;
    if (!isOrbitLikeControls(controls)) return;

    activeRunIdRef.current = runId;

    const startPos = camera.position.clone();
    const startTarget = controls.target.clone();
    const endPos = new THREE.Vector3(homePosition[0], homePosition[1], homePosition[2]);
    const endTarget = new THREE.Vector3(homeTarget[0], homeTarget[1], homeTarget[2]);
    const worldUp = new THREE.Vector3(0, 0, 1);

    // Keep reset motion above the plate/horizon to avoid under-plate flips.
    const minDirectionZ = 0.08;
    // Offsets are measured against each end's own target and the target is
    // interpolated too, so the orbit pivot eases across instead of snapping to
    // the destination on the first frame.
    const startOffset = startPos.clone().sub(startTarget);
    const endOffset = endPos.clone().sub(endTarget);
    const startDistance = Math.max(0.001, startOffset.length());
    const endDistance = Math.max(0.001, endOffset.length());
    const startDirection = (startOffset.lengthSq() > 1e-10
      ? startOffset.clone().normalize()
      : new THREE.Vector3(0, -1, 1).normalize());
    const endDirection = (endOffset.lengthSq() > 1e-10
      ? endOffset.clone().normalize()
      : startDirection.clone());

    if (startDirection.z < minDirectionZ) {
      startDirection.z = minDirectionZ;
      startDirection.normalize();
    }
    if (endDirection.z < minDirectionZ) {
      endDirection.z = minDirectionZ;
      endDirection.normalize();
    }

    const directionArc = new THREE.Quaternion().setFromUnitVectors(startDirection, endDirection);
    const directionQuat = new THREE.Quaternion();
    const currentDirection = new THREE.Vector3();
    const currentTarget = new THREE.Vector3();

    animatingRef.current = true;
    // The scripted move owns the target now; a cursor pivot would re-aim every
    // frame's `update()` to keep its old pixel.
    clearCursorPivotAnchor(controls);
    const prevEnableDamping = controls.enableDamping;
    const prevEnabled = controls.enabled;
    const prevEnableRotate = controls.enableRotate;
    const prevEnablePan = controls.enablePan;
    const prevEnableZoom = controls.enableZoom;
    const prevMinPolarAngle = controls.minPolarAngle;
    const prevMaxPolarAngle = controls.maxPolarAngle;

    if (typeof prevEnableDamping === 'boolean') {
      assignFields(controls, { enableDamping: false });
    }
    if (typeof prevEnabled === 'boolean') {
      assignFields(controls, { enabled: false });
    }

    assignFields(controls, { enableRotate: false, enablePan: false, enableZoom: false });

    if (typeof controls.minPolarAngle === 'number') {
      assignFields(controls, { minPolarAngle: 0.0 });
    }
    if (typeof controls.maxPolarAngle === 'number') {
      assignFields(controls, { maxPolarAngle: THREE.MathUtils.degToRad(88) });
    }

    const duration = 650;
    let startTime: number | null = null;

    const animate = (now: number) => {
      if (!animatingRef.current) return;
      if (startTime === null) startTime = now;

      const elapsed = now - startTime;
      const t = Math.min(elapsed / duration, 1);
      const eased = THREE.MathUtils.smootherstep(t, 0, 1);

      currentTarget.lerpVectors(startTarget, endTarget, eased);
      controls.target.copy(currentTarget);

      directionQuat.identity().slerp(directionArc, eased);
      currentDirection.copy(startDirection).applyQuaternion(directionQuat).normalize();
      if (currentDirection.z < minDirectionZ) {
        currentDirection.z = minDirectionZ;
        currentDirection.normalize();
      }

      const currentDistance = THREE.MathUtils.lerp(startDistance, endDistance, eased);
      camera.position.copy(currentTarget).addScaledVector(currentDirection, currentDistance);

      camera.up.copy(worldUp);

      controls.update();

      if (t < 1) {
        rafRef.current = requestAnimationFrame(animate);
      } else {
        animatingRef.current = false;
        rafRef.current = null;
        activeRunIdRef.current = 0;
        completedRunIdRef.current = runId;
        if (typeof prevEnableDamping === 'boolean') {
          controls.enableDamping = prevEnableDamping;
        }
        if (typeof prevEnabled === 'boolean') {
          controls.enabled = prevEnabled;
        }
        controls.enableRotate = prevEnableRotate;
        controls.enablePan = prevEnablePan;
        controls.enableZoom = prevEnableZoom;
        if (typeof prevMinPolarAngle === 'number') {
          controls.minPolarAngle = prevMinPolarAngle;
        }
        if (typeof prevMaxPolarAngle === 'number') {
          controls.maxPolarAngle = prevMaxPolarAngle;
        }

        camera.position.copy(endPos);
  camera.up.copy(worldUp);
        controls.target.copy(endTarget);
        controls.update();

        onComplete?.(runId);
      }
    };

    rafRef.current = requestAnimationFrame(animate);

    return () => {
      // A finished run already handed the controls back. Its snapshot was taken
      // after the render that disabled orbit for the reset, so replaying it here
      // would switch the camera off for good once the app has turned it back on.
      if (completedRunIdRef.current === runId) return;
      animatingRef.current = false;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (typeof prevEnableDamping === 'boolean') {
        controls.enableDamping = prevEnableDamping;
      }
      if (typeof prevEnabled === 'boolean') {
        controls.enabled = prevEnabled;
      }
      controls.enableRotate = prevEnableRotate;
      controls.enablePan = prevEnablePan;
      controls.enableZoom = prevEnableZoom;
      if (typeof prevMinPolarAngle === 'number') {
        controls.minPolarAngle = prevMinPolarAngle;
      }
      if (typeof prevMaxPolarAngle === 'number') {
        controls.maxPolarAngle = prevMaxPolarAngle;
      }
      if (activeRunIdRef.current === runId && completedRunIdRef.current !== runId) {
        activeRunIdRef.current = 0;
      }
    };
  }, [camera, controls, homePosition, homeTarget, onComplete, runId]);

  return null;
}
