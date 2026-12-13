import { useEffect } from 'react';
import { redo, undo } from '@/history/historyStore';
import { getPrimaryModifierKey, isActionActiveSync } from './hotkeyStore';

interface HotkeyKeydownDetail {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function useUndoRedoHotkeys() {
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleKeyDown = (event: Event) => {
      const detail = (event as CustomEvent<HotkeyKeydownDetail>).detail;
      if (!detail) return;

      const primaryMod = getPrimaryModifierKey() === 'meta' ? detail.metaKey : detail.ctrlKey;
      // Undo/Redo are user-configurable via GLOBAL.UNDO / GLOBAL.REDO. Redo is a
      // strict superset of Undo (adds Shift by default), so it is checked first;
      // listening on app-hotkey-keydown ensures keyup never fires a phantom undo.
      if (
        isActionActiveSync('GLOBAL', 'REDO')
        || (primaryMod && !detail.shiftKey && !detail.altKey && detail.key.toLowerCase() === 'y')
      ) {
        redo();
        return;
      }

      if (isActionActiveSync('GLOBAL', 'UNDO')) {
        undo();
      }
    };

    window.addEventListener('app-hotkey-keydown', handleKeyDown);
    return () => window.removeEventListener('app-hotkey-keydown', handleKeyDown);
  }, []);
}
