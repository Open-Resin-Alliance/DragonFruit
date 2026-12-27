import { isTauriRuntime } from '@/utils/tauriRuntime';
import { HistoryAction, HistoryChange, HistoryHandler, HistoryOrigin, HistorySubscriber, HistoryDirection, HistoryDebugEvent, HistoryDebugEventKind } from './types';

/** Bytes both stacks may retain, summed from each entry's `bytes`. */
export const MAX_HISTORY_BYTES_DESKTOP = 4 * 1024 ** 3;
export const MAX_HISTORY_BYTES_WEB = 512 * 1024 ** 2;

const undoStack: HistoryAction[] = [];
const redoStack: HistoryAction[] = [];
const handlerMap = new Map<string, Set<HistoryHandler>>();
const discardHandlers = new Map<string, Set<(action: HistoryAction) => void>>();
let retainedBytes = 0;
let suppressDepth = 0;
const subscribers = new Set<HistorySubscriber>();
const historyOperationSubscribers = new Set<(payload: { direction: HistoryDirection; action: HistoryAction }) => void>();
const historyDebugSubscribers = new Set<HistorySubscriber>();
const historyChangeSubscribers = new Set<(change: HistoryChange) => void>();
const historyDebugLog: HistoryDebugEvent[] = [];
const HISTORY_DEBUG_LOG_LIMIT = 600;
let historyDebugIdCounter = 1;

function notifySubscribers() {
  subscribers.forEach((listener) => {
    try {
      listener();
    } catch (err) {
      console.error('[HistoryStore] subscriber error', err);
    }
  });
}

function notifyHistoryOperation(direction: HistoryDirection, action: HistoryAction) {
  // The action is the stack's own entry and subscribers are read-only: cloning it
  // here copied every payload once per subscriber. Mutating it in a subscriber is
  // a contract violation (`subscribeHistoryOperations` documents that).
  historyOperationSubscribers.forEach((listener) => {
    try {
      listener({ direction, action });
    } catch (err) {
      console.error('[HistoryStore] operation subscriber error', err);
    }
  });
}

function notifyHistoryChange(kind: HistoryChange['kind'], action: HistoryAction) {
  const change: HistoryChange = { kind, actionType: action.type };
  historyChangeSubscribers.forEach((listener) => {
    try {
      listener(change);
    } catch (err) {
      console.error('[HistoryStore] change subscriber error', err);
    }
  });
}

function notifyHistoryDebugSubscribers() {
  historyDebugSubscribers.forEach((listener) => {
    try {
      listener();
    } catch (err) {
      console.error('[HistoryStore] debug subscriber error', err);
    }
  });
}

/**
 * Whether the History Debug panel is open.
 *
 * Byte accounting walks every payload in both stacks. It is only useful to a
 * reader, so it runs only while that reader exists.
 */
let historyDebugDetailsEnabled = false;

export function setHistoryDebugDetailsEnabled(enabled: boolean): void {
  historyDebugDetailsEnabled = enabled;
}

function appendHistoryDebugEvent(kind: HistoryDebugEventKind, action?: HistoryAction) {
  historyDebugLog.push({
    id: historyDebugIdCounter++,
    timestamp: Date.now(),
    kind,
    actionType: action?.type,
    actionDescription: action?.description,
    undoCount: undoStack.length,
    redoCount: redoStack.length,
    payloadBytes: historyDebugDetailsEnabled && action ? estimatePayloadBytes(action.payload) : undefined,
  });

  while (historyDebugLog.length > HISTORY_DEBUG_LOG_LIMIT) {
    historyDebugLog.shift();
  }

  notifyHistoryDebugSubscribers();
}

/**
 * Supplies the tool the user is in right now. Installed once by the app shell;
 * `pushHistory` uses it to stamp every entry, so no domain has to remember to
 * pass its own origin (the ones that would forget are exactly the ones that
 * need it). Absent (tests, early startup) → entries simply carry no origin.
 */
let originProvider: (() => HistoryOrigin) | null = null;

export function setHistoryOriginProvider(provider: (() => HistoryOrigin) | null) {
  originProvider = provider;
  return () => {
    if (originProvider === provider) originProvider = null;
  };
}

/**
 * Called with every entry the store drops for good: evicted by the byte budget,
 * cleared from redo by a push, declined by its handler, cleared, removed by
 * `discardHistoryEntries`, or pushed while suppressed. Lets a domain free what
 * the entry kept alive outside its payload.
 */
export function registerHistoryDiscard(type: string, onDiscard: (action: HistoryAction) => void) {
  if (!discardHandlers.has(type)) {
    discardHandlers.set(type, new Set());
  }
  discardHandlers.get(type)!.add(onDiscard);
  return () => {
    discardHandlers.get(type)?.delete(onDiscard);
    if (discardHandlers.get(type)?.size === 0) {
      discardHandlers.delete(type);
    }
  };
}

function discardEntry(action: HistoryAction, kind: HistoryDebugEventKind = 'discard') {
  appendHistoryDebugEvent(kind, action);
  discardHandlers.get(action.type)?.forEach((onDiscard) => {
    try {
      onDiscard(action);
    } catch (err) {
      console.error('[HistoryStore] discard handler error', err);
    }
  });
}

/** Drops a stacked entry and releases its bytes from the budget. */
function dropEntry(action: HistoryAction) {
  retainedBytes -= action.bytes ?? 0;
  discardEntry(action);
}

/**
 * Discards every push until the returned release runs. Nests: pushes land again
 * once every caller has released.
 */
export function suppressHistoryPushes(): () => void {
  suppressDepth += 1;
  return () => {
    suppressDepth -= 1;
  };
}

export function pushHistory(action: HistoryAction) {
  if (suppressDepth > 0) {
    discardEntry(action, 'push-suppressed');
    return;
  }
  // An explicit origin wins — a domain that knows better than "wherever the user
  // happens to be" can say so; everything else gets stamped here.
  if (!action.origin && originProvider) {
    action = { ...action, origin: originProvider() };
  }
  undoStack.push(action.payloadOwned ? action : structuredClone(action));
  retainedBytes += action.bytes ?? 0;
  const cleared = redoStack.splice(0, redoStack.length);
  cleared.forEach(dropEntry);
  const budget = isTauriRuntime() ? MAX_HISTORY_BYTES_DESKTOP : MAX_HISTORY_BYTES_WEB;
  while (retainedBytes > budget && undoStack.length > 1) {
    dropEntry(undoStack.shift()!);
  }
  appendHistoryDebugEvent('push', action);
  notifySubscribers();
  notifyHistoryChange('push', action);
}

export function undo() {
  const action = undoStack.pop();
  if (!action) {
    appendHistoryDebugEvent('undo-empty');
    return;
  }
  const outcome = dispatch(action, 'undo');
  if (outcome === 'applied') {
    redoStack.push(action.payloadOwned ? action : structuredClone(action));
    notifyHistoryOperation('undo', action);
    appendHistoryDebugEvent('undo', action);
    notifySubscribers();
    notifyHistoryChange('undo', action);
    return;
  }
  if (outcome === 'no-handler') {
    // Registration can lag the push, so keep the entry — it replays once a
    // handler appears. Dropping it would be silent, unrecoverable loss.
    undoStack.push(action);
    appendHistoryDebugEvent('undo-handler-missing', action);
    console.warn('[HistoryStore] undo handler missing for action', action.type);
    return;
  }
  // declined: a handler ran but refused (e.g. the state it needed is gone).
  // Stable across retries, so discard it rather than let it pin the top of the
  // stack and block undo of every entry beneath it.
  appendHistoryDebugEvent('undo-declined', action);
  console.warn('[HistoryStore] undo handler declined; discarding action', action.type);
  dropEntry(action);
  notifySubscribers();
}

export function redo() {
  const action = redoStack.pop();
  if (!action) {
    appendHistoryDebugEvent('redo-empty');
    return;
  }
  const outcome = dispatch(action, 'redo');
  if (outcome === 'applied') {
    undoStack.push(action.payloadOwned ? action : structuredClone(action));
    notifyHistoryOperation('redo', action);
    appendHistoryDebugEvent('redo', action);
    notifySubscribers();
    notifyHistoryChange('redo', action);
    return;
  }
  if (outcome === 'no-handler') {
    // See undo(): keep unhandled entries for a late-registering handler.
    redoStack.push(action);
    appendHistoryDebugEvent('redo-handler-missing', action);
    console.warn('[HistoryStore] redo handler missing for action', action.type);
    return;
  }
  // declined: unrecoverable, so discard rather than pin the redo stack.
  appendHistoryDebugEvent('redo-declined', action);
  console.warn('[HistoryStore] redo handler declined; discarding action', action.type);
  dropEntry(action);
  notifySubscribers();
}

export function clearHistory() {
  const cleared = [...undoStack, ...redoStack];
  undoStack.length = 0;
  redoStack.length = 0;
  retainedBytes = 0;
  appendHistoryDebugEvent('clear-history');
  cleared.forEach((action) => discardEntry(action));
  notifySubscribers();
}

function removeMatching(stack: HistoryAction[], match: (action: HistoryAction) => boolean, removed: HistoryAction[]) {
  let kept = 0;
  for (const action of stack) {
    if (match(action)) removed.push(action);
    else stack[kept++] = action;
  }
  stack.length = kept;
}

/** Removes and discards every entry on either stack that `match` selects. */
export function discardHistoryEntries(match: (action: HistoryAction) => boolean): number {
  const removed: HistoryAction[] = [];
  removeMatching(undoStack, match, removed);
  removeMatching(redoStack, match, removed);
  removed.forEach(dropEntry);
  notifySubscribers();
  return removed.length;
}

export function getHistoryDebugEvents() {
  return historyDebugLog.map((event) => ({ ...event }));
}

export function clearHistoryDebugEvents() {
  historyDebugLog.length = 0;
  historyDebugIdCounter = 1;
  appendHistoryDebugEvent('clear-debug-log');
}

export function registerHistoryHandler(type: string, handler: HistoryHandler) {
  if (!handlerMap.has(type)) {
    handlerMap.set(type, new Set());
  }
  handlerMap.get(type)!.add(handler);
  return () => {
    handlerMap.get(type)?.delete(handler);
    if (handlerMap.get(type)?.size === 0) {
      handlerMap.delete(type);
    }
  };
}

export function subscribeHistory(listener: HistorySubscriber) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

/**
 * Observe undo/redo. The action is the stack's own entry and is **read-only**;
 * do not mutate its payload.
 */
export function subscribeHistoryOperations(listener: (payload: { direction: HistoryDirection; action: HistoryAction }) => void) {
  historyOperationSubscribers.add(listener);
  return () => historyOperationSubscribers.delete(listener);
}

/**
 * Every entry that changed the scene: a push, or an undo or redo that applied. Unlike the debug
 * log, which is capped and can be cleared by hand, this is for code that acts on edits.
 */
export function subscribeHistoryChanges(listener: (change: HistoryChange) => void) {
  historyChangeSubscribers.add(listener);
  return () => historyChangeSubscribers.delete(listener);
}

export function subscribeHistoryDebug(listener: HistorySubscriber) {
  historyDebugSubscribers.add(listener);
  return () => historyDebugSubscribers.delete(listener);
}

/**
 * Rough size of one entry's payload, in bytes.
 *
 * Rough on purpose: the exact retained size is a question only the engine can
 * answer. This counts what actually dominates — typed arrays (mesh data) at their
 * real byte length, strings at 2 bytes a character — and gives everything else a
 * flat word. Shared objects are counted ONCE per payload (a payload that carries
 * the same array twice is holding one array), which is the same rule the scene
 * snapshot registry uses.
 *
 * NOTE what it does NOT see: a payload that stores a KEY into a side registry (as
 * the scene snapshots do) reports only the key. That is honest for this number —
 * dropping the entry frees only its payload — and the registry reports its own
 * total separately.
 */
function estimatePayloadBytes(value: unknown): number {
  const seen = new WeakSet<object>();

  const walk = (v: unknown): number => {
    if (v === null || v === undefined) return 0;
    if (typeof v === 'string') return v.length * 2;
    if (typeof v === 'number' || typeof v === 'boolean') return 8;
    if (typeof v !== 'object') return 8;

    const obj = v as object;
    if (seen.has(obj)) return 0;
    seen.add(obj);

    if (ArrayBuffer.isView(obj)) return (obj as ArrayBufferView).byteLength;
    if (obj instanceof ArrayBuffer) return obj.byteLength;
    if (Array.isArray(obj)) return obj.reduce<number>((sum, item) => sum + walk(item), 0);

    let total = 0;
    for (const [key, item] of Object.entries(obj)) {
      total += key.length * 2 + walk(item);
    }
    return total;
  };

  return walk(value);
}

/** Payload bytes held by each stack, and their sum. */
export function getHistoryStackBytes(): { undo: number; redo: number; total: number } {
  const undo = undoStack.reduce((sum, a) => sum + estimatePayloadBytes(a.payload), 0);
  const redo = redoStack.reduce((sum, a) => sum + estimatePayloadBytes(a.payload), 0);
  return { undo, redo, total: undo + redo };
}

export function getUndoCount() {
  return undoStack.length;
}

export function getRedoCount() {
  return redoStack.length;
}

/** The entry the next undo would pop, or null. For inspection only: the entry is the stack's own. */
export function peekUndo(): HistoryAction | null {
  return undoStack[undoStack.length - 1] ?? null;
}

/** Both stacks, bottom to top. The stacks' own arrays, for inspection only. */
export function peekHistoryStacks(): { undo: readonly HistoryAction[]; redo: readonly HistoryAction[] } {
  return { undo: undoStack, redo: redoStack };
}

/**
 * Result of routing an action to its registered handlers.
 *
 * - `applied` — a handler ran and reported success.
 * - `no-handler` — no handler is registered for this type. Usually transient:
 *   registration can lag the first push, so callers keep the entry to replay.
 * - `declined` — a handler ran but refused (e.g. the state it needed is gone).
 *   Stable across retries, so callers discard the entry rather than let it pin
 *   the stack.
 *
 * The two failure cases were a single `false` before; conflating them made an
 * unrecoverable entry masquerade as a retryable one and jam the stack.
 */
type DispatchOutcome = 'applied' | 'no-handler' | 'declined';

function dispatch(action: HistoryAction, direction: HistoryDirection): DispatchOutcome {
  const handlers = handlerMap.get(action.type);
  if (!handlers || handlers.size === 0) return 'no-handler';
  for (const handler of handlers) {
    if (handler(action, direction) === false) {
      return 'declined';
    }
  }
  return 'applied';
}
