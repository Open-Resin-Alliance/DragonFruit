import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getSupportSingleObjectFocus,
  getSupportSingleObjectFocusServerSnapshot,
  resetSupportSingleObjectFocusForTest,
  resolveSupportBatchTargetModelIds,
  resolveSupportEntryFocus,
  resolveSupportFocusedModelId,
  setSupportSingleObjectFocus,
  shouldAutoDisableSupportFocusForSelection,
  subscribeSupportSingleObjectFocus,
  toggleSupportSingleObjectFocus,
} from '../supportFocusState';

const MODELS = [
  { id: 'a', visible: true },
  { id: 'b', visible: false },
  { id: 'c', visible: true },
];

test('support focus store toggles, subscribes, and resets', () => {
  resetSupportSingleObjectFocusForTest();
  assert.equal(getSupportSingleObjectFocus(), true);
  assert.equal(getSupportSingleObjectFocusServerSnapshot(), true);

  let calls = 0;
  const unsubscribe = subscribeSupportSingleObjectFocus(() => {
    calls++;
  });
  setSupportSingleObjectFocus(true);
  assert.equal(calls, 0, 'setting the same value does not notify');
  setSupportSingleObjectFocus(false);
  assert.equal(calls, 1);
  assert.equal(getSupportSingleObjectFocus(), false);
  assert.equal(toggleSupportSingleObjectFocus(), true);
  assert.equal(calls, 2);
  unsubscribe();
  setSupportSingleObjectFocus(false);
  assert.equal(calls, 2, 'unsubscribed listeners do not fire');
  resetSupportSingleObjectFocusForTest();
  assert.equal(getSupportSingleObjectFocus(), true);
});

test('resolveSupportEntryFocus counts unique valid selected models', () => {
  const valid = new Set(['a', 'b']);
  assert.equal(resolveSupportEntryFocus([], valid), true);
  assert.equal(resolveSupportEntryFocus(['a'], valid), true);
  assert.equal(resolveSupportEntryFocus(['a', 'a'], valid), true);
  assert.equal(resolveSupportEntryFocus(['a', 'missing'], valid), true);
  assert.equal(resolveSupportEntryFocus(['a', 'b'], valid), false);
});

test('resolveSupportFocusedModelId prefers active, then visible selected, then visible', () => {
  assert.equal(resolveSupportFocusedModelId(MODELS, ['a', 'c'], 'a'), 'a');
  assert.equal(resolveSupportFocusedModelId(MODELS, [], 'a'), 'a');
  assert.equal(resolveSupportFocusedModelId(MODELS, ['b', 'c'], 'a'), 'c');
  assert.equal(resolveSupportFocusedModelId(MODELS, ['b'], null), 'b');
  assert.equal(resolveSupportFocusedModelId(MODELS, ['missing'], null), 'a');
  assert.equal(resolveSupportFocusedModelId([{ id: 'b', visible: false }], [], null), 'b');
  assert.equal(resolveSupportFocusedModelId([], [], null), null);
});

test('resolveSupportBatchTargetModelIds respects single-object focus', () => {
  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, ['a', 'c'], 'c', true), ['c']);
  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, ['b', 'c'], 'b', true), ['c']);
  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, [], null, true), ['a']);
  assert.deepEqual(resolveSupportBatchTargetModelIds([{ id: 'b', visible: false }], [], null, true), []);

  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, ['a', 'a', 'b', 'c'], 'c', false), ['a', 'c']);
  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, ['b'], 'c', false), ['c']);
  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, ['b'], 'b', false), []);
  assert.deepEqual(resolveSupportBatchTargetModelIds(MODELS, [], 'b', false), []);
});

test('shouldAutoDisableSupportFocusForSelection only disables multi-selection in Support mode', () => {
  assert.equal(shouldAutoDisableSupportFocusForSelection('support', 2), true);
  assert.equal(shouldAutoDisableSupportFocusForSelection('support', 1), false);
  assert.equal(shouldAutoDisableSupportFocusForSelection('prepare', 2), false);
});
