import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as THREE from 'three';
import {
  createDefaultSlotPipelineConfig,
  type ColorSlotIndex,
  type SlotPipelineConfig,
} from '../core/types';
import {
  executePipeline,
  processInfill,
  SuppressionIndex,
} from '../engine';

/** Builds a downward-facing inclined ramp spanning X in [0, 30], Y in [0, 12], Z = 0..20. */
function buildInclinedDownwardRamp(): { geometry: THREE.BufferGeometry; faceIds: number[] } {
  const geom = new THREE.PlaneGeometry(30, 12, 15, 6);
  const pos = geom.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) + 15; // [0, 30]
    const y = pos.getY(i) + 6;  // [0, 12]
    const z = (x / 30) * 20;    // [0, 20]
    pos.setXYZ(i, x, y, z);
  }
  // Flip triangle winding so surface normal points downward (-Z component)
  const idx = geom.getIndex()!;
  for (let i = 0; i < idx.count; i += 3) {
    const b = idx.getX(i + 1);
    const c = idx.getX(i + 2);
    idx.setX(i + 1, c);
    idx.setX(i + 2, b);
  }
  geom.computeVertexNormals();
  const faceIds = Array.from({ length: idx.count / 3 }, (_, i) => i);
  return { geometry: geom, faceIds };
}

/** Builds a thin 0.2mm slab with topside (+Z) faces and underside (-Z) faces in one BufferGeometry. */
function buildThinWallSlab(): {
  geometry: THREE.BufferGeometry;
  topFaceIds: number[];
  bottomFaceIds: number[];
} {
  // Bottom quad at Z = 0 (normal = 0,0,-1) and Top quad at Z = 0.2 (normal = 0,0,+1)
  const positions = [
    // Bottom quad (0..3) at Z = 0
    0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0,
    // Top quad (4..7) at Z = 0.2
    0, 0, 0.2, 10, 0, 0.2, 10, 10, 0.2, 0, 10, 0.2,
  ];
  const indices = [
    // Bottom faces (CW from +Z => normal = -Z)
    0, 2, 1, 0, 3, 2,
    // Top faces (CCW from +Z => normal = +Z)
    4, 5, 6, 4, 6, 7,
  ];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return { geometry, bottomFaceIds: [0, 1], topFaceIds: [2, 3] };
}

describe('Engine Suite 3: InfillProcessor, SuppressionIndex & PipelineExecutor', () => {
  describe('1. InfillProcessor variable-density Poisson & geometric patterns', () => {
    it('enforces symmetric Math.max spacing and fills dense Z-bands via Bridson active-list expansion', () => {
      const { geometry, faceIds } = buildInclinedDownwardRamp();

      // Sparse at low Z (6.0 mm), dense at high Z (1.5 mm)
      const cands = processInfill({
        geometry,
        triangleIds: faceIds,
        pattern: 'poisson',
        transferCurve: { type: 'linear', baseSpacingMm: 6.0, endSpacingMm: 1.5 },
        zMin: 0,
        zMax: 20,
        seed: 1337,
      });

      assert.ok(cands.length >= 25, `expected substantial infill coverage, got ${cands.length}`);

      // Verify symmetric Math.max spacing invariant for ALL pairs
      for (let i = 0; i < cands.length; i++) {
        for (let j = i + 1; j < cands.length; j++) {
          const dist = cands[i].position.distanceTo(cands[j].position);
          const required = Math.max(cands[i].spacingMm, cands[j].spacingMm);
          assert.ok(
            dist >= required - 1e-3,
            `symmetric spacing violated: dist=${dist.toFixed(3)} < max(${cands[i].spacingMm.toFixed(2)}, ${cands[j].spacingMm.toFixed(2)})`,
          );
        }
      }

      // Verify dense upper band (Z > 12) has strictly higher count than sparse lower band (Z < 8)
      const sparseCount = cands.filter((c) => c.position.z < 8).length;
      const denseCount = cands.filter((c) => c.position.z > 12).length;
      assert.ok(
        denseCount > sparseCount * 2,
        `dense upper Z-band (${denseCount}) must significantly outnumber sparse lower band (${sparseCount})`,
      );
    });

    it('generates valid grid, honeycomb, and EDT concentric infill patterns', () => {
      const geom = new THREE.PlaneGeometry(18, 18, 6, 6);
      geom.rotateX(Math.PI); // normal = (0, 0, -1)
      geom.translate(0, 0, 5);
      const faceIds = Array.from({ length: geom.getIndex()!.count / 3 }, (_, i) => i);

      const grid = processInfill({ geometry: geom, triangleIds: faceIds, pattern: 'grid', baseSpacingMm: 3.5 });
      const hex = processInfill({ geometry: geom, triangleIds: faceIds, pattern: 'honeycomb', baseSpacingMm: 3.5 });
      const conc = processInfill({
        geometry: geom,
        triangleIds: faceIds,
        pattern: 'concentric',
        baseSpacingMm: 3.0,
        insetMarginMm: 1.5,
      });

      assert.ok(grid.length >= 16, `expected >= 16 grid points, got ${grid.length}`);
      assert.ok(hex.length >= 16, `expected >= 16 honeycomb points, got ${hex.length}`);
      assert.ok(conc.length >= 10, `expected >= 10 concentric points, got ${conc.length}`);

      for (const c of [...grid, ...hex, ...conc]) {
        assert.ok(Math.abs(c.position.z - 5.0) < 0.05);
        assert.equal(c.stage, 'infill');
        assert.equal(c.priority, 300);
      }
    });
  });

  describe('2. SuppressionIndex thin-wall normal-aware Slot 0 blocker veto', () => {
    it('blocks same-side candidates while allowing opposite-side underside overhangs on a 0.2mm thin wall', () => {
      const { geometry, topFaceIds } = buildThinWallSlab();
      const idx = new SuppressionIndex();
      // Blocker buffer 0.5 mm is 2.5x larger than the 0.2 mm slab thickness!
      idx.insertBlockerMesh(geometry, topFaceIds, 0.5, 0);

      // Opposite-side underside candidate at Z = 0, normal = (0, 0, -1) -> dot = -1 <= -0.3 => NOT blocked
      const undersideRes = idx.isPointBlocked(
        new THREE.Vector3(5, 5, 0),
        new THREE.Vector3(0, 0, -1),
      );
      assert.equal(undersideRes.blocked, false, 'topside blocker must NOT cull opposite-side underside overhang');

      // Same-side topside candidate at Z = 0.2, normal = (0, 0, +1) -> dot = +1 > -0.3 => BLOCKED
      const topsideRes = idx.isPointBlocked(
        new THREE.Vector3(5, 5, 0.2),
        new THREE.Vector3(0, 0, 1),
      );
      assert.equal(topsideRes.blocked, true, 'topside blocker MUST cull same-side candidate within buffer');
    });
  });

  describe('3. PipelineExecutor multi-card ordered operations & blocker integration', () => {
    it('executes two perimeter cards (boundary + ridge) on one slot in order without overwriting each other', () => {
      // V-shaped downward folded roof (has both outer boundary AND interior dihedral crease)
      const positions = [
        0, 0, 2, 16, 0, 2,
        0, -6, 6, 16, -6, 6,
        0, 6, 6, 16, 6, 6,
      ];
      const indices = [
        0, 1, 2, 1, 3, 2, // wing -Y
        0, 4, 1, 1, 4, 5, // wing +Y
      ];
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geom.setIndex(indices);
      geom.computeVertexNormals();

      const slot0 = createDefaultSlotPipelineConfig(0);
      slot0.blockerBufferMm = 0.5;

      const slot1: SlotPipelineConfig = {
        slotId: 1,
        isBlocker: false,
        blockerBufferMm: 0.1,
        operations: [
          {
            id: 'card-perim-ridge',
            type: 'perimeter',
            enabled: true,
            placementMode: 'ridge',
            ridgeAngleThresholdDeg: 20,
            transferCurve: { type: 'linear', baseSpacingMm: 3.0, endSpacingMm: 3.0 },
            suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: true, suppressInfill: true, radiusMultiplier: 0.8 },
          },
          {
            id: 'card-perim-boundary',
            type: 'perimeter',
            enabled: true,
            placementMode: 'boundary',
            insetDistanceMm: 0.5,
            transferCurve: { type: 'linear', baseSpacingMm: 3.5, endSpacingMm: 3.5 },
            suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.8 },
          },
          {
            id: 'card-infill-poisson',
            type: 'infill',
            enabled: true,
            infillPattern: 'poisson',
            transferCurve: { type: 'linear', baseSpacingMm: 3.5, endSpacingMm: 3.5 },
            suppression: { scope: 'current', suppressMinima: false, suppressPerimeter: false, suppressInfill: true, radiusMultiplier: 0.8 },
          },
        ],
      };

      // Paint face 1 (outer corner of -Y wing) as Slot 0 blocker, all 4 faces as Slot 1 enforcer
      const slotFaceIndices = new Map<ColorSlotIndex, number[]>([
        [0, [1]],
        [1, [0, 1, 2, 3]],
      ]);

      const result = executePipeline({
        worldGeometry: geom,
        slotConfigs: [slot0, slot1],
        slotFaceIndices,
      });

      assert.equal(result.stageMetrics.length, 3, 'all 3 ordered operation cards must emit metrics');
      assert.equal(result.stageMetrics[0].stageId, 'card-perim-ridge');
      assert.equal(result.stageMetrics[1].stageId, 'card-perim-boundary');
      assert.equal(result.stageMetrics[2].stageId, 'card-infill-poisson');

      const ridgeAccepted = result.acceptedCandidates.filter((c) => c.stageId === 'card-perim-ridge');
      const boundaryAccepted = result.acceptedCandidates.filter((c) => c.stageId === 'card-perim-boundary');
      assert.ok(ridgeAccepted.length > 0, 'ridge perimeter card must produce accepted candidates');
      assert.ok(boundaryAccepted.length > 0, 'boundary perimeter card must ALSO produce accepted candidates');
      assert.ok(result.blockedCandidates.length > 0, 'Slot 0 blocker on face 0 must cull overlapping same-side candidates');
      assert.ok(result.totalDurationMs >= 0);
    });
  });
});
