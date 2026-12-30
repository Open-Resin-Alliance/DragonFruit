import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  DEFAULT_MESH_APPEARANCE,
  getMeshAppearanceSnapshot,
  MESH_APPEARANCE_STORAGE_KEY,
  normalizeMeshAppearance,
  saveMeshAppearance,
} from './meshAppearancePreferences';

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
let raw: string | null = null;

beforeEach(() => {
  raw = null;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => (key === MESH_APPEARANCE_STORAGE_KEY ? raw : null),
        setItem: (key: string, value: string) => {
          assert.equal(key, MESH_APPEARANCE_STORAGE_KEY);
          raw = value;
        },
      },
      dispatchEvent: () => true,
    },
  });
});

afterEach(() => {
  if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

describe('mesh appearance preferences', () => {
  it('falls back to defaults for an absent record', () => {
    assert.deepEqual(getMeshAppearanceSnapshot(), DEFAULT_MESH_APPEARANCE);
  });

  it('keeps the fields a partial record carries and defaults the rest', () => {
    const settings = normalizeMeshAppearance({ xrayOpacity: 0.5, matcapVariant: 'warm' });
    assert.equal(settings.xrayOpacity, 0.5);
    assert.equal(settings.matcapVariant, 'warm');
    assert.equal(settings.ambientIntensity, DEFAULT_MESH_APPEARANCE.ambientIntensity);
    assert.equal(settings.shaderType, DEFAULT_MESH_APPEARANCE.shaderType);
  });

  it('replaces a corrupt field without losing its neighbours', () => {
    const settings = normalizeMeshAppearance({
      ambientIntensity: Number.NaN,
      materialRoughness: 0.9,
      meshColor: 'not-a-colour',
      matcapVariant: 'chartreuse' as never,
      flatUseVertexColors: 'yes' as never,
      shaderType: 'no_such_shader' as never,
    });
    assert.equal(settings.ambientIntensity, DEFAULT_MESH_APPEARANCE.ambientIntensity);
    assert.equal(settings.meshColor, DEFAULT_MESH_APPEARANCE.meshColor);
    assert.equal(settings.matcapVariant, DEFAULT_MESH_APPEARANCE.matcapVariant);
    assert.equal(settings.flatUseVertexColors, DEFAULT_MESH_APPEARANCE.flatUseVertexColors);
    assert.equal(settings.shaderType, DEFAULT_MESH_APPEARANCE.shaderType);
    assert.equal(settings.materialRoughness, 0.9);
  });

  it('clamps an out-of-range value to its own bounds', () => {
    const settings = normalizeMeshAppearance({
      xrayOpacity: 99,
      heatmapMaxAngle: -10,
      materialRoughness: 7,
      wireframeThicknessPx: 0,
    });
    assert.equal(settings.xrayOpacity, 0.85);
    assert.equal(settings.heatmapMaxAngle, 0);
    assert.equal(settings.materialRoughness, 1);
    assert.equal(settings.wireframeThicknessPx, 0.5);
  });

  it('takes the heatmap colours only as a full set of five', () => {
    assert.deepEqual(
      normalizeMeshAppearance({ heatmapColors: ['#000000', '#111111'] }).heatmapColors,
      DEFAULT_MESH_APPEARANCE.heatmapColors,
    );
    const five = ['#000000', '#111111', '#222222', '#333333', '#444444'];
    assert.deepEqual(normalizeMeshAppearance({ heatmapColors: five }).heatmapColors, five);
  });

  it('reads configuredShaderType from shaderType on a record written before the split', () => {
    const settings = normalizeMeshAppearance({ shaderType: 'xray' });
    assert.equal(settings.configuredShaderType, 'xray');
  });

  it('leaves configuredShaderType alone once the record carries it', () => {
    const settings = normalizeMeshAppearance({ shaderType: 'xray', configuredShaderType: 'wireframe' });
    assert.equal(settings.shaderType, 'xray');
    assert.equal(settings.configuredShaderType, 'wireframe');
  });

  it('merges a save over the stored record and reads it back', () => {
    saveMeshAppearance({ xrayOpacity: 0.4 });
    saveMeshAppearance({ materialRoughness: 0.2 });
    const settings = getMeshAppearanceSnapshot();
    assert.equal(settings.xrayOpacity, 0.4);
    assert.equal(settings.materialRoughness, 0.2);
  });

  it('survives a corrupt stored record', () => {
    raw = '{not json';
    assert.deepEqual(getMeshAppearanceSnapshot(), DEFAULT_MESH_APPEARANCE);
  });
});
