let activeStroke = false;
const listeners = new Set<() => void>();

export function isSupportPainterStrokeActive(): boolean {
  return activeStroke;
}

export function setSupportPainterStrokeActive(active: boolean): void {
  const next = Boolean(active);
  if (next === activeStroke) return;
  activeStroke = next;
  listeners.forEach((listener) => {
    try {
      listener();
    } catch (error) {
      console.error('[SupportPainterStrokeLock] listener error', error);
    }
  });
}

export function subscribeSupportPainterStroke(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
