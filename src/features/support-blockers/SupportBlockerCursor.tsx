'use client';

import React from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';

import { useSupportBlockerView } from './useSupportBlockerView';

const SURFACE_UP = new THREE.Vector3(0, 0, 1);

function quaternionFacing(normal: THREE.Vector3): THREE.Quaternion {
  return new THREE.Quaternion().setFromUnitVectors(SURFACE_UP, normal);
}

/**
 * Paint cursor for support-blocker mode: a ring at the live brush radius
 * plus a center dot. Compact sibling of the smoothing cursor.
 */
export function SupportBlockerCursor() {
  const { hoverPoint: point, hoverNormal, brushSizeMm: radius, strokeActive } = useSupportBlockerView();
  const { camera, size } = useThree();

  const normal = React.useMemo(() => (hoverNormal ?? SURFACE_UP).clone().normalize(), [hoverNormal]);

  const unitsPerPixel = React.useMemo(() => {
    if (!camera || !size.height || !point) return 0.01;
    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const perspective = camera as THREE.PerspectiveCamera;
      const dist = perspective.position.distanceTo(point);
      const vFov = THREE.MathUtils.degToRad(perspective.fov);
      return (2 * dist * Math.tan(vFov / 2)) / size.height;
    }
    if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
      const ortho = camera as THREE.OrthographicCamera;
      return (ortho.top - ortho.bottom) / size.height;
    }
    return 0.01;
  }, [camera, size.height, point]);

  const thickness = Math.max(0.01, Math.min(0.15, unitsPerPixel * 1.25));
  const dotRadius = Math.max(0.01, Math.min(0.18, unitsPerPixel * 1.75));
  const surfaceOffset = Math.max(0.01, Math.min(0.08, unitsPerPixel * 2.5));
  const cursorQuaternion = React.useMemo(() => quaternionFacing(normal), [normal]);
  const color = strokeActive ? '#3b82f6' : '#7aa5f5';
  if (!point) return null;

  return (
    <group raycast={() => null}>
      <group
        position={[
          point.x + normal.x * surfaceOffset,
          point.y + normal.y * surfaceOffset,
          point.z + normal.z * surfaceOffset,
        ]}
        quaternion={cursorQuaternion}
      >
        <mesh renderOrder={99999}>
          <ringGeometry args={[Math.max(0.001, radius - thickness), radius, 64]} />
          <meshBasicMaterial
            color={new THREE.Color(color)}
            transparent
            opacity={0.9}
            depthTest={false}
            depthWrite={false}
            polygonOffset
            polygonOffsetFactor={-1}
            polygonOffsetUnits={-1}
          />
        </mesh>
        <mesh renderOrder={99999}>
          <sphereGeometry args={[dotRadius, 12, 12]} />
          <meshBasicMaterial
            color={new THREE.Color(color)}
            transparent
            opacity={0.9}
            depthTest={false}
            depthWrite={false}
            polygonOffset
            polygonOffsetFactor={-1}
            polygonOffsetUnits={-1}
          />
        </mesh>
      </group>
    </group>
  );
}
