'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { getSceneClip, getSceneClipPlanes, subscribeSceneClip } from '@/features/slicing/sceneClipStore';
import { DEFAULT_COLOR_SLOTS, type PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, peekOverlayTreeManager, useSupportPainterStore } from '../state/store';
import {
  buildOverhangMaskGeometry,
  createHoverBufferPool,
  createOverlayBufferPool,
  disposeHoverBufferPool,
  disposeOverlayBufferPool,
  disposeSharedPositionGeometry,
  populateHoverPool,
  populateOverlayPool,
  type HoverBufferPool,
  type OverlayBufferPool,
} from './overlayBufferPool';
import { createRoiMetallicMaterial, setOverlayMaterialSide, setOverlayMaterialTime } from './overlayShaders';
import { getPainterHoverSeq, getPainterHoverSnapshot, useOverhangPromoteMode } from './viewportHoverState';

const EMPTY_REGIONS: readonly PaintRegion[] = [];
const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};
const NO_STENCIL_USER_DATA = { noStencil: true } as const;

export interface PaintedOverlayMeshProps {
  modelId: string;
  geometry: THREE.BufferGeometry;
  position?: [number, number, number] | THREE.Vector3;
  visible?: boolean;
  isPainterActive?: boolean;
  forceDoubleSide?: boolean;
  meshRef?: React.RefObject<THREE.Mesh | null>;
  matrixWorld?: THREE.Matrix4;
}

function resolveOverlaySide(forceDoubleSide: boolean): THREE.Side {
  if (forceDoubleSide) return THREE.DoubleSide;
  const clip = getSceneClip();
  return clip.lower !== null || clip.upper !== null ? THREE.DoubleSide : THREE.FrontSide;
}

export const PaintedOverlayMesh: React.FC<PaintedOverlayMeshProps> = ({
  modelId,
  geometry,
  position,
  visible = true,
  isPainterActive = false,
  forceDoubleSide = false,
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
  const hoverMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const overhangMatRef = useRef<THREE.MeshBasicMaterial>(null);

  const poolRef = useRef<OverlayBufferPool | null>(null);
  const hoverPoolRef = useRef<HoverBufferPool | null>(null);
  const overhangGeomRef = useRef<THREE.BufferGeometry | null>(null);
  const lastHoverSeqRef = useRef<number>(-1);
  const lastHoverGeomRef = useRef<THREE.BufferGeometry | null>(null);

  const planes = getSceneClipPlanes();
  const treeFaceCount = useMemo(
    () => (void overlayVersion, peekOverlayTreeManager(modelId)?.getFaceCount() ?? 0),
    [modelId, overlayVersion],
  );
  const effectiveVisible = visible && (isPainterActive || regions.length > 0 || treeFaceCount > 0);
  const initialSide = resolveOverlaySide(forceDoubleSide);

  useEffect(() => {
    return () => {
      disposeOverlayBufferPool(poolRef.current);
      poolRef.current = null;
      disposeHoverBufferPool(hoverPoolRef.current);
      hoverPoolRef.current = null;
      disposeSharedPositionGeometry(overhangGeomRef.current);
      overhangGeomRef.current = null;
    };
  }, []);

  // 1. Overhang pre-shading mask (active painter mode only, zero-copy shared VBO)
  useEffect(() => {
    const mesh = overhangMeshRef.current;
    if (overhangGeomRef.current) {
      disposeSharedPositionGeometry(overhangGeomRef.current);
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
      disposeSharedPositionGeometry(geom);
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

  // 3. Reset imperative hover sync when visibility/activity/geometry changes
  useEffect(() => {
    lastHoverSeqRef.current = -1;
    if (!effectiveVisible || !isPainterActive) {
      if (hoverPoolRef.current) hoverPoolRef.current.geometry.setDrawRange(0, 0);
      if (hoverMeshRef.current) hoverMeshRef.current.visible = false;
    }
  }, [effectiveVisible, geometry, isPainterActive]);

  const metallicMaterial = useMemo(() => createRoiMetallicMaterial(planes), [planes]);
  useEffect(() => () => metallicMaterial.dispose(), [metallicMaterial]);

  // 4. Dynamically switch FrontSide <-> DoubleSide on Z-clip / X-ray / wireframe / interior view
  useEffect(() => {
    const applySide = () => {
      const nextSide = resolveOverlaySide(forceDoubleSide);
      setOverlayMaterialSide(overlayMeshRef.current?.material, nextSide);
      setOverlayMaterialSide(hoverMatRef.current ?? undefined, nextSide);
      setOverlayMaterialSide(overhangMatRef.current ?? undefined, nextSide);
    };
    applySide();
    return subscribeSceneClip(applySide);
  }, [forceDoubleSide, metallicMaterial]);

  useFrame((frameState) => {
    if (!effectiveVisible) return;

    // Imperatively sync hover preview highlight with 0 React re-renders
    if (isPainterActive) {
      const seq = getPainterHoverSeq();
      if (seq !== lastHoverSeqRef.current || lastHoverGeomRef.current !== geometry) {
        lastHoverSeqRef.current = seq;
        lastHoverGeomRef.current = geometry;
        const hoverMesh = hoverMeshRef.current;
        const hoverState = getPainterHoverSnapshot(modelId);
        if (!hoverState || hoverState.faceIds.length === 0) {
          if (hoverPoolRef.current) hoverPoolRef.current.geometry.setDrawRange(0, 0);
          if (hoverMesh) hoverMesh.visible = false;
        } else {
          if (!hoverPoolRef.current) hoverPoolRef.current = createHoverBufferPool(3072);
          const idxCount = populateHoverPool(hoverPoolRef.current, geometry, hoverState.faceIds);
          if (hoverMesh) {
            hoverMesh.geometry = hoverPoolRef.current.geometry;
            hoverMesh.visible = idxCount > 0;
          }
        }
      }
    }

    // Gate uTime updates: only advance when an animated visual is actually visible
    const mesh = overlayMeshRef.current;
    if (mesh && mesh.visible) {
      const hasAnimatedVisual =
        (isPainterActive && (activeRegionId !== null || (isolation.isIsolated && isolation.isolatedRegionId !== null))) ||
        Boolean(hoverMeshRef.current?.visible) ||
        Boolean(overhangMeshRef.current?.visible);
      if (hasAnimatedVisual) {
        setOverlayMaterialTime(mesh.material, frameState.clock.getElapsedTime());
      }
    }
  });

  const activeSlot = slots.find((s) => s.id === activeSlotId);
  const hoverColor = overhangPromoteMode
    ? '#FFA500'
    : (brush.toolMode === 'erase' ? '#FF2222' : (activeSlot?.color ?? '#38BDF8'));

  return (
    <group position={position} visible={effectiveVisible} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
      <mesh ref={overhangMeshRef} renderOrder={1001} raycast={NOOP_RAYCAST} visible={false} userData={NO_STENCIL_USER_DATA}>
        <meshBasicMaterial
          ref={overhangMatRef}
          color="#a83232"
          transparent
          opacity={0.38}
          side={initialSide}
          depthWrite={false}
          clippingPlanes={planes}
          polygonOffset
          polygonOffsetFactor={-0.5}
          polygonOffsetUnits={-0.5}
        />
      </mesh>
      <mesh ref={hoverMeshRef} renderOrder={1001} raycast={NOOP_RAYCAST} visible={false} userData={NO_STENCIL_USER_DATA}>
        <meshBasicMaterial
          ref={hoverMatRef}
          color={hoverColor}
          transparent
          opacity={0.35}
          side={initialSide}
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
        userData={NO_STENCIL_USER_DATA}
      />
    </group>
  );
};
