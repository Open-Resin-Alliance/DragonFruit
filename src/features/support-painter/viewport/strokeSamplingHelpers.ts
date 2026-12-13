import * as THREE from 'three';
import { DEFAULT_KEYBINDINGS, matchesConfiguredWheel } from '@/hotkeys/hotkeyConfig';
import { hotkeyStore } from '@/hotkeys/hotkeyStore';
import { getCachedClipAwareMeshHit } from '../brushes/clipAwareRaycast';
import type { StrokeExecutionOptions, SupportPainterRaycaster } from '../brushes/SupportPainterRaycaster';
import { isSmartFillBrushShape, type BrushSettings } from '../core/types';
import { useSupportPainterStore } from '../state/store';

export interface PointerSample {
  clientX: number;
  clientY: number;
}

export interface StrokeHitAnchor {
  worldPoint: THREE.Vector3;
  worldNormal: THREE.Vector3;
  faceIndex: number;
  ndc: THREE.Vector2;
}

export const STAMP2D_MIN_DIM_MM = 0.2;
export const STAMP2D_MAX_DIM_MM = 50.0;
const MAX_STROKE_SUBSTEPS = 64;
const STAMP2D_SCALE_STEP = 1.1;
const STAMP2D_ROTATION_STEP_DEG = 5;

/** Extracts coalesced high-frequency pointer samples with safe single-event fallback. */
export function extractCoalescedPointerSamples(e: PointerEvent): PointerSample[] {
  if (typeof e.getCoalescedEvents === 'function') {
    const coalesced = e.getCoalescedEvents();
    if (coalesced && coalesced.length > 0) {
      return coalesced.map((ev) => ({ clientX: ev.clientX, clientY: ev.clientY }));
    }
  }
  return [{ clientX: e.clientX, clientY: e.clientY }];
}

let canvasRectCache = new WeakMap<HTMLCanvasElement, DOMRect>();
const observedCanvases = new WeakSet<HTMLCanvasElement>();
let sharedResizeObserver: ResizeObserver | null = null;
let windowRectInvalidationAttached = false;

function invalidateCanvasRectCache(): void {
  canvasRectCache = new WeakMap<HTMLCanvasElement, DOMRect>();
}

function ensureCanvasRectWatchers(canvas: HTMLCanvasElement): void {
  if (!windowRectInvalidationAttached && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    windowRectInvalidationAttached = true;
    window.addEventListener('resize', invalidateCanvasRectCache, { passive: true });
    window.addEventListener('scroll', invalidateCanvasRectCache, { capture: true, passive: true });
  }
  if (typeof ResizeObserver !== 'undefined' && !observedCanvases.has(canvas)) {
    observedCanvases.add(canvas);
    if (typeof Element === 'undefined' || canvas instanceof Element) {
      if (!sharedResizeObserver) {
        sharedResizeObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            canvasRectCache.delete(entry.target as HTMLCanvasElement);
          }
        });
      }
      sharedResizeObserver.observe(canvas);
    }
  }
}

function getCachedCanvasRect(canvas: HTMLCanvasElement): DOMRect {
  let rect = canvasRectCache.get(canvas);
  if (!rect) {
    rect = canvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      ensureCanvasRectWatchers(canvas);
      canvasRectCache.set(canvas, rect);
    }
  }
  return rect;
}

/** Converts client viewport coordinates into NDC `[-1, 1]` relative to `canvas`. */
export function getNdcFromClientPoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
  out = new THREE.Vector2(),
): THREE.Vector2 | null {
  const rect = getCachedCanvasRect(canvas);
  if (rect.width <= 0 || rect.height <= 0) return null;
  return out.set(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  );
}

/** Converts a Three.js mesh raycast hit into a world-space stroke anchor with world normal. */
export function toWorldHitAnchor(
  hit: THREE.Intersection,
  mesh: THREE.Mesh,
  ndc: THREE.Vector2,
): StrokeHitAnchor | null {
  if (hit.faceIndex === undefined || hit.faceIndex === null) return null;
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  const worldNormal = (hit.face?.normal ? hit.face.normal.clone() : new THREE.Vector3(0, 0, 1))
    .applyMatrix3(normalMatrix);
  if (worldNormal.lengthSq() > 1e-12) worldNormal.normalize();
  else worldNormal.set(0, 0, 1);
  return {
    worldPoint: hit.point.clone(),
    worldNormal,
    faceIndex: hit.faceIndex,
    ndc: ndc.clone(),
  };
}

/**
 * Computes required NDC sub-steps between two consecutive surface hits so curved silhouettes
 * and fast strokes stay strictly connected (uncapped by the old 5-step limit, safely capped at 64).
 */
export function computeStrokeSubSteps(
  prevPt: THREE.Vector3,
  currPt: THREE.Vector3,
  prevNormal: THREE.Vector3,
  currNormal: THREE.Vector3,
  radiusMm: number,
): number {
  const dist = prevPt.distanceTo(currPt);
  const stepLen = 0.5 * Math.max(radiusMm, 0.1);
  const normalDot = prevNormal.dot(currNormal);
  if (dist <= stepLen && normalDot >= 0.95) return 1;
  const distSteps = Math.max(1, Math.ceil(dist / stepLen));
  const curveSteps = normalDot < 0.95 ? Math.ceil((1 - Math.max(-1, normalDot)) / 0.05) : 1;
  return Math.min(MAX_STROKE_SUBSTEPS, Math.max(distSteps, curveSteps));
}

/** Returns `true` when two hits span an unbridgeable silhouette depth discontinuity. */
export function shouldBreakContinuousStroke(
  prevPt: THREE.Vector3,
  currPt: THREE.Vector3,
  radiusMm: number,
): boolean {
  return prevPt.distanceTo(currPt) > Math.max(radiusMm * 12, 12);
}

/** Wraps an angle in degrees cleanly into `[-180, 180]`. */
export function wrapStampRotationDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let wrapped = ((deg + 180) % 360 + 360) % 360 - 180;
  if (wrapped === -180 && deg > 0) wrapped = 180;
  return Math.round(wrapped);
}

/** Clamps a 2D Stamp dimension (mm) into `[0.2, 50.0]`. */
export function clampStampDimMm(value: number, fallback = 1.0): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(STAMP2D_MIN_DIM_MM, Math.min(STAMP2D_MAX_DIM_MM, Math.round(value * 100) / 100));
}

/**
 * Computes brush patch for `2D Stamp` wheel modifiers:
 * - `Shift+Wheel`: proportional resize (`1.1x` / `1/1.1x`) clamped to `[0.2, 50.0]` mm
 * - `Ctrl+Shift+Wheel`: rotate by `±5°` wrapped into `[-180, 180]`
 */
export function applyStamp2DWheelDelta(
  brush: Pick<BrushSettings, 'stampLengthMm' | 'stampWidthMm' | 'stampRotationDeg'>,
  deltaY: number,
  ctrlOrMeta: boolean,
): Partial<BrushSettings> {
  const wheelUp = deltaY < 0;
  if (ctrlOrMeta) {
    return {
      stampRotationDeg: wrapStampRotationDeg(brush.stampRotationDeg + (wheelUp ? STAMP2D_ROTATION_STEP_DEG : -STAMP2D_ROTATION_STEP_DEG)),
    };
  }
  const factor = wheelUp ? STAMP2D_SCALE_STEP : 1 / STAMP2D_SCALE_STEP;
  return {
    stampLengthMm: clampStampDimMm(brush.stampLengthMm * factor, brush.stampLengthMm),
    stampWidthMm: clampStampDimMm(brush.stampWidthMm * factor, brush.stampWidthMm),
  };
}

export interface ContinuousDragStepInput {
  e: PointerEvent;
  canvas: HTMLCanvasElement;
  mesh: THREE.Mesh;
  camera: THREE.Camera;
  testRaycaster: THREE.Raycaster;
  painterRaycaster: SupportPainterRaycaster;
  effectiveBrush: BrushSettings;
  regionId: string;
  execOptions: StrokeExecutionOptions;
  prevAnchor: StrokeHitAnchor | null;
}

/**
 * Processes coalesced pointer samples for `circle`/`sphere` drags using swept capsules,
 * uncapped curvature/distance sub-stepping, and off-mesh break resets.
 */
export function processContinuousDragSamples(
  input: ContinuousDragStepInput,
): { nextAnchor: StrokeHitAnchor | null; painted: boolean } {
  const { canvas, mesh, camera, testRaycaster, painterRaycaster, effectiveBrush, regionId, execOptions } = input;
  const samples = extractCoalescedPointerSamples(input.e);
  let anchor = input.prevAnchor;
  let painted = false;
  const lerpNdc = new THREE.Vector2();

  const paintSegment = (from: StrokeHitAnchor, to: StrokeHitAnchor): void => {
    painterRaycaster.paintSweptStroke(
      from.worldPoint, to.worldPoint, from.faceIndex, to.faceIndex,
      to.worldNormal, camera, mesh, effectiveBrush, regionId, true, execOptions,
    );
    painted = true;
  };

  for (let i = 0; i < samples.length; i++) {
    const ndc = getNdcFromClientPoint(canvas, samples[i].clientX, samples[i].clientY);
    if (!ndc) continue;
    const hit = getCachedClipAwareMeshHit(testRaycaster, mesh, ndc.x, ndc.y, camera);
    const curr = hit ? toWorldHitAnchor(hit, mesh, ndc) : null;
    if (!curr) { anchor = null; continue; }

    if (!anchor || shouldBreakContinuousStroke(anchor.worldPoint, curr.worldPoint, effectiveBrush.radiusMm)) {
      painterRaycaster.applyStroke(ndc, camera, mesh, effectiveBrush, regionId, true, execOptions);
      painted = true;
      anchor = curr;
      continue;
    }

    const steps = computeStrokeSubSteps(anchor.worldPoint, curr.worldPoint, anchor.worldNormal, curr.worldNormal, effectiveBrush.radiusMm);
    if (steps <= 1) {
      paintSegment(anchor, curr);
    } else {
      let segPrev: StrokeHitAnchor | null = anchor;
      for (let s = 1; s <= steps; s++) {
        lerpNdc.lerpVectors(anchor.ndc, curr.ndc, s / steps);
        const subHit = s === steps ? hit : getCachedClipAwareMeshHit(testRaycaster, mesh, lerpNdc.x, lerpNdc.y, camera);
        const subCurr = s === steps ? curr : (subHit ? toWorldHitAnchor(subHit, mesh, lerpNdc) : null);
        if (!subCurr) { segPrev = null; continue; }
        if (!segPrev || shouldBreakContinuousStroke(segPrev.worldPoint, subCurr.worldPoint, effectiveBrush.radiusMm)) {
          painterRaycaster.applyStroke(subCurr.ndc, camera, mesh, effectiveBrush, regionId, true, execOptions);
          painted = true;
        } else {
          paintSegment(segPrev, subCurr);
        }
        segPrev = subCurr;
      }
    }
    anchor = curr;
  }

  return { nextAnchor: anchor, painted };
}

/**
 * Handles capture-phase `wheel` shortcuts (`Shift+Wheel` radius/angle, `Ctrl+Shift+Wheel` stamp rotation)
 * scoped to `canvas` so Support Painter intercepts before `SceneCanvas`'s parent capture listener.
 */
export function handleSupportPainterWheelEvent(e: WheelEvent, canvas: HTMLCanvasElement): boolean {
  const target = e.target as Node | null;
  if (!target || (target !== canvas && !canvas.contains(target))) return false;
  const s = useSupportPainterStore.getState();
  if (s.brush.shape === 'stamp2d' && e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    s.updateBrush(applyStamp2DWheelDelta(s.brush, e.deltaY, e.ctrlKey || e.metaKey));
    return true;
  }
  const painterBindings = hotkeyStore.getState().config.SUPPORT_PAINTER ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER;
  const angleBinding = painterBindings.ADJUST_DIHEDRAL_ANGLE ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.ADJUST_DIHEDRAL_ANGLE;
  const radiusBinding = painterBindings.ADJUST_BRUSH_RADIUS ?? DEFAULT_KEYBINDINGS.SUPPORT_PAINTER.ADJUST_BRUSH_RADIUS;
  const isAngleWheel = matchesConfiguredWheel(e, angleBinding);
  const isRadiusWheel = !isAngleWheel && matchesConfiguredWheel(e, radiusBinding);
  if (!isAngleWheel && !isRadiusWheel) return false;
  e.preventDefault();
  e.stopPropagation();
  const delta = e.deltaY < 0 ? 1 : -1;
  if (isAngleWheel || isSmartFillBrushShape(s.brush.shape)) {
    s.updateBrush({ dihedralAngleDeg: Math.min(90, Math.max(1, s.brush.dihedralAngleDeg + delta * 5)) });
  } else {
    s.updateBrush({ radiusMm: Math.min(100, Math.max(0.1, Math.round((s.brush.radiusMm + delta * 0.2) * 10) / 10)) });
  }
  return true;
}
