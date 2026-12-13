'use client';

import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { DEFAULT_KEYBINDINGS, matchesConfiguredWheel } from '@/hotkeys/hotkeyConfig';
import { hotkeyStore } from '@/hotkeys/hotkeyStore';
import { toLocalPoint } from '@/utils/coordinateTransform';
import { getIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { getCachedClipAwareMeshHit } from '../brushes/clipAwareRaycast';
import { getOrBuildAdjacencyMap, warmSupportPainterGeometry } from '../brushes/meshAdjacency';
import { SupportPainterRaycaster, type StrokeExecutionOptions } from '../brushes/SupportPainterRaycaster';
import type { OverlayTreeManager } from '../core/OverlayTreeManager';
import type { PainterToolMode } from '../core/types';
import { getOrBuildOverhangComponentIndex, promoteOverhangComponent } from '../state/islandPromotion';
import { getOrCreateOverlayTreeManager, useSupportPainterStore } from '../state/store';
import { setSupportPainterStrokeActive } from '../state/strokeLock';
import { registerPainterViewportContext } from './cameraFocusHelper';
import { buildEntityHudHoverState, buildEyedropperHoverPatch, hasEyedropperSemanticChange } from './roiMetrics';
import { StrokeHistorySession } from './strokeHistorySession';
import {
  clearViewportTransientState,
  getLassoPreviewState,
  getNewSeamLock,
  getOverhangPromoteMode,
  getPainterHoverState,
  setLassoPreviewState,
  setPainterHoverState,
  setPainterHudScreenPos,
} from './viewportHoverState';

const LASSO_CLOSE_NDC_THRESHOLD = 0.035;

export type ResolvedPointerStrokeMode = 'paint' | 'erase' | 'chalkLine' | 'select' | 'isolate' | 'eyedropper';

/**
 * OP-3 Chord A gesture classifier:
 * - `paint` + `(Ctrl|Cmd)+LMB` (without Shift/Alt) -> ephemeral `'erase'`
 * - `paint` + `Shift+LMB` (without Ctrl/Cmd) -> `'chalkLine'`
 * - `select` + `Ctrl+Shift+LMB` -> `'isolate'`
 */
export function resolvePointerStrokeMode(
  toolMode: PainterToolMode,
  e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean },
): ResolvedPointerStrokeMode {
  if (toolMode === 'eyedropper') return 'eyedropper';
  if (toolMode === 'select') return e.ctrlKey && e.shiftKey ? 'isolate' : 'select';
  if (toolMode === 'erase') return 'erase';
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) return 'erase';
  if (e.shiftKey && !e.ctrlKey && !e.metaKey) return 'chalkLine';
  return 'paint';
}

function safeCapture(canvas: HTMLCanvasElement, pointerId: number, release = false): void {
  try {
    if (release) { if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId); }
    else canvas.setPointerCapture(pointerId);
  } catch { /* ignore */ }
}

function getNdcFromPointer(canvas: HTMLCanvasElement, e: PointerEvent): THREE.Vector2 | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
}

function selectModelRegionAndSlot(modelId: string, regionId: string): void {
  const s = useSupportPainterStore.getState();
  if (s.currentModelId !== modelId) return;
  s.setActiveRegionId(regionId);
  const reg = s.regions.find((r) => r.id === regionId);
  if (reg) s.setActiveSlotId(reg.slotId);
}

function isActiveSlotLocked(): boolean {
  const s = useSupportPainterStore.getState();
  return Boolean(s.slots.find((slot) => slot.id === s.activeSlotId)?.locked);
}

function createPainterRaycaster(modelId: string, treeManager: OverlayTreeManager): SupportPainterRaycaster {
  return new SupportPainterRaycaster(treeManager, {
    onSelectRegion: (regionId) => selectModelRegionAndSlot(modelId, regionId),
    onEyedropperPick: (pick) => { if (pick.regionId) selectModelRegionAndSlot(modelId, pick.regionId); },
    getHoverFaceIds: () => {
      const hover = getPainterHoverState(modelId);
      return hover && !hover.truncated ? hover.faceIds : undefined;
    },
    onTreeMutated: () => useSupportPainterStore.getState().bumpOverlayVersion(),
  });
}

export function useSupportPainterInteraction(
  meshRef: React.RefObject<THREE.Mesh | null>,
  isActive: boolean,
  modelId: string,
): void {
  const { camera, gl, controls, scene } = useThree();
  const sessionRef = useRef<StrokeHistorySession | null>(null);
  const toolsRef = useRef<{ modelId: string; treeManager: OverlayTreeManager; raycaster: SupportPainterRaycaster } | null>(null);

  useEffect(() => {
    if (!isActive || !meshRef.current) return;
    return registerPainterViewportContext(modelId, {
      modelId,
      mesh: meshRef.current,
      camera,
      controls: (controls as unknown as OrbitControlsImpl | null) ?? null,
      scene,
    });
  }, [camera, controls, isActive, meshRef, modelId, scene]);

  useEffect(() => {
    if (!isActive) {
      setSupportPainterStrokeActive(false);
      clearViewportTransientState(modelId);
    }
  }, [isActive, modelId]);

  useEffect(() => {
    if (!isActive || !meshRef.current) {
      setSupportPainterStrokeActive(false);
      return;
    }

    const mesh = meshRef.current;
    if (mesh.geometry) warmSupportPainterGeometry(mesh.geometry);
    if (!sessionRef.current) sessionRef.current = new StrokeHistorySession();
    const session = sessionRef.current;

    const canvas = gl.domElement;
    const testRaycaster = new THREE.Raycaster();
    let isDragging = false;
    let lastMousePos: THREE.Vector2 | null = null;
    let activeStroke: { regionId: string; mode: 'paint' | 'erase'; execOptions: StrokeExecutionOptions } | null = null;

    const getSessionTools = () => {
      const treeManager = getOrCreateOverlayTreeManager(modelId);
      if (toolsRef.current?.modelId === modelId && toolsRef.current.treeManager === treeManager) {
        return toolsRef.current;
      }
      const raycaster = createPainterRaycaster(modelId, treeManager);
      toolsRef.current = { modelId, treeManager, raycaster };
      return toolsRef.current;
    };

    const ensureModelSelected = () => {
      const s = useSupportPainterStore.getState();
      if (s.currentModelId !== modelId) s.setCurrentModelId(modelId);
    };

    const beginDeltaStroke = (mode: 'paint' | 'erase') => {
      const s = useSupportPainterStore.getState();
      const { treeManager } = getSessionTools();
      const ctx = session.begin({
        modelId,
        treeManager,
        mode,
        strokeSlotId: s.activeSlotId,
        newSeamLock: getNewSeamLock(),
        regions: s.regions,
        slots: s.slots,
        activeRegionId: s.activeRegionId,
      });
      return {
        regionId: ctx.strokeRegionId,
        mode: ctx.mode,
        execOptions: { lockedRegionIds: ctx.lockedRegionIds, touchedFacesOut: ctx.touchedFaces } as StrokeExecutionOptions,
      };
    };

    const commitStroke = () => {
      const s = useSupportPainterStore.getState();
      const { treeManager } = getSessionTools();
      if (s.currentModelId !== modelId || !meshRef.current?.geometry) {
        session.discard(treeManager);
        return;
      }
      session.commit(treeManager, meshRef.current, getOrBuildAdjacencyMap(meshRef.current.geometry));
    };

    const finalizeActiveStroke = (pointerId?: number) => {
      if (pointerId !== undefined) safeCapture(canvas, pointerId, true);
      isDragging = false;
      lastMousePos = null;
      activeStroke = null;
      setSupportPainterStrokeActive(false);
      if (session.isActive()) commitStroke();
    };

    const commitLassoPolygon = () => {
      const lasso = getLassoPreviewState(modelId);
      if (!lasso || lasso.ndcPoints.length < 3 || !meshRef.current) { setLassoPreviewState(null); return; }
      ensureModelSelected();
      const s = useSupportPainterStore.getState();
      const mode: 'paint' | 'erase' = s.brush.toolMode === 'erase' ? 'erase' : 'paint';
      if (mode === 'paint' && isActiveSlotLocked()) { setLassoPreviewState(null); return; }
      const stroke = beginDeltaStroke(mode);
      const effectiveBrush = mode === 'erase' ? { ...s.brush, toolMode: 'erase' as const } : s.brush;
      getSessionTools().raycaster.paintLasso(
        meshRef.current, camera, lasso.ndcPoints, effectiveBrush, stroke.regionId,
        { seedFaceId: lasso.seedFaceId }, false, stroke.execOptions,
      );
      setLassoPreviewState(null);
      commitStroke();
    };

    const paintAtMouse = (mouse: THREE.Vector2, skipVersionIncrement = false) => {
      if (!meshRef.current || !activeStroke) return;
      const s = useSupportPainterStore.getState();
      const effectiveBrush = activeStroke.mode === 'erase' ? { ...s.brush, toolMode: 'erase' as const } : s.brush;
      getSessionTools().raycaster.applyStroke(
        mouse, camera, meshRef.current, effectiveBrush, activeStroke.regionId, skipVersionIncrement, activeStroke.execOptions,
      );
    };

    const handleWheel = (e: WheelEvent) => {
      const painterBindings = hotkeyStore.getState().config.SUPPORT_PAINTER ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER;
      const angleBinding = painterBindings.ADJUST_DIHEDRAL_ANGLE ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.ADJUST_DIHEDRAL_ANGLE;
      const radiusBinding = painterBindings.ADJUST_BRUSH_RADIUS ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.ADJUST_BRUSH_RADIUS;
      const isAngleWheel = matchesConfiguredWheel(e, angleBinding);
      const isRadiusWheel = !isAngleWheel && matchesConfiguredWheel(e, radiusBinding);
      if (!isAngleWheel && !isRadiusWheel) return;
      e.preventDefault();
      e.stopPropagation();

      const s = useSupportPainterStore.getState();
      const delta = e.deltaY < 0 ? 1 : -1;
      if (isAngleWheel || s.brush.shape === 'smartFill') {
        s.updateBrush({ dihedralAngleDeg: Math.min(90, Math.max(1, s.brush.dihedralAngleDeg + delta * 5)) });
      } else {
        s.updateBrush({ radiusMm: Math.min(100, Math.max(0.1, Math.round((s.brush.radiusMm + delta * 0.2) * 10) / 10)) });
      }
    };

    const handleContextMenu = (e: MouseEvent) => {
      const s = useSupportPainterStore.getState();
      const lasso = getLassoPreviewState(modelId);
      if (!s.chalkAnchor && !lasso) return;
      e.preventDefault();
      e.stopPropagation();
      if (s.chalkAnchor) s.setChalkAnchor(null);
      if (lasso) setLassoPreviewState(null);
    };

    const handlePointerDown = (e: PointerEvent) => {
      const s = useSupportPainterStore.getState();
      if (e.button === 2) {
        if (s.chalkAnchor || getLassoPreviewState(modelId)) {
          if (s.chalkAnchor) s.setChalkAnchor(null);
          if (getLassoPreviewState(modelId)) setLassoPreviewState(null);
          e.preventDefault(); e.stopPropagation();
        }
        return;
      }
      if (e.button !== 0 || !meshRef.current) return;
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && activeEl !== canvas && activeEl !== document.body) {
        activeEl.blur();
      }
      const mouse = getNdcFromPointer(canvas, e);
      if (!mouse) return;

      const hit = getCachedClipAwareMeshHit(testRaycaster, meshRef.current, mouse.x, mouse.y, camera);
      if (!hit) { if (s.chalkAnchor) s.setChalkAnchor(null); return; }

      ensureModelSelected();
      const active = useSupportPainterStore.getState();
      if (getOverhangPromoteMode() && typeof hit.faceIndex === 'number') {
        const snap = getIslandAnalysisSnapshot(modelId);
        if (snap && snap.overhangIslands.length > 0 && meshRef.current.geometry) {
          const index = getOrBuildOverhangComponentIndex(meshRef.current.geometry, snap.overhangIslands, meshRef.current.matrixWorld);
          const compIdx = index.faceToComponent[hit.faceIndex];
          if (compIdx >= 0) {
            promoteOverhangComponent({
              modelId,
              mesh: meshRef.current,
              component: index.components[compIdx],
              treeManager: getSessionTools().treeManager,
              adjacencyMap: getOrBuildAdjacencyMap(meshRef.current.geometry),
            });
          }
        }
        e.preventDefault(); e.stopPropagation(); return;
      }

      const localPoint = toLocalPoint(hit.point, meshRef.current.matrixWorld);
      const localNormal = hit.face?.normal ? hit.face.normal.clone() : new THREE.Vector3(0, 0, 1);

      const resolvedMode = active.eyedropper.active
        ? 'eyedropper'
        : resolvePointerStrokeMode(active.brush.toolMode, e);

      if (resolvedMode === 'eyedropper') {
        const picked = getSessionTools().raycaster.pickAtMouse(mouse, camera, meshRef.current);
        if (picked?.regionId) {
          selectModelRegionAndSlot(modelId, picked.regionId);
          if (!active.eyedropper.isSpringLoaded) active.setEyedropper({ active: false });
        }
        e.preventDefault(); e.stopPropagation(); return;
      }

      if (resolvedMode === 'select' || resolvedMode === 'isolate') {
        const picked = getSessionTools().raycaster.pickAtMouse(mouse, camera, meshRef.current);
        if (picked?.regionId) {
          if (resolvedMode === 'isolate') {
            const same = active.isolation.isIsolated && active.isolation.isolatedRegionId === picked.regionId;
            active.setIsolation({ isIsolated: !same, isolatedRegionId: same ? null : picked.regionId, isInverted: false });
          } else {
            selectModelRegionAndSlot(modelId, picked.regionId);
          }
        }
        e.preventDefault(); e.stopPropagation(); return;
      }

      if (active.brush.shape === 'lasso') {
        const prev = getLassoPreviewState(modelId);
        const ndcPt = { x: mouse.x, y: mouse.y };
        if (prev && prev.ndcPoints.length >= 3) {
          const closeDist = Math.hypot(ndcPt.x - prev.ndcPoints[0].x, ndcPt.y - prev.ndcPoints[0].y);
          if (e.detail >= 2 || closeDist <= LASSO_CLOSE_NDC_THRESHOLD) {
            commitLassoPolygon(); e.preventDefault(); e.stopPropagation(); return;
          }
        }
        setLassoPreviewState({
          modelId,
          localPoints: prev ? [...prev.localPoints, localPoint] : [localPoint],
          ndcPoints: prev ? [...prev.ndcPoints, ndcPt] : [ndcPt],
          seedFaceId: prev?.seedFaceId ?? (typeof hit.faceIndex === 'number' ? hit.faceIndex : undefined),
        });
        e.preventDefault(); e.stopPropagation(); return;
      }

      if (active.brush.shape === 'chalkLine' || resolvedMode === 'chalkLine' || active.chalkAnchor !== null) {
        if (!active.chalkAnchor) {
          active.setChalkAnchor({ point: localPoint, normal: localNormal, screenPos: mouse.clone(), faceIndex: hit.faceIndex ?? undefined });
        } else {
          const chalkMode: 'paint' | 'erase' = resolvedMode === 'erase' ? 'erase' : 'paint';
          if (chalkMode === 'paint' && isActiveSlotLocked()) {
            useSupportPainterStore.getState().setChalkAnchor(null);
            e.preventDefault(); e.stopPropagation(); return;
          }
          const stroke = beginDeltaStroke(chalkMode);
          const effectiveBrush = chalkMode === 'erase' ? { ...active.brush, toolMode: 'erase' as const } : active.brush;
          getSessionTools().raycaster.paintStraightLineScreenSpace(
            meshRef.current, active.chalkAnchor.point, localPoint, effectiveBrush, stroke.regionId, camera, undefined, stroke.execOptions,
          );
          useSupportPainterStore.getState().setChalkAnchor(null);
          commitStroke();
        }
        e.preventDefault(); e.stopPropagation(); return;
      }

      const strokeMode: 'paint' | 'erase' = resolvedMode === 'erase' ? 'erase' : 'paint';
      if (strokeMode === 'paint' && isActiveSlotLocked()) {
        e.preventDefault(); e.stopPropagation(); return;
      }

      activeStroke = beginDeltaStroke(strokeMode);
      isDragging = true;
      lastMousePos = mouse.clone();
      setSupportPainterStrokeActive(true);
      safeCapture(canvas, e.pointerId);
      paintAtMouse(mouse);
      e.preventDefault();
      e.stopPropagation();
    };

    const handlePointerMove = (e: PointerEvent) => {
      const currentMouse = getNdcFromPointer(canvas, e);
      if (!currentMouse || !meshRef.current) return;
      const s = useSupportPainterStore.getState();
      const screenPos = { x: e.clientX, y: e.clientY };

      if (s.chalkAnchor) {
        const hit = getCachedClipAwareMeshHit(testRaycaster, meshRef.current, currentMouse.x, currentMouse.y, camera);
        if (hit) {
          setPainterHoverState({
            modelId,
            faceIds: typeof hit.faceIndex === 'number' ? [hit.faceIndex] : [],
            point: toLocalPoint(hit.point, meshRef.current.matrixWorld),
            normal: hit.face?.normal?.clone(),
            faceIndex: hit.faceIndex ?? undefined,
          });
        }
      }

      if (s.eyedropper.active || s.brush.toolMode === 'eyedropper') {
        setPainterHudScreenPos(screenPos.x, screenPos.y);
        const patch = buildEyedropperHoverPatch(getSessionTools().raycaster.pickAtMouse(currentMouse, camera, meshRef.current), screenPos, s.regions, s.slots);
        if (hasEyedropperSemanticChange(s.eyedropper, patch)) s.setEyedropper(patch);
      }

      if (!isDragging && s.brush.toolMode === 'select' && !s.eyedropper.active) {
        setPainterHudScreenPos(screenPos.x, screenPos.y);
        const picked = getSessionTools().raycaster.pickAtMouse(currentMouse, camera, meshRef.current);
        if (!picked?.regionId) { if (s.entityHud?.visible) s.setEntityHud(null); }
        else if (!s.entityHud?.visible || s.entityHud.regionId !== picked.regionId) {
          s.setEntityHud(buildEntityHudHoverState(meshRef.current, picked, screenPos, s.regions, s.slots));
        }
      } else if (s.brush.toolMode !== 'select' && s.entityHud?.visible) {
        s.setEntityHud(null);
      }

      if (!isDragging) return;
      if (lastMousePos && lastMousePos.distanceTo(currentMouse) > 0.015) {
        const steps = Math.min(5, Math.ceil(lastMousePos.distanceTo(currentMouse) / 0.015));
        for (let i = 1; i <= steps; i++) paintAtMouse(new THREE.Vector2().lerpVectors(lastMousePos, currentMouse, i / steps), true);
        useSupportPainterStore.getState().bumpOverlayVersion();
      } else {
        paintAtMouse(currentMouse);
      }
      lastMousePos = currentMouse.clone();
      e.preventDefault(); e.stopPropagation();
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (!isDragging && !session.isActive()) { setSupportPainterStrokeActive(false); return; }
      finalizeActiveStroke(e.pointerId);
      e.preventDefault(); e.stopPropagation();
    };
    const handlePointerCancel = (e: Event) => finalizeActiveStroke('pointerId' in e && typeof e.pointerId === 'number' ? e.pointerId : undefined);

    canvas.addEventListener('wheel', handleWheel, { capture: true, passive: false });
    canvas.addEventListener('pointerdown', handlePointerDown);
    canvas.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('blur', handlePointerCancel);

    return () => {
      canvas.removeEventListener('wheel', handleWheel, { capture: true });
      canvas.removeEventListener('pointerdown', handlePointerDown);
      canvas.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('blur', handlePointerCancel);
      finalizeActiveStroke();
      clearViewportTransientState(modelId);
      const s = useSupportPainterStore.getState();
      if (s.currentModelId === modelId && s.entityHud) s.setEntityHud(null);
    };
  }, [camera, gl.domElement, isActive, meshRef, modelId]);
}
