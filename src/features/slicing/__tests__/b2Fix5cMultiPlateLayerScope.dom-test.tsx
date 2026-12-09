import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useEffect, useState } from 'react';
import * as THREE from 'three';
import { ModelStatsCard } from '@/components/controls/ModelStatsCard';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { getSceneClip, setSceneClip } from '@/features/slicing/sceneClipStore';
import {
  computePlateFallbackZRange,
  resolveEffectiveSlicingPlateId,
  useSlicingManager,
} from '@/features/slicing/useSlicingManager';
import { modelsWorldMaxZ, modelsWorldMinZ, modelWorldHeightMm } from '@/utils/modelBounds';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

function makeBoxModel(
  id: string,
  name: string,
  size: { x: number; y: number; z: number },
  position: { x: number; y: number; z: number },
): LoadedModel {
  const geometry = new THREE.BoxGeometry(size.x, size.y, size.z);
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox!.clone();
  const center = bbox.getCenter(new THREE.Vector3());
  return {
    id,
    name,
    fileUrl: '',
    fileSizeBytes: 2048,
    geometry: {
      geometry,
      bbox,
      center,
      size: bbox.getSize(new THREE.Vector3()),
      flatteningPlanes: [],
    },
    transform: {
      position: new THREE.Vector3(position.x, position.y, position.z),
      rotation: new THREE.Euler(0, 0, 0),
      scale: new THREE.Vector3(1, 1, 1),
    },
    visible: true,
    color: '#a3a3a3',
    polygonCount: 12,
  };
}

test('resolveEffectiveSlicingPlateId follows active model onto secondary plate and falls back on empty plate activation', () => {
  const models = [
    { id: 'm1', plate: 'plate-1' },
    { id: 'm2', plate: 'plate-2' },
  ];
  const resolveModelPlateId = (m: { id: string; plate: string }) => m.plate;

  // Selecting m2 on plate-2 while activePlateId is still plate-1 must scope slicing to plate-2.
  assert.equal(
    resolveEffectiveSlicingPlateId({
      models,
      activeModelId: 'm2',
      activePlateId: 'plate-1',
      resolveModelPlateId,
    }),
    'plate-2',
  );

  // Activating empty plate-3 clears activeModelId -> scopes slicing to plate-3.
  assert.equal(
    resolveEffectiveSlicingPlateId({
      models,
      activeModelId: null,
      activePlateId: 'plate-3',
      resolveModelPlateId,
    }),
    'plate-3',
  );
});

test('computePlateFallbackZRange and modelsWorldMinZ isolate lifted secondary plate from Plate 0 bounds and supports', () => {
  const plate1Model = makeBoxModel('p1', 'Plate1Cube', { x: 10, y: 10, z: 10 }, { x: 0, y: 0, z: 5 });
  // Lifted 6 mm off Plate 2 (z spans 6..46 -> 40 mm height) with no supports/raft on Plate 2.
  const plate2Model = makeBoxModel('p2', 'Plate2Tall', { x: 12, y: 12, z: 40 }, { x: 260, y: 0, z: 26 });

  assert.ok(Math.abs(modelsWorldMinZ([plate1Model]) - 0) < 1e-6);
  assert.ok(Math.abs(modelsWorldMinZ([plate2Model]) - 6) < 1e-6);
  assert.ok(Math.abs(modelsWorldMaxZ([plate2Model]) - 46) < 1e-6);
  assert.ok(Math.abs(modelWorldHeightMm(plate2Model) - 40) < 1e-6);

  const plate2RangeUnsupported = computePlateFallbackZRange({
    modelCount: 1,
    hasPlateSupportOrRaftGeometry: false,
    modelsMinZ: modelsWorldMinZ([plate2Model]),
    modelsMaxZ: modelsWorldMaxZ([plate2Model]),
  });
  assert.deepEqual(plate2RangeUnsupported, { min: 6, max: 46 });

  const plate2RangeSupported = computePlateFallbackZRange({
    modelCount: 1,
    hasPlateSupportOrRaftGeometry: true,
    modelsMinZ: modelsWorldMinZ([plate2Model]),
    modelsMaxZ: modelsWorldMaxZ([plate2Model]),
  });
  assert.deepEqual(plate2RangeSupported, { min: 0, max: 46 });

  const emptyPlate3Range = computePlateFallbackZRange({
    modelCount: 0,
    hasPlateSupportOrRaftGeometry: false,
    modelsMinZ: modelsWorldMinZ([]),
    modelsMaxZ: modelsWorldMaxZ([]),
  });
  assert.deepEqual(emptyPlate3Range, { min: 0, max: 0 });
});

test('useSlicingManager resets lowerLayerIndex and pins top slider to new plate numLayers on scopePlateId switch', async () => {
  setSceneClip(null, null);
  type SlicingApi = ReturnType<typeof useSlicingManager>;
  type ProbeState = {
    hasGeometry: boolean;
    zRange: { min: number; max: number };
    layerHeightMm: number;
    scopePlateId: string;
  };
  const ref: {
    api: SlicingApi | null;
    setProps: ((next: ProbeState) => void) | null;
  } = { api: null, setProps: null };

  function Probe({ initial }: { initial: ProbeState }) {
    const [propsState, setPropsState] = useState<ProbeState>(initial);
    const api = useSlicingManager(propsState);
    useEffect(() => {
      ref.api = api;
      ref.setProps = setPropsState;
    }, [api]);
    return null;
  }

  // Start on Plate 1 (20 mm @ 0.05 mm = 400 layers), then scrub halfway (50..180).
  const tree = await renderWithProviders(
    <Probe initial={{ hasGeometry: true, zRange: { min: 0, max: 20 }, layerHeightMm: 0.05, scopePlateId: 'plate-1' }} />,
  );
  try {
    await settle(20);
    assert.equal(ref.api?.numLayers, 400);
    assert.equal(ref.api?.layerIndex, 400);

    await act(async () => {
      ref.api?.setLowerLayerIndex(50);
      ref.api?.setLayerIndex(180);
    });
    await settle(20);
    assert.equal(ref.api?.lowerLayerIndex, 50);
    assert.equal(ref.api?.layerIndex, 180);
    assert.notEqual(getSceneClip().upper, null);

    // Switch to Plate 2 (40 mm @ 0.05 mm = 800 layers): slider must follow Plate 2 at full unclipped 0..800.
    await act(async () => {
      ref.setProps?.({ hasGeometry: true, zRange: { min: 0, max: 40 }, layerHeightMm: 0.05, scopePlateId: 'plate-2' });
    });
    await settle(20);
    assert.equal(ref.api?.numLayers, 800);
    assert.equal(ref.api?.lowerLayerIndex, 0);
    assert.equal(ref.api?.layerIndex, 800);
    assert.deepEqual(getSceneClip(), { lower: null, upper: null });

    // Switch to empty Plate 3: 0 layers and cleared clip planes.
    await act(async () => {
      ref.setProps?.({ hasGeometry: false, zRange: { min: 0, max: 0 }, layerHeightMm: 0.05, scopePlateId: 'plate-3' });
    });
    await settle(20);
    assert.equal(ref.api?.numLayers, 0);
    assert.equal(ref.api?.lowerLayerIndex, 0);
    assert.equal(ref.api?.layerIndex, 0);
    assert.deepEqual(getSceneClip(), { lower: null, upper: null });

    // Select model back on Plate 2 from empty Plate 3: initializes straight to 800 layers.
    await act(async () => {
      ref.setProps?.({ hasGeometry: true, zRange: { min: 0, max: 40 }, layerHeightMm: 0.05, scopePlateId: 'plate-2' });
    });
    await settle(20);
    assert.equal(ref.api?.numLayers, 800);
    assert.equal(ref.api?.lowerLayerIndex, 0);
    assert.equal(ref.api?.layerIndex, 800);
  } finally {
    await tree.unmount();
    setSceneClip(null, null);
  }
});

test('ModelStatsCard back face displays selected model own Z-span instead of Plate 0 slicing heightMm', async () => {
  const plate1Short = makeBoxModel('p1', 'ShortCube.stl', { x: 10, y: 10, z: 10 }, { x: 0, y: 0, z: 5 });
  const plate2Tall = makeBoxModel('p2', 'TallStatue.stl', { x: 15, y: 15, z: 37.5 }, { x: 260, y: 0, z: 24 });

  const tree = await renderWithProviders(
    <ModelStatsCard
      model={plate2Tall}
      models={[plate1Short, plate2Tall]}
      selectedModelIds={['p2']}
      inBoundsModelIds={['p1', 'p2']}
      numLayers={200}
      heightMm={10}
      estimatedLayerCountLabelOverride="750"
    />,
  );
  try {
    await settle(20);
    const text = tree.container.textContent ?? '';
    assert.ok(
      text.includes('37.50') || text.includes('37,50'),
      `expected selected model height 37.50 mm on back face, got: ${text}`,
    );
  } finally {
    await tree.unmount();
  }
});
