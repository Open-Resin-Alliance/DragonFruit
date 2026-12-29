import { useEffect, useRef } from 'react';
import { useActionActive } from './hotkeyStore';

export function useSupportFocusHotkey(onToggle: () => void, enabled: boolean) {
  const active = useActionActive('SUPPORTS', 'TOGGLE_SINGLE_OBJECT_FOCUS');
  const wasActive = useRef(false);

  useEffect(() => {
    if (enabled && active && !wasActive.current) {
      onToggle();
    }
    wasActive.current = active;
  }, [active, enabled, onToggle]);
}
