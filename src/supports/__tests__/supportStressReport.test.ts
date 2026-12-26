import assert from 'node:assert/strict';
import test from 'node:test';

import { HIGH_LEVERAGE_SPAN_MM, type PrintabilityReport } from '../autoSupport/printability';
import { isSliceVerifiedClosedForCollections } from '../autoSupport/frameStressState';
import type { SupportFrameStressReport } from '../autoSupport/supportGraphStress';
import {
    summarizeSupportStress,
    supportStressReportToText,
} from '../autoSupport/supportStressReport';
import type { ToppleRiskReport } from '../autoSupport/toppleRisk';
import { ROCKING_THRESHOLD_MM } from '../autoSupport/toppleRisk';

function makeFrame(overrides: Partial<SupportFrameStressReport> = {}): SupportFrameStressReport {
    return {
        nodeCount: 24,
        rootCount: 4,
        tipCount: 8,
        memberCount: 20,
        braceCount: 6,
        layersEvaluated: 3,
        peakLayerZMm: 14.5,
        peakLayerPeelForceN: 4.2,
        maxTipUtilizationPct: 48,
        overloadedTips: 0,
        maxMemberUtilizationPct: 55,
        overloadedMembers: 0,
        memberEvaluation: 'evaluated',
        maxPeelMomentResidualNmm: 0,
        worstPeelMomentResidualZMm: 0,
        peelMomentsBalanced: true,
        maxTipDeflectionMm: 0.04,
        maxTipRockingMm: 0.02,
        solverMode: 'frame3d',
        hotspots: [
            {
                entityId: 'trunk-1111aaaa',
                entityKind: 'trunk',
                kind: 'member',
                utilizationPct: 55,
                peakStressMpa: 6.6,
                layerZMm: 14.5,
                pos: { x: 1, y: 2, z: 14.5 },
            },
        ],
        layerProfile: [
            { zMm: 5.0, areaMm2: 40, peelForceN: 1.1, maxTipUtilPct: 12, maxMemberUtilPct: 18, critical: false },
            { zMm: 14.5, areaMm2: 180, peelForceN: 4.2, maxTipUtilPct: 48, maxMemberUtilPct: 55, critical: true },
        ],
        memberSegments: [],
        tipPoints: [],
        ...overrides,
    };
}

function makePrintability(overrides: Partial<PrintabilityReport> = {}): PrintabilityReport {
    return {
        verdict: 'ready',
        regions: [],
        uncoveredRegions: 0,
        deficientRegions: 0,
        criticalRegions: 0,
        totalFootprintAreaMm2: 120,
        uncoveredAreaMm2: 0,
        uncoveredFraction: 0,
        worst: null,
        loadBudget: {
            rows: [],
            totalDemandMm2: 120,
            totalCapacityMm2: 160,
            wouldAdd: 0,
            wouldCull: 0,
            islandsInDeficit: 0,
            islandsInSurplus: 1,
            islandsWithoutArea: 0,
            worst: null,
        },
        peelCurve: [
            { zMm: 14.5, areaMm2: 180, peelForceN: 4.2, maxTipUtilPct: 0, maxMemberUtilPct: 0, critical: false },
        ],
        peakPeelForceN: 4.2,
        peakPeelLayerZMm: 14.5,
        peakAreaJumpRatio: 1.8,
        maxFreeSpanMm: 2.4,
        frameMaxUtilizationPct: 55,
        policyExcludedIslands: 0,
        excludedIslands: 0,
        unscoredIslands: 0,
        ...overrides,
    };
}

function makeTopple(overrides: Partial<ToppleRiskReport> = {}): ToppleRiskReport {
    return {
        comDepthMm: 6.2,
        peelMomentNmm: 18.4,
        peakLayerForceN: 4.2,
        requiredAdhesionMpa: 0.012,
        complianceMm: 0.04,
        outcome: 'adhesionBound',
        ...overrides,
    };
}

test('unevaluated members never make a report read ready-safe or overloaded', () => {
    const rigid = summarizeSupportStress({
        frame: makeFrame({
            memberEvaluation: 'rigid-body-only',
            maxMemberUtilizationPct: 240,
            overloadedMembers: 3,
        }),
        printability: makePrintability(),
        topple: makeTopple(),
    });
    assert.equal(rigid.level, 'ready', 'unmeasured member capacity is not an overload');
    assert.equal(rigid.overloadedCount, 0);
    assert.equal(rigid.peakUtilizationPct, 48, 'only the valid tip utilization is reported');

    const text = supportStressReportToText({
        frame: makeFrame({ memberEvaluation: 'not-converged', maxMemberUtilizationPct: 240, overloadedMembers: 3 }),
    });
    assert.ok(text.includes('member max not evaluated (solver hit iteration limit)'), text);
    assert.ok(!text.includes('member max 240%'), 'a failed solve must not print its numeric max as a result');
});

test('an unbalanced peel moment is a critical verdict that reports its residual', () => {
    const frame = makeFrame({
        peelMomentsBalanced: false,
        maxPeelMomentResidualNmm: 28.3,
        worstPeelMomentResidualZMm: 14.5,
    });
    const summary = summarizeSupportStress({
        frame,
        printability: makePrintability(),
        topple: makeTopple(),
    });
    assert.equal(summary.level, 'critical');
    assert.equal(summary.primaryIssue, 'unbalancedPeelMoment');

    const text = supportStressReportToText({
        frame,
        printability: makePrintability(),
        topple: makeTopple(),
    });
    assert.ok(text.includes('28.3N·mm'), `finding must state the residual:\n${text}`);
    assert.ok(text.includes('Peel moments: UNBALANCED'), `report must carry the residual line:\n${text}`);
});

test('summarizeSupportStress ranks critical, attention, ready, and unanalyzed consistently', () => {
    assert.deepEqual(summarizeSupportStress({}), {
        level: 'unanalyzed',
        primaryIssue: 'unanalyzed',
        peakUtilizationPct: 0,
        overloadedCount: 0,
    });

    const ready = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
    });
    assert.equal(ready.level, 'ready');
    assert.equal(ready.primaryIssue, 'none');

    const overloaded = summarizeSupportStress({
        frame: makeFrame({ maxMemberUtilizationPct: 124, overloadedMembers: 2 }),
        printability: makePrintability({ uncoveredAreaMm2: 15, verdict: 'critical' }),
        topple: makeTopple({ outcome: 'pastEdge', comDepthMm: -1 }),
    });
    assert.equal(overloaded.level, 'critical');
    assert.equal(overloaded.primaryIssue, 'overloadedSupports');

    const pastEdge = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability({ uncoveredAreaMm2: 15, verdict: 'critical' }),
        topple: makeTopple({ outcome: 'pastEdge', comDepthMm: -1 }),
    });
    assert.equal(pastEdge.level, 'critical');
    assert.equal(pastEdge.primaryIssue, 'pastBearingEdge');

    const uncovered = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability({ uncoveredAreaMm2: 5.5, uncoveredRegions: 1, verdict: 'underSupported' }),
        topple: makeTopple(),
    });
    assert.equal(uncovered.level, 'attention');
    assert.equal(uncovered.primaryIssue, 'uncoveredOverhangs');

    const withinTarget = summarizeSupportStress({
        frame: makeFrame({ maxTipUtilizationPct: 84 }),
        printability: makePrintability(),
        topple: makeTopple({ outcome: 'rocking', complianceMm: ROCKING_THRESHOLD_MM + 0.05 }),
    });
    assert.equal(withinTarget.level, 'ready');
    assert.equal(withinTarget.primaryIssue, 'none');

    const highLoad = summarizeSupportStress({
        frame: makeFrame({ maxTipUtilizationPct: 88 }),
        printability: makePrintability(),
        topple: makeTopple({ outcome: 'rocking', complianceMm: ROCKING_THRESHOLD_MM + 0.05 }),
    });
    assert.equal(highLoad.level, 'attention');
    assert.equal(highLoad.primaryIssue, 'highLoad');

    // A fitted part rotation with a solved frame and no overload is elastic
    // support/resin compliance, not a support failure.
    const rocking = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple({ outcome: 'rocking', complianceMm: 0.533 }),
    });
    assert.equal(rocking.level, 'ready');
    assert.equal(rocking.primaryIssue, 'none');

    const elasticText = supportStressReportToText({
        modelId: 'puck',
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple({ outcome: 'rocking', complianceMm: 0.533 }),
    });
    assert.ok(elasticText.includes('CHECKS PASSED'));
    assert.ok(elasticText.includes('elastic flex'));
    assert.ok(!elasticText.includes('RECOMMENDED ACTIONS'));

    const deficient = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability({ deficientRegions: 2, maxFreeSpanMm: HIGH_LEVERAGE_SPAN_MM + 1 }),
        topple: makeTopple(),
    });
    assert.equal(deficient.level, 'attention');
    assert.equal(deficient.primaryIssue, 'deficientRegions');

    const longSpan = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability({ maxFreeSpanMm: HIGH_LEVERAGE_SPAN_MM }),
        topple: makeTopple(),
    });
    assert.equal(longSpan.level, 'attention');
    assert.equal(longSpan.primaryIssue, 'longSpan');

    const floating = summarizeSupportStress({
        floatingUnsupported: true,
        modelMinZMm: 5.3,
    });
    assert.equal(floating.level, 'critical');
    assert.equal(floating.primaryIssue, 'floatingUnsupported');

    const unscannedNoFrame = summarizeSupportStress({
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: false,
    });
    assert.equal(unscannedNoFrame.level, 'unanalyzed');
    assert.equal(unscannedNoFrame.primaryIssue, 'unanalyzed');

    const unscannedWithFrame = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: false,
    });
    assert.equal(unscannedWithFrame.level, 'unanalyzed');
    assert.equal(unscannedWithFrame.primaryIssue, 'notScanned');

    const scannedPassing = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
    });
    assert.equal(scannedPassing.level, 'ready');
    assert.equal(scannedPassing.primaryIssue, 'none');

    // Unsupported islands fail the verdict on their own — a scan is all it takes.
    // Without any analysis the panel used to read "Not Checked".
    const islandsOnly = summarizeSupportStress({ hasScan: true, unsupportedIslands: 70 });
    assert.equal(islandsOnly.level, 'critical');
    assert.equal(islandsOnly.primaryIssue, 'unsupportedIslands');

    // And they fail a passing report too: coverage and the island count are the
    // same defect measured two ways.
    const islandsWithPassingReport = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
    });
    assert.equal(islandsWithPassingReport.level, 'critical');
    assert.equal(islandsWithPassingReport.primaryIssue, 'unsupportedIslands');

    // Zero islands is not a defect: the passing report stays ready.
    const zeroIslands = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 0,
    });
    assert.equal(zeroIslands.level, 'ready');
    assert.equal(zeroIslands.primaryIssue, 'none');

    // Minor residual voxel island (<= 0.5 mm²) passes with an informational note.
    const minorBreakdown = {
        detached: 0, minima: 0, residualVoxel: 1, minorResidualVoxel: 1, largeResidualVoxel: 0,
        structuralCritical: 0, critical: 0, total: 1, maxResidualVoxelAreaMm2: 0.25,
    };
    const minor = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
        islandBreakdown: minorBreakdown,
    });
    assert.equal(minor.level, 'ready');
    assert.equal(minor.primaryIssue, 'minorVoxelIslands');

    // Grazing sub-pixel residual (< 0.01 mm² at <= 1% uncovered) is exempt.
    const grazing = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability({ uncoveredFraction: 0.005 }),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
        islandBreakdown: { ...minorBreakdown, maxResidualVoxelAreaMm2: 0.005 },
    });
    assert.equal(grazing.level, 'ready');

    // Large residual voxel island (> 0.5 mm²) is critical.
    const large = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
        islandBreakdown: {
            ...minorBreakdown, minorResidualVoxel: 0, largeResidualVoxel: 1, critical: 1, maxResidualVoxelAreaMm2: 0.9,
        },
    });
    assert.equal(large.level, 'critical');
    assert.equal(large.primaryIssue, 'largeVoxelIslands');

    // Report text emits the Islands line only once (not duplicated under Stability).
    const reportText = supportStressReportToText({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
        islandBreakdown: minorBreakdown,
    });
    assert.equal(reportText.match(/Islands:/g)?.length ?? 0, 1);
});

test('supportStressReportToText renders full, printability-only, and empty reports deterministically', () => {
    const emptyText = supportStressReportToText({});
    assert.ok(emptyText.includes('PRINTABILITY REPORT'));
    assert.ok(emptyText.includes('NOT CHECKED'));

    const floatingText = supportStressReportToText({
        modelId: 'archer',
        floatingUnsupported: true,
        modelMinZMm: 5.3,
        hasScan: false,
    });
    assert.ok(floatingText.includes('ACTION NEEDED'));
    assert.ok(floatingText.includes('5.3mm above the build plate with no supports'));
    assert.ok(floatingText.includes('Coverage: not scanned'));
    assert.ok(!floatingText.includes('COVERAGE & PRINTABILITY'));

    const unscannedText = supportStressReportToText({
        modelId: 'benchy',
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: false,
    });
    assert.ok(unscannedText.includes('NOT CHECKED'));
    assert.ok(unscannedText.includes('Coverage: not scanned'));
    assert.ok(!unscannedText.includes('COVERAGE & PRINTABILITY'));

    const passingText = supportStressReportToText({
        modelId: 'benchy',
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
    });
    assert.ok(passingText.includes('CHECKS PASSED'));

    const demandOnlyText = supportStressReportToText({
        modelId: 'benchy',
        printability: makePrintability({
            verdict: 'underSupported',
            uncoveredAreaMm2: 12.5,
            uncoveredRegions: 2,
            deficientRegions: 2,
            regions: [
                {
                    islandId: 'ok-reg',
                    source: 'overhang',
                    contact: { x: 0, y: 0, z: 4 },
                    baseZ: 4,
                    footprintAreaMm2: 30,
                    coverage: 1,
                    coverageRadiusMm: 2,
                    uncoveredAreaMm2: 0,
                    freeSpanMm: 1.2,
                    demandMm2: 30,
                    capacityMm2: 40,
                    deficitMm2: 0,
                    severity: 'ok',
                },
                {
                    islandId: 'warn-reg',
                    source: 'overhang',
                    contact: { x: 2, y: 0, z: 6 },
                    baseZ: 6,
                    footprintAreaMm2: 40,
                    coverage: 0.85,
                    coverageRadiusMm: 2,
                    uncoveredAreaMm2: 6,
                    freeSpanMm: 4.5,
                    demandMm2: 40,
                    capacityMm2: 20,
                    deficitMm2: 20,
                    severity: 'warn',
                },
                {
                    islandId: 'crit-reg',
                    source: 'voxel',
                    contact: { x: -3, y: 1, z: 8 },
                    baseZ: 8,
                    footprintAreaMm2: 50,
                    coverage: 0.4,
                    coverageRadiusMm: 2,
                    uncoveredAreaMm2: 30,
                    freeSpanMm: 6.5,
                    demandMm2: 50,
                    capacityMm2: 10,
                    deficitMm2: 40,
                    severity: 'critical',
                },
            ],
        }),
    });
    assert.ok(demandOnlyText.includes('COVERAGE & PRINTABILITY'));
    assert.ok(!demandOnlyText.includes('SUPPORT FRAME STRESS'));
    assert.ok(demandOnlyText.includes('PEEL PROFILE'));
    const critIdx = demandOnlyText.indexOf('crit-reg');
    const warnIdx = demandOnlyText.indexOf('warn-reg');
    assert.ok(critIdx !== -1 && warnIdx !== -1 && critIdx < warnIdx, 'critical problem region appears before warning region');
    assert.ok(!demandOnlyText.includes('ok-reg'), 'healthy regions omitted from problem regions list');

    const fullInput = {
        modelId: 'benchy',
        frame: makeFrame({
            overloadedMembers: 1,
            maxMemberUtilizationPct: 118,
            reinforcedCount: 3,
        }),
        printability: makePrintability(),
        topple: makeTopple(),
    };
    const fullA = supportStressReportToText(fullInput);
    const fullB = supportStressReportToText(fullInput);
    assert.equal(fullA, fullB, 'report formatting is deterministic');
    for (const section of ['SUMMARY', 'COVERAGE & PRINTABILITY', 'STABILITY & TOPPLE RISK', 'SUPPORT FRAME STRESS', 'PEEL PROFILE']) {
        assert.ok(fullA.includes(section), `includes ${section}`);
    }
    assert.ok(fullA.includes('3 reinforced'));
    assert.ok(fullA.includes('trunk trunk-11 (member)'));
});

test('sliceVerifiedClosed clears scan-time detached/voxel islands while keeping minima and snapshot invalidation strict', () => {
    const breakdown = {
        detached: 1,
        minima: 0,
        residualVoxel: 1,
        minorResidualVoxel: 1,
        largeResidualVoxel: 0,
        structuralCritical: 1,
        critical: 1,
        total: 2,
        maxResidualVoxelAreaMm2: 0.25,
    };
    const closed = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 2,
        islandBreakdown: breakdown,
        sliceVerifiedClosed: true,
    });
    assert.equal(closed.level, 'ready');
    assert.equal(closed.primaryIssue, 'none');

    const text = supportStressReportToText({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 2,
        islandBreakdown: breakdown,
        sliceVerifiedClosed: true,
    });
    assert.ok(text.includes('[slice-verified closed]'));

    const withMinima = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 2,
        islandBreakdown: { ...breakdown, minima: 1, structuralCritical: 2, critical: 2 },
        sliceVerifiedClosed: true,
    });
    assert.equal(withMinima.level, 'critical');
    assert.equal(withMinima.primaryIssue, 'unsupportedIslands');

    const trunks = {};
    const branches = {};
    const record = { collections: { trunks, branches }, verified: true, unresolvedCount: 0 };
    assert.equal(isSliceVerifiedClosedForCollections(record, { trunks, branches }), true);
    assert.equal(isSliceVerifiedClosedForCollections(record, { trunks, branches: {} }), false);
    assert.equal(isSliceVerifiedClosedForCollections({ ...record, unresolvedCount: 1 }, { trunks, branches }), false);
    assert.equal(isSliceVerifiedClosedForCollections({ ...record, verified: false }, { trunks, branches }), false);
});
