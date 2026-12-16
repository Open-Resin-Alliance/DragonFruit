import { useEffect, useRef } from 'react';
import { useActionActive } from './hotkeyStore';

export function useReRunOnboardingHotkey(onReplay: () => void) {
  const active = useActionActive('DEBUG', 'RE_RUN_ONBOARDING');
  const wasActive = useRef(false);

  useEffect(() => {
    if (active && !wasActive.current) {
      onReplay();
    }
    wasActive.current = active;
  }, [active, onReplay]);
}
