'use client';

import React from 'react';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Toast, ToastViewport } from '@/components/atoms';
import { useLeafPlacementState } from '@/supports/SupportTypes/Leaf/leafPlacementState';

/** Says which half of a leaf-fanning click pair the next click is. */
export function LeafFanningNotice() {
  const { _ } = useLingui();
  const { stage, sproutParentingLockHeld } = useLeafPlacementState();

  if (!sproutParentingLockHeld) return null;

  return (
    <ToastViewport zIndex={125} offset="1.25rem">
      <Toast tone="info" visible={true} className="flex items-center gap-2">
        {stage === 'awaitingSproutTip'
          ? _(msg`Leaf Fanning Active: Click model to sprout leaf`)
          : _(msg`Leaf Fanning: Click a support shaft to lock anchor knot`)}
      </Toast>
    </ToastViewport>
  );
}
