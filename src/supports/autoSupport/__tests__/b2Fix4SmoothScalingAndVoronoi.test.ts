import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    computeDxy,
    computeDchar,
    smoothC1Ramp,
    smoothStandoffPxMm,
    smoothOverhangPxMm,
    smoothColPxMm,
    smoothSdfCellMm,
    smoothGridRegionBudget,
    smoothGridBezierSpacingFactor,
    smoothTractionSampleTarget,
    smoothScanPxMm,
    smoothVerifyPxMm,
} from '../smoothScale';
import { getOrCreateSDFCache, clearSDFCacheForMesh } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { SDFCache } from '../../PlacementLogic/Pathfinding/SDFCache';
import { seedAutoPlaceEnvironment, serializeModelMesh, type AutoPlaceWorkerPayload } from '../autoPlace.worker.shared';
import { getSettings } from '../../Settings/state';
import { getSnapshot } from '../../state';
import { aggregateFootprintForTraction, solveIncrementalVoronoiPruneTestHook } from '../tractionOptimization';
import { VoxelFootprintBuilder } from '@/volumeAnalysis/Islands/voxelFootprint';
import { accelerateGeometry, initializeBVH } from '@/utils/bvh';

test('Directive 3b: all 8 multi-scale metrics have 0.000% drift <= 75 mm and < 2.0% max 2 mm step delta across 20..300 mm', () => {
    assert.equal(smoothC1Ramp(32, 75, 130), 0);
    assert.equal(smoothC1Ramp(75, 75, 130), 0);
    assert.ok(smoothC1Ramp(76, 75, 130) > 0);

    // Exact 0.000% identity at 32, 50, 75 mm
    for (const d of [32, 50, 75]) {
        assert.equal(smoothStandoffPxMm(d, 0.05), 0.05);
        assert.equal(smoothOverhangPxMm(d), 0.25);
        assert.equal(smoothColPxMm(d), 0.20);
        assert.equal(smoothSdfCellMm(d), 0.50);
        assert.equal(smoothGridRegionBudget(d), 800);
        assert.equal(smoothScanPxMm(d), 0.05);
        assert.equal(smoothVerifyPxMm(d), 0.05);
    }
    assert.equal(smoothTractionSampleTarget(1200), 1200);
    assert.equal(smoothTractionSampleTarget(500), 500);

    // Reference anchor values at 120, 180, 250 mm
    assert.ok(Math.abs(smoothStandoffPxMm(120, 0.05) - 0.0632) < 5e-4);
    assert.ok(Math.abs(smoothOverhangPxMm(180) - 0.3580) < 5e-4);
    assert.ok(Math.abs(smoothColPxMm(250) - 0.4177) < 5e-4);
    assert.ok(Math.abs(smoothSdfCellMm(180) - 0.7171) < 5e-4);
    assert.ok(Math.abs(smoothGridRegionBudget(250) - 2346.6) < 0.5);
    assert.ok(Math.abs(smoothScanPxMm(250) - 0.1016) < 5e-4);
    assert.ok(Math.abs(smoothVerifyPxMm(250) - 0.1064) < 5e-4);

    // Max 2 mm step delta across 20..300 mm must be strictly < 2.0%
    const metrics: Array<[string, (d: number) => number]> = [
        ['standoffPxMm', (d) => smoothStandoffPxMm(d, 0.05)],
        ['overhangPxMm', (d) => smoothOverhangPxMm(d)],
        ['colPxMm', (d) => smoothColPxMm(d)],
        ['sdfCellMm', (d) => smoothSdfCellMm(d)],
        ['gridRegionBudget', (d) => smoothGridRegionBudget(d)],
        ['scanPxMm', (d) => smoothScanPxMm(d)],
        ['verifyPxMm', (d) => smoothVerifyPxMm(d)],
    ];
    for (const [name, fn] of metrics) {
        let maxPct = 0;
        for (let d = 20; d <= 298; d += 2) {
            const a = fn(d);
            const b = fn(d + 2);
            const pct = (Math.abs(b - a) / a) * 100;
            if (pct > maxPct) maxPct = pct;
        }
        assert.ok(maxPct < 2.0, `${name} max 2 mm step delta ${maxPct.toFixed(3)}% >= 2.0%`);
    }

    // Traction sample target continuity around 1200 and 1600
    const t1599 = smoothTractionSampleTarget(1599);
    const t1601 = smoothTractionSampleTarget(1601);
    const pct1600 = (Math.abs(t1601 - t1599) / t1599) * 100;
    assert.ok(pct1600 < 0.25, `traction sample delta across 1599->1601 was ${pct1600.toFixed(3)}%`);

    // C1 Bezier spacing ramp continuity
    assert.equal(smoothGridBezierSpacingFactor(0.5), 1);
    assert.equal(smoothGridBezierSpacingFactor(0.9), 1);
    assert.ok(Math.abs(smoothGridBezierSpacingFactor(1.0) - 1.025) < 1e-9);
    assert.ok(Math.abs(smoothGridBezierSpacingFactor(1.1) - 1.1) < 1e-9);
    assert.equal(smoothGridBezierSpacingFactor(1.5), 1.5);

    // Dxy / Dchar invariants
    assert.ok(Math.abs(computeDxy(100, 100) - 100) < 1e-9);
    assert.ok(Math.abs(computeDchar(100, 100, 100) - 100) < 1e-9);
});

test('SDFCachePool uses smooth sdfCellMm and SDFCache rehashes at 62.5% load keeping avg probe < 2.5', () => {
    initializeBVH();
    const smallGeom = new THREE.BoxGeometry(30, 30, 20);
    accelerateGeometry(smallGeom);
    const smallMesh = new THREE.Mesh(smallGeom);
    smallMesh.updateMatrixWorld(true);
    const smallSdf = getOrCreateSDFCache(smallMesh);
    assert.equal(smallSdf.cellSize, 0.5);
    clearSDFCacheForMesh(smallMesh.uuid);

    const largeGeom = new THREE.BoxGeometry(220, 220, 220);
    accelerateGeometry(largeGeom);
    const largeMesh = new THREE.Mesh(largeGeom);
    largeMesh.updateMatrixWorld(true);
    const largeSdf = getOrCreateSDFCache(largeMesh);
    const expectedCell = smoothSdfCellMm(220);
    assert.ok(Math.abs(largeSdf.cellSize - expectedCell) < 1e-6);
    clearSDFCacheForMesh(largeMesh.uuid);

    // Test SDFCache rehash directly with small initial table via private/test hook
    const rehashSdf = new SDFCache(smallMesh, { cellSize: 0.5, initialTableSlots: 1024 });
    for (let i = 0; i < 1500; i++) {
        rehashSdf.boundedDistanceAt(i * 0.5, 0, 0, 8);
    }
    const diag = rehashSdf.getTableDiagnostics();
    assert.ok(diag.tableSlots >= 4096, `expected table to grow >= 4096, got ${diag.tableSlots}`);
    assert.ok(diag.loadFactor <= 0.625 + 1e-9, `loadFactor ${diag.loadFactor} exceeded 0.625`);
    assert.ok(diag.avgProbeLength < 2.5, `avgProbeLength ${diag.avgProbeLength} >= 2.5`);
});

test('seedAutoPlaceEnvironment synchronously prewarms ColumnClearanceMap in worker', () => {
    initializeBVH();
    const geom = new THREE.BoxGeometry(40, 40, 20);
    geom.translate(0, 0, 10);
    accelerateGeometry(geom);
    const mesh = new THREE.Mesh(geom);
    mesh.updateMatrixWorld(true);

    const appSettings = getSettings();
    const payload: AutoPlaceWorkerPayload = {
        modelId: 'test-prewarm-model',
        islands: [],
        appSettings,
        baseState: getSnapshot(),
        mesh: serializeModelMesh(mesh),
        meshKey: 'test-prewarm-key-1',
    };
    const { mesh: workerMesh } = seedAutoPlaceEnvironment(payload);
    assert.ok(workerMesh, 'workerMesh should be materialized');
    const sdf = getOrCreateSDFCache(workerMesh);
    const expectedClearance = appSettings.shaft.diameterMm / 2 + 0.48;
    assert.equal(sdf.hasColumnMap(expectedClearance), true, 'worker ColumnClearanceMap must be prewarmed synchronously');
    clearSDFCacheForMesh(workerMesh.uuid);
});

test('Traction spatial-cell aggregation conserves 100% area and eliminates 1600-voxel cliff', () => {
    const builder = new VoxelFootprintBuilder(4000, true);
    const pxMm = 0.25;
    for (let iy = 0; iy < 60; iy++) {
        for (let ix = 0; ix < 60; ix++) {
            builder.push(ix * pxMm, iy * pxMm, 10.0);
        }
    }
    const fp = builder.build(pxMm);
    const agg = aggregateFootprintForTraction(fp, 10.0, () => 1.0);
    const expectedArea = fp.count * pxMm * pxMm;
    let totalArea = 0;
    for (let i = 0; i < agg.count; i++) {
        totalArea += agg.sWeight[i] * agg.baseVoxelAreaMm2;
    }
    assert.ok(Math.abs(totalArea - expectedArea) < 1e-6, `area ${totalArea} !== ${expectedArea}`);
    assert.ok(agg.count < fp.count, 'large 3600-voxel footprint should aggregate smoothly');
});

test('Incremental local Voronoi matches brute-force bit-identically across 300 prunes', () => {
    // Deterministic pseudo-random 2D grid of 360 seeds and 2400 samples
    let state = 0x12345678;
    const rand = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
    const seeds = Array.from({ length: 360 }, (_, idx) => ({
        x: (idx % 20) * 3.0 + (rand() - 0.5) * 0.4,
        y: Math.floor(idx / 20) * 3.0 + (rand() - 0.5) * 0.4,
        z: 10.0,
    }));
    const sampleCount = 2400;
    const sx = new Float32Array(sampleCount);
    const sy = new Float32Array(sampleCount);
    const sz = new Float32Array(sampleCount);
    const sWeight = new Float32Array(sampleCount);
    const sTraction = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
        sx[i] = rand() * 58;
        sy[i] = rand() * 52;
        sz[i] = 10.0;
        sWeight[i] = 1 + Math.floor(rand() * 3);
        sTraction[i] = 0.8 + rand() * 0.6;
    }
    // Build 300 distinct seed prune indices
    const uniquePrunes: number[] = [];
    const seen = new Set<number>();
    for (let k = 0; uniquePrunes.length < 300; k++) {
        const idx = (k * 7 + Math.floor(k / 360)) % 360;
        if (!seen.has(idx)) {
            seen.add(idx);
            uniquePrunes.push(idx);
        }
    }
    const result = solveIncrementalVoronoiPruneTestHook(
        seeds,
        sx,
        sy,
        sz,
        sWeight,
        sTraction,
        0.0625,
        3.5,
        uniquePrunes,
    );
    assert.equal(result.mismatches, 0, `expected 0 bit-exact mismatches across 300 prunes, got ${result.mismatches}`);
});
