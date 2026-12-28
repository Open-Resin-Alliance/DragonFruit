import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  pushHistory,
  undo,
  redo,
  clearHistory,
  registerHistoryHandler,
  getUndoCount,
  getRedoCount,
  subscribeHistoryChanges,
  registerHistoryDiscard,
  discardHistoryEntries,
  suppressHistoryPushes,
  MAX_HISTORY_BYTES_DESKTOP,
} from '../historyStore';
import { createTypedHistory } from '../typedHistory';
import type { HistoryChange } from '../types';

const ACTION = { type: 'test:action', payload: { value: 1 }, description: { id: 'test:action' } } as const;

describe('historyStore', () => {
  const cleanups: Array<() => void> = [];
  const originalWarn = console.warn;

  beforeEach(() => {
    clearHistory();
    console.warn = () => {};
  });

  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    console.warn = originalWarn;
  });

  function register(type: string, handler: Parameters<typeof registerHistoryHandler>[1]) {
    cleanups.push(registerHistoryHandler(type, handler));
  }

  it('moves an entry from undo to redo when a handler applies it', () => {
    register(ACTION.type, () => true);
    pushHistory(ACTION);

    undo();

    assert.equal(getUndoCount(), 0);
    assert.equal(getRedoCount(), 1);
  });

  it('does not treat a void-returning handler as a decline', () => {
    register(ACTION.type, () => {});
    pushHistory(ACTION);

    undo();

    assert.equal(getUndoCount(), 0);
    assert.equal(getRedoCount(), 1);
  });

  // no-handler: transient (registration can lag the push) — keep the entry.
  it('keeps the entry when no handler is registered', () => {
    pushHistory(ACTION);

    undo();

    assert.equal(getUndoCount(), 1, 'entry must not be discarded');
    assert.equal(getRedoCount(), 0, 'unapplied entry must not become redoable');
  });

  it('replays an entry once its handler registers late', () => {
    pushHistory(ACTION);
    undo();
    assert.equal(getUndoCount(), 1, 'still pending while unhandled');

    register(ACTION.type, () => true);
    undo();

    assert.equal(getUndoCount(), 0);
    assert.equal(getRedoCount(), 1);
  });

  it('keeps the entry when redo finds no handler', () => {
    const unregister = registerHistoryHandler(ACTION.type, () => true);
    pushHistory(ACTION);
    undo();
    assert.equal(getRedoCount(), 1);

    unregister();
    redo();

    assert.equal(getRedoCount(), 1, 'entry must not be discarded');
    assert.equal(getUndoCount(), 0);
  });

  // declined: a handler ran but refused — unrecoverable, so discard it.
  it('discards the entry when a handler declines it', () => {
    register(ACTION.type, () => false);
    pushHistory(ACTION);

    undo();

    assert.equal(getUndoCount(), 0, 'unrecoverable entry must not be retained');
    assert.equal(getRedoCount(), 0, 'declined entry must not become redoable');
  });

  it('does not let a declined entry block undo of entries beneath it', () => {
    register('good', () => true);
    register('bad', () => false);
    pushHistory({ type: 'good', payload: {}, description: { id: 'good' } });
    pushHistory({ type: 'bad', payload: {}, description: { id: 'bad' } }); // now on top

    undo(); // pops 'bad' → declined → discarded, not pushed back
    assert.equal(getUndoCount(), 1, 'the good entry is still reachable');

    undo(); // pops 'good' → applied
    assert.equal(getUndoCount(), 0);
    assert.equal(getRedoCount(), 1);
  });

  it('discards a redo entry when its handler declines', () => {
    let accepts = true;
    register(ACTION.type, () => accepts);
    pushHistory(ACTION);
    undo(); // applied → sits on redo stack
    assert.equal(getRedoCount(), 1);

    accepts = false;
    redo(); // declined → discarded

    assert.equal(getRedoCount(), 0);
    assert.equal(getUndoCount(), 0);
  });

  it('reports pushes and applied undos and redos as changes, and nothing that did not apply', () => {
    let accepts = true;
    register(ACTION.type, () => accepts);
    const changes: HistoryChange[] = [];
    const unsubscribe = subscribeHistoryChanges((change) => changes.push(change));
    cleanups.push(() => { unsubscribe(); });

    pushHistory(ACTION);
    undo();
    redo();
    accepts = false;
    undo(); // declined
    undo(); // empty
    clearHistory();

    assert.deepEqual(changes, [
      { kind: 'push', actionType: ACTION.type },
      { kind: 'undo', actionType: ACTION.type },
      { kind: 'redo', actionType: ACTION.type },
    ]);
  });

  it('discards the oldest entries past the byte budget through onDiscard, keeping one', () => {
    const discarded: number[] = [];
    const history = createTypedHistory<{ 'test:budget': number }>(
      { 'test:budget': { id: 'test:budget' } },
      { onDiscard: (_type, payload) => discarded.push(payload) },
    );
    // Over either budget on its own, so the store keeps only the newest entry.
    const bytes = MAX_HISTORY_BYTES_DESKTOP / 2 + 1;

    history.push({ type: 'test:budget', payload: 1 }, { bytes });
    history.push({ type: 'test:budget', payload: 2 }, { bytes });
    history.push({ type: 'test:budget', payload: 3 }, { bytes });

    assert.deepEqual(discarded, [1, 2]);
    assert.equal(getUndoCount(), 1);
  });

  it('discards the redo entries a push clears', () => {
    register(ACTION.type, () => true);
    const discarded: unknown[] = [];
    cleanups.push(registerHistoryDiscard(ACTION.type, (action) => discarded.push(action.payload)));
    pushHistory({ ...ACTION, payload: { value: 1 } });
    pushHistory({ ...ACTION, payload: { value: 2 } });
    undo();
    undo();

    pushHistory({ ...ACTION, payload: { value: 3 } });

    assert.deepEqual(
      discarded.map((p) => (p as { value: number }).value).sort(),
      [1, 2],
    );
    assert.equal(getRedoCount(), 0);
    assert.equal(getUndoCount(), 1);
  });

  it('discardHistoryEntries removes matching entries from both stacks', () => {
    register(ACTION.type, () => true);
    const discarded: unknown[] = [];
    cleanups.push(registerHistoryDiscard(ACTION.type, (action) => discarded.push(action.payload)));
    pushHistory({ ...ACTION, payload: { value: 1, drop: true } });
    pushHistory({ ...ACTION, payload: { value: 2, drop: false } });
    pushHistory({ ...ACTION, payload: { value: 3, drop: true } });
    undo();

    const count = discardHistoryEntries((action) => (action.payload as { drop: boolean }).drop);

    assert.equal(count, 2);
    assert.equal(getUndoCount(), 1);
    assert.equal(getRedoCount(), 0);
    assert.deepEqual(discarded.map((p) => (p as { value: number }).value).sort(), [1, 3]);
  });

  it('a suppressed push neither lands nor survives undo', () => {
    const applied: number[] = [];
    register(ACTION.type, (action) => {
      applied.push((action.payload as { value: number }).value);
    });
    const discarded: unknown[] = [];
    cleanups.push(registerHistoryDiscard(ACTION.type, (action) => discarded.push(action.payload)));
    pushHistory({ ...ACTION, payload: { value: 1 } });

    const release = suppressHistoryPushes();
    pushHistory({ ...ACTION, payload: { value: 2 } });
    release();

    assert.equal(getUndoCount(), 1);
    assert.deepEqual(discarded, [{ value: 2 }]);
    undo();
    undo();
    assert.deepEqual(applied, [1]);
    assert.equal(getRedoCount(), 1);
  });
});
