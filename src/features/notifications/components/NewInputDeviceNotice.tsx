'use client';

import React from 'react';
import { Gamepad2 } from 'lucide-react';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Toast, ToastViewport } from '@/components/atoms';
import { useTrailingMount } from '@/features/notifications/useEditorToasts';
import {
  getNewInputDeviceServerSnapshot,
  getNewInputDeviceSnapshot,
  subscribeToNewInputDevices,
} from '@/features/notifications/newInputDeviceStore';

const VISIBLE_MS = 9000;

/** Points at the 3D Mouse settings when an unrecognised gamepad-like device appears. */
export function NewInputDeviceNotice() {
  const { _ } = useLingui();
  const { deviceId } = React.useSyncExternalStore(
    subscribeToNewInputDevices,
    getNewInputDeviceSnapshot,
    getNewInputDeviceServerSnapshot,
  );

  // The device already stood down, by Dismiss or by timeout, rather than a flag for
  // the one on screen: visibility is then derived from the store, which reports each
  // device once and so has nothing to forget.
  const [dismissedDeviceId, setDismissedDeviceId] = React.useState<string | null>(null);
  const visible = deviceId !== null && deviceId !== dismissedDeviceId;

  React.useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => setDismissedDeviceId(deviceId), VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [deviceId, visible]);

  // The flag hides the notice; this holds the element one transition longer, so the
  // fade-out has something to run on. See `useTrailingMount`.
  const mounted = useTrailingMount(visible);

  if (!mounted) return null;

  return (
    <ToastViewport zIndex={127} offset="1.25rem">
      <Toast
        tone="warning"
        shape="rounded"
        animated
        visible={visible}
        className="flex items-center gap-3 max-w-sm pointer-events-auto"
      >
        <Gamepad2 className="h-4 w-4 flex-shrink-0" />
        <span className="flex-1 leading-snug">
          {_(msg`New input device detected.`)}<br />
          <span style={{ fontWeight: 400, opacity: 0.8 }}>{_(msg`Go to Settings → 3D Mouse to configure or block it.`)}</span>
        </span>
        <button
          type="button"
          onClick={() => setDismissedDeviceId(deviceId)}
          className="flex-shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold"
          style={{ background: 'color-mix(in srgb, #f59e0b, transparent 80%)', color: 'var(--text-strong)' }}
        >
          {_(msg`Dismiss`)}
        </button>
      </Toast>
    </ToastViewport>
  );
}
