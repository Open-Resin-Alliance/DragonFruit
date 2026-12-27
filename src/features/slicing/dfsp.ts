/**
 * DFSP, the support primitive records the native slicer builds into triangles;
 * mirrors `dragonfruit_mesh_core::primitives::dfsp`. The trig tables carry every
 * angle three.js would evaluate, so the native geometry matches it bit for bit.
 */

type Point = { x: number; y: number; z: number };

export type DfspRecord =
  | { kind: 'frustum'; start: Point; end: Point; radiusStart: number; radiusEnd: number; radialSegments: number }
  | { kind: 'sphere'; center: Point; radius: number; widthSegments: number; heightSegments: number }
  | {
    kind: 'disk';
    pos: Point;
    surfaceNormal: Point;
    thickness: number;
    radius: number;
    penetration: number;
    cylinderSegments: number;
    sphereWidthSegments: number;
    sphereHeightSegments: number;
  };

/** `DFSP` read as a little-endian `u32`. */
const DFSP_MAGIC = 0x50534644;
const DFSP_VERSION = 1;
const FULL_TURN = 0;
const HALF_TURN = 1;
const RECORD_BYTES = { frustum: 80, sphere: 48, disk: 96 } as const;

function tablesFor(record: DfspRecord): Array<[number, number]> {
  switch (record.kind) {
    case 'frustum':
      return [[FULL_TURN, record.radialSegments]];
    case 'sphere':
      return [[FULL_TURN, record.widthSegments], [HALF_TURN, record.heightSegments]];
    case 'disk':
      return [[FULL_TURN, record.cylinderSegments], [FULL_TURN, record.sphereWidthSegments], [HALF_TURN, record.sphereHeightSegments]];
  }
}

export function encodeDfsp(records: readonly DfspRecord[]): Uint8Array {
  const tables = new Map<string, [number, number]>();
  for (const record of records) {
    for (const [kind, n] of tablesFor(record)) tables.set(`${kind}:${n}`, [kind, n]);
  }
  let byteLength = 16;
  for (const [, n] of tables.values()) byteLength += 8 + 16 * (n + 1);
  for (const record of records) byteLength += RECORD_BYTES[record.kind];

  const bytes = new Uint8Array(byteLength);
  const view = new DataView(bytes.buffer);
  let at = 0;
  const u32 = (value: number) => { view.setUint32(at, value, true); at += 4; };
  const f64 = (value: number) => { view.setFloat64(at, value, true); at += 8; };
  const point = (p: Point) => { f64(p.x); f64(p.y); f64(p.z); };

  u32(DFSP_MAGIC);
  u32(DFSP_VERSION);
  u32(tables.size);
  u32(records.length);
  for (const [kind, n] of tables.values()) {
    u32(kind);
    u32(n);
    for (let k = 0; k <= n; k += 1) {
      // three.js's own angle expressions: `CylinderGeometry` and `SphereGeometry` phi, `SphereGeometry` theta.
      const angle = kind === FULL_TURN ? (k / n) * (Math.PI * 2) : (k / n) * Math.PI;
      f64(Math.sin(angle));
      f64(Math.cos(angle));
    }
  }
  for (const record of records) {
    switch (record.kind) {
      case 'frustum':
        u32(1); u32(0);
        point(record.start); point(record.end);
        f64(record.radiusStart); f64(record.radiusEnd);
        u32(record.radialSegments); u32(0);
        break;
      case 'sphere':
        u32(2); u32(0);
        point(record.center);
        f64(record.radius);
        u32(record.widthSegments); u32(record.heightSegments);
        break;
      case 'disk':
        u32(3); u32(0);
        point(record.pos); point(record.surfaceNormal);
        f64(record.thickness); f64(record.radius); f64(record.penetration);
        u32(record.cylinderSegments); u32(record.sphereWidthSegments); u32(record.sphereHeightSegments); u32(0);
        break;
    }
  }
  return bytes;
}
