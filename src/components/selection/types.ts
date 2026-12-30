/**
 * Selection System - Type Definitions
 */

/**
 * Selectable object types
 */
export type SelectableType = 'model' | 'support' | 'joint';

/**
 * Selection highlight mode - how to visually indicate selection. The user-facing
 * "Highlight Mode" setting was removed; the effective mode is derived internally
 * ('tint' by default, 'spotlight' for the Support-mode hold, 'none' in Printing).
 */
export type SelectionHighlightMode = 'spotlight' | 'tint' | 'none';

