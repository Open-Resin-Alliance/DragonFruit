import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import * as THREE from 'three';

import {
  islandInstanceTier,
  syncIslandInstanceBuffers,
  type IslandInstanceBuffers,
} from '@/components/scene/islandInstanceBuffers';
import { FRAGMENT_SHADER, VERTEX_SHADER } from '@/components/scene/IslandInstancesOverlay';
import { OVERHANG_OVERLAY_RENDER_ORDER } from '@/components/scene/IslandOverhangOverlay';
import { SLENDER_PROTRUSION_RENDER_ORDER } from '@/components/scene/SlenderProtrusionOverlay';
import type { IslandInstances } from '@/volumeAnalysis/Islands/islandInstances';
import { CURSOR_RENDER_ORDER } from '../viewport/cursorPreviewHelpers';
import { PAINTER_OVERLAY_RENDER_ORDER } from '../viewport/PaintedOverlayMesh';

type Entry = {
  x: number;
  y: number;
  z: number;
  r: number;
  markerId: number;
  type: number;
};

type GeometryWithCap = THREE.InstancedBufferGeometry & { _maxInstanceCount?: number };

function makeInstances(entries: readonly Entry[]): IslandInstances {
  const centerRadius = new Float32Array(entries.length * 4);
  const meta = new Float32Array(entries.length * 2);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    centerRadius[i * 4] = e.x;
    centerRadius[i * 4 + 1] = e.y;
    centerRadius[i * 4 + 2] = e.z;
    centerRadius[i * 4 + 3] = e.r;
    meta[i * 2] = e.markerId;
    meta[i * 2 + 1] = e.type;
  }
  return { centerRadius, meta, count: entries.length, layerHeightMm: 0.05 };
}

function makeBatch(count: number, offsetId = 0): IslandInstances {
  const entries: Entry[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      x: i * 1.5,
      y: i * -0.5,
      z: 2 + i * 0.25,
      r: 0.1 + (i % 3) * 0.05,
      markerId: offsetId + i + 1,
      type: i < count - 2 ? 0 : i === count - 2 ? 1 : 2,
    });
  }
  return makeInstances(entries);
}

describe('V4.4.1-C2 island Z-order, instance buffers, and overlay renderOrder hierarchy', () => {
  it('clears stale _maxInstanceCount across place/remove cycles (10 -> 2 -> 10 -> 20) and zeroes on empty', () => {
    const geometry = new THREE.InstancedBufferGeometry() as GeometryWithCap;
    let buffers: IslandInstanceBuffers | null = null;

    // Initial scan: 10 instances (trailing Minima + Coincident pins at indices 8 and 9)
    buffers = syncIslandInstanceBuffers(geometry, buffers, makeBatch(10));
    assert.ok(buffers !== null);
    assert.equal(geometry.instanceCount, 10);
    assert.equal(geometry._maxInstanceCount, undefined);

    // Place supports: count drops 10 -> 2; simulate Three.js WebGLRenderer caching _maxInstanceCount = 2
    buffers = syncIslandInstanceBuffers(geometry, buffers, makeBatch(2));
    geometry._maxInstanceCount = 2;
    assert.equal(geometry.instanceCount, 2);

    // Remove supports: count rebounds 2 -> 10 within existing capacity (no realloc)
    buffers = syncIslandInstanceBuffers(geometry, buffers, makeBatch(10));
    assert.equal(geometry._maxInstanceCount, undefined, 'stale _maxInstanceCount cleared on rebound');
    assert.equal(geometry.instanceCount, 10);
    assert.equal(buffers!.meta[9 * 2 + 1], 2, 'trailing Coincident pin retained at index 9');

    // Grow beyond capacity (10 -> 20) after another cached cap
    geometry._maxInstanceCount = 2;
    buffers = syncIslandInstanceBuffers(geometry, buffers, makeBatch(20));
    assert.equal(geometry._maxInstanceCount, undefined, 'stale _maxInstanceCount cleared on buffer grow');
    assert.equal(geometry.instanceCount, 20);
    assert.ok(buffers!.capacity >= 20);

    // Clear all islands: count === 0 explicitly zeroes instanceCount and resets boundingSphere
    const retained = syncIslandInstanceBuffers(geometry, buffers, makeInstances([]));
    assert.equal(retained, buffers);
    assert.equal(geometry.instanceCount, 0);
    assert.equal(geometry.boundingSphere?.isEmpty(), true);

    geometry.dispose();
  });

  it('stably reorders scrambled types into Tier 0 (Voxel/Consolidated) -> Tier 1 (Minima) -> Tier 2 (Coincident)', () => {
    assert.equal(islandInstanceTier(0), 0);
    assert.equal(islandInstanceTier(3), 0);
    assert.equal(islandInstanceTier(8), 0);
    assert.equal(islandInstanceTier(11), 0);
    assert.equal(islandInstanceTier(1), 1);
    assert.equal(islandInstanceTier(9), 1);
    assert.equal(islandInstanceTier(2), 2);
    assert.equal(islandInstanceTier(10), 2);

    const scrambled: Entry[] = [
      { x: 10, y: 11, z: 12, r: 0.21, markerId: 101, type: 2 },  // Coincident
      { x: 20, y: 21, z: 22, r: 0.22, markerId: 102, type: 0 },  // Voxel
      { x: 30, y: 31, z: 32, r: 0.23, markerId: 103, type: 1 },  // Minima
      { x: 40, y: 41, z: 42, r: 0.24, markerId: 104, type: 3 },  // ConsolidatedVoxel
      { x: 50, y: 51, z: 52, r: 0.25, markerId: 105, type: 10 }, // CoincidentSuppressed (2 + 8)
      { x: 60, y: 61, z: 62, r: 0.26, markerId: 106, type: 9 },  // MinimaSuppressed (1 + 8)
    ];

    const geometry = new THREE.InstancedBufferGeometry();
    const buffers = syncIslandInstanceBuffers(geometry, null, makeInstances(scrambled));
    assert.ok(buffers !== null);
    assert.equal(geometry.instanceCount, scrambled.length);

    // Expected stable order: Voxel(102), ConsolidatedVoxel(104), Minima(103), MinimaSuppressed(106), Coincident(101), CoincidentSuppressed(105)
    const expectedOrder = [scrambled[1], scrambled[3], scrambled[2], scrambled[5], scrambled[0], scrambled[4]];
    for (let i = 0; i < expectedOrder.length; i++) {
      const exp = expectedOrder[i];
      assert.equal(buffers.meta[i * 2], exp.markerId, `slot ${i} markerId`);
      assert.equal(buffers.meta[i * 2 + 1], exp.type, `slot ${i} type`);
      assert.ok(Math.abs(buffers.centerRadius[i * 4] - exp.x) < 1e-5, `slot ${i} x`);
      assert.ok(Math.abs(buffers.centerRadius[i * 4 + 1] - exp.y) < 1e-5, `slot ${i} y`);
      assert.ok(Math.abs(buffers.centerRadius[i * 4 + 2] - exp.z) < 1e-5, `slot ${i} z`);
      assert.ok(Math.abs(buffers.centerRadius[i * 4 + 3] - exp.r) < 1e-5, `slot ${i} r`);
    }

    // Already-ordered pass preserves exact entries via fast path
    const orderedBuffers = syncIslandInstanceBuffers(geometry, buffers, makeInstances(expectedOrder));
    assert.ok(orderedBuffers !== null);
    for (let i = 0; i < expectedOrder.length; i++) {
      assert.equal(orderedBuffers.meta[i * 2], expectedOrder[i].markerId);
      assert.equal(orderedBuffers.meta[i * 2 + 1], expectedOrder[i].type);
    }

    geometry.dispose();
  });

  it('enforces strict renderOrder hierarchy and camera-plane billboarding / tiered bias for pins', () => {
    const ISLAND_OCCLUDED_ORDER = 999;
    const ISLAND_VISIBLE_ORDER = 1000;

    assert.equal(SLENDER_PROTRUSION_RENDER_ORDER, 994);
    assert.equal(OVERHANG_OVERLAY_RENDER_ORDER, 995);
    assert.deepEqual(PAINTER_OVERLAY_RENDER_ORDER, {
      overhangMask: 996,
      hoverPreview: 997,
      overhangPulse: 998,
      paintedRoiOpaque: 1001,
    });
    assert.equal(CURSOR_RENDER_ORDER.sphere, 10020);

    const orderedChain = [
      SLENDER_PROTRUSION_RENDER_ORDER,
      OVERHANG_OVERLAY_RENDER_ORDER,
      PAINTER_OVERLAY_RENDER_ORDER.overhangMask,
      PAINTER_OVERLAY_RENDER_ORDER.hoverPreview,
      PAINTER_OVERLAY_RENDER_ORDER.overhangPulse,
      ISLAND_OCCLUDED_ORDER,
      ISLAND_VISIBLE_ORDER,
      CURSOR_RENDER_ORDER.sphere,
    ];
    for (let i = 1; i < orderedChain.length; i++) {
      assert.ok(
        orderedChain[i - 1] < orderedChain[i],
        `expected renderOrder[${i - 1}]=${orderedChain[i - 1]} < renderOrder[${i}]=${orderedChain[i]}`,
      );
    }

    // Legacy SupportBlockerOverlay renders below IslandInstancesOverlay (999/1000)
    const blockerSrc = fs.readFileSync(
      new URL('../../support-blockers/SupportBlockerOverlay.tsx', import.meta.url),
      'utf8',
    );
    assert.match(blockerSrc, /renderOrder=\{996\}/);
    assert.equal(blockerSrc.includes('renderOrder={1002}'), false);

    // CandidateStagingOverlay outer wrapper group keeps groupOrder = 0 so cursor renders above staging
    const stagingSrc = fs.readFileSync(
      new URL('../viewport/CandidateStagingOverlay.tsx', import.meta.url),
      'utf8',
    );
    assert.match(stagingSrc, /<group\s+name="support-painter-candidate-staging-overlay"\s*>/);

    // Shader pin billboarding, tiered depth bias, and marker pin opacity floor
    assert.match(VERTEX_SHADER, /vec3\s+cameraUp\s*=\s*vec3\(\s*viewMatrix\[0\]\[1\]\s*,\s*viewMatrix\[1\]\[1\]\s*,\s*viewMatrix\[2\]\[1\]\s*\)\s*;/);
    assert.match(VERTEX_SHADER, /vec3\s+quadOffset\s*=\s*mix\(\s*planarOffset\s*,\s*billboardOffset\s*,\s*isMarkerPin\s*\)\s*;/);
    assert.match(VERTEX_SHADER, /float\s+totalBiasMm\s*=\s*uDepthBiasMm\s*\+\s*\(\s*0\.5\s*\*\s*isMinima\s*\+\s*isPin\s*\)\s*\*\s*uPinExtraBiasMm\s*;/);
    assert.match(FRAGMENT_SHADER, /mix\(\s*COLOR_MINIMA\s*,\s*vec3\(\s*0\.02\s*,\s*0\.08\s*,\s*0\.02\s*\)\s*,\s*haloMix\s*\)/);
    assert.match(FRAGMENT_SHADER, /float\s+effectiveOpacity\s*=\s*mix\(\s*uOpacity\s*,\s*max\(\s*uOpacity\s*,\s*0\.92\s*\)\s*,\s*isMarkerPin\s*\)\s*;/);
  });
});
