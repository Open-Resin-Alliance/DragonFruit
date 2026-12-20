import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RAFT_SETTINGS } from '../RaftDefaults';
import {
  getRaftSettings,
  seedRaftStateSnapshot,
  updateRaftSettings,
} from '../RaftState';

function reset(): void {
  seedRaftStateSnapshot({ global: DEFAULT_RAFT_SETTINGS, perModel: {} });
}

test('a line base never keeps a wall', () => {
  reset();
  updateRaftSettings({ bottomMode: 'line' });
  assert.equal(getRaftSettings().wallEnabled, false);
});

test('the mode round-trip restores a wall that was on', () => {
  reset();
  assert.equal(getRaftSettings().wallEnabled, true);

  updateRaftSettings({ bottomMode: 'line' });
  updateRaftSettings({ bottomMode: 'solid' });

  assert.equal(getRaftSettings().wallEnabled, true);
});

test('the mode round-trip keeps a wall the user turned off', () => {
  reset();
  updateRaftSettings({ wallEnabled: false });

  updateRaftSettings({ bottomMode: 'line' });
  updateRaftSettings({ bottomMode: 'solid' });

  assert.equal(getRaftSettings().wallEnabled, false);
});

