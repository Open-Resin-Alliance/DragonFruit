import assert from 'node:assert/strict';
import test from 'node:test';

import {
    HIGH_LEVERAGE_SPAN_MM,
    type PrintabilityReport,
    type UnsupportedIslandBreakdown,
} from '../autoSupport/printability';
import type { SupportFrameStressReport } from '../autoSupport/supportGraphStress';
import {
    isElasticRockingSummary,
    isGrazingSubPixelResidualOnly,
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

    const highLoad = summarizeSupportStress({
        frame: makeFrame({ maxTipUtilizationPct: 82 }),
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

function makeBreakdown(overrides: Partial<UnsupportedIslandBreakdown> = {}): UnsupportedIslandBreakdown {
    return {
        detached: 0,
        minima: 0,
        residualVoxel: 0,
        minorResidualVoxel: 0,
        largeResidualVoxel: 0,
        structuralCritical: 0,
        critical: 0,
        total: 0,
        ...overrides,
    };
}

test('summarizeSupportStress and supportStressReportToText classify minor vs >0.5mm2 residual voxel islands across yellow and red verdicts', () => {
    // Minor residual voxel islands alone -> Yellow ('attention' / 'minorVoxelIslands'), both full analysis and scan-only.
    const minor3 = makeBreakdown({
        minorResidualVoxel: 3,
        residualVoxel: 3,
        total: 3,
        maxResidualVoxelAreaMm2: 0.25,
    });
    const minorFull = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: minor3,
    });
    assert.equal(minorFull.level, 'attention');
    assert.equal(minorFull.primaryIssue, 'minorVoxelIslands');

    const minorScanOnly = summarizeSupportStress({
        hasScan: true,
        islandBreakdown: minor3,
    });
    assert.equal(minorScanOnly.level, 'attention');
    assert.equal(minorScanOnly.primaryIssue, 'minorVoxelIslands');

    const minor3Text = supportStressReportToText({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: minor3,
    });
    assert.ok(minor3Text.includes('NEEDS ATTENTION'));
    assert.ok(minor3Text.includes('3 minor voxel islands remain unsupported; low risk'));
    assert.ok(minor3Text.includes('Islands: 3 unsupported (0 detached · 0 minima · 3 voxel, 0 >0.5mm²)'));

    const minor1Text = supportStressReportToText({
        hasScan: true,
        islandBreakdown: makeBreakdown({
            minorResidualVoxel: 1,
            residualVoxel: 1,
            total: 1,
            maxResidualVoxelAreaMm2: 0.2,
        }),
    });
    assert.ok(minor1Text.includes('NEEDS ATTENTION'));
    assert.ok(minor1Text.includes('1 minor voxel island remains unsupported; low risk'));

    // Large residual voxel islands (> 0.5 mm²) with 0 detached/minima -> Red ('critical' / 'largeVoxelIslands').
    const large5 = makeBreakdown({
        residualVoxel: 5,
        minorResidualVoxel: 3,
        largeResidualVoxel: 2,
        critical: 2,
        total: 5,
        maxResidualVoxelAreaMm2: 0.9,
    });
    const largeFull = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: large5,
    });
    assert.equal(largeFull.level, 'critical');
    assert.equal(largeFull.primaryIssue, 'largeVoxelIslands');

    const largeScanOnly = summarizeSupportStress({
        hasScan: true,
        islandBreakdown: large5,
    });
    assert.equal(largeScanOnly.level, 'critical');
    assert.equal(largeScanOnly.primaryIssue, 'largeVoxelIslands');

    const large5Text = supportStressReportToText({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: large5,
    });
    assert.ok(large5Text.includes('ACTION NEEDED'));
    assert.ok(
        large5Text.includes(
            '5 voxel islands remain including 2 >0.5mm²; advise inspection of voxel islands or enable Support All Islands.',
        ),
    );
    assert.ok(large5Text.includes('Islands: 5 unsupported (0 detached · 0 minima · 5 voxel, 2 >0.5mm²)'));

    const large1Text = supportStressReportToText({
        hasScan: true,
        islandBreakdown: makeBreakdown({
            residualVoxel: 1,
            minorResidualVoxel: 0,
            largeResidualVoxel: 1,
            critical: 1,
            total: 1,
            maxResidualVoxelAreaMm2: 0.75,
        }),
    });
    assert.ok(large1Text.includes('ACTION NEEDED'));
    assert.ok(
        large1Text.includes(
            '1 voxel island remains including 1 >0.5mm²; advise inspection of voxel islands or enable Support All Islands.',
        ),
    );

    // Detached or minima islands -> Red ('critical' / 'unsupportedIslands'), even alongside residual voxel islands.
    const detachedOnly = makeBreakdown({ detached: 1, structuralCritical: 1, critical: 1, total: 1 });
    const detachedRes = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: detachedOnly,
    });
    assert.equal(detachedRes.level, 'critical');
    assert.equal(detachedRes.primaryIssue, 'unsupportedIslands');
    const detachedText = supportStressReportToText({
        hasScan: true,
        islandBreakdown: detachedOnly,
    });
    assert.ok(detachedText.includes('ACTION NEEDED'));
    assert.ok(detachedText.includes('1 island has no supports.'));

    const minimaAndVoxel = makeBreakdown({
        minima: 2,
        residualVoxel: 3,
        minorResidualVoxel: 2,
        largeResidualVoxel: 1,
        structuralCritical: 2,
        critical: 3,
        total: 5,
        maxResidualVoxelAreaMm2: 0.8,
    });
    const minimaRes = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: minimaAndVoxel,
    });
    assert.equal(minimaRes.level, 'critical');
    assert.equal(minimaRes.primaryIssue, 'unsupportedIslands');
    const minimaText = supportStressReportToText({
        hasScan: true,
        islandBreakdown: minimaAndVoxel,
    });
    assert.ok(minimaText.includes('ACTION NEEDED'));
    assert.ok(minimaText.includes('islands have no supports.'));
});

test('grazing sub-pixel exemption, verdict precedence, elastic rocking preservation, and legacy backward compatibility', () => {
    // Grazing sub-pixel exemption (< 0.01 mm² at <= 1% uncoveredFraction) -> Green ('ready').
    const grazingBreakdown = makeBreakdown({
        minorResidualVoxel: 1,
        residualVoxel: 1,
        total: 1,
        maxResidualVoxelAreaMm2: 0.0025,
    });
    const grazingInput = {
        frame: makeFrame(),
        printability: makePrintability({ uncoveredFraction: 0.001 }),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: grazingBreakdown,
    };
    assert.equal(isGrazingSubPixelResidualOnly(grazingInput), true);
    const grazingRes = summarizeSupportStress(grazingInput);
    assert.equal(grazingRes.level, 'ready');
    assert.equal(grazingRes.primaryIssue, 'none');

    // structuralCritical > 0 is NEVER exempted by grazingSubPixelOnly.
    const grazingWithStructuralInput = {
        frame: makeFrame(),
        printability: makePrintability({ uncoveredFraction: 0.001 }),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: makeBreakdown({
            detached: 1,
            minorResidualVoxel: 1,
            residualVoxel: 1,
            structuralCritical: 1,
            critical: 1,
            total: 2,
            maxResidualVoxelAreaMm2: 0.0025,
        }),
    };
    assert.equal(isGrazingSubPixelResidualOnly(grazingWithStructuralInput), false);
    const grazingWithStructuralRes = summarizeSupportStress(grazingWithStructuralInput);
    assert.equal(grazingWithStructuralRes.level, 'critical');
    assert.equal(grazingWithStructuralRes.primaryIssue, 'unsupportedIslands');

    // Precedence checks:
    const minorPlusHighLoad = summarizeSupportStress({
        frame: makeFrame({ maxTipUtilizationPct: 82 }),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: makeBreakdown({ minorResidualVoxel: 2, residualVoxel: 2, total: 2, maxResidualVoxelAreaMm2: 0.2 }),
    });
    assert.equal(minorPlusHighLoad.level, 'attention');
    assert.equal(minorPlusHighLoad.primaryIssue, 'highLoad');

    const minorPlusOverloaded = summarizeSupportStress({
        frame: makeFrame({ maxTipUtilizationPct: 115, overloadedTips: 1 }),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: makeBreakdown({ minorResidualVoxel: 2, residualVoxel: 2, total: 2, maxResidualVoxelAreaMm2: 0.2 }),
    });
    assert.equal(minorPlusOverloaded.level, 'critical');
    assert.equal(minorPlusOverloaded.primaryIssue, 'overloadedSupports');

    const largePlusHighLoad = summarizeSupportStress({
        frame: makeFrame({ maxTipUtilizationPct: 82 }),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        islandBreakdown: makeBreakdown({
            residualVoxel: 2,
            minorResidualVoxel: 1,
            largeResidualVoxel: 1,
            critical: 1,
            total: 2,
            maxResidualVoxelAreaMm2: 0.7,
        }),
    });
    assert.equal(largePlusHighLoad.level, 'critical');
    assert.equal(largePlusHighLoad.primaryIssue, 'largeVoxelIslands');

    // Elastic rocking preservation when level === 'attention' & primaryIssue === 'minorVoxelIslands'.
    const rockingMinorInput = {
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple({ outcome: 'rocking', complianceMm: 0.533 }),
        hasScan: true,
        islandBreakdown: makeBreakdown({ minorResidualVoxel: 2, residualVoxel: 2, total: 2, maxResidualVoxelAreaMm2: 0.2 }),
    };
    const rockingMinorSummary = summarizeSupportStress(rockingMinorInput);
    assert.equal(rockingMinorSummary.level, 'attention');
    assert.equal(rockingMinorSummary.primaryIssue, 'minorVoxelIslands');
    assert.equal(isElasticRockingSummary(rockingMinorSummary), true);
    const rockingMinorText = supportStressReportToText(rockingMinorInput);
    assert.ok(rockingMinorText.includes('Outcome: elastic flex'));
    assert.ok(rockingMinorText.includes('(elastic part rotation; reference, not a support failure)'));

    // Legacy caller backward compatibility (unsupportedIslands without islandBreakdown).
    const legacy = summarizeSupportStress({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
    });
    assert.equal(legacy.level, 'critical');
    assert.equal(legacy.primaryIssue, 'unsupportedIslands');
    const legacyText = supportStressReportToText({
        frame: makeFrame(),
        printability: makePrintability(),
        topple: makeTopple(),
        hasScan: true,
        unsupportedIslands: 1,
    });
    assert.ok(legacyText.includes('ACTION NEEDED'));
    assert.ok(legacyText.includes('1 island has no supports.'));
});
