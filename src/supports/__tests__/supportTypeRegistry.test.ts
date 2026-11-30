import assert from 'node:assert/strict';
import test from 'node:test';

import '../state';
import {
  SUPPORT_TYPES,
  SUPPORT_ORIGINS,
  isOriginConvertibleToTree,
  buildContactBridge,
  SUPPORT_STATE_COLLECTIONS,
  SUPPORT_PRIMITIVE_COLLECTIONS,
  createEmptySupportCollections,
  countSupportCollections,
  SUPPORT_COLLECTION_KEYS,
  MODEL_ID_COLLECTION_KEYS,
  SUPPORT_STATE_TYPES,
  SHAFTED_COLLECTION_KEYS,
  getSupportTypeDescriptor,
  getSupportTypeBySelectionCategory,
} from '../supportTypeRegistry';
import { buildTwig } from '../SupportTypes/Twig/twigBuilder';
import * as supportRenderer from '../SupportRenderer';
import * as actionTypes from '../history/actionTypes';

test('every support type is declared exactly once', () => {
  const ids = SUPPORT_TYPES.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length, 'a type is declared more than once');
  // Two descriptors sharing one collection would silently overwrite each other.
  const keys = SUPPORT_TYPES.map((d) => d.location.key);
  assert.equal(new Set(keys).size, keys.length, 'two types share a collection');
  // Completeness -- that the registry declares every type and no others -- is
  // asserted against the folders on disk by `supportTypeFolders.test.ts`, in
  // both directions: every registered type has a folder, and every folder
  // belongs to a registered type.
});

test('history actions match what the builders produce', () => {
  // Descriptor and push site must spell a type's action the same way, or the
  // handler registered under one never sees what the other pushes.
  for (const descriptor of SUPPORT_TYPES) {
    assert.equal(descriptor.historyAdd, actionTypes.addAction(descriptor.id), `${descriptor.id} add`);
    assert.equal(descriptor.historyRemove, actionTypes.removeAction(descriptor.id), `${descriptor.id} remove`);
  }
});

test('selection categories are unique and resolve back to their type', () => {
  const categories = SUPPORT_TYPES.map((d) => d.selectionCategory);
  assert.equal(new Set(categories).size, categories.length);
  for (const descriptor of SUPPORT_TYPES) {
    assert.equal(getSupportTypeBySelectionCategory(descriptor.selectionCategory)?.id, descriptor.id);
  }
});

test('primitive categories are not support types', () => {
  for (const category of ['root', 'joint', 'knot', 'segment', 'contactDisk', null, undefined]) {
    assert.equal(getSupportTypeBySelectionCategory(category), null);
  }
});


test('every type lives on SupportState', () => {
  assert.deepEqual(SUPPORT_TYPES.filter((d) => d.location.store !== 'support'), []);
  assert.equal(SUPPORT_STATE_TYPES.length, SUPPORT_TYPES.length);
});


test('empty collections cover every entity collection on SupportState', () => {
  const keys = Object.keys(createEmptySupportCollections()).sort();
  assert.deepEqual(keys, [
    'braces', 'branches', 'kickstands', 'knots', 'leaves', 'roots', 'sticks', 'stumps', 'trunks', 'twigs',
  ]);
});


test('selection resolves roots first, then support types in registry order', () => {
  const categories = SUPPORT_STATE_COLLECTIONS.map((c) => c.selectionCategory);
  // A root is a primitive, not a type, so it is named. Everything after it is
  // the declared types in registration order, each selecting under its own id.
  assert.equal(categories[0], 'root', 'roots resolve before any type');
  assert.deepEqual(
    categories.slice(1),
    SUPPORT_STATE_TYPES.map((d) => d.id),
    'each declared type selects under its own id, in registry order',
  );
});


test('every collection is either a support type or a declared primitive', () => {
    // The type system cannot check this: SUPPORT_TYPES is annotated, so its
    // location.key widens to the full union and Exclude<> always yields never.
    const covered = new Set<string>([
        ...SUPPORT_TYPES.map((d) => d.location.key),
        ...SUPPORT_PRIMITIVE_COLLECTIONS.map((c) => c.key),
    ]);
    const uncovered = Object.keys(createEmptySupportCollections()).filter((key) => !covered.has(key));
    assert.deepEqual(uncovered, [], 'add a descriptor or a primitive entry for these');
});

test('primitives are collections that are not support types', () => {
    assert.deepEqual(
        SUPPORT_PRIMITIVE_COLLECTIONS.map((c) => c.key).sort(),
        ['knots', 'roots'],
    );
});

test('the modelId walk covers everything except knots', () => {
    // A knot hangs off a shaft and carries no modelId of its own -- its model is
    // resolved from the host. Roots do carry one, so they are walked.
    const walked = new Set<string>(MODEL_ID_COLLECTION_KEYS);
    const all = Object.keys(createEmptySupportCollections());
    assert.deepEqual(all.filter((key) => !walked.has(key)), ['knots']);
});

test("a type's display label names the same type its id does", () => {
  // `label` is a second spelling of the type's name and cannot be derived from
  // `id`: the plurals are irregular (`leaf` -> `Leaves`, not `Leafs`). This
  // catches a label left behind by a rename.
  //
  // The invariant is deliberately weak, since a label may be a nicer word than
  // the id: it must share the type's stem. Three characters is what the
  // irregular plurals allow -- `Leaves`/`leaf` agree only up to `lea`.
  for (const descriptor of SUPPORT_TYPES) {
    const stem = descriptor.id.slice(0, 3).toLowerCase();
    assert.ok(
      descriptor.label.toLowerCase().startsWith(stem),
      `${descriptor.id}: label "${descriptor.label}" does not look like a name for this type`,
    );
  }
});

test('4I3-4: SUPPORT_ORIGINS includes spike & stabilizer, ORIGIN_COLORS covers every origin distinctly, and twig carries origin', () => {
  const originKeys = Object.keys(SUPPORT_ORIGINS);
  assert.ok(originKeys.includes('spike'), 'SUPPORT_ORIGINS must include spike');
  assert.ok(originKeys.includes('stabilizer'), 'SUPPORT_ORIGINS must include stabilizer');
  assert.equal(isOriginConvertibleToTree('spike'), false, 'spike twigs must not convert to trees');
  assert.equal(isOriginConvertibleToTree('stabilizer'), false, 'stabilizer twigs must not convert to trees');

  const twigDescriptor = getSupportTypeDescriptor('twig');
  assert.equal(twigDescriptor.hasOrigin, true, 'twig descriptor must declare hasOrigin: true');

  const originColors: Record<string, string> = supportRenderer.ORIGIN_COLORS;
  assert.ok(originColors && typeof originColors === 'object', 'SupportRenderer must export ORIGIN_COLORS');
  const seenColors = new Set<string>();
  for (const key of originKeys) {
    const hex: string = originColors[key];
    assert.ok(typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex), `ORIGIN_COLORS.${key} must be a 6-digit hex color`);
    assert.equal(seenColors.has(hex.toLowerCase()), false, `ORIGIN_COLORS.${key} (${hex}) must be distinct`);
    seenColors.add(hex.toLowerCase());
  }

  const builtSpike = buildTwig({
    modelId: 'm-origin',
    aPos: { x: 0, y: 0, z: 4 },
    aNormal: { x: 0, y: 0, z: 1 },
    bPos: { x: 0, y: 0, z: 6 },
    bNormal: { x: 0, y: 0, z: -1 },
    origin: 'spike',
  });
  assert.equal(builtSpike.twig.origin, 'spike', 'buildTwig must persist explicit origin');

  const builtPlain = buildTwig({
    modelId: 'm-origin',
    aPos: { x: 0, y: 0, z: 4 },
    aNormal: { x: 0, y: 0, z: 1 },
    bPos: { x: 0, y: 0, z: 6 },
    bNormal: { x: 0, y: 0, z: -1 },
  });
  assert.equal(builtPlain.twig.origin, undefined, 'buildTwig without origin leaves origin undefined');
  assert.equal('origin' in builtPlain.twig, false, 'absent origin omits property cleanly');

  const bridged = buildContactBridge('twig', {
    modelId: 'm-origin',
    aPos: { x: 0, y: 0, z: 4 },
    aNormal: { x: 0, y: 0, z: 1 },
    bPos: { x: 0, y: 0, z: 6 },
    bNormal: { x: 0, y: 0, z: -1 },
    origin: 'stabilizer',
  });
  assert.ok(bridged, 'buildContactBridge(twig) builds entity');
  assert.equal((bridged.entity as { origin?: string }).origin, 'stabilizer', 'twigRegistration must forward ContactBridgeRequest.origin');
});
