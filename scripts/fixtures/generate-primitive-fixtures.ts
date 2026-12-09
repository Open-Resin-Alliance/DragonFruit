/**
 * Writes the three.js parity fixtures `dragonfruit-mesh-core` tests against:
 *
 * - `primitives.dfsp`: support primitive records, and `primitives-expected.dfim`: the
 *   slice mesh the raster export builds from the same primitives with three.js.
 * - `three-math.txt`: seeded `Matrix4`, `Quaternion` and `Vector3` cases, one per line
 *   (`op`, then inputs and results as f64 bit patterns in hex).
 *
 *   npx tsx scripts/fixtures/generate-primitive-fixtures.ts
 */
// The raster export pulls in Lingui macros.
import '../test-unit/register.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as THREE from 'three';
import { encodeDfsp, type DfspRecord } from '../../src/features/slicing/dfsp';
import { IndexedSliceMeshBuilder } from '../../src/features/slicing/rasterLayerZipExport';
import { getDiskCenter, getDiskRotation } from '../../src/supports/SupportPrimitives/ContactDisk/contactDiskUtils';
import { encodeDfim } from '../../src/utils/dfim';

const OUT_DIR = resolve('rust/dragonfruit-mesh-core/tests/fixtures');

type Point = { x: number; y: number; z: number };

// The geometry `createFrustumGeometryBetween`, `appendJointSphere` and `appendContactDiskPrimitive`
// in `rasterLayerZipExport.ts` build, from their resolved values.
function frustumGeometry(start: Point, end: Point, radiusStart: number, radiusEnd: number, radialSegments: number) {
  const s = new THREE.Vector3(start.x, start.y, start.z);
  const e = new THREE.Vector3(end.x, end.y, end.z);
  const dir = e.clone().sub(s);
  const length = dir.length();
  if (!Number.isFinite(length) || length <= 1e-6) return [];
  const geom = new THREE.CylinderGeometry(Math.max(0.001, radiusEnd), Math.max(0.001, radiusStart), length, radialSegments, 1, false);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  geom.applyMatrix4(new THREE.Matrix4().compose(s.clone().add(e).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1)));
  return [geom];
}

function sphereGeometry(center: Point, radius: number, widthSegments: number, heightSegments: number) {
  const geom = new THREE.SphereGeometry(radius, widthSegments, heightSegments);
  geom.applyMatrix4(new THREE.Matrix4().makeTranslation(center.x, center.y, center.z));
  return [geom];
}

function diskGeometry(record: Extract<DfspRecord, { kind: 'disk' }>) {
  const center = getDiskCenter(record.pos, record.surfaceNormal, record.thickness);
  const group = new THREE.Matrix4().compose(
    new THREE.Vector3(center.x, center.y, center.z),
    getDiskRotation(record.surfaceNormal),
    new THREE.Vector3(1, 1, 1),
  );
  const cylinder = new THREE.CylinderGeometry(record.radius, record.radius, record.thickness + record.penetration, record.cylinderSegments);
  cylinder.applyMatrix4(group.clone().multiply(new THREE.Matrix4().makeTranslation(0, -record.penetration / 2, 0)));
  const sphere = new THREE.SphereGeometry(record.radius, record.sphereWidthSegments, record.sphereHeightSegments);
  sphere.applyMatrix4(group.clone().multiply(new THREE.Matrix4().makeTranslation(0, record.thickness / 2, 0)));
  return [cylinder, sphere];
}

function geometriesFor(record: DfspRecord): THREE.BufferGeometry[] {
  switch (record.kind) {
    case 'frustum':
      return frustumGeometry(record.start, record.end, record.radiusStart, record.radiusEnd, record.radialSegments);
    case 'sphere':
      return sphereGeometry(record.center, record.radius, record.widthSegments, record.heightSegments);
    case 'disk':
      return diskGeometry(record);
  }
}

function primitiveRecords(): DfspRecord[] {
  const records: DfspRecord[] = [];
  const segmentCounts = [3, 4, 6, 7, 8, 10, 12, 14];
  segmentCounts.forEach((radialSegments, i) => {
    records.push({
      kind: 'frustum',
      start: { x: 12.3 + i * 1.7, y: -4.1 + i * 0.3, z: 0.77 * i },
      end: { x: 9.9 - i * 0.45, y: 6.2 + i * 1.13, z: -3.3 + i * 0.9 },
      radiusStart: 0.4 + i * 0.07,
      radiusEnd: i % 2 === 0 ? 0.25 : 0.0001,
      radialSegments,
    });
  });
  records.push({ kind: 'frustum', start: { x: 1, y: 2, z: 3 }, end: { x: 1, y: 2, z: 3 }, radiusStart: 0.5, radiusEnd: 0.5, radialSegments: 12 });
  records.push({ kind: 'frustum', start: { x: 1.5, y: 8, z: -2 }, end: { x: 1.5, y: -3.25, z: -2 }, radiusStart: 0.6, radiusEnd: 0.3, radialSegments: 6 });
  for (const [radialSegments, x] of [[12, 0], [8, 3], [6, 6], [4, 9]]) {
    const heightSegments = Math.max(3, Math.floor(radialSegments * 0.75));
    records.push({ kind: 'sphere', center: { x: x + 0.123, y: 14.7, z: -x * 0.31 }, radius: Math.max(0.001, 1.1 * 0.5), widthSegments: radialSegments, heightSegments });
  }
  records.push({
    kind: 'disk',
    pos: { x: -7.25, y: 3.5, z: 11.125 },
    surfaceNormal: { x: 0.3, y: -0.8, z: 0.5 },
    thickness: 0.37,
    radius: 0.25,
    penetration: 0.05,
    cylinderSegments: 12,
    sphereWidthSegments: 12,
    sphereHeightSegments: 9,
  });
  records.push({
    kind: 'disk',
    pos: { x: 2, y: 20, z: 2 },
    surfaceNormal: { x: 0, y: -1, z: 0 },
    thickness: 0.5,
    radius: 0.2,
    penetration: 0.05,
    cylinderSegments: 4,
    sphereWidthSegments: 4,
    sphereHeightSegments: 3,
  });
  return records;
}

function writePrimitiveFixtures(): void {
  const records = primitiveRecords();
  const builder = new IndexedSliceMeshBuilder();
  for (const record of records) {
    for (const geometry of geometriesFor(record)) {
      builder.addGeometry(geometry, null, null, [{ start: 0, end: geometry.getIndex()!.count / 3, section: 'support', tank: 0 }]);
      geometry.dispose();
    }
  }
  writeFileSync(join(OUT_DIR, 'primitives.dfsp'), encodeDfsp(records));
  writeFileSync(join(OUT_DIR, 'primitives-expected.dfim'), encodeDfim(builder.finish().toArrays()));
}

/** mulberry32 */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeMathFixture(): void {
  const next = random(0x5eed);
  // Two draws per value, so the low mantissa bits are random too.
  const span = (scale: number) => ((next() + next() / 4294967296) * 2 - 1) * scale;
  const vector = (scale: number) => new THREE.Vector3(span(scale), span(scale), span(scale));
  const unit = () => vector(1).normalize();
  const quaternion = () => new THREE.Quaternion(span(1), span(1), span(1), span(1)).normalize();
  // Half rigid-and-scaled, half arbitrary (a non-trivial `w` row).
  const matrix = () => (next() < 0.5
    ? new THREE.Matrix4().compose(vector(50), quaternion(), vector(3))
    : new THREE.Matrix4().fromArray(Array.from({ length: 16 }, () => span(4))));

  const view = new DataView(new ArrayBuffer(8));
  const hex = (value: number) => {
    view.setFloat64(0, value);
    return view.getBigUint64(0).toString(16).padStart(16, '0');
  };
  const lines: string[] = [];
  const line = (op: string, values: ArrayLike<number>[]) => {
    lines.push([op, ...values.flatMap((v) => Array.from(v, hex))].join(' '));
  };
  const xyz = (v: THREE.Vector3) => [v.x, v.y, v.z];
  const xyzw = (q: THREE.Quaternion) => [q.x, q.y, q.z, q.w];

  for (let i = 0; i < 200; i += 1) {
    const m = matrix();
    const v = vector(100);
    line('apply', [m.elements, xyz(v), xyz(v.clone().applyMatrix4(m))]);
  }
  for (let i = 0; i < 150; i += 1) {
    const m = matrix();
    line('det', [m.elements, [m.determinant()]]);
  }
  for (let i = 0; i < 150; i += 1) {
    const a = matrix();
    const b = matrix();
    line('mul', [a.elements, b.elements, new THREE.Matrix4().multiplyMatrices(a, b).elements]);
  }
  for (let i = 0; i < 200; i += 1) {
    const p = vector(50);
    const q = quaternion();
    const s = vector(3);
    line('compose', [xyz(p), xyzw(q), xyz(s), new THREE.Matrix4().compose(p, q, s).elements]);
  }
  for (let i = 0; i < 200; i += 1) {
    const from = i % 4 === 0 ? new THREE.Vector3(0, 1, 0) : unit();
    // Every fifth pair is anti-parallel, or nearly so, for the `r < 1e-8` branch.
    const to = i % 5 === 0 ? from.clone().negate() : i % 5 === 1 ? from.clone().negate().add(vector(1e-9)).normalize() : unit();
    line('unit', [xyz(from), xyz(to), xyzw(new THREE.Quaternion().setFromUnitVectors(from, to))]);
  }
  for (let i = 0; i < 100; i += 1) {
    const v = i === 0 ? new THREE.Vector3() : vector(10 ** ((i % 7) - 3));
    line('norm', [xyz(v), xyz(v.clone().normalize())]);
  }
  writeFileSync(join(OUT_DIR, 'three-math.txt'), `${lines.join('\n')}\n`);
}

mkdirSync(OUT_DIR, { recursive: true });
writePrimitiveFixtures();
writeMathFixture();
