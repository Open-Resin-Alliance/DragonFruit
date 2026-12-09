"use client";

import React, { useMemo, useRef, useState, useEffect, useCallback } from 'react';
import * as THREE from 'three';
import { ThreeEvent, useFrame, useThree } from '@react-three/fiber';
import { GIZMO_COLORS, GIZMO_SIZES } from '../constants';
import type { GizmoAxis } from '../types';
import { getCachedBoxGeometry, getCachedScaleCubeVisibleEdgeGeometry } from '../gizmoGeometryCache';
import { usePicking } from '@/components/picking';
import type { GizmoHandleType } from '@/components/picking/types';

interface GizmoScaleProps {
  axis: GizmoAxis;
  isHovered?: boolean;
  isActive?: boolean;
  isDimmed?: boolean;
  isHidden?: boolean;
  suppressHover?: boolean;
  opacityScale?: number;
  interactionsEnabled?: boolean;
  isUniform?: boolean;
  gizmoPosition: THREE.Vector3;
  /**
   * World-space direction for this axis. When the gizmo parent group is rotated,
   * the hardcoded local-axis direction no longer matches the visual handle.
   * Falls back to world X/Y/Z when not provided.
   */
  worldAxisDir?: THREE.Vector3;
  onDragStart: (isUniform: boolean) => boolean | void;
  onDrag: (factor: number, isUniform: boolean) => void;
  onDragEnd: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}

/**
 * GizmoScale - Scale handle for scaling operations
 */
export function GizmoScale({
  axis,
  isHovered,
  isActive,
  isDimmed,
  isHidden,
  suppressHover = false,
  opacityScale = 1,
  interactionsEnabled = true,
  isUniform: isUniformProp = true,
  gizmoPosition,
  worldAxisDir,
  onDragStart,
  onDrag,
  onDragEnd,
  onPointerEnter,
  onPointerLeave,
}: GizmoScaleProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [isUniformScale, setIsUniformScale] = useState(false);
  const startDistance = useRef<number>(0);
  const startDirectionRef = useRef(new THREE.Vector2(1, 0));
  const { camera, gl } = useThree();

  // GPU Picking registration
  const pickMeshRef = useRef<THREE.Mesh>(null);
  const pickIdRef = useRef<number | null>(null);
  const { register, unregister, hit } = usePicking();
  
  // Map axis to gizmo handle type
  const handleType: GizmoHandleType = `scale-${axis}` as GizmoHandleType;
  
  // Register with picking system
  useEffect(() => {
    if (!pickMeshRef.current) return;
    
    pickIdRef.current = register({
      category: 'gizmo',
      objectId: null,
      gizmoHandle: handleType,
      object: pickMeshRef.current,
    });
    
    return () => {
      if (pickIdRef.current !== null) {
        unregister(pickIdRef.current);
        pickIdRef.current = null;
      }
    };
  }, [register, unregister, handleType]);
  
  // Check if this handle is hovered via GPU picking
  const isPickingHovered = !suppressHover && hit.category === 'gizmo' && 
    'gizmoHandle' in hit && 
    hit.gizmoHandle === handleType;

  // Get colors for this axis
  const axisColors = axis === 'x' ? GIZMO_COLORS.xAxis : axis === 'y' ? GIZMO_COLORS.yAxis : GIZMO_COLORS.zAxis;

  // The handle sits on whichever side of the model the camera is on, the same rule
  // the move arrow follows so the two never end up on opposite sides. Which side
  // that is has to be asked of the direction the axis really points: in the model's
  // own frame, comparing world components would answer for a different axis.
  const axisDirection = useMemo(() => {
    if (worldAxisDir) return worldAxisDir.clone();
    if (axis === 'x') return new THREE.Vector3(1, 0, 0);
    if (axis === 'y') return new THREE.Vector3(0, 1, 0);
    return new THREE.Vector3(0, 0, 1);
  }, [axis, worldAxisDir]);

  // Read coordinate by coordinate: the camera and gizmo vectors change in place, so
  // only their numbers tell the compiler that the side has changed.
  const pointsTowardCamera = axisDirection.x * (camera.position.x - gizmoPosition.x)
    + axisDirection.y * (camera.position.y - gizmoPosition.y)
    + axisDirection.z * (camera.position.z - gizmoPosition.z) > 0;

  // Position for each axis (at end of line) with camera-relative flipping
  const length = GIZMO_SIZES.scaleLineLength;
  const offset = pointsTowardCamera ? length : -length;
  const position: [number, number, number] =
    axis === 'x'
      ? [offset, 0, 0]
      : axis === 'y'
      ? [0, offset, 0]
      : [0, 0, offset];

  // Rotate hexagon to face perpendicular to axis
  const rotation: [number, number, number] =
    axis === 'x' ? [0, 0, Math.PI / 2] : axis === 'y' ? [0, 0, 0] : [Math.PI / 2, 0, 0];

  const pickBoxGeometry = useMemo(
    () => getCachedBoxGeometry(
      GIZMO_SIZES.scaleHexagonRadius * 2.3,
      GIZMO_SIZES.scaleHexagonRadius * 2.3,
      GIZMO_SIZES.scaleHexagonRadius * 2.3,
    ),
    [],
  );
  const handleBoxGeometry = useMemo(() => getCachedBoxGeometry(1, 1, 1), []);

  // A wireframe cube would draw its three far edges through the solid faces,
  // because gizmo lines render with depth testing off so the model cannot hide
  // them. Swap in the edge set the current view can actually see instead.
  const cubeGroupRef = useRef<THREE.Group>(null);
  const cubeEdgesRef = useRef<THREE.LineSegments>(null);
  const cubeEdgeMaskRef = useRef<number | null>(null);
  const cubeViewDirRef = useRef(new THREE.Vector3());
  const cubeWorldQuatRef = useRef(new THREE.Quaternion());

  // The cube sits where a translate shaft runs past, so it has to draw after
  // that shaft instead of sharing its depth-free draw order.
  const cubeBodyUserData = useMemo(() => ({ gizmoRenderOrderOffset: 1 }), []);
  const cubeEdgeUserData = useMemo(() => ({ gizmoRenderOrderOffset: 1 }), []);

  useFrame(() => {
    const cube = cubeGroupRef.current;
    const edges = cubeEdgesRef.current;
    if (!cube || !edges) return;
    cube.getWorldPosition(cubeViewDirRef.current).negate().add(camera.position);
    cube.getWorldQuaternion(cubeWorldQuatRef.current).invert();
    cubeViewDirRef.current.applyQuaternion(cubeWorldQuatRef.current);
    const viewDir = cubeViewDirRef.current;
    const mask = (viewDir.x > 0 ? 1 : 0) | (viewDir.y > 0 ? 2 : 0) | (viewDir.z > 0 ? 4 : 0);
    if (cubeEdgeMaskRef.current === mask) return;
    cubeEdgeMaskRef.current = mask;
    edges.geometry = getCachedScaleCubeVisibleEdgeGeometry(mask);
  });

  const handlePointerEnter = (e: ThreeEvent<PointerEvent>) => {
    if (!interactionsEnabled) return;
    e.stopPropagation();
    onPointerEnter();
  };

  const handlePointerLeave = (e: ThreeEvent<PointerEvent>) => {
    if (!interactionsEnabled) return;
    e.stopPropagation();
    onPointerLeave();
  };

  const handleContextMenu = (e: ThreeEvent<MouseEvent>) => {
    // Prevent browser context menu on right-click
    e.stopPropagation();
    e.nativeEvent.preventDefault();
  };

  const handlePointerDown = (e: ThreeEvent<PointerEvent>) => {
    // Ignore right-click to allow camera orbit controls
    if (e.button === 2) {
      return;
    }
    if (!interactionsEnabled) {
      return;
    }
    
    e.stopPropagation();
    (e as any).stopped = true; // Mark event as handled for OrbitControls
    
    const isUniform = isUniformProp;
    setIsUniformScale(isUniform);
    
    // Store initial distance from gizmo center
    const gizmoScreenPos = gizmoPosition.clone().project(camera);
    const canvas = gl.domElement;
    const rect = canvas.getBoundingClientRect();
    const gizmoCenterX = ((gizmoScreenPos.x + 1) / 2) * rect.width + rect.left;
    const gizmoCenterY = ((-gizmoScreenPos.y + 1) / 2) * rect.height + rect.top;
    
    const deltaX = e.clientX - gizmoCenterX;
    const deltaY = e.clientY - gizmoCenterY;
    const distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
    const safeDistance = Math.max(distance, 1e-6);
    startDistance.current = safeDistance;
    startDirectionRef.current.set(deltaX / safeDistance, deltaY / safeDistance);
    
    const allowed = onDragStart(isUniform);
    if (allowed === false) {
      return;
    }
    setIsDragging(true);
  };

  const getScaleFactor = useCallback((clientX: number, clientY: number, gizmoCenterX: number, gizmoCenterY: number): number => {
    // Scale along the original drag ray so crossing over the gizmo center does
    // not invert back into growth on the opposite side.
    const currentDeltaX = clientX - gizmoCenterX;
    const currentDeltaY = clientY - gizmoCenterY;
    const startDirection = startDirectionRef.current;
    const projectedDistance = (currentDeltaX * startDirection.x) + (currentDeltaY * startDirection.y);
    const ratio = projectedDistance / Math.max(startDistance.current, 1e-6);
    
    // Clamp to reasonable values (0.01 to 100x)
    return Math.max(0.01, Math.min(100.0, ratio));
  }, []);

  const handlePointerUp = () => {
    if (!isDragging) return;

    setIsDragging(false);
    onDragEnd();
  };

  // Global pointer move and up listeners during drag
  useEffect(() => {
    if (!isDragging) return;

    const handleGlobalPointerMove = (e: PointerEvent) => {
      // Convert gizmo 3D position to screen space
      const gizmoScreenPos = gizmoPosition.clone().project(camera);
      const canvas = gl.domElement;
      const rect = canvas.getBoundingClientRect();
      const gizmoCenterX = ((gizmoScreenPos.x + 1) / 2) * rect.width + rect.left;
      const gizmoCenterY = ((-gizmoScreenPos.y + 1) / 2) * rect.height + rect.top;

      const factor = getScaleFactor(e.clientX, e.clientY, gizmoCenterX, gizmoCenterY);
      onDrag(factor, isUniformScale);
    };

    const handleGlobalPointerUp = () => {
      setIsDragging(false);
      onDragEnd();
    };

    window.addEventListener('pointermove', handleGlobalPointerMove);
    window.addEventListener('pointerup', handleGlobalPointerUp);
    
    return () => {
      window.removeEventListener('pointermove', handleGlobalPointerMove);
      window.removeEventListener('pointerup', handleGlobalPointerUp);
    };
  }, [isDragging, isUniformScale, onDrag, onDragEnd, getScaleFactor, gizmoPosition, camera, gl]);

  // Use GPU picking hover state OR prop-based hover (fallback)
  const effectiveHovered = !suppressHover && (isPickingHovered || isHovered);
  const isHighlighted = !!(effectiveHovered || isActive);

  const baseOpacity = isHidden ? 0 : isDimmed ? 0.15 : isHighlighted ? 1.0 : 0.9;
  const opacity = baseOpacity * opacityScale;
  const highlightScale = isActive ? 1.14 : effectiveHovered ? 1.08 : 1.0;
  const dimmedColor = '#cccccc'; // Light grey for dimmed state
  const handleColor = isDimmed
    ? dimmedColor
    : isActive
      ? GIZMO_COLORS.active
      : effectiveHovered
        ? GIZMO_COLORS.hover
        : axisColors.end;
  const edgeColor = useMemo(() => {
    const threeColor = new THREE.Color(handleColor);
    threeColor.multiplyScalar(0.3);
    return '#' + threeColor.getHexString();
  }, [handleColor]);

  return (
    <group>
      {/* Pickable mesh for GPU picking - invisible but rendered in pick pass.
          visible={false} when isHidden disables raycasting so this handle does
          not block pointer events during another gizmo's active drag. */}
      <mesh 
        ref={pickMeshRef}
        visible={!isHidden && interactionsEnabled}
        position={position}
        renderOrder={1000}
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onContextMenu={handleContextMenu}
      >
        <primitive object={pickBoxGeometry} attach="geometry" />
        <meshBasicMaterial visible={false} depthTest={false} />
      </mesh>
      {/* Connection line from center - DISABLED to avoid overlap with move arrows */}
      {/* <group rotation={lineRotation}>
        <Line
          points={[
            new THREE.Vector3(0, 0, 0),
            new THREE.Vector3(0, GIZMO_SIZES.scaleLineLength, 0)
          ]}
          color={axisColors.end}
          lineWidth={4}
          depthTest={false}
        />
      </group> */}

      {/* Cube handle */}
      <group ref={cubeGroupRef} position={position}>
        <mesh scale={GIZMO_SIZES.scaleHexagonRadius * highlightScale} userData={cubeBodyUserData}>
          <primitive object={handleBoxGeometry} attach="geometry" />
          <meshBasicMaterial
            color={handleColor}
            transparent
            opacity={opacity}
            depthTest={false}
          />
        </mesh>
        <lineSegments ref={cubeEdgesRef} scale={GIZMO_SIZES.scaleHexagonRadius * highlightScale} userData={cubeEdgeUserData}>
          <lineBasicMaterial
            color={edgeColor}
            transparent
            opacity={opacity}
            depthTest={false}
          />
        </lineSegments>
      </group>
    </group>
  );
}
