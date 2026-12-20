import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addPrinterProfile,
  getProfileStoreSnapshot,
  updatePrinterProfile,
} from '@/features/profiles/profileStore';
import { installFakeWindow } from '@/utils/__tests__/helpers/fakeWindow';

const STORAGE_KEY = 'dragonfruit-profiles-v1';
const BACKUP_KEY = 'dragonfruit-profiles-v1-backup';
const QUOTA = 5_000_000;

function createQuotaStorage(quota: number) {
  const entries = new Map<string, string>();

  const count = (...skipKeys: string[]) => {
    let total = 0;
    for (const [key, value] of entries) {
      if (skipKeys.includes(key)) continue;
      total += key.length + value.length;
    }
    return total;
  };

  return {
    entries,
    storage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (count(key) + key.length + value.length > quota) {
          throw new DOMException(`Setting the value of '${key}' exceeded the quota.`, 'QuotaExceededError');
        }
        entries.set(key, value);
      },
      removeItem: (key: string) => {
        entries.delete(key);
      },
    },
  };
}

function persistedImageLength(entries: Map<string, string>, printerId: string): number {
  const serialized = entries.get(STORAGE_KEY);
  assert.ok(serialized, 'the profile state is stored');

  const envelope: unknown = JSON.parse(serialized);
  if (!envelope || typeof envelope !== 'object' || !('state' in envelope)) return 0;
  const state = envelope.state;
  if (!state || typeof state !== 'object' || !('printerProfiles' in state)) return 0;
  const profiles = state.printerProfiles;
  if (!Array.isArray(profiles)) return 0;

  for (const profile of profiles as unknown[]) {
    if (!profile || typeof profile !== 'object' || !('id' in profile) || profile.id !== printerId) continue;
    return 'imageDataUrl' in profile && typeof profile.imageDataUrl === 'string'
      ? profile.imageDataUrl.length
      : 0;
  }
  return 0;
}

test('a full quota keeps the profile state and drops the redundant copy', (t) => {
  const { entries, storage } = createQuotaStorage(QUOTA);
  const restoreWindow = installFakeWindow({
    localStorage: storage,
    sessionStorage: storage,
    dispatchEvent: () => true,
  });
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args);
  });
  t.after(restoreWindow);

  const printerId = addPrinterProfile({ name: 'Quota test printer' });
  assert.ok(entries.has(STORAGE_KEY), 'the state persists');
  assert.ok(entries.has(BACKUP_KEY), 'a state that fits is mirrored');

  const imageDataUrl = (fill: string, length: number) => `data:image/png;base64,${fill.repeat(length)}`;

  updatePrinterProfile(printerId, { imageDataUrl: imageDataUrl('A', 2_900_000) });
  assert.ok(persistedImageLength(entries, printerId) > 2_900_000, 'the state still persists on its own');
  assert.equal(entries.has(BACKUP_KEY), false, 'the copy that no longer fits is removed, not kept stale');
  assert.deepEqual(logged, [], 'a state that fits differently is not an error');

  const oversized = imageDataUrl('B', 5_200_000);
  updatePrinterProfile(printerId, { imageDataUrl: oversized });
  assert.equal(logged.length, 1, 'a state that cannot fit at all is reported');
  assert.ok(persistedImageLength(entries, printerId) > 2_900_000, 'the last state that fit is left in place');
  assert.equal(
    getProfileStoreSnapshot().printerProfiles.find((profile) => profile.id === printerId)?.imageDataUrl,
    oversized,
    'the session keeps the state it could not write',
  );

  updatePrinterProfile(printerId, { imageDataUrl: undefined });
  assert.equal(persistedImageLength(entries, printerId), 0, 'a smaller state persists again');
  assert.ok(entries.has(BACKUP_KEY), 'the copy returns once it fits');
});

test('a stale copy is freed when the state outgrows it', (t) => {
  const { entries, storage } = createQuotaStorage(4_000_000);
  const restoreWindow = installFakeWindow({
    localStorage: storage,
    sessionStorage: storage,
    dispatchEvent: () => true,
  });
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args);
  });
  t.after(restoreWindow);

  const imageDataUrl = (fill: string, length: number) => `data:image/png;base64,${fill.repeat(length)}`;
  const printerId = addPrinterProfile({ name: 'Stale copy printer' });

  updatePrinterProfile(printerId, { imageDataUrl: imageDataUrl('C', 1_900_000) });
  assert.ok(entries.has(BACKUP_KEY), 'the copy still fits beside the state');

  updatePrinterProfile(printerId, { imageDataUrl: imageDataUrl('D', 2_200_000) });
  assert.equal(entries.has(BACKUP_KEY), false, 'the copy is freed so the state can be written');
  assert.ok(persistedImageLength(entries, printerId) > 2_200_000, 'the newer state replaced the older one');
  assert.deepEqual(logged, []);
});

