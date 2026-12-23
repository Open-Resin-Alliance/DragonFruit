import React from 'react';
import { Button } from './Button';
import { ProgressBar } from './ProgressBar';

interface BlockingOverlayProps {
  title: React.ReactNode;
  /** Body lines under the title. */
  details?: React.ReactNode[];
  /** Highlighted pill in the header, e.g. an elapsed time. */
  elapsed?: React.ReactNode;
  /** Dimmed footnote, e.g. "Processing 1 model". */
  footnote?: React.ReactNode;
  /** 0 to 100, or `null` for an indeterminate sweep. Omit to hide the built-in bar. */
  progress?: number | null;
  progressLabel?: string;
  /**
   * Rendered under the built-in bar. Use it for a caller's own progress display
   * (a phase label with done/total, for example) instead of forcing a percent.
   */
  children?: React.ReactNode;
  /** Stacking class. The copies this replaces ranged from `z-[120]` to `z-[123]`. */
  zIndexClassName?: string;
  /** Optional user-initiated cancel for cancellable operations. */
  onCancel?: () => void;
  cancelLabel?: React.ReactNode;
  cancelIcon?: React.ReactNode;
  /** Panel width. Defaults to the 480px sheet most copies used. */
  widthClassName?: string;
  /** Backdrop tint. Defaults to the dialog scrim. */
  backdropClassName?: string;
  position?: 'absolute' | 'fixed';
  className?: string;
}

/**
 * The non-dismissible busy sheet: dim backdrop, one panel, no close affordance.
 *
 * `StructuredDialogModal` is the wrong shell for this (it is dismissible and it
 * makes the caller supply a title, icon and close button). Seven copies of this
 * shape existed, each with its own width, backdrop opacity and z-index.
 *
 * The copies announced themselves with `role="dialog"` and `aria-modal="true"`
 * while refusing every interaction; this is a status surface, so it uses
 * `role="status"` with `aria-busy`.
 */
export function BlockingOverlay({
  title,
  details,
  elapsed,
  footnote,
  progress,
  progressLabel,
  children,
  onCancel,
  cancelLabel,
  cancelIcon,
  zIndexClassName = 'z-[120]',
  widthClassName = 'w-[min(480px,92vw)]',
  backdropClassName = 'bg-black/55 backdrop-blur-sm',
  position = 'absolute',
  className,
}: BlockingOverlayProps) {
  const hasProgress = progress !== undefined || children !== undefined;
  const hasFooter = footnote !== undefined || onCancel !== undefined;

  return (
    <div className={`${position} inset-0 ${zIndexClassName} flex items-center justify-center px-3 ${backdropClassName}`}>
      <div
        className={`${widthClassName} overflow-hidden rounded-xl border shadow-2xl ${className ?? ''}`}
        style={{
          background: 'var(--surface-0)',
          borderColor: 'var(--border-subtle)',
          boxShadow: '0 24px 46px rgba(0,0,0,0.42)',
        }}
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <div className="px-5 py-5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <div className="min-w-0 text-base font-semibold leading-tight" style={{ color: 'var(--text-strong)' }}>
              {title}
            </div>
            {elapsed ? (
              <span
                className="shrink-0 rounded-full border px-2 py-1 text-[10px] font-semibold leading-none tabular-nums"
                style={{
                  borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 45%)',
                  background: 'color-mix(in srgb, var(--accent), var(--surface-1) 88%)',
                  color: 'var(--accent)',
                }}
              >
                {elapsed}
              </span>
            ) : null}
          </div>
          {details && details.length > 0 ? (
            <div className="mt-1 space-y-0.5 text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              {details.map((line, index) => (
                <p key={index}>{line}</p>
              ))}
            </div>
          ) : null}
          {hasProgress ? (
            <div className="mt-3.5 space-y-3">
              {progress !== undefined ? (
                <ProgressBar value={progress ?? 0} indeterminate={progress === null} ariaLabel={progressLabel} />
              ) : null}
              {children !== undefined ? children : null}
            </div>
          ) : null}
          {hasFooter ? (
            <div className="mt-4 flex items-center justify-between gap-3">
              {footnote ? (
                <div className="min-w-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {footnote}
                </div>
              ) : <span />}
              {onCancel ? (
                <Button variant="secondary" size="sm" onClick={onCancel} className="shrink-0 gap-1.5">
                  {cancelIcon}
                  <span>{cancelLabel ?? 'Cancel'}</span>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
