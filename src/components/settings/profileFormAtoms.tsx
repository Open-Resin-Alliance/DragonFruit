'use client';

import React from 'react';
import { AlertTriangle, CarFront, ChevronDown, ChevronUp, CircleHelp, Crown, Link2, Snail } from 'lucide-react';
import { Button, ColorSwatchInput } from '@/components/atoms';
import { NumberInput } from '@/components/ui/NumberInput';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { MouseTooltip } from '@/components/ui/MouseTooltip';
import { Tooltip } from '@/components/ui/Tooltip';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { Trans } from '@lingui/react/macro';
import {
    DEFAULT_CUSTOM_CURVE,
    DEFAULT_SAVED_CURVES,
    LutCurveEditorModal,
    LutCurveSelector,
    type SavedCurve,
} from '@/features/slicing/components/LutCurveEditor';
import {
    DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
    type MaterialAntiAliasingSettings,
    type MaterialProfile,
    type PrinterOutputFormat,
    computeSupportHaloReferenceRow,
    getActivePrinterProfile,
    getAutoSupportHaloResetPatch,
    getProfileStoreSnapshot,
} from '@/features/profiles/profileStore';
import {
    getProfileLocalMaterialSettingsAdapter,
    type ProfileLocalMaterialSettingsAdapter,
} from '@/features/plugins/pluginRegistry';
import type { LocalMaterialFieldSchema } from '@/features/plugins/complexPluginContracts';
import {
    isExperimentEnabled,
    subscribeToExperiments,
} from '@/features/experiments/experimentsRegistry';
import { calculateTipOffset } from '@/supports/rendering/calculateTipOffset';

// ─── Shared Types ─────────────────────────────────────────────────────────────

export type MaterialDraft = Omit<MaterialProfile, 'id' | 'printerProfileId'>;
export type LocalSettingsByOutputDraft = NonNullable<MaterialProfile['localSettingsByOutput']>;

export type PluginNumericFieldSchema = {
    kind: 'number' | 'integer';
    min?: number;
    max?: number;
    defaultValue: number;
};

// ─── Constants ────────────────────────────────────────────────────────────────

export const RESIN_FAMILY_OPTIONS: Array<{ value: MaterialProfile['resinFamily']; label: string }> = [
    { value: 'standard', label: 'Standard' },
    { value: 'abs-like', label: 'ABS-like' },
    { value: 'tough', label: 'Tough' },
    { value: 'flexible', label: 'Flexible' },
    { value: 'engineering', label: 'Engineering' },
    { value: 'other', label: 'Other' },
];

export const RESIN_FAMILY_COLOR: Record<string, string> = {
    'standard': '#60a5fa',
    'abs-like': '#f59e0b',
    'tough': '#a78bfa',
    'flexible': '#34d399',
    'engineering': '#f97316',
    'other': '#94a3b8',
};

export const CURRENCY_OPTIONS = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CNY'];

const FIELD_TAG_TONES = {
    slow: { icon: Snail, fallbackColor: '#f59e0b' },
    fast: { icon: CarFront, fallbackColor: '#22c55e' },
} as const;

// ─── Utilities ────────────────────────────────────────────────────────────────

export function clampNonNegativeNumber(value: number): number {
    return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function sanitizePluginNumericValue(field: PluginNumericFieldSchema, value: number): number {
    let next = clampNonNegativeNumber(value);
    if (field.kind === 'integer') next = Math.round(next);

    const minimum = Math.max(0, field.min ?? 0);
    next = Math.max(minimum, next);

    if (field.max != null) next = Math.min(field.max, next);
    return next;
}

export function resolveFieldTagTone(tag?: string): { icon: typeof CarFront | typeof Snail; fallbackColor: string } | null {
    const normalized = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
    if (!normalized) return null;
    return FIELD_TAG_TONES[normalized as keyof typeof FIELD_TAG_TONES] ?? null;
}

// ─── FieldTagChip ─────────────────────────────────────────────────────────────

type FieldTagChipProps = {
    tag?: string;
    color?: string;
    compact?: boolean;
};

export function FieldTagChip({ tag, color, compact = false }: FieldTagChipProps) {
    const trimmedTag = typeof tag === 'string' ? tag.trim() : '';
    const tone = resolveFieldTagTone(trimmedTag);
    if (!trimmedTag || !tone) return null;

    const accent = (typeof color === 'string' && color.trim().length > 0)
        ? color.trim()
        : tone.fallbackColor;
    const Icon = tone.icon;

    return (
        <span
            className={`pointer-events-none absolute top-1/2 z-10 inline-flex -translate-y-1/2 items-center gap-1 rounded-full px-2 font-semibold uppercase tracking-wide ${compact ? 'right-8 h-5 text-[9px]' : 'right-8 h-5 text-[9px]'}`}
            style={{
                background: `color-mix(in srgb, ${accent} 18%, var(--surface-1))`,
                color: accent,
            }}
            title={trimmedTag}
            aria-hidden="true"
        >
            <Icon className="h-3 w-3 shrink-0" />
            <span>{trimmedTag}</span>
        </span>
    );
}

// ─── LabeledInput ─────────────────────────────────────────────────────────────

/**
 * The ⓘ affordance a labelled field puts beside its label: the field's help
 * text, on a hover/focus-only popover. Exported so a control that is not one of
 * the labelled inputs below (a segmented row) carries the same affordance
 * instead of a second one.
 */
export function FieldHelpTooltip({ label, help }: { label: string; help: string }) {
    const [hovered, setHovered] = React.useState(false);

    return (
        <span
            className="inline-flex h-3.5 w-3.5 items-center justify-center rounded border cursor-help relative"
            style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--surface-0)',
                color: 'var(--text-muted)',
            }}
            tabIndex={0}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocus={() => setHovered(true)}
            onBlur={() => setHovered(false)}
            onClick={(event) => event.stopPropagation()}
            aria-label={`${label}. ${help}`}
        >
            <CircleHelp className="h-2.5 w-2.5" />
            <MouseTooltip visible={hovered} offset={{ x: 0, y: 28 }} className="left-1/2 -translate-x-1/2">
                <div
                    className="rounded px-2 py-1.5 text-xs leading-tight font-medium shadow-lg"
                    style={{
                        background: 'rgba(24, 24, 24, 0.98)',
                        color: 'var(--text-strong, #e0e0e0)',
                        border: '1px solid var(--accent, #baf72e)',
                        maxWidth: 260,
                        whiteSpace: 'normal',
                        textAlign: 'left',
                        boxShadow: '0 6px 32px 0 rgba(0,0,0,0.44), 0 1.5px 8px 0 rgba(0,0,0,0.28)',
                    }}
                >
                    {help}
                </div>
            </MouseTooltip>
        </span>
    );
}

type LabeledInputProps = {
    label: string;
    helpText?: string;
    disabled?: boolean;
    value: string | number;
    onChange: (value: string) => void;
};

export function LabeledInput({ label, helpText, disabled = false, value, onChange }: LabeledInputProps) {
    const [localValue, setLocalValue] = React.useState<string>(() => String(value));
    const [isFocused, setIsFocused] = React.useState(false);

    React.useEffect(() => {
        if (isFocused) return;
        setLocalValue(String(value));
    }, [value, isFocused]);

    return (
        <label className="space-y-1 block">
            <span className="ui-label font-medium inline-flex items-center gap-1.5">
                {label}
                {helpText && <FieldHelpTooltip label={label} help={helpText} />}
            </span>
            <input
                type="text"
                disabled={disabled}
                value={localValue}
                onChange={(event) => {
                    const next = event.target.value;
                    setLocalValue(next);
                    onChange(next);
                }}
                onFocus={() => setIsFocused(true)}
                onBlur={() => setIsFocused(false)}
                className={`ui-input w-full h-[36px] px-2.5 leading-tight text-sm ${disabled ? 'opacity-55 cursor-not-allowed' : ''}`}
            />
        </label>
    );
}

type LabeledTextFieldProps = {
    label: string;
    helpText?: string;
    disabled?: boolean;
    value: string;
    /** Greyed, read-only `key = value` lines shown above the editable block. */
    previewLines?: string[];
    /** Caption above the greyed preview. */
    previewLabel?: string;
    onChange: (value: string) => void;
};

/** Multi-line text: the format's free-form block, newlines preserved. */
export function LabeledTextField({ label, helpText, disabled = false, value, previewLines = [], previewLabel, onChange }: LabeledTextFieldProps) {
    const [localValue, setLocalValue] = React.useState<string>(() => String(value));
    const [isFocused, setIsFocused] = React.useState(false);

    React.useEffect(() => {
        if (isFocused) return;
        setLocalValue(String(value));
    }, [value, isFocused]);

    return (
        <label className="flex h-full min-h-0 flex-col gap-1">
            {previewLines.length > 0 && (
                <>
                    {previewLabel && <span className="ui-label font-medium">{previewLabel}</span>}
                    <div
                        className="ui-input w-full whitespace-pre-wrap px-2.5 py-2 font-mono text-xs leading-relaxed"
                        style={{ color: 'var(--text-muted)' }}
                    >
                        {previewLines.join('\n')}
                    </div>
                </>
            )}
            <span className="ui-label font-medium inline-flex items-center gap-1.5">
                {label}
                {helpText && <FieldHelpTooltip label={label} help={helpText} />}
            </span>
            <textarea
                disabled={disabled}
                value={localValue}
                rows={4}
                spellCheck={false}
                onChange={(event) => {
                    const next = event.target.value;
                    setLocalValue(next);
                    onChange(next);
                }}
                onFocus={() => setIsFocused(true)}
                onBlur={() => setIsFocused(false)}
                className={`ui-input w-full min-h-[140px] flex-1 px-2.5 py-2 leading-relaxed text-sm resize-y ${disabled ? 'opacity-55 cursor-not-allowed' : ''}`}
            />
        </label>
    );
}

// ─── LabeledNumberInput ───────────────────────────────────────────────────────

type LabeledNumberInputProps = {
    label: string;
    helpText?: string;
    tag?: string;
    color?: string;
    disabled?: boolean;
    value: number;
    step?: number;
    precision?: number;
    /** Lower bound, applied to typing, blur and the stepper carets. Defaults to 0. */
    min?: number;
    /** Upper bound, same treatment. Defaults to no cap. */
    max?: number;
    /** Native tooltip on the input itself, for callers that show the same help
     *  text as a `title` as well as through the ⓘ affordance. */
    title?: string;
    /** The unit the value is in, e.g. `mm`. Rendered **inside** the field rather
     *  than in the label, which is the Support Studio convention — so a label reads
     *  `Min Island Size`, not `Min Island Size (mm²)`. A `tag` chip claims the same
     *  right-hand space, so a field carries one or the other. The stepper's carets
     *  still announce the unit either way. */
    unit?: string;
    onChange: (value: number) => void;
};

export function LabeledNumberInput({ label, helpText, tag, color, disabled = false, value, step: propStep, precision, min: propMin, max: propMax, title, unit, onChange }: LabeledNumberInputProps) {
    const min = propMin ?? 0;
    const max = propMax ?? Number.POSITIVE_INFINITY;
    const clampToRange = React.useCallback((input: number) => Math.min(max, Math.max(min, input)), [min, max]);
    const safeValue = clampToRange(Number.isFinite(value) ? value : 0);
    const formatVal = React.useCallback((val: number) => {
        if (precision !== undefined) return val.toFixed(precision);
        return String(val);
    }, [precision]);

    const [localValue, setLocalValue] = React.useState<string>(() => formatVal(safeValue));
    const [isFocused, setIsFocused] = React.useState(false);
    const tone = resolveFieldTagTone(tag);
    const accent = (typeof color === 'string' && color.trim().length > 0)
        ? color.trim()
        : tone?.fallbackColor ?? null;
    // A tag chip and a unit want the same right-hand space, so a field shows one.
    const showUnit = Boolean(unit) && !tag;
    // The carets name the field for assistive tech, and the unit is part of the
    // name even though it is no longer part of the visible label.
    const spokenLabel = showUnit ? `${label} (${unit})` : label;

    React.useEffect(() => {
        if (isFocused) return;
        setLocalValue(formatVal(safeValue));
    }, [formatVal, isFocused, safeValue]);

    const commit = React.useCallback(() => {
        const trimmed = localValue.trim();
        if (trimmed === '') {
            setLocalValue(formatVal(value));
            return;
        }

        const next = Number(trimmed);
        if (!Number.isFinite(next)) {
            setLocalValue(formatVal(value));
            return;
        }

        const sanitized = clampToRange(next);
        onChange(sanitized);
        setLocalValue(formatVal(sanitized));
    }, [clampToRange, formatVal, localValue, onChange, value]);

    const nudge = React.useCallback((direction: 1 | -1) => {
        const fallback = safeValue;
        const parsed = Number(localValue.trim());
        const current = Number.isFinite(parsed) ? parsed : fallback;
        const activeStep = propStep ?? (Math.abs(current) < 1 ? 0.01 : 1);
        const decimals = precision ?? (activeStep < 1 ? 3 : 0);
        const next = clampToRange(Number((current + direction * activeStep).toFixed(decimals)));
        onChange(next);
        setLocalValue(formatVal(next));
    }, [clampToRange, formatVal, localValue, onChange, precision, propStep, safeValue]);

    return (
        <label className="space-y-1 block">
            <span className="ui-label font-medium inline-flex items-center gap-1.5">
                {label}
                {helpText && <FieldHelpTooltip label={label} help={helpText} />}
            </span>
            <div className="relative">
                <input
                    type="text"
                    disabled={disabled}
                    value={localValue}
                    title={title}
                    onChange={(event) => {
                        if (event.target.value.includes('-')) return;
                        setLocalValue(event.target.value);
                    }}
                    onFocus={() => setIsFocused(true)}
                    onBlur={() => {
                        setIsFocused(false);
                        commit();
                    }}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                            event.currentTarget.blur();
                        }
                        if (event.key === 'ArrowUp') {
                            event.preventDefault();
                            nudge(1);
                        }
                        if (event.key === 'ArrowDown') {
                            event.preventDefault();
                            nudge(-1);
                        }
                    }}
                    className={`ui-input w-full h-[36px] pl-2.5 ${tag ? 'pr-20' : showUnit ? 'pr-14' : 'pr-6'} leading-tight text-sm no-spinners disabled:pointer-events-none ${disabled ? 'opacity-55 cursor-not-allowed' : ''}`}
                    style={accent ? {
                        background: `color-mix(in srgb, ${accent} 7%, var(--surface-1))`,
                        borderColor: `color-mix(in srgb, ${accent} 24%, var(--border-subtle))`,
                    } : undefined}
                />

                <FieldTagChip tag={tag} color={color} />

                {/* The unit, inside the field and to the left of the carets — the
                    Support Studio convention, which is why the label is the name
                    alone. `pr-14` above is what it sits in. */}
                {showUnit && (
                    <span
                        className="pointer-events-none absolute inset-y-0 right-6 z-10 flex items-center text-[11px] font-semibold"
                        style={{ color: 'var(--text-muted)' }}
                    >
                        {unit}
                    </span>
                )}

                <div className="absolute inset-y-0 right-1 z-20 flex w-4 flex-col items-center justify-center gap-0.5">
                    <button
                        type="button"
                        className="inline-flex h-3 w-3 items-center justify-center rounded hover:bg-white/10 disabled:pointer-events-none"
                        onClick={() => nudge(1)}
                        disabled={disabled}
                        tabIndex={-1}
                        aria-label={`Increase ${spokenLabel}`}
                    >
                        <ChevronUp className="h-2.5 w-2.5" />
                    </button>
                    <button
                        type="button"
                        className="inline-flex h-3 w-3 items-center justify-center rounded hover:bg-white/10 disabled:pointer-events-none"
                        onClick={() => nudge(-1)}
                        disabled={disabled}
                        tabIndex={-1}
                        aria-label={`Decrease ${spokenLabel}`}
                    >
                        <ChevronDown className="h-2.5 w-2.5" />
                    </button>
                </div>
            </div>
        </label>
    );
}

// ─── LabeledTwoStageNumberInput ───────────────────────────────────────────────

type LabeledTwoStageNumberInputProps = {
    label: string;
    helpText?: string;
    disabled?: boolean;
    firstValue: number;
    secondValue: number;
    firstMin?: number;
    firstMax?: number;
    firstStep?: number;
    firstTag?: string;
    firstColor?: string;
    secondMin?: number;
    secondMax?: number;
    secondStep?: number;
    secondTag?: string;
    secondColor?: string;
    onFirstChange: (value: number) => void;
    onSecondChange: (value: number) => void;
};

export function LabeledTwoStageNumberInput({
    label,
    helpText,
    disabled = false,
    firstValue,
    secondValue,
    firstMin,
    firstMax,
    firstStep,
    firstTag,
    firstColor,
    secondMin,
    secondMax,
    secondStep,
    secondTag,
    secondColor,
    onFirstChange,
    onSecondChange,
}: LabeledTwoStageNumberInputProps) {
    const firstTone = resolveFieldTagTone(firstTag);
    const secondTone = resolveFieldTagTone(secondTag);
    const firstAccent = (typeof firstColor === 'string' && firstColor.trim().length > 0)
        ? firstColor.trim()
        : firstTone?.fallbackColor ?? null;
    const secondAccent = (typeof secondColor === 'string' && secondColor.trim().length > 0)
        ? secondColor.trim()
        : secondTone?.fallbackColor ?? null;

    return (
        <label className="space-y-1 block md:col-span-2">
            <span className="ui-label font-medium inline-flex items-center gap-1.5">
                {label}
                {helpText && <FieldHelpTooltip label={label} help={helpText} />}
            </span>
            <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-center">
                <div className="relative">
                    <NumberInput
                        value={Number.isFinite(firstValue) ? firstValue : 0}
                        onChange={(next) => onFirstChange(next)}
                        min={firstMin}
                        max={firstMax}
                        step={firstStep}
                        disabled={disabled}
                        showStepper
                        aria-label={`${label} stage 1`}
                        className={`ui-input w-full h-[36px] px-2.5 ${firstTag ? 'pr-24' : 'pr-2.5'} text-sm leading-tight`}
                        style={firstAccent ? {
                            background: `color-mix(in srgb, ${firstAccent} 7%, var(--surface-1))`,
                            borderColor: `color-mix(in srgb, ${firstAccent} 24%, var(--border-subtle))`,
                        } : undefined}
                    />
                    <FieldTagChip tag={firstTag} color={firstColor} compact />
                </div>
                <div className="text-sm px-1 font-semibold" style={{ color: 'var(--text-muted)' }}>{'>'}</div>
                <div className="relative">
                    <NumberInput
                        value={Number.isFinite(secondValue) ? secondValue : 0}
                        onChange={(next) => onSecondChange(next)}
                        min={secondMin}
                        max={secondMax}
                        step={secondStep}
                        disabled={disabled}
                        showStepper
                        aria-label={`${label} stage 2`}
                        className={`ui-input w-full h-[36px] px-2.5 ${secondTag ? 'pr-24' : 'pr-2.5'} text-sm leading-tight`}
                        style={secondAccent ? {
                            background: `color-mix(in srgb, ${secondAccent} 7%, var(--surface-1))`,
                            borderColor: `color-mix(in srgb, ${secondAccent} 24%, var(--border-subtle))`,
                        } : undefined}
                    />
                    <FieldTagChip tag={secondTag} color={secondColor} compact />
                </div>
            </div>
        </label>
    );
}

// ─── LabeledSelectInput ───────────────────────────────────────────────────────

/**
 * Amber wash for a field that no longer matches the official profile's default: the
 * border alone was easy to miss beside a row of identical outlines.
 */
export const MODIFIED_FIELD_STYLE: React.CSSProperties = {
    borderColor: 'color-mix(in srgb, #f59e0b, var(--border-subtle) 25%)',
    background: 'color-mix(in srgb, #f59e0b, var(--surface-0) 92%)',
};

/** The chip that marks which option is the preset's default. */
export function DefaultOptionChip() {
    return (
        <span
            className="rounded-full border px-1.5 py-[1px] text-[10px] leading-none"
            style={{
                borderColor: 'color-mix(in srgb, #f59e0b, var(--border-subtle) 45%)',
                color: 'color-mix(in srgb, #f59e0b, var(--text-strong) 22%)',
            }}
        >
            Default
        </span>
    );
}

type LabeledSelectInputProps = {
    label: string;
    value: PrinterOutputFormat;
    options: Array<{ value: PrinterOutputFormat; label: string }>;
    onChange: (value: PrinterOutputFormat) => void;
    disabled?: boolean;
    /** The option an official profile's preset declares; gets the Default chip. */
    defaultValue?: string;
    /** The value differs from that preset default. */
    highlight?: boolean;
};

export function LabeledSelectInput({
    label,
    value,
    options,
    onChange,
    disabled = false,
    defaultValue,
    highlight = false,
}: LabeledSelectInputProps) {
    const decorated = defaultValue === undefined
        ? options
        : options.map((option) => (
            option.value === defaultValue
                ? { ...option, rightContent: <DefaultOptionChip /> }
                : option
        ));

    return (
        <SelectDropdown
            label={label}
            value={value}
            onChange={(nextValue) => onChange(nextValue as PrinterOutputFormat)}
            disabled={disabled}
            options={decorated}
            className="space-y-1 block"
            labelClassName="font-medium"
            selectClassName={`w-full h-[36px] px-2.5 pr-10 leading-tight text-sm ${disabled ? 'opacity-55 cursor-not-allowed' : ''}`}
            selectStyle={disabled
                ? {
                    borderColor: 'var(--border-subtle)',
                    background: 'color-mix(in srgb, var(--surface-2), black 8%)',
                    color: 'var(--text-muted)',
                }
                : highlight ? MODIFIED_FIELD_STYLE : undefined}
        />
    );
}

// ─── LabeledToggleInput ───────────────────────────────────────────────────────

type LabeledToggleInputProps = {
    label: string;
    helpText?: string;
    checked: boolean;
    onChange: (value: boolean) => void;
    disabled?: boolean;
    /** The value differs from the official profile's preset default. */
    highlight?: boolean;
    /** Native tooltip on the switch itself, beside the ⓘ affordance. */
    title?: string;
};

export function LabeledToggleInput({ label, helpText, checked, onChange, disabled = false, title, highlight = false }: LabeledToggleInputProps) {
    return (
        <label className="space-y-1 block">
            <span className="ui-label font-medium inline-flex items-center gap-1.5">
                {label}
                {helpText && <FieldHelpTooltip label={label} help={helpText} />}
            </span>
            <button
                type="button"
                role="switch"
                aria-checked={checked}
                title={title}
                onClick={() => {
                    if (disabled) return;
                    onChange(!checked);
                }}
                disabled={disabled}
                className={`ui-input w-full h-[36px] px-2.5 leading-tight text-sm inline-flex items-center justify-between disabled:pointer-events-none ${disabled ? 'opacity-55 cursor-not-allowed' : ''}`}
                style={disabled
                    ? {
                        borderColor: 'var(--border-subtle)',
                        background: 'color-mix(in srgb, var(--surface-2), black 8%)',
                        color: 'var(--text-muted)',
                    }
                    : {
                        borderColor: highlight
                            ? 'color-mix(in srgb, #f59e0b, var(--border-subtle) 25%)'
                            : checked
                                ? 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 36%)'
                                : 'var(--border-subtle)',
                        background: checked
                            ? 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%)'
                            : 'var(--surface-1)',
                        color: checked ? 'var(--text-strong)' : 'var(--text-muted)',
                    }}
            >
                <span>{checked ? 'Enabled' : 'Disabled'}</span>
                <span
                    className="inline-flex h-5 w-9 rounded-full p-0.5 transition-colors"
                    style={disabled
                        ? { background: 'color-mix(in srgb, var(--surface-2), black 8%)' }
                        : { background: checked ? 'var(--accent-secondary)' : 'var(--surface-2)' }}
                >
                    <span
                        className={`h-4 w-4 rounded-full bg-white transition-transform ${checked ? 'translate-x-4' : 'translate-x-0'}`}
                    />
                </span>
            </button>
        </label>
    );
}

// ─── LabeledResinFamilySelect ─────────────────────────────────────────────────

type LabeledResinFamilySelectProps = {
    label: string;
    value: MaterialProfile['resinFamily'];
    options: Array<{ value: MaterialProfile['resinFamily']; label: string }>;
    onChange: (value: MaterialProfile['resinFamily']) => void;
};

export function LabeledResinFamilySelect({ label, value, options, onChange }: LabeledResinFamilySelectProps) {
    return (
        <SelectDropdown
            label={label}
            value={value}
            onChange={(nextValue) => onChange(nextValue as MaterialProfile['resinFamily'])}
            options={options}
            className="space-y-1 block"
            labelClassName="font-medium"
            selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
        />
    );
}

// ─── LabeledCurrencySelect ────────────────────────────────────────────────────

type LabeledCurrencySelectProps = {
    label: string;
    value: string;
    options: string[];
    onChange: (value: string) => void;
};

export function LabeledCurrencySelect({ label, value, options, onChange }: LabeledCurrencySelectProps) {
    return (
        <SelectDropdown
            label={label}
            value={value}
            onChange={(nextValue) => onChange(String(nextValue))}
            options={options.map((option) => ({ value: option, label: option }))}
            className="space-y-1 block"
            labelClassName="font-medium"
            selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
        />
    );
}

// ─── Material colour ─────────────────────────────────────────────────────────

/** Named swatches for the common resins; anything else is a Custom colour. */
export const MATERIAL_COLOR_PRESETS: Array<{ value: string; label: string }> = [
    { value: '#9ca3af', label: 'Grey' },
    { value: '#f8fafc', label: 'White' },
    { value: '#111827', label: 'Black' },
    { value: '#3b82f6', label: 'Blue' },
    { value: '#22c55e', label: 'Green' },
    { value: '#ef4444', label: 'Red' },
    { value: '#f59e0b', label: 'Amber' },
    { value: '#ec4899', label: 'Pink' },
    { value: '#a855f7', label: 'Purple' },
    { value: '#14b8a6', label: 'Teal' },
];

const CUSTOM_MATERIAL_COLOR = 'custom';

export function LabeledMaterialColorSelect({ value, onChange }: { value?: string; onChange: (color: string) => void }) {
    const preset = MATERIAL_COLOR_PRESETS.find((entry) => entry.value === value);
    // "Custom" is a mode, not a colour: picking it while a named swatch is current must
    // open the picker on that colour, which the hex alone cannot express.
    const [customMode, setCustomMode] = React.useState(false);
    React.useEffect(() => {
        if (!value) setCustomMode(false);
    }, [value]);
    const isCustom = customMode || (Boolean(value) && !preset);
    const selected = isCustom ? CUSTOM_MATERIAL_COLOR : preset?.value ?? '';
    // The native picker fires on every pixel while it is dragged. Writing that through
    // re-rendered this whole modal per event, which is the lag; the swatch previews
    // locally and commits once, when the picker closes (blur).
    const [previewColor, setPreviewColor] = React.useState(value ?? '#8a8f98');
    React.useEffect(() => {
        setPreviewColor(value ?? '#8a8f98');
    }, [value]);

    // Not a <label>: SelectDropdown renders its own, and nesting them is both invalid
    // and what left this control a different height from its neighbours.
    return (
        <div className="space-y-1 block">
            <span className="ui-label font-medium inline-flex items-center gap-1.5">Color</span>
            <div className="flex items-center gap-2">
                <SelectDropdown
                    className="min-w-0 flex-1"
                    selectedTextAlign="center"
                    value={selected}
                    options={[
                        { value: '', label: 'None' },
                        ...MATERIAL_COLOR_PRESETS.map((entry) => ({
                            value: entry.value,
                            label: entry.label,
                            icon: (
                                <span
                                    className="h-3.5 w-3.5 rounded-[4px]"
                                    style={{
                                        background: entry.value,
                                        boxShadow: 'inset 0 0 0 1px rgba(0, 0, 0, 0.35), 0 0 0 1px var(--border-subtle)',
                                    }}
                                />
                            ),
                        })),
                        {
                            value: CUSTOM_MATERIAL_COLOR,
                            label: 'Custom Color',
                            tone: 'accent',
                        },
                    ]}
                    onChange={(next) => {
                        if (next === CUSTOM_MATERIAL_COLOR) {
                            setCustomMode(true);
                            onChange(value ?? '#8a8f98');
                            return;
                        }
                        setCustomMode(false);
                        onChange(next);
                    }}
                />
                {selected === CUSTOM_MATERIAL_COLOR && (
                    <ColorSwatchInput
                        value={previewColor}
                        onChange={setPreviewColor}
                        onBlur={() => onChange(previewColor)}
                        // A touch shorter than the 36px field: a filled swatch reads as
                        // larger than an outline at the same height.
                        className="h-[30px] w-9 self-center"
                        ariaLabel="Custom material color"
                    />
                )}
            </div>
        </div>
    );
}

// ─── MaterialProfileIdentitySection ──────────────────────────────────────────

type MaterialProfileIdentitySectionProps = {
    draft: MaterialDraft;
    onChange: React.Dispatch<React.SetStateAction<MaterialDraft>>;
    /** All printers; omitted in contexts without a store. */
    printerProfiles?: Array<{ id: string; name: string }>;
    /** Printers whose material settings and output format match the owner. */
    shareablePrinterIds?: string[];
    ownerPrinterId?: string;
};

export function MaterialProfileIdentitySection({
    draft,
    onChange,
    printerProfiles,
    shareablePrinterIds,
    ownerPrinterId,
}: MaterialProfileIdentitySectionProps) {
    const [compatibleMachinesOpen, setCompatibleMachinesOpen] = React.useState(false);
    const compatibleIds = draft.compatiblePrinterProfileIds ?? [];
    const orderedPrinterProfiles = React.useMemo(() => (
        [...(printerProfiles ?? [])].sort((left, right) => (
            left.id === ownerPrinterId ? -1 : right.id === ownerPrinterId ? 1 : 0
        ))
    ), [ownerPrinterId, printerProfiles]);
    const isShareable = (printerId: string) => !shareablePrinterIds || shareablePrinterIds.includes(printerId);
    const shareableCompatibleIds = compatibleIds.filter(isShareable);
    const hasCompatiblePeer = orderedPrinterProfiles.some((printer) => printer.id !== ownerPrinterId && isShareable(printer.id));
    const canShare = Boolean(ownerPrinterId) && orderedPrinterProfiles.length > 0;
    return (
        <div className="rounded-xl border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
            <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Material Profile</div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                <LabeledInput
                    label="Manufacturer"
                    value={draft.brand}
                    onChange={(value) => onChange((prev) => ({ ...prev, brand: value }))}
                />
                <LabeledInput
                    label="Name"
                    value={draft.name}
                    onChange={(value) => onChange((prev) => ({ ...prev, name: value }))}
                />
            </div>
            <div className="mt-2 grid grid-cols-1 items-end gap-2 md:grid-cols-2">
                <LabeledMaterialColorSelect
                    value={draft.color}
                    onChange={(color) => onChange((prev) => ({ ...prev, color: color || undefined }))}
                />
                {canShare && (
                    <Tooltip
                        wrapperClassName="w-full"
                        content={hasCompatiblePeer ? undefined : (
                            <Trans>No other printer uses the same material settings and file format</Trans>
                        )}
                    >
                        <Button
                            type="button"
                            variant="secondary"
                            size="auto"
                            onClick={() => setCompatibleMachinesOpen(true)}
                            disabled={!hasCompatiblePeer}
                            className="!h-9 w-full !px-2.5 !py-0 text-sm inline-flex items-center justify-between gap-2 rounded-md disabled:opacity-45"
                            style={{ color: 'var(--text-strong)' }}
                        >
                            <span className="inline-flex items-center gap-1.5">
                                <Link2 className="w-3.5 h-3.5" />
                                <Trans>Compatible Machines</Trans>
                            </span>
                            <span style={{ color: 'var(--text-muted)' }}>{shareableCompatibleIds.length}</span>
                        </Button>
                    </Tooltip>
                )}
            </div>

            <div className="mt-2 grid grid-cols-2 gap-2">
                <LabeledResinFamilySelect
                    label="Resin Family"
                    value={draft.resinFamily}
                    options={RESIN_FAMILY_OPTIONS}
                    onChange={(value) => onChange((prev) => ({ ...prev, resinFamily: value }))}
                />
                <LabeledCurrencySelect
                    label="Currency"
                    value={draft.currencyCode || 'USD'}
                    options={CURRENCY_OPTIONS}
                    onChange={(value) => onChange((prev) => ({ ...prev, currencyCode: value }))}
                />
                <LabeledNumberInput
                    label="Bottle Price"
                    value={draft.bottlePrice}
                    onChange={(value) => onChange((prev) => ({ ...prev, bottlePrice: value }))}
                />
                <LabeledNumberInput
                    label="Bottle Capacity (ml)"
                    value={draft.bottleCapacityMl}
                    onChange={(value) => onChange((prev) => ({ ...prev, bottleCapacityMl: value }))}
                />
            </div>

            <StructuredDialogModal
                open={compatibleMachinesOpen}
                ariaLabel="Compatible Machines"
                title={<Trans>Compatible Machines</Trans>}
                subtitle={<Trans>Share this material profile with other printers</Trans>}
                icon={<Link2 className="h-4 w-4" />}
                iconTone="accent"
                zIndexClassName="z-[120]"
                maxWidthClassName="max-w-md"
                closeAriaLabel="Close compatible machines"
                onClose={() => setCompatibleMachinesOpen(false)}
                actions={<Button variant="secondary" onClick={() => setCompatibleMachinesOpen(false)}><Trans>Done</Trans></Button>}
            >
                <div className="space-y-1.5">
                    {orderedPrinterProfiles.map((printer) => {
                        const isOwner = printer.id === ownerPrinterId;
                        const blocked = !isShareable(printer.id);
                        const checked = isOwner || (!blocked && shareableCompatibleIds.includes(printer.id));
                        return (
                            <Tooltip key={printer.id} wrapperClassName="w-full" content={blocked ? (
                                <Trans>Different material settings or output format</Trans>
                            ) : undefined}>
                                <label
                                    className="flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-sm"
                                    style={{
                                        borderColor: 'var(--border-subtle)',
                                        background: 'var(--surface-1)',
                                        opacity: blocked ? 0.55 : 1,
                                    }}
                                >
                                    {isOwner ? (
                                        <Crown className="h-4 w-4 shrink-0" style={{ color: '#fbbf24' }} />
                                    ) : blocked ? (
                                        <AlertTriangle className="h-4 w-4 shrink-0" style={{ color: 'var(--danger)' }} />
                                    ) : (
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            style={{ accentColor: 'var(--accent)' }}
                                            onChange={() => {
                                                onChange((prev) => {
                                                    const next = new Set(prev.compatiblePrinterProfileIds ?? []);
                                                    if (next.has(printer.id)) next.delete(printer.id);
                                                    else next.add(printer.id);
                                                    return { ...prev, compatiblePrinterProfileIds: [...next] };
                                                });
                                            }}
                                        />
                                    )}
                                    <span className="flex-1">{printer.name}</span>
                                    {isOwner && <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Owner</span>}
                                    {blocked && <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}><Trans>Incompatible</Trans></span>}
                                </label>
                            </Tooltip>
                        );
                    })}
                </div>
            </StructuredDialogModal>
        </div>
    );
}

// ─── MaterialProfileFormSections ──────────────────────────────────────────────

type MaterialProfileFormSectionsProps = {
    draft: MaterialDraft;
    onChange: React.Dispatch<React.SetStateAction<MaterialDraft>>;
    printerProfiles?: Array<{ id: string; name: string }>;
    shareablePrinterIds?: string[];
    ownerPrinterId?: string;
};

export function MaterialProfileFormSections({ draft, onChange, printerProfiles, shareablePrinterIds, ownerPrinterId }: MaterialProfileFormSectionsProps) {
    return (
        <>
            <MaterialProfileIdentitySection
                draft={draft}
                onChange={onChange}
                printerProfiles={printerProfiles}
                shareablePrinterIds={shareablePrinterIds}
                ownerPrinterId={ownerPrinterId}
            />

            <div className="rounded-xl border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                <div className="ui-meta font-semibold uppercase tracking-wide mb-2">Print Settings</div>
                <div className="grid grid-cols-2 gap-2">
                    <LabeledNumberInput
                        label="Layer height (mm)"
                        value={draft.layerHeightMm}
                        onChange={(value) => onChange((prev) => ({ ...prev, layerHeightMm: value }))}
                    />
                    <LabeledNumberInput
                        label="Normal exposure (s)"
                        value={draft.normalExposureSec}
                        onChange={(value) => onChange((prev) => ({ ...prev, normalExposureSec: value }))}
                    />
                    <LabeledNumberInput
                        label="Bottom exposure (s)"
                        value={draft.bottomExposureSec}
                        onChange={(value) => onChange((prev) => ({ ...prev, bottomExposureSec: value }))}
                    />
                    <LabeledNumberInput
                        label="Bottom layers"
                        value={draft.bottomLayerCount}
                        onChange={(value) => onChange((prev) => ({ ...prev, bottomLayerCount: value }))}
                    />
                    <LabeledNumberInput
                        label="Lift distance (mm)"
                        value={draft.liftDistanceMm}
                        onChange={(value) => onChange((prev) => ({ ...prev, liftDistanceMm: value }))}
                    />
                    <LabeledNumberInput
                        label="Lift speed (mm/min)"
                        value={draft.liftSpeedMmMin}
                        onChange={(value) => onChange((prev) => ({ ...prev, liftSpeedMmMin: value }))}
                    />
                    <LabeledNumberInput
                        label="Retract speed (mm/min)"
                        value={draft.retractSpeedMmMin}
                        onChange={(value) => onChange((prev) => ({ ...prev, retractSpeedMmMin: value }))}
                    />
                </div>
            </div>

            <div className="rounded-xl border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
                <div className="ui-meta font-semibold uppercase tracking-wide mb-2">
                    Scale Compensation (% shrinkage)
                </div>
                <div className="grid grid-cols-3 gap-2">
                    <LabeledNumberInput
                        label="Scale X (%)"
                        value={draft.scaleCompensationPct.x}
                        onChange={(value) => onChange((prev) => ({
                            ...prev,
                            scaleCompensationPct: {
                                ...prev.scaleCompensationPct,
                                x: value,
                            },
                        }))}
                    />
                    <LabeledNumberInput
                        label="Scale Y (%)"
                        value={draft.scaleCompensationPct.y}
                        onChange={(value) => onChange((prev) => ({
                            ...prev,
                            scaleCompensationPct: {
                                ...prev.scaleCompensationPct,
                                y: value,
                            },
                        }))}
                    />
                    <LabeledNumberInput
                        label="Scale Z (%)"
                        value={draft.scaleCompensationPct.z}
                        onChange={(value) => onChange((prev) => ({
                            ...prev,
                            scaleCompensationPct: {
                                ...prev.scaleCompensationPct,
                                z: value,
                            },
                        }))}
                    />
                </div>
            </div>
        </>
    );
}

type MaterialAntiAliasingSectionProps = {
    draft: MaterialDraft;
    onChange: React.Dispatch<React.SetStateAction<MaterialDraft>>;
    lockActivationToggles?: boolean;
    printerDitherBitDepth?: number | null;
    /** Raw bit depth declared by the printer profile, before the 2..7 dither clamp. */
    printerPanelBitDepth?: number | null;
    isMultiTankPrinter?: boolean;
};

const AA_STRENGTH_PRESETS = [4, 8, 16, 32] as const;
const BLUR_WIDTH_PRESETS = [0, 1, 2, 4] as const;
const Z_BLUR_RADIUS_PRESETS = [1, 2, 3] as const;
const LOOK_BACK_PRESETS = [2, 4, 6, 8] as const;

const LUT_CURVES_STORAGE_KEY = 'dragonfruit.slicing.3daaSavedCurves';
const NEW_CURVE_EDITING_TARGET = '__new__';

function resolveMaterialAaSavedCurves(): SavedCurve[] {
    if (typeof window === 'undefined') return DEFAULT_SAVED_CURVES;
    try {
        const raw = window.sessionStorage.getItem(LUT_CURVES_STORAGE_KEY)
            ?? window.localStorage.getItem(LUT_CURVES_STORAGE_KEY);
        if (!raw) return DEFAULT_SAVED_CURVES;
        const parsed = JSON.parse(raw) as SavedCurve[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
        // Ignore malformed persisted LUT data and fall back to defaults.
    }
    return DEFAULT_SAVED_CURVES;
}

function parseAaLevelSteps(level: string | null | undefined): number {
    const trimmed = (level ?? '').trim().toLowerCase();
    const parsed = Number(trimmed.endsWith('x') ? trimmed.slice(0, -1) : trimmed);
    if (!Number.isFinite(parsed)) return 4;
    return Math.max(2, Math.min(64, Math.round(parsed)));
}

function formatAaLevel(steps: number): string {
    return `${Math.max(2, Math.min(64, Math.round(steps)))}x`;
}

function clampAaNumber(value: number, fallback: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, value));
}

function PresetButton({
    active,
    disabled = false,
    children,
    onClick,
}: {
    active: boolean;
    disabled?: boolean;
    children: React.ReactNode;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            disabled={disabled}
            className={`rounded border px-1.5 py-1 text-xs font-medium transition-colors ${disabled ? 'cursor-not-allowed opacity-45' : ''}`}
            style={disabled
                ? {
                    borderColor: 'var(--border-subtle)',
                    background: 'color-mix(in srgb, var(--surface-2), black 6%)',
                    color: 'var(--text-muted)',
                }
                : active
                    ? {
                        borderColor: 'color-mix(in srgb, var(--accent), var(--border-subtle) 42%)',
                        background: 'color-mix(in srgb, var(--accent), var(--surface-1) 88%)',
                        color: 'var(--text-strong)',
                    }
                    : {
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--surface-0)',
                        color: 'var(--text-muted)',
                    }}
            onClick={() => {
                if (disabled) return;
                onClick();
            }}
        >
            {children}
        </button>
    );
}

function AaHelpIcon({ label, text }: { label: string; text: string }) {
    return (
        <span className="normal-case tracking-normal">
            <FieldHelpTooltip label={label} help={text} />
        </span>
    );
}

function AaSelectDropdown({
    label,
    helpText,
    value,
    disabled = false,
    options,
    onChange,
}: {
    label: string;
    helpText?: string;
    value: string;
    disabled?: boolean;
    options: Array<{ value: string; label: string }>;
    onChange: (value: string) => void;
}) {
    return (
        <label className="space-y-1 block">
            {label && (
                <span className="ui-label font-medium inline-flex items-center gap-1.5">
                    {label}
                    {helpText && <AaHelpIcon label={label} text={helpText} />}
                </span>
            )}
            <SelectDropdown
                ariaLabel={label || 'Select option'}
                value={value}
                disabled={disabled}
                onChange={onChange}
                options={options}
                selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
            />
        </label>
    );
}

function AaCard({
    title,
    description,
    disabled = false,
    className = '',
    children,
}: {
    title: string;
    description: string;
    disabled?: boolean;
    className?: string;
    children: React.ReactNode;
}) {
    return (
        <div
            className={`rounded-xl border p-3 transition-opacity ${disabled ? 'opacity-55' : ''} ${className}`}
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
        >
            <div className="ui-meta font-semibold uppercase tracking-wide mb-2 flex items-center gap-1.5">
                {title}
                <AaHelpIcon label={title} text={description} />
            </div>
            <div className="space-y-2">{children}</div>
        </div>
    );
}

function AaInlineHelp({ children }: { children: React.ReactNode }) {
    return <p className="text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>{children}</p>;
}

const SUPPORT_HALO_REFERENCE_TIPS = [
    { label: '0.20 mm (Fine)', tipMm: 0.20 },
    { label: '0.40 mm (Med)', tipMm: 0.40 },
    { label: '0.60 mm (Heavy)', tipMm: 0.60 },
] as const;

function SupportHaloReferenceTable({ settings }: { settings: MaterialAntiAliasingSettings }) {
    const { pxX, pxY } = React.useMemo(() => {
        const storeState = getProfileStoreSnapshot();
        const printer = getActivePrinterProfile(storeState);
        if (!printer) {
            return { pxX: 0.019, pxY: 0.024 };
        }
        const resolvedX = printer.pixelSize?.x
            ? printer.pixelSize.x / 1000
            : (printer.buildVolumeMm?.width ?? 218.88) / Math.max(1, printer.display?.resolutionX ?? 11520);
        const resolvedY = printer.pixelSize?.y
            ? printer.pixelSize.y / 1000
            : (printer.buildVolumeMm?.depth ?? 122.88) / Math.max(1, printer.display?.resolutionY ?? 5120);
        return {
            pxX: Number.isFinite(resolvedX) && resolvedX > 0 ? resolvedX : 0.019,
            pxY: Number.isFinite(resolvedY) && resolvedY > 0 ? resolvedY : 0.024,
        };
    }, []);

    const rows = React.useMemo(
        () => SUPPORT_HALO_REFERENCE_TIPS.map((item) => ({
            ...item,
            metrics: computeSupportHaloReferenceRow(item.tipMm, settings, pxX, pxY),
        })),
        [settings, pxX, pxY],
    );

    const isFixedMode = settings.supportHaloAuto === false && Math.round(settings.supportHaloInverseScalePercent) === 0;

    return (
        <div
            className="rounded-lg border p-2 text-[11px] space-y-1.5"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
        >
            <div className="flex items-center justify-between gap-2">
                <span className="font-semibold" style={{ color: 'var(--text-strong)' }}>
                    Effective Halo by 2D Blob Ø ({isFixedMode ? 'Fixed Radius Mode' : `${settings.supportHaloAuto !== false ? 100 : Math.round(settings.supportHaloInverseScalePercent)}% Inverse Scaling`})
                </span>
                <span style={{ color: 'var(--text-muted)' }}>
                    Pitch {(pxX * 1000).toFixed(0)}×{(pxY * 1000).toFixed(0)} µm
                </span>
            </div>
            <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                    <thead>
                        <tr className="border-b" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
                            <th className="py-1 pr-2 font-medium">2D Blob Ø</th>
                            <th className="py-1 px-1.5 font-medium">Halo Radius</th>
                            <th className="py-1 px-1.5 font-medium">Total Ø</th>
                            <th className="py-1 px-1.5 font-medium">Pixels (X×Y)</th>
                            <th className="py-1 pl-1.5 font-medium text-right">Peak Dose</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map(({ label, metrics }) => (
                            <tr
                                key={label}
                                className="border-b last:border-b-0 tabular-nums"
                                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-strong)' }}
                            >
                                <td className="py-1 pr-2 font-medium">{label}</td>
                                {metrics.gatedOff ? (
                                    <td colSpan={4} className="py-1 px-1.5 italic" style={{ color: 'var(--text-muted)' }}>
                                        Gated Off (≥ {(settings.supportHaloAuto !== false ? 0.8 : settings.supportHaloMaxTipDiameterMm).toFixed(2)} mm)
                                    </td>
                                ) : (
                                    <>
                                        <td className="py-1 px-1.5">{metrics.haloRadiusMm.toFixed(2)} mm</td>
                                        <td className="py-1 px-1.5">{metrics.totalDiameterMm.toFixed(2)} mm</td>
                                        <td className="py-1 px-1.5">{metrics.pixelsX}×{metrics.pixelsY} px</td>
                                        <td className="py-1 pl-1.5 text-right">{metrics.peakIntensityPercent}% ({metrics.peakPwmU8})</td>
                                    </>
                                )}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function useSupportHaloExperimentEnabled(): boolean {
    return React.useSyncExternalStore(
        subscribeToExperiments,
        () => isExperimentEnabled('support-halo'),
        () => isExperimentEnabled('support-halo'),
    );
}

export function MaterialAntiAliasingSection({ draft, onChange, lockActivationToggles = false, printerDitherBitDepth = null, printerPanelBitDepth = null, isMultiTankPrinter = false }: MaterialAntiAliasingSectionProps) {
    const supportHaloExperimentEnabled = useSupportHaloExperimentEnabled();
    const settings = {
        ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
        ...(draft.antiAliasingSettings ?? {}),
    };
    const calculatedOffset = React.useMemo(() => {
        const storeState = getProfileStoreSnapshot();
        const printer = getActivePrinterProfile(storeState);
        if (!printer) return 0.05;
        const pxX = printer.pixelSize?.x ? printer.pixelSize.x / 1000 : (printer.buildVolumeMm?.width ?? 143) / (printer.display?.resolutionX ?? 2560);
        const pxY = printer.pixelSize?.y ? printer.pixelSize.y / 1000 : (printer.buildVolumeMm?.depth ?? 89) / (printer.display?.resolutionY ?? 1620);
        return calculateTipOffset(settings, draft.layerHeightMm ?? 0.05, pxX, pxY);
    }, [settings, draft.layerHeightMm]);
    const customSettingsEnabled = settings.enableCustomSettings === true || settings.enableOverride === true;
    const overrideEnabled = settings.enableOverride === true;
    const aaEnabled = customSettingsEnabled && settings.mode !== 'Off';
    const is3daa = customSettingsEnabled && settings.mode === '3DAA';
    const sampleSteps = parseAaLevelSteps(settings.level);
    const customStrengthEnabled = aaEnabled && settings.useCustomLevel;
    const customXyBlurEnabled = aaEnabled && settings.useCustomBlurBrushRadius;
    const gaussianXyEnabled = customXyBlurEnabled && settings.blurBrushKernel === 'gaussian' && settings.blurBrushRadiusPx > 0;
    const duplicateZEnabled = is3daa && sampleSteps >= 16;
    const customZBlurEnabled = is3daa && settings.useCustomZBlurRadius;
    const gaussianZEnabled = customZBlurEnabled && settings.zBlurKernel === 'gaussian' && settings.zBlurRadiusLayers > 0;
    // `printerDitherBitDepth` is already narrowed by the callers to the 2..7 range
    // dithering can actually target, so a non-null value means "this panel cannot
    // emit every 8-bit grey level" and dithering is mandatory.
    const knownPrinterBitDepth = (Number.isFinite(printerDitherBitDepth)
        && printerDitherBitDepth != null
        && printerDitherBitDepth >= 2
        && printerDitherBitDepth <= 7)
        ? Math.round(printerDitherBitDepth as number)
        : null;
    const printerForcesDitherOn = knownPrinterBitDepth != null;
    // An 8-bit (or deeper) panel emits the whole 8-bit ramp already, so dithering
    // could only quantize the layer below the hardware's own resolution.
    const panelBitDepth = (Number.isFinite(printerPanelBitDepth)
        && printerPanelBitDepth != null
        && printerPanelBitDepth > 0)
        ? Math.round(printerPanelBitDepth as number)
        : null;
    const printerForcesDitherOff = panelBitDepth != null && panelBitDepth >= 8;
    const ditherLockedByPrinter = printerForcesDitherOn || printerForcesDitherOff;
    const effectiveDitherEnabled = printerForcesDitherOn
        ? true
        : printerForcesDitherOff
            ? false
            : settings.ditherEnabled;
    const [savedCurves, setSavedCurves] = React.useState<SavedCurve[]>(() => resolveMaterialAaSavedCurves());
    const [editingTarget, setEditingTarget] = React.useState<string | null>(null);

    const updateAaSettings = React.useCallback((patch: Partial<MaterialAntiAliasingSettings>) => {
        onChange((prev) => ({
            ...prev,
            antiAliasingSettings: {
                ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
                ...(prev.antiAliasingSettings ?? {}),
                ...patch,
            },
        }));
    }, [onChange]);

    React.useEffect(() => {
        if (savedCurves.length === 0) {
            const fallback = { ...DEFAULT_SAVED_CURVES[0], id: crypto.randomUUID(), points: [...DEFAULT_CUSTOM_CURVE] };
            setSavedCurves([fallback]);
            updateAaSettings({ selectedLutCurveId: fallback.id });
            return;
        }

        if (!savedCurves.some((curve) => curve.id === settings.selectedLutCurveId)) {
            updateAaSettings({ selectedLutCurveId: savedCurves[0].id });
        }

        if (
            editingTarget
            && editingTarget !== NEW_CURVE_EDITING_TARGET
            && !savedCurves.some((curve) => curve.id === editingTarget)
        ) {
            setEditingTarget(null);
        }
    }, [editingTarget, savedCurves, settings.selectedLutCurveId, updateAaSettings]);

    React.useEffect(() => {
        if (typeof window === 'undefined') return;
        const serialized = JSON.stringify(savedCurves);
        window.localStorage.setItem(LUT_CURVES_STORAGE_KEY, serialized);
        window.sessionStorage.setItem(LUT_CURVES_STORAGE_KEY, serialized);
    }, [savedCurves]);

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <AaCard
                title="Anti-Aliasing Settings"
                description="Custom settings can be saved on the material without forcing the slicer to use them. Override AA Settings applies those saved settings instead of Auto AA."
            >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                        type="button"
                        role="switch"
                        aria-checked={customSettingsEnabled}
                        disabled={lockActivationToggles}
                        onClick={() => {
                            if (lockActivationToggles) return;
                            const next = !customSettingsEnabled;
                            updateAaSettings({
                                enableCustomSettings: next,
                                enableOverride: next ? overrideEnabled : false,
                                ditherEnabled: next ? effectiveDitherEnabled : settings.ditherEnabled,
                            });
                        }}
                        className="ui-input w-full h-[36px] px-2.5 leading-tight text-sm inline-flex items-center justify-between disabled:cursor-not-allowed disabled:opacity-45"
                        style={{
                            borderColor: lockActivationToggles
                                ? 'var(--border-subtle)'
                                : customSettingsEnabled
                                    ? 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 36%)'
                                    : 'var(--border-subtle)',
                            background: lockActivationToggles
                                ? 'var(--surface-2)'
                                : customSettingsEnabled
                                    ? 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%)'
                                    : 'var(--surface-1)',
                            color: lockActivationToggles
                                ? 'var(--text-muted)'
                                : customSettingsEnabled ? 'var(--text-strong)' : 'var(--text-muted)',
                            opacity: lockActivationToggles ? 0.72 : 1,
                        }}
                    >
                        <span className="font-medium">Custom Settings</span>
                        <span
                            className="inline-flex h-5 w-9 rounded-full p-0.5 transition-colors"
                            style={{ background: lockActivationToggles ? 'var(--surface-3)' : customSettingsEnabled ? 'var(--accent-secondary)' : 'var(--surface-2)' }}
                        >
                            <span
                                className={`h-4 w-4 rounded-full bg-white transition-transform ${customSettingsEnabled ? 'translate-x-4' : 'translate-x-0'}`}
                                style={{ background: lockActivationToggles ? 'var(--text-muted)' : 'white' }}
                            />
                        </span>
                    </button>
                    <button
                        type="button"
                        role="switch"
                        aria-checked={overrideEnabled}
                        disabled={!customSettingsEnabled || lockActivationToggles}
                        onClick={() => {
                            if (lockActivationToggles) return;
                            updateAaSettings({ enableOverride: !overrideEnabled });
                        }}
                        className="ui-input w-full h-[36px] px-2.5 leading-tight text-sm inline-flex items-center justify-between disabled:cursor-not-allowed disabled:opacity-45"
                        style={{
                            borderColor: lockActivationToggles
                                ? 'var(--border-subtle)'
                                : overrideEnabled
                                    ? 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 36%)'
                                    : 'var(--border-subtle)',
                            background: lockActivationToggles
                                ? 'var(--surface-2)'
                                : overrideEnabled
                                    ? 'color-mix(in srgb, var(--accent-secondary), var(--surface-1) 90%)'
                                    : 'var(--surface-1)',
                            color: lockActivationToggles
                                ? 'var(--text-muted)'
                                : overrideEnabled ? 'var(--text-strong)' : 'var(--text-muted)',
                            opacity: lockActivationToggles ? 0.72 : 1,
                        }}
                    >
                        <span className="font-medium">Override Auto</span>
                        <span
                            className="inline-flex h-5 w-9 rounded-full p-0.5 transition-colors"
                            style={{ background: lockActivationToggles ? 'var(--surface-3)' : overrideEnabled ? 'var(--accent-secondary)' : 'var(--surface-2)' }}
                        >
                            <span
                                className={`h-4 w-4 rounded-full bg-white transition-transform ${overrideEnabled ? 'translate-x-4' : 'translate-x-0'}`}
                                style={{ background: lockActivationToggles ? 'var(--text-muted)' : 'white' }}
                            />
                        </span>
                    </button>
                </div>
            </AaCard>

            <AaCard
                disabled={!customSettingsEnabled}
                title="Anti-Aliasing Type"
                description="Off disables grayscale AA. 2D Blur smooths XY edges. 3D AA adds Z perturbation sampling through the layer height for smoother vertical transitions."
            >
                <AaSelectDropdown
                    label=""
                    value={settings.mode}
                    disabled={!customSettingsEnabled}
                    helpText="Off keeps exported pixels binary. 2D Blur applies XY grayscale edge smoothing. 3D AA samples through Z for smoother vertical transitions."
                    onChange={(value) => updateAaSettings({ mode: value as MaterialAntiAliasingSettings['mode'] })}
                    options={[
                        { value: 'Off', label: 'Off' },
                        { value: 'Blur', label: '2D Blur' },
                        { value: '3DAA', label: '3D AA' },
                    ]}
                />
            </AaCard>

            {!customSettingsEnabled && (
                <div
                    className="md:col-span-2 rounded-xl border px-3 py-2 text-xs"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                >
                    Auto AA is active for this material. Enable Custom Settings to store material-specific AA tuning without applying it yet.
                </div>
            )}
            {customSettingsEnabled && !overrideEnabled && (
                <div
                    className="md:col-span-2 rounded-xl border px-3 py-2 text-xs"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                >
                    Custom AA settings are saved on this material, but Auto AA is still used until Override AA Settings is enabled.
                </div>
            )}
            {customSettingsEnabled && settings.mode === 'Off' && (
                <div
                    className="md:col-span-2 rounded-xl border px-3 py-2 text-xs"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-muted)' }}
                >
                    These custom settings turn anti-aliasing off. Choose 2D Blur or 3D AA to tune smoothing.
                </div>
            )}
            {customSettingsEnabled && settings.mode !== 'Off' && (
                <>
                    <AaCard
                        title={is3daa ? '3D AA Sample Count' : 'Sample Count'}
                        description={is3daa
                            ? 'Controls the total 3D AA perturbation samples. Higher values can smooth shallow slopes and thin layers, but increase raster time.'
                            : 'Controls XY supersampling strength. Higher values create smoother edges and curves, but take longer to rasterize.'}
                    >
                        <AaSelectDropdown
                            label="Preset"
                            value={settings.useCustomLevel ? 'custom' : settings.level}
                            helpText="Choose a common AA sample count. Higher values are smoother and slower."
                            onChange={(value) => {
                                if (value === 'custom') {
                                    updateAaSettings({ useCustomLevel: true });
                                    return;
                                }
                                updateAaSettings({ level: value, useCustomLevel: false });
                            }}
                            options={[
                                ...AA_STRENGTH_PRESETS.map((steps) => ({ value: formatAaLevel(steps), label: formatAaLevel(steps) })),
                                { value: 'custom', label: 'Custom' },
                            ]}
                        />
                        {customStrengthEnabled && (
                            <LabeledNumberInput
                                label="Custom AA strength"
                                helpText="Custom sample count, expressed as N x. Keep this near the preset range unless you are validating a specific material and printer combination."
                                value={sampleSteps}
                                onChange={(value) => updateAaSettings({ level: formatAaLevel(value), useCustomLevel: true })}
                            />
                        )}
                    </AaCard>

                    <AaCard
                        title={is3daa ? 'XY Blur' : 'Edge Blur'}
                        description={is3daa
                            ? 'Applies a post-AA XY blur to soften pixel stair-stepping after 3D AA sampling. Set 0 px with Custom to disable blur.'
                            : 'Applies a grayscale edge blur after rasterization. Wider blur softens edges more, but can reduce fine detail.'}
                    >
                        <AaSelectDropdown
                            label="Width"
                            value={settings.useCustomBlurBrushRadius ? 'custom' : String(settings.blurBrushRadiusPx)}
                            helpText="Choose how many pixels the XY grayscale blur spreads from the source edge."
                            onChange={(value) => {
                                if (value === 'custom') {
                                    updateAaSettings({ useCustomBlurBrushRadius: true });
                                    return;
                                }
                                updateAaSettings({ blurBrushRadiusPx: Number(value), useCustomBlurBrushRadius: false });
                            }}
                            options={[
                                ...BLUR_WIDTH_PRESETS.map((radius) => ({ value: String(radius), label: radius === 0 ? '0px (Off)' : `${radius}px` })),
                                { value: 'custom', label: 'Custom' },
                            ]}
                        />
                        {customXyBlurEnabled && (
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                <LabeledNumberInput
                                    label="Radius (px)"
                                    helpText="Blur radius in pixels. 0 disables the XY blur pass; larger values spread grayscale farther from the original edge."
                                    value={settings.blurBrushRadiusPx}
                                    onChange={(value) => updateAaSettings({ blurBrushRadiusPx: Math.round(clampAaNumber(value, 1, 0, 64)), useCustomBlurBrushRadius: true })}
                                />
                                <AaSelectDropdown
                                    label="Kernel"
                                    value={settings.blurBrushKernel}
                                    helpText="Box is a hard average. Gaussian weights the center more heavily and usually gives a smoother resin-friendly falloff."
                                    onChange={(value) => updateAaSettings({ blurBrushKernel: value === 'box' ? 'box' : 'gaussian' })}
                                    options={[{ value: 'box', label: 'Box' }, { value: 'gaussian', label: 'Gaussian' }]}
                                />
                                {gaussianXyEnabled && (
                                    <>
                                        <LabeledNumberInput
                                            label="Sigma X"
                                            helpText="Horizontal Gaussian falloff. Larger values spread the grayscale gradient farther in X."
                                            value={settings.blurBrushSigmaX}
                                            onChange={(value) => updateAaSettings({ blurBrushSigmaX: clampAaNumber(value, 0.5, 0.05, 16) })}
                                        />
                                        <LabeledNumberInput
                                            label="Sigma Y"
                                            helpText="Vertical Gaussian falloff. Larger values spread the grayscale gradient farther in Y."
                                            value={settings.blurBrushSigmaY}
                                            onChange={(value) => updateAaSettings({ blurBrushSigmaY: clampAaNumber(value, 0.5, 0.05, 16) })}
                                        />
                                    </>
                                )}
                            </div>
                        )}
                    </AaCard>

                    {is3daa && (
                        <>
                            <AaCard
                                title="3D AA Sampling"
                                description="Controls how 3D AA distributes Z samples inside each layer."
                            >
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                    <AaSelectDropdown
                                        label="Pattern"
                                        value={settings.zaaPattern}
                                        helpText="Uniform uses centered spacing, Halton uses a low-discrepancy sequence, and Base2 uses a van der Corput sequence."
                                        onChange={(value) => updateAaSettings({ zaaPattern: value as MaterialAntiAliasingSettings['zaaPattern'] })}
                                        options={[
                                            { value: 'uniform', label: 'Uniform' },
                                            { value: 'halton', label: 'Halton' },
                                            { value: 'base2', label: 'Base2' },
                                        ]}
                                    />
                                    <LabeledToggleInput
                                        label="Duplicate Terminal Z"
                                        helpText="Available at 16x and above. Pairs half of the Y perturbations at the same Z height to reduce triangle lookups for high sample counts."
                                        checked={settings.zaaDuplicateZ}
                                        disabled={!duplicateZEnabled}
                                        onChange={(value) => updateAaSettings({ zaaDuplicateZ: value })}
                                    />
                                </div>
                            </AaCard>

                            <AaCard
                                title="3D AA Z Blur"
                                description="Applies grayscale blur across neighboring layers after 3D AA sampling. The radius is symmetric: 2 layers means 2 look-behind layers, the current layer, and 2 look-ahead layers are included."
                            >
                                <AaSelectDropdown
                                    label="Radius"
                                    value={settings.useCustomZBlurRadius ? 'custom' : String(settings.zBlurRadiusLayers)}
                                    helpText="Choose the symmetric Z blur radius. For example, 2 layers uses 2 previous layers, the current layer, and 2 future layers."
                                    onChange={(value) => {
                                        if (value === 'custom') {
                                            updateAaSettings({ useCustomZBlurRadius: true });
                                            return;
                                        }
                                        updateAaSettings({ zBlurRadiusLayers: Number(value), useCustomZBlurRadius: false });
                                    }}
                                    options={[
                                        { value: '0', label: 'Off' },
                                        ...Z_BLUR_RADIUS_PRESETS.map((layers) => ({ value: String(layers), label: `${layers} layers` })),
                                        { value: 'custom', label: 'Custom' },
                                    ]}
                                />
                                {customZBlurEnabled && (
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                        <LabeledNumberInput
                                            label="Custom radius"
                                            helpText="Number of look-behind and look-ahead layers used for Z blur. 0 disables the Z blur pass."
                                            value={settings.zBlurRadiusLayers}
                                            onChange={(value) => updateAaSettings({ zBlurRadiusLayers: Math.round(clampAaNumber(value, 0, 0, 8)), useCustomZBlurRadius: true })}
                                        />
                                        <AaSelectDropdown
                                            label="Kernel"
                                            value={settings.zBlurKernel}
                                            helpText="Box averages layers evenly. Gaussian weights nearby layers more strongly."
                                            onChange={(value) => updateAaSettings({ zBlurKernel: value === 'gaussian' ? 'gaussian' : 'box' })}
                                            options={[{ value: 'box', label: 'Box' }, { value: 'gaussian', label: 'Gaussian' }]}
                                        />
                                        {gaussianZEnabled && (
                                            <LabeledNumberInput
                                                label="Sigma"
                                                helpText="Gaussian falloff for Z blur. Larger values spread grayscale across more of the selected layer window."
                                                value={settings.zBlurSigma}
                                                onChange={(value) => updateAaSettings({ zBlurSigma: clampAaNumber(value, 0.5, 0.05, 16) })}
                                            />
                                        )}
                                    </div>
                                )}
                            </AaCard>
                        </>
                    )}

                    <AaCard
                        title="Grayscale Mapping"
                        description="LUT Curve is the recommended grayscale path. Minimum Grey remains available for threshold-style resin tuning."
                    >
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <AaSelectDropdown
                                label="Source"
                                value={settings.blurGraySourceMode}
                                helpText="LUT Curve is the recommended grayscale path. Minimum Grey uses a threshold-style lower bound."
                                onChange={(value) => updateAaSettings({ blurGraySourceMode: value === 'minimum' ? 'minimum' : 'lut' })}
                                options={[{ value: 'lut', label: 'LUT Curve' }, { value: 'minimum', label: 'Minimum Grey' }]}
                            />
                            {settings.blurGraySourceMode === 'lut' ? (
                                <>
                                    <AaSelectDropdown
                                        label="Curve"
                                        value={settings.zBlendResinType}
                                        helpText="Opaque uses a stronger curve for standard resins. Clear uses a gentler curve for translucent materials. Custom lets you pick or edit a saved LUT curve."
                                        onChange={(value) => updateAaSettings({
                                            zBlendResinType: value === 'clear' || value === 'custom' ? value : 'opaque',
                                        })}
                                        options={[
                                            { value: 'opaque', label: 'Opaque' },
                                            { value: 'clear', label: 'Clear' },
                                            { value: 'custom', label: 'Custom' },
                                        ]}
                                    />
                                    {settings.zBlendResinType === 'custom' && (
                                        <div className="md:col-span-2">
                                            <LutCurveSelector
                                                variant="settings"
                                                savedCurves={savedCurves}
                                                selectedCurveId={settings.selectedLutCurveId}
                                                onSelectCurve={(id) => updateAaSettings({ selectedLutCurveId: id })}
                                                onOpenEditor={(id) => setEditingTarget(id ?? NEW_CURVE_EDITING_TARGET)}
                                            />
                                        </div>
                                    )}
                                    <LutCurveEditorModal
                                        isOpen={editingTarget !== null}
                                        savedCurves={savedCurves}
                                        selectedCurveId={settings.selectedLutCurveId}
                                        onSelectCurve={(id) => {
                                            updateAaSettings({ selectedLutCurveId: id });
                                            setEditingTarget(id);
                                        }}
                                        onImportCurve={(curve) => {
                                            const importedId = curve.id.trim() || crypto.randomUUID();
                                            const normalizedName = curve.name.trim() || 'Imported Curve';
                                            setSavedCurves((prev) => {
                                                const lowerNames = new Set(prev.map((entry) => entry.name.trim().toLowerCase()));
                                                let finalName = normalizedName;
                                                let suffix = 2;
                                                while (lowerNames.has(finalName.trim().toLowerCase())) {
                                                    finalName = `${normalizedName} (${suffix})`;
                                                    suffix += 1;
                                                }
                                                return [...prev, { ...curve, id: importedId, name: finalName }];
                                            });
                                            updateAaSettings({ selectedLutCurveId: importedId });
                                            setEditingTarget(importedId);
                                        }}
                                        editingCurve={
                                            editingTarget === null || editingTarget === NEW_CURVE_EDITING_TARGET
                                                ? null
                                                : (savedCurves.find((curve) => curve.id === editingTarget) ?? null)
                                        }
                                        onSave={(curve) => {
                                            setSavedCurves((prev) => (
                                                prev.some((entry) => entry.id === curve.id)
                                                    ? prev.map((entry) => entry.id === curve.id ? curve : entry)
                                                    : [...prev, curve]
                                            ));
                                            updateAaSettings({ selectedLutCurveId: curve.id });
                                            setEditingTarget(null);
                                        }}
                                        onDelete={(id) => {
                                            const next = savedCurves.filter((curve) => curve.id !== id);
                                            const fallback = next.length > 0
                                                ? next
                                                : [{ ...DEFAULT_SAVED_CURVES[0], id: crypto.randomUUID(), points: [...DEFAULT_CUSTOM_CURVE] }];
                                            const nextSelectedId = settings.selectedLutCurveId === id
                                                ? fallback[0].id
                                                : (fallback.some((curve) => curve.id === settings.selectedLutCurveId)
                                                    ? settings.selectedLutCurveId
                                                    : fallback[0].id);
                                            setSavedCurves(fallback);
                                            updateAaSettings({ selectedLutCurveId: nextSelectedId });
                                            setEditingTarget(nextSelectedId);
                                        }}
                                        onClose={() => setEditingTarget(null)}
                                    />
                                </>
                            ) : (
                                <LabeledNumberInput
                                    label="Minimum Grey Level"
                                    helpText="Minimum pixel intensity used by AA gradients. Higher values make faint grayscale pixels cure more strongly."
                                    value={draft.minimumAaAlphaPercent}
                                    onChange={(value) => onChange((prev) => ({ ...prev, minimumAaAlphaPercent: Math.max(0, Math.min(100, value)) }))}
                                />
                            )}
                        </div>
                    </AaCard>

                    <AaCard
                        title="Grayscale Dithering"
                        description="Floyd-Steinberg energy-based dithering maps intermediate gray values to high-frequency spatial patterns, preventing color banding on gradient slopes."
                    >
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 items-end">
                            <LabeledToggleInput
                                label="Enable Dithering"
                                helpText={printerForcesDitherOn
                                    ? `Automatically enabled for this printer because its LCD is ${knownPrinterBitDepth}-bit. Dithering bit depth is derived from the active printer profile.`
                                    : printerForcesDitherOff
                                        ? `Automatically disabled because this printer's LCD is ${panelBitDepth}-bit and can already emit every grayscale level. Dithering would quantize layers below the panel's own resolution.`
                                        : 'Enable energy-based dithering to eliminate banding on shallow slopes. Dithering bit depth is derived from the active printer profile.'}
                                checked={effectiveDitherEnabled}
                                disabled={ditherLockedByPrinter}
                                onChange={(value) => {
                                    if (ditherLockedByPrinter) return;
                                    updateAaSettings({ ditherEnabled: value });
                                }}
                            />
                            {effectiveDitherEnabled && (
                                <LabeledNumberInput
                                    label="Device Gamma"
                                    helpText={knownPrinterBitDepth != null
                                        ? `Gamma value of the printer LCD panel. Corrects dithering intensity to match physical light projection. Bit depth is taken from the active printer profile (${knownPrinterBitDepth}-bit).`
                                        : 'Gamma value of the printer LCD panel. Corrects dithering intensity to match physical light projection. Bit depth is taken from the active printer profile.'}
                                    value={settings.ditherDeviceGamma}
                                    onChange={(value) => updateAaSettings({ ditherDeviceGamma: clampAaNumber(value, 3.0, 0.5, 4.0) })}
                                />
                            )}
                        </div>
                    </AaCard>

                </>
            )}
            <AaCard
                className="md:col-span-2"
                title="Support Adjustments"
                description="Controls support AA, penetration offsets, and 3DAA sliced contact size."
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2 items-end">
                    <LabeledToggleInput
                        label="Apply AA to Support Geometry"
                        helpText="Disabled keeps supports crisp and binary. Enabled allows anti-aliased support edges too."
                        checked={settings.aaOnSupports}
                        onChange={(value) => updateAaSettings({ aaOnSupports: value })}
                    />
                    <LabeledNumberInput
                        label="3DAA tip shrink (%)"
                        helpText="Reduces contact footprints only in 3DAA sliced output. Viewport supports and mesh exports keep their original dimensions."
                        step={1}
                        precision={0}
                        value={settings.supportTipShrinkPercent}
                        onChange={(value) => updateAaSettings({ supportTipShrinkPercent: Math.round(clampAaNumber(value, 10, 0, 90)) })}
                    />
                    <AaSelectDropdown
                        label="Tip Compensation Offset Mode"
                        value={overrideEnabled ? settings.tipOffsetMode : 'auto'}
                        disabled={!overrideEnabled}
                        helpText="Automatic derives penetration offset from Z blur radius and layer height. Enable Override Auto to change the mode."
                        onChange={(value) => {
                            const nextMode = value as 'disabled' | 'auto' | 'manual';
                            if (nextMode === 'manual' && settings.tipOffsetMode === 'auto') {
                                updateAaSettings({ tipOffsetMode: 'manual', tipOffsetMm: calculatedOffset });
                            } else {
                                updateAaSettings({ tipOffsetMode: nextMode });
                            }
                        }}
                        options={[
                            { value: 'disabled', label: 'Disabled' },
                            { value: 'auto', label: 'Automatic' },
                            { value: 'manual', label: 'Manual' },
                        ]}
                    />
                    {overrideEnabled && settings.tipOffsetMode === 'manual' && (
                        <LabeledNumberInput
                            label="Compensation Distance (mm)"
                            helpText="Penetration depth of support tips into the model to compensate for grayscale AA curing softness."
                            precision={3}
                            step={0.001}
                            value={settings.tipOffsetMm}
                            onChange={(val) => updateAaSettings({ tipOffsetMm: val })}
                        />
                    )}
                    {(!overrideEnabled || settings.tipOffsetMode !== 'disabled') && (
                        <LabeledToggleInput
                            label="Display Offset in Viewport"
                            helpText="Show calculated penetration distance indicator on support tips in 3D viewport."
                            checked={settings.tipOffsetDisplayInUi}
                            onChange={(value) => updateAaSettings({ tipOffsetDisplayInUi: value })}
                        />
                    )}
                    {supportHaloExperimentEnabled && (
                        <>
                            <LabeledToggleInput
                                label="Support Contact Halo"
                                helpText="Generates an outward radial sub-threshold exposure collar around support contacts in Void space to reinforce tips against peel forces without changing model boundaries."
                                checked={settings.supportHaloEnabled}
                                onChange={(value) => {
                                    if (value && settings.supportHaloAuto !== false) {
                                        updateAaSettings({ supportHaloEnabled: true, supportHaloAuto: true, ...getAutoSupportHaloResetPatch() });
                                    } else {
                                        updateAaSettings({ supportHaloEnabled: value });
                                    }
                                }}
                            />
                            {settings.supportHaloEnabled && (
                                <>
                                    <LabeledToggleInput
                                        label="Automatic Halo Settings"
                                        helpText="Automatically applies the calibrated Donut anti-dilation moat profile, 0.15 mm reference radius @ 0.40mm tip, 100% inverse blob-size scaling, 25% peak intensity, and 0.80 mm tip cutoff. Toggling resets halo parameters to defaults."
                                        checked={settings.supportHaloAuto !== false}
                                        onChange={(value) => updateAaSettings({ supportHaloAuto: value, ...getAutoSupportHaloResetPatch() })}
                                    />
                                    <LabeledNumberInput
                                        label="Halo Radius @ 0.40mm Tip (mm)"
                                        helpText="Reference outward radial collar width in millimeters around a 0.40 mm 2D support blob (0.02 to 0.50 mm)."
                                        disabled={settings.supportHaloAuto !== false}
                                        step={0.01}
                                        precision={2}
                                        value={settings.supportHaloRadiusMm}
                                        onChange={(value) => updateAaSettings({ supportHaloRadiusMm: Number(clampAaNumber(value, 0.15, 0.02, 0.50).toFixed(2)) })}
                                    />
                                    <LabeledNumberInput
                                        label="Inverse Blob-Size Scaling (%)"
                                        helpText="100% = inverse blob-size scaling (0.20mm -> 0.20mm, 0.40mm -> 0.15mm, 0.60mm -> 0.08mm); 0% = fixed radius across all gated tips."
                                        disabled={settings.supportHaloAuto !== false || settings.supportHaloScope === 'full_supports'}
                                        step={10}
                                        precision={0}
                                        value={settings.supportHaloInverseScalePercent}
                                        onChange={(value) => updateAaSettings({ supportHaloInverseScalePercent: Math.round(clampAaNumber(value, 100, 0, 200)) })}
                                    />
                                    <LabeledNumberInput
                                        label="Halo Max Intensity (%)"
                                        helpText="Peak grayscale intensity at the annular peak of the support collar (5% to 100%)."
                                        disabled={settings.supportHaloAuto !== false}
                                        step={5}
                                        precision={0}
                                        value={settings.supportHaloMaxIntensityPercent}
                                        onChange={(value) => updateAaSettings({ supportHaloMaxIntensityPercent: Math.round(clampAaNumber(value, 25, 5, 100)) })}
                                    />
                                    <AaSelectDropdown
                                        label="Halo Falloff Profile"
                                        value={settings.supportHaloProfile}
                                        disabled={settings.supportHaloAuto !== false}
                                        helpText="Radial attenuation curve from support boundary to outer halo edge."
                                        onChange={(value) => updateAaSettings({ supportHaloProfile: value as 'donut' | 'linear' | 'exponential' | 'gaussian' })}
                                        options={[
                                            { value: 'donut', label: 'Donut (Anti-Dilation Moat)' },
                                            { value: 'linear', label: 'Linear' },
                                            { value: 'exponential', label: 'Exponential (Cure-Matched)' },
                                            { value: 'gaussian', label: 'Gaussian' },
                                        ]}
                                    />
                                    <AaSelectDropdown
                                        label="Halo Target Scope"
                                        value={settings.supportHaloScope}
                                        disabled={settings.supportHaloAuto !== false}
                                        helpText="Restricts the halo collar to narrow contact tips or applies it across all support geometry."
                                        onChange={(value) => updateAaSettings({ supportHaloScope: value as 'tips_only' | 'full_supports' })}
                                        options={[
                                            { value: 'tips_only', label: 'Contact Tips Only' },
                                            { value: 'full_supports', label: 'Full Support Geometry' },
                                        ]}
                                    />
                                    {settings.supportHaloScope === 'tips_only' && (
                                        <LabeledNumberInput
                                            label="Max Tip Diameter (mm)"
                                            helpText="Maximum 2D area-equivalent blob diameter of support islands eligible for tip halo generation."
                                            disabled={settings.supportHaloAuto !== false}
                                            step={0.05}
                                            precision={2}
                                            value={settings.supportHaloMaxTipDiameterMm}
                                            onChange={(value) => updateAaSettings({ supportHaloMaxTipDiameterMm: clampAaNumber(value, 0.8, 0.1, 5.0) })}
                                        />
                                    )}
                                    <SupportHaloReferenceTable settings={settings} />
                                </>
                            )}
                        </>
                    )}
                </div>
            </AaCard>
            {isMultiTankPrinter && (
                <AaCard
                    className="md:col-span-2"
                    title="Multi-Material Boundaries"
                    description="Controls how anti-aliasing behaves where different materials touch."
                >
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 items-end">
                        <LabeledToggleInput
                            label="Preserve Material Boundaries"
                            helpText="Enabled applies anti-aliasing only on outside edges while keeping boundaries between touching materials crisp. Disabled anti-aliases each material independently."
                            checked={settings.aaPreserveMaterialBoundaries}
                            onChange={(value) => updateAaSettings({ aaPreserveMaterialBoundaries: value })}
                        />
                    </div>
                </AaCard>
            )}
        </div>
    );
}

function MaterialAntiAliasingSectionDense({ draft, onChange }: MaterialAntiAliasingSectionProps) {
    const supportHaloExperimentEnabled = useSupportHaloExperimentEnabled();
    const settings = {
        ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
        ...(draft.antiAliasingSettings ?? {}),
    };
    const calculatedOffset = React.useMemo(() => {
        const storeState = getProfileStoreSnapshot();
        const printer = getActivePrinterProfile(storeState);
        if (!printer) return 0.05;
        const pxX = printer.pixelSize?.x ? printer.pixelSize.x / 1000 : (printer.buildVolumeMm?.width ?? 143) / (printer.display?.resolutionX ?? 2560);
        const pxY = printer.pixelSize?.y ? printer.pixelSize.y / 1000 : (printer.buildVolumeMm?.depth ?? 89) / (printer.display?.resolutionY ?? 1620);
        return calculateTipOffset(settings, draft.layerHeightMm ?? 0.05, pxX, pxY);
    }, [settings, draft.layerHeightMm]);
    const overrideEnabled = settings.enableOverride === true;
    const aaEnabled = overrideEnabled && settings.mode !== 'Off';
    const is3daa = overrideEnabled && settings.mode === '3DAA';
    const sampleSteps = parseAaLevelSteps(settings.level);
    const customStrengthEnabled = aaEnabled && settings.useCustomLevel;
    const customXyBlurEnabled = aaEnabled && settings.useCustomBlurBrushRadius;
    const gaussianXyEnabled = customXyBlurEnabled && settings.blurBrushKernel === 'gaussian' && settings.blurBrushRadiusPx > 0;
    const duplicateZEnabled = is3daa && sampleSteps >= 16;
    const customLookBackEnabled = is3daa && settings.useCustomZBlendLookBack;
    const customZBlurEnabled = is3daa && settings.useCustomZBlurRadius;
    const gaussianZEnabled = customZBlurEnabled && settings.zBlurKernel === 'gaussian' && settings.zBlurRadiusLayers > 0;

    const updateAaSettings = React.useCallback((patch: Partial<MaterialAntiAliasingSettings>) => {
        onChange((prev) => ({
            ...prev,
            antiAliasingSettings: {
                ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
                ...(prev.antiAliasingSettings ?? {}),
                ...patch,
            },
        }));
    }, [onChange]);

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <AaCard
                title="Anti-Aliasing Settings"
                description="By default, material profiles defer to the slicer's Auto AA settings. Enable this only when a material needs its own tuned anti-aliasing behavior."
            >
                <LabeledToggleInput
                    label="Enable Anti-Aliasing Override"
                    helpText="When disabled, DragonFruit ignores this material profile's AA settings and uses the slicer's Auto AA configuration."
                    checked={overrideEnabled}
                    onChange={(value) => updateAaSettings({ enableOverride: value })}
                />
            </AaCard>

            <AaCard
                disabled={!overrideEnabled}
                title="Anti-Aliasing Type"
                description="Off disables grayscale AA. 2D Blur smooths XY edges. 3D AA adds Z perturbation sampling through the layer height for smoother vertical transitions."
            >
                <div className="grid grid-cols-1 gap-2">
                    <AaSelectDropdown
                        label="Type"
                        value={settings.mode}
                        disabled={!overrideEnabled}
                        helpText="Off keeps exported pixels binary. 2D Blur applies XY grayscale edge smoothing. 3D AA samples through Z for smoother vertical transitions."
                        onChange={(value) => updateAaSettings({ mode: value as MaterialAntiAliasingSettings['mode'] })}
                        options={[
                            { value: 'Off', label: 'Off' },
                            { value: 'Blur', label: '2D Blur' },
                            { value: '3DAA', label: '3D AA' },
                        ]}
                    />
                </div>
            </AaCard>

            <AaCard
                disabled={!aaEnabled}
                title={is3daa ? '3DAA Sample Count' : 'XY Sample Count'}
                description={is3daa
                    ? 'Controls the total 3DAA perturbation samples. Higher values can smooth shallow slopes and thin layers, but increase raster time.'
                    : 'Controls XY supersampling strength. Higher values create smoother edges and curves, but take longer to rasterize.'}
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <AaSelectDropdown
                        label="Preset strength"
                        value={settings.useCustomLevel ? 'custom' : settings.level}
                        disabled={!aaEnabled}
                        helpText="Choose a common AA sample count. Higher values are smoother and slower."
                        onChange={(value) => {
                            if (value === 'custom') {
                                updateAaSettings({ useCustomLevel: true });
                                return;
                            }
                            updateAaSettings({ level: value, useCustomLevel: false });
                        }}
                        options={[
                            ...AA_STRENGTH_PRESETS.map((steps) => ({ value: formatAaLevel(steps), label: formatAaLevel(steps) })),
                            { value: 'custom', label: 'Custom' },
                        ]}
                    />
                </div>
                <LabeledNumberInput
                    label="Custom AA strength"
                    helpText="Custom sample count, expressed as N x. Keep this near the preset range unless you are validating a specific material and printer combination."
                    disabled={!customStrengthEnabled}
                    value={sampleSteps}
                    onChange={(value) => updateAaSettings({ level: formatAaLevel(value), useCustomLevel: true })}
                />
            </AaCard>

            <AaCard
                disabled={!aaEnabled}
                title={is3daa ? 'XY Blur Radius' : 'Edge Blur Width'}
                description={is3daa
                    ? 'Applies a post-AA XY blur to soften pixel stair-stepping after 3DAA sampling. Set 0 px with Custom to disable blur.'
                    : 'Applies a grayscale edge blur after rasterization. Wider blur softens edges more, but can reduce fine detail.'}
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <AaSelectDropdown
                        label="Preset width"
                        value={settings.useCustomBlurBrushRadius ? 'custom' : String(settings.blurBrushRadiusPx)}
                        disabled={!aaEnabled}
                        helpText="Choose how many pixels the XY grayscale blur spreads from the source edge."
                        onChange={(value) => {
                            if (value === 'custom') {
                                updateAaSettings({ useCustomBlurBrushRadius: true });
                                return;
                            }
                            updateAaSettings({ blurBrushRadiusPx: Number(value), useCustomBlurBrushRadius: false });
                        }}
                        options={[
                            ...BLUR_WIDTH_PRESETS.map((radius) => ({ value: String(radius), label: `${radius}px` })),
                            { value: 'custom', label: 'Custom' },
                        ]}
                    />
                    <LabeledNumberInput
                        label="Custom blur radius (px)"
                        helpText="Blur radius in pixels. 0 disables the XY blur pass; larger values spread grayscale farther from the original edge."
                        disabled={!customXyBlurEnabled}
                        value={settings.blurBrushRadiusPx}
                        onChange={(value) => updateAaSettings({ blurBrushRadiusPx: Math.round(clampAaNumber(value, 1, 0, 64)), useCustomBlurBrushRadius: true })}
                    />
                    <AaSelectDropdown
                        label="Kernel"
                        value={settings.blurBrushKernel}
                        disabled={!customXyBlurEnabled}
                        helpText="Box is a hard average. Gaussian weights the center more heavily and usually gives a smoother resin-friendly falloff."
                        onChange={(value) => updateAaSettings({ blurBrushKernel: value === 'box' ? 'box' : 'gaussian' })}
                        options={[{ value: 'box', label: 'Box' }, { value: 'gaussian', label: 'Gaussian' }]}
                    />
                    <LabeledNumberInput
                        label="Sigma X"
                        helpText="Horizontal Gaussian falloff. Larger values spread the grayscale gradient farther in X."
                        disabled={!gaussianXyEnabled}
                        value={settings.blurBrushSigmaX}
                        onChange={(value) => updateAaSettings({ blurBrushSigmaX: clampAaNumber(value, 0.5, 0.05, 16) })}
                    />
                    <LabeledNumberInput
                        label="Sigma Y"
                        helpText="Vertical Gaussian falloff. Larger values spread the grayscale gradient farther in Y."
                        disabled={!gaussianXyEnabled}
                        value={settings.blurBrushSigmaY}
                        onChange={(value) => updateAaSettings({ blurBrushSigmaY: clampAaNumber(value, 0.5, 0.05, 16) })}
                    />
                </div>
            </AaCard>

            <AaCard
                disabled={!is3daa}
                title="3DAA Sampling"
                description="Controls how 3DAA distributes Z samples inside each layer."
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <AaSelectDropdown
                        label="Pattern"
                        value={settings.zaaPattern}
                        disabled={!is3daa}
                        helpText="Uniform uses centered spacing, Halton uses a low-discrepancy sequence, and Base2 uses a van der Corput sequence."
                        onChange={(value) => updateAaSettings({ zaaPattern: value as MaterialAntiAliasingSettings['zaaPattern'] })}
                        options={[
                            { value: 'uniform', label: 'Uniform' },
                            { value: 'halton', label: 'Halton' },
                            { value: 'base2', label: 'Base2' },
                        ]}
                    />
                    <LabeledToggleInput
                        label="Duplicate Terminal Z"
                        helpText="Available at 16x and above. Pairs half of the Y perturbations at the same Z height to reduce triangle lookups for high sample counts."
                        checked={settings.zaaDuplicateZ}
                        disabled={!duplicateZEnabled}
                        onChange={(value) => updateAaSettings({ zaaDuplicateZ: value })}
                    />
                </div>
            </AaCard>

            <AaCard
                disabled={!is3daa}
                title="3DAA Blend Window"
                description="Controls how far 3DAA looks across neighboring layers and how quickly grayscale fades at Z transitions."
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <AaSelectDropdown
                        label="Look-back preset"
                        value={settings.useCustomZBlendLookBack ? 'custom' : String(settings.zBlendLookBack)}
                        disabled={!is3daa}
                        helpText="Choose how many earlier layers are considered when blending 3DAA grayscale."
                        onChange={(value) => {
                            if (value === 'custom') {
                                updateAaSettings({ useCustomZBlendLookBack: true });
                                return;
                            }
                            updateAaSettings({ zBlendLookBack: Number(value), useCustomZBlendLookBack: false });
                        }}
                        options={[
                            ...LOOK_BACK_PRESETS.map((layers) => ({ value: String(layers), label: `${layers} layers` })),
                            { value: 'custom', label: 'Custom' },
                        ]}
                    />
                    <LabeledNumberInput
                        label="Look-back layers"
                        helpText="Number of earlier layers considered when blending 3DAA grayscale. Larger windows can smooth slow Z transitions, but may over-soften details."
                        disabled={!customLookBackEnabled}
                        value={settings.zBlendLookBack}
                        onChange={(value) => updateAaSettings({ zBlendLookBack: Math.round(clampAaNumber(value, 2, 1, 16)), useCustomZBlendLookBack: true })}
                    />
                    <LabeledToggleInput
                        label="3DAA Auto Mode"
                        helpText="Lets the engine derive blend-window behavior from the current material layer height and printer pixel pitch."
                        checked={settings.zBlendAutoMode}
                        disabled={!is3daa}
                        onChange={(value) => updateAaSettings({ zBlendAutoMode: value })}
                    />
                </div>
            </AaCard>

            <AaCard
                disabled={!is3daa}
                title="3DAA Z Blur"
                description="Applies grayscale blur across neighboring layers after 3DAA sampling."
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <AaSelectDropdown
                        label="Radius preset"
                        value={settings.useCustomZBlurRadius ? 'custom' : String(settings.zBlurRadiusLayers)}
                        disabled={!is3daa}
                        helpText="Choose how many adjacent layers are used by the Z blur pass."
                        onChange={(value) => {
                            if (value === 'custom') {
                                updateAaSettings({ useCustomZBlurRadius: true });
                                return;
                            }
                            updateAaSettings({ zBlurRadiusLayers: Number(value), useCustomZBlurRadius: false });
                        }}
                        options={[
                            ...Z_BLUR_RADIUS_PRESETS.map((layers) => ({ value: String(layers), label: `${layers} layers` })),
                            { value: 'custom', label: 'Custom' },
                        ]}
                    />
                    <LabeledNumberInput
                        label="Custom Z blur radius"
                        helpText="Number of adjacent layers used for Z blur. 0 disables the Z blur pass."
                        disabled={!customZBlurEnabled}
                        value={settings.zBlurRadiusLayers}
                        onChange={(value) => updateAaSettings({ zBlurRadiusLayers: Math.round(clampAaNumber(value, 0, 0, 8)), useCustomZBlurRadius: true })}
                    />
                    <AaSelectDropdown
                        label="Kernel"
                        value={settings.zBlurKernel}
                        disabled={!customZBlurEnabled}
                        helpText="Box averages layers evenly. Gaussian weights nearby layers more strongly."
                        onChange={(value) => updateAaSettings({ zBlurKernel: value === 'gaussian' ? 'gaussian' : 'box' })}
                        options={[{ value: 'box', label: 'Box' }, { value: 'gaussian', label: 'Gaussian' }]}
                    />
                    <LabeledNumberInput
                        label="Sigma"
                        helpText="Gaussian falloff for Z blur. Larger values spread grayscale across more of the selected layer window."
                        disabled={!gaussianZEnabled}
                        value={settings.zBlurSigma}
                        onChange={(value) => updateAaSettings({ zBlurSigma: clampAaNumber(value, 0.5, 0.05, 16) })}
                    />
                </div>
            </AaCard>

            <AaCard
                disabled={!aaEnabled}
                title="Grayscale Mapping"
                description="LUT Curve is the recommended grayscale path. Minimum Grey remains available for threshold-style resin tuning."
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <AaSelectDropdown
                        label="Source"
                        value={settings.blurGraySourceMode}
                        disabled={!aaEnabled}
                        helpText="LUT Curve is the recommended grayscale path. Minimum Grey uses a threshold-style lower bound."
                        onChange={(value) => updateAaSettings({ blurGraySourceMode: value === 'minimum' ? 'minimum' : 'lut' })}
                        options={[{ value: 'lut', label: 'LUT Curve' }, { value: 'minimum', label: 'Minimum Grey' }]}
                    />
                    <AaSelectDropdown
                        label="Resin curve"
                        value={settings.zBlendResinType}
                        disabled={!aaEnabled || settings.blurGraySourceMode !== 'lut'}
                        helpText="Opaque uses a stronger cure-response curve for standard resins. Clear uses a gentler curve for translucent materials."
                        onChange={(value) => updateAaSettings({ zBlendResinType: value === 'clear' ? 'clear' : 'opaque' })}
                        options={[{ value: 'opaque', label: 'Opaque' }, { value: 'clear', label: 'Clear' }]}
                    />
                    <LabeledNumberInput
                        label="Minimum Grey Level"
                        helpText="Minimum pixel intensity used by AA gradients. Higher values make faint grayscale pixels cure more strongly."
                        disabled={!aaEnabled || settings.blurGraySourceMode !== 'minimum'}
                        value={draft.minimumAaAlphaPercent}
                        onChange={(value) => onChange((prev) => ({ ...prev, minimumAaAlphaPercent: Math.max(0, Math.min(100, value)) }))}
                    />
                </div>
            </AaCard>

            <AaCard
                title="Support Adjustments"
                description="Controls anti-aliasing and penetration offsets applied to support and raft geometry."
            >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    <LabeledToggleInput
                        label="Apply AA to Support Geometry"
                        helpText="Disabled keeps supports crisp and binary. Enabled allows anti-aliased support edges too."
                        checked={settings.aaOnSupports}
                        disabled={!aaEnabled}
                        onChange={(value) => updateAaSettings({ aaOnSupports: value })}
                    />
                    <AaSelectDropdown
                        label="Tip Compensation Offset Mode"
                        value={settings.tipOffsetMode}
                        helpText="Automatic derives penetration offset from Z blur radius and layer height. Manual uses explicit distance."
                        onChange={(value) => {
                            const nextMode = value as 'disabled' | 'auto' | 'manual';
                            if (nextMode === 'manual' && settings.tipOffsetMode === 'auto') {
                                updateAaSettings({ tipOffsetMode: 'manual', tipOffsetMm: calculatedOffset });
                            } else {
                                updateAaSettings({ tipOffsetMode: nextMode });
                            }
                        }}
                        options={[
                            { value: 'disabled', label: 'Disabled' },
                            { value: 'auto', label: 'Automatic' },
                            { value: 'manual', label: 'Manual' },
                        ]}
                    />
                    {settings.tipOffsetMode !== 'disabled' && (
                        <LabeledNumberInput
                            label="Compensation Distance (mm)"
                            helpText="Penetration depth of support tips into the model to compensate for grayscale AA curing softness."
                            disabled={settings.tipOffsetMode === 'auto'}
                            precision={3}
                            step={0.001}
                            value={settings.tipOffsetMode === 'auto' ? calculatedOffset : settings.tipOffsetMm}
                            onChange={(val) => updateAaSettings({ tipOffsetMm: val, tipOffsetMode: 'manual' })}
                        />
                    )}
                    {settings.tipOffsetMode !== 'disabled' && (
                        <LabeledToggleInput
                            label="Display Offset in Viewport"
                            helpText="Show calculated penetration distance indicator on support tips in 3D viewport."
                            checked={settings.tipOffsetDisplayInUi}
                            onChange={(value) => updateAaSettings({ tipOffsetDisplayInUi: value })}
                        />
                    )}
                    {supportHaloExperimentEnabled && (
                        <>
                            <LabeledToggleInput
                                label="Support Contact Halo"
                                helpText="Generates an outward radial sub-threshold exposure collar around support contacts in Void space to reinforce tips against peel forces without changing model boundaries."
                                checked={settings.supportHaloEnabled}
                                onChange={(value) => {
                                    if (value && settings.supportHaloAuto !== false) {
                                        updateAaSettings({ supportHaloEnabled: true, supportHaloAuto: true, ...getAutoSupportHaloResetPatch() });
                                    } else {
                                        updateAaSettings({ supportHaloEnabled: value });
                                    }
                                }}
                            />
                            {settings.supportHaloEnabled && (
                                <>
                                    <LabeledToggleInput
                                        label="Automatic Halo Settings"
                                        helpText="Automatically applies the calibrated Donut anti-dilation moat profile, 0.15 mm reference radius @ 0.40mm tip, 100% inverse blob-size scaling, 25% peak intensity, and 0.80 mm tip cutoff. Toggling resets halo parameters to defaults."
                                        checked={settings.supportHaloAuto !== false}
                                        onChange={(value) => updateAaSettings({ supportHaloAuto: value, ...getAutoSupportHaloResetPatch() })}
                                    />
                                    <LabeledNumberInput
                                        label="Halo Radius @ 0.40mm Tip (mm)"
                                        helpText="Reference outward radial collar width in millimeters around a 0.40 mm 2D support blob (0.02 to 0.50 mm)."
                                        disabled={settings.supportHaloAuto !== false}
                                        step={0.01}
                                        precision={2}
                                        value={settings.supportHaloRadiusMm}
                                        onChange={(value) => updateAaSettings({ supportHaloRadiusMm: Number(clampAaNumber(value, 0.15, 0.02, 0.50).toFixed(2)) })}
                                    />
                                    <LabeledNumberInput
                                        label="Inverse Blob-Size Scaling (%)"
                                        helpText="100% = inverse blob-size scaling (0.20mm -> 0.20mm, 0.40mm -> 0.15mm, 0.60mm -> 0.08mm); 0% = fixed radius across all gated tips."
                                        disabled={settings.supportHaloAuto !== false || settings.supportHaloScope === 'full_supports'}
                                        step={10}
                                        precision={0}
                                        value={settings.supportHaloInverseScalePercent}
                                        onChange={(value) => updateAaSettings({ supportHaloInverseScalePercent: Math.round(clampAaNumber(value, 100, 0, 200)) })}
                                    />
                                    <LabeledNumberInput
                                        label="Halo Max Intensity (%)"
                                        helpText="Peak grayscale intensity at the annular peak of the support collar (5% to 100%)."
                                        disabled={settings.supportHaloAuto !== false}
                                        step={5}
                                        precision={0}
                                        value={settings.supportHaloMaxIntensityPercent}
                                        onChange={(value) => updateAaSettings({ supportHaloMaxIntensityPercent: Math.round(clampAaNumber(value, 25, 5, 100)) })}
                                    />
                                    <AaSelectDropdown
                                        label="Halo Falloff Profile"
                                        value={settings.supportHaloProfile}
                                        disabled={settings.supportHaloAuto !== false}
                                        helpText="Radial attenuation curve from support boundary to outer halo edge."
                                        onChange={(value) => updateAaSettings({ supportHaloProfile: value as 'donut' | 'linear' | 'exponential' | 'gaussian' })}
                                        options={[
                                            { value: 'donut', label: 'Donut (Anti-Dilation Moat)' },
                                            { value: 'linear', label: 'Linear' },
                                            { value: 'exponential', label: 'Exponential (Cure-Matched)' },
                                            { value: 'gaussian', label: 'Gaussian' },
                                        ]}
                                    />
                                    <AaSelectDropdown
                                        label="Halo Target Scope"
                                        value={settings.supportHaloScope}
                                        disabled={settings.supportHaloAuto !== false}
                                        helpText="Restricts the halo collar to narrow contact tips or applies it across all support geometry."
                                        onChange={(value) => updateAaSettings({ supportHaloScope: value as 'tips_only' | 'full_supports' })}
                                        options={[
                                            { value: 'tips_only', label: 'Contact Tips Only' },
                                            { value: 'full_supports', label: 'Full Support Geometry' },
                                        ]}
                                    />
                                    {settings.supportHaloScope === 'tips_only' && (
                                        <LabeledNumberInput
                                            label="Max Tip Diameter (mm)"
                                            helpText="Maximum 2D area-equivalent blob diameter of support islands eligible for tip halo generation."
                                            disabled={settings.supportHaloAuto !== false}
                                            step={0.05}
                                            precision={2}
                                            value={settings.supportHaloMaxTipDiameterMm}
                                            onChange={(value) => updateAaSettings({ supportHaloMaxTipDiameterMm: clampAaNumber(value, 0.8, 0.1, 5.0) })}
                                        />
                                    )}
                                    <SupportHaloReferenceTable settings={settings} />
                                </>
                            )}
                        </>
                    )}
                </div>
            </AaCard>
        </div>
    );
}

function MaterialAntiAliasingSectionLegacy({ draft, onChange }: MaterialAntiAliasingSectionProps) {
    const supportHaloExperimentEnabled = useSupportHaloExperimentEnabled();
    const settings = {
        ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
        ...(draft.antiAliasingSettings ?? {}),
    };
    const calculatedOffset = React.useMemo(() => {
        const storeState = getProfileStoreSnapshot();
        const printer = getActivePrinterProfile(storeState);
        if (!printer) return 0.05;
        const pxX = printer.pixelSize?.x ? printer.pixelSize.x / 1000 : (printer.buildVolumeMm?.width ?? 143) / (printer.display?.resolutionX ?? 2560);
        const pxY = printer.pixelSize?.y ? printer.pixelSize.y / 1000 : (printer.buildVolumeMm?.depth ?? 89) / (printer.display?.resolutionY ?? 1620);
        return calculateTipOffset(settings, draft.layerHeightMm ?? 0.05, pxX, pxY);
    }, [settings, draft.layerHeightMm]);

    const updateAaSettings = React.useCallback((patch: Partial<MaterialAntiAliasingSettings>) => {
        onChange((prev) => ({
            ...prev,
            antiAliasingSettings: {
                ...DEFAULT_MATERIAL_ANTI_ALIASING_SETTINGS,
                ...(prev.antiAliasingSettings ?? {}),
                ...patch,
            },
        }));
    }, [onChange]);

    return (
        <>
            <AaCard
                title="Anti-Aliasing Mode"
                description="Off disables grayscale AA. Blur smooths XY edges. 3DAA adds Z perturbation sampling through the layer height for smoother vertical transitions."
            >
                <div className="grid grid-cols-3 gap-1">
                    {(['Off', 'Blur', '3DAA'] as const).map((mode) => (
                        <PresetButton key={mode} active={settings.mode === mode} onClick={() => updateAaSettings({ mode })}>
                            {mode}
                        </PresetButton>
                    ))}
                </div>
            </AaCard>

            {settings.mode !== 'Off' && (
                <AaCard
                    title={settings.mode === '3DAA' ? '3DAA Sample Count' : 'XY Sample Count'}
                    description={settings.mode === '3DAA'
                        ? 'Controls the total 3DAA perturbation samples. Higher values can smooth shallow slopes and thin layers, but increase raster time.'
                        : 'Controls XY supersampling strength. Higher values create smoother edges and curves, but take longer to rasterize.'}
                >
                    <div className="grid grid-cols-5 gap-1">
                        {AA_STRENGTH_PRESETS.map((steps) => {
                            const level = formatAaLevel(steps);
                            return (
                                <PresetButton key={level} active={!settings.useCustomLevel && settings.level === level} onClick={() => updateAaSettings({ level, useCustomLevel: false })}>
                                    {level}
                                </PresetButton>
                            );
                        })}
                        <PresetButton active={settings.useCustomLevel} onClick={() => updateAaSettings({ useCustomLevel: true })}>Custom</PresetButton>
                    </div>
                    {settings.useCustomLevel && (
                        <LabeledNumberInput
                            label="Custom AA strength"
                            helpText="Custom sample count, expressed as N x. Keep this near the preset range unless you are validating a specific material and printer combination."
                            value={parseAaLevelSteps(settings.level)}
                            onChange={(value) => updateAaSettings({ level: formatAaLevel(value), useCustomLevel: true })}
                        />
                    )}
                </AaCard>
            )}

            {settings.mode === '3DAA' && (
                <AaCard
                    title="3DAA Sampling"
                    description="Controls how 3DAA distributes Z samples inside each layer."
                >
                    <div className="grid grid-cols-3 gap-1">
                        {([['uniform', 'Uniform'], ['halton', 'Halton'], ['base2', 'Base2']] as const).map(([pattern, label]) => (
                            <PresetButton key={pattern} active={settings.zaaPattern === pattern} onClick={() => updateAaSettings({ zaaPattern: pattern })}>{label}</PresetButton>
                        ))}
                    </div>
                    <AaInlineHelp>Uniform uses centered spacing, Halton uses a low-discrepancy sequence, and Base2 uses a van der Corput sequence.</AaInlineHelp>
                    {parseAaLevelSteps(settings.level) >= 16 && (
                        <LabeledToggleInput label="Duplicate Terminal Z" checked={settings.zaaDuplicateZ} onChange={(value) => updateAaSettings({ zaaDuplicateZ: value })} />
                    )}
                    {parseAaLevelSteps(settings.level) >= 16 && (
                        <AaInlineHelp>Duplicate Terminal Z pairs half of the Y perturbations at the same Z height, reducing triangle lookups for high sample counts.</AaInlineHelp>
                    )}
                </AaCard>
            )}

            {settings.mode !== 'Off' && (
                <AaCard
                    title={settings.mode === '3DAA' ? 'XY Blur Radius' : 'Edge Blur Width'}
                    description={settings.mode === '3DAA'
                        ? 'Applies a post-AA XY blur to soften pixel stair-stepping after 3DAA sampling. Set 0 px with Custom to disable blur.'
                        : 'Applies a grayscale edge blur after rasterization. Wider blur softens edges more, but can reduce fine detail.'}
                >
                    <div className="grid grid-cols-5 gap-1">
                        {BLUR_WIDTH_PRESETS.map((radius) => (
                            <PresetButton key={radius} active={!settings.useCustomBlurBrushRadius && settings.blurBrushRadiusPx === radius} onClick={() => updateAaSettings({ blurBrushRadiusPx: radius, useCustomBlurBrushRadius: false })}>{radius}px</PresetButton>
                        ))}
                        <PresetButton active={settings.useCustomBlurBrushRadius} onClick={() => updateAaSettings({ useCustomBlurBrushRadius: true })}>Custom</PresetButton>
                    </div>
                    {settings.useCustomBlurBrushRadius && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <LabeledNumberInput
                                label="Custom blur radius (px)"
                                helpText="Blur radius in pixels. 0 disables the XY blur pass; larger values spread grayscale farther from the original edge."
                                value={settings.blurBrushRadiusPx}
                                onChange={(value) => updateAaSettings({ blurBrushRadiusPx: Math.round(clampAaNumber(value, 1, 0, 64)), useCustomBlurBrushRadius: true })}
                            />
                            <SelectDropdown label="Kernel" value={settings.blurBrushKernel} onChange={(value) => updateAaSettings({ blurBrushKernel: value === 'box' ? 'box' : 'gaussian' })} options={[{ value: 'box', label: 'Box' }, { value: 'gaussian', label: 'Gaussian' }]} className="space-y-1 block" labelClassName="font-medium" selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm" />
                            <AaInlineHelp>Box is a hard average. Gaussian weights the center more heavily and usually gives a smoother resin-friendly falloff.</AaInlineHelp>
                            {settings.blurBrushKernel === 'gaussian' && settings.blurBrushRadiusPx > 0 && (
                                <>
                                    <LabeledNumberInput label="Sigma X" helpText="Horizontal Gaussian falloff. Larger values spread the grayscale gradient farther in X." value={settings.blurBrushSigmaX} onChange={(value) => updateAaSettings({ blurBrushSigmaX: clampAaNumber(value, 0.5, 0.05, 16) })} />
                                    <LabeledNumberInput label="Sigma Y" helpText="Vertical Gaussian falloff. Larger values spread the grayscale gradient farther in Y." value={settings.blurBrushSigmaY} onChange={(value) => updateAaSettings({ blurBrushSigmaY: clampAaNumber(value, 0.5, 0.05, 16) })} />
                                </>
                            )}
                        </div>
                    )}
                </AaCard>
            )}

            {settings.mode === '3DAA' && (
                <AaCard
                    title="3DAA Blend Window"
                    description="Controls how far 3DAA looks across neighboring layers and how quickly grayscale fades at Z transitions."
                >
                    <div className="grid grid-cols-5 gap-1">
                        {LOOK_BACK_PRESETS.map((layers) => (
                            <PresetButton key={layers} active={!settings.useCustomZBlendLookBack && settings.zBlendLookBack === layers} onClick={() => updateAaSettings({ zBlendLookBack: layers, useCustomZBlendLookBack: false })}>{layers}L</PresetButton>
                        ))}
                        <PresetButton active={settings.useCustomZBlendLookBack} onClick={() => updateAaSettings({ useCustomZBlendLookBack: true })}>Custom</PresetButton>
                    </div>
                    {settings.useCustomZBlendLookBack && (
                        <LabeledNumberInput
                            label="Look-back layers"
                            helpText="Number of earlier layers considered when blending 3DAA grayscale. Larger windows can smooth slow Z transitions, but may over-soften details."
                            value={settings.zBlendLookBack}
                            onChange={(value) => updateAaSettings({ zBlendLookBack: Math.round(clampAaNumber(value, 2, 1, 16)), useCustomZBlendLookBack: true })}
                        />
                    )}
                    <LabeledToggleInput label="3DAA Auto Mode" checked={settings.zBlendAutoMode} onChange={(value) => updateAaSettings({ zBlendAutoMode: value })} />
                    <AaInlineHelp>3DAA Auto Mode lets the engine derive blend-window behavior from the current material layer height and printer pixel pitch.</AaInlineHelp>
                </AaCard>
            )}

            {settings.mode === '3DAA' && (
                <AaCard
                    title="3DAA Z Blur"
                    description="Applies grayscale blur across neighboring layers after 3DAA sampling."
                >
                    <div className="grid grid-cols-4 gap-1">
                        {Z_BLUR_RADIUS_PRESETS.map((layers) => (
                            <PresetButton key={layers} active={!settings.useCustomZBlurRadius && settings.zBlurRadiusLayers === layers} onClick={() => updateAaSettings({ zBlurRadiusLayers: layers, useCustomZBlurRadius: false })}>{layers}L</PresetButton>
                        ))}
                        <PresetButton active={settings.useCustomZBlurRadius} onClick={() => updateAaSettings({ useCustomZBlurRadius: true })}>Custom</PresetButton>
                    </div>
                    {settings.useCustomZBlurRadius && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            <LabeledNumberInput
                                label="Custom Z blur radius"
                                helpText="Number of adjacent layers used for Z blur. 0 disables the Z blur pass."
                                value={settings.zBlurRadiusLayers}
                                onChange={(value) => updateAaSettings({ zBlurRadiusLayers: Math.round(clampAaNumber(value, 0, 0, 8)), useCustomZBlurRadius: true })}
                            />
                            <SelectDropdown label="Kernel" value={settings.zBlurKernel} onChange={(value) => updateAaSettings({ zBlurKernel: value === 'gaussian' ? 'gaussian' : 'box' })} options={[{ value: 'box', label: 'Box' }, { value: 'gaussian', label: 'Gaussian' }]} className="space-y-1 block" labelClassName="font-medium" selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm" />
                            {settings.zBlurKernel === 'gaussian' && settings.zBlurRadiusLayers > 0 && (
                                <LabeledNumberInput label="Sigma" helpText="Gaussian falloff for Z blur. Larger values spread grayscale across more of the selected layer window." value={settings.zBlurSigma} onChange={(value) => updateAaSettings({ zBlurSigma: clampAaNumber(value, 0.5, 0.05, 16) })} />
                            )}
                        </div>
                    )}
                </AaCard>
            )}

            {settings.mode !== 'Off' && (
                <AaCard
                    title="Grayscale Mapping"
                    description="LUT Curve is the recommended grayscale path. Minimum Grey remains available for threshold-style resin tuning."
                >
                    <div className="grid grid-cols-2 gap-1">
                        <PresetButton active={settings.blurGraySourceMode === 'lut'} onClick={() => updateAaSettings({ blurGraySourceMode: 'lut' })}>LUT Curve</PresetButton>
                        <PresetButton active={settings.blurGraySourceMode === 'minimum'} onClick={() => updateAaSettings({ blurGraySourceMode: 'minimum' })}>Minimum Grey</PresetButton>
                    </div>
                    {settings.blurGraySourceMode === 'lut' && (
                        <div className="grid grid-cols-2 gap-1">
                            <PresetButton active={settings.zBlendResinType === 'opaque'} onClick={() => updateAaSettings({ zBlendResinType: 'opaque' })}>Opaque</PresetButton>
                            <PresetButton active={settings.zBlendResinType === 'clear'} onClick={() => updateAaSettings({ zBlendResinType: 'clear' })}>Clear</PresetButton>
                        </div>
                    )}
                    {settings.blurGraySourceMode === 'lut' && (
                        <AaInlineHelp>Opaque uses a stronger cure-response curve for standard resins. Clear uses a gentler curve for translucent materials.</AaInlineHelp>
                    )}
                    {settings.blurGraySourceMode === 'minimum' && (
                        <LabeledNumberInput
                            label="Minimum Grey Level"
                            helpText="Minimum pixel intensity used by AA gradients. Higher values make faint grayscale pixels cure more strongly."
                            value={draft.minimumAaAlphaPercent}
                            onChange={(value) => onChange((prev) => ({ ...prev, minimumAaAlphaPercent: Math.max(0, Math.min(100, value)) }))}
                        />
                    )}
                </AaCard>
            )}

            <AaCard
                title="Support Adjustments"
                description="Controls anti-aliasing and penetration offsets applied to support and raft geometry."
            >
                <div className="space-y-2">
                    <LabeledToggleInput
                        label="Apply AA to Support Geometry"
                        checked={settings.aaOnSupports}
                        onChange={(value) => updateAaSettings({ aaOnSupports: value })}
                    />
                    <AaInlineHelp>Disabled keeps supports crisp and binary. Enabled allows anti-aliased support edges too.</AaInlineHelp>

                    <SelectDropdown
                        label="Tip Compensation Offset Mode"
                        value={settings.tipOffsetMode}
                        onChange={(value) => updateAaSettings({ tipOffsetMode: value as 'disabled' | 'auto' | 'manual' })}
                        options={[
                            { value: 'disabled', label: 'Disabled' },
                            { value: 'auto', label: 'Automatic' },
                            { value: 'manual', label: 'Manual' },
                        ]}
                        className="space-y-1 block"
                        labelClassName="font-medium"
                        selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
                    />

                    {settings.tipOffsetMode !== 'disabled' && (
                        <LabeledNumberInput
                            label="Compensation Distance (mm)"
                            value={settings.tipOffsetMode === 'auto' ? calculatedOffset : settings.tipOffsetMm}
                            onChange={(val) => updateAaSettings({ tipOffsetMm: val, tipOffsetMode: 'manual' })}
                        />
                    )}

                    {settings.tipOffsetMode !== 'disabled' && (
                        <LabeledToggleInput
                            label="Display Offset in Viewport"
                            checked={settings.tipOffsetDisplayInUi}
                            onChange={(value) => updateAaSettings({ tipOffsetDisplayInUi: value })}
                        />
                    )}

                    {supportHaloExperimentEnabled && (
                        <>
                            <LabeledToggleInput
                                label="Support Contact Halo"
                                checked={settings.supportHaloEnabled}
                                onChange={(value) => {
                                    if (value && settings.supportHaloAuto !== false) {
                                        updateAaSettings({ supportHaloEnabled: true, supportHaloAuto: true, ...getAutoSupportHaloResetPatch() });
                                    } else {
                                        updateAaSettings({ supportHaloEnabled: value });
                                    }
                                }}
                            />
                            <AaInlineHelp>Generates an outward radial sub-threshold exposure collar around support contacts in Void space to reinforce tips against peel forces without changing model boundaries.</AaInlineHelp>

                            {settings.supportHaloEnabled && (
                                <>
                                    <LabeledToggleInput
                                        label="Automatic Halo Settings"
                                        checked={settings.supportHaloAuto !== false}
                                        onChange={(value) => updateAaSettings({ supportHaloAuto: value, ...getAutoSupportHaloResetPatch() })}
                                    />
                                    <LabeledNumberInput
                                        label="Halo Radius @ 0.40mm Tip (mm)"
                                        disabled={settings.supportHaloAuto !== false}
                                        step={0.01}
                                        precision={2}
                                        value={settings.supportHaloRadiusMm}
                                        onChange={(value) => updateAaSettings({ supportHaloRadiusMm: Number(clampAaNumber(value, 0.15, 0.02, 0.50).toFixed(2)) })}
                                    />
                                    <LabeledNumberInput
                                        label="Inverse Blob-Size Scaling (%)"
                                        disabled={settings.supportHaloAuto !== false || settings.supportHaloScope === 'full_supports'}
                                        step={10}
                                        precision={0}
                                        value={settings.supportHaloInverseScalePercent}
                                        onChange={(value) => updateAaSettings({ supportHaloInverseScalePercent: Math.round(clampAaNumber(value, 100, 0, 200)) })}
                                    />
                                    <LabeledNumberInput
                                        label="Halo Max Intensity (%)"
                                        disabled={settings.supportHaloAuto !== false}
                                        step={5}
                                        precision={0}
                                        value={settings.supportHaloMaxIntensityPercent}
                                        onChange={(value) => updateAaSettings({ supportHaloMaxIntensityPercent: Math.round(clampAaNumber(value, 25, 5, 100)) })}
                                    />
                                    <SelectDropdown
                                        label="Halo Falloff Profile"
                                        value={settings.supportHaloProfile}
                                        disabled={settings.supportHaloAuto !== false}
                                        onChange={(value) => updateAaSettings({ supportHaloProfile: value as 'donut' | 'linear' | 'exponential' | 'gaussian' })}
                                        options={[
                                            { value: 'donut', label: 'Donut (Anti-Dilation Moat)' },
                                            { value: 'linear', label: 'Linear' },
                                            { value: 'exponential', label: 'Exponential (Cure-Matched)' },
                                            { value: 'gaussian', label: 'Gaussian' },
                                        ]}
                                        className="space-y-1 block"
                                        labelClassName="font-medium"
                                        selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
                                    />
                                    <SelectDropdown
                                        label="Halo Target Scope"
                                        value={settings.supportHaloScope}
                                        disabled={settings.supportHaloAuto !== false}
                                        onChange={(value) => updateAaSettings({ supportHaloScope: value as 'tips_only' | 'full_supports' })}
                                        options={[
                                            { value: 'tips_only', label: 'Contact Tips Only' },
                                            { value: 'full_supports', label: 'Full Support Geometry' },
                                        ]}
                                        className="space-y-1 block"
                                        labelClassName="font-medium"
                                        selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
                                    />
                                    {settings.supportHaloScope === 'tips_only' && (
                                        <LabeledNumberInput
                                            label="Max Tip Diameter (mm)"
                                            disabled={settings.supportHaloAuto !== false}
                                            step={0.05}
                                            precision={2}
                                            value={settings.supportHaloMaxTipDiameterMm}
                                            onChange={(value) => updateAaSettings({ supportHaloMaxTipDiameterMm: clampAaNumber(value, 0.8, 0.1, 5.0) })}
                                        />
                                    )}
                                    <SupportHaloReferenceTable settings={settings} />
                                </>
                            )}
                        </>
                    )}
                </div>
            </AaCard>
        </>
    );
}

// ─── PluginLocalMaterialSettingsSections ──────────────────────────────────────

type PluginLocalMaterialSettingsSectionsProps = {
    outputFormat: string;
    settingsMode?: string;
    adapter: ReturnType<typeof getProfileLocalMaterialSettingsAdapter>;
    localSettingsByOutput: LocalSettingsByOutputDraft;
    onChange: React.Dispatch<React.SetStateAction<LocalSettingsByOutputDraft>>;
    replacementMode?: boolean;
    activeTabId?: string;
    onActiveTabChange?: (tabId: string) => void;
    showTabBar?: boolean;
};

export function PluginLocalMaterialSettingsSections(props: PluginLocalMaterialSettingsSectionsProps) {
    const { adapter } = props;
    // The early return lives here so the body's hooks run in the same order on every render:
    // the adapter follows the selected printer and settings mode, and can appear while mounted.
    if (!adapter || adapter.fields.length === 0) return null;
    return <PluginLocalMaterialSettingsSectionsBody {...props} adapter={adapter} />;
}

function PluginLocalMaterialSettingsSectionsBody({
    outputFormat,
    settingsMode,
    adapter,
    localSettingsByOutput,
    onChange,
    replacementMode = false,
    activeTabId: controlledActiveTabId,
    onActiveTabChange,
    showTabBar = true,
}: PluginLocalMaterialSettingsSectionsProps & {
    adapter: NonNullable<PluginLocalMaterialSettingsSectionsProps['adapter']>;
}) {
    const normalizedOutput = outputFormat.trim().toLowerCase();
    const tabs = React.useMemo(() => {
        const declared = [...(adapter.tabs ?? [])]
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        if (declared.length > 0) return declared;
        return [{ id: 'local', title: adapter.displayName ?? 'Local Settings', order: 0 }];
    }, [adapter.displayName, adapter.tabs]);

    const defaultTabId = React.useMemo(() => tabs[0]?.id ?? 'local', [tabs]);

    const [uncontrolledActiveTabId, setUncontrolledActiveTabId] = React.useState(defaultTabId);
    const activeTabId = controlledActiveTabId ?? uncontrolledActiveTabId;
    const setActiveTabId = onActiveTabChange ?? setUncontrolledActiveTabId;

    React.useEffect(() => {
        if (!tabs.some((tab) => tab.id === activeTabId)) {
            setActiveTabId(defaultTabId);
        }
    }, [activeTabId, defaultTabId, tabs]);

    const valuesForOutput = localSettingsByOutput[normalizedOutput] ?? {};

    const fieldsForActiveTab = React.useMemo(() => {
        const fallbackTabId = tabs[0]?.id;
        return adapter.fields
            .filter((field) => (field.placement?.tabId ?? fallbackTabId) === activeTabId)
            .sort((a, b) => (a.placement?.order ?? 0) - (b.placement?.order ?? 0));
    }, [activeTabId, adapter.fields, tabs]);

    const sectionById = React.useMemo(() => {
        const map = new Map<string, { id: string; title: string; order?: number }>();
        (adapter.sections ?? []).forEach((section) => {
            map.set(section.id, section);
        });
        return map;
    }, [adapter.sections]);

    const cardById = React.useMemo(() => {
        const map = new Map<string, { id: string; title: string; order?: number }>();
        (adapter.cards ?? []).forEach((card) => {
            map.set(card.id, card);
        });
        return map;
    }, [adapter.cards]);

    const sectionGroups = React.useMemo(() => {
        const grouped = new Map<string, typeof fieldsForActiveTab>();

        fieldsForActiveTab.forEach((field) => {
            const sectionId = field.placement?.sectionId ?? 'general';
            const current = grouped.get(sectionId);
            if (current) {
                current.push(field);
            } else {
                grouped.set(sectionId, [field]);
            }
        });

        return Array.from(grouped.entries())
            .map(([sectionId, fields]) => ({
                sectionId,
                sectionTitle: sectionById.get(sectionId)?.title ?? 'General',
                sectionOrder: sectionById.get(sectionId)?.order ?? 0,
                fields,
            }))
            .sort((a, b) => a.sectionOrder - b.sectionOrder || a.sectionTitle.localeCompare(b.sectionTitle));
    }, [fieldsForActiveTab, sectionById]);

    const setFieldValue = React.useCallback((fieldKey: string, nextValue: string | number | boolean) => {
        onChange((prev) => ({
            ...prev,
            [normalizedOutput]: {
                ...(prev[normalizedOutput] ?? {}),
                [fieldKey]: nextValue,
            },
        }));
    }, [normalizedOutput, onChange]);

    return (
        <div
            className={replacementMode ? 'flex min-h-0 flex-1 flex-col gap-2' : 'rounded-xl border p-3 space-y-2'}
            style={replacementMode
                ? undefined
                : { borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
        >
            {!replacementMode && (
                <div className="flex items-center justify-between gap-2">
                    <div>
                        <div className="ui-meta font-semibold uppercase tracking-wide">{adapter.displayName ?? 'Format-specific settings'}</div>
                        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            Applied to {normalizedOutput} metadata for export.
                        </div>
                    </div>
                </div>
            )}

            {showTabBar && tabs.length > 1 && (
                <div className="flex items-center gap-1.5 border-b pb-2" style={{ borderColor: 'var(--border-subtle)' }}>
                    {tabs.map((tab) => {
                        const active = tab.id === activeTabId;
                        return (
                            <Button
                                key={tab.id}
                                type="button"
                                variant="secondary"
                                size="auto"
                                onClick={() => setActiveTabId(tab.id)}
                                className="!h-7 !px-2.5 !py-0 text-xs rounded-md"
                                style={active
                                    ? { color: 'var(--accent-secondary)', borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)' }
                                    : { color: 'var(--text-muted)' }}
                            >
                                {tab.title}
                            </Button>
                        );
                    })}
                </div>
            )}

            {sectionGroups.length === 0 ? (
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    No custom settings are available for this tab.
                </div>
            ) : (
                <div className="space-y-2.5">
                    {sectionGroups.map((section) => {
                        const cardGroups = new Map<string, typeof section.fields>();
                        section.fields.forEach((field) => {
                            const cardId = field.placement?.cardId ?? 'general';
                            const existing = cardGroups.get(cardId);
                            if (existing) {
                                existing.push(field);
                            } else {
                                cardGroups.set(cardId, [field]);
                            }
                        });

                        const cards = Array.from(cardGroups.entries())
                            .map(([cardId, fields]) => ({
                                cardId,
                                cardTitle: cardById.get(cardId)?.title ?? 'General',
                                cardOrder: cardById.get(cardId)?.order ?? 0,
                                fields: [...fields].sort((a, b) => (a.placement?.order ?? 0) - (b.placement?.order ?? 0)),
                            }))
                            .sort((a, b) => a.cardOrder - b.cardOrder || a.cardTitle.localeCompare(b.cardTitle));

                        return (
                            <div
                                key={section.sectionId}
                                className={replacementMode ? 'flex min-h-0 flex-1 flex-col gap-2.5' : 'space-y-2.5'}
                            >
                                {!replacementMode && (
                                    <div className="ui-meta font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                                        {section.sectionTitle}
                                    </div>
                                )}
                                {cards.map((card) => {
                                    const renderedKeys = new Set<string>();

                                    /** One plugin field's control, drawn the way its kind asks for. */
                                    const renderFieldControl = (field: LocalMaterialFieldSchema) => {
                                        const fieldValue = Object.prototype.hasOwnProperty.call(valuesForOutput, field.key)
                                            ? valuesForOutput[field.key]
                                            : field.defaultValue;
                                        const sanitizedFieldValue = (field.kind === 'number' || field.kind === 'integer')
                                            ? sanitizePluginNumericValue(field as PluginNumericFieldSchema, Number(fieldValue))
                                            : fieldValue;

                                        if (field.splitWithKey) {
                                            const pairedField = card.fields.find((candidate) => candidate.key === field.splitWithKey);
                                            if (pairedField) {
                                                const pairedValue = Object.prototype.hasOwnProperty.call(valuesForOutput, pairedField.key)
                                                    ? valuesForOutput[pairedField.key]
                                                    : pairedField.defaultValue;
                                                const sanitizedPairedValue = (pairedField.kind === 'number' || pairedField.kind === 'integer')
                                                    ? sanitizePluginNumericValue(pairedField as PluginNumericFieldSchema, Number(pairedValue))
                                                    : pairedValue;
                                                renderedKeys.add(field.key);
                                                renderedKeys.add(pairedField.key);
                                                return (
                                                    <LabeledTwoStageNumberInput
                                                        key={field.key}
                                                        label={field.label}
                                                        helpText={field.description}
                                                        disabled={field.disabled}
                                                        firstValue={Number(sanitizedFieldValue)}
                                                        secondValue={Number(sanitizedPairedValue)}
                                                        firstMin={field.min}
                                                        firstMax={field.max}
                                                        firstStep={field.step}
                                                        firstTag={field.tag}
                                                        firstColor={field.color}
                                                        secondMin={pairedField.min}
                                                        secondMax={pairedField.max}
                                                        secondStep={pairedField.step}
                                                        secondTag={pairedField.tag}
                                                        secondColor={pairedField.color}
                                                        onFirstChange={(next) => {
                                                            const clamped = sanitizePluginNumericValue(field as PluginNumericFieldSchema, next);
                                                            setFieldValue(field.key, clamped);
                                                        }}
                                                        onSecondChange={(next) => {
                                                            const clamped = sanitizePluginNumericValue(pairedField as PluginNumericFieldSchema, next);
                                                            setFieldValue(pairedField.key, clamped);
                                                        }}
                                                    />
                                                );
                                            }
                                        }

                                        if (field.kind === 'spacer') {
                                            return <div key={field.key} />;
                                        }

                                        if (field.kind === 'boolean') {
                                            return (
                                                <LabeledToggleInput
                                                    key={field.key}
                                                    label={field.label}
                                                    helpText={field.description}
                                                    checked={Boolean(fieldValue)}
                                                    disabled={field.disabled}
                                                    onChange={(next) => setFieldValue(field.key, next)}
                                                />
                                            );
                                        }

                                        if (field.kind === 'textfield') {
                                            const previewLines = (field.previewKeys ?? [])
                                                .map((key) => {
                                                    const source = adapter.fields.find((candidate) => candidate.key === key);
                                                    if (!source) return null;
                                                    const raw = Object.prototype.hasOwnProperty.call(valuesForOutput, key)
                                                        ? valuesForOutput[key]
                                                        : source.defaultValue;
                                                    return `${key} = ${String(raw)}`;
                                                })
                                                .filter((line): line is string => line !== null);
                                            return (
                                                <LabeledTextField
                                                    key={field.key}
                                                    label={field.label}
                                                    helpText={field.description}
                                                    disabled={field.disabled}
                                                    value={String(fieldValue)}
                                                    previewLines={previewLines}
                                                    previewLabel={field.previewLabel}
                                                    onChange={(next) => setFieldValue(field.key, next)}
                                                />
                                            );
                                        }

                                        if (field.kind === 'select' && Array.isArray(field.options) && field.options.length > 0) {
                                            return (
                                                <SelectDropdown
                                                    key={field.key}
                                                    label={field.label}
                                                    value={String(fieldValue)}
                                                    disabled={field.disabled}
                                                    onChange={(nextValue) => setFieldValue(field.key, nextValue)}
                                                    options={field.options.map((option) => ({
                                                        value: option.value,
                                                        label: option.label,
                                                    }))}
                                                    className="space-y-1 block"
                                                    labelClassName="font-medium"
                                                    selectClassName="w-full h-[36px] px-2.5 pr-10 leading-tight text-sm"
                                                />
                                            );
                                        }

                                        if (field.kind === 'number' || field.kind === 'integer') {
                                            return (
                                                <LabeledNumberInput
                                                    key={field.key}
                                                    label={field.label}
                                                    helpText={field.description}
                                                    tag={field.tag}
                                                    color={field.color}
                                                    disabled={field.disabled}
                                                    value={Number(sanitizedFieldValue)}
                                                    onChange={(next) => {
                                                        const clamped = sanitizePluginNumericValue(field as PluginNumericFieldSchema, next);
                                                        setFieldValue(field.key, clamped);
                                                    }}
                                                />
                                            );
                                        }

                                        return (
                                            <LabeledInput
                                                key={field.key}
                                                label={field.label}
                                                helpText={field.description}
                                                disabled={field.disabled}
                                                value={String(fieldValue)}
                                                onChange={(next) => setFieldValue(field.key, next)}
                                            />
                                        );
                                    };

                                    const hasTextField = card.fields.some((entry) => entry.kind === 'textfield');
                                    const growsForTextField = replacementMode && hasTextField;
                                    return (
                                        <div
                                            key={`${section.sectionId}-${card.cardId}`}
                                            className={`rounded-xl border p-3${growsForTextField ? ' flex min-h-0 flex-1 flex-col' : ''}`}
                                            style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}
                                        >
                                            <div className="ui-meta font-semibold uppercase tracking-wide mb-2" style={{ color: 'var(--text-muted)' }}>{card.cardTitle}</div>
                                            <div className={`grid grid-cols-1 md:grid-cols-2 gap-2${growsForTextField ? ' min-h-0 flex-1 auto-rows-[minmax(0,1fr)]' : ''}`}>
                                                {card.fields.map((field) => {
                                                    if (renderedKeys.has(field.key)) return null;

                                                    // A field with a `rowKey` claims one row for every field
                                                    // of the card sharing it: one column per member, taken
                                                    // across the card rather than inside the two-column grid,
                                                    // its width the member's `rowWeight`. Each member is marked
                                                    // rendered here, so a pair a member collapses claims its
                                                    // partner's column too.
                                                    const rowMembers = field.rowKey
                                                        ? card.fields.filter((candidate) => candidate.rowKey === field.rowKey)
                                                        : null;

                                                    const cells: React.ReactNode[] = [];
                                                    const weights: number[] = [];
                                                    (rowMembers ?? [field]).forEach((member) => {
                                                        if (renderedKeys.has(member.key)) return;
                                                        renderedKeys.add(member.key);
                                                        cells.push(renderFieldControl(member));
                                                        weights.push(member.rowWeight ?? 1);
                                                    });

                                                    if (!rowMembers) return cells[0];

                                                    return (
                                                        <div
                                                            key={field.key}
                                                            className="grid gap-2 md:col-span-2"
                                                            style={{ gridTemplateColumns: weights.map((weight) => `${weight}fr`).join(' ') }}
                                                        >
                                                            {cells}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

// ─── PluginLocalMaterialSettingsMetaTab ───────────────────────────────────────

type PluginLocalMaterialSettingsMetaTabProps = {
    outputFormat: string;
    settingsMode?: string;
    adapter: ProfileLocalMaterialSettingsAdapter | null;
    localSettingsByOutput: LocalSettingsByOutputDraft;
    onChange: React.Dispatch<React.SetStateAction<LocalSettingsByOutputDraft>>;
};

/**
 * The plugin fields a format files on the profile's own Meta tab.
 *
 * A format that records something about the file rather than the print declares
 * its sections and cards with `tabId: 'meta'` and places the fields there. That
 * keeps the format's metadata beside the profile identity instead of behind a
 * second tab that reads like the profile's own. A format that places nothing on
 * that tab renders nothing here, so the Meta tab keeps its stock body.
 */
export function PluginLocalMaterialSettingsMetaTab({
    outputFormat,
    settingsMode,
    adapter,
    localSettingsByOutput,
    onChange,
}: PluginLocalMaterialSettingsMetaTabProps) {
    const hasMetaFields = (adapter?.fields ?? []).some((field) => field.placement?.tabId === 'meta');
    if (!adapter || !hasMetaFields) return null;

    return (
        <PluginLocalMaterialSettingsSections
            outputFormat={outputFormat}
            settingsMode={settingsMode}
            adapter={adapter}
            localSettingsByOutput={localSettingsByOutput}
            onChange={onChange}
            replacementMode
            activeTabId="meta"
            showTabBar={false}
        />
    );
}

// ─── ReplacementMaterialEditorShell ───────────────────────────────────────────

type ReplacementMaterialEditorShellProps = {
    tabs: Array<{ id: string; title: string; order: number }>;
    activeTabId: string;
    onActiveTabChange: (tabId: string) => void;
    draft: MaterialDraft;
    onDraftChange: React.Dispatch<React.SetStateAction<MaterialDraft>>;
    printerDitherBitDepth?: number | null;
    printerPanelBitDepth?: number | null;
    isMultiTankPrinter?: boolean;
    activeTabStyle?: React.CSSProperties;
    outputFormat: string;
    settingsMode?: string;
    adapter: ReturnType<typeof getProfileLocalMaterialSettingsAdapter> | null;
    localSettingsByOutput: LocalSettingsByOutputDraft;
    onLocalSettingsByOutputChange: React.Dispatch<React.SetStateAction<LocalSettingsByOutputDraft>>;
    printerProfiles?: Array<{ id: string; name: string }>;
    shareablePrinterIds?: string[];
    ownerPrinterId?: string;
};

export function ReplacementMaterialEditorShell({
    tabs,
    activeTabId,
    onActiveTabChange,
    draft,
    onDraftChange,
    printerDitherBitDepth = null,
    printerPanelBitDepth = null,
    isMultiTankPrinter = false,
    outputFormat,
    activeTabStyle,
    settingsMode,
    adapter,
    localSettingsByOutput,
    onLocalSettingsByOutputChange,
    printerProfiles,
    shareablePrinterIds,
    ownerPrinterId,
}: ReplacementMaterialEditorShellProps) {
    const measureRootRef = React.useRef<HTMLDivElement | null>(null);
    const [minBodyHeight, setMinBodyHeight] = React.useState<number | null>(null);

    const renderTabBody = React.useCallback((tabId: string) => {
        if (tabId === 'meta') {
            return (
                <>
                    <MaterialProfileIdentitySection
                        draft={draft}
                        onChange={onDraftChange}
                        printerProfiles={printerProfiles}
                        shareablePrinterIds={shareablePrinterIds}
                        ownerPrinterId={ownerPrinterId}
                    />
                    <PluginLocalMaterialSettingsMetaTab
                        outputFormat={outputFormat}
                        settingsMode={settingsMode}
                        adapter={adapter}
                        localSettingsByOutput={localSettingsByOutput}
                        onChange={onLocalSettingsByOutputChange}
                    />
                </>
            );
        }

        if (tabId === 'anti-aliasing') {
            return (
                <MaterialAntiAliasingSection
                    draft={draft}
                    onChange={onDraftChange}
                    printerDitherBitDepth={printerDitherBitDepth}
                    printerPanelBitDepth={printerPanelBitDepth}
                    isMultiTankPrinter={isMultiTankPrinter}
                />
            );
        }

        return (
            <PluginLocalMaterialSettingsSections
                outputFormat={outputFormat}
                settingsMode={settingsMode}
                adapter={adapter}
                localSettingsByOutput={localSettingsByOutput}
                onChange={onLocalSettingsByOutputChange}
                replacementMode
                activeTabId={tabId}
                showTabBar={false}
            />
        );
    }, [adapter, draft, isMultiTankPrinter, localSettingsByOutput, onDraftChange, onLocalSettingsByOutputChange, outputFormat, ownerPrinterId, printerDitherBitDepth, printerPanelBitDepth, printerProfiles, settingsMode, shareablePrinterIds]);

    React.useLayoutEffect(() => {
        const root = measureRootRef.current;
        if (!root) return;

        const heights = Array.from(root.querySelectorAll<HTMLElement>('[data-measure-tab-body]'))
            .map((element) => element.getBoundingClientRect().height)
            .filter((height) => Number.isFinite(height) && height > 0);

        const nextHeight = heights.length > 0 ? Math.ceil(Math.max(...heights)) : null;
        setMinBodyHeight((prev) => (prev === nextHeight ? prev : nextHeight));
    });

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex items-center gap-1.5 border-b pb-2" style={{ borderColor: 'var(--border-subtle)' }}>
                {tabs.map((tab) => {
                    const active = activeTabId === tab.id;
                    return (
                        <Button
                            key={tab.id}
                            type="button"
                            variant="secondary"
                            size="auto"
                            onClick={() => onActiveTabChange(tab.id)}
                            className="!h-7 !px-2.5 !py-0 text-xs rounded-md"
                            style={active
                                ? (activeTabStyle ?? { color: 'var(--accent-secondary)', borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)' })
                                : { color: 'var(--text-muted)' }}
                        >
                            {tab.title}
                        </Button>
                    );
                })}
            </div>

            <div className="relative flex min-h-0 flex-1 flex-col" style={minBodyHeight ? { minHeight: `${minBodyHeight}px` } : undefined}>
                <div className="flex min-h-0 flex-1 flex-col gap-2.5" data-measure-tab-body>
                    {renderTabBody(activeTabId)}
                </div>

                <div ref={measureRootRef} aria-hidden="true" className="absolute inset-0 pointer-events-none invisible overflow-hidden" style={{ width: '100%' }}>
                    {tabs.map((tab) => (
                        <div key={tab.id} className="space-y-3" data-measure-tab-body>
                            {renderTabBody(tab.id)}
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
