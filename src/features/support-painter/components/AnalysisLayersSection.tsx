'use client';

import React, { useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { ChevronDown, ChevronRight, Crosshair, Eye, EyeOff, Plus, Radar, Sparkles, Wand2 } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Button, IconButton } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { getModelMesh } from '@/supports/autoSupport/meshStore';
import { useIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import type { DetectedIsland } from '@/volumeAnalysis/Islands/types';
import {
  getOrBuildOverhangComponentIndex,
  promoteOverhangComponent,
  promoteUncoveredOverhangs,
  type OverhangComponent,
} from '../state/islandPromotion';
import { animateFocusToWorldPoint, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import { setOverhangPromoteMode, useOverhangPromoteMode } from '../viewport/viewportHoverState';
import { painterLitChipStyle } from './PainterLitToggle';

type TranslateFn = (descriptor: MessageDescriptor) => string;
const formatPatchLabel = (index: number, translate: TranslateFn) => translate(msg`Patch #${index}`);

export interface AnalysisLayersSectionProps {
  currentModelId: string | null;
}

export const AnalysisLayersSection: React.FC<AnalysisLayersSectionProps> = ({ currentModelId }) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const snapshot = useIslandAnalysisSnapshot(currentModelId);
  const overhangPromoteMode = useOverhangPromoteMode();
  const [patchesOpen, setPatchesOpen] = useState(false);
  const minimaIdxRef = useRef(0);
  const voxelIdxRef = useRef(0);

  const viewportCtx = currentModelId ? getPainterViewportContext(currentModelId) : null;
  const mesh = viewportCtx?.mesh ?? (currentModelId ? getModelMesh(currentModelId) : null);

  const overhangIndex = useMemo(() => {
    if (!mesh || !snapshot || snapshot.overhangIslands.length === 0) return null;
    return getOrBuildOverhangComponentIndex(mesh.geometry, snapshot.overhangIslands, mesh.matrixWorld);
  }, [mesh, snapshot]);

  const isUnscanned = !snapshot || (
    !snapshot.hasScanned &&
    snapshot.minimaIslands.length === 0 &&
    snapshot.voxelIslands.length === 0 &&
    snapshot.overhangIslands.length === 0
  );

  if (isUnscanned) {
    return (
      <div
        data-testid="analysis-layers-unscanned"
        className="flex items-center justify-between gap-2 rounded-md border px-2 py-1.5"
        style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
      >
        <span className="flex items-center gap-1.5 text-[10.5px] font-medium" style={{ color: 'var(--text-muted)' }}>
          <Radar className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <Trans>Island Analysis</Trans>
        </span>
        <Button
          variant="secondary"
          size="xs"
          data-testid="analysis-scan-islands-btn"
          disabled={!snapshot || snapshot.scanning}
          onClick={() => { void snapshot?.onRunScan(); }}
          className="!h-6 px-2 text-[10.5px]"
        >
          {snapshot?.scanning ? <Trans>Scanning...</Trans> : <Trans>Scan Islands</Trans>}
        </Button>
      </div>
    );
  }

  const focusIslandList = (list: readonly DetectedIsland[], ref: React.MutableRefObject<number>) => {
    const vp = getPainterViewportContext(currentModelId);
    if (list.length > 0 && vp?.controls) {
      const target = list[ref.current % list.length];
      ref.current = (ref.current + 1) % list.length;
      animateFocusToWorldPoint(target.contact, vp.camera, vp.controls);
      return;
    }
    snapshot.selectNext();
  };

  const focusOverhangComponent = (component: OverhangComponent) => {
    const vp = getPainterViewportContext(currentModelId);
    if (!mesh || !vp?.controls) return;
    const worldPt = new THREE.Vector3(...component.centroidLocal).applyMatrix4(mesh.matrixWorld);
    animateFocusToWorldPoint(worldPt, vp.camera, vp.controls);
  };

  const handleTogglePromoteMode = () => {
    const next = !overhangPromoteMode;
    setOverhangPromoteMode(next);
    if (next && !snapshot.showOverhangs) snapshot.setShowOverhangs(true);
  };

  const handlePromoteUncovered = () => {
    if (!currentModelId || !mesh || !overhangIndex || overhangIndex.components.length === 0) return;
    promoteUncoveredOverhangs({ modelId: currentModelId, mesh, index: overhangIndex });
  };

  const overhangCount = overhangIndex ? overhangIndex.components.length : snapshot.tableStats.overhangTotal;
  const canPromoteUncovered = Boolean(currentModelId && mesh && overhangIndex && overhangIndex.components.length > 0);
  const components = overhangIndex?.components ?? [];

  return (
    <div
      data-testid="analysis-layers-section"
      className="flex flex-col gap-1.5 rounded-md border p-2"
      style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
          <Trans>Analysis Layers</Trans>
        </span>
        <button
          type="button"
          data-testid="analysis-rescan-btn"
          disabled={snapshot.scanning}
          onClick={() => { void snapshot.onRunScan(); }}
          className="text-[10px] font-medium transition-opacity disabled:opacity-50"
          style={{ color: 'var(--accent)' }}
        >
          {snapshot.scanning ? <Trans>Scanning...</Trans> : <Trans>Rescan</Trans>}
        </button>
      </div>

      {/* Row 7a: Minima Islands */}
      <div
        data-testid="analysis-row-minima"
        className="flex items-center justify-between gap-1.5 rounded border px-1.5 py-1 text-[10.5px]"
        style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: '#00ff00' }} />
          <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}><Trans>Minima Islands</Trans></span>
          <span data-testid="analysis-minima-count" className="font-mono tabular-nums text-[9.5px] px-1 rounded shrink-0" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
            {fmt.number(snapshot.tableStats.geomUnsupported)}/{fmt.number(snapshot.tableStats.geomTotal)}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button type="button" data-testid="analysis-minima-visible-btn" aria-pressed={snapshot.showMinimaOnly} aria-label={snapshot.showMinimaOnly ? _(msg`Hide minima islands`) : _(msg`Show minima islands`)} title={snapshot.showMinimaOnly ? _(msg`Hide minima islands`) : _(msg`Show minima islands`)} onClick={() => snapshot.setShowMinimaOnly(!snapshot.showMinimaOnly)} className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors" style={painterLitChipStyle(snapshot.showMinimaOnly)}>
            {snapshot.showMinimaOnly ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
          </button>
          <IconButton variant="ghost" size="xs" data-testid="analysis-minima-focus-btn" aria-label={_(msg`Focus next minima island`)} title={_(msg`Focus next minima island`)} onClick={() => focusIslandList(snapshot.minimaIslands, minimaIdxRef)}>
            <Crosshair className="w-3 h-3" />
          </IconButton>
        </div>
      </div>

      {/* Row 7b: Voxel Islands */}
      <div
        data-testid="analysis-row-voxel"
        className="flex items-center justify-between gap-1.5 rounded border px-1.5 py-1 text-[10.5px]"
        style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: '#87cefa' }} />
          <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}><Trans>Voxel Islands</Trans></span>
          <span data-testid="analysis-voxel-count" className="font-mono tabular-nums text-[9.5px] px-1 rounded shrink-0" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
            {fmt.number(snapshot.tableStats.voxelUnsupported)}/{fmt.number(snapshot.tableStats.voxelTotal)}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button type="button" data-testid="analysis-voxel-visible-btn" aria-pressed={snapshot.showVoxelOnly} aria-label={snapshot.showVoxelOnly ? _(msg`Hide voxel islands`) : _(msg`Show voxel islands`)} title={snapshot.showVoxelOnly ? _(msg`Hide voxel islands`) : _(msg`Show voxel islands`)} onClick={() => snapshot.setShowVoxelOnly(!snapshot.showVoxelOnly)} className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors" style={painterLitChipStyle(snapshot.showVoxelOnly)}>
            {snapshot.showVoxelOnly ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
          </button>
          <IconButton variant="ghost" size="xs" data-testid="analysis-voxel-focus-btn" aria-label={_(msg`Focus next voxel island`)} title={_(msg`Focus next voxel island`)} onClick={() => focusIslandList(snapshot.voxelIslands, voxelIdxRef)}>
            <Crosshair className="w-3 h-3" />
          </IconButton>
        </div>
      </div>

      {/* Row 7c: Overhangs */}
      <div
        data-testid="analysis-row-overhangs"
        className="flex flex-col gap-1 rounded border px-1.5 py-1 text-[10.5px]"
        style={{ background: 'var(--surface-0)', borderColor: overhangPromoteMode ? 'var(--accent)' : 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between gap-1">
          <button type="button" data-testid="overhang-patches-expand-btn" aria-expanded={patchesOpen} onClick={() => setPatchesOpen((v) => !v)} className="flex items-center gap-1 min-w-0 text-left">
            {patchesOpen ? <ChevronDown className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} /> : <ChevronRight className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />}
            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: '#ffa500' }} />
            <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}><Trans>Overhangs</Trans></span>
            <span data-testid="analysis-overhangs-count" className="font-mono tabular-nums text-[9.5px] px-1 rounded shrink-0" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
              {fmt.number(overhangCount)}
            </span>
          </button>

          <div className="flex items-center gap-1 shrink-0">
            <button type="button" data-testid="analysis-overhangs-visible-btn" aria-pressed={snapshot.showOverhangs} aria-label={snapshot.showOverhangs ? _(msg`Hide overhangs`) : _(msg`Show overhangs`)} title={snapshot.showOverhangs ? _(msg`Hide overhangs`) : _(msg`Show overhangs`)} onClick={() => snapshot.setShowOverhangs(!snapshot.showOverhangs)} className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors" style={painterLitChipStyle(snapshot.showOverhangs)}>
              {snapshot.showOverhangs ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
            </button>
            <button type="button" data-testid="overhang-promote-mode-btn" aria-pressed={overhangPromoteMode} onClick={handleTogglePromoteMode} className="inline-flex items-center justify-center h-5 px-1.5 rounded border text-[10px] font-medium gap-0.5 transition-colors" style={painterLitChipStyle(overhangPromoteMode)}>
              <Wand2 className="w-2.5 h-2.5" /><Trans>Promote</Trans>
            </button>
          </div>
        </div>

        <Button variant="secondary" size="xs" data-testid="overhang-promote-uncovered-btn" disabled={!canPromoteUncovered} onClick={handlePromoteUncovered} className="!h-6 w-full text-[10px] gap-1">
          <Sparkles className="w-3 h-3" style={{ color: 'var(--accent)' }} /><Trans>Promote Uncovered</Trans>
        </Button>

        {patchesOpen && (
          <div data-testid="overhang-patches-list" className="flex flex-col gap-1 pt-1 border-t max-h-36 overflow-y-auto custom-scrollbar" style={{ borderColor: 'var(--border-subtle)' }}>
            {components.length === 0 ? (
              <span className="text-[10px] py-1 text-center" style={{ color: 'var(--text-muted)' }}><Trans>No overhang patches detected.</Trans></span>
            ) : (
              components.map((comp, idx) => (
                <div key={comp.id} data-testid={`overhang-patch-row-${comp.id}`} className="flex items-center justify-between gap-1 rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--surface-1)' }}>
                  <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>{formatPatchLabel(idx + 1, _)}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="font-mono tabular-nums text-[9.5px]" style={{ color: 'var(--text-muted)' }}>{fmt.quantity(comp.areaMm2, 1, 'mm2')}</span>
                    <IconButton variant="ghost" size="xs" data-testid={`overhang-patch-focus-${comp.id}`} aria-label={_(msg`Focus overhang patch`)} title={_(msg`Focus overhang patch`)} onClick={() => focusOverhangComponent(comp)}>
                      <Crosshair className="w-3 h-3" />
                    </IconButton>
                    <IconButton variant="ghost" size="xs" data-testid={`overhang-patch-promote-${comp.id}`} aria-label={_(msg`Promote overhang patch to paint`)} title={_(msg`Promote overhang patch to paint`)} disabled={!currentModelId || !mesh} onClick={() => { if (currentModelId && mesh) promoteOverhangComponent({ modelId: currentModelId, mesh, component: comp }); }}>
                      <Plus className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                    </IconButton>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};
