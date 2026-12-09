'use client';

/**
 * The unrecognised device the 3D mouse scan last saw, for the notice that points at
 * Settings. Detection notifies once per app session per device, so a repeat count is
 * not needed here: each published id is a device never reported before.
 */
export type NewInputDeviceNotice = {
  deviceId: string | null;
};

export const INITIAL_NEW_INPUT_DEVICE: NewInputDeviceNotice = { deviceId: null };

let state: NewInputDeviceNotice = INITIAL_NEW_INPUT_DEVICE;

const listeners = new Set<() => void>();

export function subscribeToNewInputDevices(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getNewInputDeviceSnapshot(): NewInputDeviceNotice {
  return state;
}

/** Stable reference, so the hydration pass agrees with the server render. */
export function getNewInputDeviceServerSnapshot(): NewInputDeviceNotice {
  return INITIAL_NEW_INPUT_DEVICE;
}

/** Reports a gamepad that is neither a named 3D mouse nor blocked by the user. */
export function publishNewInputDevice(deviceId: string): void {
  if (state.deviceId === deviceId) return;
  state = { deviceId };
  listeners.forEach((listener) => listener());
}

/** Test seam: drops the module state back to its initial value. */
export function resetNewInputDevicesForTest(): void {
  state = INITIAL_NEW_INPUT_DEVICE;
  listeners.forEach((listener) => listener());
}
