import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before, describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseVoxlAuto } from '@/features/scene/voxl/codec';
import { serializeVoxlDocumentV2 } from '@/features/scene/voxl/codec-v2';
import { buildKickstandSnapTargetMetaIndex } from '../interaction/shared/placement/snapping/kickstandSnapTargets';
import { getSnapPathPointAtT } from '../interaction/shared/placement/snapping/pathProjection';
import {
    ALL_SNAP_TYPES,
    buildPrimarySnapTargetIndex,
    buildSupportPathSnapTargets,
} from '../interaction/shared/placement/snapping/supportPathTargets';
import { getSettings } from '../Settings/state';
import { decodeSupportSettingsHex } from '../Settings/supportSettingsCodec';
import {
    addKnot,
    addRoot,
    addSupportEntity,
    applySettingsToSupportTarget,
    getSnapshot,
    loadFromImportFormat,
} from '../state';
import { buildKickstandData } from '../SupportTypes/Kickstand/kickstandBuilder';
import { buildLeafData } from '../SupportTypes/Leaf/leafBuilder';
import { buildStick } from '../SupportTypes/Stick/stickBuilder';
import { buildTwig } from '../SupportTypes/Twig/twigBuilder';
import { findPayloadSegmentHost, leafHostDiameterMm, payloadHostAtT } from '../supportAuthoring';
import type { Branch, DragonfruitImportFormat, Knot, Leaf, Vec3 } from '../types';

/**
 * #1029: the TS CLI's support commands write what the app's placement writes.
 * Each command runs as a user runs it, on a scene holding one trunk; the same
 * inputs go through the type's builder and `addSupportEntity` as the app's path.
 */

const CLI = resolve(fileURLToPath(import.meta.url), '../../../../scripts/dragonfruit-ts-cli.ts');

function runCli(...args: string[]): Record<string, string> {
    return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', CLI, ...args, '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }));
}

/** A command the CLI must refuse: it fails with `message` and leaves the file as it was. */
function assertRefused(path: string, message: RegExp, ...args: string[]): void {
    const before = readFileSync(path);
    assert.throws(() => runCli(...args), message);
    assert.ok(readFileSync(path).equals(before), `${args.slice(0, 2).join(' ')} changed the file`);
}

const MODEL = 'model-a';
const KNOT_POS: Vec3 = { x: 0, y: 0, z: 4.75 };

/** A root, a trunk of one straight and one Bezier segment, and a knot on the straight one. */
function fixture(): DragonfruitImportFormat {
    return {
        version: 1,
        meta: { source: 'test', objectCenter: { x: 0, y: 0, z: 0 } },
        roots: [{
            id: 'root-a', modelId: MODEL,
            transform: { pos: { x: 0, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: 3, diskHeight: 0.5, coneHeight: 1,
        }],
        trunks: [{
            id: 'trunk-a', modelId: MODEL, rootId: 'root-a',
            segments: [
                { id: 'seg-straight', diameter: 1.2, topJoint: { id: 'joint-a', pos: { x: 0, y: 0, z: 8 }, diameter: 1.3 } },
                {
                    id: 'seg-bezier', diameter: 1.2, type: 'bezier',
                    bottomJoint: { id: 'joint-a', pos: { x: 0, y: 0, z: 8 }, diameter: 1.3 },
                    topJoint: { id: 'joint-b', pos: { x: 2, y: 0, z: 16 }, diameter: 1.3 },
                    controlPoint1: { x: 0, y: 0, z: 11 }, controlPoint2: { x: 2, y: 0, z: 13 },
                    startTangent: { x: 0, y: 0, z: 1 }, endTangent: { x: 0, y: 0, z: 1 },
                    tension: 0.5, bias: 0, resolution: 16,
                },
            ],
        }],
        branches: [],
        leaves: [],
        braces: [],
        knots: [{ id: 'knot-a', parentShaftId: 'seg-straight', t: 0.5, pos: KNOT_POS, diameter: 1.3 }],
    } as DragonfruitImportFormat;
}

const LEAF = { contact: { x: 2, y: 0, z: 9 }, normal: { x: 0, y: 0, z: -1 }, tipDiameter: 0.4 };
/** A knot `support add-knot` writes carries no diameter; this one sits at t 0.25 on the straight segment. */
const BARE_KNOT = { pos: { x: 0, y: 0, z: 3.125 }, t: 0.25 };
const BARE_LEAF = { contact: { x: 1, y: 0, z: 8 }, normal: { x: 0, y: 0, z: -1 } };
const TWIG = { a: { x: 5, y: 0, z: 10 }, aNormal: { x: 0, y: 0, z: 1 }, b: { x: 5, y: 0, z: 12 }, bNormal: { x: 0, y: 0, z: -1 }, diameter: 0.5 };
const STICK = { a: { x: 8, y: 0, z: 5 }, aNormal: { x: 0, y: 0, z: 1 }, b: { x: 8, y: 0, z: 15 }, bNormal: { x: 0, y: 0, z: -1 }, diameter: 0.8, tipDiameter: 0.35 };
const KICKSTAND = { base: { x: 12, y: 0, z: 0 }, segmentId: 'seg-bezier', t: 0.4 };
const UPDATED_TIP_DIAMETER = 0.55;

const vec = (v: Vec3) => `${v.x},${v.y},${v.z}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `value` with every generated id blanked and numbers rounded past float noise. */
function shape(value: unknown): unknown {
    if (typeof value === 'string') return UUID.test(value) ? '<id>' : value;
    if (typeof value === 'number') return Math.round(value * 1e6) / 1e6 + 0;
    if (Array.isArray(value)) return value.map(shape);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, shape(v)]));
    }
    return value;
}

/** Opens `payload` in the store as the app does, without the loader's log line. */
function open(payload: DragonfruitImportFormat): void {
    const log = console.log;
    console.log = () => {};
    try {
        loadFromImportFormat(payload);
    } finally {
        console.log = log;
    }
}

async function readSupports(path: string): Promise<DragonfruitImportFormat> {
    return (await parseVoxlAuto(readFileSync(path))).document.supports;
}

/** The entity under `id` in a store collection. */
function stored(key: string, id: string): unknown {
    return (getSnapshot() as unknown as Record<string, Record<string, unknown>>)[key][id];
}

describe('TS CLI support commands write what the app writes', () => {
    let dir: string;
    let written: DragonfruitImportFormat;
    let updated: DragonfruitImportFormat;
    let path: string;
    let ids: { leaf: string; bareKnot: string; bareLeaf: string; twig: string; stick: string; kickstand: string };

    before(async () => {
        dir = mkdtempSync(join(tmpdir(), 'df-cli-supports-'));
        path = join(dir, 'scene.voxl');
        writeFileSync(path, await serializeVoxlDocumentV2({
            models: [], activeModelId: null, selectedModelIds: [], supports: fixture(),
        }, new Map()));

        const leaf = runCli('support', 'add-leaf', path, '--model-id', MODEL, '--parent-knot-id', 'knot-a',
            '--contact', vec(LEAF.contact), '--normal', vec(LEAF.normal), '--tip-diameter', String(LEAF.tipDiameter));
        const bareKnot = runCli('support', 'add-knot', path, '--parent-shaft-id', 'seg-straight',
            '--position', vec(BARE_KNOT.pos), '--t', String(BARE_KNOT.t));
        const bareLeaf = runCli('support', 'add-leaf', path, '--model-id', MODEL, '--parent-knot-id', bareKnot.knot_id,
            '--contact', vec(BARE_LEAF.contact), '--normal', vec(BARE_LEAF.normal));
        const twig = runCli('support', 'add-twig', path, '--model-id', MODEL,
            '--contact-a', vec(TWIG.a), '--normal-a', vec(TWIG.aNormal),
            '--contact-b', vec(TWIG.b), '--normal-b', vec(TWIG.bNormal), '--diameter', String(TWIG.diameter));
        const stick = runCli('support', 'add-stick', path, '--model-id', MODEL,
            '--contact-a', vec(STICK.a), '--normal-a', vec(STICK.aNormal),
            '--contact-b', vec(STICK.b), '--normal-b', vec(STICK.bNormal),
            '--diameter', String(STICK.diameter), '--tip-diameter', String(STICK.tipDiameter));
        const kickstand = runCli('support', 'add-kickstand', path, '--model-id', MODEL,
            '--base', vec(KICKSTAND.base), '--host-segment-id', KICKSTAND.segmentId, '--host-t', String(KICKSTAND.t));
        ids = {
            leaf: leaf.leaf_id, bareKnot: bareKnot.knot_id, bareLeaf: bareLeaf.leaf_id, twig: twig.twig_id, stick: stick.stick_id, kickstand: kickstand.kickstand_id,
        };
        written = await readSupports(path);

        runCli('support', 'update', path, '--id', ids.leaf, '--tip-diameter', String(UPDATED_TIP_DIAMETER));
        updated = await readSupports(path);
    });

    after(() => rmSync(dir, { recursive: true, force: true }));

    /** The CLI's entity, opened in the store: unchanged by the load, and equal to the app's. */
    function assertMatchesApp(key: string, typeId: string, id: string, app: unknown): void {
        const file = (written as unknown as Record<string, { id: string }[]>)[key].find((entity) => entity.id === id);
        assert.ok(file, `no ${key} entry ${id} in the file`);
        open(written);
        const loaded = stored(key, id);
        assert.deepEqual(shape(loaded), shape({ ...file, typeId }), 'the load changed the entity');
        assert.deepEqual(shape(loaded), shape(app), 'the CLI entity differs from the app\'s');
    }

    test('add-leaf', () => {
        open(fixture());
        const parentKnot = stored('knots', 'knot-a') as Knot;
        const { leaf } = buildLeafData({
            tipPos: LEAF.contact, surfaceNormal: LEAF.normal, modelId: MODEL,
            parentKnot, hostDiameterMm: parentKnot.diameter!, tipContactDiameterMm: LEAF.tipDiameter,
        });
        addSupportEntity(leaf);
        assertMatchesApp('leaves', 'leaf', ids.leaf, stored('leaves', leaf.id));
    });

    test('add-leaf on a knot with no diameter takes the shaft\'s, as a leaf snapped to the shaft does', () => {
        open(fixture());
        const bareKnot = written.knots.find((knot) => knot.id === ids.bareKnot)!;
        assert.equal(bareKnot.diameter, undefined);
        addKnot(bareKnot);
        const target = buildPrimarySnapTargetIndex(buildSupportPathSnapTargets(getSnapshot(), { snapTypes: ALL_SNAP_TYPES }))
            .get('seg-straight')!;
        const { leaf } = buildLeafData({
            tipPos: BARE_LEAF.contact, surfaceNormal: BARE_LEAF.normal, modelId: MODEL,
            parentKnot: bareKnot, hostDiameterMm: target.pathSegment!.radius * 2,
        });
        addSupportEntity(leaf);
        assertMatchesApp('leaves', 'leaf', ids.bareLeaf, stored('leaves', leaf.id));
    });

    test('add-twig', () => {
        open(fixture());
        const { twig } = buildTwig({
            modelId: MODEL, aPos: TWIG.a, aNormal: TWIG.aNormal, bPos: TWIG.b, bNormal: TWIG.bNormal,
            tipContactDiameterMm: TWIG.diameter,
        });
        addSupportEntity('twig', twig);
        assertMatchesApp('twigs', 'twig', ids.twig, stored('twigs', twig.id));
    });

    test('add-stick', () => {
        open(fixture());
        const { stick } = buildStick({
            modelId: MODEL, aPos: STICK.a, aNormal: STICK.aNormal, bPos: STICK.b, bNormal: STICK.bNormal,
            shaftDiameterMm: STICK.diameter, tipContactDiameterMm: STICK.tipDiameter,
        });
        addSupportEntity('stick', stick);
        assertMatchesApp('sticks', 'stick', ids.stick, stored('sticks', stick.id));
    });

    test('add-kickstand', () => {
        open(fixture());
        const meta = buildKickstandSnapTargetMetaIndex(getSnapshot()).get(KICKSTAND.segmentId)!;
        const build = buildKickstandData({
            modelId: MODEL,
            rootPos: KICKSTAND.base,
            host: {
                segmentId: meta.segmentId, supportKind: meta.supportKind, t: KICKSTAND.t,
                pos: getSnapPathPointAtT(meta.target.pathSegment!, KICKSTAND.t),
                diameterMm: meta.diameterMm, minT: meta.minT,
            },
            maxShaftAngleDeg: getSettings().shaft.maxAngleDeg,
        });
        assert.equal(build.error, undefined);
        addRoot(build.root);
        addKnot(build.hostKnot);
        addSupportEntity('kickstand', build.kickstand);
        const app = {
            kickstand: stored('kickstands', build.kickstand.id),
            root: stored('roots', build.root.id),
            hostKnot: stored('knots', build.hostKnot.id),
        };

        const file = written.kickstands?.find((entry) => entry.kickstand.id === ids.kickstand);
        assert.ok(file, 'no kickstand in the file');
        open(written);
        const loaded = {
            kickstand: stored('kickstands', ids.kickstand),
            root: stored('roots', file.root.id),
            hostKnot: stored('knots', file.hostKnot.id),
        };
        assert.deepEqual(shape(loaded), shape({ ...file, kickstand: { ...file.kickstand, typeId: 'kickstand' } }));
        assert.deepEqual(shape(loaded), shape(app));
    });

    test('update --tip-diameter changes only the tip contact diameter and the settings code, as the sidebar writes them', () => {
        const before = written.leaves.find((leaf) => leaf.id === ids.leaf)!;
        const after = updated.leaves.find((leaf) => leaf.id === ids.leaf)!;

        open(written);
        const settings = decodeSupportSettingsHex(before.settingsCodeHex!)!;
        assert.ok(applySettingsToSupportTarget({ kind: 'leaf', id: ids.leaf }, {
            ...settings,
            tip: { ...settings.tip, contactDiameterMm: UPDATED_TIP_DIAMETER },
        }));
        const app = getSnapshot().leaves[ids.leaf];

        assert.equal(after.contactCone.profile.contactDiameterMm, UPDATED_TIP_DIAMETER);
        assert.equal(after.contactCone.profile.contactDiameterMm, app.contactCone.profile.contactDiameterMm);
        assert.equal(after.settingsCodeHex, app.settingsCodeHex);
        assert.notEqual(after.settingsCodeHex, before.settingsCodeHex);

        const rest = (leaf: Leaf) => ({
            ...leaf,
            settingsCodeHex: undefined,
            contactCone: { ...leaf.contactCone, profile: { ...leaf.contactCone.profile, contactDiameterMm: undefined } },
        });
        assert.deepEqual(rest(after), rest(before));
    });

    test('a refused command writes nothing', () => {
        const leaf = ['support', 'add-leaf', path, '--model-id', MODEL, '--parent-knot-id', 'knot-a'];
        const kickstand = ['support', 'add-kickstand', path, '--base', vec(KICKSTAND.base)];
        assertRefused(path, /KNOT_ABOVE_TIP/, ...leaf, '--contact', '2,0,1');
        assertRefused(path, /SHAFT_ANGLE_TOO_FLAT/, ...leaf, '--contact', '30,0,6');
        assertRefused(path, /must be a number/, ...leaf, '--contact', vec(LEAF.contact), '--tip-diameter', 'abc');
        assertRefused(path, /Knot 'missing' not found/,
            'support', 'add-leaf', path, '--model-id', MODEL, '--parent-knot-id', 'missing', '--contact', vec(LEAF.contact));
        assertRefused(path, /--normal-b/, 'support', 'add-twig', path, '--model-id', MODEL,
            '--contact-a', vec(TWIG.a), '--normal-a', vec(TWIG.aNormal), '--contact-b', vec(TWIG.b));
        assertRefused(path, /must be a number/, ...kickstand, '--host-segment-id', KICKSTAND.segmentId, '--host-t', '0.5x');
        assertRefused(path, /must be greater than 0/, ...leaf, '--contact', vec(LEAF.contact), '--tip-diameter', '0');
        assertRefused(path, /Segment 'missing' not found/, ...kickstand, '--host-segment-id', 'missing');
        assertRefused(path, /must be a number/, ...kickstand, '--host-segment-id', KICKSTAND.segmentId, '--host-t', 'abc');
        assertRefused(path, /belongs to model/, ...kickstand, '--host-segment-id', KICKSTAND.segmentId, '--model-id', 'other');
        assertRefused(path, /ANGLE_TOO_STEEP/, 'support', 'add-kickstand', path,
            '--base', '60,0,0', '--host-segment-id', 'seg-straight', '--host-t', '0.1');
        assertRefused(path, /must be a number/, 'support', 'update', path, '--id', ids.leaf, '--tip-diameter', 'abc');
    });
});

describe('supportAuthoring host lookups', () => {
    test('a point on a root-anchored trunk measures from the root top', () => {
        const payload = fixture();
        const host = findPayloadSegmentHost({ payload, segmentId: 'seg-straight' })!;
        assert.equal(host.typeId, 'trunk');
        assert.deepEqual(shape(payloadHostAtT({ payload, host, t: 0.5 })), shape({ pos: KNOT_POS, diameterMm: 1.2 }));
    });

    test('a point on a knot-hosted branch measures from its knot', () => {
        const branch: Branch = {
            id: 'branch-a', modelId: MODEL, parentKnotId: 'knot-a',
            segments: [{ id: 'seg-branch', diameter: 0.9, topJoint: { id: 'joint-c', pos: { x: 3, y: 0, z: 9 }, diameter: 1 } }],
        };
        const payload = { ...fixture(), branches: [branch] };
        const host = findPayloadSegmentHost({ payload, segmentId: 'seg-branch' })!;
        assert.equal(host.typeId, 'branch');
        assert.deepEqual(
            shape(payloadHostAtT({ payload, host, t: 0.5 })),
            shape({ pos: { x: 1.5, y: 0, z: 6.875 }, diameterMm: 0.9 }),
        );
    });

    test('a leaf host diameter: the knot\'s, else the shaft\'s at the knot, else the shaft setting', () => {
        const payload = fixture();
        const knot = (parentShaftId: string, diameter?: number): Knot => ({ id: 'k', parentShaftId, t: 0.5, pos: KNOT_POS, diameter });
        assert.equal(leafHostDiameterMm({ payload, knot: knot('seg-straight', 1.3) }), 1.3);
        assert.equal(leafHostDiameterMm({ payload, knot: knot('seg-straight') }), 1.2);
        assert.equal(leafHostDiameterMm({ payload, knot: knot('no-such-segment') }), getSettings().shaft.diameterMm);
    });
});
