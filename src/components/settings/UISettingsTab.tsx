import React from 'react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import { Trans } from '@lingui/react/macro';
import { Palette } from 'lucide-react';
import { OrganicCutColorsSection } from '@/features/organicCut';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { Button, ColorSwatchInput, SegmentedControl, Select } from '@/components/atoms';
import type { ThemeCustomColors, ThemePreference, ThemePreset, ThemeProfile } from '@/components/settings/themeCustomizations';

type ThemeColorField = {
	key: keyof ThemeCustomColors;
	label: MessageDescriptor;
	description: MessageDescriptor;
	placeholder: string;
};

type ThemeColorSection = {
	id: string;
	title: MessageDescriptor;
	description: MessageDescriptor;
	rows: ThemeColorField[];
};

const THEME_COLOR_SECTIONS: ThemeColorSection[] = [
	{
		id: 'foundation',
		title: msg`Foundation surfaces`,
		description: msg`Core app backgrounds and panel surfaces.`,
		rows: [
			{ key: 'background', label: msg`App background`, description: msg`Outer app frame and page background.`, placeholder: '#0b0f14' },
			{ key: 'foreground', label: msg`App foreground`, description: msg`Top-level body text fallback color.`, placeholder: '#e6ebf2' },
			{ key: 'surface0', label: msg`Surface 0`, description: msg`Main modal and panel base surface.`, placeholder: '#111216' },
			{ key: 'surface1', label: msg`Surface 1`, description: msg`Raised cards, tool panes, and section fills.`, placeholder: '#1a1b21' },
			{ key: 'surface2', label: msg`Surface 2`, description: msg`Secondary tiles and inset controls.`, placeholder: '#23252e' },
		],
	},
	{
		id: 'content',
		title: msg`Content contrast`,
		description: msg`Typography, borders, and neutral UI signals.`,
		rows: [
			{ key: 'textStrong', label: msg`Text strong`, description: msg`Primary headings and high-contrast labels.`, placeholder: '#f8f8fb' },
			{ key: 'textMuted', label: msg`Text muted`, description: msg`Supporting labels, hints, and metadata.`, placeholder: '#c3c7cf' },
			{ key: 'indicator', label: msg`Indicator`, description: msg`Neutral dots, markers, and status indicators.`, placeholder: '#c3c7cf' },
			{ key: 'borderSubtle', label: msg`Border subtle`, description: msg`Low-contrast panel and input outlines.`, placeholder: '#272a33' },
			{ key: 'borderStrong', label: msg`Border strong`, description: msg`Higher-contrast structural dividers.`, placeholder: '#353944' },
		],
	},
	{
		id: 'brand-primary',
		title: msg`Primary brand accent`,
		description: msg`Primary action styling, highlights, and key brand colors.`,
		rows: [
			{ key: 'accent', label: msg`Accent`, description: msg`Primary highlight, active icons, and focus color.`, placeholder: '#ec2a77' },
			{ key: 'accentHover', label: msg`Accent hover`, description: msg`Hover/pressed state for primary accent actions.`, placeholder: '#d81d67' },
			{ key: 'primaryButtonSurface', label: msg`Primary button surface`, description: msg`Filled primary buttons and pills.`, placeholder: '#c11f61' },
			{ key: 'accentContrast', label: msg`Accent contrast`, description: msg`Text/icons shown on primary accent fills.`, placeholder: '#fff6ff' },
			{ key: 'topbarAccent', label: msg`Top bar accent`, description: msg`Glow and accent wash used by the app bar.`, placeholder: '#ec2a77' },
		],
	},
	{
		id: 'brand-secondary',
		title: msg`Secondary brand accent`,
		description: msg`Secondary action styling, complementary highlights, and secondary brand colors.`,
		rows: [
			{ key: 'accentSecondary', label: msg`Accent secondary`, description: msg`Secondary accent and approved-action color.`, placeholder: '#baf72e' },
			{ key: 'accentSecondaryHover', label: msg`Secondary hover`, description: msg`Hover/pressed state for green actions.`, placeholder: '#a6df29' },
			{ key: 'secondaryButtonSurface', label: msg`Secondary button surface`, description: msg`Filled secondary buttons and badges.`, placeholder: '#9bcc26' },
			{ key: 'accentSecondaryContrast', label: msg`Secondary contrast`, description: msg`Text/icons shown on green fills.`, placeholder: '#182106' },
		],
	},
	{
		id: 'scene',
		title: msg`Scene accents`,
		description: msg`3D view gradient treatment and scene chrome.`,
		rows: [
			{ key: 'sceneGradientRadial', label: msg`3D radial glow`, description: msg`Radial color bloom in the scene backdrop.`, placeholder: '#ff37aa' },
			{ key: 'sceneGradientLinearStart', label: msg`3D gradient top`, description: msg`Top stop of the linear scene gradient.`, placeholder: '#ff37aa' },
			{ key: 'sceneGradientLinearMid', label: msg`3D gradient mid`, description: msg`Middle stop of the linear scene gradient.`, placeholder: '#6f33ff' },
		],
	},
	{
		id: 'status',
		title: msg`Semantic status colors`,
		description: msg`Feedback colors for success and destructive actions.`,
		rows: [
			{ key: 'success', label: msg`Success`, description: msg`Success states, confirmations, and healthy signals.`, placeholder: '#2eb67d' },
			{ key: 'danger', label: msg`Danger`, description: msg`Destructive actions, warnings, and errors.`, placeholder: '#e45454' },
		],
	},
];

// Mesh selection/hover tint, on their own sub-tab: they are theme entries (so
// presets can set them individually) rather than part of the core UI token set.
const MESH_HIGHLIGHT_COLOR_FIELDS: ThemeColorField[] = [
	{ key: 'meshSelectionColor', label: msg`Selection color`, description: msg`Tint applied to selected models.`, placeholder: '#ec2a77' },
	{ key: 'meshHoverColor', label: msg`Hover color`, description: msg`Tint applied to hovered models.`, placeholder: '#ec2a77' },
];

interface UISettingsTabProps {
	themeProfiles: ThemeProfile[];
	themePreset: ThemePreset;
	onThemePresetChange: (preset: ThemePreset) => void;
	themePreference: ThemePreference;
	onThemePreferenceChange: (preference: ThemePreference) => void;
	themeColors: ThemeCustomColors;
	onThemeColorChange: (key: keyof ThemeCustomColors, value: string) => void;
	isBuiltInThemePreset: boolean;
	isCustomThemeDirty: boolean;
	isThemeResetDirty: boolean;
	onCreateCustomThemeFromPreset: () => void;
	onRequestSaveCustomTheme: () => void;
	onRequestRenameCustomTheme: () => void;
	onRequestDeleteCustomTheme: () => void;
	onExportTheme: () => void;
	onImportTheme: (file?: File) => void | Promise<void>;
	onResetThemeColors: () => void;
}

export function UISettingsTab({
	themeProfiles,
	themePreset,
	onThemePresetChange,
	themePreference,
	onThemePreferenceChange,
	themeColors,
	onThemeColorChange,
	isBuiltInThemePreset,
	isCustomThemeDirty,
	isThemeResetDirty,
	onCreateCustomThemeFromPreset,
	onRequestSaveCustomTheme,
	onRequestRenameCustomTheme,
	onRequestDeleteCustomTheme,
	onExportTheme,
	onImportTheme,
	onResetThemeColors,
}: UISettingsTabProps) {
	const { _ } = useLingui();
	const importInputRef = React.useRef<HTMLInputElement | null>(null);
	const [pendingPickerColors, setPendingPickerColors] = React.useState<Partial<Record<keyof ThemeCustomColors, string>>>({});
	const [themeTab, setThemeTab] = React.useState<'general' | 'mesh' | 'cut'>('general');

	const builtInProfiles = themeProfiles.filter((profile) => profile.isBuiltIn);
	const customProfiles = themeProfiles.filter((profile) => !profile.isBuiltIn);
	const accentSecondaryActionStyle92: React.CSSProperties = {
		color: 'var(--accent-secondary-action-color)',
		borderColor: 'var(--accent-secondary-action-border)',
		background: 'var(--accent-secondary-action-bg-92)',
	};
	const dangerActionStyle92: React.CSSProperties = {
		color: 'var(--danger)',
		borderColor: 'color-mix(in srgb, var(--danger), var(--border-subtle) 40%)',
		background: 'color-mix(in srgb, var(--danger), var(--surface-1) 92%)',
	};
	const mutedActionStyle92: React.CSSProperties = {
		color: 'var(--text-muted)',
		borderColor: 'var(--border-subtle)',
		background: 'var(--surface-1)',
	};

	const themePresetOptions = [
		...builtInProfiles.map((profile) => ({
			value: profile.id as ThemePreset,
			label: profile.name,
			rightContent: _(msg`Built-in`),
		})),
		...customProfiles.map((profile) => ({
			value: profile.id as ThemePreset,
			label: profile.name,
			rightContent: _(msg`Custom`),
		})),
	];

	const handleImportInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = '';
		if (!file) return;
		void onImportTheme(file);
	};

	const handleImportTheme = React.useCallback(() => {
		if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
			void onImportTheme();
			return;
		}
		importInputRef.current?.click();
	}, [onImportTheme]);

	const clearPendingThemeColorPicker = React.useCallback((key: keyof ThemeCustomColors) => {
		setPendingPickerColors((prev) => {
			if (!(key in prev)) return prev;
			const next = { ...prev };
			delete next[key];
			return next;
		});
	}, []);

	const handleThemeColorPickerDraftChange = React.useCallback((key: keyof ThemeCustomColors, value: string) => {
		setPendingPickerColors((prev) => ({
			...prev,
			[key]: value,
		}));
	}, []);

	const commitThemeColorPickerChange = React.useCallback((key: keyof ThemeCustomColors) => {
		const pendingValue = pendingPickerColors[key];
		if (!pendingValue) return;

		if (pendingValue !== themeColors[key]) {
			onThemeColorChange(key, pendingValue);
		}

		clearPendingThemeColorPicker(key);
	}, [clearPendingThemeColorPicker, onThemeColorChange, pendingPickerColors, themeColors]);

	const getDisplayThemeColor = React.useCallback((key: keyof ThemeCustomColors) => {
		return pendingPickerColors[key] ?? themeColors[key];
	}, [pendingPickerColors, themeColors]);

	const renderColorField = (row: ThemeColorField) => (
		<div
			key={row.key}
			className="rounded-md border px-2 py-1.5"
			style={{
				borderColor: 'var(--border-subtle)',
				background: 'color-mix(in srgb, var(--surface-0), transparent 8%)',
			}}
			title={_(row.description)}
		>
			<div className="grid grid-cols-[minmax(0,1fr)_10.75rem] items-center gap-2.5">
				<div className="min-w-0">
					<label className="block truncate text-xs font-semibold" style={{ color: 'var(--text-strong)' }}>
						{_(row.label)}
					</label>
				</div>
				<div className="flex min-w-0 items-center gap-1.5">
					<ColorSwatchInput
						value={getDisplayThemeColor(row.key)}
						onChange={(next) => handleThemeColorPickerDraftChange(row.key, next)}
						onBlur={() => commitThemeColorPickerChange(row.key)}
						className="h-7 w-8"
					/>
					<input
						type="text"
						value={getDisplayThemeColor(row.key)}
						onChange={(event) => {
							clearPendingThemeColorPicker(row.key);
							onThemeColorChange(row.key, event.target.value);
						}}
						className="ui-input h-7 min-w-0 flex-1 text-xs"
						placeholder={row.placeholder}
					/>
				</div>
			</div>
		</div>
	);

	return (
		<div className="space-y-2.5">
			<section
				className="rounded-xl border p-2.5"
				style={{
					background: 'var(--surface-1)',
					borderColor: 'var(--border-subtle)',
				}}
			>
				<div className="mb-2 flex items-start gap-2">
					<span
						className="inline-flex h-8 w-8 items-center justify-center rounded-md border shrink-0"
						style={{
							borderColor: 'var(--border-subtle)',
							background: 'color-mix(in srgb, var(--surface-2), transparent 8%)',
						}}
					>
						<Palette className="h-4 w-4" style={{ color: 'var(--accent)' }} />
					</span>
					<div className="flex-1">
						<h3 className="text-xs font-semibold" style={{ color: 'var(--text-strong)' }}>
							<Trans>Theme</Trans>
						</h3>
						<p className="mt-0.5 text-xs leading-snug" style={{ color: 'var(--text-muted)' }}>
							<Trans>Preview is live. <span className="font-semibold">Apply</span> saves it.</Trans>
						</p>
					</div>
				</div>

				<div className="grid gap-2 md:grid-cols-2">
					<div className="rounded-lg border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)' }}>
						<label className="mb-1 block text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
							<Trans>Theme preset</Trans>
						</label>
						<SelectDropdown<ThemePreset>
							value={themePreset}
							options={themePresetOptions}
							onChange={(nextPreset) => onThemePresetChange(nextPreset)}
							selectClassName="!h-8 text-xs !leading-none"
							menuClassName="max-w-[28rem]"
							menuFooterDivider
							menuFooterAction={{
								label: _(msg`+ New Theme`),
								onClick: onCreateCustomThemeFromPreset,
								tone: 'accent',
							}}
						/>
					</div>

					<div className="rounded-lg border p-2.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-2)', opacity: isBuiltInThemePreset ? 0.5 : 1 }}>
						<label className="mb-1 block text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
							<Trans>Color scheme</Trans>
						</label>
						<Select
							value={themePreference}
							onChange={(event) => onThemePreferenceChange(event.target.value as ThemePreference)}
							disabled={isBuiltInThemePreset}
						>
							<option value="dark">{_(msg`Dark`)}</option>
							<option value="light">{_(msg`Light`)}</option>
						</Select>
					</div>
				</div>

				<input
					ref={importInputRef}
					type="file"
					accept=".json,application/json"
					onChange={handleImportInputChange}
					className="hidden"
				/>
				<div className="mt-2 flex flex-wrap items-center justify-between gap-2">
					{isBuiltInThemePreset ? (
							<>
								<div className="flex flex-wrap items-center gap-1.5">
									<Button
										type="button"
										onClick={handleImportTheme}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
									>
										<Trans>Import</Trans>
									</Button>
								</div>
								<div className="ml-auto flex flex-wrap items-center gap-1.5">
									<Button
										type="button"
										onClick={onResetThemeColors}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
										style={isThemeResetDirty ? undefined : mutedActionStyle92}
										disabled={!isThemeResetDirty}
										title={isThemeResetDirty ? _(msg`Reset current theme edits to selected preset values`) : _(msg`No theme changes to reset`)}
									>
										<Trans>Reset</Trans>
									</Button>
								</div>
							</>
						) : (
							<>
								<div className="flex flex-wrap items-center gap-1.5">
									<Button
										type="button"
										onClick={onRequestSaveCustomTheme}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
										style={isCustomThemeDirty ? accentSecondaryActionStyle92 : mutedActionStyle92}
										disabled={!isCustomThemeDirty}
										title={isCustomThemeDirty ? _(msg`Save current custom theme changes`) : _(msg`No unsaved custom theme changes`)}
									>
										<Trans>Save</Trans>
									</Button>
									<Button
										type="button"
										onClick={onRequestRenameCustomTheme}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
									>
										<Trans>Rename</Trans>
									</Button>
									<Button
										type="button"
										onClick={onExportTheme}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
									>
										<Trans>Export</Trans>
									</Button>
									<Button
										type="button"
										onClick={handleImportTheme}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
									>
										<Trans>Import</Trans>
									</Button>
								</div>
								<div className="ml-auto flex flex-wrap items-center gap-1.5">
									<Button
										type="button"
										onClick={onResetThemeColors}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
										style={isThemeResetDirty ? undefined : mutedActionStyle92}
										disabled={!isThemeResetDirty}
										title={isThemeResetDirty ? _(msg`Reset current theme edits to selected preset values`) : _(msg`No theme changes to reset`)}
									>
										<Trans>Reset</Trans>
									</Button>
									<Button
										type="button"
										onClick={onRequestDeleteCustomTheme}
										variant="secondary"
										size="auto"
										className="!h-8 !px-2.5 !py-0 text-xs"
										style={dangerActionStyle92}
									>
										<Trans>Delete</Trans>
									</Button>
								</div>
							</>
						)}
					</div>
	</section>

			<div className="flex items-center gap-1.5 border-b pb-2" style={{ borderColor: 'var(--border-subtle)' }}>
				{([
					{ id: 'general', title: msg`General UI` },
					{ id: 'mesh', title: msg`Mesh Highlights` },
					{ id: 'cut', title: msg`Cutting Tool` },
				] as const).map((tab) => (
					<button
						key={tab.id}
						type="button"
						onClick={() => setThemeTab(tab.id)}
						className="ui-button ui-button-secondary !h-7 !px-2.5 !py-0 text-xs rounded-md"
						style={themeTab === tab.id
							? { color: 'var(--accent-secondary)', borderColor: 'color-mix(in srgb, var(--accent-secondary), var(--border-subtle) 42%)' }
							: { color: 'var(--text-muted)' }}
					>
						{_(tab.title)}
					</button>
				))}
			</div>

			<div style={{ display: themeTab === 'general' ? undefined : 'none' }}>
			<div className="grid gap-2.5 xl:grid-cols-2">
				{THEME_COLOR_SECTIONS.map((section) => (
					<section
						key={section.id}
						className="rounded-xl border p-2.5"
						style={{
							borderColor: 'var(--border-subtle)',
							background: 'var(--surface-1)',
						}}
					>
						<div className="mb-2">
							<h4 className="text-[12px] font-semibold" style={{ color: 'var(--text-strong)' }}>
								{_(section.title)}
							</h4>
							<p className="mt-0.5 text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
								{_(section.description)}
							</p>
						</div>
						<div className="space-y-1.5">
							{section.rows.map(renderColorField)}
						</div>
					</section>
				))}
			</div>
			</div>

			<div style={{ display: themeTab === 'mesh' ? undefined : 'none' }}>
				<section
					className="rounded-xl border p-2.5"
					style={{
						borderColor: 'var(--border-subtle)',
						background: 'var(--surface-1)',
					}}
				>
					<div className="mb-2">
						<h4 className="text-[12px] font-semibold" style={{ color: 'var(--text-strong)' }}>
							<Trans>Mesh Highlights</Trans>
						</h4>
						<p className="mt-0.5 text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
							<Trans>Selection and hover tint for models in the 3D view. Also editable from the Mesh tab, which mirrors these two theme colors.</Trans>
						</p>
					</div>
					<div className="grid gap-1.5 md:grid-cols-2">
						{MESH_HIGHLIGHT_COLOR_FIELDS.map(renderColorField)}
					</div>
				</section>
			</div>

			<div style={{ display: themeTab === 'cut' ? undefined : 'none' }}>
				<OrganicCutColorsSection />
			</div>
		</div>
	);
}
