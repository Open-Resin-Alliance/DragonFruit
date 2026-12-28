/**
 * One-gesture guards the canvas click handlers set on `window`, so a press that
 * already selected a model does not also deselect it, drop a waypoint, or get
 * read as a background click when the follow-up `click` arrives.
 */
declare global {
  interface Window {
    __modelClickedThisFrame?: boolean;
    __modelClickGuardUntil?: number;
    __gizmoDragEndedThisFrame?: boolean;
  }
}

export {};
