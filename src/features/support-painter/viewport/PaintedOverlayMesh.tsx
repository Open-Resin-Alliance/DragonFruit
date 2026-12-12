'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { getSceneClipPlanes } from '@/features/slicing/sceneClipStore';
import { DEFAULT_COLOR_SLOTS, type PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, peekOverlayTreeManager, useSupportPainterStore } from '../state/store';
import {
  buildOverhangMaskGeometry,
  createHoverBufferPool,
  createOverlayBufferPool,
  disposeHoverBufferPool,
  disposeOverlayBufferPool,
  populateHoverPool,
  populateOverlayPool,
  type HoverBufferPool,
  type OverlayBufferPool,
} from './overlayBufferPool';
import { createRoiMetallicMaterial, setOverlayMaterialTime } from './overlayShaders';
import { useOverhangPromoteMode, usePainterHoverState } from './viewportHoverState';

const EMPTY_REGIONS: readonly PaintRegion[] = [];
const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};

export interface PaintedOverlayMeshProps {
  modelId: string;
  geometry: THREE.BufferGeometry;
  position?: [number, number, number] | THREE.Vector3;
  visible?: boolean;
  isPainterActive?: boolean;
  meshRef?: React.RefObject<THREE.Mesh | null>;
  matrixWorld?: THREE.Matrix4;
}

export const PaintedOverlayMesh: React.FC<PaintedOverlayMeshProps> = ({
  modelId,
  geometry,
  position,
  visible = true,
  isPainterActive = false,
  meshRef,
  matrixWorld,
}) => {
  const overlayVersion = useSupportPainterStore((s) => s.overlayVersion);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const activeRegions = useSupportPainterStore((s) => s.regions);
  const regionsByModel = useSupportPainterStore((s) => s.regionsByModel);
  const activeSlots = useSupportPainterStore((s) => s.slots);
  const slotsByModel = useSupportPainterStore((s) => s.slotsByModel);
  const activeModelRegionId = useSupportPainterStore((s) => s.activeRegionId);
  const activeRegionIdByModel = useSupportPainterStore((s) => s.activeRegionIdByModel);
  const activeModelSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const activeSlotIdByModel = useSupportPainterStore((s) => s.activeSlotIdByModel);
  const brush = useSupportPainterStore((s) => s.brush);
  const isolation = useSupportPainterStore((s) => s.isolation);

  const hoverState = usePainterHoverState(modelId);
  const overhangPromoteMode = useOverhangPromoteMode();

  const regions = currentModelId === modelId ? activeRegions : (regionsByModel.get(modelId) ?? EMPTY_REGIONS);
  const slots = currentModelId === modelId ? activeSlots : (slotsByModel.get(modelId) ?? DEFAULT_COLOR_SLOTS);
  const activeRegionId =
    currentModelId === modelId ? activeModelRegionId : (activeRegionIdByModel.get(modelId) ?? null);
  const activeSlotId =
    currentModelId === modelId ? activeModelSlotId : (activeSlotIdByModel.get(modelId) ?? 1);

  const overlayMeshRef = useRef<THREE.Mesh>(null);
  const hoverMeshRef = useRef<THREE.Mesh>(null);
  const overhangMeshRef = useRef<THREE.Mesh>(null);

  const poolRef = useRef<OverlayBufferPool | null>(null);
  const hoverPoolRef = useRef<HoverBufferPool | null>(null);
  const overhangGeomRef = useRef<THREE.BufferGeometry | null>(null);

  const planes = getSceneClipPlanes();
  const treeFaceCount = useMemo(
    () => (void overlayVersion, peekOverlayTreeManager(modelId)?.getFaceCount() ?? 0),
    [modelId, overlayVersion],
  );
  const effectiveVisible = visible && (isPainterActive || regions.length > 0 || treeFaceCount > 0);

  useEffect(() => {
    return () => {
      disposeOverlayBufferPool(poolRef.current);
      poolRef.current = null;
      disposeHoverBufferPool(hoverPoolRef.current);
      hoverPoolRef.current = null;
      overhangGeomRef.current?.dispose();
      overhangGeomRef.current = null;
    };
  }, []);

  // 1. Overhang pre-shading mask (active painter mode only)
  useEffect(() => {
    const mesh = overhangMeshRef.current;
    if (overhangGeomRef.current) {
      overhangGeomRef.current.dispose();
      overhangGeomRef.current = null;
    }

    if (!effectiveVisible || !isPainterActive || !brush.overhangOnly) {
      if (mesh) mesh.visible = false;
      return;
    }

    const worldMatrix = matrixWorld ?? meshRef?.current?.matrixWorld;
    const geom = buildOverhangMaskGeometry(geometry, brush.overhangAngleDeg, worldMatrix);
    if (!geom) {
      if (mesh) mesh.visible = false;
      return;
    }

    overhangGeomRef.current = geom;
    if (mesh) {
      mesh.geometry = geom;
      mesh.visible = true;
    }

    return () => {
      if (overhangGeomRef.current === geom) overhangGeomRef.current = null;
      geom.dispose();
    };
  }, [brush.overhangAngleDeg, brush.overhangOnly, effectiveVisible, geometry, isPainterActive, matrixWorld, meshRef]);

  // 2. Painted ROI metallic overlay via persistent buffer pool
  useEffect(() => {
    const mesh = overlayMeshRef.current;
    if (!effectiveVisible) {
      if (poolRef.current) poolRef.current.geometry.setDrawRange(0, 0);
      if (mesh) mesh.visible = false;
      return;
    }

    const treeManager = peekOverlayTreeManager(modelId) ?? (isPainterActive ? getOrCreateOverlayTreeManager(modelId) : null);
    if (!treeManager || treeManager.getFaceCount() === 0) {
      if (poolRef.current) poolRef.current.geometry.setDrawRange(0, 0);
      if (mesh) mesh.visible = false;
      return;
    }

    if (!poolRef.current) poolRef.current = createOverlayBufferPool(4096);
    const vertCount = populateOverlayPool({
      pool: poolRef.current,
      baseGeometry: geometry,
      treeManager,
      regions,
      slots,
      activeRegionId,
      isPainterActive,
      isolation,
    });

    if (mesh) {
      mesh.geometry = poolRef.current.geometry;
      mesh.visible = vertCount > 0;
    }
  }, [activeRegionId, effectiveVisible, geometry, isPainterActive, isolation, modelId, overlayVersion, regions, slots]);

  // 3. Hover preview highlight (active painter mode only)
  useEffect(() => {
    const mesh = hoverMeshRef.current;
    if (!effectiveVisible || !isPainterActive || !hoverState || hoverState.faceIds.length === 0) {
      if (hoverPoolRef.current) hoverPoolRef.current.geometry.setDrawRange(0, 0);
      if (mesh) mesh.visible = false;
      return;
    }

    if (!hoverPoolRef.current) hoverPoolRef.current = createHoverBufferPool(3072);
    const vertCount = populateHoverPool(hoverPoolRef.current, geometry, hoverState.faceIds);
    if (mesh) {
      mesh.geometry = hoverPoolRef.current.geometry;
      mesh.visible = vertCount > 0;
    }
  }, [effectiveVisible, geometry, hoverState, isPainterActive]);

  const metallicMaterial = useMemo(() => createRoiMetallicMaterial(planes), [planes]);
  useEffect(() => () => metallicMaterial.dispose(), [metallicMaterial]);

  useFrame((frameState) => {
    if (!effectiveVisible) return;
    const mesh = overlayMeshRef.current;
    if (mesh && mesh.visible) {
      setOverlayMaterialTime(mesh.material, frameState.clock.getElapsedTime());
    }
  });

  const activeSlot = slots.find((s) => s.id === activeSlotId);
  const hoverColor = overhangPromoteMode
    ? '#FFA500'
    : (brush.toolMode === 'erase' ? '#FF2222' : (activeSlot?.color ?? '#38BDF8'));

  return (
    <group position={position} visible={effectiveVisible} raycast={NOOP_RAYCAST}>
      <mesh ref={overhangMeshRef} renderOrder={1001} raycast={NOOP_RAYCAST} visible={false}>
        <meshBasicMaterial
          color="#a83232"
          transparent
          opacity={0.38}
          side={THREE.DoubleSide}
          depthWrite={false}
          clippingPlanes={planes}
          polygonOffset
          polygonOffsetFactor={-0.5}
          polygonOffsetUnits={-0.5}
        />
      </mesh>
      <mesh ref={hoverMeshRef} renderOrder={1001} raycast={NOOP_RAYCAST} visible={false}>
        <meshBasicMaterial
          color={hoverColor}
          transparent
          opacity={0.35}
          side={THREE.DoubleSide}
          depthWrite={false}
          clippingPlanes={planes}
          polygonOffset
          polygonOffsetFactor={-0.75}
          polygonOffsetUnits={-0.75}
        />
      </mesh>
      <mesh
        ref={overlayMeshRef}
        material={metallicMaterial}
        renderOrder={1001}
        raycast={NOOP_RAYCAST}
        visible={false}
      />
    </group>
  );
};
