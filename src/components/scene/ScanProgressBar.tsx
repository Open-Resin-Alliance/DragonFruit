import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { formatPhaseStep, translateScanPhase } from '@/components/scene/scanProgressMessages';
import { ProgressBar } from '@/components/atoms';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';

export type ScanProgress = {
  done: number;
  total: number;
  phase?: string;
  phaseNumber?: number;
  phaseCount?: number;
};

/**
 * Determinate progress for one run made of ordered passes — the island scan,
 * and the auto-support run (scan passes then placement passes).
 *
 * Both pass pipelines report a fraction *within* the current pass, so a bar
 * rebuilt from that fraction restarts at every pass and reads as a sequence of
 * separate bars. When the report carries its position in the run the fill spans
 * the whole run instead: every pass owns one share of the track and the bar only
 * moves forward. The line under the bar then counts passes, not units — "Step 4
 * of 13" is the progress a user watching a multi-minute run is asking for.
 *
 * Without a position (a pass the step list does not know) it falls back to that
 * pass's own fraction and its done/total count.
 *
 * Before the first report it simply sits at zero. An indeterminate animation
 * here was worse than nothing: it reads as the value moving on its own.
 */
export function ScanProgressBar({ progress }: { progress: ScanProgress | null }) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const total = progress?.total ?? 0;
  const fraction = total > 0
    ? Math.min(1, Math.max(0, progress!.done / total))
    : 0;
  const stepNumber = progress?.phaseNumber ?? 0;
  const stepCount = progress?.phaseCount ?? 0;
  const percent = stepCount > 0
    ? ((Math.max(1, stepNumber) - 1 + fraction) / stepCount) * 100
    : fraction * 100;

  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
        <span>{translateScanPhase(progress?.phase, _)}</span>
        <span style={{ color: 'var(--text-strong)', fontVariantNumeric: 'tabular-nums' }}>
          {total > 0 ? fmt.quantity(percent, 0, 'percent') : ''}
        </span>
      </div>

      <ProgressBar
        value={total > 0 ? percent : null}
        ariaLabel={progress?.phase ? translateScanPhase(progress.phase, _) : _(msg`Scan progress`)}
      />

      {stepCount > 0 ? (
        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {formatPhaseStep(stepNumber, stepCount, _)}
        </div>
      ) : total > 0 && (
        <div className="text-[11px]" style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
          {progress!.done.toLocaleString()} / {total.toLocaleString()}
        </div>
      )}
    </div>
  );
}
