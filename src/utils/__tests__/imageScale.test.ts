import assert from 'node:assert/strict';
import test from 'node:test';
import { compactImageDataUrl, PROFILE_IMAGE_DATA_URL_BUDGET } from '@/utils/imageScale';

test('an image within the budget is kept byte for byte', async () => {
  const src = `data:image/png;base64,${'A'.repeat(64)}`;
  assert.equal(await compactImageDataUrl(src), src);
});

test('an image that cannot be decoded without a DOM is kept as it is', async () => {
  const src = `data:image/png;base64,${'A'.repeat(PROFILE_IMAGE_DATA_URL_BUDGET + 1)}`;
  assert.equal(typeof document, 'undefined');
  assert.equal(await compactImageDataUrl(src), src);
});
