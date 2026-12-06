import assert from 'node:assert/strict';
import test from 'node:test';
import { setExperimentEnabled } from '@/features/experiments/experimentsRegistry';
import { isMeshShaderAvailable, perLayerSettingsRanges, PER_LAYER_SETTINGS_EXPERIMENT_ID } from '../perLayerSettingsExperiment';
import type { LayerSettingsRange } from '../layerSettingsRanges';

const ranges: LayerSettingsRange[] = [{ id: 'a', startLayer: 1, endLayer: 4, settings: { exposureSec: 3 } }];

test('per-layer settings stay off until the experiment is enabled', () => {
  try {
    assert.deepEqual(perLayerSettingsRanges(ranges), []);
    assert.equal(isMeshShaderAvailable('profile'), false);
    assert.equal(isMeshShaderAvailable('soft_clay'), true);

    setExperimentEnabled(PER_LAYER_SETTINGS_EXPERIMENT_ID, true);
    assert.equal(perLayerSettingsRanges(ranges), ranges);
    assert.equal(isMeshShaderAvailable('profile'), true);
  } finally {
    setExperimentEnabled(PER_LAYER_SETTINGS_EXPERIMENT_ID, false);
  }
});
