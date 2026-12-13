'use client';

import React, { useEffect, useState } from 'react';
import type * as THREE from 'three';
import { GitMerge, Info, Link2, Lock, Radar } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Button } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
import { translatePresetName } from '@/supports/Settings/presetMessages';
import { getPresetList, subscribeToPresets } from '@/supports/Settings/presets';
import type { SupportPreset } from '@/supports/Settings/types';
import type { ModelIslandAnalysisSnapshot } from '@/volumeAnalysis/Islands/islandAnalysisBridgeStore';
import { isVirtualIslandsRegion, supportSelectedIslands } from '../builder/islandSupportBuilder';
import { useSupportPainterStore } from '../state/store';
import { PainterLitToggle } from './PainterLitToggle';

function resolveDefaultPresetId(presets: readonly SupportPreset[]): string {
  if (presets.some((p) => p.id === 'detail')) return 'detail';
  return presets[0]?.id ?? 'detail';
}

export interface SupportIslandsModalProps {
  open: boolean;
  currentModelId: string | null;
  mesh: THREE.Mesh | null;
  snapshot: ModelIslandAnalysisSnapshot | null;
  onClose: () => void;
}

export const SupportIslandsModal: React.FC<SupportIslandsModalProps> = ({
  open,
  currentModelId,
  mesh,
  snapshot,
  onClose,
}) => {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const regions = useSupportPainterStore((s) => s.regions);

  const [studioPresets, setStudioPresets] = useState<SupportPreset[]>(() => getPresetList());
  const [includeCoincident, setIncludeCoincident] = useState(true);
  const [includeMinima, setIncludeMinima] = useState(true);
  const [includeVoxel, setIncludeVoxel] = useState(false);
  const [supportPresetId, setSupportPresetId] = useState<string>(() => resolveDefaultPresetId(getPresetList()));
  const [consolidateLeafBranch, setConsolidateLeafBranch] = useState(true);
  const [autoBrace, setAutoBrace] = useState(true);
  const [prevOpen, setPrevOpen] = useState(false);

  useEffect(() => subscribeToPresets(() => setStudioPresets(getPresetList())), []);

  const effectivePresetId = studioPresets.some((p) => p.id === supportPresetId)
    ? supportPresetId
    : resolveDefaultPresetId(studioPresets);

  const existingIslandsRoi = currentModelId
    ? regions.find((r) => isVirtualIslandsRegion(r) && (!r.modelId || r.modelId === currentModelId))
    : undefined;
  const islandsLocked = Boolean(existingIslandsRoi?.locked);

  if (open !== prevOpen) {
    setPrevOpen(open);
    const meta = open ? existingIslandsRoi?.virtualIslandMeta : undefined;
    if (meta) {
      setIncludeCoincident(meta.includeCoincident);
      setIncludeMinima(meta.includeMinima);
      setIncludeVoxel(meta.includeVoxel);
      setSupportPresetId(meta.supportPresetId);
      setConsolidateLeafBranch(meta.consolidateLeafBranch ?? true);
      setAutoBrace(meta.autoBrace ?? true);
    }
  }

  const anySelected = includeCoincident || includeMinima || includeVoxel;
  const canRun = Boolean(open && currentModelId && mesh && snapshot && anySelected && !islandsLocked);

  const handleConfirm = () => {
    if (!canRun || !currentModelId || !mesh || !snapshot) return;
    supportSelectedIslands({
      modelId: currentModelId,
      mesh,
      snapshot,
      includeCoincident,
      includeMinima,
      includeVoxel,
      supportPresetId: effectivePresetId,
      consolidateLeafBranch,
      autoBrace,
    });
    onClose();
  };

  const coincidentUnsupported = snapshot?.tableStats.coincidentUnsupported ?? 0;
  const minimaUnsupported = snapshot?.tableStats.geomUnsupported ?? 0;
  const voxelUnsupported = snapshot?.tableStats.voxelUnsupported ?? 0;

  return (
    <StructuredDialogModal
      open={open}
      zIndexClassName="z-[60]"
      maxWidthClassName="max-w-md"
      iconTone="accent"
      icon={<Radar className="w-4 h-4" />}
      ariaLabel={_(msg`Support Islands`)}
      title={<Trans>Support Islands</Trans>}
      subtitle={<Trans>Generate supports on unsupported islands using your selected size.</Trans>}
      onClose={onClose}
      actions={(
        <>
          <Button variant="secondary" size="sm" data-testid="support-islands-cancel-btn" onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
          <Button variant="primary" size="sm" data-testid="support-islands-ok-btn" disabled={!canRun} onClick={handleConfirm}>
            <Trans>OK</Trans>
          </Button>
        </>
      )}
    >
      <div data-testid="support-islands-modal-body" className="flex flex-col gap-2">
        <div
          className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
          style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: '#ff0000' }} />
            <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Coincident Islands</Trans>
            </span>
            <span
              data-testid="support-islands-coincident-count"
              className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded shrink-0"
              style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
            >
              {fmt.number(coincidentUnsupported)}
            </span>
          </div>
          <PainterLitToggle
            size="sm"
            data-testid="support-islands-toggle-coincident"
            label={_(msg`Include Coincident Islands`)}
            checked={includeCoincident}
            onChange={setIncludeCoincident}
          />
        </div>

        <div
          className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
          style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: '#00ff00' }} />
            <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Minima Islands</Trans>
            </span>
            <span
              data-testid="support-islands-minima-count"
              className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded shrink-0"
              style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
            >
              {fmt.number(minimaUnsupported)}
            </span>
          </div>
          <PainterLitToggle
            size="sm"
            data-testid="support-islands-toggle-minima"
            label={_(msg`Include Minima Islands`)}
            checked={includeMinima}
            onChange={setIncludeMinima}
          />
        </div>

        <div
          className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
          style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: '#87cefa' }} />
            <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Voxel Islands</Trans>
            </span>
            <span
              data-testid="support-islands-voxel-count"
              className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded shrink-0"
              style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}
            >
              {fmt.number(voxelUnsupported)}
            </span>
          </div>
          <PainterLitToggle
            size="sm"
            data-testid="support-islands-toggle-voxel"
            label={_(msg`Include Voxel Islands`)}
            checked={includeVoxel}
            onChange={setIncludeVoxel}
          />
        </div>

        <div
          className="flex items-center justify-between gap-3 rounded-md border px-2.5 py-2 text-xs"
          style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
        >
          <span className="font-medium" style={{ color: 'var(--text-strong)' }}>
            <Trans>Support Size</Trans>
          </span>
          <select
            data-testid="support-islands-size-select"
            aria-label={_(msg`Support Size`)}
            value={effectivePresetId}
            onChange={(e) => setSupportPresetId(e.target.value)}
            className="ui-select ui-select-filled !h-7 !min-h-0 !py-0 !pl-2 !pr-7 w-44 text-xs"
          >
            {studioPresets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {translatePresetName(preset, _)}
              </option>
            ))}
          </select>
        </div>

        <div
          className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
          style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <GitMerge className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Leaf + Branch Consolidation</Trans>
            </span>
          </div>
          <PainterLitToggle
            size="sm"
            data-testid="support-islands-toggle-consolidate"
            label={_(msg`Leaf + Branch Consolidation`)}
            checked={consolidateLeafBranch}
            onChange={setConsolidateLeafBranch}
          />
        </div>

        <div
          className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
          style={{ background: 'var(--surface-1)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Link2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <span className="truncate font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Automatic Bracing</Trans>
            </span>
          </div>
          <PainterLitToggle
            size="sm"
            data-testid="support-islands-toggle-autobrace"
            label={_(msg`Automatic Bracing`)}
            checked={autoBrace}
            onChange={setAutoBrace}
          />
        </div>

        {consolidateLeafBranch && (
          <div
            data-testid="support-islands-locked-host-note"
            className="flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-[11px] leading-snug"
            style={{
              background: 'var(--surface-1)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: 'var(--accent)' }} />
            <span>
              <Trans>Consolidates nearby island supports together and onto Locked ROI trunks. Unlocking and deleting a host ROI will also remove supports grafted onto it.</Trans>
            </span>
          </div>
        )}

        {islandsLocked && (
          <div
            data-testid="support-islands-locked-notice"
            className="flex items-center gap-2 rounded-md border px-2.5 py-2 text-[11px]"
            style={{
              background: 'color-mix(in srgb, var(--danger), var(--surface-0) 90%)',
              borderColor: 'color-mix(in srgb, var(--danger), var(--border-subtle) 50%)',
              color: 'var(--text-strong)',
            }}
          >
            <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--danger)' }} />
            <span>
              <Trans>Unlock the Islands ROI first before regenerating island supports.</Trans>
            </span>
          </div>
        )}
      </div>
    </StructuredDialogModal>
  );
};
