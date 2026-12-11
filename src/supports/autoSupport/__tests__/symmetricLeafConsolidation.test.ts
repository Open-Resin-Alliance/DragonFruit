import assert from 'node:assert/strict';
import test from 'node:test';

import { createEmptySupportCollections } from '../../supportTypeRegistry';
import { setSettings } from '../../Settings/state';
import { createDefaultSettings } from '../../Settings/types';
import type { SupportState, Vec3 } from '../../types';
import {
    collectContinuousAndKnottedCandidates,
    rehostLongLeavesToCloserHosts,
} from '../leafConsolidation';
import * as autoPlace from '../autoPlace';
import type { FanShaftPoint } from '../autoPlace';

function emptyDraft(): SupportState {
    return {
        ...createEmptySupportCollections(),
        selectedId: null,
        selectedCategory: null,
        hoveredId: null,
        hoveredCategory: 'none',
        interactionWarning: null,
    };
}

function addTrunk(
    draft: SupportState,
    id: string,
    x: number,
    y: number,
    z0: number,
    z1: number,
    diameter = 1.0,
): void {
    draft.roots[`r-${id}`] = {
        id: `r-${id}`,
        modelId: 'm',
        transform: { pos: { x, y, z: 0 } },
        diameter: 2.4,
        diskHeight: 0.5,
        coneHeight: 0.5,
    } as never;
    draft.trunks[id] = {
        id,
        modelId: 'm',
        rootId: `r-${id}`,
        origin: 'island',
        segments: [{
            id: `seg-${id}`,
            diameter,
            bottomJoint: { id: `${id}-b`, pos: { x, y, z: z0 }, diameter: diameter + 0.1 },
            topJoint: { id: `${id}-t`, pos: { x, y, z: z1 }, diameter: diameter + 0.1 },
        }],
        contactCone: {
            id: `c-${id}`,
            pos: { x, y, z: z1 + 0.5 },
            normal: { x: 0, y: 0, z: -1 },
            profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: diameter, lengthMm: 2, penetrationMm: 0 },
        },
    } as never;
}

function addLeafOnTrunk(
    draft: SupportState,
    leafId: string,
    knotId: string,
    trunkId: string,
    knotPos: Vec3,
    tipPos: Vec3,
    t: number,
    bodyDiameterMm = 0.7,
): void {
    if (!draft.knots[knotId]) {
        draft.knots[knotId] = {
            id: knotId,
            parentShaftId: `seg-${trunkId}`,
            t,
            pos: { ...knotPos },
            diameter: 1.125,
        } as never;
    }
    draft.leaves[leafId] = {
        id: leafId,
        modelId: 'm',
        origin: 'overhang',
        parentKnotId: knotId,
        contactCone: {
            id: `cc-${leafId}`,
            pos: { ...tipPos },
            normal: { x: 0, y: 0, z: -1 },
            profile: {
                type: 'disk',
                contactDiameterMm: 0.28,
                bodyDiameterMm,
                lengthMm: 2,
                penetrationMm: 0,
            },
        },
    } as never;
}

function shaftSamplesForTrunk(trunkId: string, x: number, y: number, z0: number, z1: number, steps = 10): FanShaftPoint[] {
    const samples: FanShaftPoint[] = [];
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        samples.push({
            hostTypeId: 'trunk',
            hostId: trunkId,
            segmentId: `seg-${trunkId}`,
            t,
            pos: { x, y, z: z0 + (z1 - z0) * t },
            diameter: 1.0,
        });
    }
    return samples;
}

test('PR-C6: debugSymmetricLeafConsolidation === false is a strict legacy no-op', () => {
    setSettings(createDefaultSettings());

    // 1) Legacy topDownHosts sort strictly uses descending Z without radial tie-break.
    const hosts = [
        { hostId: 'far-high', entity: { contactCone: { pos: { x: 10, y: 0, z: 12.10 } } } },
        { hostId: 'near-mid', entity: { contactCone: { pos: { x: 1, y: 0, z: 12.00 } } } },
    ];
    const legacySorted = autoPlace.sortTopDownConsolidationHosts([...hosts], {
        symmetricConsolidation: false,
        centroidXY: { x: 0, y: 0 },
    });
    assert.deepEqual(legacySorted.map((h) => h.hostId), ['far-high', 'near-mid']);

    // 2) Legacy collectContinuousAndKnottedCandidates rejects opposing knot when span slack is 0.60 mm (> 0.35 mm)
    // and does NOT emit a dual continuous candidate alongside a snapped knot.
    const draft = emptyDraft();
    addTrunk(draft, 'tA', 0, 0, 1, 15);
    // Existing leaf (+x) anchored at knot z = 8.70, tip at (+2.5, 0, 12.0).
    // Target at (-2.5, 0, 12.0): optimal continuous knot at 45° is z = 9.50 (span = 3.5355 mm).
    // Existing knot at z = 8.70 has span = hypot(2.5, 3.3) = 4.1400 mm -> slack = 0.6045 mm (in (0.35, 0.65]!).
    addLeafOnTrunk(draft, 'leaf-pos', 'k-pair', 'tA', { x: 0, y: 0, z: 8.70 }, { x: 2.5, y: 0, z: 12.0 }, (8.70 - 1) / 14);
    const pool = shaftSamplesForTrunk('tA', 0, 0, 1, 15);

    const legacyCand = collectContinuousAndKnottedCandidates({
        shaftPoints: pool,
        draft,
        modelId: 'm',
        target: { x: -2.5, y: 0, z: 12.0 },
        gridHostIds: new Set(),
        fanRadiusMm: 5.5,
        gridHostFanRadiusMm: 5.5,
        maxAngleDeg: 45,
        shaftDiaMm: 1.0,
        tipLenMm: 2.5,
        maxUnbracedSpanMm: 18,
        explicitUnlimitedRescue: false,
    });
    assert.equal(
        legacyCand.candidates.filter((c) => c.reuseKnotId !== undefined).length,
        0,
        'legacy mode must NOT snap opposing knot at 0.60 mm slack (> 0.35 mm)',
    );
    assert.equal(legacyCand.candidates[0].reuseKnotId, undefined);
    assert.equal(legacyCand.candidates[0].knotScoreBonusMm, undefined);

    // Also verify when legacy DOES snap (knot at z = 9.30, slack = 0.14 mm <= 0.35 mm),
    // legacy mode does NOT emit a dual continuous t* candidate at z = 9.50.
    draft.knots['k-pair'].pos.z = 9.30;
    draft.knots['k-pair'].t = (9.30 - 1) / 14;
    const legacySnap = collectContinuousAndKnottedCandidates({
        shaftPoints: pool,
        draft,
        modelId: 'm',
        target: { x: -2.5, y: 0, z: 12.0 },
        gridHostIds: new Set(),
        fanRadiusMm: 5.5,
        gridHostFanRadiusMm: 5.5,
        maxAngleDeg: 45,
        shaftDiaMm: 1.0,
        tipLenMm: 2.5,
        maxUnbracedSpanMm: 18,
        explicitUnlimitedRescue: false,
    });
    assert.equal(legacySnap.candidates.filter((c) => c.reuseKnotId === 'k-pair').length, 1);
    assert.equal(
        legacySnap.candidates.some((c) => c.reuseKnotId === undefined && Math.abs(c.sp.pos.z - 9.50) < 0.05),
        false,
        'legacy mode must not emit dual continuous t* candidate when snapped',
    );
});

test('PR-C6: debugSymmetricLeafConsolidation === true groups bilateral symmetric tips into matched opposing-azimuth pairs and emits dual fallback', () => {
    setSettings(createDefaultSettings());

    // 1) Symmetric topDownHosts tie-breaks tips within <= 0.25 mm Z by radial XY distance from centroid, then (x, y).
    const hosts = [
        { hostId: 'outer-right', entity: { contactCone: { pos: { x: 8, y: 0, z: 12.18 } } } },
        { hostId: 'inner-right', entity: { contactCone: { pos: { x: 3, y: 0, z: 12.00 } } } },
        { hostId: 'outer-left', entity: { contactCone: { pos: { x: -8, y: 0, z: 12.05 } } } },
        { hostId: 'inner-left', entity: { contactCone: { pos: { x: -3, y: 0, z: 12.12 } } } },
    ];
    const symSorted = autoPlace.sortTopDownConsolidationHosts([...hosts], {
        symmetricConsolidation: true,
        centroidXY: { x: 0, y: 0 },
    });
    assert.deepEqual(
        symSorted.map((h) => h.hostId),
        ['inner-left', 'inner-right', 'outer-left', 'outer-right'],
        'symmetric tie-break pairs inner bilateral tips first, then outer bilateral tips, in deterministic (x, y) order',
    );

    // 2) Opposing-azimuth knot snap with 0.60 mm slack (<= 0.65 mm) + -0.35 mm bonus + dual continuous candidate emission.
    const draft = emptyDraft();
    addTrunk(draft, 'tA', 0, 0, 1, 15);
    addLeafOnTrunk(draft, 'leaf-pos', 'k-pair', 'tA', { x: 0, y: 0, z: 8.70 }, { x: 2.5, y: 0, z: 12.0 }, (8.70 - 1) / 14);
    const pool = shaftSamplesForTrunk('tA', 0, 0, 1, 15);

    const symCand = collectContinuousAndKnottedCandidates({
        shaftPoints: pool,
        draft,
        modelId: 'm',
        target: { x: -2.5, y: 0, z: 12.0 },
        gridHostIds: new Set(),
        fanRadiusMm: 5.5,
        gridHostFanRadiusMm: 5.5,
        maxAngleDeg: 45,
        shaftDiaMm: 1.0,
        tipLenMm: 2.5,
        maxUnbracedSpanMm: 18,
        explicitUnlimitedRescue: false,
        symmetricConsolidation: true,
    });

    const snapped = symCand.candidates.find((c) => c.reuseKnotId === 'k-pair');
    const continuous = symCand.candidates.find((c) => c.reuseKnotId === undefined && Math.abs(c.sp.pos.z - 9.50) < 0.05);
    assert.ok(snapped, 'symmetric mode must snap opposing-azimuth matched-Z knot up to 0.65 mm slack');
    assert.equal(snapped.knotScoreBonusMm, -0.35, 'balanced opposing knot gets -0.35 mm effective distance bonus');
    assert.ok(continuous, 'symmetric mode must ALSO emit continuous t* fallback candidate');

    // 3) End-to-end fanLeafToHost snaps bilateral opposing tip onto the shared opposing knot over a slightly shorter un-paired alternative.
    const draftPair = emptyDraft();
    addTrunk(draftPair, 'tCenter', 0, 0, 1, 15);
    // Existing right-side leaf on tCenter at knot z = 9.25, tip at (+2.5, 0, 12.0) (span = hypot(2.5, 2.75) = 3.716 mm)
    addLeafOnTrunk(draftPair, 'leaf-R', 'k-center', 'tCenter', { x: 0, y: 0, z: 9.25 }, { x: 2.5, y: 0, z: 12.0 }, (9.25 - 1) / 14);
    // Competing unpaired trunk tSide at (-4.9, 0) slightly closer to left tip (-2.5, 0, 12.0): lateral = 2.40 mm vs 2.50 mm (span 3.394 vs 3.716 mm -> 0.32 mm shorter raw!)
    addTrunk(draftPair, 'tSide', -4.9, 0, 1, 15);
    const pairPool = [
        ...shaftSamplesForTrunk('tCenter', 0, 0, 1, 15),
        ...shaftSamplesForTrunk('tSide', -4.9, 0, 1, 15),
    ];

    const resOff = autoPlace.fanLeafToHost(
        { x: -2.5, y: 0, z: 12.0 },
        'm',
        pairPool,
        new Set(),
        'sym-off',
        5.5,
        5.5,
        45,
        12,
        draftPair,
        undefined,
        'overhang',
        'nearest',
        undefined,
        undefined,
        { debugSymmetricLeafConsolidation: false },
    );
    assert.equal(resOff.ok, true);
    if (resOff.ok) {
        assert.equal(resOff.hostId, 'tSide', 'legacy mode picks marginally shorter unpaired host');
    }

    const resOn = autoPlace.fanLeafToHost(
        { x: -2.5, y: 0, z: 12.0 },
        'm',
        pairPool,
        new Set(),
        'sym-on',
        5.5,
        5.5,
        45,
        12,
        draftPair,
        undefined,
        'overhang',
        'nearest',
        undefined,
        undefined,
        { debugSymmetricLeafConsolidation: true },
    );
    assert.equal(resOn.ok, true);
    if (resOn.ok) {
        assert.equal(resOn.hostId, 'tCenter', 'symmetric mode pairs opposing leaf on shared host tCenter');
        const createdLeaf = resOn.draft.leaves[resOn.entityId];
        assert.equal(createdLeaf?.parentKnotId, 'k-center', 'symmetric mode reuses the opposing pair knot at matching height');
    }
});

test('PR-C6: soft crossing avoidance picks clean non-crossing host when available, and NEVER vetoes when crossing path is the only valid host', () => {
    setSettings(createDefaultSettings());

    // Build Trunk A at (0, 0) with a 4-leaf bundle.
    // One leaf runs from (0, 0, 8.5) -> (0, 3.0, 11.7) (along +Y, passing through (0, 1.5, 10.1)).
    const draft = emptyDraft();
    addTrunk(draft, 'tA', 0, 0, 1, 16);
    addLeafOnTrunk(draft, 'a1', 'k-a', 'tA', { x: 0, y: 0, z: 8.5 }, { x: 0, y: 3.0, z: 11.7 }, 7.5 / 15, 0.7);
    addLeafOnTrunk(draft, 'a2', 'k-a', 'tA', { x: 0, y: 0, z: 8.5 }, { x: 0, y: -3.0, z: 11.7 }, 7.5 / 15, 0.7);
    addLeafOnTrunk(draft, 'a3', 'k-a', 'tA', { x: 0, y: 0, z: 8.5 }, { x: 3.0, y: 0, z: 11.7 }, 7.5 / 15, 0.7);
    addLeafOnTrunk(draft, 'a4', 'k-a', 'tA', { x: 0, y: 0, z: 8.5 }, { x: -3.0, y: 0, z: 11.7 }, 7.5 / 15, 0.7);

    // 5th leaf target at (1.5, 1.5, 12.85):
    // - Host B at (-1.30, 1.5): lateral = 2.80 mm -> optimal continuous knot at z = 10.05, span = 3.960 mm (<= 4.5 mm leaf).
    //   The segment (-1.30, 1.5, 10.05) -> (1.50, 1.5, 12.85) crosses over leaf a1's midpoint (0, 1.5, 10.10) at z = 11.35
    //   (Δz = 1.25 mm -> 3D skew distance ≈ 0.71 mm): 3D-CLEAR (> 0.52 mm frustum bound), with near-miss surface clearance
    //   d_min ≈ 0.22 mm in [0.08, 0.75) (~0.96 mm soft penalty)!
    // - Host C at (4.55, 1.5): lateral = 3.05 mm -> optimal continuous knot at z = 9.80, span = 4.313 mm (<= 4.5 mm leaf,
    //   0.35 mm longer, completely clean!).
    addTrunk(draft, 'tB-cross', -1.30, 1.5, 1, 16);
    addTrunk(draft, 'tC-clean', 4.55, 1.5, 1, 16);

    const bothPool = [
        ...shaftSamplesForTrunk('tB-cross', -1.30, 1.5, 1, 16),
        ...shaftSamplesForTrunk('tC-clean', 4.55, 1.5, 1, 16),
    ];
    const target = { x: 1.5, y: 1.5, z: 12.85 };

    // Legacy mode (flag false): picks slightly closer crossing host tB-cross.
    const legacyRes = autoPlace.fanLeafToHost(
        target,
        'm',
        bothPool,
        new Set(),
        'cross-off',
        5.5,
        5.5,
        45,
        12,
        draft,
        undefined,
        'overhang',
        'nearest',
        undefined,
        undefined,
        { debugSymmetricLeafConsolidation: false },
    );
    assert.equal(legacyRes.ok, true);
    if (legacyRes.ok) {
        assert.equal(legacyRes.hostId, 'tB-cross', 'legacy mode picks shorter host even with near-miss crossing');
    }

    // Symmetric mode (flag true): soft crossing penalty steers 5th leaf to clean non-crossing host tC-clean.
    const symRes = autoPlace.fanLeafToHost(
        target,
        'm',
        bothPool,
        new Set(),
        'cross-on',
        5.5,
        5.5,
        45,
        12,
        draft,
        undefined,
        'overhang',
        'nearest',
        undefined,
        undefined,
        { debugSymmetricLeafConsolidation: true },
    );
    assert.equal(symRes.ok, true);
    if (symRes.ok) {
        assert.equal(symRes.hostId, 'tC-clean', 'symmetric mode prefers clean non-crossing host via soft penalty');
    }

    // Non-vetoing guarantee: when tB-cross is the ONLY 3D-clear valid host, attachment STILL succeeds!
    const onlyCrossingPool = shaftSamplesForTrunk('tB-cross', -1.30, 1.5, 1, 16);
    const nonVetoRes = autoPlace.fanLeafToHost(
        target,
        'm',
        onlyCrossingPool,
        new Set(),
        'cross-only',
        5.5,
        5.5,
        45,
        12,
        draft,
        undefined,
        'overhang',
        'nearest',
        undefined,
        undefined,
        { debugSymmetricLeafConsolidation: true },
    );
    assert.equal(nonVetoRes.ok, true, 'soft crossing penalty must NEVER veto the only valid 3D-clear host');
    if (nonVetoRes.ok) {
        assert.equal(nonVetoRes.hostId, 'tB-cross');
    }
});

test('PR-C6: rehostLongLeavesToCloserHosts preserves clean opposing-pair knot unless span reduction >= 1.0 mm', () => {
    setSettings(createDefaultSettings());

    const makePairedDraft = () => {
        const d = emptyDraft();
        addTrunk(d, 'tA', 0, 0, 1, 16);
        // Opposing pair on shared knot k-pair at z = 9.0, tips at (+3.0, 0, 12.0) and (-3.0, 0, 12.0)
        // Old span = hypot(3.0, 3.0) = 4.2426 mm (> 3.2 mm threshold)
        addLeafOnTrunk(d, 'leaf-pos', 'k-pair', 'tA', { x: 0, y: 0, z: 9.0 }, { x: 3.0, y: 0, z: 12.0 }, 8 / 15);
        addLeafOnTrunk(d, 'leaf-neg', 'k-pair', 'tA', { x: 0, y: 0, z: 9.0 }, { x: -3.0, y: 0, z: 12.0 }, 8 / 15);
        return d;
    };

    const runWithOfferedSpan = (symmetricConsolidation: boolean, offeredSpanMm: number) => {
        const d = makePairedDraft();
        return rehostLongLeavesToCloserHosts(d, 'm', {
            rehostRadiusMm: 6.0,
            symmetricConsolidation,
            collectShaftPoints: () => [{
                hostTypeId: 'trunk',
                hostId: 'tCloser',
                segmentId: 'seg-tCloser',
                t: 0.5,
                pos: { x: 2.0, y: 0, z: 10.0 },
                diameter: 1.0,
            }],
            tryAttachCloserLeaf: ({ draftWithoutOld, tipPos, oldLeafId }) => {
                if (oldLeafId !== 'leaf-pos') return { ok: false };
                const next = {
                    ...draftWithoutOld,
                    leaves: {
                        ...draftWithoutOld.leaves,
                        'leaf-rehosted': {
                            id: 'leaf-rehosted',
                            modelId: 'm',
                            origin: 'overhang',
                            parentKnotId: 'k-new',
                            contactCone: {
                                id: 'cc-new',
                                pos: { ...tipPos },
                                normal: { x: 0, y: 0, z: -1 },
                                profile: { type: 'disk', contactDiameterMm: 0.28, bodyDiameterMm: 0.7, lengthMm: 2, penetrationMm: 0 },
                            },
                        } as never,
                    },
                };
                return { ok: true, kind: 'leaf', draft: next, entityId: 'leaf-rehosted', distMm: offeredSpanMm };
            },
        });
    };

    // Old span = 4.2426 mm. Offered span = 3.54 mm -> reduction = 0.70 mm (>= 0.50 legacy, < 1.00 symmetric).
    const legacySmallGain = runWithOfferedSpan(false, 3.54);
    assert.equal(legacySmallGain.rehostedCount, 1, 'legacy mode rehosts at 0.70 mm span reduction');

    const symSmallGain = runWithOfferedSpan(true, 3.54);
    assert.equal(symSmallGain.rehostedCount, 0, 'symmetric mode preserves clean opposing-pair knot when reduction < 1.0 mm');
    assert.ok(symSmallGain.draft.leaves['leaf-pos'], 'original opposing leaf stays intact');

    // Offered span = 3.10 mm -> reduction = 1.14 mm (>= 1.00 mm).
    const symLargeGain = runWithOfferedSpan(true, 3.10);
    assert.equal(symLargeGain.rehostedCount, 1, 'symmetric mode allows rehosting when reduction >= 1.0 mm');
});
