import { useEffect, useRef } from 'react';
import { useActionActive } from './hotkeyStore';

export function useCameraFocusHotkey(onTrigger: () => void, enabled = true) {
  const active = useActionActive('CAMERA', 'FOCUS_PICK');
  const wasActive = useRef(false);

  useEffect(() => {
    if (enabled && active && !wasActive.current) {
      onTrigger();
    }
    wasActive.current = active;
  }, [active, enabled, onTrigger]);
}
