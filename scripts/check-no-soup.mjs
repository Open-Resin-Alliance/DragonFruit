/**
 * Fails on triangle-soup code: meshes are indexed; STL bytes are read by welding
 * parsers and written from the index. BVHs are built only in `src/utils/bvh.ts`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const SELF = 'scripts/check-no-soup.mjs';
const BVH_MODULE = 'src/utils/bvh.ts';
const ROOTS = [/^src\//, /^scripts\//, /^plugins\//, /^src-tauri\/src\//, /^rust\/[^/]+\/src\//];
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?)$/;
const RUST_FILE = /\.rs$/;
/** Releasing a discarded geometry's storage drops its index without making a soup. */
const ALLOWED = new Map([['src/utils/releaseGeometry.ts', ['\\.setIndex\\(\\s*null\\s*\\)']]]);

const BOTH = [/positions\.bin/];
const SCRIPT = [
  /toNonIndexed\(/,
  /\.setIndex\(\s*null\s*\)/,
  /expandGeometryToTriangleSoup/,
  /putNativeSoup/,
  /withNativeSoup/,
  /takeResultPositions/,
  /trianglesXYZ/,
  /TriangleFloatCollector/,
  /WorldTriangle\b/,
];
const SCRIPT_OUTSIDE_BVH_MODULE = [/computeBoundsTree\(/, /new MeshBVH\(/];
const RUST = [
  /to_triangle_soup/,
  /from_triangle_soup/,
  /Entry::Soup/,
  /get_soup/,
  /take_soup/,
  /parse_triangles/,
  /triangles_xyz/,
  /_for_soup\b/,
  /write_soup/,
  /soup_bytes/,
  /load_positions_le/,
  /decode_quantized_u16_mesh/,
];

function patternsFor(file) {
  if (RUST_FILE.test(file)) return [...BOTH, ...RUST];
  if (!SCRIPT_FILE.test(file)) return null;
  const patterns = file === BVH_MODULE ? [...BOTH, ...SCRIPT] : [...BOTH, ...SCRIPT, ...SCRIPT_OUTSIDE_BVH_MODULE];
  const allowed = ALLOWED.get(file) ?? [];
  return patterns.filter((pattern) => !allowed.includes(pattern.source));
}

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\0')
  .filter((file) => file && file !== SELF && ROOTS.some((root) => root.test(file)));

const hits = [];
for (const file of files) {
  const patterns = patternsFor(file);
  if (!patterns || !fs.existsSync(file)) continue;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const pattern of patterns) {
      if (pattern.test(line)) hits.push(`${file}:${index + 1}: ${pattern.source}`);
    }
  });
}

if (hits.length > 0) {
  console.error(hits.join('\n'));
  console.error(`\ncheck:no-soup: ${hits.length} triangle-soup reference(s). Meshes are indexed; see the header of ${SELF}.`);
  process.exit(1);
}
console.log(`check:no-soup: ${files.length} files clean.`);
