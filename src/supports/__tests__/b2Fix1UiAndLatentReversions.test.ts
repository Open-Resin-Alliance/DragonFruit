import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';

import { setModelNodeGeometries } from '@/supports/autoSupport/meshStore';
import { resolveLeafPlacementMeshHit } from '@/supports/SupportTypes/Leaf/leafFanningRaycast';

const OVERHANG_OVERLAY_URL = new URL('../../components/scene/IslandOverhangOverlay.tsx', import.meta.url);
const PAGE_URL = new URL('../../app/page.tsx', import.meta.url);
const SCENE_CANVAS_URL = new URL('../../components/scene/SceneCanvas/SceneCanvas.tsx', import.meta.url);
const STRESS_PANEL_URL = new URL('../../components/controls/autoSupport/SupportStressPanel.tsx', import.meta.url);
const AUTO_SUPPORT_PANEL_URL = new URL('../../components/controls/AutoSupportPanel.tsx', import.meta.url);
const RAFT_PROXY_URL = new URL('../RaftProxyMeshLayer.tsx', import.meta.url);
const LINE_RAFT_URL = new URL('../Rafts/Crenelated/rendering/LineRaftRenderer.tsx', import.meta.url);
const RAFT_RENDERER_URL = new URL('../Rafts/Crenelated/rendering/RaftRenderer.tsx', import.meta.url);

test('B2-Fix1: resolveLeafPlacementMeshHit resolves interior cavity via modelCavityGeometryOf', () => {
  const outerGeo = new THREE.BoxGeometry(20, 20, 20);
  const cavityGeo = new THREE.BoxGeometry(10, 10, 10);
  const outerMesh = new THREE.Mesh(outerGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  outerMesh.userData = { modelId: 'hollow-model-1' };
  outerMesh.updateMatrixWorld(true);

  setModelNodeGeometries(outerMesh, { raycast: outerGeo, cavity: cavityGeo });

  try {
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0, 0, 30),
      new THREE.Vector3(0, 0, -1),
    );
    const hit = resolveLeafPlacementMeshHit(raycaster, [outerMesh], {
      placementSurface: 'interior',
    });

    assert.ok(hit, 'expected an interior cavity hit');
    assert.equal(hit.object.userData?.supportPlacementSurface, 'interior');
    // Outer face is at z = +10 (distance 20); cavity face is at z = +5 (distance 25).
    assert.ok(
      Math.abs(hit.point.z - 5) < 1e-3,
      `expected hit on cavity wall at z=5, got z=${hit.point.z}`,
    );
  } finally {
    setModelNodeGeometries(outerMesh, null);
    outerGeo.dispose();
    cavityGeo.dispose();
    (outerMesh.material as THREE.Material).dispose();
  }
});

test('B2-Fix1: IslandOverhangOverlay guards out-of-range triangleIds and vertex indices', () => {
  const source = fs.readFileSync(OVERHANG_OVERLAY_URL, 'utf8');
  assert.match(
    source,
    /const\s+renderedTriCount\s*=\s*index\s*\?\s*Math\.floor\(index\.count\s*\/\s*3\)\s*:\s*Math\.floor\(pos\.count\s*\/\s*3\)/,
    'IslandOverhangOverlay must compute renderedTriCount',
  );
  assert.match(
    source,
    /if\s*\(\s*!Number\.isInteger\(ti\)\s*\|\|\s*ti\s*<\s*0\s*\|\|\s*ti\s*>=\s*renderedTriCount\s*\)\s*continue/,
    'appendRegion must skip out-of-range triangle IDs',
  );
  assert.match(
    source,
    /i0\s*<\s*0\s*\|\|\s*i1\s*<\s*0\s*\|\|\s*i2\s*<\s*0\s*\|\|\s*i0\s*>=\s*pos\.count\s*\|\|\s*i1\s*>=\s*pos\.count\s*\|\|\s*i2\s*>=\s*pos\.count/,
    'appendRegion must guard vertex indices against pos.count',
  );
});

test('B2-Fix1: page.tsx right-click deadzone immunity, Islands stress suppression, and autoScan gating', () => {
  const pageSrc = fs.readFileSync(PAGE_URL, 'utf8');
  assert.match(
    pageSrc,
    /const\s+onOrbitChange\s*=\s*\(\)\s*=>\s*\{[\s\S]*?if\s*\(\s*rightClickGestureRef\.current\s*&&\s*!rightClickGestureRef\.current\.moved\s*\)\s*return;[\s\S]*?markSuppressed\(300\)/,
    'onOrbitChange must ignore orbit jitter while right-click is within <= 6px deadzone',
  );
  assert.match(
    pageSrc,
    /if\s*\(\s*nextMode\s*===\s*'islands'\s*\)\s*\{[\s\S]*?setStressOverlayEnabled\(false\)/,
    'switching to Islands rail mode must clear stressOverlayEnabled',
  );
  assert.match(
    pageSrc,
    /suppressStressOverlay=\{supportRailMode\s*===\s*'islands'\}/,
    'page.tsx must pass suppressStressOverlay={supportRailMode === "islands"} to SceneCanvas',
  );
  assert.match(
    pageSrc,
    /autoScan:\s*scene\.mode\s*===\s*'support'\s*\|\|\s*scene\.mode\s*===\s*'analysis'/,
    'page.tsx must gate useIslands autoScan to support/analysis modes',
  );

  const canvasSrc = fs.readFileSync(SCENE_CANVAS_URL, 'utf8');
  assert.match(
    canvasSrc,
    /suppressStressOverlay\s*=\s*false/,
    'SceneCanvas must accept suppressStressOverlay prop defaulting to false',
  );
  assert.match(
    canvasSrc,
    /const\s+stressOverlayActive\s*=\s*mode\s*===\s*'support'[\s\S]*?!suppressStressOverlay[\s\S]*?frameStressSnap\.overlayEnabled/,
    'SceneCanvas stressOverlayActive must honor !suppressStressOverlay',
  );
});

test('B2-Fix1: latent -b2 reversions restored (SupportStressPanel, AutoSupportPanel, Raft renderers)', () => {
  const stressSrc = fs.readFileSync(STRESS_PANEL_URL, 'utf8');
  assert.match(stressSrc, /recomputeOn\(\s*poseKey\s*,\s*\(\)\s*=>\s*computeMeshMinZMm\(modelMesh\)\s*\)/);
  assert.match(stressSrc, /const\s+timer\s*=\s*window\.setTimeout\(\(\)\s*=>\s*\{\s*void\s+runAnalysis\(\);\s*\},\s*0\);/);
  assert.equal(
    stressSrc.includes('react-hooks/set-state-in-effect'),
    false,
    'SupportStressPanel must not rely on react-hooks/set-state-in-effect disables',
  );

  const autoSupportSrc = fs.readFileSync(AUTO_SUPPORT_PANEL_URL, 'utf8');
  assert.match(autoSupportSrc, /function\s+prepareReplaceSupportsSafe\(/);

  const raftProxySrc = fs.readFileSync(RAFT_PROXY_URL, 'utf8');
  assert.match(raftProxySrc, /recomputeOn\(\s*raftRevision\s*,/);

  const lineRaftSrc = fs.readFileSync(LINE_RAFT_URL, 'utf8');
  assert.match(lineRaftSrc, /recomputeOn\(\s*raftRevision\s*,/);

  const raftSrc = fs.readFileSync(RAFT_RENDERER_URL, 'utf8');
  assert.match(raftSrc, /recomputeOn\(\s*raftRevision\s*,/);
});
