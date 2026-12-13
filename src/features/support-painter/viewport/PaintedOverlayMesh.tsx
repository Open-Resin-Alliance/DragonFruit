'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { getSceneClip, getSceneClipPlanes, subscribeSceneClip } from '@/features/slicing/sceneClipStore';
import {
  captureGeometryTopologyStamp,
  matchesGeometryTopologyStamp,
  resolvePainterGeometry,
  type GeometryTopologyStamp,
} from '../core/geometryUtils';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import { DEFAULT_COLOR_SLOTS, type PaintRegion } from '../core/types';
import { getOrCreateOverlayTreeManager, peekOverlayTreeManager, useSupportPainterStore } from '../state/store';
import {
  clearOverlayBufferArena,
  createOverlayBufferArena,
  disposeOverlayBufferArena,
  syncOverlayBufferArena,
  type OverlayBufferArena,
} from './overlayBufferArena';
import {
  buildOverhangMaskGeometry,
  createHoverBufferPool,
  disposeHoverBufferPool,
  disposeSharedPositionGeometry,
  populateHoverPool,
  type HoverBufferPool,
} from './overlayBufferPool';
import { createRoiMetallicMaterial, setOverlayMaterialSide, setOverlayMaterialTime } from './overlayShaders';
import {
  getOverhangHighlightPulse, getOverhangHighlightPulseSeq, getPainterHoverSeq, getPainterHoverSnapshot,
  setOverhangHighlightPulse, useEphemeralEraseHeld, useOverhangPromoteMode,
} from './viewportHoverState';

const EMPTY_REGIONS: readonly PaintRegion[] = [];
const NOOP_RAYCAST: THREE.Mesh['raycast'] = () => {};
const NO_STENCIL_USER_DATA = { noStencil: true } as const;
const PULSE_COLOR_BASE = new THREE.Color('#FFA500');
const PULSE_COLOR_PEAK = new THREE.Color('#FFF3C4');
const PULSE_DURATION_MS = 1300;

export const PAINTER_OVERLAY_RENDER_ORDER = {
  overhangMask: 996,
  hoverPreview: 997,
  overhangPulse: 998,
  paintedRoiOpaque: 1001,
} as const;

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
  modelId, geometry, position, visible = true, isPainterActive = false, forceDoubleSide = false, meshRef, matrixWorld,
}) => {
  const overlayVersion = useSupportPainterStore((s) => s.overlayVersion);
  const currentModelId = useSupportPainterStore((s) => s.currentModelId);
  const activeRegions = useSupportPainterStore((s) => s.regions);
  const regionsByModel = useSupportPainterStore((s) => s.regionsByModel);
  const activeSlots = useSupportPainterStore((s) => s.slots);
  const slotsByModel = useSupportPainterStore((s) => s.slotsByModel);
  const activeModelRegionId = useSupportPainterStore((s) => s.activeRegionId);
  const selectedRegionIds = useSupportPainterStore((s) => s.selectedRegionIds);
  const activeRegionIdByModel = useSupportPainterStore((s) => s.activeRegionIdByModel);
  const activeModelSlotId = useSupportPainterStore((s) => s.activeSlotId);
  const activeSlotIdByModel = useSupportPainterStore((s) => s.activeSlotIdByModel);
  const brush = useSupportPainterStore((s) => s.brush);
  const isolation = useSupportPainterStore((s) => s.isolation);
  const overhangPromoteMode = useOverhangPromoteMode();
  const ephemeralEraseHeld = useEphemeralEraseHeld();

  const regions = currentModelId === modelId ? activeRegions : (regionsByModel.get(modelId) ?? EMPTY_REGIONS);
  const slots = currentModelId === modelId ? activeSlots : (slotsByModel.get(modelId) ?? DEFAULT_COLOR_SLOTS);
  const activeRegionId = currentModelId === modelId ? activeModelRegionId : (activeRegionIdByModel.get(modelId) ?? null);
  const selectedRegionIdSet = useMemo(
    () => (currentModelId === modelId && selectedRegionIds.length > 0 ? new Set(selectedRegionIds) : undefined),
    [currentModelId, modelId, selectedRegionIds],
  );
  const activeSlotId = currentModelId === modelId ? activeModelSlotId : (activeSlotIdByModel.get(modelId) ?? 1);

  const overlayMeshRef = useRef<THREE.Mesh>(null);
  const hoverMeshRef = useRef<THREE.Mesh>(null);
  const overhangMeshRef = useRef<THREE.Mesh>(null);
  const overhangPulseMeshRef = useRef<THREE.Mesh>(null);
  const hoverMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const overhangMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const overhangPulseMatRef = useRef<THREE.MeshBasicMaterial>(null);

  const arenaRef = useRef<OverlayBufferArena | null>(null);
  const hoverPoolRef = useRef<HoverBufferPool | null>(null);
  const overhangPulsePoolRef = useRef<HoverBufferPool | null>(null);
  const overhangGeomRef = useRef<THREE.BufferGeometry | null>(null);
  const lastHoverSeqRef = useRef<number>(-1);
  const lastHoverGeomStampRef = useRef<GeometryTopologyStamp | null>(null);
  const lastPulseSeqRef = useRef<number>(-1);
  const lastPulseGeomStampRef = useRef<GeometryTopologyStamp | null>(null);
  const needsSyncRef = useRef<boolean>(true);
  const needsFullRebuildRef = useRef<boolean>(true);
  const lastSyncedTreeRef = useRef<OverlayTreeManager | null>(null);
  const lastSyncedGeomStampRef = useRef<GeometryTopologyStamp | null>(null);
  const styleParamsRef = useRef({ regions, slots, activeRegionId, selectedRegionIdSet, isPainterActive, isolation });

  const planes = getSceneClipPlanes();
  const treeFaceCount = useMemo(
    () => (void overlayVersion, peekOverlayTreeManager(modelId)?.getFaceCount() ?? 0),
    [modelId, overlayVersion],
  );
  const effectiveVisible = visible && (isPainterActive || regions.length > 0 || treeFaceCount > 0);
  const initialSide = resolveOverlaySide(forceDoubleSide);

  useEffect(() => () => {
    disposeOverlayBufferArena(arenaRef.current); arenaRef.current = null;
    disposeHoverBufferPool(hoverPoolRef.current); hoverPoolRef.current = null;
    disposeHoverBufferPool(overhangPulsePoolRef.current); overhangPulsePoolRef.current = null;
    disposeSharedPositionGeometry(overhangGeomRef.current); overhangGeomRef.current = null;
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
    const activeGeom = resolvePainterGeometry(meshRef?.current) ?? geometry;
    const geom = buildOverhangMaskGeometry(activeGeom, brush.overhangAngleDeg, worldMatrix);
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

  // 2. Schedule full arena rebuild when styling, visibility, isolation, or model geometry changes
  useEffect(() => {
    styleParamsRef.current = { regions, slots, activeRegionId, selectedRegionIdSet, isPainterActive, isolation };
    needsFullRebuildRef.current = true;
    needsSyncRef.current = true;
    if (!effectiveVisible) {
      if (arenaRef.current) clearOverlayBufferArena(arenaRef.current);
      if (overlayMeshRef.current) overlayMeshRef.current.visible = false;
    }
  }, [activeRegionId, effectiveVisible, geometry, isPainterActive, isolation, modelId, regions, selectedRegionIdSet, slots]);

  // 2b. Schedule incremental dirty-face arena flush when tree version advances
  useEffect(() => {
    needsSyncRef.current = true;
  }, [overlayVersion]);

  // 3. Reset imperative hover/pulse sync when visibility/activity/geometry changes
  useEffect(() => {
    lastHoverSeqRef.current = -1;
    lastPulseSeqRef.current = -1;
    if (!effectiveVisible || !isPainterActive) {
      if (hoverPoolRef.current) hoverPoolRef.current.geometry.setDrawRange(0, 0);
      if (hoverMeshRef.current) hoverMeshRef.current.visible = false;
      if (overhangPulsePoolRef.current) overhangPulsePoolRef.current.geometry.setDrawRange(0, 0);
      if (overhangPulseMeshRef.current) overhangPulseMeshRef.current.visible = false;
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
      setOverlayMaterialSide(overhangPulseMatRef.current ?? undefined, nextSide);
    };
    applySide();
    return subscribeSceneClip(applySide);
  }, [forceDoubleSide, metallicMaterial]);

  useFrame((frameState) => {
    if (!effectiveVisible) return;

    const activeGeom = resolvePainterGeometry(meshRef?.current) ?? geometry;
    const syncedGeomChanged = !matchesGeometryTopologyStamp(lastSyncedGeomStampRef.current, activeGeom);

    // Flush dirty-face overlay arena at most once per animation frame (60 Hz coalesced)
    const treeManager = peekOverlayTreeManager(modelId) ?? (isPainterActive ? getOrCreateOverlayTreeManager(modelId) : null);
    if (needsSyncRef.current || needsFullRebuildRef.current || syncedGeomChanged || treeManager?.hasDirtyChanges()) {
      const overlayMesh = overlayMeshRef.current;
      if (!treeManager || treeManager.getFaceCount() === 0) {
        treeManager?.consumeDirtyFaces();
        if (arenaRef.current) clearOverlayBufferArena(arenaRef.current);
        if (overlayMesh) overlayMesh.visible = false;
      } else {
        if (!arenaRef.current) arenaRef.current = createOverlayBufferArena(4096);
        const forceFull =
          needsFullRebuildRef.current ||
          lastSyncedTreeRef.current !== treeManager ||
          syncedGeomChanged;
        const p = styleParamsRef.current;
        const vertCount = syncOverlayBufferArena({
          arena: arenaRef.current, baseGeometry: activeGeom, treeManager,
          regions: p.regions, slots: p.slots, activeRegionId: p.activeRegionId,
          selectedRegionIds: p.selectedRegionIdSet, isPainterActive: p.isPainterActive, isolation: p.isolation, forceFullRebuild: forceFull,
        });
        lastSyncedTreeRef.current = treeManager;
        lastSyncedGeomStampRef.current = captureGeometryTopologyStamp(activeGeom);
        if (overlayMesh) {
          overlayMesh.geometry = arenaRef.current.geometry;
          overlayMesh.visible = vertCount > 0;
        }
      }
      needsSyncRef.current = false;
      needsFullRebuildRef.current = false;
    }

    // Imperatively sync hover preview highlight with 0 React re-renders
    if (isPainterActive) {
      const seq = getPainterHoverSeq();
      if (seq !== lastHoverSeqRef.current || !matchesGeometryTopologyStamp(lastHoverGeomStampRef.current, activeGeom)) {
        lastHoverSeqRef.current = seq;
        lastHoverGeomStampRef.current = captureGeometryTopologyStamp(activeGeom);
        const hoverMesh = hoverMeshRef.current;
        const hoverState = getPainterHoverSnapshot(modelId);
        if (!hoverState || hoverState.faceIds.length === 0) {
          if (hoverPoolRef.current) hoverPoolRef.current.geometry.setDrawRange(0, 0);
          if (hoverMesh) hoverMesh.visible = false;
        } else {
          if (!hoverPoolRef.current) hoverPoolRef.current = createHoverBufferPool(3072);
          const idxCount = populateHoverPool(hoverPoolRef.current, activeGeom, hoverState.faceIds);
          if (hoverMesh) { hoverMesh.geometry = hoverPoolRef.current.geometry; hoverMesh.visible = idxCount > 0; }
        }
      }
    }

    // Imperatively sync overhang hover/click pulse (works even when full-model showOverhangs is OFF)
    const pulseSeq = getOverhangHighlightPulseSeq();
    const pulse = getOverhangHighlightPulse(modelId);
    const pulseMesh = overhangPulseMeshRef.current;
    if (pulseSeq !== lastPulseSeqRef.current || !matchesGeometryTopologyStamp(lastPulseGeomStampRef.current, activeGeom)) {
      lastPulseSeqRef.current = pulseSeq;
      lastPulseGeomStampRef.current = captureGeometryTopologyStamp(activeGeom);
      if (!pulse || pulse.faceIds.length === 0) {
        if (overhangPulsePoolRef.current) overhangPulsePoolRef.current.geometry.setDrawRange(0, 0);
        if (pulseMesh) pulseMesh.visible = false;
      } else {
        if (!overhangPulsePoolRef.current) overhangPulsePoolRef.current = createHoverBufferPool(3072);
        const idxCount = populateHoverPool(overhangPulsePoolRef.current, activeGeom, pulse.faceIds);
        if (pulseMesh) { pulseMesh.geometry = overhangPulsePoolRef.current.geometry; pulseMesh.visible = idxCount > 0; }
      }
    }
    if (pulse && pulseMesh?.visible && overhangPulseMatRef.current) {
      const elapsed = Math.max(0, performance.now() - pulse.startedAtMs);
      if (pulse.mode === 'pulse' && elapsed >= PULSE_DURATION_MS) {
        setOverhangHighlightPulse(null);
        pulseMesh.visible = false;
      } else {
        const wave = pulse.mode === 'pulse'
          ? 0.5 + 0.5 * Math.sin((elapsed / PULSE_DURATION_MS) * 2.5 * Math.PI * 2 - Math.PI / 2)
          : 0.5 + 0.5 * Math.sin((elapsed / 1000) * Math.PI * 2.5);
        const damping = pulse.mode === 'pulse' ? 1 - (elapsed / PULSE_DURATION_MS) * 0.65 : 1;
        overhangPulseMatRef.current.opacity = (0.24 + 0.46 * wave) * damping;
        overhangPulseMatRef.current.color.copy(PULSE_COLOR_BASE).lerp(PULSE_COLOR_PEAK, wave);
      }
    }

    // Gate uTime updates: only advance when an animated visual is actually visible
    const mesh = overlayMeshRef.current;
    if (mesh?.visible) {
      const hasAnimatedVisual =
        (isPainterActive && (activeRegionId !== null || Boolean(selectedRegionIdSet?.size) || (isolation.isIsolated && isolation.isolatedRegionId !== null))) ||
        Boolean(hoverMeshRef.current?.visible) || Boolean(overhangMeshRef.current?.visible);
      if (hasAnimatedVisual) setOverlayMaterialTime(mesh.material, frameState.clock.getElapsedTime());
    }
  });

  const activeSlot = slots.find((s) => s.id === activeSlotId);
  const isErasePreview = brush.toolMode === 'erase' || (brush.toolMode === 'paint' && ephemeralEraseHeld);
  const hoverColor = overhangPromoteMode ? '#FFA500' : (isErasePreview ? '#FF2222' : (activeSlot?.color ?? '#38BDF8'));

  return (
    <group position={position} visible={effectiveVisible} raycast={NOOP_RAYCAST} userData={NO_STENCIL_USER_DATA}>
      <mesh ref={overhangMeshRef} frustumCulled={false} renderOrder={PAINTER_OVERLAY_RENDER_ORDER.overhangMask} raycast={NOOP_RAYCAST} visible={false} userData={NO_STENCIL_USER_DATA}>
        <meshBasicMaterial ref={overhangMatRef} color="#a83232" transparent opacity={0.38} side={initialSide} depthWrite={false} clippingPlanes={planes} polygonOffset polygonOffsetFactor={-0.5} polygonOffsetUnits={-0.5} />
      </mesh>
      <mesh ref={hoverMeshRef} frustumCulled={false} renderOrder={PAINTER_OVERLAY_RENDER_ORDER.hoverPreview} raycast={NOOP_RAYCAST} visible={false} userData={NO_STENCIL_USER_DATA}>
        <meshBasicMaterial ref={hoverMatRef} color={hoverColor} transparent opacity={0.35} side={initialSide} depthWrite={false} clippingPlanes={planes} polygonOffset polygonOffsetFactor={-0.75} polygonOffsetUnits={-0.75} />
      </mesh>
      <mesh ref={overlayMeshRef} frustumCulled={false} material={metallicMaterial} renderOrder={PAINTER_OVERLAY_RENDER_ORDER.paintedRoiOpaque} raycast={NOOP_RAYCAST} visible={false} userData={NO_STENCIL_USER_DATA} />
      <mesh ref={overhangPulseMeshRef} frustumCulled={false} renderOrder={PAINTER_OVERLAY_RENDER_ORDER.overhangPulse} raycast={NOOP_RAYCAST} visible={false} userData={NO_STENCIL_USER_DATA}>
        <meshBasicMaterial ref={overhangPulseMatRef} color="#FFA500" transparent opacity={0.45} side={initialSide} depthWrite={false} clippingPlanes={planes} polygonOffset polygonOffsetFactor={-1} polygonOffsetUnits={-1} />
      </mesh>
    </group>
  );
};
