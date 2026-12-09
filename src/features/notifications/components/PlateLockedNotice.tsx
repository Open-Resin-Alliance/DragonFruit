'use client';

import React from 'react';
import { Lock } from 'lucide-react';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import type { MessageDescriptor } from '@lingui/core';
import { Toast, ToastViewport } from '@/components/atoms';
import { plateNumberPlaceholder } from '@/features/scene/plates/plateMessages';
import { useTrailingMount } from '@/features/notifications/useEditorToasts';
import {
  getPlateLockRefusalServerSnapshot,
  getPlateLockRefusalSnapshot,
  subscribeToPlateLockRefusals,
} from '@/features/notifications/plateLockRefusalStore';

// Static ICU pattern in a module-level formatter (see AGENTS.md): written inside the
// component, the React Compiler renames the interpolated local and the message id stops
// matching the compiled catalogue.
function formatPlateLockedNotice(
  translate: (descriptor: MessageDescriptor, values?: Record<string, unknown>) => string,
  plateName: string,
): string {
  return translate(msg({
    message: '{plateName} is locked.',
    comment: '{plateName} is the locked build plate, named as the Models panel names it: its own name, or "Plate 1".',
  }), { plateName });
}

const VISIBLE_MS = 2600;

type PlateLockedNoticeProps = {
  /** Named as the Models panel names them: own name, else position. */
  plates: readonly { id: string; name: string }[];
  /** Which plate a refusal that named none is about. */
  activePlateId: string | null;
};

/** Says which build plate refused an operation, and that unlocking it is the way through. */
export function PlateLockedNotice({ plates, activePlateId }: PlateLockedNoticeProps) {
  const { _ } = useLingui();
  const refusal = React.useSyncExternalStore(
    subscribeToPlateLockRefusals,
    getPlateLockRefusalSnapshot,
    getPlateLockRefusalServerSnapshot,
  );

  // The latest refusal whose time is up, rather than a flag for the one on screen:
  // visibility is then derived from the store, and the next refusal — which carries a
  // higher count — is visible the moment it arrives.
  const [expiredRefusal, setExpiredRefusal] = React.useState(0);
  const visible = refusal.count > 0 && refusal.count > expiredRefusal;

  // The effect re-runs per refusal, so its cleanup restarts the timer: holding the
  // lock and clicking about keeps one notice on screen rather than stacking them.
  React.useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => setExpiredRefusal(refusal.count), VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [refusal.count, visible]);

  // The flag hides the notice; this holds the element one transition longer, so the
  // fade-out has something to run on. See `useTrailingMount`.
  const mounted = useTrailingMount(visible);

  // The refusal usually comes from the plate being worked on, but not always, so the
  // id the scene reports wins over the active one.
  const label = React.useMemo(() => {
    const plateId = refusal.plateId ?? activePlateId;
    const index = plates.findIndex((plate) => plate.id === plateId);
    const plate = index >= 0 ? plates[index] : undefined;
    return plate?.name.trim() || plateNumberPlaceholder((index >= 0 ? index : 0) + 1, _);
  }, [_, activePlateId, plates, refusal.plateId]);

  if (!mounted) return null;

  return (
    <ToastViewport zIndex={127} offset="1.25rem">
      <Toast
        tone="warning"
        shape="rounded"
        animated
        visible={visible}
        className="flex items-center max-w-sm pointer-events-auto"
      >
        {/* The padlock leads the first line rather than standing beside the block:
            centred on two lines of text it read as belonging to neither. */}
        <span className="flex-1 text-center leading-snug">
          <span className="inline-flex items-center gap-1.5">
            <Lock className="h-3.5 w-3.5 flex-shrink-0" />
            {formatPlateLockedNotice(_, label)}
          </span>
          <br />
          <span style={{ fontWeight: 400, opacity: 0.8 }}>{_(msg`Unlock it to add or move models.`)}</span>
        </span>
      </Toast>
    </ToastViewport>
  );
}
