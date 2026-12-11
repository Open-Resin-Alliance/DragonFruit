import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { accelerateGeometry, initializeBVH } from '@/utils/bvh';
import { createEmptySupportCollections } from '../supportTypeRegistry';
import { createDefaultAutoSupportSettings } from '../autoSupport/settings';
import {
    applyRootMergeLedgerReplacements,
    mergeNearbyTrunkRoots,
    MID_SHAFT_MERGE_DISTANCE_MM,
    ROOT_MERGE_RADIUS_MM,
} from '../autoSupport/autoPlace';
import type { ForestLedgerEntry } from '../autoSupport/types';
import { createOwnedDraft, draftRemovePrimitive, draftVersion } from '../autoSupport/supportDraft';
import type { SupportState } from '../types';

function cone(id: string, x: number, y: number, z: number) {
    return {
        id,
        pos: { x, y, z },
        normal: { x: 0, y: 0, z: -1 },
        profile: { type: 'disk' as const, contactDiameterMm: 0.28, bodyDiameterMm: 1, lengthMm: 2, penetrationMm: 0 },
    };
}

function trunk(id: string, x: number, tipZ: number, tipX = x) {
    return {
        id,
        modelId: 'm',
        origin: 'standalone' as const,
        rootId: `r-${id}`,
        segments: [{
            id: `seg-${id}`,
            diameter: 1,
            bottomJoint: { id: `j0-${id}`, pos: { x, y: 0, z: 1 }, diameter: 1 },
            topJoint: { id: `j1-${id}`, pos: { x, y: 0, z: tipZ - 0.5 }, diameter: 1 },
        }],
        contactCone: cone(`c-${id}`, tipX, 0, tipZ),
    };
}

function snapshot(xB: number, tipDX = 0): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: xB, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: { A: trunk('A', 0, 12), B: trunk('B', xB, 10, xB + tipDX) } as never,
        knots: {
            kB: { id: 'kB', parentShaftId: 'seg-B', t: 0.5, pos: { x: xB, y: 0, z: 5 }, diameter: 1.1 },
        } as never,
        leaves: {
            lB: {
                id: 'lB',
                modelId: 'm',
                origin: 'standalone',
                parentKnotId: 'kB',
                contactCone: cone('clB', xB + tipDX, 0, 10.5),
            } as never,
        },
    };
}

const OPTIONS = {
    maxAttachments: 12,
    maxAngleDeg: 45,
    fanRadiusMm: 8,
    gridHostFanRadiusMm: 2.5,
    gridHostIds: new Set<string>(),
    autoSettings: createDefaultAutoSupportSettings(),
};

test('a co-located trunk dissolves into the taller host and re-serves its contacts', () => {
    const result = mergeNearbyTrunkRoots(snapshot(2), 'm', OPTIONS);
    assert.equal(result.merged, 1);
    assert.deepEqual(result.mergedTrunkIds, ['B']);
    assert.deepEqual(Object.keys(result.draft.trunks), ['A'], 'only the taller host remains');
    assert.equal(result.draft.roots['r-B'], undefined, 'the redundant root is removed');
    assert.equal(result.draft.leaves['lB'], undefined, 'the old hosted member is gone');
    const onA = Object.values(result.draft.knots).filter((knot) => knot.parentShaftId === 'seg-A' || knot.parentShaftId === 'A');
    assert.equal(onA.length, 2, 'both contacts (own tip + leaf tip) are re-fanned onto A');
    assert.ok(!Object.values(result.draft.knots).some((knot) => knot.parentShaftId === 'seg-B'));
});

test('a trunk whose contacts cannot reach the survivor is kept and the refusal is tallied', () => {
    const result = mergeNearbyTrunkRoots(snapshot(20), 'm', OPTIONS);
    assert.equal(result.merged, 0, 'roots 20 mm apart are not candidates at all');
    assert.equal(Object.keys(result.draft.trunks).length, 2);
});

test('a candidate pair whose contacts cannot reach the survivor rolls back', () => {
    // Roots 2 mm apart, but the victim leans 20 mm sideways: its tips are out
    // of the survivor's fan reach, so the pair must not merge.
    const result = mergeNearbyTrunkRoots(snapshot(2, 20), 'm', OPTIONS);
    assert.equal(result.merged, 0);
    assert.equal(Object.keys(result.draft.trunks).length, 2, 'both trunks stay');
    assert.ok(result.draft.roots['r-B'], 'the root stays on a refused pair');
    assert.ok(result.refusals.noHost, `refusal tallied (${JSON.stringify(result.refusals)})`);
});

test('mid-shaft proximity merges leaning trunks whose roots sit beyond ROOT_MERGE_RADIUS_MM', () => {
    const dist = ROOT_MERGE_RADIUS_MM + 1.5; // 4.5mm root spacing (> 3mm root merge radius)
    const s: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: dist, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: {
            A: trunk('A', 0, 12),
            B: {
                id: 'B',
                modelId: 'm',
                origin: 'standalone',
                rootId: 'r-B',
                segments: [{
                    id: 'seg-B',
                    diameter: 1,
                    bottomJoint: { id: 'j0-B', pos: { x: dist, y: 0, z: 1 }, diameter: 1 },
                    topJoint: { id: 'j1-B', pos: { x: MID_SHAFT_MERGE_DISTANCE_MM * 0.75, y: 0, z: 9.5 }, diameter: 1 },
                }],
                contactCone: cone('c-B', MID_SHAFT_MERGE_DISTANCE_MM * 0.75, 0, 10),
            },
        } as never,
    };

    const result = mergeNearbyTrunkRoots(s, 'm', OPTIONS);
    assert.equal(result.merged, 1, 'leaning mid-shaft within MID_SHAFT_MERGE_DISTANCE_MM triggers merge');
    assert.deepEqual(Object.keys(result.draft.trunks), ['A']);
    const hostedCount = Object.keys(result.draft.leaves).length + Object.keys(result.draft.branches).length;
    assert.equal(hostedCount, 1, 'victim tip re-fanned onto survivor');
});

test('multi-host overflow distributes victim contacts across neighbor trunks when primary survivor is full', () => {
    const s: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: 1.5, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-C': { id: 'r-C', modelId: 'm', transform: { pos: { x: 3.3, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: {
            A: trunk('A', 0, 12),
            B: trunk('B', 1.5, 10),
            C: trunk('C', 3.3, 12.5),
        } as never,
        knots: {
            kA: { id: 'kA', parentShaftId: 'seg-A', t: 0.5, pos: { x: 0, y: 0, z: 6 }, diameter: 1.1 },
            kB1: { id: 'kB1', parentShaftId: 'seg-B', t: 0.5, pos: { x: 1.5, y: 0, z: 5 }, diameter: 1.1 },
            kB2: { id: 'kB2', parentShaftId: 'seg-B', t: 0.6, pos: { x: 1.5, y: 0, z: 6 }, diameter: 1.1 },
        } as never,
        leaves: {
            lA: { id: 'lA', modelId: 'm', origin: 'standalone', parentKnotId: 'kA', contactCone: cone('clA', -1, 0, 11) } as never,
            lB1: { id: 'lB1', modelId: 'm', origin: 'standalone', parentKnotId: 'kB1', contactCone: cone('clB1', 1.5, 1, 10.5) } as never,
            lB2: { id: 'lB2', modelId: 'm', origin: 'standalone', parentKnotId: 'kB2', contactCone: cone('clB2', 1.5, -1, 10.5) } as never,
        },
    };

    // maxAttachments = 3: A already holds 1 leaf, so A absorbs 2 of B's 3 contacts and C absorbs the 3rd overflow contact.
    const result = mergeNearbyTrunkRoots(s, 'm', { ...OPTIONS, maxAttachments: 3 });
    assert.equal(result.merged, 1, 'victim dissolves across primary survivor + neighbor trunk');
    assert.equal(result.draft.trunks['B'], undefined, 'victim B is removed');
    assert.ok(result.draft.trunks['A'] && result.draft.trunks['C'], 'both A and C remain');
    const knotsOnC = Object.values(result.draft.knots).filter((k) => k.parentShaftId === 'seg-C');
    assert.ok(knotsOnC.length >= 1, 'neighbor C absorbed overflow attachment from victim B');
});

test('mesh collision between survivor shaft and victim tips rolls back merge cleanly', () => {
    initializeBVH();
    const box = new THREE.BoxGeometry(1.0, 6.0, 12.0);
    box.translate(1.0, 0, 6.0); // vertical wall between trunk A (x=0) and trunk B tips (x=2.2)
    accelerateGeometry(box);
    const obstacleMesh = new THREE.Mesh(box, new THREE.MeshBasicMaterial());

    const result = mergeNearbyTrunkRoots(snapshot(2.2), 'm', { ...OPTIONS, mesh: obstacleMesh });
    assert.equal(result.merged, 0, 'blocked re-fan rolls back merge');
    assert.equal(Object.keys(result.draft.trunks).length, 2, 'victim trunk B remains intact');
    assert.ok(result.refusals.blocked, `blocked refusal tallied (${JSON.stringify(result.refusals)})`);
});
test('a grid survivor accepts the full fan radius when absorbing a merge', () => {
    // B stands 0.9 mm from A but its tips fan 3.4 mm out, past the 2.5 mm
    // lattice reach. Ordinary placement must keep grid fans tight; a merge is
    // replacing the pillar, so the survivor uses the normal fan radius.
    const s = snapshot(0.9, 2.5);
    const result = mergeNearbyTrunkRoots(s, 'm', { ...OPTIONS, gridHostIds: new Set(['A']) });
    assert.equal(result.merged, 1, 'grid host absorbs a member fanned beyond the lattice reach');
    assert.deepEqual(Object.keys(result.draft.trunks), ['A']);
});

test('fat shafts that almost touch are candidates beyond the centerline floor', () => {
    const s: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: 6, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: {
            A: {
                ...trunk('A', 0, 12),
                segments: [{
                    id: 'seg-A', diameter: 1.8,
                    bottomJoint: { id: 'j0-A', pos: { x: 0, y: 0, z: 1 }, diameter: 1.8 },
                    topJoint: { id: 'j1-A', pos: { x: 0, y: 0, z: 11.5 }, diameter: 1.8 },
                }],
            },
            B: {
                id: 'B', modelId: 'm', origin: 'standalone', rootId: 'r-B',
                segments: [{
                    id: 'seg-B', diameter: 1.8,
                    bottomJoint: { id: 'j0-B', pos: { x: 6, y: 0, z: 1 }, diameter: 1.8 },
                    topJoint: { id: 'j1-B', pos: { x: 2.2, y: 0, z: 9.5 }, diameter: 1.8 },
                }],
                contactCone: cone('c-B', 2.2, 0, 10),
            },
        } as never,
    };
    const result = mergeNearbyTrunkRoots(s, 'm', OPTIONS);
    assert.equal(result.merged, 1, '2.2 mm centerlines with 1.8 mm shafts are surface-close');
    assert.deepEqual(Object.keys(result.draft.trunks), ['A']);
});

test('draftRemovePrimitive increments draftVersion on owned and immutable drafts', () => {
    const owned = createOwnedDraft(snapshot(2));
    const ownedV0 = draftVersion(owned);
    const afterKnot = draftRemovePrimitive(owned, 'knots', 'kB');
    assert.equal(afterKnot, owned, 'owned draft mutates in place');
    assert.equal(afterKnot.knots['kB'], undefined);
    assert.equal(draftVersion(afterKnot), ownedV0 + 1, 'owned knot removal increments draftVersion');

    const afterRoot = draftRemovePrimitive(afterKnot, 'roots', 'r-B');
    assert.equal(afterRoot.roots['r-B'], undefined);
    assert.equal(draftVersion(afterRoot), ownedV0 + 2, 'owned root removal increments draftVersion');

    const immutable = snapshot(2);
    const immV0 = draftVersion(immutable);
    const next1 = draftRemovePrimitive(immutable, 'knots', 'kB');
    assert.notEqual(next1, immutable, 'immutable draft returns a copy');
    assert.equal(next1.knots['kB'], undefined);
    assert.ok(immutable.knots['kB'], 'source immutable draft retains removed knot');
    assert.equal(draftVersion(immutable), immV0, 'source immutable draft version stays unchanged');
    assert.equal(draftVersion(next1), immV0 + 1, 'immutable knot removal increments draftVersion');

    const next2 = draftRemovePrimitive(next1, 'roots', 'r-B');
    assert.equal(next2.roots['r-B'], undefined);
    assert.equal(draftVersion(next2), immV0 + 2, 'chained immutable removal increments draftVersion');
});

test('multi-contact partial-merge refusal inside owned draft rolls back all created members and knots', () => {
    const base = snapshot(2);
    const s: SupportState = {
        ...base,
        knots: {
            kB1: { id: 'kB1', parentShaftId: 'seg-B', t: 0.3, pos: { x: 2, y: 0, z: 4 }, diameter: 1.1 },
            kB2: { id: 'kB2', parentShaftId: 'seg-B', t: 0.5, pos: { x: 2, y: 0, z: 5 }, diameter: 1.1 },
        } as never,
        leaves: {
            // Contact 1 (mid Z): close enough to attach as a leaf
            lBClose: {
                id: 'lBClose',
                modelId: 'm',
                origin: 'standalone',
                parentKnotId: 'kB1',
                contactCone: cone('clBClose', 2, 0, 5),
            } as never,
            // Contact 2 (lowest Z, evaluated last): out of fan reach -> refuses
            lBFar: {
                id: 'lBFar',
                modelId: 'm',
                origin: 'standalone',
                parentKnotId: 'kB2',
                contactCone: cone('clBFar', 20, 0, 4),
            } as never,
        },
    };

    const owned = createOwnedDraft(s);
    const result = mergeNearbyTrunkRoots(owned, 'm', OPTIONS);

    assert.equal(result.merged, 0, 'partial merge refusal merges zero trunks');
    assert.deepEqual(Object.keys(result.draft.trunks).sort(), ['A', 'B'], 'survivor and victim trunks remain intact');
    assert.ok(result.draft.roots['r-A'] && result.draft.roots['r-B'], 'both roots remain intact');
    assert.deepEqual(Object.keys(result.draft.leaves).sort(), ['lBClose', 'lBFar'], 'zero rm leaves remain');
    assert.deepEqual(Object.keys(result.draft.branches), [], 'zero rm branches remain');
    assert.deepEqual(Object.keys(result.draft.knots).sort(), ['kB1', 'kB2'], 'zero rm knots remain');
    assert.ok(
        !Object.values(result.draft.knots).some((knot) => knot.id === 'rm' || knot.id.startsWith('rm-') || knot.parentShaftId === 'seg-A'),
        'zero rm-* or survivor-hosted knots remain',
    );
    assert.ok((result.refusals.noHost ?? 0) >= 1, `refusal tallied (${JSON.stringify(result.refusals)})`);
});

test('4R-7: mergeNearbyTrunkRoots preserves distinct 2.0 mm world-lattice columns and merges off-lattice fallback into lattice survivor', () => {
    const base = snapshot(2.0);
    const twoMmOptions = {
        maxAngleDeg: 45,
        maxAttachments: 12,
        fanRadiusMm: 8,
        gridHostFanRadiusMm: 2.5,
        gridHostIds: new Set<string>(),
        worldGridSpacingMm: 2.0,
        autoSettings: createDefaultAutoSupportSettings(),
    };

    const preserved = mergeNearbyTrunkRoots(base, 'm', twoMmOptions);
    assert.equal(preserved.merged, 0, 'distinct (0,0) and (2,0) lattice trunks do not merge on 2.0mm grid');
    assert.deepEqual(Object.keys(preserved.draft.trunks).sort(), ['A', 'B']);

    // Off-lattice taller trunk at (0.3, 0.2) within rootDist <= 3.0 merges INTO lattice trunk at (0,0).
    const withOffLattice: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-L': { id: 'r-L', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-Off': { id: 'r-Off', modelId: 'm', transform: { pos: { x: 0.3, y: 0.2, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: {
            L: trunk('L', 0, 10),
            Off: trunk('Off', 0.3, 12),
        } as never,
    };
    const mergedOff = mergeNearbyTrunkRoots(withOffLattice, 'm', twoMmOptions);
    assert.equal(mergedOff.merged, 1, 'off-lattice fallback merges into standing lattice column');
    assert.deepEqual(Object.keys(mergedOff.draft.trunks), ['L'], 'on-lattice trunk survives over taller off-lattice trunk');
});

function makeLedgerEntry(
    displayId: string,
    kind: ForestLedgerEntry['kind'],
    entityId: string,
    islandId: string,
    zHeight: number,
): ForestLedgerEntry {
    return {
        displayId,
        kind,
        entityId,
        islandId,
        areaMm2: 12,
        zHeight,
        preset: 'structure',
        bandShaftMm: 1.0,
    };
}

test('TD-C1: chained multi-victim root merge (C -> B -> A) emits commit-only replacements and keeps forestLedger 1-to-1 synchronized', () => {
    const s: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: 2.0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-C': { id: 'r-C', modelId: 'm', transform: { pos: { x: 3.5, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: {
            A: { ...trunk('A', 0, 14), origin: 'overhang' },
            B: { ...trunk('B', 2.0, 12), origin: 'overhang' },
            C: { ...trunk('C', 3.5, 10), origin: 'overhang' },
        } as never,
        knots: {
            kC: { id: 'kC', parentShaftId: 'seg-C', t: 0.5, pos: { x: 3.5, y: 0, z: 5 }, diameter: 1.1 },
        } as never,
        leaves: {
            lC: {
                id: 'lC',
                modelId: 'm',
                origin: 'overhang',
                parentKnotId: 'kC',
                contactCone: cone('clC', 3.5, 0.5, 10.5),
            } as never,
        },
    };

    const ledger: ForestLedgerEntry[] = [
        makeLedgerEntry('oh-A', 'trunk', 'A', 'reg-1', 14),
        makeLedgerEntry('oh-B', 'trunk', 'B', 'reg-1', 12),
        makeLedgerEntry('oh-C', 'trunk', 'C', 'reg-1', 10),
        makeLedgerEntry('oh-lC', 'leaf', 'lC', 'reg-1', 10.5),
    ];

    const result = mergeNearbyTrunkRoots(s, 'm', OPTIONS);
    assert.equal(result.merged, 2, 'C merges into B first (1.5mm), then B merges into A (2.0mm)');
    assert.deepEqual(result.mergedTrunkIds, ['C', 'B']);
    assert.deepEqual(Object.keys(result.draft.trunks), ['A']);

    // Commit-only replacements must cover both hops: C, lC -> B, then B and intermediate rm-* -> A.
    assert.ok(Array.isArray(result.replacements), 'RootMergeResult emits replacements array');
    assert.equal(result.replacements.length, 5, `Expected 5 chained replacements (2 for C->B + 3 for B->A), got ${result.replacements.length}`);
    for (const rep of result.replacements) {
        assert.ok(rep.newKind === 'leaf' || rep.newKind === 'branch', `Unexpected newKind: ${rep.newKind}`);
        assert.ok(rep.newEntityId.length > 0 && rep.newEntityId !== rep.oldEntityId, `Expected new entityId, got ${rep.newEntityId}`);
        assert.ok(rep.newHostId === 'B' || rep.newHostId === 'A', `Unexpected newHostId: ${rep.newHostId}`);
    }

    const updated = applyRootMergeLedgerReplacements(ledger, result.replacements);
    assert.equal(updated, 5, 'O(L + R) helper applies all 5 chained replacement hops');

    // Verify 1-to-1 sync with live draft entities and 0 dropped overhang contacts.
    const liveEntities = new Map<string, ForestLedgerEntry['kind']>();
    for (const t of Object.values(result.draft.trunks)) liveEntities.set(t.id, 'trunk');
    for (const l of Object.values(result.draft.leaves)) liveEntities.set(l.id, 'leaf');
    for (const b of Object.values(result.draft.branches)) liveEntities.set(b.id, 'branch');

    assert.equal(liveEntities.size, 4, 'all 4 overhang contacts survive in draft');
    assert.equal(ledger.length, 4, 'ledger retains all 4 rows');
    const ledgerEntityIds = new Set(ledger.map((e) => e.entityId));
    assert.equal(ledgerEntityIds.size, 4, 'all 4 ledger rows map to distinct live entities');
    for (const row of ledger) {
        assert.equal(liveEntities.get(row.entityId), row.kind, `ledger row ${row.displayId} -> ${row.entityId} matches live ${row.kind}`);
    }
    assert.deepEqual(
        ledger.map((e) => e.displayId),
        ['oh-A', 'oh-B', 'oh-C', 'oh-lC'],
        'original displayIds preserved in-place',
    );
});

test('TD-C1: 2-level (Branch + Leaf) victim dissolution emits commit-only replacements and rollback emits zero replacements', () => {
    const s: SupportState = {
        ...createEmptySupportCollections(),
        selectedId: null,
        hoveredId: null,
        roots: {
            'r-A': { id: 'r-A', modelId: 'm', transform: { pos: { x: 0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
            'r-B': { id: 'r-B', modelId: 'm', transform: { pos: { x: 2.0, y: 0, z: 0 } }, diameter: 2.5, diskHeight: 0.5, coneHeight: 0.5 } as never,
        },
        trunks: {
            A: { ...trunk('A', 0, 14), origin: 'overhang' },
            B: { ...trunk('B', 2.0, 12), origin: 'overhang' },
        } as never,
        knots: {
            kB: { id: 'kB', parentShaftId: 'seg-B', t: 0.45, pos: { x: 2.0, y: 0, z: 5.5 }, diameter: 1.1 },
            kBrB: { id: 'kBrB', parentShaftId: 'seg-brB', t: 0.5, pos: { x: 2.25, y: 0, z: 7.5 }, diameter: 1.0 },
        } as never,
        branches: {
            brB: {
                id: 'brB',
                modelId: 'm',
                origin: 'overhang',
                parentKnotId: 'kB',
                segments: [{
                    id: 'seg-brB',
                    diameter: 0.9,
                    bottomJoint: { id: 'jb0', pos: { x: 2.0, y: 0, z: 5.5 }, diameter: 0.9 },
                    topJoint: { id: 'jb1', pos: { x: 2.5, y: 0, z: 9.5 }, diameter: 0.9 },
                }],
                contactCone: cone('cbrB', 2.5, 0, 10.0),
            } as never,
        },
        leaves: {
            lB2: {
                id: 'lB2',
                modelId: 'm',
                origin: 'overhang',
                parentKnotId: 'kBrB',
                contactCone: cone('clB2', 2.8, 0.5, 10.5),
            } as never,
        },
    };

    const ledger: ForestLedgerEntry[] = [
        makeLedgerEntry('oh-A', 'trunk', 'A', 'reg-2', 14),
        makeLedgerEntry('oh-B', 'trunk', 'B', 'reg-2', 12),
        makeLedgerEntry('oh-brB', 'branch', 'brB', 'reg-2', 10.0),
        makeLedgerEntry('oh-lB2', 'leaf', 'lB2', 'reg-2', 10.5),
    ];

    const committed = mergeNearbyTrunkRoots(s, 'm', OPTIONS);
    assert.equal(committed.merged, 1);
    assert.equal(committed.draft.trunks['B'], undefined);
    assert.equal(committed.draft.branches['brB'], undefined);
    assert.equal(committed.draft.leaves['lB2'], undefined);
    assert.equal(committed.replacements.length, 3, 'replacements emitted for victim B + branch brB + 2nd-level leaf lB2');
    assert.deepEqual(
        committed.replacements.map((r) => r.oldEntityId).sort(),
        ['B', 'brB', 'lB2'],
    );
    for (const rep of committed.replacements) {
        assert.equal(rep.newHostId, 'A');
        assert.ok(rep.newEntityId.length > 0 && rep.newEntityId !== rep.oldEntityId);
        const coll = rep.newKind === 'leaf' ? committed.draft.leaves : committed.draft.branches;
        const entity = coll[rep.newEntityId];
        assert.ok(entity, `committed ${rep.newKind} ${rep.newEntityId} exists in draft`);
        const hostKnot = committed.draft.knots[entity.parentKnotId];
        assert.ok(
            hostKnot && (hostKnot.parentShaftId === 'seg-A' || hostKnot.parentShaftId === 'A'),
            `committed ${rep.newKind} hangs off survivor A`,
        );
    }

    applyRootMergeLedgerReplacements(ledger, committed.replacements);
    for (const row of ledger) {
        if (row.displayId === 'oh-A') {
            assert.equal(row.entityId, 'A');
            assert.equal(row.kind, 'trunk');
        } else {
            const live = row.kind === 'leaf'
                ? committed.draft.leaves[row.entityId]
                : committed.draft.branches[row.entityId];
            assert.ok(live, `ledger row ${row.displayId} -> ${row.entityId} exists in draft.${row.kind}`);
            const hostKnot = committed.draft.knots[live.parentKnotId];
            assert.ok(
                hostKnot && (hostKnot.parentShaftId === 'seg-A' || hostKnot.parentShaftId === 'A'),
                `${row.displayId} re-keyed to member hosted on survivor A`,
            );
        }
    }

    // Rollback (refused pair): must emit ZERO replacements.
    const rolledBack = mergeNearbyTrunkRoots(snapshot(2, 20), 'm', OPTIONS);
    assert.equal(rolledBack.merged, 0);
    assert.deepEqual(rolledBack.replacements, [], 'rolled-back merge emits zero replacements');
});
