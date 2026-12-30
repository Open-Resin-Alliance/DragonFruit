/**
 * GPU Picking System - Offscreen Renderer
 * 
 * Performs the actual GPU picking by rendering pickable objects to a tiny
 * offscreen buffer with unique color IDs, then reading back the pixel data.
 */

"use client";

import { useRef, useEffect, useCallback } from 'react';
import * as THREE from 'three';
import { useThree, useFrame } from '@react-three/fiber';
import { PICK_ID, RENDER_TARGET, TIMING } from './constants';
import { majorityVote, encodePickId } from './pickingUtils';
import { reportPickingRenderSample } from './pickingDiagnostics';
import { getClipBounds } from '@/components/scene/SceneCanvas/clipBoundsStore';
import { clonePickSubtree, shouldExcludeFromPickClone } from './pickClone';
import { modelGeometryOf } from '@/supports/autoSupport/meshStore';
import type { PickableRegistration, PickingConfig } from './types';
import { attempt } from '@/utils/compilerControlFlow';

/**
 * Hover picking never needs the display rate. Each pick renders the hovered
 * model into a 3x3 target; at 165 Hz that was a measurable frame cost, while a
 * 60 Hz hover is still responsive.
 */
const HOVER_PICK_MAX_HZ = 60;

interface PickingRendererProps {
  /** Map of pick IDs to their registrations */
  registrations: Map<number, PickableRegistration>;
  /** Current configuration */
  config: PickingConfig;
  /** Whether picking is paused */
  isPaused: boolean;
  /** Whether a drag is in progress */
  isDragging: boolean;
  /** Callback when a new pick result is available */
  onPick: (pickId: number, screenX: number, screenY: number) => void;
  /** Current mouse position in normalized device coordinates (-1 to 1) */
  mouseNDC: React.MutableRefObject<{ x: number; y: number } | null>;
}

function createPickScene(): THREE.Scene {
  const scene = new THREE.Scene();
  scene.name = 'picking';
  return scene;
}

/** No-op override for Object3D.updateMatrixWorld — keeps our manually synced matrixWorld intact. */
function noop() {}

/**
 * PickingRenderer - Handles the offscreen render pass for GPU picking.
 * 
 * This component:
 * 1. Creates a tiny render target (3x3 pixels)
 * 2. On each frame (throttled), renders all pickable objects with their pick colors
 * 3. Reads back the pixels and performs majority vote
 * 4. Reports the winning pick ID to the parent
 */
export function PickingRenderer({
  registrations,
  config,
  isPaused,
  isDragging,
  onPick,
  mouseNDC,
}: PickingRendererProps) {
  const { gl, scene, camera } = useThree();
  
  // Render target for picking (3x3 pixels)
  const renderTargetRef = useRef<THREE.WebGLRenderTarget | null>(null);
  
  // Pixel buffer for reading back
  const pixelBufferRef = useRef<Uint8Array>(new Uint8Array(RENDER_TARGET.SIZE * RENDER_TARGET.SIZE * 4));
  
  // Picking scene (separate from main scene). Named so the render profiler can
  // label this pass instead of calling it `aux`.
  const pickSceneRef = useRef<THREE.Scene>(createPickScene());

  // Cached pick objects keyed by pick ID (avoids per-pick cloning)
  const pickObjectCacheRef = useRef<Map<number, { sourceObject: THREE.Object3D; pickObject: THREE.Object3D }>>(new Map());
  /** Sources whose clone threw: skipped, not retried every frame. */
  const failedPickSourcesRef = useRef<WeakSet<THREE.Object3D>>(new WeakSet());
  
  // Picking camera (will be synced with main camera)
  const pickCameraRef = useRef<THREE.PerspectiveCamera | THREE.OrthographicCamera | null>(null);
  
  // Material cache to avoid recreating materials
  const materialCacheRef = useRef<Map<number, THREE.MeshBasicMaterial>>(new Map());
  
  // Timing control
  const lastPickTimeRef = useRef<number>(0);
  const previousWinnerRef = useRef<number>(0);
  const lastPointerMoveTimeRef = useRef<number>(0);
  const previousMouseNdcRef = useRef<{ x: number; y: number } | null>(null);
  const previousCameraWorldMatrixRef = useRef<THREE.Matrix4>(new THREE.Matrix4());
  const previousProjectionMatrixRef = useRef<THREE.Matrix4>(new THREE.Matrix4());
  const previousCameraKindRef = useRef<'orthographic' | 'perspective' | null>(null);
  const smoothedFrameMsRef = useRef<number>(1000 / 60);

  /**
   * Readbacks in flight, oldest first.
   *
   * `gl.readRenderTargetPixels` is a synchronous GPU→CPU read: it stalls the
   * main thread until the pick render has finished. Measured indirectly by the
   * hover path, that is the difference between 165 fps and 80 while the pointer
   * moves over a model at display rate. WebGL2 can enqueue the same read into a
   * pixel-pack buffer and hand back the bytes a frame later once a fence
   * signals, so the cost becomes GPU work instead of a main-thread wait. The
   * sync path stays as the fallback for a context without fences.
   */
  const asyncReadbacksRef = useRef<Array<{
    pbo: WebGLBuffer;
    sync: WebGLSync;
    ndcX: number;
    ndcY: number;
  }>>([]);
  const pboPoolRef = useRef<WebGLBuffer[]>([]);
  const asyncReadbackDisabledRef = useRef(false);
  const lastSlowPickLogRef = useRef(0);

  const webgl2Context = useCallback((): WebGL2RenderingContext | null => {
    const attempted = attempt(() => {
      const context = gl.getContext();
      if (!context || typeof (context as WebGL2RenderingContext).fenceSync !== 'function') return null;
      return context as WebGL2RenderingContext;
    });
    if (attempted.ok) return attempted.value;
    return null;
  }, [gl]);

  const disposePickObject = useCallback((pickId: number) => {
    const cached = pickObjectCacheRef.current.get(pickId);
    if (!cached) return;

    pickSceneRef.current.remove(cached.pickObject);
    pickObjectCacheRef.current.delete(pickId);
  }, []);
  
  // Initialize render target
  useEffect(() => {
    renderTargetRef.current = new THREE.WebGLRenderTarget(
      RENDER_TARGET.SIZE,
      RENDER_TARGET.SIZE,
      {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        // No multisampling for picking
        samples: 0,
      }
    );
    
    // Set background to black (pick ID 0 = nothing)
    pickSceneRef.current.background = new THREE.Color(0x000000);
    
    return () => {
      renderTargetRef.current?.dispose();
      // Dispose all cached materials
      for (const material of materialCacheRef.current.values()) {
        material.dispose();
      }
      materialCacheRef.current.clear();
    };
  }, []);
  
  // Get or create a picking material for a pick ID
  const getPickingMaterial = useCallback((pickId: number, noDepthTest: boolean = false): THREE.MeshBasicMaterial => {
    const cacheKey = noDepthTest ? pickId + 0x1000000 : pickId; // Offset for no-depth variants
    
    let material = materialCacheRef.current.get(cacheKey);
    if (!material) {
      const color = encodePickId(pickId);
      material = new THREE.MeshBasicMaterial({
        color,
        fog: false,
        depthTest: !noDepthTest,
        depthWrite: !noDepthTest,
        transparent: false,
        // STL/3MF models often have inconsistent winding order; with FrontSide, those
        // back-facing triangles vanish from the 3×3 pick buffer even when visually in
        // front. DoubleSide fixes false misses — depth testing still picks the nearest hit.
        side: THREE.DoubleSide,
      });
      materialCacheRef.current.set(cacheKey, material);
    }
    return material;
  }, []);

  const clonePickObject = useCallback((registration: PickableRegistration): THREE.Object3D | null => {
    if (!registration.object) return null;

    const pickId = registration.pickId;
    const sourceObject = registration.object;
    const isGizmo = registration.category === 'gizmo';
    const pickMaterial = getPickingMaterial(pickId, isGizmo);

    // Not `clone(true)`: that deep-copies every node's `userData` through JSON.
    const pickObject = clonePickSubtree(sourceObject, (source, child) => {
      child.matrixAutoUpdate = false;
      // Prevent Three.js from recomputing matrixWorld during gl.render(pickScene).
      // Pick clones live directly under the pick scene root (identity transform), so
      // Three.js would compute:  matrixWorld = identity × child.matrix = child.matrix
      // But child.matrix is the SOURCE object's LOCAL matrix, not its world matrix.
      // For meshes nested deep inside a gizmo hierarchy (positioned far from origin),
      // this produces the wrong pick position. We manually copy source.matrixWorld in
      // syncPickObjectTransforms and must prevent Three.js from overwriting it.
      child.updateMatrixWorld = noop;
      // Gizmo handles near the edge can fail the 3x3 sub-frustum test even though
      // they are inside those pixels, so only they stay unculled. Everything else
      // must be culled: the pick scene holds every model, and without culling each
      // pick re-rendered the whole plate's 9.2M triangles to resolve nine pixels.
      child.frustumCulled = !isGizmo;
      // Gizmo handles must always render after model geometry in the pick scene
      // so their depthTest=false color wins regardless of depth values.
      // This is set here (not relied on from the source) because React child
      // effects fire before parent effects — the gizmo traverse that sets
      // renderOrder=2500 on source objects hasn't run yet at registration time.
      if (isGizmo) {
        child.renderOrder = 9999;
      }
      if (shouldExcludeFromPickClone(source)) {
        child.visible = false;
        return;
      }
      if (child instanceof THREE.Mesh) {
        // A model node may draw only a range or a display mesh of its own mesh.
        child.geometry = modelGeometryOf(source as THREE.Mesh);
        child.material = pickMaterial;
      }
    });
    // Flag so syncPickSceneCache can skip the one-time renderOrder repair below.
    if (isGizmo) pickObject.userData.renderOrderPatched = true;

    return pickObject;
  }, [getPickingMaterial]);

  const syncPickObjectTransforms = useCallback((sourceObject: THREE.Object3D, pickObject: THREE.Object3D) => {
    const queue: Array<{ source: THREE.Object3D; pick: THREE.Object3D }> = [{ source: sourceObject, pick: pickObject }];

    while (queue.length > 0) {
      const next = queue.pop();
      if (!next) continue;

      const { source, pick } = next;

      pick.visible = source.visible && !shouldExcludeFromPickClone(source);
      pick.matrixAutoUpdate = false;
      // Also ensure the no-op guard is in place on every node we sync
      // (covers clones created before this patch via hot-reload).
      if (pick.updateMatrixWorld !== noop) pick.updateMatrixWorld = noop;
      pick.matrix.copy(source.matrix);
      pick.matrixWorld.copy(source.matrixWorld);

      const sourceChildren = source.children;
      const pickChildren = pick.children;
      const childCount = Math.min(sourceChildren.length, pickChildren.length);
      for (let i = 0; i < childCount; i += 1) {
        queue.push({ source: sourceChildren[i], pick: pickChildren[i] });
      }
    }
  }, []);

  const syncPickSceneCache = useCallback(() => {
    // Remove stale cache entries.
    for (const pickId of pickObjectCacheRef.current.keys()) {
      if (!registrations.has(pickId)) {
        disposePickObject(pickId);
      }
    }

    // Ensure every registration has a cached pick object.
    for (const [pickId, registration] of registrations.entries()) {
      if (!registration.object) {
        disposePickObject(pickId);
        continue;
      }

      const cached = pickObjectCacheRef.current.get(pickId);
      if (cached && cached.sourceObject === registration.object) {
        // One-time repair: clones created before the renderOrder=9999 fix
        // (stale hot-reload survivors) need their renderOrder backfilled once.
        if (registration.category === 'gizmo' && !cached.pickObject.userData.renderOrderPatched) {
          cached.pickObject.traverse((child) => { child.renderOrder = 9999; });
          cached.pickObject.userData.renderOrderPatched = true;
        }
        continue;
      }

      disposePickObject(pickId);

      // A source that failed to clone stays out of the pick scene until it is
      // replaced; retrying it every frame only repeats the failure.
      if (failedPickSourcesRef.current.has(registration.object)) continue;
      let pickObject: THREE.Object3D | null;
      try {
        pickObject = clonePickObject(registration);
      } catch (error) {
        failedPickSourcesRef.current.add(registration.object);
        console.warn(`[picking] could not clone ${registration.category} '${registration.objectId}' for the pick scene; it will not be pickable.`, error);
        continue;
      }
      if (!pickObject) continue;

      pickObjectCacheRef.current.set(pickId, {
        sourceObject: registration.object,
        pickObject,
      });
      pickSceneRef.current.add(pickObject);
    }
  }, [clonePickObject, disposePickObject, registrations]);

  const resolveWinner = useCallback(() => {
    const isPriorityPickId = (pickId: number) => {
      if (pickId === PICK_ID.NONE) return false;
      const registration = registrations.get(pickId);
      return registration?.category === 'gizmo';
    };
    return config.patchSize === 1
      ? (pixelBufferRef.current[0] << 16) | (pixelBufferRef.current[1] << 8) | pixelBufferRef.current[2]
      : majorityVote(pixelBufferRef.current, previousWinnerRef.current, isPriorityPickId);
  }, [config.patchSize, registrations]);

  const startAsyncReadback = useCallback((context: WebGL2RenderingContext, ndcX: number, ndcY: number): 'queued' | 'skipped' | 'unavailable' => {
    if (asyncReadbackDisabledRef.current) return 'unavailable';
    // Never let reads pile up behind a GPU that is a frame or two behind. The
    // old fallback was the synchronous read, which stalls the main thread until
    // the GPU catches up; skipping this pick leaves the previous hit in place
    // for a frame and costs nothing.
    if (asyncReadbacksRef.current.length >= 3) return 'skipped';

    const attempted = attempt(() => {
      let pbo = pboPoolRef.current.pop();
      if (!pbo) {
        pbo = context.createBuffer() ?? undefined;
        if (!pbo) return 'unavailable';
        context.bindBuffer(context.PIXEL_PACK_BUFFER, pbo);
        context.bufferData(context.PIXEL_PACK_BUFFER, pixelBufferRef.current.byteLength, context.STREAM_READ);
      }
      context.bindBuffer(context.PIXEL_PACK_BUFFER, pbo);
      context.readPixels(
        0, 0,
        RENDER_TARGET.SIZE, RENDER_TARGET.SIZE,
        context.RGBA, context.UNSIGNED_BYTE,
        0,
      );
      context.bindBuffer(context.PIXEL_PACK_BUFFER, null);
      const sync = context.fenceSync(context.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!sync) {
        pboPoolRef.current.push(pbo);
        return 'unavailable';
      }
      context.flush();
      asyncReadbacksRef.current.push({ pbo, sync, ndcX, ndcY });
      return 'queued';
    });
    if (attempted.ok) return attempted.value;
    // The context lost the extension or the buffer; never try again this session.
    asyncReadbackDisabledRef.current = true;
    return 'unavailable';
  }, []);

  const pollAsyncReadbacks = useCallback((context: WebGL2RenderingContext, report: boolean) => {
    const pending = asyncReadbacksRef.current;
    if (pending.length === 0) return;

    const remaining: typeof pending = [];
    for (const slot of pending) {
      let status: number;
      try {
        status = context.clientWaitSync(slot.sync, 0, 0);
      } catch {
        context.deleteSync(slot.sync);
        pboPoolRef.current.push(slot.pbo);
        continue;
      }

      if (status === context.ALREADY_SIGNALED || status === context.CONDITION_SATISFIED) {
        // A pixel-pack buffer that is written (readPixels), fenced, and then
        // written again before the bytes are read makes the driver discard the
        // shadow copy it keeps to accelerate the readback - Chrome warns about
        // exactly that, and the lost copy turns the next read into a stall.
        // So a slot may only return to the pool after its bytes were read; a
        // slot collected while paused is destroyed instead.
        let reusable = false;
        if (report) {
          try {
            context.bindBuffer(context.PIXEL_PACK_BUFFER, slot.pbo);
            context.getBufferSubData(context.PIXEL_PACK_BUFFER, 0, pixelBufferRef.current);
            context.bindBuffer(context.PIXEL_PACK_BUFFER, null);
            const winnerId = resolveWinner();
            previousWinnerRef.current = winnerId;
            onPick(winnerId, slot.ndcX, slot.ndcY);
            reusable = true;
          } catch {
            // Drop this result; the next pick will resolve the hit.
          }
        }
        if (reusable) {
          pboPoolRef.current.push(slot.pbo);
        } else {
          try {
            context.deleteBuffer(slot.pbo);
          } catch {
            // Already invalid; nothing to release.
          }
        }
        context.deleteSync(slot.sync);
        continue;
      }

      if (status === context.WAIT_FAILED) {
        context.deleteSync(slot.sync);
        try {
          context.deleteBuffer(slot.pbo);
        } catch {
          // Already invalid; nothing to release.
        }
        continue;
      }
      remaining.push(slot);
    }
    asyncReadbacksRef.current = remaining;
  }, [onPick, resolveWinner]);

  // Perform the pick render
  const performPick = useCallback((ndcX: number, ndcY: number) => {
    if (!renderTargetRef.current || !camera) return;

    const pickStartMs = performance.now();

    // Ensure scene graph world matrices are current once per pick (instead of once per registration).
    scene.updateMatrixWorld(false);
    
    const pickScene = pickSceneRef.current;

    // Sync registration cache (add/remove/recreate only when needed).
    const syncStartMs = performance.now();
    syncPickSceneCache();
    const syncDurationMs = Math.max(0, performance.now() - syncStartMs);
    
    // Clone camera for picking (adjusted to render only the area under the mouse)
    // We'll use a small viewport centered on the mouse position
    const pickCamera = camera.clone() as THREE.PerspectiveCamera | THREE.OrthographicCamera;
    
    // Adjust projection matrix to render only a small region around the mouse.
    // IMPORTANT: setViewOffset expects drawing-buffer pixel coordinates,
    // not CSS pixel dimensions. Using CSS pixels causes hover offset at
    // non-1 DPR (especially visible on gizmo handles).
    const width = gl.domElement.width;
    const height = gl.domElement.height;

    // Convert NDC to pixel coordinates
    const pixelX = ((ndcX + 1) / 2) * width;
    const pixelY = ((1 - ndcY) / 2) * height; // Flip Y

    // Set up a sub-frustum that renders only the 3x3 pixel area
    const subWidth = RENDER_TARGET.SIZE;
    const subHeight = RENDER_TARGET.SIZE;

    // Apply sub-view for both perspective and orthographic cameras.
    if (typeof (pickCamera as any).setViewOffset === 'function') {
      (pickCamera as any).setViewOffset(
        width,
        height,
        pixelX - subWidth / 2,
        pixelY - subHeight / 2,
        subWidth,
        subHeight,
      );
    }
    
    pickCameraRef.current = pickCamera;
    
    // When cross-section clip bounds are active, exclude the model from
    // the pick scene entirely so it cannot occlude supports, joints, or
    // gizmos inside the cavity.  Support placement uses R3F raycasting
    // (not GPU picking), so it is unaffected.
    const { clipLower, clipUpper } = getClipBounds();
    const crossSectionActive = clipLower != null || clipUpper != null;

    // Sync cached transforms and dynamic visibility.
    let visiblePickObjects = 0;
    for (const [pickId, registration] of registrations.entries()) {
      const cached = pickObjectCacheRef.current.get(pickId);
      if (!cached || !registration.object) continue;

      const hasAllowedCategories = Array.isArray(config.allowedCategories) && config.allowedCategories.length > 0;
      const categoryAllowed = !hasAllowedCategories || config.allowedCategories!.includes(registration.category);
      const includeCategory = categoryAllowed
        && !(registration.category === 'gizmo' && !config.includeGizmo)
        && !(crossSectionActive && registration.category === 'model');
      cached.pickObject.visible = includeCategory;
      if (!includeCategory) continue;

      visiblePickObjects += 1;

      syncPickObjectTransforms(registration.object, cached.pickObject);
    }
    
    // Render to the pick target
    const currentRenderTarget = gl.getRenderTarget();
    gl.setRenderTarget(renderTargetRef.current);
    gl.clear(true, true, false); // clear color, clear depth, don't clear stencil
    gl.render(pickScene, pickCamera);

    // Read back pixels. Preferred path: enqueue into a pixel-pack buffer and
    // collect it once its fence signals; that turns a main-thread GPU wait into
    // work the next frames absorb. The synchronous read is the fallback.
    // Re-assert the target: the async path bypasses `readRenderTargetPixels`,
    // which is what normally binds the framebuffer for the read.
    gl.setRenderTarget(renderTargetRef.current);
    const context = webgl2Context();
    const readback = context ? startAsyncReadback(context, ndcX, ndcY) : 'unavailable';
    if (readback === 'unavailable') {
      gl.readRenderTargetPixels(
        renderTargetRef.current,
        0, 0,
        RENDER_TARGET.SIZE, RENDER_TARGET.SIZE,
        pixelBufferRef.current,
      );
    }

    // Restore render target
    gl.setRenderTarget(currentRenderTarget);

    if (readback === 'unavailable') {
      const winnerId = resolveWinner();
      previousWinnerRef.current = winnerId;
      onPick(winnerId, ndcX, ndcY);
    }

    const pickDurationMs = Math.max(0, performance.now() - pickStartMs);
    const logNowMs = performance.now();
    if (readback === 'unavailable' && pickDurationMs >= 8 && logNowMs - lastSlowPickLogRef.current >= 1000) {
      lastSlowPickLogRef.current = logNowMs;
      console.warn(`[picking] synchronous pick took ${pickDurationMs.toFixed(1)} ms (scene sync ${syncDurationMs.toFixed(1)} ms)`);
    }

    reportPickingRenderSample({
      pickDurationMs,
      syncDurationMs,
      cachedPickObjects: pickObjectCacheRef.current.size,
      visiblePickObjects,
    });
  }, [camera, gl, scene, registrations, config, onPick, syncPickObjectTransforms, syncPickSceneCache, resolveWinner, startAsyncReadback, webgl2Context]);
  
  // Run picking on each frame (throttled)
  useFrame((_, delta) => {
    const now = performance.now();

    // Collect finished readbacks even while paused: they belong to picks issued
    // before the pause and were paid for already.
    const context = webgl2Context();
    if (context) pollAsyncReadbacks(context, !isPaused);

    if (!config.enabled || isPaused) return;
    if (!mouseNDC.current) return;

    const frameMs = Math.max(1, delta * 1000);
    smoothedFrameMsRef.current = THREE.MathUtils.lerp(smoothedFrameMsRef.current, frameMs, 0.15);
    
    const prevMouse = previousMouseNdcRef.current;
    const nextMouse = mouseNDC.current;
    const moved = !prevMouse
      || Math.abs(prevMouse.x - nextMouse.x) > 1e-4
      || Math.abs(prevMouse.y - nextMouse.y) > 1e-4;

    if (moved) {
      lastPointerMoveTimeRef.current = now;
      previousMouseNdcRef.current = { x: nextMouse.x, y: nextMouse.y };
    }

    const cameraWorldChanged = !previousCameraWorldMatrixRef.current.equals(camera.matrixWorld);
    const projectionChanged = !previousProjectionMatrixRef.current.equals(camera.projectionMatrix);
    const cameraKind: 'orthographic' | 'perspective' =
      (camera as THREE.OrthographicCamera).isOrthographicCamera ? 'orthographic' : 'perspective';
    const cameraKindChanged = previousCameraKindRef.current !== cameraKind;
    const sceneMoved = cameraWorldChanged || projectionChanged || cameraKindChanged;
    if (sceneMoved) {
      previousCameraWorldMatrixRef.current.copy(camera.matrixWorld);
      previousProjectionMatrixRef.current.copy(camera.projectionMatrix);
      previousCameraKindRef.current = cameraKind;
    }

    const idleMs = now - (lastPointerMoveTimeRef.current || now);
    const isIdleHover = !isDragging && idleMs >= TIMING.IDLE_THRESHOLD_MS;

    // If pointer is idle and unchanged, keep the last hit result and skip GPU picking work.
    if (isIdleHover && !moved && !sceneMoved) return;

    const measuredFps = 1000 / Math.max(1, smoothedFrameMsRef.current);
    const dynamicMaxHz = 240;

    const activeHoverHz = Math.min(
      HOVER_PICK_MAX_HZ,
      Math.max(1, Math.max(config.hoverUpdateRate, measuredFps)),
    );

    const idleHoverHz = Math.max(
      8,
      Math.min(HOVER_PICK_MAX_HZ, Math.max(config.hoverUpdateRate * 0.5, activeHoverHz * 0.5)),
    );

    const activeDragHz = Math.min(
      dynamicMaxHz,
      Math.max(1, Math.max(config.dragUpdateRate, measuredFps)),
    );

    const effectiveHoverHz = isIdleHover ? idleHoverHz : activeHoverHz;
    const minInterval = isDragging
      ? 1000 / Math.max(1, activeDragHz)
      : 1000 / Math.max(1, effectiveHoverHz);
    
    if (now - lastPickTimeRef.current < minInterval) return;
    
    lastPickTimeRef.current = now;
    performPick(mouseNDC.current.x, mouseNDC.current.y);
  });

  // Keep cache in sync even when pointer is idle, so next pick has no setup hitch.
  useFrame(() => {
    if (!config.enabled || isPaused) return;
    syncPickSceneCache();
  });

  // Cleanup any cached pick objects and readback resources on unmount.
  useEffect(() => {
    return () => {
      for (const pickId of Array.from(pickObjectCacheRef.current.keys())) {
        disposePickObject(pickId);
      }
      const context = webgl2Context();
      if (context) {
        for (const slot of asyncReadbacksRef.current) {
          try {
            context.deleteSync(slot.sync);
            context.deleteBuffer(slot.pbo);
          } catch {
            // The context is gone; its objects are already released.
          }
        }
        for (const pbo of pboPoolRef.current) {
          try {
            context.deleteBuffer(pbo);
          } catch {
            // Same.
          }
        }
      }
      asyncReadbacksRef.current = [];
      pboPoolRef.current = [];
    };
  }, [disposePickObject, webgl2Context]);
  
  // This component doesn't render anything visible
  return null;
}
