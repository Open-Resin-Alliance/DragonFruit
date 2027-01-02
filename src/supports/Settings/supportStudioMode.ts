/**
 * Which half of Support Studio opens: automatic generation, or the manual
 * parameter editor.
 *
 * A view preference, not a support setting, so it lives in its own key rather
 * than the `support-settings` blob: a settings reset must not move the user
 * between tabs. The factory default is `automatic` — a user who has never
 * chosen is here to have supports generated, and the manual editor is the half
 * that assumes an intent they have not expressed yet.
 *
 * The module is a leaf (type + two storage calls) so both the panel and the page
 * can read it without an import cycle.
 */

/** The two halves of the Support Studio card. */
export type SupportStudioMode = 'automatic' | 'manual';

const STORAGE_KEY = 'dragonfruit:support-studio-mode:v1';

export const DEFAULT_SUPPORT_STUDIO_MODE: SupportStudioMode = 'automatic';

/**
 * The last half the user chose, or the factory default.
 *
 * Anything that is not one of the two literals — a cleared key, a value from a
 * future version, a hand edit — falls back to the default rather than rendering
 * an empty card.
 */
export function loadSupportStudioMode(): SupportStudioMode {
  if (typeof localStorage === 'undefined') return DEFAULT_SUPPORT_STUDIO_MODE;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === 'automatic' || stored === 'manual' ? stored : DEFAULT_SUPPORT_STUDIO_MODE;
  } catch {
    // Storage can throw in a locked-down profile; the tab is not worth failing over.
    return DEFAULT_SUPPORT_STUDIO_MODE;
  }
}

/** Remember the user's choice for the next time the panel opens. */
export function saveSupportStudioMode(mode: SupportStudioMode): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Same as above: a preference that cannot be stored is not an error.
  }
}
