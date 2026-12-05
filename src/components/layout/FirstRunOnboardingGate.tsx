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

/**
 * Decides whether the first-run wizard is up. It is open while no printer
 * profile exists, and stays open after one is added so the wizard can play its
 * finalization step; the debug Ctrl+Shift+O replay reopens it over an existing
 * printer.
 */
export function FirstRunOnboardingGate({ onOpenChange, onReplay }: FirstRunOnboardingGateProps) {
  const profileState = React.useSyncExternalStore(
    subscribeToProfileStore,
    getProfileStoreSnapshot,
    getProfileStoreServerSnapshot,
  );
  const hasPrinterProfiles = profileState.printerProfiles.length > 0;

  // Counted, not a boolean: an exit only dismisses the run it was given, so a
  // later replay opens the wizard again without being cleared first. Today the
  // wizard offers its exit only after a printer is added, so the dismissal and
  // `hasPrinterProfiles` turn over together.
  const [replayCount, setReplayCount] = React.useState(0);
  const [exitedRun, setExitedRun] = React.useState<number | null>(null);

  const handleReplay = React.useCallback(() => {
    setReplayCount((previous) => previous + 1);
    onReplay();
  }, [onReplay]);
  useReRunOnboardingHotkey(handleReplay);

  // No mounted flag: useSyncExternalStore renders the server snapshot on the
  // hydration pass too, so server and client agree before the stored profiles
  // arrive on the next render.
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
