'use client';

import React, { useMemo, useState, useEffect } from 'react';
import { Keyboard, RotateCcw } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import type { MessageDescriptor } from '@lingui/core';
import { useHotkeyConfig } from '@/hotkeys/HotkeyContext';
import { DEFAULT_KEYBINDINGS, HotkeyBinding } from '@/hotkeys/hotkeyConfig';
import { getBindingTokens, toKeyLabel } from '@/hotkeys/hotkeyLabels';
import { resumeHotkeyDispatch, suspendHotkeyDispatch } from '@/hotkeys/HotkeyRegistryManager';
import { detectPlatform } from '@/hooks/usePlatform';
import { usePlatformModifier } from '@/hooks/usePlatformModifier';
import { SECONDARY_DELETE_KEY } from '@/features/delete/useDeleteHotkey';
import { Button, IconButton } from '@/components/atoms';

const PINNED_SLOT_LABELS: Record<string, string> = {
  SLOT_1: 'Slot 1',
  SLOT_2: 'Slot 2',
  SLOT_3: 'Slot 3',
  SLOT_4: 'Slot 4',
  SLOT_5: 'Slot 5',
  SLOT_6: 'Slot 6',
};

const CATEGORY_LABELS: Record<string, string> = {
  GLOBAL: 'General',
  CAMERA: 'Camera',
  CANVAS: 'Canvas Tools',
  SUPPORTS: 'Supports',
  PRESETS: 'Presets',
};

const TRANSLATABLE_CATEGORY_LABELS: Record<string, MessageDescriptor> = {
  SUPPORT_PAINTER: msg`Support Painter`,
};

const SUPPORT_PAINTER_SECTION_TITLE = msg`Support Painter`;
const SUPPORT_PAINTER_SECTION_DESCRIPTION = msg`Color slot selection, eyedropper, ROI drawer, brush radius, dihedral angle, and camera focus shortcuts.`;

const SECTION_GROUPS: Array<{
  id: string;
  title: string | MessageDescriptor;
  description: string | MessageDescriptor;
  categories: string[];
}> = [
  {
    id: 'global',
    title: 'Global',
    description: 'General and camera shortcuts available across all workspaces.',
    categories: ['GLOBAL', 'CAMERA'],
  },
  {
    id: 'scene',
    title: 'Prepare',
    description: 'Canvas tool switching and scene arrangement shortcuts.',
    categories: ['CANVAS'],
  },
  {
    id: 'supports',
    title: 'Supports',
    description: 'Support authoring workflow shortcuts.',
    categories: ['SUPPORTS'],
  },
  {
    id: 'support_painter',
    title: SUPPORT_PAINTER_SECTION_TITLE,
    description: SUPPORT_PAINTER_SECTION_DESCRIPTION,
    categories: ['SUPPORT_PAINTER'],
  },
  {
    id: 'presets',
    title: 'Support Presets',
    description: 'Quick-apply support preset shortcuts.',
    categories: ['PRESETS'],
  },
];

function isWheelConfigurableAction(category: string, action: string): boolean {
  return DEFAULT_KEYBINDINGS[category]?.[action]?.key.toLowerCase() === 'wheel';
}

function normalizeRecordedKey(rawKey: string): string {
  if (rawKey === ' ') return 'Space';
  return rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
}


export function HotkeysSettingsTab() {
  const { _ } = useLingui();
  const { config, updateHotkey, resetCategories } = useHotkeyConfig();
  const [recordingKey, setRecordingKey] = useState<{ category: string, action: string } | null>(null);
  const isRecordingWheelAction = recordingKey
    ? isWheelConfigurableAction(recordingKey.category, recordingKey.action)
    : false;

  // Effect to handle key (and wheel) recording
  useEffect(() => {
    if (!recordingKey) return;

    // Silence the app while recording: otherwise the key being captured also reaches
    // its normal handlers — Escape would close Settings instead of cancelling here.
    suspendHotkeyDispatch();

    let pressedNonModifier = false;
    const wheelOnly = isWheelConfigurableAction(recordingKey.category, recordingKey.action);

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.repeat) return;

      if (e.key === 'Escape') {
        setRecordingKey(null);
        return;
      }

      if (wheelOnly) {
        return;
      }

      const modifiers: string[] = [];
      if (e.ctrlKey) modifiers.push('ctrl');
      if (e.shiftKey) modifiers.push('shift');
      if (e.altKey) modifiers.push('alt');
      if (e.metaKey) modifiers.push('meta');

      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
        return;
      }

      pressedNonModifier = true;
      const finalKey = normalizeRecordedKey(e.key);

      const newBinding: HotkeyBinding = {
        key: finalKey,
        modifier: modifiers.length > 0 ? modifiers.join('+') : undefined,
        description: config[recordingKey.category][recordingKey.action].description
      };

      updateHotkey(recordingKey.category, recordingKey.action, newBinding);
      setRecordingKey(null);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (wheelOnly || pressedNonModifier) return;

      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();

        const keyMap: Record<string, string> = {
          'Control': 'Control',
          'Shift': 'Shift',
          'Alt': 'Alt',
          'Meta': 'Meta'
        };

        const targetKey = keyMap[e.key] || e.key;

        const modifiers: string[] = [];
        if (e.ctrlKey && e.key !== 'Control') modifiers.push('ctrl');
        if (e.shiftKey && e.key !== 'Shift') modifiers.push('shift');
        if (e.altKey && e.key !== 'Alt') modifiers.push('alt');
        if (e.metaKey && e.key !== 'Meta') modifiers.push('meta');

        const newBinding: HotkeyBinding = {
          key: targetKey,
          modifier: modifiers.length > 0 ? modifiers.join('+') : undefined,
          description: config[recordingKey.category][recordingKey.action].description
        };

        updateHotkey(recordingKey.category, recordingKey.action, newBinding);
        setRecordingKey(null);
      }
    };

    const handleWheel = (e: WheelEvent) => {
      if (!wheelOnly) return;
      e.preventDefault();
      e.stopPropagation();

      const isMac = detectPlatform() === 'mac';
      const modifiers: string[] = [];
      if (e.ctrlKey || (isMac && e.metaKey)) modifiers.push('ctrl');
      if (e.shiftKey) modifiers.push('shift');
      if (e.altKey) modifiers.push('alt');
      if (e.metaKey && (!isMac || e.ctrlKey)) modifiers.push('meta');

      const newBinding: HotkeyBinding = {
        key: 'Wheel',
        modifier: modifiers.length > 0 ? modifiers.join('+') : undefined,
        description: config[recordingKey.category][recordingKey.action].description
      };

      updateHotkey(recordingKey.category, recordingKey.action, newBinding);
      setRecordingKey(null);
    };

    (handleKeyDown as any).__isHotkeySystemInternal = true;
    (handleKeyUp as any).__isHotkeySystemInternal = true;

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    if (wheelOnly) {
      window.addEventListener('wheel', handleWheel, { capture: true, passive: false });
    }
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      if (wheelOnly) {
        window.removeEventListener('wheel', handleWheel, { capture: true });
      }
      resumeHotkeyDispatch();
    };
  }, [recordingKey, config, updateHotkey]);

  const configurableSections = useMemo(() => {
    return SECTION_GROUPS.map((section) => {
      const categories = section.categories
        .map((category) => {
          const categoryConfig = config[category];
          if (!categoryConfig) return null;

          const entries = Object.entries(categoryConfig).map(([action, binding]) => {
            if (category !== 'PRESETS') {
              return { action, label: binding.description, binding };
            }

            const slotLabel = PINNED_SLOT_LABELS[action] ?? action;
            return {
              action,
              label: slotLabel,
              binding,
            };
          });

          const descriptor = TRANSLATABLE_CATEGORY_LABELS[category];
          return {
            category,
            categoryLabel: descriptor ? _(descriptor) : (CATEGORY_LABELS[category] ?? category),
            entries,
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null);

      const title = typeof section.title === 'string' ? section.title : _(section.title);
      const description = typeof section.description === 'string' ? section.description : _(section.description);

      return {
        id: section.id,
        title,
        description,
        categories,
      };
    }).filter((section) => section.categories.some((category) => category.entries.length > 0));
  }, [_, config]);

  const sectionRows = useMemo(() => {
    const rows: Array<[typeof configurableSections[number] | null, typeof configurableSections[number] | null]> = [];
    for (let index = 0; index < configurableSections.length; index += 2) {
      rows.push([
        configurableSections[index] ?? null,
        configurableSections[index + 1] ?? null,
      ]);
    }
    return rows;
  }, [configurableSections]);

  const renderConfigSection = (section: {
    id: string;
    title: string;
    description: string;
    categories: Array<{
      category: string;
      categoryLabel: string;
      entries: Array<{
        action: string;
        label: string;
        binding: HotkeyBinding;
      }>;
    }>;
  }) => (
    <section
      key={section.id}
      className="rounded-lg border p-2.5 h-full"
      style={{
        borderColor: 'var(--border-subtle)',
        background: 'var(--surface-1)',
      }}
    >
      <div className="flex items-start gap-2">
        <span
          className="inline-flex h-8 w-8 items-center justify-center rounded-md border shrink-0"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'color-mix(in srgb, var(--surface-2), transparent 8%)',
          }}
        >
          <Keyboard className="h-4 w-4" style={{ color: 'var(--accent)' }} />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-semibold" style={{ color: 'var(--text-strong)' }}>
            {section.title}
          </h4>
          <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {section.description}
          </p>
        </div>

        <IconButton
          type="button"
          onClick={() => resetCategories(section.categories.map((category) => category.category))}
          title="Reset section to default shortcuts"
          aria-label={`Reset ${section.title} section to default shortcuts`}
          className="!h-7 !w-7 !p-0 shrink-0 rounded-md"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </IconButton>
      </div>

      <div className="mt-2 space-y-2">
        {section.categories.map((category) => (
          <div key={`${section.id}-${category.category}`} className="space-y-1">
            {section.categories.length > 1 && (
              <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                {category.categoryLabel}
              </div>
            )}

            {category.entries.map((entry) => {
              const isDeleteAction = category.category === 'GLOBAL' && entry.action === 'DELETE';
              return (
                <HotkeyRow
                  key={`${category.category}-${entry.action}`}
                  label={entry.label}
                  binding={entry.binding}
                  isRecording={recordingKey?.category === category.category && recordingKey?.action === entry.action}
                  onRecord={() => setRecordingKey({ category: category.category, action: entry.action })}
                  onCancel={() => setRecordingKey(null)}
                  secondaryToken={isDeleteAction ? toKeyLabel(SECONDARY_DELETE_KEY) : undefined}
                />
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );


  return (
    <div className="h-full min-h-0 flex flex-col gap-2">
      <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar pr-1">
        <div className="space-y-2.5">
          {sectionRows.map(([leftSection, rightSection], index) => (
            <div key={`section-row-${index}`} className="grid gap-2.5 lg:grid-cols-2">
              {leftSection ? renderConfigSection(leftSection) : <div />}
              {rightSection ? renderConfigSection(rightSection) : <div />}
            </div>
          ))}
        </div>
      </div>

      {/* Recording Overlay/Hint */}
      {recordingKey && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm px-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRecordingKey(null);
          }}
        >
          <div
            className="w-full max-w-md rounded-xl border p-5 shadow-2xl"
            style={{
              borderColor: 'var(--border-strong)',
              background: 'var(--surface-0)',
            }}
          >
            <div className="flex items-center gap-1.5">
              <h4 className="text-base font-semibold" style={{ color: 'var(--text-strong)' }}>
                {isRecordingWheelAction ? <Trans>Recording Wheel Shortcut</Trans> : 'Recording Shortcut'}
              </h4>
            </div>

            <p className="mt-2 text-sm" style={{ color: 'var(--text-muted)' }}>
              {isRecordingWheelAction
                ? <Trans>Hold optional modifier keys and scroll the mouse wheel now.</Trans>
                : 'Press the new key combination now.'}
            </p>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              Press <strong>Esc</strong> or click outside to cancel.
            </p>

            <div className="mt-4 flex justify-end">
              <Button
                type="button"
                onClick={() => setRecordingKey(null)}
                variant="secondary"
                size="auto"
                className="!h-8 !px-3 !py-0 text-xs rounded-md"
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function HotkeyRow({ label, binding, isRecording, onRecord, onCancel, secondaryToken }: {
  label: string,
  binding: HotkeyBinding,
  isRecording: boolean,
  onRecord: () => void,
  onCancel: () => void,
  secondaryToken?: string,
}) {
  const primaryModifierLabel = usePlatformModifier();
  const tokens = getBindingTokens(binding, primaryModifierLabel);

  return (
    <div
      className="flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1.5 transition-colors"
      style={isRecording
        ? {
          borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 35%)',
          background: 'color-mix(in srgb, var(--accent), var(--surface-1) 84%)',
          color: 'var(--text-strong)',
        }
        : {
          borderColor: 'var(--border-subtle)',
          background: 'color-mix(in srgb, var(--surface-2), transparent 10%)',
          color: 'var(--text-strong)',
        }}
    >
      <span className="min-w-0 text-[11px] truncate" style={{ color: 'var(--text-strong)' }} title={label}>
        {label}
      </span>

      <span className="inline-flex items-center justify-end gap-1">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (isRecording) {
              onCancel();
            } else {
              onRecord();
            }
          }}
          title={isRecording ? 'Cancel' : 'Click to change'}
          className="inline-flex min-w-[92px] items-center justify-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:brightness-110"
        >
          {isRecording ? (
            <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>Press keys…</span>
          ) : (
            tokens.map((token) => <KbdToken key={`${binding.description}-${token}`}>{token}</KbdToken>)
          )}
        </button>

        {!isRecording && secondaryToken && (
          <span className="inline-flex items-center gap-1" title="Always available">
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }} aria-hidden>/</span>
            <KbdToken muted>{secondaryToken}</KbdToken>
          </span>
        )}
      </span>
    </div>
  );
}

function KbdToken({ children, muted = false }: { children: React.ReactNode, muted?: boolean }) {
  return (
    <kbd
      className="inline-flex min-w-[20px] items-center justify-center rounded border px-1 py-1 font-mono text-[11px]"
      style={muted
        ? {
          borderColor: 'var(--border-subtle)',
          background: 'color-mix(in srgb, var(--surface-2), transparent 40%)',
          color: 'var(--text-muted)',
        }
        : {
          borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 50%)',
          background: 'color-mix(in srgb, var(--surface-2), transparent 4%)',
          color: 'var(--text-strong)',
        }}
    >
      {children}
    </kbd>
  );
}
