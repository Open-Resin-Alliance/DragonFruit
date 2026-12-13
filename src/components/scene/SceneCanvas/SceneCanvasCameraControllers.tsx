import React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import type { CameraProjectionMode } from '@/components/settings/cameraProjectionPreferences';
import {
  ORTHO_FAR,
  ORTHO_NEAR,
  syncOrthoFrustum,
} from '@/components/scene/camera/orthoDolly';
import { extendPickRayToNearPlane } from '@/components/scene/camera/pickRay';
import {
  TRACKPAD_POSE_RELEASE_MS,
  blendCameraTowardTrackpadPose,
  trackpadPoseBlendFactor,
  type TrackpadGesturePose,
} from '@/components/scene/camera/trackpadGesturePose';
import {
  WHEEL_ZOOM_POSE_RELEASE_MS,
  type WheelZoomPose,
} from '@/components/scene/camera/wheelZoomPose';
import { clearCursorPivotAnchor } from '@/components/scene/camera/orbitControlsPivot';
import { assignFields } from '@/utils/compilerControlFlow';

/**
 * Teach R3F's pointer picking the orthographic depth range.
 *
 * Every R3F pointer event resolves through one shared raycaster
 * (`state.raycaster`), and that is how the model reports hover points, support
 * clicks and placement hover — the entire surface-aimed interaction set. R3F's
 * own intersection pass is what calls `setFromCamera`, so patching that one
 * instance is the only seam available; the alternative is reimplementing the
 * pass behind the documented `events.compute` override.
 *
 * `pickRay.ts` has the why: the scene ortho camera draws behind itself on
 * purpose, and three's origin lands on the camera's own plane, so without this
 * the ray can never reach the geometry the camera has dollied past even though
 * it is on screen.
 */
export function OrthoPickRayAlignment() {
  const raycaster = useThree((state) => state.raycaster);

  React.useEffect(() => {
    const original = raycaster.setFromCamera.bind(raycaster);
    assignFields(raycaster, {
      setFromCamera: (coords, camera) => {
        original(coords, camera);
        extendPickRayToNearPlane(raycaster.ray, camera);
        return raycaster;
      },
    });
    return () => {
      raycaster.setFromCamera = original;
    };
  }, [raycaster]);

  return null;
}

function orbitTargetOf(controls: unknown): THREE.Vector3 | null {
  if (!controls || typeof controls !== 'object') return null;
  const target = (controls as { target?: unknown }).target;
  return target instanceof THREE.Vector3 ? target : null;
}

/**
 * Whether OrbitControls has been switched off by another owner of the camera.
 * It is the app-wide "someone else is driving" signal, so every path that moves
 * the camera has to read it before it moves anything.
 */
function controlsAreDisabled(controls: unknown): boolean {
  if (!controls || typeof controls !== 'object' || !('enabled' in controls)) return false;
  return controls.enabled === false;
}

export function CameraProjectionController({
  mode,
  perspectiveFov = 50,
  sceneRadius,
}: {
  mode: CameraProjectionMode;
  perspectiveFov?: number;
  sceneRadius?: number;
}) {
  const { camera, controls, set, size } = useThree();
  const PERSPECTIVE_NEAR = 0.005;
  const PERSPECTIVE_FAR = 50000;

  React.useEffect(() => {
    const aspect = size.width / Math.max(1, size.height);
    if (mode === 'orthographic' && camera instanceof THREE.OrthographicCamera) {
      // The frustum is derived from the dolly radius (see orthoDolly.ts), so a
      // resize only needs to re-derive it at the new aspect ratio.
      const target = orbitTargetOf(controls) ?? new THREE.Vector3();
      syncOrthoFrustum(camera, target, aspect, { sceneRadius, fovDeg: perspectiveFov });
      // NOTE: Do NOT call controls.update() here. If we do, and the user
      // hasn't interacted with the camera since the intro animation,
      // OrbitControls may apply internal constraints that cause the view
      // to zoom out unexpectedly when the frustum changes.
      return;
    }

    if (mode === 'perspective' && camera instanceof THREE.PerspectiveCamera) {
      assignFields(camera, { aspect, near: PERSPECTIVE_NEAR, far: PERSPECTIVE_FAR, fov: perspectiveFov });
      camera.updateProjectionMatrix();
      return;
    }

    const target = (controls as any)?.target instanceof THREE.Vector3
      ? ((controls as any).target as THREE.Vector3).clone()
      : new THREE.Vector3(0, 0, 0);

    if (mode === 'orthographic') {
      // The frustum is derived from the dolly radius: halfHeight =
      // tan(DEFAULT_FOV/2) * |position - target|, zoom pinned to 1. Keeping the
      // camera's position means the ortho view frames the same world region the
      // perspective view did at the reference FOV (see orthoDolly.ts). The
      // reference FOV is the default, not the user's, so the FOV slider never
      // changes the orthographic scale (ADR-0032).
      const next = new THREE.OrthographicCamera(
        -1, 1, 1, -1,
        ORTHO_NEAR, ORTHO_FAR,
      );
      // Prevent R3F's internal updateCamera() from overwriting camera.top with
      // size.height/2 (pixel units) on the first window resize.  Our frustum
      // uses world-space mm, so R3F's pixel-mapped values would cause a sudden
      // scale jump that makes the build plate appear to zoom far out.  With
      // manual=true R3F skips updateCamera entirely and OrthoFrustumSync is the
      // sole authority on left/right/top/bottom.
      (next as any).manual = true;
      // Ortho and perspective now share the live FOV, so keeping the position
      // preserves the apparent size — the switch is the identity.
      next.position.copy(camera.position);
      // Preserve view direction. Without copying quaternion, the new camera has identity
      // rotation (looking down -Z) until OrbitControls.update() corrects it. At initial
      // app load controls is null, so update() is never called — the camera stays
      // mis-oriented for every pick frame until the first gl.render().
      next.quaternion.copy(camera.quaternion);
      next.up.copy(camera.up);

      syncOrthoFrustum(next, target, aspect, { sceneRadius, fovDeg: perspectiveFov });
      // Force matrixWorld to be set from position+quaternion immediately so the
      // PickingRenderer (which runs in useFrame, before gl.render) gets a valid
      // camera matrix on the very first frame after the switch.
      next.updateMatrixWorld();
      set({ camera: next });
      if (controls && typeof controls === 'object' && 'object' in controls) {
        assignFields(controls as any, { object: next });
        (controls as any).update?.();
        // Re-sync matrixWorld after OrbitControls corrects position/orientation.
        next.updateMatrixWorld();
      }
      return;
    }

    const next = new THREE.PerspectiveCamera(perspectiveFov, aspect, PERSPECTIVE_NEAR, PERSPECTIVE_FAR);
    next.up.copy(camera.up);

    if (camera instanceof THREE.OrthographicCamera) {
      // span is the vertical world-space height currently visible in the ortho
      // frustum at its current zoom (OrthographicCamera scales the frustum by
      // 1/zoom). Keep the user's perspective FOV and place the camera at the
      // distance that reproduces that same world height, so the model keeps its
      // on-screen size across the projection switch. (Setting a matching FOV
      // instead doesn't survive: this effect re-runs right after set() swaps in
      // the new camera, resets fov to perspectiveFov, and the camera is left too
      // close — appearing to zoom in.)
      const span = Math.max(1e-6, (camera.top - camera.bottom) / Math.max(1e-6, camera.zoom));
      const fovDeg = THREE.MathUtils.clamp(perspectiveFov, 5, 175);
      next.fov = fovDeg;
      const distance = Math.max(0.001, span / (2 * Math.tan(THREE.MathUtils.degToRad(fovDeg * 0.5))));

      const direction = camera.position.clone().sub(target);
      if (direction.lengthSq() < 1e-10) direction.set(-1, -1, 1);
      direction.normalize();
      next.position.copy(target.clone().addScaledVector(direction, distance));
      // Preserve approximate orientation so pick/raycast work before controls.update().
      next.quaternion.copy(camera.quaternion);
    } else {
      next.position.copy(camera.position);
      next.quaternion.copy(camera.quaternion);
    }

    next.updateProjectionMatrix();
    // Force matrixWorld before the first useFrame pick run.
    next.updateMatrixWorld();
    set({ camera: next });
    if (controls && typeof controls === 'object' && 'object' in controls) {
      assignFields(controls as any, { object: next });
      (controls as any).update?.();
      next.updateMatrixWorld();
    }
  }, [camera, controls, mode, perspectiveFov, sceneRadius, set, size.height, size.width]);

  return null;
}

/**
 * Keeps the orthographic frustum derived from the dolly radius.
 *
 * Runs on OrbitControls' `change` (so the frustum is fresh the moment a
 * rotation/pan/dolly settles, before picking or render), on resize, and once
 * per frame as a safety net for programmatic moves that skip `controls.update`.
 *
 * While a SpaceMouse owns the camera (`suspended`) its existing zoom path runs
 * unopposed; on hand-back we bake that zoom into the radius so the derived
 * frustum matches the last visible scale, then resume deriving.
 */
export function OrthoFrustumSync({
  mode,
  suspended,
  sceneRadius,
  fovDeg,
}: {
  mode: CameraProjectionMode;
  suspended: boolean;
  sceneRadius?: number;
  fovDeg?: number;
}) {
  const { camera, controls, size } = useThree();
  const aspect = size.width / Math.max(1, size.height);

  const sync = React.useCallback(() => {
    if (suspended) return;
    if (mode !== 'orthographic') return;
    if (!(camera instanceof THREE.OrthographicCamera)) return;
    syncOrthoFrustum(camera, orbitTargetOf(controls) ?? new THREE.Vector3(), aspect, { sceneRadius, fovDeg });
  }, [aspect, camera, controls, fovDeg, mode, sceneRadius, suspended]);

  React.useLayoutEffect(() => {
    sync();
  }, [sync]);

  React.useEffect(() => {
    if (!controls || typeof controls !== 'object') return;
    const orbit = controls as {
      addEventListener?: (type: string, listener: () => void) => void;
      removeEventListener?: (type: string, listener: () => void) => void;
    };
    if (typeof orbit.addEventListener !== 'function') return;
    const onChange = () => sync();
    orbit.addEventListener('change', onChange);
    return () => orbit.removeEventListener?.('change', onChange);
  }, [controls, sync]);

  useFrame(() => {
    sync();
  });

  return null;
}

const WORLD_UP = new THREE.Vector3(0, 0, 1);

/**
 * Re-levels the orbit horizon to world Z-up the moment the regular mouse (or
 * trackpad) starts driving the camera.
 *
 * A SpaceMouse gesture may leave navlib's roll in place — that is deliberate, so
 * a rolled view can be inspected after release. The roll is not a valid orbit
 * basis, though, so the first mouse camera input afterwards must snap the
 * up-vector back to Z. Triggered off the picking-orbit/pan/zoom-start events,
 * which cover every mouse/trackpad path and are *not* fired by SpaceMouse
 * navigation, so it never fights navlib mid-gesture.
 */
export function HorizonLock({ enabled }: { enabled: boolean }) {
  const { camera, controls } = useThree();
  const enabledRef = React.useRef(enabled);
  React.useLayoutEffect(() => {
    enabledRef.current = enabled;
  });

  React.useEffect(() => {
    const level = () => {
      if (!enabledRef.current) return;
      if (camera.up.distanceToSquared(WORLD_UP) < 1e-10) return;

      camera.up.copy(WORLD_UP);
      const target = orbitTargetOf(controls);
      if (target) camera.lookAt(target);
      camera.updateMatrixWorld();
      if (controls && typeof controls === 'object' && 'update' in controls) {
        (controls as { update?: () => void }).update?.();
      }
    };

    window.addEventListener('picking-orbit-start', level);
    window.addEventListener('picking-pan-start', level);
    window.addEventListener('picking-zoom-start', level);
    return () => {
      window.removeEventListener('picking-orbit-start', level);
      window.removeEventListener('picking-pan-start', level);
      window.removeEventListener('picking-zoom-start', level);
    };
  }, [camera, controls]);

  return null;
}

export function OrbitPivotIndicator({
  visible,
  suppressed = false,
  color = '#58ff6a',
}: {
  visible: boolean;
  suppressed?: boolean;
  color?: string;
}) {
  const { controls } = useThree();
  const markerRef = React.useRef<THREE.Points>(null);
  const pointsMaterialRef = React.useRef<THREE.PointsMaterial>(null);
  const imperativeActiveRef = React.useRef(false);
  const markerPoint = React.useMemo(() => new Float32Array([0, 0, 0]), []);
  const markerTexture = React.useMemo(() => {
    if (typeof document === 'undefined') return null;

    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.clearRect(0, 0, size, size);
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    const texture = new THREE.CanvasTexture(canvas);
    texture.needsUpdate = true;
    return texture;
  }, []);

  React.useEffect(() => {
    return () => {
      markerTexture?.dispose();
    };
  }, [markerTexture]);

  const isRotatingControls = React.useCallback(() => {
    const orbitControls = controls as unknown as { state?: number } | null;
    const state = orbitControls?.state;
    if (state == null) return true;
    return state !== 2 && state !== 4 && state !== 5;
  }, [controls]);

  const syncIndicator = React.useCallback(() => {
    const active = !suppressed && (visible || imperativeActiveRef.current);
    if (pointsMaterialRef.current) {
      pointsMaterialRef.current.opacity = active ? 0.6 : 0;
    }
    if (active && markerRef.current && controls && typeof controls === 'object' && 'target' in controls) {
      const orbit = controls as unknown as { target: THREE.Vector3 };
      markerRef.current.position.copy(orbit.target);
    }
  }, [controls, suppressed, visible]);

  React.useEffect(() => {
    syncIndicator();
  }, [syncIndicator]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleOrbitStart = () => {
      imperativeActiveRef.current = !suppressed && isRotatingControls();
      syncIndicator();
    };
    const handleOrbitChange = () => {
      if (!imperativeActiveRef.current) return;
      imperativeActiveRef.current = !suppressed && isRotatingControls();
      syncIndicator();
    };
    const handleHide = () => {
      imperativeActiveRef.current = false;
      syncIndicator();
    };

    window.addEventListener('picking-orbit-start', handleOrbitStart);
    window.addEventListener('picking-orbit-change', handleOrbitChange);
    window.addEventListener('picking-orbit-end', handleHide);
    window.addEventListener('picking-pan-start', handleHide);
    window.addEventListener('blur', handleHide);
    return () => {
      window.removeEventListener('picking-orbit-start', handleOrbitStart);
      window.removeEventListener('picking-orbit-change', handleOrbitChange);
      window.removeEventListener('picking-orbit-end', handleHide);
      window.removeEventListener('picking-pan-start', handleHide);
      window.removeEventListener('blur', handleHide);
    };
  }, [isRotatingControls, suppressed, syncIndicator]);

  useFrame(() => {
    if (suppressed) return;
    if (!visible && !imperativeActiveRef.current) return;
    if (!markerRef.current) return;
    if (!controls || typeof controls !== 'object' || !('target' in controls)) return;

    const orbit = controls as unknown as { target: THREE.Vector3 };
    markerRef.current.position.copy(orbit.target);
  });

  return (
    <points ref={markerRef} raycast={() => null} renderOrder={32} frustumCulled={false}>
      <bufferGeometry>
        <bufferAttribute
          attach="attributes-position"
          args={[markerPoint, 3]}
        />
      </bufferGeometry>
      <pointsMaterial
        ref={pointsMaterialRef}
        color={color}
        size={8}
        sizeAttenuation={false}
        map={markerTexture}
        alphaTest={0.5}
        transparent
        opacity={!suppressed && visible ? 0.6 : 0}
        depthTest={false}
        depthWrite={false}
      />
    </points>
  );
}

export function CameraModeEntryFramingController({
  runId,
  restoreRunId,
  target,
  plateWidthMm,
  plateDepthMm,
  perspectiveFov = 50,
}: {
  runId: number;
  restoreRunId: number;
  target: THREE.Vector3;
  plateWidthMm: number;
  plateDepthMm: number;
  perspectiveFov?: number;
}) {
  const { camera, controls, size } = useThree();
  const sizeRef = React.useRef(size);

  const activeRunIdRef = React.useRef<number | null>(null);
  const completedFrameRunIdRef = React.useRef(0);
  const completedRestoreRunIdRef = React.useRef(0);
  const animatingRef = React.useRef(false);
  const rafRef = React.useRef<number | null>(null);
  const savedDampingRef = React.useRef<boolean | null>(null);
  const savedEnabledRef = React.useRef<boolean | null>(null);
  const savedEnableRotateRef = React.useRef<boolean | null>(null);
  const savedEnablePanRef = React.useRef<boolean | null>(null);
  const savedEnableZoomRef = React.useRef<boolean | null>(null);
  const cameraSnapshotRef = React.useRef<{
    position: THREE.Vector3;
    target: THREE.Vector3;
  } | null>(null);

  React.useEffect(() => {
    sizeRef.current = size;
  }, [size]);

  const cancelAnimation = React.useCallback(() => {
    animatingRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const animateTo = React.useCallback((params: {
    startPos: THREE.Vector3;
    endPos: THREE.Vector3;
    startTarget: THREE.Vector3;
    endTarget: THREE.Vector3;
    durationMs: number;
    onComplete?: () => void;
  }) => {
    const {
      startPos,
      endPos,
      startTarget,
      endTarget,
      durationMs,
      onComplete,
    } = params;

    cancelAnimation();
    animatingRef.current = true;

    let startTime: number | null = null;
    const orbit = controls as unknown as {
      target: THREE.Vector3;
      enabled?: boolean;
      enableRotate?: boolean;
      enablePan?: boolean;
      enableZoom?: boolean;
      enableDamping?: boolean;
      update: () => void;
    };

    if (savedDampingRef.current === null && typeof orbit.enableDamping === 'boolean') {
      savedDampingRef.current = orbit.enableDamping;
      assignFields(orbit, { enableDamping: false });
    }
    if (savedEnabledRef.current === null && typeof orbit.enabled === 'boolean') {
      savedEnabledRef.current = orbit.enabled;
      assignFields(orbit, { enabled: false });
    }
    if (savedEnableRotateRef.current === null && typeof orbit.enableRotate === 'boolean') {
      savedEnableRotateRef.current = orbit.enableRotate;
      assignFields(orbit, { enableRotate: false });
    }
    if (savedEnablePanRef.current === null && typeof orbit.enablePan === 'boolean') {
      savedEnablePanRef.current = orbit.enablePan;
      assignFields(orbit, { enablePan: false });
    }
    if (savedEnableZoomRef.current === null && typeof orbit.enableZoom === 'boolean') {
      savedEnableZoomRef.current = orbit.enableZoom;
      assignFields(orbit, { enableZoom: false });
    }

    const tick = (now: number) => {
      if (!animatingRef.current) return;
      if (startTime == null) startTime = now;

      const t = Math.min(1, (now - startTime) / durationMs);
      const eased = THREE.MathUtils.smootherstep(t, 0, 1);

      camera.position.lerpVectors(startPos, endPos, eased);
      orbit.target.lerpVectors(startTarget, endTarget, eased);

      clearCursorPivotAnchor(orbit);
      orbit.update();

      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        animatingRef.current = false;
        rafRef.current = null;
        if (savedDampingRef.current !== null && typeof orbit.enableDamping === 'boolean') {
          orbit.enableDamping = savedDampingRef.current;
          savedDampingRef.current = null;
        }
        if (savedEnabledRef.current !== null && typeof orbit.enabled === 'boolean') {
          orbit.enabled = savedEnabledRef.current;
          savedEnabledRef.current = null;
        }
        if (savedEnableRotateRef.current !== null && typeof orbit.enableRotate === 'boolean') {
          orbit.enableRotate = savedEnableRotateRef.current;
          savedEnableRotateRef.current = null;
        }
        if (savedEnablePanRef.current !== null && typeof orbit.enablePan === 'boolean') {
          orbit.enablePan = savedEnablePanRef.current;
          savedEnablePanRef.current = null;
        }
        if (savedEnableZoomRef.current !== null && typeof orbit.enableZoom === 'boolean') {
          orbit.enableZoom = savedEnableZoomRef.current;
          savedEnableZoomRef.current = null;
        }
        onComplete?.();
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [camera, cancelAnimation, controls]);

  React.useLayoutEffect(() => {
    if (!runId) return;
    if (completedFrameRunIdRef.current === runId) return;
    if (activeRunIdRef.current === runId) return;
    if (!controls || typeof controls !== 'object' || !('target' in controls) || !('update' in controls)) return;

    const orbit = controls as unknown as {
      target: THREE.Vector3;
      update: () => void;
    };

    activeRunIdRef.current = runId;

    const startPos = camera.position.clone();
    const startTarget = orbit.target.clone();

    cameraSnapshotRef.current = {
      position: startPos.clone(),
      target: startTarget.clone(),
    };

    const padding = 1.04;
    const fov = camera instanceof THREE.PerspectiveCamera
      ? THREE.MathUtils.degToRad(camera.fov)
      : THREE.MathUtils.degToRad(perspectiveFov);
    const viewport = sizeRef.current;
    const aspect = viewport.width / Math.max(1, viewport.height);
    const hFov = 2 * Math.atan(Math.tan(fov * 0.5) * aspect);
    const minFov = Math.max(0.0001, Math.min(fov, hFov));

    const halfDiagonal = 0.5 * Math.hypot(plateWidthMm, plateDepthMm) * padding;
    const distance = Math.max(90, halfDiagonal / Math.sin(minFov * 0.5));
    const viewDir = new THREE.Vector3(0, -0.52, 1).normalize();
    const endTarget = target.clone().add(new THREE.Vector3(0, -plateDepthMm * 0.055, 0));
    const endPos = endTarget.clone().addScaledVector(viewDir, distance);

    animateTo({
      startPos,
      endPos,
      startTarget,
      endTarget,
      durationMs: 700,
      onComplete: () => {
        activeRunIdRef.current = null;
        completedFrameRunIdRef.current = runId;
      },
    });

    return () => {
      if (activeRunIdRef.current === runId && completedFrameRunIdRef.current !== runId) {
        activeRunIdRef.current = null;
      }
    };
  }, [animateTo, camera, controls, perspectiveFov, plateDepthMm, plateWidthMm, runId, target]);

  React.useLayoutEffect(() => {
    if (!restoreRunId) return;
    if (completedRestoreRunIdRef.current === restoreRunId) return;
    if (activeRunIdRef.current === restoreRunId) return;
    if (!controls || typeof controls !== 'object' || !('target' in controls) || !('update' in controls)) return;

    const snapshot = cameraSnapshotRef.current;
    if (!snapshot) {
      completedRestoreRunIdRef.current = restoreRunId;
      return;
    }

    const orbit = controls as unknown as {
      target: THREE.Vector3;
      update: () => void;
    };

    activeRunIdRef.current = restoreRunId;

    const startPos = camera.position.clone();
    const endPos = snapshot.position.clone();
    const startTarget = orbit.target.clone();
    const endTarget = snapshot.target.clone();

    animateTo({
      startPos,
      endPos,
      startTarget,
      endTarget,
      durationMs: 520,
      onComplete: () => {
        activeRunIdRef.current = null;
        completedRestoreRunIdRef.current = restoreRunId;
        cameraSnapshotRef.current = null;
      },
    });

    return () => {
      if (activeRunIdRef.current === restoreRunId && completedRestoreRunIdRef.current !== restoreRunId) {
        activeRunIdRef.current = null;
      }
    };
  }, [animateTo, camera, controls, restoreRunId]);

  React.useEffect(() => {
    return () => {
      cancelAnimation();
      const orbit = controls as unknown as {
        enabled?: boolean;
        enableRotate?: boolean;
        enablePan?: boolean;
        enableZoom?: boolean;
        enableDamping?: boolean;
      };
      if (savedDampingRef.current !== null && orbit && typeof orbit.enableDamping === 'boolean') {
        orbit.enableDamping = savedDampingRef.current;
        savedDampingRef.current = null;
      }
      if (savedEnabledRef.current !== null && orbit && typeof orbit.enabled === 'boolean') {
        orbit.enabled = savedEnabledRef.current;
        savedEnabledRef.current = null;
      }
      if (savedEnableRotateRef.current !== null && orbit && typeof orbit.enableRotate === 'boolean') {
        orbit.enableRotate = savedEnableRotateRef.current;
        savedEnableRotateRef.current = null;
      }
      if (savedEnablePanRef.current !== null && orbit && typeof orbit.enablePan === 'boolean') {
        orbit.enablePan = savedEnablePanRef.current;
        savedEnablePanRef.current = null;
      }
      if (savedEnableZoomRef.current !== null && orbit && typeof orbit.enableZoom === 'boolean') {
        orbit.enableZoom = savedEnableZoomRef.current;
        savedEnableZoomRef.current = null;
      }
    };
  }, [cancelAnimation, controls]);

  return null;
}

/**
 * Eases the camera toward the pose a trackpad gesture is asking for, once per
 * frame.
 *
 * The gesture writes into `trackpadGesturePose.ts`'s pose instead of onto the
 * camera, so this is the only thing that moves the camera along that path —
 * which is what turns per-event deltas into motion at frame cadence, the way
 * OrbitControls' damping does for a mouse drag. `tauMs` 0 snaps, which is the
 * `raw` camera-feel preset.
 *
 * The pose lives for `TRACKPAD_POSE_RELEASE_MS` after the last wheel event, so
 * a gesture that has stopped feeding it still finishes arriving. Nothing here
 * consults the orbit interaction's start/end: those describe picking ownership
 * and can fire in the middle of a gesture.
 *
 * Runs at the default frame priority, after drei's OrbitControls (priority -1)
 * has called `controls.update()`, so the round-trip in `update()` has already
 * happened and this step is the last word on the pose for the frame.
 */
/**
 * The pose appliers write the camera *and* orient it at the orbit target, which
 * is the stock OrbitControls aim. `PivotOrbitControls` runs at priority -1 and
 * has the last word on the orientation, so these must come first — otherwise a
 * cursor pivot would be aimed at the middle of the screen for the duration of
 * every eased gesture, then snap back.
 */
const TRACKPAD_APPLIER_PRIORITY = -2;
const WHEEL_ZOOM_APPLIER_PRIORITY = -2;

export function TrackpadGesturePoseApplier({
  poseRef,
  lastEventAtRef,
  tauMs,
}: {
  poseRef: React.RefObject<TrackpadGesturePose | null>;
  lastEventAtRef: React.RefObject<number>;
  tauMs: number;
}) {
  const { camera, controls } = useThree();

  useFrame((_state, delta) => {
    const pose = poseRef.current;
    if (!pose) return;

    // Only the wheel events keep a pose alive; see TRACKPAD_POSE_RELEASE_MS for
    // why this is not the interaction's start/end.
    if (performance.now() - lastEventAtRef.current > TRACKPAD_POSE_RELEASE_MS) {
      poseRef.current = null;
      return;
    }

    // `controls.enabled === false` is how every other owner of the camera — a
    // live SpaceMouse gesture, the Home / focus / mode-framing animations —
    // announces itself, and this path must not fight them for the pose.
    if (controlsAreDisabled(controls)) {
      poseRef.current = null;
      return;
    }

    const target = orbitTargetOf(controls);
    if (!target) return;

    // Orientation always comes from the pose: a pan translates position and
    // target together, so pointing at the interpolated target reproduces the
    // orbit basis exactly, and an orbit has recomputed `pose.quaternion` from
    // its own basis.
    blendCameraTowardTrackpadPose(pose, camera, target, trackpadPoseBlendFactor(delta * 1000, tauMs), true);
  }, TRACKPAD_APPLIER_PRIORITY);

  return null;
}

/**
 * Eases the camera onto the pose a wheel zoom is asking for.
 *
 * The wheel folds its dolly into a pose (`wheelZoomPose.ts`) instead of moving
 * the camera, so this is the only writer on that path and zoom arrives at frame
 * cadence rather than one step per wheel event. `tauMs` 0 applies the pose the
 * frame it is read, which is the `raw` camera-feel preset.
 *
 * Same lifetime and the same "someone else owns the camera" guard as
 * `TrackpadGesturePoseApplier`. For an orthographic camera the frustum is
 * re-derived here rather than left to `OrthoFrustumSync`: the zoom *is* the
 * radius, and a frame of frustum lag would make the view scale trail the eased
 * position.
 */
export function WheelZoomPoseApplier({
  poseRef,
  lastEventAtRef,
  tauMs,
  fovDeg,
  sceneRadius,
}: {
  poseRef: React.RefObject<WheelZoomPose | null>;
  lastEventAtRef: React.RefObject<number>;
  tauMs: number;
  fovDeg: number;
  sceneRadius?: number;
}) {
  const { camera, controls, size } = useThree();

  useFrame((_state, delta) => {
    const pose = poseRef.current;
    if (!pose) return;

    if (controlsAreDisabled(controls)) {
      poseRef.current = null;
      return;
    }

    const target = orbitTargetOf(controls);
    if (!target) return;

    const applyPose = (alpha: number) => {
      camera.position.lerp(pose.position, alpha);
      target.lerp(pose.target, alpha);
      camera.lookAt(target);
      camera.updateMatrixWorld();

      if (camera instanceof THREE.OrthographicCamera) {
        syncOrthoFrustum(camera, target, size.width / Math.max(1, size.height), { sceneRadius, fovDeg });
      }
    };

    if (performance.now() - lastEventAtRef.current > WHEEL_ZOOM_POSE_RELEASE_MS) {
      // Arrive exactly. Unlike the trackpad pose, whose residual after the
      // release window is a sub-pixel translation, a zoom residual is a visible
      // change of scale — the user asked for this step and should get all of it.
      applyPose(1);
      poseRef.current = null;
      return;
    }

    applyPose(trackpadPoseBlendFactor(delta * 1000, tauMs));
  }, WHEEL_ZOOM_APPLIER_PRIORITY);

  return null;
}

/**
 * Slides the camera and its orbit target together onto a new orbit pivot.
 *
 * Both move by the same vector every frame, so the view direction and the
 * camera-to-target radius are untouched: the image translates onto the pivot
 * rather than swinging or rescaling. That matters in orthographic, where the
 * radius *is* the zoom — moving the target alone would silently zoom the scene.
 *
 * Used by the cursor orbit mode: `handleOrbitStart` resolves the point under the
 * cursor and drops it here; the gesture itself stays OrbitControls' business.
 */


/** Temporary measurement hook: logs the camera pose each frame while enabled. */
export function CameraPoseRecorder() {
  const { camera } = useThree();
  useFrame(() => {
    const host = window as unknown as {
      __recPose?: boolean;
      __poseLog?: Array<{ t: number; q: number[]; p: number[] }>;
    };
    if (!host.__recPose) return;
    if (!host.__poseLog) host.__poseLog = [];
    if (host.__poseLog.length > 4000) return;
    host.__poseLog.push({ t: performance.now(), q: camera.quaternion.toArray(), p: camera.position.toArray() });
  });
  return null;
}
