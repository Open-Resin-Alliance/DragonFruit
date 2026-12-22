"use client";

import React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import {
  getSavedSpaceMouseSettings,
  subscribeToSpaceMouseSettings,
  type SpaceMouseSettings,
} from '@/components/settings/spacemousePreferences';
import { ORTHO_MAX_RADIUS, ORTHO_MIN_RADIUS, applyOrthoFrustum, orthoAspectOf } from './orthoDolly';
import { clearCursorPivotAnchor } from './orbitControlsPivot';
import { getWindowFocused, retainWindowFocus } from './windowFocus';
import { getSpnavGamepad } from './spnavSpaceMouse';
import { publishNewInputDevice } from '@/features/notifications/newInputDeviceStore';
import { assignFields } from '@/utils/compilerControlFlow';

type OrbitLikeControls = {
  target: THREE.Vector3;
  enabled?: boolean;
  update: () => void;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

function isOrbitLikeControls(value: unknown): value is OrbitLikeControls {
  if (!value || typeof value !== 'object') return false;
  const maybe = value as Partial<OrbitLikeControls>;
  return !!maybe.target && typeof maybe.update === 'function';
}

function deadzoneAxis(value: number, deadzone: number) {
  const abs = Math.abs(value);
  if (abs <= deadzone) return 0;
  const normalized = (abs - deadzone) / Math.max(1e-6, 1 - deadzone);
  return Math.sign(value) * normalized;
}

export const NAMED_3D_MOUSE = /spacemouse|3dconnexion|space navigator|spacepilot/i;
const KNOWN_NON_3D_MOUSE = /xbox|wireless controller|dualshock|dualsense|joy-?con|switch pro|stadia|hotas|joystick|throttle|flight|rudder|pedal/i;

// Compile-time gate for this module's diagnostic device-detection logging. Flip
// to `true` while debugging 3D-mouse detection; kept `false` so normal builds
// stay quiet. (The one "navlib bridge active" line lives in nativeSpaceMouseBridge
// and is intentionally always logged.)
const DEBUG_LOG = false;

// Module-level: survives component remounts (e.g. cameraInteractionCycleEnabled toggling).
const seenDeviceIds = new Set<string>();

export function getCandidateGamepads(): Gamepad[] {
  // Listed first so it wins over the same puck seen through the Gamepad API
  // (possible when spacenavd runs with `grab = false`).
  const spnav = getSpnavGamepad();
  const spnavPads = spnav ? [spnav] : [];
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return spnavPads;
  return [
    ...spnavPads,
    ...Array.from(navigator.getGamepads()).filter((pad): pad is Gamepad => !!pad && pad.axes.length >= 6),
  ];
}

function getActiveSpaceMousePad(candidates: Gamepad[], blockedDeviceIds: string[]): Gamepad | null {
  const unblocked = candidates.filter((pad) => !blockedDeviceIds.includes(pad.id));
  if (unblocked.length === 0) return null;

  const named = unblocked.find((pad) => NAMED_3D_MOUSE.test(pad.id));
  if (named) return named;

  return unblocked.find((pad) => !KNOWN_NON_3D_MOUSE.test(pad.id)) ?? null;
}

/**
 * Read 6 raw axes, apply deadzone + inversion, return semantic channels.
 *
 * 3Dconnexion SpaceMouse standard HID axis layout:
 *   0 = TX (side)   1 = TY (fore/aft)   2 = TZ (up/down)
 *   3 = RX (pitch)  4 = RY (yaw/twist)  5 = RZ (roll)
 *
 * Semantic mapping we want:
 *   pan_x  = side-side    (axis 0)
 *   pan_z  = up-down      (axis 2)
 *   dolly  = fore-aft     (axis 1)
 *   pitch  = tilt fwd/bk  (axis 3)
 *   yaw    = twist        (axis 5)
 *   roll   = tilt l/r     (axis 4)
 */
function readAxes(settings: SpaceMouseSettings, pad: Gamepad) {
  const ax = (i: number) => deadzoneAxis(pad.axes[i] ?? 0, settings.deadzone);

  return {
    panX:  ax(0) * (settings.invertTx ? -1 : 1),
    panZ:  ax(2) * (settings.invertTy ? -1 : 1),
    dolly: ax(1) * (settings.invertTz ? -1 : 1),
    pitch: ax(3) * (settings.invertRx ? -1 : 1),
    yaw:   ax(5) * (settings.invertRy ? -1 : 1),
    roll:  ax(4) * (settings.invertRz ? -1 : 1),
  };
}

// ─── Controller component ────────────────────────────────────────────

export function SpaceMouseController({
  pivotPoint,
  pivotCandidates,
  fallbackPivot,
  sceneRadius,
  fovDeg,
  onNavigationActiveChange,
  onNavigationFrame,
}: {
  pivotPoint?: THREE.Vector3 | null;
  pivotCandidates?: THREE.Vector3[];
  fallbackPivot?: THREE.Vector3 | null;
  sceneRadius?: number;
  fovDeg?: number;
  onNavigationActiveChange?: (active: boolean) => void;
  onNavigationFrame?: () => void;
}) {
  const { camera, controls, scene } = useThree();

  // Keyed on the coordinates, not the vector, so a new vector at the same point
  // keeps the pivot.
  const pivotX = fallbackPivot?.x ?? 0;
  const pivotY = fallbackPivot?.y ?? 0;
  const pivotZ = fallbackPivot?.z ?? 0;
  const defaultPivot = React.useMemo(() => new THREE.Vector3(pivotX, pivotY, pivotZ), [pivotX, pivotY, pivotZ]);

  const settings = React.useSyncExternalStore(
    subscribeToSpaceMouseSettings,
    getSavedSpaceMouseSettings,
    getSavedSpaceMouseSettings,
  );

  // Track whether *we* disabled OrbitControls so we can restore it.
  const weDisabledOrbitRef = React.useRef(false);
  // Ortho dolly radius while this controller owns the camera. Seeded from the
  // frustum's own reference (camera → controls.target) when it takes over and
  // moved only by dolly, so a gesture never re-scales the view on its first
  // frame. The look target (the orbit framing) need not sit at that distance.
  const orthoRadiusRef = React.useRef(0);
  const handoffTargetRef = React.useRef(new THREE.Vector3());
  // Persistent pivot — survives across idle gaps (Fusion 360 style).
  // Once established, pan accumulates onto it; only reset on explicit selection change.
  const activePivotRef = React.useRef<THREE.Vector3>(defaultPivot.clone());
  const hasActivePivotRef = React.useRef(false);
  // Camera look target can be offset from pivot (Fusion-style framing pan).
  const lookTargetRef = React.useRef<THREE.Vector3>(defaultPivot.clone());
  const hasLookTargetRef = React.useRef(false);
  // Track the last pivotPoint prop so we know when user selection changed.
  const lastPivotPointRef = React.useRef<THREE.Vector3 | null>(null);
  // Frames since last SpaceMouse activity — used for idle detection.
  const idleFramesRef = React.useRef(0);
  // How many idle frames before we hand control back to OrbitControls.
  const IDLE_HANDBACK_FRAMES = 6;
  const pivotMarkerRef = React.useRef<THREE.Mesh | null>(null);
  const raycasterRef = React.useRef(new THREE.Raycaster());
  const rayDirectionRef = React.useRef(new THREE.Vector3());
  const raycastTargetsRef = React.useRef<THREE.Object3D[]>([]);
  const isNavigatingRef = React.useRef(false);
  // Detection polls the Gamepad API; while no device is present there is nothing
  // to read every frame, so a miss is cached briefly. A present device (and the
  // frame after it disappears) is polled every frame, because its axes live in
  // the snapshot.
  const candidatesRef = React.useRef<Gamepad[]>([]);
  const lastCandidatePollAtRef = React.useRef(0);

  React.useEffect(() => {
    if (pivotPoint) return;
    if (pivotCandidates && pivotCandidates.length > 0) return;

    if (!hasActivePivotRef.current) {
      activePivotRef.current.copy(defaultPivot);
    }
    if (!hasLookTargetRef.current) {
      lookTargetRef.current.copy(defaultPivot);
    }
  }, [defaultPivot, pivotCandidates, pivotPoint]);

  const getHandoffTarget = React.useCallback(() => {
    // Ortho: re-seat the orbit target on the view axis at the gesture's radius,
    // so the frustum OrthoFrustumSync derives on resume is the one on screen.
    if (weDisabledOrbitRef.current && (camera as THREE.OrthographicCamera).isOrthographicCamera) {
      return handoffTargetRef.current
        .copy(camera.position)
        .addScaledVector(camera.getWorldDirection(rayDirectionRef.current), orthoRadiusRef.current);
    }
    if (hasLookTargetRef.current) return lookTargetRef.current;
    if (pivotPoint) return pivotPoint;
    if (hasActivePivotRef.current) return activePivotRef.current;
    if (isOrbitLikeControls(controls)) return controls.target;
    return defaultPivot;
  }, [camera, controls, defaultPivot, pivotPoint]);

  const tryAcquirePivotFromCameraRay = React.useCallback((force = false) => {
    if (settings.pivotMode !== 'camera-ray') return false;
    if (hasActivePivotRef.current && !force) return true;

    const direction = rayDirectionRef.current.set(0, 0, -1).applyQuaternion(camera.quaternion).normalize();
    const raycaster = raycasterRef.current;
    raycaster.set(camera.position, direction);

    const targets = raycastTargetsRef.current;
    targets.length = 0;
    scene.traverseVisible((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      if (object === pivotMarkerRef.current) return;
      if (!object.geometry) return;
      if (!object.userData || typeof object.userData.modelId !== 'string') return;
      targets.push(object);
    });

    if (targets.length === 0) return false;

    const hits = raycaster.intersectObjects(targets, false);
    if (hits.length === 0 || !hits[0].point) return false;

    activePivotRef.current.copy(hits[0].point);
    hasActivePivotRef.current = true;
    if (!hasLookTargetRef.current) {
      lookTargetRef.current.copy(hits[0].point);
      hasLookTargetRef.current = true;
    }
    return true;
  }, [camera, scene, settings.pivotMode]);

  React.useEffect(() => {
    return () => {
      if (isNavigatingRef.current) {
        isNavigatingRef.current = false;
        onNavigationActiveChange?.(false);
      }
    };
  }, [onNavigationActiveChange]);

  const resolvePivot = React.useCallback(
    (cameraPosition: THREE.Vector3): THREE.Vector3 => {
      if (pivotPoint) return pivotPoint;

      if (!pivotCandidates || pivotCandidates.length === 0) return defaultPivot;
      if (pivotCandidates.length === 1) return pivotCandidates[0];

      if (settings.pivotMode === 'camera-ray') {
        const viewForward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize();

        let bestOnBeam: THREE.Vector3 | null = null;
        let bestPerpSq = Number.POSITIVE_INFINITY;
        let bestDepth = Number.POSITIVE_INFINITY;

        for (const candidate of pivotCandidates) {
          const toCandidate = candidate.clone().sub(cameraPosition);
          const depth = toCandidate.dot(viewForward);
          if (depth <= 0) continue;

          const lenSq = toCandidate.lengthSq();
          const perpSq = Math.max(0, lenSq - depth * depth);

          if (
            perpSq < bestPerpSq - 1e-6 ||
            (Math.abs(perpSq - bestPerpSq) <= 1e-6 && depth < bestDepth)
          ) {
            bestPerpSq = perpSq;
            bestDepth = depth;
            bestOnBeam = candidate;
          }
        }

        if (bestOnBeam) {
          return bestOnBeam;
        }
      }

      let closest = pivotCandidates[0];
      let closestDistSq = cameraPosition.distanceToSquared(closest);

      for (let i = 1; i < pivotCandidates.length; i++) {
        const candidate = pivotCandidates[i];
        const d2 = cameraPosition.distanceToSquared(candidate);
        if (d2 < closestDistSq) {
          closestDistSq = d2;
          closest = candidate;
        }
      }

      return closest;
    },
    [camera, defaultPivot, pivotCandidates, pivotPoint, settings.pivotMode],
  );

  // The frame loop gates on the window's OS focus; keep it tracked while this
  // controller is mounted (released on unmount).
  React.useEffect(() => retainWindowFocus(), []);

  // When SpaceMouse is turned off, ensure OrbitControls is re-enabled.
  React.useEffect(() => {
    if (settings.enabled) return;

    if (isNavigatingRef.current) {
      isNavigatingRef.current = false;
      onNavigationActiveChange?.(false);
    }

    if (weDisabledOrbitRef.current && isOrbitLikeControls(controls)) {
      // Re-seat the target like every other hand-back, or ortho resumes from a stale one.
      controls.target.copy(getHandoffTarget());
      clearCursorPivotAnchor(controls);
      assignFields(controls, { enabled: true });
      controls.update();
      weDisabledOrbitRef.current = false;
    }

    hasActivePivotRef.current = false;
    hasLookTargetRef.current = false;
    if (pivotMarkerRef.current) {
      pivotMarkerRef.current.visible = false;
    }
  }, [controls, getHandoffTarget, onNavigationActiveChange, settings.enabled]);

  useFrame((_, delta) => {
    if (pivotMarkerRef.current) {
      pivotMarkerRef.current.visible = false;
    }

    if (!settings.enabled) return;
    if (!isOrbitLikeControls(controls)) {
      if (isNavigatingRef.current) {
        isNavigatingRef.current = false;
        onNavigationActiveChange?.(false);
      }
      return;
    }

    // Ignore SpaceMouse input unless our window is the active/focused window.
    // The Gamepad API keeps reporting axis values for background windows on
    // Windows, macOS, and Linux, which would otherwise let the SpaceMouse drive
    // the camera while another app is in front. `windowFocus` follows the OS
    // window event, so it is false for as long as another application is active,
    // even while this window stays visible.
    if (!getWindowFocused()) {
      if (isNavigatingRef.current) {
        isNavigatingRef.current = false;
        onNavigationActiveChange?.(false);
      }
      if (weDisabledOrbitRef.current) {
        const handoffTarget = getHandoffTarget();
        controls.target.copy(handoffTarget);
        clearCursorPivotAnchor(controls);
        assignFields(controls, { enabled: true });
        controls.update();
        weDisabledOrbitRef.current = false;
      }
      return;
    }

    // Capture once per frame — shared by detection loop and active-pad selection.
    // Without a device, re-poll at 2 Hz rather than 60+; with one, every frame.
    const now = performance.now();
    const hadCandidates = candidatesRef.current.length > 0;
    if (hadCandidates || now - lastCandidatePollAtRef.current >= 500) {
      lastCandidatePollAtRef.current = now;
      candidatesRef.current = getCandidateGamepads();
    }
    const allCandidates = candidatesRef.current;

    // Detect newly connected candidate devices and notify once per app session.
    // Only notify for unrecognized fallback devices that aren't already blocked —
    // named SpaceMice need no action, and blocked devices were handled intentionally.
    for (const candidate of allCandidates) {
      if (!seenDeviceIds.has(candidate.id)) {
        seenDeviceIds.add(candidate.id);
        if (NAMED_3D_MOUSE.test(candidate.id)) {
          if (DEBUG_LOG) console.info(`[3DMouse] Named device detected: "${candidate.id}" (${candidate.axes.length} axes)`);
        } else {
          if (DEBUG_LOG) console.warn(`[3DMouse] Fallback device detected: "${candidate.id}" (${candidate.axes.length} axes). Block it in Settings → 3D Mouse if it is not a 3D mouse.`);
          if (!settings.blockedDeviceIds.includes(candidate.id)) {
            publishNewInputDevice(candidate.id);
          }
        }
      }
    }

    const pad = getActiveSpaceMousePad(allCandidates, settings.blockedDeviceIds);
    if (!pad) {
      if (isNavigatingRef.current) {
        isNavigatingRef.current = false;
        onNavigationActiveChange?.(false);
      }
      // No device → hand back to OrbitControls, but keep pivot for next session.
      if (weDisabledOrbitRef.current) {
        const handoffTarget = getHandoffTarget();
        controls.target.copy(handoffTarget);
        clearCursorPivotAnchor(controls);
        assignFields(controls, { enabled: true });
        controls.update();
        weDisabledOrbitRef.current = false;
      }
      return;
    }

    // ── Snap pivot to newly selected model for auto mode.
    // Camera-ray mode acquires once from center-screen surface hit, then locks.
    if (settings.pivotMode !== 'camera-ray') {
      if (pivotPoint && (!lastPivotPointRef.current || !pivotPoint.equals(lastPivotPointRef.current))) {
        activePivotRef.current.copy(pivotPoint);
        hasActivePivotRef.current = true;
        lookTargetRef.current.copy(pivotPoint);
        hasLookTargetRef.current = true;
        lastPivotPointRef.current = pivotPoint.clone();
      } else if (!pivotPoint && lastPivotPointRef.current) {
        // Selection cleared — keep current pivot position, just clear tracking.
        lastPivotPointRef.current = null;
      }
    } else {
      // Acquire only when we do not have a locked pivot yet.
      tryAcquirePivotFromCameraRay(false);
    }

    const raw = readAxes(settings, pad);

    const totalMag =
      Math.abs(raw.panX) + Math.abs(raw.panZ) + Math.abs(raw.dolly) +
      Math.abs(raw.pitch) + Math.abs(raw.yaw) + Math.abs(raw.roll);

    // If input is near-zero, count idle frames and eventually release OrbitControls.
    // Pivot is NOT reset — it persists for the next input burst (Fusion 360 style).
    if (totalMag < 0.02) {
      idleFramesRef.current++;
      if (idleFramesRef.current >= IDLE_HANDBACK_FRAMES) {
        if (weDisabledOrbitRef.current) {
          const handoffTarget = getHandoffTarget();
          controls.target.copy(handoffTarget);
          clearCursorPivotAnchor(controls);
          assignFields(controls, { enabled: true });
          controls.update();
          weDisabledOrbitRef.current = false;
        }
        // Report the end only now. OrthoFrustumSync resumes on it and derives
        // the frustum from controls.target, which is stale until the hand-back
        // above re-seats it: reporting on the first idle frame re-scaled the
        // view for those frames and back again at hand-back — a zoom bump at
        // the end of every gesture, largest after a sideways pan.
        if (isNavigatingRef.current) {
          isNavigatingRef.current = false;
          onNavigationActiveChange?.(false);
        }
      }
      return;
    }

    // ── Active input: take exclusive control ──
    if (!isNavigatingRef.current) {
      isNavigatingRef.current = true;
      onNavigationActiveChange?.(true);
    }

    idleFramesRef.current = 0;
    if (!weDisabledOrbitRef.current) {
      orthoRadiusRef.current = THREE.MathUtils.clamp(
        camera.position.distanceTo(controls.target),
        ORTHO_MIN_RADIUS,
        ORTHO_MAX_RADIUS,
      );
      assignFields(controls, { enabled: false });
      weDisabledOrbitRef.current = true;
    }

    // First-ever activation: resolve pivot from scene. After that it remains locked.
    if (!hasActivePivotRef.current) {
      if (!tryAcquirePivotFromCameraRay(false)) {
        activePivotRef.current.copy(resolvePivot(camera.position));
        hasActivePivotRef.current = true;
      }
    }

    if (!hasLookTargetRef.current) {
      lookTargetRef.current.copy(activePivotRef.current);
      hasLookTargetRef.current = true;
    }

    const pivot = activePivotRef.current;
    const lookTarget = lookTargetRef.current;
    const dt = Math.min(delta, 0.05);

    // Fusion 360 style: all 6 DOF work simultaneously — no mode separation.
    // Hardware crosstalk is handled by per-axis deadzones in readAxes().
    const { panX, panZ, dolly, pitch, yaw, roll } = raw;

    const toPivot = pivot.clone().sub(camera.position);
    const toLook = lookTarget.clone().sub(camera.position);
    const distance = Math.max(0.1, toPivot.length());
    const isOrthographic = (camera as any).isOrthographicCamera === true;
    const orthoCamera = isOrthographic ? (camera as THREE.OrthographicCamera) : null;

    // ── Translation (pan trucks camera + pivot together, dolly moves camera only) ──
    if (Math.abs(panX) > 1e-4 || Math.abs(panZ) > 1e-4 || Math.abs(dolly) > 1e-4) {
      // Use camera-local frame for panning so up/down remains stable even when
      // camera.up is freely tilted during unconstrained orbit.
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize();
      const cameraUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).normalize();

      const orthoWorldHeight = orthoCamera ? (orthoCamera.top - orthoCamera.bottom) / Math.max(1e-6, orthoCamera.zoom) : null;
      const panDistanceBase = orthoWorldHeight ?? distance;
      const scale = settings.translationSensitivity * panDistanceBase * 0.9 * dt;
      const zoomScale = settings.zoomSensitivity * distance * 1.2 * dt;

      const panOffset = new THREE.Vector3()
        .addScaledVector(right, -panX * scale)
        .addScaledVector(cameraUp, -panZ * scale);

      // Fusion-style framing offset: pan moves camera + view center, pivot stays on the part.
      camera.position.add(panOffset);
      lookTarget.add(panOffset);

      // Real dolly in both projections: move the camera along its view axis. For
      // ortho the derived frustum (below) turns that into scale.
      camera.position.addScaledVector(forward, dolly * zoomScale);
      if (orthoCamera) orthoRadiusRef.current -= dolly * zoomScale;
    }

    // ── Rotation (orbit around pivot with free orientation) ──
    if (Math.abs(pitch) > 1e-4 || Math.abs(yaw) > 1e-4 || Math.abs(roll) > 1e-4) {
      const rotScale = settings.rotationSensitivity * 1.8 * dt;

      const offset = camera.position.clone().sub(pivot);
      const lookOffset = lookTarget.clone().sub(pivot);
      const localUpAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
      const localRightAxis = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).normalize();

      // Yaw: rotate around camera-local up axis.
      if (Math.abs(yaw) > 1e-4) {
        const q = new THREE.Quaternion().setFromAxisAngle(localUpAxis, -yaw * rotScale);
        offset.applyQuaternion(q);
        lookOffset.applyQuaternion(q);
        camera.up.applyQuaternion(q).normalize();
        localRightAxis.applyQuaternion(q).normalize();
      }

      // Pitch: rotate around camera-local right axis.
      // Using the camera-local basis avoids the pole singularity that occurs when
      // deriving pitch axis from cross(offset, up) near top-down orientation.
      if (Math.abs(pitch) > 1e-4) {
        const q = new THREE.Quaternion().setFromAxisAngle(localRightAxis, -pitch * rotScale);
        offset.applyQuaternion(q);
        lookOffset.applyQuaternion(q);
        camera.up.applyQuaternion(q).normalize();
      }

      camera.position.copy(pivot.clone().add(offset));
      lookTarget.copy(pivot.clone().add(lookOffset));

      // Roll: rotate camera up-vector around current view direction.
      if (Math.abs(roll) > 1e-4) {
        const viewDir = lookTarget.clone().sub(camera.position).normalize();
        camera.up.applyAxisAngle(viewDir, roll * rotScale * 0.75).normalize();
      }
    }

    if (pivotMarkerRef.current) {
      pivotMarkerRef.current.position.copy(pivot);
      pivotMarkerRef.current.visible = true;
    }

    camera.lookAt(lookTarget);
    camera.updateMatrixWorld();

    if (orthoCamera) {
      // Set the derived frustum directly from the gesture's own radius (seeded
      // at takeover, moved by dolly only); the shared sync is suspended while
      // this controller owns the camera. Deriving it from the distance to
      // lookTarget instead re-scaled the view whenever a gesture began with the
      // look target at another depth than controls.target.
      orthoRadiusRef.current = THREE.MathUtils.clamp(
        orthoRadiusRef.current,
        ORTHO_MIN_RADIUS,
        ORTHO_MAX_RADIUS,
      );
      applyOrthoFrustum(orthoCamera, orthoRadiusRef.current, orthoAspectOf(orthoCamera), { sceneRadius, fovDeg });
    }

    onNavigationFrame?.();
  });

  return (
    <mesh ref={pivotMarkerRef} visible={false} raycast={() => null}>
      <sphereGeometry args={[0.4, 12, 12]} />
      <meshBasicMaterial color="#58ff6a" transparent opacity={0.6} depthTest={false} />
    </mesh>
  );
}
