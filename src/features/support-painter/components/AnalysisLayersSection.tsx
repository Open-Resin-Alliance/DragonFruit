'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import { resolvePainterGeometry } from '../core/geometryUtils';
import {
  getOrBuildOverhangComponentIndex,
  promoteOverhangComponent,
  promoteUncoveredOverhangs,
  type OverhangComponent,
} from '../state/islandPromotion';
import { animateFocusToWorldPoint, getPainterViewportContext } from '../viewport/cameraFocusHelper';
import {
  getOverhangHighlightPulse, setOverhangHighlightPulse, setOverhangPromoteMode, useOverhangPromoteMode,
} from '../viewport/viewportHoverState';
import { painterLitChipStyle } from './PainterLitToggle';
import { SupportIslandsModal } from './SupportIslandsModal';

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
  const [sectionOpen, setSectionOpen] = useState(true);
  const [supportIslandsOpen, setSupportIslandsOpen] = useState(false);
  const [patchesOpen, setPatchesOpen] = useState(false);
  const [activeOverhangKey, setActiveOverhangKey] = useState<string | null>(null);
  const coincidentIdxRef = useRef(0);
  const minimaIdxRef = useRef(0);
  const voxelIdxRef = useRef(0);
  const hoverTimerRef = useRef<number | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  useEffect(() => () => {
    clearHoverTimer();
    const cur = getOverhangHighlightPulse(currentModelId ?? undefined);
    if (cur?.mode === 'hover') setOverhangHighlightPulse(null);
  }, [currentModelId]);

  const viewportCtx = currentModelId ? getPainterViewportContext(currentModelId) : null;
  const mesh = viewportCtx?.mesh ?? (currentModelId ? getModelMesh(currentModelId) : null);

  const overhangIndex = useMemo(() => {
    const ownGeom = resolvePainterGeometry(mesh);
    if (!mesh || !ownGeom || !snapshot || snapshot.overhangIslands.length === 0) return null;
    return getOrBuildOverhangComponentIndex(ownGeom, snapshot.overhangIslands, mesh.matrixWorld);
  }, [mesh, snapshot]);

  const allOverhangFaceIds = useMemo(() => {
    if (!overhangIndex || overhangIndex.components.length === 0) return [] as number[];
    const ids: number[] = [];
    for (let i = 0; i < overhangIndex.components.length; i++) {
      const fids = overhangIndex.components[i].faceIds;
      for (let j = 0; j < fids.length; j++) ids.push(fids[j]);
    }
    return ids;
  }, [overhangIndex]);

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

  const handleOverhangPointerEnter = (faceIds: readonly number[]) => {
    clearHoverTimer();
    if (!currentModelId || faceIds.length === 0) return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setOverhangHighlightPulse({ modelId: currentModelId, faceIds, mode: 'hover' });
    }, 200);
  };

  const handleOverhangPointerLeave = () => {
    clearHoverTimer();
    const cur = getOverhangHighlightPulse(currentModelId ?? undefined);
    if (cur?.mode === 'hover') setOverhangHighlightPulse(null);
  };

  const handleOverhangRowClick = (key: string, faceIds: readonly number[]) => {
    clearHoverTimer();
    if (!currentModelId || faceIds.length === 0) return;
    setActiveOverhangKey(key);
    setOverhangHighlightPulse({ modelId: currentModelId, faceIds, mode: 'pulse' });
  };

  return (
    <div
      data-testid="analysis-layers-section"
      className="flex flex-col gap-1.5 rounded-md border p-2"
      style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="analysis-layers-rollup-btn"
          aria-expanded={sectionOpen}
          onClick={() => setSectionOpen((v) => !v)}
          className="flex items-center gap-1 min-w-0 text-left text-[10px] font-semibold uppercase tracking-wide"
          style={{ color: 'var(--text-muted)' }}
        >
          {sectionOpen ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
          <Trans>Analysis Layers</Trans>
        </button>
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

      {sectionOpen && (
        <>
          {/* Row 1 (TOP): Coincident Islands */}
          <div
            data-testid="analysis-row-coincident"
            className="flex items-center justify-between gap-1.5 rounded border px-1.5 py-1 text-[10.5px]"
            style={{ background: 'var(--surface-0)', borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: '#ff0000' }} />
              <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}><Trans>Coincident Islands</Trans></span>
              <span data-testid="analysis-coincident-count" className="font-mono tabular-nums text-[9.5px] px-1 rounded shrink-0" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
                {fmt.number(snapshot.tableStats.coincidentUnsupported)}/{fmt.number(snapshot.tableStats.coincidentTotal)}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button type="button" data-testid="analysis-coincident-visible-btn" aria-pressed={snapshot.showIntersection} aria-label={snapshot.showIntersection ? _(msg`Hide coincident islands`) : _(msg`Show coincident islands`)} title={snapshot.showIntersection ? _(msg`Hide coincident islands`) : _(msg`Show coincident islands`)} onClick={() => snapshot.setShowIntersection(!snapshot.showIntersection)} className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors" style={painterLitChipStyle(snapshot.showIntersection)}>
                {snapshot.showIntersection ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              </button>
              <IconButton variant="ghost" size="xs" data-testid="analysis-coincident-focus-btn" aria-label={_(msg`Focus next coincident island`)} title={_(msg`Focus next coincident island`)} onClick={() => focusIslandList(snapshot.coincidentIslands ?? [], coincidentIdxRef)}>
                <Crosshair className="w-3 h-3" />
              </IconButton>
            </div>
          </div>

          {/* Row 2: Minima Islands */}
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
              <IconButton variant="ghost" size="xs" data-testid="analysis-minima-focus-btn" aria-label={_(msg`Focus next minima island`)} title={_(msg`Focus next minima island`)} onClick={() => focusIslandList(snapshot.minimaOnlyIslands ?? snapshot.minimaIslands, minimaIdxRef)}>
                <Crosshair className="w-3 h-3" />
              </IconButton>
            </div>
          </div>

          {/* Row 3: Voxel Islands */}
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
              <IconButton variant="ghost" size="xs" data-testid="analysis-voxel-focus-btn" aria-label={_(msg`Focus next voxel island`)} title={_(msg`Focus next voxel island`)} onClick={() => focusIslandList(snapshot.voxelOnlyIslands ?? snapshot.voxelIslands, voxelIdxRef)}>
                <Crosshair className="w-3 h-3" />
              </IconButton>
            </div>
          </div>

      {/* Row 7c: Overhangs */}
      <div
        data-testid="analysis-row-overhangs"
        onPointerEnter={() => handleOverhangPointerEnter(allOverhangFaceIds)}
        onPointerLeave={handleOverhangPointerLeave}
        onClick={() => handleOverhangRowClick('all', allOverhangFaceIds)}
        className="flex flex-col gap-1 rounded border px-1.5 py-1 text-[10.5px] cursor-pointer"
        style={{
          background: 'var(--surface-0)',
          borderColor: overhangPromoteMode || activeOverhangKey === 'all' ? 'var(--accent)' : 'var(--border-subtle)',
        }}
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
            <button type="button" data-testid="analysis-overhangs-visible-btn" aria-pressed={snapshot.showOverhangs} aria-label={snapshot.showOverhangs ? _(msg`Hide overhangs`) : _(msg`Show overhangs`)} title={snapshot.showOverhangs ? _(msg`Hide overhangs`) : _(msg`Show overhangs`)} onClick={(e) => { e.stopPropagation(); snapshot.setShowOverhangs(!snapshot.showOverhangs); }} className="inline-flex items-center justify-center h-5 w-5 rounded border transition-colors" style={painterLitChipStyle(snapshot.showOverhangs)}>
              {snapshot.showOverhangs ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
            </button>
            <button type="button" data-testid="overhang-promote-mode-btn" aria-pressed={overhangPromoteMode} onClick={(e) => { e.stopPropagation(); handleTogglePromoteMode(); }} className="inline-flex items-center justify-center h-5 px-1.5 rounded border text-[10px] font-medium gap-0.5 transition-colors" style={painterLitChipStyle(overhangPromoteMode)}>
              <Wand2 className="w-2.5 h-2.5" /><Trans>Promote</Trans>
            </button>
          </div>
        </div>

        <Button variant="secondary" size="xs" data-testid="overhang-promote-uncovered-btn" disabled={!canPromoteUncovered} onClick={(e) => { e.stopPropagation(); handlePromoteUncovered(); }} className="!h-6 w-full text-[10px] gap-1">
          <Sparkles className="w-3 h-3" style={{ color: 'var(--accent)' }} /><Trans>Promote Uncovered</Trans>
        </Button>

        {patchesOpen && (
          <div data-testid="overhang-patches-list" onClick={(e) => e.stopPropagation()} className="flex flex-col gap-1 pt-1 border-t max-h-36 overflow-y-auto custom-scrollbar" style={{ borderColor: 'var(--border-subtle)' }}>
            {components.length === 0 ? (
              <span className="text-[10px] py-1 text-center" style={{ color: 'var(--text-muted)' }}><Trans>No overhang patches detected.</Trans></span>
            ) : (
              components.map((comp, idx) => (
                <div
                  key={comp.id}
                  data-testid={`overhang-patch-row-${comp.id}`}
                  onPointerEnter={(e) => { e.stopPropagation(); handleOverhangPointerEnter(comp.faceIds); }}
                  onPointerLeave={(e) => { e.stopPropagation(); handleOverhangPointerLeave(); }}
                  onClick={(e) => { e.stopPropagation(); handleOverhangRowClick(`patch-${comp.id}`, comp.faceIds); }}
                  className="flex items-center justify-between gap-1 rounded border px-1.5 py-0.5 text-[10px] cursor-pointer"
                  style={{
                    background: 'var(--surface-1)',
                    borderColor: activeOverhangKey === `patch-${comp.id}` ? 'var(--accent)' : 'transparent',
                  }}
                >
                  <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>{formatPatchLabel(idx + 1, _)}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="font-mono tabular-nums text-[9.5px]" style={{ color: 'var(--text-muted)' }}>{fmt.quantity(comp.areaMm2, 1, 'mm2')}</span>
                    <IconButton variant="ghost" size="xs" data-testid={`overhang-patch-focus-${comp.id}`} aria-label={_(msg`Focus overhang patch`)} title={_(msg`Focus overhang patch`)} onClick={(e) => { e.stopPropagation(); focusOverhangComponent(comp); }}>
                      <Crosshair className="w-3 h-3" />
                    </IconButton>
                    <IconButton variant="ghost" size="xs" data-testid={`overhang-patch-promote-${comp.id}`} aria-label={_(msg`Promote overhang patch to paint`)} title={_(msg`Promote overhang patch to paint`)} disabled={!currentModelId || !mesh} onClick={(e) => { e.stopPropagation(); if (currentModelId && mesh) promoteOverhangComponent({ modelId: currentModelId, mesh, component: comp }); }}>
                      <Plus className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                    </IconButton>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

          <Button
            variant="tinted-accent"
            size="xs"
            data-testid="analysis-support-islands-btn"
            disabled={!currentModelId || !mesh}
            onClick={() => setSupportIslandsOpen(true)}
            className="!h-6 w-full text-[10px] gap-1"
          >
            <Radar className="w-3 h-3" />
            <Trans>Support Islands</Trans>
          </Button>
        </>
      )}

      <SupportIslandsModal
        open={supportIslandsOpen}
        currentModelId={currentModelId}
        mesh={mesh}
        snapshot={snapshot}
        onClose={() => setSupportIslandsOpen(false)}
      />
    </div>
  );
};
