import { useEffect, useRef } from 'react';
import { useActionActive } from './hotkeyStore';

export function useCameraFocusHotkey(
  onTrigger: () => void,
  options?: { disabled?: boolean },
) {
  const disabled = options?.disabled ?? false;
  const active = useActionActive('CAMERA', 'FOCUS_PICK');
  const wasActive = useRef(false);

  useEffect(() => {
    if (disabled) {
      wasActive.current = active;
      return;
    }
    if (active && !wasActive.current) {
      onTrigger();
    }
    wasActive.current = active;
  }, [active, disabled, onTrigger]);
}
