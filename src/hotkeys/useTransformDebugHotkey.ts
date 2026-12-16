import { useEffect, useRef } from 'react';
import { useActionActive } from './hotkeyStore';

export function useTransformDebugHotkey(onToggle: () => void) {
    const active = useActionActive('DEBUG', 'TRANSFORM');
    const wasActive = useRef(false);

    useEffect(() => {
        if (active && !wasActive.current) {
            onToggle();
        }
        wasActive.current = active;
    }, [active, onToggle]);
}
