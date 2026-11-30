import assert from 'node:assert/strict';
import test from 'node:test';

import {
  collectSupportProxyExcludeModelIds,
  collectSupportWorldExcludeModelIds,
} from '../supportWorldExcludeIds';

const models = [
  { id: 'hidden', visible: false },
  { id: 'shown', visible: true },
];

test('a hidden model is excluded from the world support layer', () => {
  const ids = collectSupportWorldExcludeModelIds({ models });
  assert.ok(ids.includes('hidden'));
  assert.equal(ids.includes('shown'), false);
});

test('a hidden model stays excluded when another model is selected', () => {
  // Prepare / Select parents the active model's supports on the model group
  // and draws every other model's supports in world space. That switch must
  // not bring a hidden model's supports back.
  const ids = collectSupportProxyExcludeModelIds({
    hiddenModelIds: ['hidden'],
    activeModelId: 'shown',
  });
  assert.ok(ids.includes('hidden'));
  assert.ok(ids.includes('shown'));
});

test('visible models stay in the world layer when nothing is selected', () => {
  const ids = collectSupportWorldExcludeModelIds({ models });
  assert.deepEqual(ids, ['hidden']);
});

test('preview and duplicate-source models are excluded once each', () => {
  const ids = collectSupportWorldExcludeModelIds({
    models: [
      { id: 'a', visible: true },
      { id: 'b', visible: true },
      { id: 'c', visible: true },
    ],
    multiGizmoSupportPreviewIds: ['a', 'a'],
    arrangeSupportPreviewModelIds: ['b'],
    renderDuplicateSourceSupportGhostPreview: true,
    duplicateSourceSupportPreviewModelId: 'c',
  });
  assert.deepEqual(ids.sort(), ['a', 'b', 'c']);
});
