'use client';

import React from 'react';
import { GitMerge, Info } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { MODEL_ID_COLLECTION_KEYS } from '@/supports/supportTypeRegistry';
import type { SupportState } from '@/supports/types';
import type { PaintRegion } from '../core/types';
import { getRegionMinZ } from '../state/serialization';
import { PainterLitToggle, painterLitChipStyle } from './PainterLitToggle';

export type RoiSortKey = 'created' | 'z-asc' | 'z-desc' | 'area-desc' | 'tris-desc' | 'name-asc';

export function countSupportsByRoi(supportState: SupportState, currentModelId: string | null): Map<string, number> {
  const map = new Map<string, number>();
  for (const key of MODEL_ID_COLLECTION_KEYS) {
    if (key === 'roots' || key === 'braces' || key === 'kickstands') continue;
    const collection = supportState[key];
    if (!collection) continue;
    for (const entity of Object.values(collection)) {
      const tagged = entity as { roiId?: string; modelId?: string };
      if (!tagged.roiId) continue;
      if (currentModelId && tagged.modelId && tagged.modelId !== currentModelId) continue;
      map.set(tagged.roiId, (map.get(tagged.roiId) ?? 0) + 1);
    }
  }
  return map;
}

export function filterAndSortRoiRegions(
  regions: readonly PaintRegion[],
  searchQuery: string,
  slotFilter: string,
  slotNameById: ReadonlyMap<number, string>,
  sortKey: RoiSortKey,
): PaintRegion[] {
  const q = searchQuery.trim().toLowerCase();
  const list = regions.filter((r) => {
    if (slotFilter !== 'all' && String(r.slotId) !== slotFilter) return false;
    if (q) {
      const slotName = (slotNameById.get(r.slotId) ?? '').toLowerCase();
      if (!r.name.toLowerCase().includes(q) && !r.id.toLowerCase().includes(q) && !slotName.includes(q)) return false;
    }
    return true;
  });
  const sorted = [...list];
  if (sortKey === 'z-asc') sorted.sort((a, b) => getRegionMinZ(a) - getRegionMinZ(b) || a.createdAt - b.createdAt);
  else if (sortKey === 'z-desc') sorted.sort((a, b) => getRegionMinZ(b) - getRegionMinZ(a) || a.createdAt - b.createdAt);
  else if (sortKey === 'area-desc') sorted.sort((a, b) => b.surfaceAreaMm2 - a.surfaceAreaMm2 || a.createdAt - b.createdAt);
  else if (sortKey === 'tris-desc') sorted.sort((a, b) => b.faceIds.size - a.faceIds.size || a.createdAt - b.createdAt);
  else if (sortKey === 'name-asc') sorted.sort((a, b) => a.name.localeCompare(b.name));
  else sorted.sort((a, b) => a.createdAt - b.createdAt);
  return sorted;
}

export interface RoiConsolidationBarProps {
  enforcerSelectedIds: readonly string[];
  allSelectedConsolidated: boolean;
  consolidateOntoLockedRois: boolean;
  globalLeafBranchConsolidation: boolean;
  onToggleSelectedConsolidate: () => void;
  onToggleOntoLocked: (next: boolean) => void;
  onToggleGlobal: (next: boolean) => void;
}

export const RoiConsolidationBar: React.FC<RoiConsolidationBarProps> = ({
  enforcerSelectedIds,
  allSelectedConsolidated,
  consolidateOntoLockedRois,
  globalLeafBranchConsolidation,
  onToggleSelectedConsolidate,
  onToggleOntoLocked,
  onToggleGlobal,
}) => {
  const { _ } = useLingui();
  const showLockedHostNote = consolidateOntoLockedRois || globalLeafBranchConsolidation;

  return (
    <div
      data-testid="roi-consolidation-bar"
      className="flex flex-col gap-1.5 px-4 py-2 border-b"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-muted)' }}
          >
            <GitMerge className="w-3 h-3" style={{ color: 'var(--accent)' }} />
            <Trans>Leaf + Branch Consolidation</Trans>
          </span>
          <button
            type="button"
            data-testid="roi-modal-consolidate-selected-btn"
            disabled={enforcerSelectedIds.length === 0}
            aria-pressed={allSelectedConsolidated}
            aria-label={_(msg`Toggle Leaf + Branch consolidation for selected regions`)}
            title={_(msg`Toggle Leaf + Branch consolidation for selected regions`)}
            onClick={onToggleSelectedConsolidate}
            className="inline-flex items-center gap-1 h-6 px-2 rounded border text-[10px] font-semibold uppercase tracking-wide transition-colors disabled:opacity-40"
            style={painterLitChipStyle(allSelectedConsolidated)}
          >
            <GitMerge className="w-3 h-3" />
            <span><Trans>Selected</Trans></span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 text-[11px]">
            <span className="font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Onto Locked ROIs</Trans>
            </span>
            <PainterLitToggle
              size="sm"
              data-testid="roi-modal-consolidate-locked-toggle"
              label={_(msg`Consolidate onto Locked ROIs`)}
              checked={consolidateOntoLockedRois}
              onChange={onToggleOntoLocked}
            />
          </div>

          <div className="flex items-center gap-1.5 text-[11px]">
            <span className="font-medium" style={{ color: 'var(--text-strong)' }}>
              <Trans>Global Consolidation</Trans>
            </span>
            <PainterLitToggle
              size="sm"
              data-testid="roi-modal-consolidate-global-toggle"
              label={_(msg`Global Leaf + Branch Consolidation`)}
              checked={globalLeafBranchConsolidation}
              onChange={onToggleGlobal}
            />
          </div>
        </div>
      </div>

      {showLockedHostNote && (
        <div
          data-testid="roi-modal-locked-host-note"
          className="flex items-center gap-1.5 rounded border px-2 py-1 text-[10.5px] leading-snug"
          style={{
            background: 'var(--surface-0)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-muted)',
          }}
        >
          <Info className="w-3 h-3 shrink-0" style={{ color: 'var(--accent)' }} />
          <span>
            <Trans>Consolidates nearby supports onto Locked ROI trunks. Unlocking and deleting a host ROI will also remove supports grafted onto it.</Trans>
          </span>
        </div>
      )}
    </div>
  );
};
