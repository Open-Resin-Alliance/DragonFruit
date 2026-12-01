/**
 * setState updaters that hand back the previous value when nothing changed.
 *
 * React skips a re-render only when the new state is `Object.is` the old one,
 * so an effect that sets `[]` or a freshly built object re-renders on every
 * run even when the content is the same. An effect keyed on the active model
 * runs on every transform step, and each such set wakes the effects downstream
 * of that state too.
 */

/** Empties a list, keeping the same array when it is already empty. */
export function clearList<T>(previous: T[]): T[] {
  return previous.length === 0 ? previous : [];
}

/** `next`, unless both lists are empty: then `previous`. */
export function replaceList<T>(previous: T[], next: T[]): T[] {
  return previous.length === 0 && next.length === 0 ? previous : next;
}

/** `next`, unless it has the same keys as `previous` with `Object.is`-equal values: then `previous`. */
export function keepIfShallowEqual<T extends object>(previous: T, next: T): T {
  const previousFields = previous as Record<string, unknown>;
  const nextFields = next as Record<string, unknown>;
  const keys = Object.keys(nextFields);
  if (keys.length !== Object.keys(previousFields).length) return next;
  return keys.every((key) => key in previousFields && Object.is(previousFields[key], nextFields[key]))
    ? previous
    : next;
}
