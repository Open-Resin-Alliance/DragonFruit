import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clearList, keepIfShallowEqual, replaceList } from '../stateUpdaters';

describe('clearList', () => {
  it('keeps an empty list as it is', () => {
    const empty: number[] = [];
    assert.equal(clearList(empty), empty);
  });

  it('empties a non-empty list', () => {
    assert.deepEqual(clearList([1, 2]), []);
  });
});

describe('replaceList', () => {
  it('keeps the previous list when both are empty', () => {
    const previous: number[] = [];
    assert.equal(replaceList(previous, []), previous);
  });

  it('takes the next list otherwise', () => {
    const next = [3];
    assert.equal(replaceList([], next), next);
    const empty: number[] = [];
    assert.equal(replaceList([1], empty), empty);
  });
});

describe('keepIfShallowEqual', () => {
  it('keeps the previous object when every field matches', () => {
    const previous = { a: 1, b: 'x' };
    assert.equal(keepIfShallowEqual(previous, { a: 1, b: 'x' }), previous);
  });

  it('takes the next object when a field differs', () => {
    const next = { a: 2, b: 'x' };
    assert.equal(keepIfShallowEqual({ a: 1, b: 'x' }, next), next);
  });

  it('takes the next object when the keys differ, even if a missing one is undefined', () => {
    const next: { a: number; b?: string } = { a: 1 };
    assert.equal(keepIfShallowEqual({ a: 1, b: undefined }, next), next);
  });
});
