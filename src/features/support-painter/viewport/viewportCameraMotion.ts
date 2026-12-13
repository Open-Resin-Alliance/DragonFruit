/** Tracks active viewport camera navigation & damped coast without React state. */
const START_EVENTS = [
  'picking-orbit-start',
  'picking-pan-start',
  'picking-zoom-start',
  'spacemouse-navigation-start',
] as const;
const END_EVENTS = [
  'picking-orbit-end',
  'picking-pan-end',
  'picking-zoom-end',
  'spacemouse-navigation-end',
] as const;

let attachedTarget: EventTarget | null = null;
let cameraMoving = false;
let resumeTimerId: ReturnType<typeof setTimeout> | null = null;

function clearResumeTimer(): void {
  if (resumeTimerId === null) return;
  globalThis.clearTimeout(resumeTimerId);
  resumeTimerId = null;
}

function handleMotionStart(): void {
  clearResumeTimer();
  cameraMoving = true;
}

function handleMotionEnd(event: Event): void {
  const detail = (event as CustomEvent<{ resumeAfterMs?: number }>).detail;
  const resumeAfterMs = Math.max(0, Number(detail?.resumeAfterMs ?? 0));
  clearResumeTimer();
  if (!Number.isFinite(resumeAfterMs) || resumeAfterMs <= 0) {
    cameraMoving = false;
    return;
  }
  resumeTimerId = globalThis.setTimeout(() => {
    resumeTimerId = null;
    cameraMoving = false;
  }, resumeAfterMs);
}

function handleImmediateReset(): void {
  clearResumeTimer();
  cameraMoving = false;
}

function detachListeners(target: EventTarget): void {
  for (const name of START_EVENTS) target.removeEventListener(name, handleMotionStart);
  for (const name of END_EVENTS) target.removeEventListener(name, handleMotionEnd);
  target.removeEventListener('pointercancel', handleImmediateReset);
  target.removeEventListener('blur', handleImmediateReset);
}

function ensureAttached(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  if (attachedTarget === window) return;
  if (attachedTarget) detachListeners(attachedTarget);
  attachedTarget = window;
  for (const name of START_EVENTS) window.addEventListener(name, handleMotionStart);
  for (const name of END_EVENTS) window.addEventListener(name, handleMotionEnd);
  window.addEventListener('pointercancel', handleImmediateReset);
  window.addEventListener('blur', handleImmediateReset);
}

/** Returns `true` while the viewport camera is actively navigating or coasting. */
export function isViewportCameraMoving(): boolean {
  ensureAttached();
  return cameraMoving;
}

/** Resets module singleton state and detaches listeners (unit tests only). */
export function resetViewportCameraMotionForTests(): void {
  clearResumeTimer();
  cameraMoving = false;
  if (attachedTarget) {
    detachListeners(attachedTarget);
    attachedTarget = null;
  }
}
