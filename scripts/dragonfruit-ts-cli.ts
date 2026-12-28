#!/usr/bin/env npx tsx
/**
 * DragonFruit TS CLI — headless scene & support operations.
 *
 * Works at the VOXL file level (.voxl) — the same interchange format the GUI
 * uses. Reads the binary container into the normalised VoxlDocumentV1 shape and
 * writes it back with the V2 binary codec, so the CLI and GUI share the same
 * state format. No THREE.js or React dependencies.
 *
 * Usage:
 *   npx tsx scripts/dragonfruit-ts-cli.ts scene create -o scene.voxl
 *   npx tsx scripts/dragonfruit-ts-cli.ts scene add-model scene.voxl --mesh cube.stl --name Cube
 *   npx tsx scripts/dragonfruit-ts-cli.ts scene list-models scene.voxl --json
 *   npx tsx scripts/dragonfruit-ts-cli.ts support add-trunk scene.voxl --model-id m1 --position 10,20,0
 *   npx tsx scripts/dragonfruit-ts-cli.ts support auto scene.voxl --model-id m1 --preset medium --json
 *   npx tsx scripts/dragonfruit-ts-cli.ts support list scene.voxl --json
 */

// First, before anything that reaches `src/`: the support state and its history
// labels use the Lingui macros, which only a build compiles away. These are the
// stubs `npm test` loads for the same reason. The CLI runs as CommonJS under tsx,
// so the imports below are resolved one after another, after this has run.
import './test-unit/register.mjs';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { basename, resolve, dirname } from 'path';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { v4 as uuidv4 } from 'uuid';
import { parseVoxlAuto } from '../src/features/scene/voxl/codec';
import { decodeVoxlBodyChunk, serializeVoxlDocumentV2 } from '../src/features/scene/voxl/codec-v2';
import { decodeDfim, encodeDfim, mergeIndexedMeshes, type IndexedMeshArrays } from '../src/utils/dfim';
import { geometryFromIndexedMesh, weldExactPositions } from '../src/utils/indexedGeometry';
import {
  DYNAMIC_PLATE_ORDERING,
  VOXL_PLATE_ORDERING_EXTENSION,
  VOXL_PLATE_ORIGIN_EXTENSION,
  readPlateOrdering,
  readPlateOriginMode,
} from '../src/features/scene/plates/plateCascade';
import { computePlateFrames, plateSliceScope, resolveModelPlateId, type PlateSliceScope } from '../src/features/scene/plates/plateLayout';
import type {
  BuildVoxlDocumentInput,
  PrecompressedChunk,
  VoxlDocumentV1,
  VoxlModelEntry,
  VoxlModelRuntimeLike,
} from '../src/features/scene/voxl/types';
import type {
  DragonfruitImportFormat,
  Roots,
  Trunk,
  Branch,
  Leaf,
  Brace,
  Knot,
  Vec3,
  Kickstand,
  BezierSegment,
  Segment,
} from '../src/supports/types';
import type { KickstandBuildResult } from '../src/supports/SupportTypes/Kickstand/types';
import type { AaPreset } from '../src/features/slicing/autoAaPhysics';
import type { SceneSliceModelInput } from './cli/sceneSliceMesh';
import { removeModelFromDocument } from './cli/sceneRemoveModel';
import type { RaftSettings } from '../src/supports/Rafts/Crenelated/RaftTypes';

/** A fresh scratch directory under the OS temp dir (not `/tmp`, which Windows lacks). */
function makeTempDir(prefix: string): string {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

/** The release build of the Rust CLI beside this script, with the platform's extension. */
function rustCliPath(): string {
  const exe = process.platform === 'win32' ? 'dragonfruit-cli.exe' : 'dragonfruit-cli';
  return resolve(dirname(fileURLToPath(import.meta.url)), '../rust/dragonfruit-cli/target/release', exe);
}

// ---------------------------------------------------------------------------
// VOXL File I/O
// ---------------------------------------------------------------------------

// Pre-decoded embedded mesh bytes (STL) from the most recently loaded VOXL,
// keyed by model id. Populated by loadVoxl for `embedded-chunk`/`embedded-file`
// models; the slice path prefers these over hitting the filesystem.
let LOADED_MESH_BYTES = new Map<string, Uint8Array>();
// Pre-decoded full-resolution original mesh bytes (ORIG chunk), keyed by model
// id. Present only for VOXLs saved with "Save original model along with
// decimated"; the slice path prefers these over the decimated MESH bytes so it
// slices the same geometry the GUI would.
let LOADED_ORIG_BYTES = new Map<string, Uint8Array>();
// The same originals as stored (compressed), keyed by model id, so a save writes
// them back as they were instead of inflating and recompressing them.
let LOADED_ORIG_CHUNKS = new Map<string, PrecompressedChunk>();
// Raw BODY chunks (split 3MF bodies), keyed by model id.
let LOADED_BODY_CHUNKS = new Map<string, Uint8Array>();
async function loadVoxl(path: string): Promise<VoxlDocumentV1> {
  const raw = readFileSync(path);
  const result = await parseVoxlAuto(raw);
  LOADED_MESH_BYTES = result.meshBytes;
  LOADED_ORIG_BYTES = result.originalMeshBytes ?? new Map();
  LOADED_ORIG_CHUNKS = result.originalMeshChunks ?? new Map();
  LOADED_BODY_CHUNKS = result.bodyChunks ?? new Map();
  return result.document;
}

/**
 * Give `copyId` the geometry `sourceId` was loaded with: its mesh, its original
 * and its split bodies. A copy has a new id, and the save looks geometry up by
 * id, so without this it is written with no mesh at all. Sharing the bytes also
 * lets the writer store the copy's mesh in the source's chunk.
 */
function shareLoadedGeometry(sourceId: string, copyId: string): void {
  const mesh = LOADED_MESH_BYTES.get(sourceId);
  if (mesh) LOADED_MESH_BYTES.set(copyId, mesh);
  const original = LOADED_ORIG_BYTES.get(sourceId);
  if (original) LOADED_ORIG_BYTES.set(copyId, original);
  const originalChunk = LOADED_ORIG_CHUNKS.get(sourceId);
  if (originalChunk) LOADED_ORIG_CHUNKS.set(copyId, originalChunk);
  const bodies = LOADED_BODY_CHUNKS.get(sourceId);
  if (bodies) LOADED_BODY_CHUNKS.set(copyId, bodies);
}

type VoxlSaveSource = {
  input: BuildVoxlDocumentInput;
  meshBytes: Map<number, Uint8Array>;
  sha256: Map<number, string>;
  originals: Map<number, PrecompressedChunk>;
};

/**
 * Adapt the in-memory V1-shaped document to the V2 writer's input, handing back
 * everything `loadVoxl` read (ADR-0045 rule 6: a CLI save keeps every field).
 *
 * The writer keys pre-decoded mesh bytes, their hashes and the originals by model
 * *index*; `loadVoxl` holds them by model *id*. A model with no loaded bytes keeps
 * its `mesh` ref unchanged (the writer emits no MESH chunk for its index). The
 * hashes are what let the writer store a mesh several models share only once.
 */
function toBuildInput(doc: VoxlDocumentV1): VoxlSaveSource {
  const meshBytes = new Map<number, Uint8Array>();
  const sha256 = new Map<number, string>();
  const originals = new Map<number, PrecompressedChunk>();
  const models: VoxlModelRuntimeLike[] = doc.models.map((model, index) => {
    const bytes = LOADED_MESH_BYTES.get(model.id);
    if (bytes) {
      meshBytes.set(index, bytes);
      sha256.set(index, createHash('sha256').update(bytes).digest('hex'));
    }
    const original = LOADED_ORIG_CHUNKS.get(model.id);
    if (original) originals.set(index, original);
    const bodyChunk = LOADED_BODY_CHUNKS.get(model.id);
    if (!bodyChunk) return model;
    const { center, bodies } = decodeVoxlBodyChunk(bodyChunk);
    return { ...model, bodies, bodyCenter: center };
  });

  const input: BuildVoxlDocumentInput = {
    models,
    activeModelId: doc.scene.activeModelId,
    selectedModelIds: doc.scene.selectedModelIds,
    plates: doc.scene.plates,
    activePlateId: doc.scene.activePlateId,
    supports: doc.supports,
    extensions: doc.extensions,
    ...(doc.materials ? { materials: doc.materials } : {}),
    meta: {
      generator: doc.meta.generator,
      generatorVersion: doc.meta.generatorVersion,
      printer: doc.meta.printer,
    },
  };

  return { input, meshBytes, sha256, originals };
}

async function saveVoxl(path: string, doc: VoxlDocumentV1): Promise<void> {
  const { input, meshBytes, sha256, originals } = toBuildInput(doc);
  const bytes = await serializeVoxlDocumentV2(input, meshBytes, sha256, {
    precompressedOriginal: originals,
    embedOriginalMesh: true,
  });
  writeFileSync(path, bytes);
}

function createEmptyDoc(): VoxlDocumentV1 {
  const emptySupports: DragonfruitImportFormat = {
    version: 1,
    meta: { source: 'dragonfruit-ts-cli', objectCenter: { x: 0, y: 0, z: 0 } },
    roots: [],
    trunks: [],
    branches: [],
    leaves: [],
    braces: [],
    knots: [],
  };

  const now = new Date().toISOString();
  return {
    magic: 'VOXL',
    version: 1,
    meta: {
      generator: 'dragonfruit-ts-cli',
      createdAt: now,
      updatedAt: now,
      units: 'mm',
      coordinateSystem: 'right-handed-z-up',
    },
    scene: { activeModelId: null, selectedModelIds: [] },
    models: [],
    supports: emptySupports,
  };
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function parseVec3(s: string): Vec3 {
  const parts = s.split(',').map((p) => parseFloat(p.trim()));
  if (parts.length !== 3 || parts.some(isNaN)) {
    throw new Error(`Expected x,y,z got '${s}'`);
  }
  return { x: parts[0], y: parts[1], z: parts[2] };
}

/**
 * Short flags and old spellings, by the name the commands read. `--o` was the
 * only spelling of the output flag until `-o` and `--output` worked, so scripts
 * that still pass it keep working.
 */
const FLAG_ALIASES: Record<string, string> = { o: 'output' };

/** `--name`, or a single letter such as `-o`. A value like `-10,20,0` is not a flag. */
function isFlag(arg: string): boolean {
  return arg.startsWith('--') || /^-[A-Za-z]$/.test(arg);
}

/**
 * A kickstand's id. Scenes store the whole build result; a bare kickstand is
 * matched too, as the CLI always has.
 */
function kickstandId(k: KickstandBuildResult | Kickstand): string | undefined {
  return 'kickstand' in k ? k.kickstand?.id : k.id;
}

function parseArgs(argv: string[]): { command: string; subcommand: string; positional: string[]; flags: Record<string, string | boolean> } {
  const command = argv[0] ?? '';
  const subcommand = argv[1] ?? '';
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  let i = 2;
  while (i < argv.length) {
    const arg = argv[i];
    if (isFlag(arg)) {
      const name = arg.replace(/^--?/, '');
      const key = FLAG_ALIASES[name] ?? name;
      const next = argv[i + 1];
      if (next && !isFlag(next)) {
        flags[key] = next;
        i += 2;
      } else {
        flags[key] = true;
        i += 1;
      }
    } else {
      positional.push(arg);
      i += 1;
    }
  }

  return { command, subcommand, positional, flags };
}

function requireFlag(flags: Record<string, string | boolean>, key: string): string {
  const val = flags[key];
  if (val === undefined || val === true) {
    throw new Error(`Missing required flag: --${key}`);
  }
  return val as string;
}

function optionalFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  if (val === true || val === undefined) return undefined;
  return val as string;
}

/** Reads and parses the JSON file a flag names, if the flag was given. */
function readJsonFlag(flags: Record<string, string | boolean>, key: string): unknown {
  const path = optionalFlag(flags, key);
  if (path === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(resolve(path), 'utf-8')) as unknown;
  } catch (err) {
    throw new Error(`--${key} ${path}: ${(err as Error).message}`);
  }
}

function jsonOutput(flags: Record<string, string | boolean>): boolean {
  return flags['json'] === true;
}

// ---------------------------------------------------------------------------
// Scene commands
// ---------------------------------------------------------------------------

async function sceneCreate(args: ReturnType<typeof parseArgs>): Promise<void> {
  const output = requireFlag(args.flags, 'output');
  const doc = createEmptyDoc();
  await saveVoxl(output, doc);
  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ created: output }, null, 2));
  } else {
    console.error(`scene create: ${output}`);
  }
}

async function sceneAddModel(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene add-model <scene.voxl> --mesh <path>');

  const doc = await loadVoxl(voxlPath);
  const meshPath = requireFlag(args.flags, 'mesh');
  const name = optionalFlag(args.flags, 'name') ?? basename(meshPath, '.stl');
  const posStr = optionalFlag(args.flags, 'position');
  const rotStr = optionalFlag(args.flags, 'rotate');
  const scaleStr = optionalFlag(args.flags, 'scale');

  const position = posStr ? parseVec3(posStr) : { x: 0, y: 0, z: 0 };
  const rotation = rotStr ? parseVec3(rotStr) : { x: 0, y: 0, z: 0 };
  const scale = scaleStr ? parseVec3(scaleStr) : { x: 1, y: 1, z: 1 };

  let fileSizeBytes: number | undefined;
  try { fileSizeBytes = statSync(meshPath).size; } catch { /* ignore */ }

  const model: VoxlModelEntry = {
    id: uuidv4(),
    name,
    visible: true,
    color: '#a3a3a3',
    polygonCount: 0,
    fileSizeBytes,
    transform: { position, rotation, scale },
    mesh: { mode: 'external-file', fileName: basename(meshPath) },
  };

  doc.models.push(model);
  doc.scene.activeModelId = model.id;
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify(model, null, 2));
  } else {
    console.error(`add-model: '${name}' id=${model.id}`);
  }
}

async function sceneRemoveModel(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene remove-model <scene.voxl> --id <id>');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');

  const before = doc.models.length;
  removeModelFromDocument(doc, id);

  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ removed: id, models_before: before, models_after: doc.models.length }, null, 2));
  } else {
    console.error(`remove-model: ${id}`);
  }
}

async function sceneListModels(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene list-models <scene.voxl>');

  const doc = await loadVoxl(voxlPath);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({
      count: doc.models.length,
      activeModelId: doc.scene.activeModelId,
      models: doc.models.map((m) => ({
        id: m.id,
        name: m.name,
        visible: m.visible,
        mesh: m.mesh.fileName ?? m.mesh.mode,
        transform: m.transform,
      })),
    }, null, 2));
  } else {
    console.error(`${doc.models.length} models:`);
    for (const m of doc.models) {
      const p = m.transform.position;
      console.error(`  ${m.id} '${m.name}' pos=(${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)})`);
    }
  }
}

async function sceneTransformModel(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene transform-model <scene.voxl> --id <id>');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');
  const model = doc.models.find((m) => m.id === id);
  if (!model) throw new Error(`Model '${id}' not found`);

  const posStr = optionalFlag(args.flags, 'position');
  const rotStr = optionalFlag(args.flags, 'rotate');
  const scaleStr = optionalFlag(args.flags, 'scale');

  if (posStr) model.transform.position = parseVec3(posStr);
  if (rotStr) model.transform.rotation = parseVec3(rotStr);
  if (scaleStr) model.transform.scale = parseVec3(scaleStr);

  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ id, transform: model.transform }, null, 2));
  } else {
    console.error(`transform-model: ${id}`);
  }
}

async function sceneDuplicate(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene duplicate <scene.voxl> --id <id>');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');
  const count = parseInt(optionalFlag(args.flags, 'count') ?? '1', 10);
  const offsetStr = optionalFlag(args.flags, 'offset') ?? '20,0,0';
  const offset = parseVec3(offsetStr);

  const source = doc.models.find((m) => m.id === id);
  if (!source) throw new Error(`Model '${id}' not found`);

  const newIds: string[] = [];
  for (let i = 1; i <= count; i++) {
    const copy: VoxlModelEntry = JSON.parse(JSON.stringify(source));
    copy.id = uuidv4();
    copy.name = `${source.name} (${i})`;
    copy.transform.position.x += offset.x * i;
    copy.transform.position.y += offset.y * i;
    copy.transform.position.z += offset.z * i;
    shareLoadedGeometry(source.id, copy.id);
    doc.models.push(copy);
    newIds.push(copy.id);
  }

  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ duplicated: newIds }, null, 2));
  } else {
    console.error(`duplicate: ${id} x${count} -> ${newIds.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Support commands — manipulates DragonfruitImportFormat inside VOXL
// ---------------------------------------------------------------------------

async function supportAddTrunk(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-trunk <scene.voxl> --model-id <id> --position x,y,z');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const posStr = requireFlag(args.flags, 'position');
  const pos = parseVec3(posStr);
  const diameter = parseFloat(optionalFlag(args.flags, 'diameter') ?? '2.0');

  const rootId = uuidv4();
  const trunkId = uuidv4();
  const segmentId = uuidv4();

  const root: Roots = {
    id: rootId,
    modelId,
    transform: { pos, rot: { x: 0, y: 0, z: 0, w: 1 } },
    diameter,
    diskHeight: 0.3,
    coneHeight: 1.0,
  };

  const trunk: Trunk = {
    id: trunkId,
    modelId,
    rootId,
    segments: [{
      id: segmentId,
      diameter,
      topJoint: undefined,
      bottomJoint: undefined,
    }],
  };

  doc.supports.roots.push(root);
  doc.supports.trunks.push(trunk);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ trunk_id: trunkId, root_id: rootId, position: pos }, null, 2));
  } else {
    console.error(`add-trunk: ${trunkId} at (${pos.x},${pos.y},${pos.z})`);
  }
}

async function supportAddBranch(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-branch <scene.voxl> --model-id <id> --parent-knot-id <id>');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const parentKnotId = requireFlag(args.flags, 'parent-knot-id');
  const diameter = parseFloat(optionalFlag(args.flags, 'diameter') ?? '1.0');

  const branchId = uuidv4();
  const segmentId = uuidv4();

  const branch: Branch = {
    id: branchId,
    modelId,
    parentKnotId,
    segments: [{
      id: segmentId,
      diameter,
      topJoint: undefined,
      bottomJoint: undefined,
    }],
  };

  doc.supports.branches.push(branch);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ branch_id: branchId }, null, 2));
  } else {
    console.error(`add-branch: ${branchId} on knot ${parentKnotId}`);
  }
}

async function supportAddLeaf(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-leaf <scene.voxl> --model-id <id> --parent-knot-id <id> --contact x,y,z --normal x,y,z');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const parentKnotId = requireFlag(args.flags, 'parent-knot-id');
  const contact = parseVec3(requireFlag(args.flags, 'contact'));
  const normal = parseVec3(optionalFlag(args.flags, 'normal') ?? '0,0,-1');
  const tipDiameter = parseFloat(optionalFlag(args.flags, 'tip-diameter') ?? '0.3');

  const leafId = uuidv4();
  const leaf: Leaf = {
    id: leafId,
    modelId,
    parentKnotId,
    contactCone: {
      pos: contact,
      normal,
      tipDiameterMm: tipDiameter,
      bodyDiameterMm: tipDiameter + 0.5,
      contactLengthMm: 0.3,
      bodyLengthMm: 1.0,
    } as any,
  };

  doc.supports.leaves.push(leaf);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ leaf_id: leafId }, null, 2));
  } else {
    console.error(`add-leaf: ${leafId}`);
  }
}

async function supportAddBrace(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-brace <scene.voxl> --model-id <id> --start-knot <id> --end-knot <id>');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const startKnotId = requireFlag(args.flags, 'start-knot');
  const endKnotId = requireFlag(args.flags, 'end-knot');
  const diameter = parseFloat(optionalFlag(args.flags, 'diameter') ?? '0.5');

  const braceId = uuidv4();
  const brace: Brace = {
    id: braceId,
    modelId,
    startKnotId,
    endKnotId,
    profile: { diameter },
  };

  doc.supports.braces.push(brace);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ brace_id: braceId }, null, 2));
  } else {
    console.error(`add-brace: ${braceId} (${startKnotId} <-> ${endKnotId})`);
  }
}

async function supportAddKnot(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-knot <scene.voxl> --parent-shaft-id <id> --position x,y,z');

  const doc = await loadVoxl(voxlPath);
  const parentShaftId = requireFlag(args.flags, 'parent-shaft-id');
  const pos = parseVec3(requireFlag(args.flags, 'position'));
  const t = parseFloat(optionalFlag(args.flags, 't') ?? '0.5');

  const knotId = uuidv4();
  const knot: Knot = {
    id: knotId,
    parentShaftId,
    t,
    pos,
  };

  doc.supports.knots.push(knot);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ knot_id: knotId }, null, 2));
  } else {
    console.error(`add-knot: ${knotId} on shaft ${parentShaftId} at t=${t}`);
  }
}

async function supportRemove(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support remove <scene.voxl> --id <id>');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');
  const s = doc.supports;

  // Cascading remove — mirrors state.ts removeTrunk/removeBranch logic
  const cascadeRemoveByShaftIds = (shaftIds: string[]) => {
    // Collect knots on these shafts
    const knotIds = s.knots.filter((k) => shaftIds.includes(k.parentShaftId)).map((k) => k.id);
    s.knots = s.knots.filter((k) => !shaftIds.includes(k.parentShaftId));
    // Collect branches hanging off those knots, then recurse
    const branchIds = s.branches.filter((b) => knotIds.includes(b.parentKnotId)).map((b) => b.id);
    s.branches = s.branches.filter((b) => !knotIds.includes(b.parentKnotId));
    s.leaves = s.leaves.filter((l) => !knotIds.includes(l.parentKnotId));
    s.braces = s.braces.filter((b) => !knotIds.includes(b.startKnotId) && !knotIds.includes(b.endKnotId));
    if (s.kickstands) s.kickstands = s.kickstands.filter((k) => !knotIds.includes(k.hostKnot?.id));
    // Recurse: branches are shafts too
    if (branchIds.length > 0) cascadeRemoveByShaftIds(branchIds);
  };

  const removedRoot = s.roots.find((r) => r.id === id);
  const removedTrunk = !removedRoot ? s.trunks.find((t) => t.id === id) : undefined;
  const removedBranch = !removedRoot && !removedTrunk ? s.branches.find((b) => b.id === id) : undefined;

  if (removedRoot) {
    const trunkIds = s.trunks.filter((t) => t.rootId === id).map((t) => t.id);
    s.roots = s.roots.filter((r) => r.id !== id);
    s.trunks = s.trunks.filter((t) => t.rootId !== id);
    cascadeRemoveByShaftIds(trunkIds);
  } else if (removedTrunk) {
    s.trunks = s.trunks.filter((t) => t.id !== id);
    // Also remove the root that owns this trunk
    s.roots = s.roots.filter((r) => r.id !== removedTrunk.rootId);
    cascadeRemoveByShaftIds([id]);
  } else if (removedBranch) {
    s.branches = s.branches.filter((b) => b.id !== id);
    cascadeRemoveByShaftIds([id]);
  } else {
    // Simple remove for leaf, brace, knot, kickstand
    s.leaves = s.leaves.filter((l) => l.id !== id);
    s.braces = s.braces.filter((b) => b.id !== id);
    s.knots = s.knots.filter((k) => k.id !== id);
    if (s.kickstands) s.kickstands = s.kickstands.filter((k) => kickstandId(k) !== id);
  }

  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ removed: id }, null, 2));
  } else {
    console.error(`remove: ${id}`);
  }
}

async function supportList(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support list <scene.voxl>');

  const doc = await loadVoxl(voxlPath);
  const s = doc.supports;

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({
      roots: s.roots.length,
      trunks: s.trunks.length,
      branches: s.branches.length,
      leaves: s.leaves.length,
      braces: s.braces.length,
      knots: s.knots.length,
      kickstands: s.kickstands?.length ?? 0,
      supports: s,
    }, null, 2));
  } else {
    const total = s.roots.length + s.trunks.length + s.branches.length +
      s.leaves.length + s.braces.length + s.knots.length + (s.kickstands?.length ?? 0);
    console.error(`${total} support elements:`);
    console.error(`  ${s.roots.length} roots, ${s.trunks.length} trunks, ${s.branches.length} branches`);
    console.error(`  ${s.leaves.length} leaves, ${s.braces.length} braces, ${s.knots.length} knots`);
    if (s.kickstands?.length) console.error(`  ${s.kickstands.length} kickstands`);
  }
}

// ---------------------------------------------------------------------------
// Scene load/save (raw VOXL dump)
// ---------------------------------------------------------------------------

async function sceneLoad(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene load <scene.voxl>');

  const doc = await loadVoxl(voxlPath);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify(doc, null, 2));
  } else {
    console.error(`scene: ${doc.models.length} models, generator=${doc.meta.generator}`);
    console.error(`  created: ${doc.meta.createdAt}`);
    const s = doc.supports;
    const total = s.roots.length + s.trunks.length + s.branches.length +
      s.leaves.length + s.braces.length + s.knots.length;
    console.error(`  supports: ${total} elements`);
  }
}

// ---------------------------------------------------------------------------
// Support update — patch fields on any support element by ID
// ---------------------------------------------------------------------------

async function supportUpdate(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support update <scene.voxl> --id <id> [--diameter N] [--position x,y,z] [--tip-diameter N]');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');
  const s = doc.supports;
  let found = false;

  const diameterStr = optionalFlag(args.flags, 'diameter');
  const positionStr = optionalFlag(args.flags, 'position');
  const tipDiameterStr = optionalFlag(args.flags, 'tip-diameter');
  const heightStr = optionalFlag(args.flags, 'height');

  // Search across all collections
  for (const root of s.roots) {
    if (root.id === id) {
      if (diameterStr) root.diameter = parseFloat(diameterStr);
      if (positionStr) root.transform.pos = parseVec3(positionStr);
      found = true; break;
    }
  }
  if (!found) for (const trunk of s.trunks) {
    if (trunk.id === id) {
      if (diameterStr && trunk.segments.length > 0) trunk.segments[0].diameter = parseFloat(diameterStr);
      found = true; break;
    }
  }
  if (!found) for (const branch of s.branches) {
    if (branch.id === id) {
      if (diameterStr && branch.segments.length > 0) branch.segments[0].diameter = parseFloat(diameterStr);
      found = true; break;
    }
  }
  if (!found) for (const leaf of s.leaves) {
    if (leaf.id === id) {
      if (tipDiameterStr && leaf.contactCone) (leaf.contactCone as any).tipDiameterMm = parseFloat(tipDiameterStr);
      found = true; break;
    }
  }
  if (!found) for (const brace of s.braces) {
    if (brace.id === id) {
      if (diameterStr) brace.profile.diameter = parseFloat(diameterStr);
      found = true; break;
    }
  }
  if (!found) for (const knot of s.knots) {
    if (knot.id === id) {
      if (positionStr) knot.pos = parseVec3(positionStr);
      found = true; break;
    }
  }
  if (!found) for (const k of s.kickstands ?? []) {
    if (kickstandId(k) === id) {
      found = true; break;
    }
  }

  if (!found) throw new Error(`Support element '${id}' not found`);

  await saveVoxl(voxlPath, doc);
  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ updated: id }, null, 2));
  } else {
    console.error(`update: ${id}`);
  }
}

// ---------------------------------------------------------------------------
// Scene group / ungroup — stored in VOXL extensions
// ---------------------------------------------------------------------------

type VoxlGroup = { id: string; name: string; modelIds: string[] };

function getGroups(doc: VoxlDocumentV1): VoxlGroup[] {
  return (doc.extensions?.groups as VoxlGroup[] | undefined) ?? [];
}

function setGroups(doc: VoxlDocumentV1, groups: VoxlGroup[]): void {
  doc.extensions = { ...doc.extensions, groups };
}

async function sceneGroup(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene group <scene.voxl> --ids id1,id2 [--name "Group"]');

  const doc = await loadVoxl(voxlPath);
  const idsStr = requireFlag(args.flags, 'ids');
  const modelIds = idsStr.split(',').map((s) => s.trim());
  const name = optionalFlag(args.flags, 'name') ?? 'Group';
  const groupId = uuidv4();

  const groups = getGroups(doc);
  groups.push({ id: groupId, name, modelIds });
  setGroups(doc, groups);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ group_id: groupId, name, modelIds }, null, 2));
  } else {
    console.error(`group: ${groupId} '${name}' with ${modelIds.length} models`);
  }
}

async function sceneUngroup(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene ungroup <scene.voxl> --group-id <id>');

  const doc = await loadVoxl(voxlPath);
  const groupId = requireFlag(args.flags, 'group-id');
  const groups = getGroups(doc).filter((g) => g.id !== groupId);
  setGroups(doc, groups);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ ungrouped: groupId }, null, 2));
  } else {
    console.error(`ungroup: ${groupId}`);
  }
}

async function sceneListGroups(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene list-groups <scene.voxl>');

  const doc = await loadVoxl(voxlPath);
  const groups = getGroups(doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ groups }, null, 2));
  } else {
    console.error(`${groups.length} groups:`);
    for (const g of groups) {
      console.error(`  ${g.id} '${g.name}' [${g.modelIds.join(', ')}]`);
    }
  }
}

// ---------------------------------------------------------------------------
// Scene center-xy — wraps useModelTransform.ts centerXY logic
// ---------------------------------------------------------------------------

async function sceneCenterXY(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene center-xy <scene.voxl> --id <model-id>');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');
  const model = doc.models.find((m) => m.id === id);
  if (!model) throw new Error(`Model '${id}' not found`);

  const oldX = model.transform.position.x;
  const oldY = model.transform.position.y;
  model.transform.position.x = 0;
  model.transform.position.y = 0;

  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({
      id,
      position: model.transform.position,
      moved: { dx: -oldX, dy: -oldY },
    }, null, 2));
  } else {
    console.error(`center-xy: ${id} (${oldX.toFixed(1)},${oldY.toFixed(1)}) -> (0, 0)`);
  }
}

// ---------------------------------------------------------------------------
// Support straighten-segment — bezier→straight (wraps toggleSegmentCurve logic)
// ---------------------------------------------------------------------------

async function supportStraightenSegment(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support straighten-segment <scene.voxl> --id <segment-id>');

  const doc = await loadVoxl(voxlPath);
  const segId = requireFlag(args.flags, 'id');
  const s = doc.supports;
  let found = false;

  const straighten = (segments: Segment[]) => {
    for (const segment of segments) {
      if (segment.id === segId) {
        // Remove bezier fields, set to straight
        const seg: Partial<BezierSegment> = segment as BezierSegment;
        delete seg.type;
        delete seg.controlPoint1;
        delete seg.controlPoint2;
        delete seg.startTangent;
        delete seg.endTangent;
        delete seg.tension;
        delete seg.bias;
        delete seg.resolution;
        found = true;
        return;
      }
    }
  };

  for (const trunk of s.trunks) straighten(trunk.segments);
  if (!found) for (const branch of s.branches) straighten(branch.segments);
  if (!found) for (const twig of s.twigs ?? []) straighten(twig.segments ?? []);
  if (!found) for (const stick of s.sticks ?? []) straighten(stick.segments ?? []);

  if (!found) throw new Error(`Segment '${segId}' not found`);

  await saveVoxl(voxlPath, doc);
  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ straightened: segId }, null, 2));
  } else {
    console.error(`straighten-segment: ${segId}`);
  }
}

// ---------------------------------------------------------------------------
// Support add-twig — model-to-model contact via disks
// ---------------------------------------------------------------------------

async function supportAddTwig(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-twig <scene.voxl> --model-id <id> --contact-a x,y,z --contact-b x,y,z');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const contactA = parseVec3(requireFlag(args.flags, 'contact-a'));
  const contactB = parseVec3(requireFlag(args.flags, 'contact-b'));
  const diameter = parseFloat(optionalFlag(args.flags, 'diameter') ?? '0.5');

  const twigId = uuidv4();
  const twig = {
    id: twigId,
    modelId,
    segments: [{ id: uuidv4(), diameter }],
    contactDiskA: {
      id: uuidv4(), pos: contactA,
      surfaceNormal: { x: 0, y: 0, z: -1 }, coneAxis: { x: 0, y: 0, z: 1 },
      profile: { type: 'default' }, contactDiameterMm: diameter,
    },
    contactDiskB: {
      id: uuidv4(), pos: contactB,
      surfaceNormal: { x: 0, y: 0, z: -1 }, coneAxis: { x: 0, y: 0, z: 1 },
      profile: { type: 'default' }, contactDiameterMm: diameter,
    },
  };

  if (!doc.supports.twigs) (doc.supports as any).twigs = [];
  (doc.supports as any).twigs.push(twig);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ twig_id: twigId }, null, 2));
  } else {
    console.error(`add-twig: ${twigId}`);
  }
}

// ---------------------------------------------------------------------------
// Support add-stick — model-to-model contact via cones
// ---------------------------------------------------------------------------

async function supportAddStick(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-stick <scene.voxl> --model-id <id> --contact-a x,y,z --contact-b x,y,z');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const contactA = parseVec3(requireFlag(args.flags, 'contact-a'));
  const contactB = parseVec3(requireFlag(args.flags, 'contact-b'));
  const diameter = parseFloat(optionalFlag(args.flags, 'diameter') ?? '0.5');
  const tipDiameter = parseFloat(optionalFlag(args.flags, 'tip-diameter') ?? '0.3');

  const stickId = uuidv4();
  const makeCone = (pos: Vec3) => ({
    pos, normal: { x: 0, y: 0, z: -1 },
    tipDiameterMm: tipDiameter, bodyDiameterMm: diameter,
    contactLengthMm: 0.3, bodyLengthMm: 1.0,
  });

  const stick = {
    id: stickId,
    modelId,
    segments: [{ id: uuidv4(), diameter }],
    contactConeA: makeCone(contactA),
    contactConeB: makeCone(contactB),
  };

  if (!doc.supports.sticks) (doc.supports as any).sticks = [];
  (doc.supports as any).sticks.push(stick);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ stick_id: stickId }, null, 2));
  } else {
    console.error(`add-stick: ${stickId}`);
  }
}

// ---------------------------------------------------------------------------
// Support add-kickstand / remove-kickstand
// ---------------------------------------------------------------------------

async function supportAddKickstand(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: support add-kickstand <scene.voxl> --model-id <id> --base x,y,z --host-knot-id <id> --host-segment-id <id>');

  const doc = await loadVoxl(voxlPath);
  const modelId = requireFlag(args.flags, 'model-id');
  const basePos = parseVec3(requireFlag(args.flags, 'base'));
  const hostKnotId = requireFlag(args.flags, 'host-knot-id');
  const hostSegmentId = requireFlag(args.flags, 'host-segment-id');
  const diameter = parseFloat(optionalFlag(args.flags, 'diameter') ?? '1.5');

  const rootId = uuidv4();
  const kickstandId = uuidv4();

  const root = {
    id: rootId, modelId,
    transform: { pos: basePos, rot: { x: 0, y: 0, z: 0, w: 1 } },
    diameter, diskHeight: 0.3, coneHeight: 1.0,
  };

  const hostKnot = {
    id: hostKnotId,
    parentShaftId: hostSegmentId,
    pos: basePos, // placeholder — real position computed by GUI
  };

  const kickstand = {
    root, hostKnot,
    kickstand: {
      id: kickstandId, modelId,
      rootId, hostKnotId, hostSegmentId,
      hostMinT: 0,
      segments: [{ id: uuidv4(), diameter }],
      profile: {
        bodyDiameterMm: diameter,
        terminalStartDiameterMm: diameter * 0.8,
        terminalEndDiameterMm: diameter * 0.5,
      },
    },
  };

  if (!doc.supports.kickstands) (doc.supports as any).kickstands = [];
  (doc.supports as any).kickstands.push(kickstand);
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ kickstand_id: kickstandId, root_id: rootId }, null, 2));
  } else {
    console.error(`add-kickstand: ${kickstandId}`);
  }
}

// ---------------------------------------------------------------------------
// Scene place-on-platform — needs STL bbox Z
// ---------------------------------------------------------------------------

async function scenePlace(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene place-on-platform <scene.voxl> --id <model-id> --mesh-dir <dir>');

  const doc = await loadVoxl(voxlPath);
  const id = requireFlag(args.flags, 'id');
  const meshDir = optionalFlag(args.flags, 'mesh-dir') ?? dirname(resolve(voxlPath));
  const model = doc.models.find((m) => m.id === id);
  if (!model) throw new Error(`Model '${id}' not found`);

  const meshFileName = model.mesh.fileName ?? model.name + '.stl';
  const candidates = [resolve(meshDir, meshFileName), meshFileName, resolve(meshFileName)];
  let meshPath: string | null = null;
  for (const c of candidates) {
    try { statSync(c); meshPath = c; break; } catch { /* next */ }
  }
  if (!meshPath) throw new Error(`Mesh not found: ${candidates.join(', ')}`);

  const { positions } = loadBinaryStl(meshPath);
  let minZ = Infinity;
  for (let i = 2; i < positions.length; i += 3) {
    if (positions[i] < minZ) minZ = positions[i];
  }

  const oldZ = model.transform.position.z;
  model.transform.position.z = -minZ;
  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({ id, position: model.transform.position, mesh_min_z: minZ }, null, 2));
  } else {
    console.error(`place-on-platform: ${id} z=${oldZ.toFixed(2)} -> ${(-minZ).toFixed(2)} (mesh minZ=${minZ.toFixed(2)})`);
  }
}

// ---------------------------------------------------------------------------
// Scene export-stl — merge models + shell out to Rust mesh export-stl
// ---------------------------------------------------------------------------

async function sceneExportStl(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene export-stl <scene.voxl> -o <output.stl> --mesh-dir <dir>');

  const doc = await loadVoxl(voxlPath);
  const output = requireFlag(args.flags, 'output');
  const meshDir = optionalFlag(args.flags, 'mesh-dir') ?? dirname(resolve(voxlPath));
  const visibleModels = doc.models.filter((m) => m.visible);
  if (visibleModels.length === 0) throw new Error('No visible models');

  // Merge all model meshes with their transforms
  const meshes: IndexedMeshArrays[] = [];
  for (const model of visibleModels) {
    const meshFileName = model.mesh.fileName ?? model.name + '.stl';
    const candidates = [resolve(meshDir, meshFileName), meshFileName, resolve(meshFileName)];
    let meshPath: string | null = null;
    for (const c of candidates) {
      try { statSync(c); meshPath = c; break; } catch { /* next */ }
    }
    if (!meshPath) throw new Error(`Mesh not found for '${model.name}': ${candidates.join(', ')}`);

    const mesh = loadBinaryStl(meshPath);
    applyVoxlTransform(mesh.positions, model.transform);
    meshes.push(mesh);
  }

  // Merge + write mesh.dfim
  const merged = mergeIndexedMeshes(meshes);

  const tmpDir = makeTempDir('df-export-stl-');
  try {
    writeFileSync(resolve(tmpDir, 'mesh.dfim'), encodeDfim(merged));

    // Shell out to Rust CLI
    execFileSync(rustCliPath(), ['mesh', 'export-stl', '-i', tmpDir, '-o', resolve(output)], { stdio: 'inherit' });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({
      output: resolve(output),
      models: visibleModels.length,
      triangles: merged.index.length / 3,
    }, null, 2));
  }
}

// ---------------------------------------------------------------------------
// Scene arrange — wraps highPrecisionArrange (same algo as GUI)
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { quaternionFromGlobalEuler } from '../src/utils/rotation';
import {
  computeHighPrecisionArrangeUpdates,
  type ArrangeModel,
  type HullCacheEntry,
  type HighPrecisionArrangeInput,
} from '../src/features/scene/arrange/highPrecisionArrange';
import type { ArrangeAnchorMode } from '../src/components/controls/ArrangePanel';

async function sceneArrange(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) throw new Error('Usage: scene arrange <scene.voxl> [--spacing 2] [--build-width-mm 218] [--build-depth-mm 122] [--mesh-dir <dir>]');

  const doc = await loadVoxl(voxlPath);
  const meshDir = optionalFlag(args.flags, 'mesh-dir') ?? dirname(resolve(voxlPath));
  const spacing = parseFloat(optionalFlag(args.flags, 'spacing') ?? '2.0');
  const plateW = parseFloat(optionalFlag(args.flags, 'build-width-mm') ?? '218.0');
  const plateD = parseFloat(optionalFlag(args.flags, 'build-depth-mm') ?? '122.0');
  const anchorMode = (optionalFlag(args.flags, 'anchor') ?? 'center') as ArrangeAnchorMode;

  const visibleModels = doc.models.filter((m) => m.visible);
  if (visibleModels.length === 0) throw new Error('No visible models to arrange');

  // Build ArrangeModel[] for the existing arrange algo
  const arrangeModels: ArrangeModel[] = [];
  const geometryCache = new Map<string, { geom: THREE.BufferGeometry; center: THREE.Vector3 }>();

  for (const model of visibleModels) {
    const meshFileName = model.mesh.fileName ?? model.name + '.stl';
    const candidates = [resolve(meshDir, meshFileName), meshFileName, resolve(meshFileName)];
    let meshPath: string | null = null;
    for (const c of candidates) {
      try { statSync(c); meshPath = c; break; } catch { /* next */ }
    }
    if (!meshPath) throw new Error(`Mesh not found for '${model.name}': ${candidates.join(', ')}`);

    // Cache geometry per mesh file (duplicates share the same geometry)
    let cached = geometryCache.get(meshPath);
    if (!cached) {
      const geom = geometryFromIndexedMesh(loadBinaryStl(meshPath));
      geom.computeBoundingSphere();
      const bb = geom.boundingBox!;
      const center = new THREE.Vector3();
      bb.getCenter(center);
      cached = { geom, center };
      geometryCache.set(meshPath, cached);
    }

    const t = model.transform;
    const arrangeModel: ArrangeModel = {
      id: model.id,
      visible: model.visible,
      transform: {
        position: new THREE.Vector3(t.position.x, t.position.y, t.position.z),
        rotation: new THREE.Euler(t.rotation.x, t.rotation.y, t.rotation.z, 'XYZ'),
        scale: new THREE.Vector3(t.scale.x, t.scale.y, t.scale.z),
      },
      geometry: {
        center: cached.center,
        geometry: cached.geom,
      },
    };
    arrangeModels.push(arrangeModel);
  }

  console.error(`arrange: ${arrangeModels.length} models on ${plateW}x${plateD}mm plate (anchor=${anchorMode}, spacing=${spacing}mm)`);

  const hullCache = new Map<string, HullCacheEntry>();
  const input: HighPrecisionArrangeInput = {
    visibleModels: arrangeModels,
    sceneModels: arrangeModels,
    widthMm: plateW,
    depthMm: plateD,
    // Positions are written in the frame the scene's are measured in.
    originMode: readPlateOriginMode(doc.extensions?.[VOXL_PLATE_ORIGIN_EXTENSION]) ?? 'center',
    arrangeSpacingMm: spacing,
    arrangeAllowRotateOnZ: false,
    arrangeAnchorMode: anchorMode,
    getArrangeTransform: (model: ArrangeModel) => model.transform,
    hullCache,
  };

  const updates = computeHighPrecisionArrangeUpdates(input);

  // Apply updates back to the VOXL document
  for (const update of updates) {
    const model = doc.models.find((m) => m.id === update.id);
    if (!model) continue;
    model.transform.position.x = update.transform.position.x;
    model.transform.position.y = update.transform.position.y;
    model.transform.position.z = update.transform.position.z;
    model.transform.rotation.x = update.transform.rotation.x;
    model.transform.rotation.y = update.transform.rotation.y;
    model.transform.rotation.z = update.transform.rotation.z;
  }

  await saveVoxl(voxlPath, doc);

  if (jsonOutput(args.flags)) {
    const result = updates.map((u) => ({
      id: u.id,
      name: doc.models.find((m) => m.id === u.id)?.name,
      position: { x: +u.transform.position.x.toFixed(2), y: +u.transform.position.y.toFixed(2), z: +u.transform.position.z.toFixed(2) },
    }));
    console.log(JSON.stringify({ arranged: result, plate: { width: plateW, depth: plateD } }, null, 2));
  } else {
    for (const update of updates) {
      const name = doc.models.find((m) => m.id === update.id)?.name ?? update.id;
      const p = update.transform.position;
      console.error(`  ${name}: (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`);
    }
  }
}

// ---------------------------------------------------------------------------
// Scene slice — merge models from VOXL, shell out to Rust slicer
// ---------------------------------------------------------------------------

/**
 * Load a binary STL as an exactly welded indexed mesh.
 * Same logic as cli.rs load_binary_stl.
 */
function loadBinaryStl(path: string): IndexedMeshArrays {
  return parseBinaryStl(readFileSync(path));
}

function parseBinaryStl(data: Buffer): IndexedMeshArrays {
  if (data.length < 84) throw new Error(`STL file too small: ${data.length} bytes`);

  const numTriangles = data.readUInt32LE(80);
  const expected = 84 + numTriangles * 50;
  if (data.length < expected) throw new Error(`STL truncated: expected ${expected}, got ${data.length}`);

  const positions = new Float32Array(numTriangles * 9);
  let offset = 84;
  let pi = 0;
  for (let t = 0; t < numTriangles; t++) {
    offset += 12; // skip normal
    for (let v = 0; v < 3; v++) {
      positions[pi++] = data.readFloatLE(offset);
      positions[pi++] = data.readFloatLE(offset + 4);
      positions[pi++] = data.readFloatLE(offset + 8);
      offset += 12;
    }
    offset += 2; // attribute byte count
  }
  return weldExactPositions(positions);
}

/**
 * Apply position offset to flat positions in-place.
 * For VOXL scene slicing, rotation/scale in the scene transform are Euler radians.
 * This handles translation; full matrix transform would need quaternion math.
 */
function applyTranslation(positions: Float32Array, tx: number, ty: number, tz: number): void {
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] += tx;
    positions[i + 1] += ty;
    positions[i + 2] += tz;
  }
}

/**
 * Apply full VOXL transform (position + rotation + scale) to flat positions.
 * Same transform pipeline as useIslandManager.ts::prepareTransformedGeom:
 * 1. Center geometry at origin (subtract bbox center)
 * 2. Apply rotation (Euler XYZ radians) + scale via Matrix4
 * 3. Apply position translation
 */
function applyVoxlTransform(
  positions: Float32Array,
  transform: { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number }; scale: { x: number; y: number; z: number } },
): void {
  const { position: pos, rotation: rot, scale: scl } = transform;
  const hasRotation = rot.x !== 0 || rot.y !== 0 || rot.z !== 0;
  const hasScale = scl.x !== 1 || scl.y !== 1 || scl.z !== 1;

  if (!hasRotation && !hasScale) {
    // Translation only — fast path
    if (pos.x !== 0 || pos.y !== 0 || pos.z !== 0) {
      applyTranslation(positions, pos.x, pos.y, pos.z);
    }
    return;
  }

  // Compute bbox center for centering before rotation (matches GUI behavior)
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;

  // Build transform matrix: translate(pos) * rotate(rot) * scale(scl)
  // Same as GUI: Matrix4.compose(position, quaternionFromGlobalEuler(rotation), scale)
  const quaternion = quaternionFromGlobalEuler(rot);
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(pos.x, pos.y, pos.z),
    quaternion,
    new THREE.Vector3(scl.x, scl.y, scl.z),
  );

  const v = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    // Center, then apply matrix
    v.set(positions[i] - cx, positions[i + 1] - cy, positions[i + 2] - cz);
    v.applyMatrix4(matrix);
    positions[i] = v.x;
    positions[i + 1] = v.y;
    positions[i + 2] = v.z;
  }
}

const DFIM_WRITE_CHUNK_BYTES = 64 * 1024 * 1024;

/**
 * Best-effort hand of freed memory back to V8/OS. Only actually does anything when
 * node was started with --expose-gc (the benchmark driver sets that via NODE_OPTIONS);
 * otherwise it's a no-op and V8 reclaims dropped references on its own under pressure.
 * Used to keep the CLI's heap small on low-resource machines — geometry buffers are
 * released the moment the slicing engine no longer needs them.
 */
function releaseHeap(): void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === 'function') g();
}

// `scene slice` and `support auto` run the app's own code, which reads the
// generated plugin and support registries. Load it only for those commands, so
// the others keep working on a checkout where they have not been generated.
function requireRegistryModule<T>(path: string, command: string): T {
  try {
    return createRequire(import.meta.url)(path);
  } catch (err) {
    if (/generated/i.test(String((err as Error).message))) {
      throw new Error(
        `${command} needs the generated registries. Run `
        + '`npm run generate:plugin-registry && npm run generate:builtin-simple-plugins'
        + ' && npm run generate:support-registrations && npm run generate:support-renderers` first.\n'
        + `(${(err as Error).message})`,
      );
    }
    throw err;
  }
}

function loadSceneSliceJob(): typeof import('./cli/sceneSliceJob') {
  return requireRegistryModule('./cli/sceneSliceJob', 'scene slice');
}

// Assembling the slice mesh pulls in THREE and the slicing stores, so load it
// only for `scene slice` (keeps the header's "no THREE" promise for every other
// command).
function loadSceneSliceMesh(): typeof import('./cli/sceneSliceMesh') {
  return requireRegistryModule('./cli/sceneSliceMesh', 'scene slice');
}

function loadSupportAuto(): typeof import('./cli/supportAuto') {
  return requireRegistryModule('./cli/supportAuto', 'support auto');
}

/**
 * The plate `scene slice` covers: `--plate` (an id, or a number from 1), else the
 * plate the scene was being worked on, else the first. Plates are laid out the way
 * the app lays them out, from the printer's footprint and the scene's ordering
 * and origin; a scene that does not record its origin was laid out from the
 * plate's centre, the app's default.
 */
function resolveSlicePlate(
  doc: VoxlDocumentV1,
  footprint: { widthMm: number; depthMm: number },
  plateFlag: string | undefined,
): { scope: PlateSliceScope; number: number; plateCount: number; plateNumberOf: (model: VoxlModelEntry) => number } {
  const plates = doc.scene.plates?.length ? doc.scene.plates : [{ id: 'plate-1' }];
  const frames = computePlateFrames({
    plates,
    footprint: {
      ...footprint,
      originMode: readPlateOriginMode(doc.extensions?.[VOXL_PLATE_ORIGIN_EXTENSION]) ?? 'center',
    },
    ordering: readPlateOrdering(doc.extensions?.[VOXL_PLATE_ORDERING_EXTENSION]) ?? DYNAMIC_PLATE_ORDERING,
  });
  const frame = plateFlag !== undefined
    ? frames.find((f) => f.id === plateFlag) ?? (/^\d+$/.test(plateFlag) ? frames[Number(plateFlag) - 1] : undefined)
    : frames.find((f) => f.id === doc.scene.activePlateId) ?? frames[0];
  if (!frame) {
    throw new Error(`--plate ${plateFlag}: the scene has ${frames.length} plate(s); pass an id or a number from 1 to ${frames.length}`);
  }
  const indexOf = new Map(frames.map((f) => [f.id, f.index]));
  return {
    scope: plateSliceScope({ frame, models: doc.models.filter((m) => m.visible), frames }),
    number: frame.index + 1,
    plateCount: frames.length,
    plateNumberOf: (model) => (indexOf.get(resolveModelPlateId({ model, frames })) ?? 0) + 1,
  };
}

async function sceneSlice(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  if (!voxlPath) {
    throw new Error(
      'Usage: scene slice <scene.voxl> -o <output> [--mesh-dir <dir>]\n'
      + '  [--plate <id|n>]                                 the plate to slice, by id or number from 1 (default: the active plate)\n'
      + '  [--printer <profile.json>] [--printer-id <id>]  preset, profile or app-exported bundle; builds the job the app would\n'
      + '  [--material <profile.json>]                      default: the bundle\'s first material, else the app\'s default\n'
      + '  [--aa-preset sharp|balanced|smooth|raw]          the panel\'s auto AA preset (default: balanced)\n'
      + '  [--aa-settings <aa.json>]                        AA settings on top of the material\'s, like a session override\n'
      + '  [--lut-curves <curves.json>]                     the curve library a custom LUT is looked up in\n'
      + '  [--dither on|off] [--dither-bit-depth N] [--dither-device-gamma G]\n'
      + '  [--raft off|solid|line]                          bake a raft under rooted supports (default: off)\n'
      + '  [--raft-settings <raft.json>]                    full raft settings, as the app stores them (merged over defaults)\n'
      + '  [--layer-height N] [--build-width-mm N] [--build-depth-mm N]  override the material / printer\n'
      + '  [--legacy-mesh]                                  build the whole slice mesh here, not the native slicer\'s assembly\n'
      + '  [--dump-mesh <mesh.dfim>]                        also write the mesh the native slicer slices',
    );
  }

  const output = requireFlag(args.flags, 'output');
  const meshDir = optionalFlag(args.flags, 'mesh-dir') ?? dirname(resolve(voxlPath));
  const raftMode = optionalFlag(args.flags, 'raft') as 'off' | 'solid' | 'line' | undefined;
  if (raftMode !== undefined && raftMode !== 'off' && raftMode !== 'solid' && raftMode !== 'line') {
    throw new Error(`--raft must be off, solid or line (got '${raftMode}')`);
  }
  const raftSettings = readJsonFlag(args.flags, 'raft-settings') as Partial<RaftSettings> | undefined;
  const aaPreset = optionalFlag(args.flags, 'aa-preset') as AaPreset | 'raw' | undefined; // sharp|balanced|smooth|raw
  const printerPath = optionalFlag(args.flags, 'printer');
  const materialPath = printerPath ? optionalFlag(args.flags, 'material') : undefined;
  const sliceJob = loadSceneSliceJob();
  const job = sliceJob.resolveSceneSliceJob({
    printer: printerPath ? JSON.parse(readFileSync(resolve(printerPath), 'utf-8')) : undefined,
    printerId: optionalFlag(args.flags, 'printer-id'),
    material: materialPath ? JSON.parse(readFileSync(resolve(materialPath), 'utf-8')) : undefined,
    layerHeight: optionalFlag(args.flags, 'layer-height'),
    buildWidthMm: optionalFlag(args.flags, 'build-width-mm'),
    buildDepthMm: optionalFlag(args.flags, 'build-depth-mm'),
    aaPreset,
    aaSettings: readJsonFlag(args.flags, 'aa-settings'),
    lutCurves: readJsonFlag(args.flags, 'lut-curves'),
    dither: optionalFlag(args.flags, 'dither'), // 'on' | 'off' | undefined
    ditherBitDepth: optionalFlag(args.flags, 'dither-bit-depth'),
    ditherDeviceGamma: optionalFlag(args.flags, 'dither-device-gamma'),
  });
  const doc = await loadVoxl(voxlPath);
  const plate = resolveSlicePlate(doc, {
    widthMm: job.printer?.buildVolumeMm.width ?? parseFloat(job.buildWidth),
    depthMm: job.printer?.buildVolumeMm.depth ?? parseFloat(job.buildDepth),
  }, optionalFlag(args.flags, 'plate'));
  const onPlate = new Set(plate.scope.modelIds);
  const visibleModels = doc.models.filter((m) => m.visible && onPlate.has(m.id));
  const leftOut = doc.models.filter((m) => m.visible && !onPlate.has(m.id));

  if (visibleModels.length === 0) {
    throw new Error(`No visible models on plate ${plate.number} of ${plate.plateCount}`);
  }

  console.error(`scene slice: plate ${plate.number} of ${plate.plateCount}, ${visibleModels.length} visible models`);
  for (const model of leftOut) {
    console.error(`  not sliced: '${model.name}' stands on plate ${plate.plateNumberOf(model)}`);
  }
  const { dxMm, dyMm } = plate.scope.offsetMm;

  const tmpDir = makeTempDir('df-scene-slice-');

  // Phase 1: Load each model's STL and bake its scene transform into world
  // space. The vertices go to the orchestrator as-is (identity transform), so
  // the model triangles match the CLI's validated world output.
  const modelInputs: SceneSliceModelInput[] = [];

  for (const [i, model] of visibleModels.entries()) {
    let payloadPath: string;

    // Mesh modifiers (hollowing / hole punches) are reconstructed by the codec
    // from the MODL JSON + the HSRC/CAVT/PSRC snapshot chunks. Only a modifier
    // that is *baked into geometry* affects what we slice — its result already
    // lives in the MESH chunk, so we slice MESH as-is and never re-apply the
    // snapshot chunks. Unbaked hollowing / hole punches are ignored (the GUI
    // bakes those via desktop IPC before slicing; headless we take the stored
    // geometry as given).
    const mm = model.meshModifiers;
    const hollow = mm?.hollowing;
    const modifiersBaked = Boolean((hollow?.enabled && hollow.bakedIntoGeometry) || mm?.holePunchesBakedIntoGeometry);

    // Geometry source: prefer the full-res ORIG chunk, EXCEPT when a modifier is
    // baked in — ORIG is the pristine pre-modifier original and would slice the
    // solid / un-punched shape, so a baked model reads the modified MESH chunk.
    const meshBytes = LOADED_MESH_BYTES.get(model.id);
    const origBytes = LOADED_ORIG_BYTES.get(model.id);
    const embedded = modifiersBaked ? (meshBytes ?? origBytes) : (origBytes ?? meshBytes);
    if (embedded) {
      // `embedded-chunk`/`embedded-file`: the codec already decoded the geometry
      // to STL bytes — no filesystem lookup needed.
      payloadPath = resolve(tmpDir, `payload-${i}.stl`);
      writeFileSync(payloadPath, embedded);
      console.error(`  loading ${model.name}: <embedded ${embedded === origBytes ? 'orig' : 'mesh'}${modifiersBaked ? ', baked-modifiers' : ''}>`);
    } else if (model.mesh.mode === 'external-file' || model.mesh.fileName) {
      const meshFileName = model.mesh.fileName ?? model.name + '.stl';
      // Try mesh-dir, then absolute path, then cwd
      let meshPath: string | null = null;
      const candidates = [
        resolve(meshDir, meshFileName),
        meshFileName,
        resolve(meshFileName),
      ];
      for (const c of candidates) {
        try { statSync(c); meshPath = c; break; } catch { /* try next */ }
      }
      if (!meshPath) throw new Error(`Mesh file not found for model '${model.name}': tried ${candidates.join(', ')}`);

      console.error(`  loading ${model.name}: ${meshPath}`);
      payloadPath = meshPath;
    } else {
      throw new Error(`Model '${model.name}' has mesh.mode='${model.mesh.mode}' but no embedded bytes and no fileName`);
    }

    const outDir = resolve(tmpDir, `classified-${i}`);
    execFileSync(
      rustCliPath(),
      ['mesh', 'classify', payloadPath, '-o', outDir, ...(model.isSupportGeometry ? ['--support'] : [])],
      { stdio: 'inherit' },
    );
    const mesh = decodeDfim(readFileSync(resolve(outDir, 'mesh.dfim')));
    const { model_triangle_count: count } = JSON.parse(
      readFileSync(resolve(outDir, 'classification.json'), 'utf-8'),
    ) as { model_triangle_count: number | null };

    // Apply full scene transform (position + rotation + scale)
    applyVoxlTransform(mesh.positions, model.transform);
    const t = model.transform;
    const hasRot = t.rotation.x !== 0 || t.rotation.y !== 0 || t.rotation.z !== 0;
    const hasScl = t.scale.x !== 1 || t.scale.y !== 1 || t.scale.z !== 1;
    const hasPos = t.position.x !== 0 || t.position.y !== 0 || t.position.z !== 0;
    if (hasPos || hasRot || hasScl) {
      console.error(`    transform: pos=(${t.position.x.toFixed(1)},${t.position.y.toFixed(1)},${t.position.z.toFixed(1)}) rot=(${t.rotation.x.toFixed(3)},${t.rotation.y.toFixed(3)},${t.rotation.z.toFixed(3)}) scale=(${t.scale.x},${t.scale.y},${t.scale.z})`);
    }

    // The payload's model/support split. The GUI slices a loaded model by
    // `model_triangle_count` (see `effectiveModelTriangleCount`), so a headless slice
    // has to place the same boundary: the first N triangles are model, the rest are
    // support. Emitted as two inputs — a support-classified model contributes zero
    // model triangles, and the orchestrator appends support-range triangles after
    // every model's, which is the layout the engine expects.
    const triangles = mesh.index.length / 3;
    const boundary = !model.isSupportGeometry && count != null && count > 0 && count < triangles
      ? count
      : null;
    if (boundary != null) {
      const cut = boundary * 3;
      console.error(`    classification: ${boundary} model + ${triangles - boundary} support triangles`);
      modelInputs.push({
        id: model.id,
        name: model.name,
        color: model.color,
        polygonCount: boundary,
        isSupportGeometry: false,
        mesh: { positions: mesh.positions, index: mesh.index.subarray(0, cut) },
      });
      modelInputs.push({
        id: `${model.id}#support`,
        name: `${model.name} (support)`,
        color: model.color,
        polygonCount: triangles - boundary,
        isSupportGeometry: true,
        mesh: { positions: mesh.positions, index: mesh.index.subarray(cut) },
      });
      continue;
    }

    modelInputs.push({
      id: model.id,
      name: model.name,
      color: model.color,
      polygonCount: model.polygonCount,
      isSupportGeometry: model.isSupportGeometry ?? false,
      mesh,
    });
  }

  // Phase 2: Assemble the slice mesh. With a printer, the app's own code splits
  // model from support triangles and resolves the supports and raft — one
  // shared path keeps `scene slice` in parity with the GUI slice. The native
  // slicer builds the mesh from the assembly (model parts, support primitive
  // records, raft); `--legacy-mesh` has the app's orchestrator build the whole
  // mesh here instead. Without a printer (raw engine defaults) only the model
  // geometry is sliced.
  let input: string[] = [];
  let meshParts: Iterable<Uint8Array> = [];
  let totalTriangles: number | undefined;
  let modelTriangleCount: number | undefined;
  let maxZMm = 0;
  let result = '';
  try {
    const raftOn = Boolean(raftSettings) || (raftMode !== undefined && raftMode !== 'off');
    if (job.printer && job.material && args.flags['legacy-mesh'] !== true) {
      const assembly = await loadSceneSliceMesh().buildSceneSliceAssembly({
        models: modelInputs,
        supports: doc.supports,
        printerProfile: job.printer,
        materialProfile: job.material,
        raftMode,
        raftSettings,
        plateOffsetMm: plate.scope.offsetMm,
        supportTipShrinkPercent: sliceJob.resolveSceneTipShrinkPercent(job),
      });
      const parts = assembly.parts.map((part, i) => {
        const meshFile = `part-${i}.dfim`;
        writeFileSync(resolve(tmpDir, meshFile), encodeDfim(part.mesh));
        return { meshFile, center: part.center, matrix: part.matrix, ranges: part.ranges };
      });
      const { dfsp, raft } = assembly.supports;
      writeFileSync(resolve(tmpDir, 'supports.dfsp'), dfsp);
      if (raft) writeFileSync(resolve(tmpDir, 'raft.dfim'), encodeDfim(raft));
      writeFileSync(resolve(tmpDir, 'assembly.json'), JSON.stringify({
        plateOffsetMm: [dxMm, dyMm],
        parts,
        supportPrimitivesFile: 'supports.dfsp',
        raftMeshFile: raft ? 'raft.dfim' : null,
      }));
      input = ['--assembly', tmpDir];
      // The layer count comes from the assembled mesh's height, which only the native slicer builds.
      const measured = execFileSync(rustCliPath(), ['slice', 'assembly-max-z', ...input], { encoding: 'utf-8' });
      const maxZ: unknown = JSON.parse(measured).max_z;
      // A mesh with no vertices reports null, the builder's -Infinity.
      maxZMm = typeof maxZ === 'number' ? maxZ : -Infinity;
      console.error(
        `scene slice: ${parts.length} model parts, ${dfsp.byteLength} bytes of support primitives`
        + `${raft ? `, ${raft.index.length / 3} raft triangles` : ''} -> ${tmpDir}`,
      );
    } else if (job.printer && job.material) {
      const mesh = await loadSceneSliceMesh().buildSceneSliceMesh({
        models: modelInputs,
        supports: doc.supports,
        printerProfile: job.printer,
        materialProfile: job.material,
        raftMode,
        raftSettings,
        plateOffsetMm: plate.scope.offsetMm,
        supportTipShrinkPercent: sliceJob.resolveSceneTipShrinkPercent(job),
      });
      meshParts = mesh.mesh.chunks(DFIM_WRITE_CHUNK_BYTES);
      totalTriangles = mesh.mesh.triangleCount;
      modelTriangleCount = mesh.modelTriangleCount;
      maxZMm = mesh.meshBounds.maxZ;
      const supportTriangles = totalTriangles - modelTriangleCount;
      console.error(`scene slice: ${modelTriangleCount} model + ${supportTriangles} support${raftOn ? '+raft' : ''} triangles`);
    } else {
      if (raftOn) throw new Error('--raft / --raft-settings need a printer; pass --printer');
      const merged = mergeIndexedMeshes(modelInputs.map((m) => m.mesh));
      const positions = merged.positions;
      for (let i = 0; i < positions.length; i += 3) {
        positions[i] -= dxMm;
        positions[i + 1] -= dyMm;
        if (positions[i + 2] > maxZMm) maxZMm = positions[i + 2];
      }
      meshParts = [encodeDfim(merged)];
      totalTriangles = merged.index.length / 3;
      modelTriangleCount = totalTriangles;
      console.error(`scene slice: ${modelTriangleCount} model triangles (no printer: supports not sliced)`);
    }
    // The per-model buffers are now consumed; drop them before writing out.
    modelInputs.length = 0;
    releaseHeap();

    // Phase 3: Write mesh.dfim, unless the slicer reads the assembly
    if (input.length === 0) {
      const mergedPath = resolve(tmpDir, 'mesh.dfim');
      const fd = openSync(mergedPath, 'w');
      try {
        for (const part of meshParts) writeSync(fd, part);
      } finally {
        closeSync(fd);
      }
      console.error(`  mesh: ${totalTriangles} triangles -> ${mergedPath}`);
      input = [mergedPath];
    }

    // Hand-off complete: mesh.dfim on disk now owns the geometry, and the
    // slicing engine (Rust) reads it from there — node holds nothing the engine
    // needs. Drop the mesh buffer (the last large buffer) before shelling out so
    // the process sits near-idle in RAM during the blocking slice.
    meshParts = [];
    releaseHeap();

    // Phase 4: Shell out to Rust slicer
    const rustCli = rustCliPath();
    const run = sliceJob.buildSceneSliceRun(job, {
      maxZMm,
      modelTriangleCount,
      models: visibleModels.map((model) => ({
        id: model.id,
        name: model.name,
        polygonCount: model.polygonCount,
        transform: model.transform,
      })),
    }, input, resolve(output), resolve(tmpDir, 'job.json'));
    const dumpMesh = optionalFlag(args.flags, 'dump-mesh');
    if (dumpMesh) run.args.push('--dump-mesh', resolve(dumpMesh));
    if (run.jobJson) writeFileSync(resolve(tmpDir, 'job.json'), run.jobJson);
    const { assembled } = run;
    if (assembled && job.printer) {
      console.error(
        `scene slice: printer '${job.printer.name}' -> ${assembled.sourceWidthPx}x${assembled.sourceHeightPx} ${assembled.xPackingMode} `
        + `build ${assembled.buildWidthMm}x${assembled.buildDepthMm}mm layer ${assembled.layerHeightMm}mm fmt ${assembled.outputFormat}`
        + `${assembled.formatVersion ? ` ${assembled.formatVersion}` : ''}, material '${job.material?.name}'`,
      );
      console.error(
        `scene slice: dither ${assembled.ditherEnabled ? `on (${assembled.ditherBitDepth}-bit, gamma ${assembled.ditherDeviceGamma})` : 'off'}`,
      );
    }
    if (assembled && job.antiAliasing) {
      const aa = assembled.antiAliasing;
      const haloInfo = aa.supportHaloEnabled
        ? ` | halo=on (${aa.supportHaloProfile}, r=${aa.supportHaloRadiusMm}mm, inv=${aa.supportHaloInverseScalePercent}%, max=${aa.supportHaloMaxIntensityPercent}%, scope=${aa.supportHaloScope}<=${aa.supportHaloMaxTipDiameterMm}mm)`
        : ' | halo=off';
      console.error(
        `scene slice: AA '${job.antiAliasing.preset}'${job.antiAliasing.override ? ' + settings' : ''} -> `
        + `${aa.antiAliasingLevel} ${aa.antiAliasingMode} `
        + `blur=${aa.blurBrushRadiusPx}px zblur=${aa.zBlurRadiusLayers} lookback=${aa.zBlendLookBack ?? 0}${haloInfo}`,
      );
    }

    const shown = run.args.map((arg, i) => (run.args[i - 1] === '--metadata-json' ? `<${arg.length} bytes>` : arg));
    console.error(`  slicing: ${rustCli} ${shown.join(' ')}`);
    // No shell: the metadata is JSON, and the paths may contain spaces.
    result = execFileSync(rustCli, run.args, { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  if (jsonOutput(args.flags)) {
    // Parse and augment the Rust output with scene info
    const sliceResult = JSON.parse(result);
    // Surface the named preset in the AA block — the Rust engine only knows the
    // resolved level/mode, but the preset name is what a user reads in the log.
    if (sliceResult.anti_aliasing && typeof sliceResult.anti_aliasing === 'object') {
      sliceResult.anti_aliasing = { preset: job.antiAliasing?.preset ?? 'raw', ...sliceResult.anti_aliasing };
    }
    // An assembly slice leaves both counts to the native slicer, which reports them.
    const sceneTotalTriangles: number = totalTriangles ?? sliceResult.triangle_count;
    const sceneModelTriangles: number = modelTriangleCount ?? sliceResult.model_triangle_count;
    sliceResult.scene = {
      voxl: resolve(voxlPath),
      models: visibleModels.length,
      model_triangles: sceneModelTriangles,
      support_triangles: sceneTotalTriangles - sceneModelTriangles,
      total_triangles: sceneTotalTriangles,
    };
    console.log(JSON.stringify(sliceResult, null, 2));
  } else {
    // Rust already printed JSON to stdout, just pass it through
    process.stdout.write(result);
  }
}

// ---------------------------------------------------------------------------
// Support auto — the Auto Supports panel's run (scripts/cli/supportAuto.ts)
// ---------------------------------------------------------------------------

/**
 * A model's triangles in world space, from the geometry the app loads for it:
 * the MESH chunk, else the original, else the external file.
 */
function modelWorldPositions(model: VoxlModelEntry, meshDir: string): Float32Array {
  const embedded = LOADED_MESH_BYTES.get(model.id) ?? LOADED_ORIG_BYTES.get(model.id);
  let positions: Float32Array;
  if (embedded) {
    positions = parseBinaryStl(Buffer.from(embedded.buffer, embedded.byteOffset, embedded.byteLength));
  } else if (model.mesh.mode === 'external-file' || model.mesh.fileName) {
    const meshFileName = model.mesh.fileName ?? model.name + '.stl';
    const candidates = [resolve(meshDir, meshFileName), meshFileName, resolve(meshFileName)];
    const meshPath = candidates.find((c) => { try { statSync(c); return true; } catch { return false; } });
    if (!meshPath) throw new Error(`Mesh file not found for model '${model.name}': tried ${candidates.join(', ')}`);
    positions = loadBinaryStl(meshPath);
  } else {
    throw new Error(`Model '${model.name}' has mesh.mode='${model.mesh.mode}' but no embedded bytes and no fileName`);
  }
  applyVoxlTransform(positions, model.transform);
  return positions;
}

async function supportAuto(args: ReturnType<typeof parseArgs>): Promise<void> {
  const voxlPath = args.positional[0];
  const modelId = optionalFlag(args.flags, 'model-id');
  const allModels = args.flags['all-models'] === true;
  if (!voxlPath || (modelId === undefined) === !allModels) {
    throw new Error(
      'Usage: support auto <scene.voxl> (--model-id <id> | --all-models) [--mesh-dir <dir>]\n'
      + '  [--preset light|medium|heavy|<id>|<preset.json>]  the auto-support preset (default: medium)\n'
      + '  [--layer-height N]                                 the print\'s layer height, for the island scan (default: 0.05)\n'
      + '  [--replace]                                        replace a model\'s existing supports',
    );
  }
  const meshDir = optionalFlag(args.flags, 'mesh-dir') ?? dirname(resolve(voxlPath));
  const presetArg = optionalFlag(args.flags, 'preset') ?? 'medium';
  const preset = presetArg.toLowerCase().endsWith('.json')
    ? { fileText: readFileSync(resolve(presetArg), 'utf-8') }
    : { id: presetArg };
  const layerHeightMm = parseFloat(optionalFlag(args.flags, 'layer-height') ?? '0.05');
  if (!(layerHeightMm > 0)) throw new Error('--layer-height must be a positive number of mm');

  const doc = await loadVoxl(voxlPath);
  const targets = allModels
    ? doc.models.filter((m) => m.visible && !m.isSupportGeometry)
    : doc.models.filter((m) => m.id === modelId);
  if (targets.length === 0) {
    throw new Error(allModels ? 'No visible models to support' : `Model '${modelId}' not found`);
  }

  const report = await loadSupportAuto().runSupportAuto({
    supports: doc.supports,
    models: targets.map((m) => ({ id: m.id, name: m.name, positions: modelWorldPositions(m, meshDir) })),
    preset,
    layerHeightMm,
    replace: args.flags['replace'] === true,
  });
  doc.supports = report.supports;
  await saveVoxl(voxlPath, doc);

  const supportCounts = Object.fromEntries(
    Object.entries(report.supports).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as unknown[]).length]),
  );
  const models = report.models.map((m) => {
    const analytics = m.result?.analytics;
    return {
      id: m.modelId,
      name: m.name,
      islands_detected: m.islandsDetected,
      islands_to_support: m.islandsToSupport,
      removed: m.removed,
      status: m.result?.status ?? 'no-candidates',
      placed: Object.fromEntries(Object.entries(m.result?.placed ?? {}).filter(([, n]) => n > 0)),
      rejected: m.result?.rejectedCandidates ?? 0,
      // Counted after `placed`: members the run placed and then culled.
      orphans_culled: analytics?.forestReport?.orphans?.length ?? 0,
      coverage_pct: analytics ? +(analytics.areaCoverage * 100).toFixed(1) : 0,
      islands_covered: analytics?.islandsCovered ?? 0,
      islands_uncovered: analytics?.islandsUncovered ?? 0,
      islands_ms: Math.round(m.ms.islands),
      placement_ms: Math.round(m.ms.placement),
    };
  });

  if (jsonOutput(args.flags)) {
    console.log(JSON.stringify({
      voxl: resolve(voxlPath),
      preset: report.preset,
      layer_height_mm: layerHeightMm,
      models,
      supports: supportCounts,
    }, null, 2));
  } else {
    console.error(`support auto: preset '${report.preset.name}', layer height ${layerHeightMm} mm`);
    for (const m of models) {
      const placed = Object.entries(m.placed).map(([type, n]) => `${n} ${type}`).join(', ') || 'nothing';
      console.error(
        `  '${m.name}': ${m.islands_detected} islands (${m.islands_to_support} to support) -> ${placed}; `
        + `${m.rejected} rejected, ${m.orphans_culled} orphans culled; `
        + `coverage ${m.coverage_pct}% (${m.islands_covered} covered, ${m.islands_uncovered} not)`
        + `${m.removed ? `; replaced ${m.removed} supports` : ''}`,
      );
    }
    console.error(`  scene: ${Object.entries(supportCounts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ') || 'no supports'}`);
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const USAGE = `dragonfruit-ts-cli — headless scene & support operations on .voxl files

Usage: npx tsx scripts/dragonfruit-ts-cli.ts <command> <subcommand> [args]

Commands:
  scene create          Create empty .voxl scene
  scene add-model       Add model to scene
  scene remove-model    Remove model (cascades supports)
  scene list-models     List models
  scene transform-model Set model transform
  scene duplicate       Duplicate a model
  scene arrange         Auto-arrange models on build plate (SAT nesting)
  scene slice           Merge scene models + slice via Rust engine
  scene group           Group models
  scene ungroup         Ungroup
  scene list-groups     List groups
  scene center-xy       Center model XY on plate
  scene place-on-platform  Place model on platform (min Z = 0)
  scene export-stl      Merge scene → binary STL via Rust
  scene load            Dump full scene

  support add-trunk     Add trunk + root support
  support add-branch    Add branch to knot
  support add-leaf      Add leaf to knot
  support add-brace     Add brace between knots
  support add-knot      Add knot on shaft
  support add-twig      Add twig (model-to-model disk contact)
  support add-stick     Add stick (model-to-model cone contact)
  support add-kickstand Add kickstand support
  support update        Update element fields (diameter, position, etc.)
  support remove        Remove element (full cascading)
  support straighten-segment  Convert bezier segment to straight
  support list          List all supports
  support auto          Auto-place supports, as the Auto Supports panel does

Flags: --json for JSON stdout output

Each command operates on a .voxl file — the same format the DragonFruit GUI uses.`;

/**
 * Wrap a command function with timing. Captures stdout JSON output and injects _perf.
 */
async function withTiming(fn: (args: ReturnType<typeof parseArgs>) => void | Promise<void>, args: ReturnType<typeof parseArgs>): Promise<void> {
  const t0 = performance.now();
  const commandLabel = `${args.command} ${args.subcommand}`;

  // Intercept console.log to capture JSON output and inject _perf
  const originalLog = console.log;
  let capturedJson: string | null = null;

  if (jsonOutput(args.flags)) {
    console.log = (...logArgs: unknown[]) => {
      capturedJson = String(logArgs[0]);
    };
  }

  await fn(args);

  const elapsed_ms = +(performance.now() - t0).toFixed(2);

  if (jsonOutput(args.flags)) {
    console.log = originalLog;
    if (capturedJson) {
      try {
        const parsed = JSON.parse(capturedJson);
        parsed._perf = { command: commandLabel, elapsed_ms };
        console.log(JSON.stringify(parsed, null, 2));
      } catch {
        console.log(capturedJson);
      }
    }
  } else {
    console.error(`  [${commandLabel}] ${elapsed_ms}ms`);
  }
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    console.log(USAGE);
    process.exit(0);
  }

  const args = parseArgs(rawArgs);

  // Each case sets `pending` to the (possibly async) handler; it is awaited once
  // the switch has picked one, so an async command such as `scene slice`
  // finishes — and its errors surface — inside this try/catch.
  let pending: void | Promise<void> = undefined;
  const dispatch = (fn: (a: ReturnType<typeof parseArgs>) => void | Promise<void>) => { pending = withTiming(fn, args); };

  try {
    if (args.command === 'scene') {
      switch (args.subcommand) {
        case 'create': await dispatch(sceneCreate); break;
        case 'add-model': await dispatch(sceneAddModel); break;
        case 'remove-model': await dispatch(sceneRemoveModel); break;
        case 'list-models': await dispatch(sceneListModels); break;
        case 'transform-model': await dispatch(sceneTransformModel); break;
        case 'duplicate': await dispatch(sceneDuplicate); break;
        case 'arrange': await dispatch(sceneArrange); break;
        case 'slice': await dispatch(sceneSlice); break;
        case 'group': await dispatch(sceneGroup); break;
        case 'ungroup': await dispatch(sceneUngroup); break;
        case 'list-groups': await dispatch(sceneListGroups); break;
        case 'center-xy': await dispatch(sceneCenterXY); break;
        case 'place-on-platform': await dispatch(scenePlace); break;
        case 'export-stl': await dispatch(sceneExportStl); break;
        case 'load': await dispatch(sceneLoad); break;
        default: throw new Error(`Unknown scene subcommand: ${args.subcommand}`);
      }
    } else if (args.command === 'support') {
      switch (args.subcommand) {
        case 'add-trunk': await dispatch(supportAddTrunk); break;
        case 'add-branch': await dispatch(supportAddBranch); break;
        case 'add-leaf': await dispatch(supportAddLeaf); break;
        case 'add-brace': await dispatch(supportAddBrace); break;
        case 'add-knot': await dispatch(supportAddKnot); break;
        case 'add-twig': await dispatch(supportAddTwig); break;
        case 'add-stick': await dispatch(supportAddStick); break;
        case 'add-kickstand': await dispatch(supportAddKickstand); break;
        case 'update': await dispatch(supportUpdate); break;
        case 'remove': await dispatch(supportRemove); break;
        case 'straighten-segment': await dispatch(supportStraightenSegment); break;
        case 'list': await dispatch(supportList); break;
        case 'auto': await dispatch(supportAuto); break;
        default: throw new Error(`Unknown support subcommand: ${args.subcommand}`);
      }
    } else {
      throw new Error(`Unknown command: ${args.command}\n\n${USAGE}`);
    }
    await pending;
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const isCliEntryPoint = (() => {
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  const self = resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
})();

if (isCliEntryPoint) {
  void main();
}
