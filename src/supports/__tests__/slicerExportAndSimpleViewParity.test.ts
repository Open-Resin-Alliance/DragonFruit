import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';

import { buildSupportAndRaftWorldTriangles } from '@/features/slicing/rasterLayerZipExport';
import { buildScopedSupportGeometryGroup } from '@/features/export/logic/supportExportReconstruction';
import { getSnapshot, setSnapshot } from '@/supports/state';
import { createEmptySupportCollections, getSupportTypeDescriptor } from '@/supports/supportTypeRegistry';
import { DEFAULT_RAFT_SETTINGS } from '@/supports/Rafts/Crenelated/RaftDefaults';
import { getRaftStateSnapshot, seedRaftStateSnapshot } from '@/supports/Rafts/Crenelated/RaftState';
import { buildStumpData } from '@/supports/SupportTypes/Stump/stumpBuilder';
import { SupportGeometryGenerator } from '@/supports/exportGeometry/SupportGeometryGenerator';
import { globalPenetrationMm } from '@/supports/exportGeometry/helpers';
import { batchesInView } from '@/supports/rendering/batchCoverage';
import { recomputeContactConeForMovedDisk } from '@/supports/SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { getFinalSocketPosition } from '@/supports/SupportPrimitives/ContactCone/contactConeUtils';
import type { ContactCone } from '@/supports/SupportPrimitives/ContactCone/types';
import type { Kickstand, Stump, SupportState, Twig } from '@/supports/types';
import {
  addMaterialProfile,
  addPrinterProfile,
  getActiveMaterialProfile,
  getActivePrinterProfile,
  getProfileStoreSnapshot,
  setActiveMaterialProfile,
  setActivePrinterProfile,
  updateMaterialProfile,
} from '@/features/profiles/profileStore';

function buildSupportState(partial: Partial<SupportState>): SupportState {
  return {
    ...createEmptySupportCollections(),
    selectedId: null,
    hoveredId: null,
    selectedCategory: null,
    hoveredCategory: 'none',
    interactionWarning: null,
    ...partial,
  };
}

/** Max radial distance from (cx, cy) of triangle vertices whose Z lies in [zMin, zMax]. */
function maxRadialExtentInZBand(
  tris: readonly { ax: number; ay: number; az: number; bx: number; by: number; bz: number; cx: number; cy: number; cz: number }[],
  cx: number,
  cy: number,
  zMin: number,
  zMax: number,
): number {
  let maxR = 0;
  for (const tri of tris) {
    for (const [x, y, z] of [
      [tri.ax, tri.ay, tri.az],
      [tri.bx, tri.by, tri.bz],
      [tri.cx, tri.cy, tri.cz],
    ]) {
      if (z >= zMin && z <= zMax) {
        const r = Math.hypot(x - cx, y - cy);
        if (r > maxR) maxR = r;
      }
    }
  }
  return maxR;
}

/** Max radial distance from (cx, cy) of world-space mesh vertices in [zMin, zMax]. */
function maxMeshRadialExtentInZBand(
  group: THREE.Object3D,
  cx: number,
  cy: number,
  zMin: number,
  zMax: number,
): number {
  group.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  let maxR = 0;
  group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
    const pos = obj.geometry.getAttribute('position');
    if (!pos) return;
    for (let i = 0; i < pos.count; i += 1) {
      v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
      if (v.z >= zMin && v.z <= zMax) {
        const r = Math.hypot(v.x - cx, v.y - cy);
        if (r > maxR) maxR = r;
      }
    }
  });
  return maxR;
}

test('H4: slicer tapers Kickstand terminal segment to profile.terminalEndDiameterMm', () => {
  const savedSupport = getSnapshot();
  const savedRaft = getRaftStateSnapshot();
  try {
    seedRaftStateSnapshot({
      global: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
      perModel: {},
    });

    const kickstand: Kickstand = {
      id: 'ks-1',
      modelId: 'm1',
      rootId: 'r-ks-1',
      hostKnotId: 'k-host-1',
      hostSegmentId: 'seg-host-1',
      hostMinT: 0.2,
      profile: {
        bodyDiameterMm: 1.4,
        terminalStartDiameterMm: 1.4,
        terminalEndDiameterMm: 0.6,
      },
      segments: [
        {
          id: 'ks-seg-1',
          type: 'straight',
          diameter: 1.4,
        },
      ],
    };

    setSnapshot(
      buildSupportState({
        roots: {
          'r-ks-1': {
            id: 'r-ks-1',
            modelId: 'm1',
            transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 2.0,
            diskHeight: 0.8,
            coneHeight: 1.2,
          },
        },
        knots: {
          'k-host-1': {
            id: 'k-host-1',
            pos: { x: 0, y: 0, z: 12 },
            diameter: 0.8,
            parentShaftId: 'seg-host-1',
            t: 0.5,
          },
        },
        kickstands: { 'ks-1': kickstand },
      }),
    );

    const tris = buildSupportAndRaftWorldTriangles(new Set(['m1']));
    const rStart = maxRadialExtentInZBand(tris, 0, 0, 1.9, 2.1);
    const rEnd = maxRadialExtentInZBand(tris, 0, 0, 11.9, 12.1);

    assert.ok(rStart >= 0.65 && rStart <= 0.75, `expected start radius ~0.70 mm, got ${rStart}`);
    assert.ok(rEnd >= 0.25 && rEnd <= 0.35, `expected tapered end radius ~0.30 mm, got ${rEnd}`);
  } finally {
    setSnapshot(savedSupport);
    seedRaftStateSnapshot(savedRaft);
  }
});

test('H4: slicer and STL export taper Twig shaft continuously between contactDiskA and contactDiskB', () => {
  const savedSupport = getSnapshot();
  const savedRaft = getRaftStateSnapshot();
  try {
    seedRaftStateSnapshot({
      global: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
      perModel: {},
    });

    const twig: Twig = {
      id: 'tw-1',
      modelId: 'm1',
      contactDiskA: {
        id: 'tw-disk-a',
        pos: { x: 0, y: 0, z: 9.8 },
        surfaceNormal: { x: 0, y: 0, z: 1 },
        coneAxis: { x: 0, y: 0, z: 1 },
        diskLengthOverride: 0.2,
        contactDiameterMm: 1.2,
        profile: {
          type: 'disk',
          diskThicknessMm: 0.2,
          maxStandoffMm: 0.5,
          standoffAngleThreshold: Math.PI / 4,
        },
      },
      contactDiskB: {
        id: 'tw-disk-b',
        pos: { x: 0, y: 0, z: 20.2 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        coneAxis: { x: 0, y: 0, z: -1 },
        diskLengthOverride: 0.2,
        contactDiameterMm: 0.4,
        profile: {
          type: 'disk',
          diskThicknessMm: 0.2,
          maxStandoffMm: 0.5,
          standoffAngleThreshold: Math.PI / 4,
        },
      },
      segments: [
        {
          id: 'tw-seg-1',
          type: 'straight',
          diameter: 0.8,
          bottomJoint: { id: 'tw-j-a', pos: { x: 0, y: 0, z: 10 }, diameter: 0.2 },
          topJoint: { id: 'tw-j-b', pos: { x: 0, y: 0, z: 20 }, diameter: 0.2 },
        },
      ],
    };

    const state = buildSupportState({ twigs: { 'tw-1': twig } });
    setSnapshot(state);

    // Slicer parity
    const tris = buildSupportAndRaftWorldTriangles(new Set(['m1']));
    const slicerRA = maxRadialExtentInZBand(tris, 0, 0, 9.95, 10.05);
    const slicerRB = maxRadialExtentInZBand(tris, 0, 0, 19.95, 20.05);
    assert.ok(slicerRA >= 0.55 && slicerRA <= 0.68, `slicer start radius should be ~0.60 mm, got ${slicerRA}`);
    assert.ok(slicerRB >= 0.18 && slicerRB <= 0.28, `slicer end radius should be ~0.20 mm, got ${slicerRB}`);

    // STL export parity
    const exportGroup = buildScopedSupportGeometryGroup(state, ['m1']);
    const stlRA = maxMeshRadialExtentInZBand(exportGroup, 0, 0, 9.95, 10.05);
    const stlRB = maxMeshRadialExtentInZBand(exportGroup, 0, 0, 19.95, 20.05);
    assert.ok(stlRA >= 0.55 && stlRA <= 0.68, `STL start radius should be ~0.60 mm, got ${stlRA}`);
    assert.ok(stlRB >= 0.18 && stlRB <= 0.28, `STL end radius should be ~0.20 mm, got ${stlRB}`);
  } finally {
    setSnapshot(savedSupport);
    seedRaftStateSnapshot(savedRaft);
  }
});

test('M2: Stump emits 0.10 mm base disk and +0.10 mm offset frustum in both slicer and STL export', () => {
  const savedSupport = getSnapshot();
  const savedRaft = getRaftStateSnapshot();
  try {
    seedRaftStateSnapshot({
      global: { ...DEFAULT_RAFT_SETTINGS, bottomMode: 'off' },
      perModel: {},
    });

    const stump: Stump = {
      id: 'st-1',
      modelId: 'm1',
      rootPos: { x: 0, y: 0, z: 0 },
      rootBaseDiameter: 2.4,
      rootTopDiameter: 1.5,
      rootHeight: 1.0,
      joint: { id: 'st-j-base', pos: { x: 0, y: 0, z: 1.1 }, diameter: 0.9 },
      segments: [
        {
          id: 'st-seg-1',
          type: 'straight',
          diameter: 0.9,
          topJoint: { id: 'st-j-top', pos: { x: 0, y: 0, z: 3.0 }, diameter: 0.9 },
        },
      ],
      contactCone: {
        id: 'st-cone',
        pos: { x: 0, y: 0, z: 4.5 },
        normal: { x: 0, y: 0, z: -1 },
        surfaceNormal: { x: 0, y: 0, z: -1 },
        profile: {
          type: 'disk',
          contactDiameterMm: 0.4,
          bodyDiameterMm: 0.9,
          lengthMm: 1.4,
          penetrationMm: 0,
          diskThicknessMm: 0.1,
          maxStandoffMm: 0.5,
          standoffAngleThreshold: Math.PI / 4,
        },
      },
    };

    const state = buildSupportState({ stumps: { 'st-1': stump } });
    setSnapshot(state);

    // Slicer: disk in [0, 0.10] at radius 1.2; frustum top at z = 1.10 with radius 0.45 (segments[0].diameter / 2)
    const tris = buildSupportAndRaftWorldTriangles(new Set(['m1']));
    const slicerDiskTopR = maxRadialExtentInZBand(tris, 0, 0, 0.09, 0.11);
    const slicerFrustumTopR = maxRadialExtentInZBand(tris, 0, 0, 1.09, 1.11);
    assert.ok(slicerDiskTopR >= 1.15, `slicer base disk top at z=0.10 should have radius 1.20 mm, got ${slicerDiskTopR}`);
    assert.ok(slicerFrustumTopR >= 0.40 && slicerFrustumTopR <= 0.52, `slicer frustum top at z=1.10 should match segments[0].diameter/2 (~0.45 mm), got ${slicerFrustumTopR}`);

    // STL export: disk in [0, 0.10] at radius 1.2; frustum top at z = 1.10 with radius 0.45
    const exportGroup = buildScopedSupportGeometryGroup(state, ['m1']);
    const stlDiskTopR = maxMeshRadialExtentInZBand(exportGroup, 0, 0, 0.09, 0.11);
    const stlFrustumTopR = maxMeshRadialExtentInZBand(exportGroup, 0, 0, 1.09, 1.11);
    assert.ok(stlDiskTopR >= 1.15, `STL base disk top at z=0.10 should have radius 1.20 mm, got ${stlDiskTopR}`);
    assert.ok(stlFrustumTopR >= 0.40 && stlFrustumTopR <= 0.52, `STL frustum top at z=1.10 should match segments[0].diameter/2 (~0.45 mm), got ${stlFrustumTopR}`);
  } finally {
    setSnapshot(savedSupport);
    seedRaftStateSnapshot(savedRaft);
  }
});

test('M2: manual low-Z canted Stump emits bridging segment instead of mid-air gap and 0-seg SupportData uses rootTopDiameter', () => {
  // Horizontal canted normal where authoredCone socketPos.z stays above targetSocketZ (1.1 mm)
  const { stump } = buildStumpData({
    tipPos: { x: 0, y: 0, z: 2.2 },
    tipNormal: { x: 1, y: 0, z: 0 },
    coneAxisOverride: { x: 1, y: 0, z: 0 },
    modelId: 'm1',
  });

  const targetSocketZ = 0.1 + stump.rootHeight;
  const finalSocket = getFinalSocketPosition(stump.contactCone);
  assert.ok(finalSocket.z > targetSocketZ + 1e-3, `expected socket z (${finalSocket.z}) > targetSocketZ (${targetSocketZ})`);
  assert.equal(stump.segments.length, 1, 'expected bridging segment when socketPos.z > targetSocketZ');
  assert.ok(Math.abs(stump.joint.pos.z - targetSocketZ) < 1e-6, 'base joint sits on root top');
  assert.ok(stump.segments[0]!.topJoint, 'bridging segment has topJoint at socket');
  assert.ok(
    Math.abs(stump.segments[0]!.topJoint!.pos.z - finalSocket.z) < 1e-6,
    'topJoint meets cone socket with zero air gap',
  );
  assert.equal(stump.contactCone.socketJointId, stump.segments[0]!.topJoint!.id);

  // 0-seg SupportData uses rootTopDiameter instead of hardcoded 1.0
  const zeroSegGroup = SupportGeometryGenerator.generateSupportGroup({
    id: 'st-0seg',
    roots: {
      id: 'r-0seg',
      modelId: 'm1',
      transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
      diameter: 2.0,
      diskHeight: 0.1,
      coneHeight: 1.0,
    },
    rootTopDiameter: 1.5,
    segments: [],
  });
  const topR = maxMeshRadialExtentInZBand(zeroSegGroup, 0, 0, 1.09, 1.11);
  assert.ok(Math.abs(topR - 0.75) < 0.02, `expected 0-seg root top radius 0.75 mm, got ${topR}`);
});

test('M3: SupportGeometryGenerator.generateSupportGroup applies clamped AA tip penetration', () => {
  const prevSnap = getProfileStoreSnapshot();
  const prevPrinterId = prevSnap.activePrinterProfileId;
  const prevMaterialId = prevSnap.activeMaterialProfileId;
  const prevMaterial = getActiveMaterialProfile();
  const prevPrinter = getActivePrinterProfile();
  try {
    let printerId = prevPrinter?.id;
    if (!printerId) {
      printerId = addPrinterProfile({
        name: 'Test Printer AA',
        pixelSize: { x: 50, y: 50 },
      });
      setActivePrinterProfile(printerId);
    }
    let materialId = prevMaterial?.id;
    if (!materialId) {
      materialId = addMaterialProfile(printerId, {
        name: 'Test Material AA',
        layerHeightMm: 0.05,
      });
      setActiveMaterialProfile(materialId);
    }
    const activeMat = getActiveMaterialProfile()!;
    updateMaterialProfile(materialId, {
      layerHeightMm: 0.05,
      antiAliasingSettings: {
        ...activeMat.antiAliasingSettings,
        level: '4',
      },
    });

    const pen = globalPenetrationMm();
    assert.ok(pen > 0, `expected non-zero globalPenetrationMm() for AA test, got ${pen}`);

    const cone: ContactCone = {
      id: 'aa-cone',
      pos: { x: 0, y: 0, z: 10 },
      normal: { x: 0, y: 0, z: -1 },
      surfaceNormal: { x: 0, y: 0, z: -1 },
      profile: {
        type: 'disk',
        contactDiameterMm: 0.4,
        bodyDiameterMm: 1.2,
        lengthMm: 2.0,
        penetrationMm: 0,
        diskThicknessMm: 0.1,
        maxStandoffMm: 0.5,
        standoffAngleThreshold: Math.PI / 4,
      },
    };

    const group = SupportGeometryGenerator.generateSupportGroup({
      id: 'sup-aa',
      segments: [],
      contactCone: cone,
    });

    // Disk shaft starts at pos - surfaceNormal * pen => z = 10 + pen (since surfaceNormal.z = -1)
    group.updateMatrixWorld(true);
    let maxZ = -Infinity;
    const v = new THREE.Vector3();
    group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
      const pos = obj.geometry.getAttribute('position');
      if (!pos) return;
      for (let i = 0; i < pos.count; i += 1) {
        v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
        if (v.z > maxZ) maxZ = v.z;
      }
    });

    assert.ok(
      maxZ >= 10 + pen - 1e-3,
      `expected generateSupportGroup disk to penetrate to z >= ${10 + pen}, got maxZ=${maxZ}`,
    );
  } finally {
    if (prevMaterial) {
      updateMaterialProfile(prevMaterial.id, {
        layerHeightMm: prevMaterial.layerHeightMm,
        antiAliasingSettings: prevMaterial.antiAliasingSettings,
      });
    }
    if (prevPrinterId) setActivePrinterProfile(prevPrinterId);
    if (prevMaterialId) setActiveMaterialProfile(prevMaterialId);
  }
});

test('M4: Twig contact disks batch in simpleRender without setting drawsSimplified', () => {
  const twigDescriptor = getSupportTypeDescriptor('twig');
  assert.equal(batchesInView('cone', twigDescriptor, false), false, 'twig stays on TwigRenderer in full view');
  assert.equal(batchesInView('cone', twigDescriptor, true), true, 'twig contact disks batch in simpleRender');

  const rendererSource = readFileSync(new URL('../SupportRenderer.tsx', import.meta.url), 'utf8');
  assert.match(
    rendererSource,
    /kind === 'disk'/,
    'SupportRenderer must include disk endpoints in batched contacts for simpleRender',
  );
});

test('M5: recomputeContactConeForMovedDisk clamps strict backward cone inversion while preserving exact 90-deg fixpoint', () => {
  const surfaceNormal = { x: 1, y: 0, z: 0 };
  const baseCone: ContactCone = {
    id: 'inv-cone',
    pos: { x: 0, y: 0, z: 0 },
    normal: { x: 0, y: 0, z: -1 },
    surfaceNormal,
    profile: {
      type: 'disk',
      contactDiameterMm: 0.2,
      bodyDiameterMm: 2.0,
      lengthMm: 0.5,
      penetrationMm: 0,
      diskThicknessMm: 0.1,
      maxStandoffMm: 0.35,
      standoffAngleThreshold: Math.PI / 4,
    },
  };

  // Strict backward overshoot: fixedSocketPos.x = 0.15 < maxStandoffMm = 0.35
  const fixedSocket = { x: 0.15, y: 0, z: -0.5 };
  const recomputed = recomputeContactConeForMovedDisk(baseCone, { x: 0, y: 0, z: 0 }, surfaceNormal, fixedSocket);

  const dot =
    recomputed.normal.x * surfaceNormal.x
    + recomputed.normal.y * surfaceNormal.y
    + recomputed.normal.z * surfaceNormal.z;
  assert.ok(dot >= -1e-9, `cone must not flip backward into model (dot=${dot})`);
  assert.ok(
    recomputed.diskLengthOverride !== undefined && Math.abs(recomputed.diskLengthOverride - 0.15) < 1e-9,
    `expected diskLengthOverride clamped to 0.15, got ${recomputed.diskLengthOverride}`,
  );
  const finalSocket = getFinalSocketPosition(recomputed);
  const err = Math.hypot(
    finalSocket.x - fixedSocket.x,
    finalSocket.y - fixedSocket.y,
    finalSocket.z - fixedSocket.z,
  );
  assert.ok(err < 1e-12, `expected exact socket match (< 1e-12), got ${err}`);

  // Exact 90-deg guard: fixedSocketPos.x = 0.35 === maxStandoffMm -> untouched
  const ninetySocket = { x: 0.35, y: 0, z: -0.5 };
  const ninetyRecomputed = recomputeContactConeForMovedDisk(baseCone, { x: 0, y: 0, z: 0 }, surfaceNormal, ninetySocket);
  assert.equal(ninetyRecomputed.diskLengthOverride, undefined, '90-deg case must keep diskLengthOverride undefined');
  const ninetyFinal = getFinalSocketPosition(ninetyRecomputed);
  const ninetyErr = Math.hypot(
    ninetyFinal.x - ninetySocket.x,
    ninetyFinal.y - ninetySocket.y,
    ninetyFinal.z - ninetySocket.z,
  );
  assert.ok(ninetyErr < 1e-12, `90-deg socket error must stay < 1e-12, got ${ninetyErr}`);
});
