import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  clearModelFrameStress,
  clearModelPrintability,
  clearModelToppleRisk,
  setModelFrameStress,
  setModelPrintability,
  type PrintabilityReport,
  type SupportFrameStressReport,
} from '@/supports/autoSupport';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import { SupportStressPanel } from '../autoSupport/SupportStressPanel';

const MODEL_ID = 'dom-test-model-mv-c3';

function makePassingFrame(): SupportFrameStressReport {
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
    hotspots: [],
    layerProfile: [
      { zMm: 5.0, areaMm2: 40, peelForceN: 1.1, maxTipUtilPct: 12, maxMemberUtilPct: 18, critical: false },
      { zMm: 14.5, areaMm2: 180, peelForceN: 4.2, maxTipUtilPct: 48, maxMemberUtilPct: 55, critical: true },
    ],
    memberSegments: [],
    tipPoints: [],
  };
}

function makePassingPrintability(): PrintabilityReport {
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
  };
}

function makeVoxelIsland(id: string, areaMm2: number, overrides: Partial<DetectedIsland> = {}): DetectedIsland {
  return {
    id,
    source: 'voxel',
    class: 'voxelOnly',
    contact: new THREE.Vector3(0, 0, 10),
    baseZ: 10,
    areaMm2,
    isDetached: false,
    ...overrides,
  };
}

function makeMinimaIsland(id: string, overrides: Partial<DetectedIsland> = {}): DetectedIsland {
  return {
    id,
    source: 'minima',
    class: 'minimaOnly',
    contact: new THREE.Vector3(2, 2, 12),
    baseZ: 12,
    ...overrides,
  };
}

function isAmberColor(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return normalized === '#f59e0b' || normalized === 'rgb(245,158,11)';
}

function getIslandsRowParts(container: HTMLElement): {
  row: HTMLElement;
  dot: HTMLElement;
  readout: HTMLElement;
} {
  const label = [...container.querySelectorAll<HTMLElement>('span')]
    .find((el) => el.textContent?.trim() === 'Islands');
  assert.ok(label, 'expected Islands checklist label');
  const labelGroup = label.parentElement;
  assert.ok(labelGroup, 'expected Islands label group');
  const row = labelGroup.parentElement;
  assert.ok(row, 'expected Islands checklist row');
  const dot = labelGroup.querySelector<HTMLElement>('span.rounded-full');
  assert.ok(dot, 'expected Islands checklist color dot');
  const readout = row.lastElementChild as HTMLElement | null;
  assert.ok(readout && readout !== labelGroup, 'expected Islands checklist readout');
  return { row, dot, readout };
}

function seedPassingReports(): void {
  setModelFrameStress(MODEL_ID, makePassingFrame());
  setModelPrintability(MODEL_ID, makePassingPrintability());
}

function cleanupReports(): void {
  clearModelFrameStress(MODEL_ID);
  clearModelPrintability(MODEL_ID);
  clearModelToppleRisk(MODEL_ID);
}

test('minor residual voxel islands (<= 0.5 mm²) render Yellow Needs Attention banner and amber Islands row', async () => {
  seedPassingReports();
  const tree2 = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[
        makeVoxelIsland('v1', 0.15),
        makeVoxelIsland('v2', 0.45),
      ]}
    />,
  );
  try {
    const text = tree2.container.textContent ?? '';
    assert.ok(text.includes('Needs Attention'), `expected Needs Attention banner, got: ${text}`);
    assert.ok(
      text.includes('2 minor voxel islands remain unsupported; low risk'),
      `expected plural minor voxel subtitle, got: ${text}`,
    );
    const { dot, readout } = getIslandsRowParts(tree2.container);
    assert.ok(
      isAmberColor(dot.style.backgroundColor),
      `expected amber Islands dot, got "${dot.style.backgroundColor}"`,
    );
    assert.notEqual(dot.style.backgroundColor, 'var(--danger)');
    assert.ok(
      isAmberColor(readout.style.color),
      `expected amber Islands readout, got "${readout.style.color}"`,
    );
    assert.notEqual(readout.style.color, 'var(--danger)');
  } finally {
    await tree2.unmount();
    cleanupReports();
  }

  seedPassingReports();
  const tree1 = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[makeVoxelIsland('v1', 0.20)]}
    />,
  );
  try {
    const text = tree1.container.textContent ?? '';
    assert.ok(text.includes('Needs Attention'), `expected Needs Attention banner, got: ${text}`);
    assert.ok(
      text.includes('1 minor voxel island remains unsupported; low risk'),
      `expected singular minor voxel subtitle, got: ${text}`,
    );
    const { dot, readout } = getIslandsRowParts(tree1.container);
    assert.ok(isAmberColor(dot.style.backgroundColor), `expected amber dot, got "${dot.style.backgroundColor}"`);
    assert.ok(isAmberColor(readout.style.color), `expected amber readout, got "${readout.style.color}"`);
  } finally {
    await tree1.unmount();
    cleanupReports();
  }
});

test('large residual voxel islands (> 0.5 mm²) render Red Action Needed banner and danger Islands row', async () => {
  seedPassingReports();
  const treePlural = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[
        makeVoxelIsland('v1', 0.20),
        makeVoxelIsland('v2', 0.45),
        makeVoxelIsland('v3', 0.85),
      ]}
    />,
  );
  try {
    const text = treePlural.container.textContent ?? '';
    assert.ok(text.includes('Action Needed'), `expected Action Needed banner, got: ${text}`);
    assert.ok(
      text.includes(
        '3 voxel islands remain including 1 >0.5mm²; advise inspection of voxel islands or enable Support All Islands.',
      ),
      `expected plural large voxel subtitle, got: ${text}`,
    );
    const { dot, readout } = getIslandsRowParts(treePlural.container);
    assert.equal(dot.style.backgroundColor, 'var(--danger)');
    assert.equal(readout.style.color, 'var(--danger)');
  } finally {
    await treePlural.unmount();
    cleanupReports();
  }

  seedPassingReports();
  const treeSingle = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[makeVoxelIsland('v1', 0.85)]}
    />,
  );
  try {
    const text = treeSingle.container.textContent ?? '';
    assert.ok(text.includes('Action Needed'), `expected Action Needed banner, got: ${text}`);
    assert.ok(
      text.includes(
        '1 voxel island remains including 1 >0.5mm²; advise inspection of voxel islands or enable Support All Islands.',
      ),
      `expected singular large voxel subtitle, got: ${text}`,
    );
    const { dot, readout } = getIslandsRowParts(treeSingle.container);
    assert.equal(dot.style.backgroundColor, 'var(--danger)');
    assert.equal(readout.style.color, 'var(--danger)');
  } finally {
    await treeSingle.unmount();
    cleanupReports();
  }
});

test('detached or minima island remaining renders Red Action Needed banner and danger Islands row', async () => {
  seedPassingReports();
  const treeDetached = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[makeVoxelIsland('v-det', 0.15, { isDetached: true })]}
    />,
  );
  try {
    const text = treeDetached.container.textContent ?? '';
    assert.ok(text.includes('Action Needed'), `expected Action Needed banner, got: ${text}`);
    assert.ok(
      text.includes('1 island has no supports.'),
      `expected singular unsupported islands subtitle, got: ${text}`,
    );
    const { dot, readout } = getIslandsRowParts(treeDetached.container);
    assert.equal(dot.style.backgroundColor, 'var(--danger)');
    assert.equal(readout.style.color, 'var(--danger)');
  } finally {
    await treeDetached.unmount();
    cleanupReports();
  }

  seedPassingReports();
  const treeMinima = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[makeMinimaIsland('m1'), makeVoxelIsland('v2', 0.25)]}
    />,
  );
  try {
    const text = treeMinima.container.textContent ?? '';
    assert.ok(text.includes('Action Needed'), `expected Action Needed banner, got: ${text}`);
    assert.ok(
      text.includes('2 islands have no supports.'),
      `expected plural unsupported islands subtitle, got: ${text}`,
    );
    const { dot, readout } = getIslandsRowParts(treeMinima.container);
    assert.equal(dot.style.backgroundColor, 'var(--danger)');
    assert.equal(readout.style.color, 'var(--danger)');
  } finally {
    await treeMinima.unmount();
    cleanupReports();
  }
});

test('zero unsupported islands after scan + passing report renders Green Checks Passed and success None row', async () => {
  seedPassingReports();
  const tree = await renderWithProviders(
    <SupportStressPanel
      activeModelId={MODEL_ID}
      hasScanned
      islands={[]}
    />,
  );
  try {
    const text = tree.container.textContent ?? '';
    assert.ok(text.includes('Checks Passed'), `expected Checks Passed banner, got: ${text}`);
    const { dot, readout } = getIslandsRowParts(tree.container);
    assert.equal(dot.style.backgroundColor, 'var(--success)');
    assert.equal(readout.style.color, 'var(--success)');
    assert.equal(readout.textContent?.trim(), 'None');
  } finally {
    await tree.unmount();
    cleanupReports();
  }
});
