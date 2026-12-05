"use client";

import React from 'react';
import {
  getProfileStoreServerSnapshot,
  getProfileStoreSnapshot,
  subscribeToProfileStore,
} from '@/features/profiles/profileStore';
import { useReRunOnboardingHotkey } from '@/hotkeys/useReRunOnboardingHotkey';
import { FirstRunOnboarding } from '@/components/layout/FirstRunOnboarding';

type FirstRunOnboardingGateProps = {
  /** Whether the wizard is showing, for the chrome that has to step aside. */
  onOpenChange: (open: boolean) => void;
  /** The debug replay, which also drops this session's "use without printer". */
  onReplay: () => void;
};

/** Open while no printer profile exists, or when the debug replay reopens it. */
export function FirstRunOnboardingGate({ onOpenChange, onReplay }: FirstRunOnboardingGateProps) {
  const profileState = React.useSyncExternalStore(
    subscribeToProfileStore,
    getProfileStoreSnapshot,
    getProfileStoreServerSnapshot,
  );
  const hasPrinterProfiles = profileState.printerProfiles.length > 0;

  // Counted, not a boolean: an exit dismisses only the run it was given, so a
  // later replay reopens the wizard without being cleared first.
  const [replayCount, setReplayCount] = React.useState(0);
  const [exitedRun, setExitedRun] = React.useState<number | null>(null);

  const handleReplay = React.useCallback(() => {
    setReplayCount((previous) => previous + 1);
    onReplay();
  }, [onReplay]);
  useReRunOnboardingHotkey(handleReplay);

  // No mounted flag: useSyncExternalStore renders the server snapshot on the
  // hydration pass too, so server and client agree.
  const wanted = !hasPrinterProfiles || replayCount > 0;
  const isOpen = wanted && exitedRun !== replayCount;

  React.useEffect(() => {
    onOpenChange(isOpen);
  }, [isOpen, onOpenChange]);

  if (!isOpen) return null;

  return (
    <FirstRunOnboarding
      onExit={() => setExitedRun(replayCount)}
    />
  );
}
