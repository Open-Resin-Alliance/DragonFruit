"use client";

/**
 * The body of the Auto Support settings dialog: one scrolling surface of field
 * cards, the preset strip above them, and the dialog's footer.
 *
 * It is deliberately presentational — the draft it edits plus the last run's
 * diagnostics arrive as props and it owns no settings state — so the panel shell
 * can keep the dialog, the draft and the reports where they already were. Which
 * control belongs to which section is the catalogue in `autoSupportPanelTabs.ts`,
 * not this file.
 *
 * Two layout rules are load-bearing:
 *
 * - Two tabs: `General` (the whole run policy, one card per section in reading
 *   order) and `Advanced` (the debug switches plus calibration). The split keeps
 *   the diagnostics out of a run's way without hiding the policy. The cards used
 *   to share a 2-column grid, where every card stretched to its row's height: a
 *   three-field section was drawn as tall as its seven-field neighbour, and that
 *   empty card was most of the dialog. Under a tab each card sizes to its own
 *   fields and the fields get the dialog's full width (up to four per row).
 * - The tab strip is the only navigation in the dialog. There is no second axis
 *   (no rail, no disclosure): `AUTO_SUPPORT_TABS` orders the sections by the
 *   question a user is asking, and Diagnostics / calibration get tabs of their
 *   own instead of sitting under the policy on every visit.
 */
import React from 'react';
import { Bug, SlidersHorizontal } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { CSSProperties } from 'react';
import { LabeledNumberInput, LabeledToggleInput } from '@/components/settings/profileFormAtoms';
import type { AutoSupportSettings, AutoSupportDiagnosticKey } from '@/supports/autoSupport';
import { AutoSupportPresetSelector, AutoSupportSettingsFooterActions } from './AutoSupportPresets';
import { AutoSupportIslandCoverageField } from './AutoSupportIslandCoverageField';
import { AutoSupportSizingTierField } from './AutoSupportSizingTierField';
import { Tooltip } from '@/components/ui/Tooltip';
import {
  ADVANCED_CALIBRATION_KNOBS,
  ADVANCED_CALIBRATION_TOGGLE,
  AUTO_SUPPORT_ADVANCED_SECTION,
  AUTO_SUPPORT_FIELD_GROUPS,
  AUTO_SUPPORT_POLICY_SECTIONS,
  AUTO_SUPPORT_TABS,
  KNOB_BY_KEY,
  TOGGLE_BY_KEY,
  DEBUG_DIAGNOSTICS_HEADING,
  DIAGNOSTIC_TOGGLES,
  GRID_SPACING_DISABLED_HINT,
  LOCKED_PROFILE_HINT,
  type AutoSupportFieldRef,
  type AutoSupportSectionDef,
  type AutoSupportTabKey,
  type KnobDef,
  type ToggleDef,
} from './autoSupportPanelTabs';

/** The dialog's card, the material editor's shape: uppercase header, fields under it. */
const FIELD_CARD_STYLE: CSSProperties = {
  borderColor: 'var(--border-subtle)',
  background: 'var(--surface-2)',
};

/** The number of decimals a knob's step implies. */
const decimalsForStep = (step: number) => (step < 0.1 ? 2 : step < 1 ? 1 : 0);

/**
 * A field's value as the dialog will store it: inside the range the field offers,
 * rounded to the decimals its step implies. The settings store clamps to
 * `AUTO_SUPPORT_CONSTRAINTS` on write; this keeps a typed number from showing as
 * one value and landing as another.
 */
function normalizeFieldValue(min: number, max: number, step: number, raw: number): number {
  const clamped = Math.min(max, Math.max(min, raw));
  return Number(clamped.toFixed(decimalsForStep(step)));
}

/** One numeric knob: a labelled field with the stepper, never a slider. */
function NumberField({
  knob,
  draft,
  setDraft,
  locked,
  disabledHint,
}: {
  knob: KnobDef;
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  /** The active preset is a built-in, so this field cannot be edited. */
  locked?: boolean;
  /** Optional non-lock disabled reason (e.g. Grid Spacing while Grid Support Roots is off). */
  disabledHint?: string;
}) {
  const { _ } = useLingui();
  const hint = _(knob.hint);
  const label = _(knob.label);
  const isDisabled = Boolean(locked || disabledHint);
  // Locked, the field's help *is* the lock's: the ⓘ carries it for assistive tech,
  // the hover popover carries it for the pointer, and the browser's own `title` is
  // left off so there is one tooltip rather than two.
  const help = locked ? _(LOCKED_PROFILE_HINT) : (disabledHint ?? hint);

  const field = (
    <LabeledNumberInput
      label={label}
      // The unit rides inside the field (Support Studio's convention), so the label
      // is the name alone. A knob with no unit passes none, rather than an empty box.
      unit={knob.unit || undefined}
      helpText={help}
      title={isDisabled ? undefined : hint}
      disabled={isDisabled}
      value={draft[knob.key]}
      step={knob.step}
      onChange={(value) => setDraft((current) => ({
        ...current,
        [knob.key]: normalizeFieldValue(knob.min, knob.max, knob.step, value),
      }))}
    />
  );

  if (!isDisabled) return <div className="space-y-1">{field}</div>;
  // The app's own tooltip, on the whole field: a locked control is dead to the
  // pointer (hence `disabled:pointer-events-none` on it), so the wrapper is what
  // receives the hover. `[&>*]:w-full` is load-bearing: the wrapper is a flex
  // container, so without it the field's label would be a content-sized flex item and
  // the input would shrink to its intrinsic width.
  return <Tooltip content={help} fullWidth wrapperClassName="w-full [&>*]:w-full">{field}</Tooltip>;
}

/** One boolean knob, as the pill the material editor's switches use. */
function ToggleField({
  toggle,
  draft,
  setDraft,
  locked,
}: {
  toggle: ToggleDef;
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  /** The active preset is a built-in, so this field cannot be edited. */
  locked?: boolean;
}) {
  const { _ } = useLingui();
  const disabled = Boolean(locked);
  const hint = _(toggle.hint);
  const help = locked ? _(LOCKED_PROFILE_HINT) : hint;

  const field = (
    <LabeledToggleInput
      label={_(toggle.label)}
      helpText={help}
      title={locked ? undefined : help}
      disabled={disabled}
      checked={draft[toggle.key]}
      onChange={(next) => setDraft((current) => ({ ...current, [toggle.key]: next }))}
    />
  );

  if (!locked) return <div className="space-y-1">{field}</div>;
  // Same wrapper, same reason as the number field above: the tooltip's wrapper is a
  // flex container, so the child has to be told to fill it.
  return <Tooltip content={help} fullWidth wrapperClassName="w-full [&>*]:w-full">{field}</Tooltip>;
}

/** A card of fields: the section's uppercase header, its one-liner, and the field grid. */
function FieldCard({ section, children }: { section: AutoSupportSectionDef; children: React.ReactNode }) {
  const { _ } = useLingui();

  return (
    <section className="rounded-xl border p-3.5" style={FIELD_CARD_STYLE}>
      <div className="ui-meta font-semibold uppercase tracking-wide" title={_(section.hint)}>
        {_(section.label)}
      </div>
      <div className="mt-2.5 grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">{children}</div>
    </section>
  );
}

/** The diagnostics card: the debug switches, and the switch that puts the last
 *  run's report on the panel. */
function DiagnosticsCard({
  debugSimpleRender,
  onToggleDebugSimpleRender,
  diagnostics,
  onToggleDiagnostic,
  debugMode,
  onToggleDebugMode,
}: {
  debugSimpleRender: boolean;
  onToggleDebugSimpleRender: () => void;
  /** The diagnostic switches' current state, from the store: they are applied
   *  at once, so the draft is not their home. */
  diagnostics: Record<AutoSupportDiagnosticKey, boolean>;
  onToggleDiagnostic: (key: AutoSupportDiagnosticKey, enabled: boolean) => void;
  debugMode: boolean;
  onToggleDebugMode: () => void;
}) {
  const { _ } = useLingui();
  const simplifiedHint = _(msg`Debug: simplified support render — contact disks/cones plus line vectors instead of full shafts`);
  const debugModeHint = _(msg`Debug: show the last run's sizing factors and forest report in the panel`);

  return (
    <section className="rounded-xl border p-3.5" style={FIELD_CARD_STYLE}>
      <div className="ui-meta font-semibold uppercase tracking-wide">{_(DEBUG_DIAGNOSTICS_HEADING)}</div>

      <div className="mt-2.5 grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {DIAGNOSTIC_TOGGLES.map((toggle) => (
          <LabeledToggleInput
            key={toggle.key}
            label={_(toggle.label)}
            helpText={_(toggle.hint)}
            title={_(toggle.hint)}
            checked={diagnostics[toggle.key]}
            onChange={(next) => onToggleDiagnostic(toggle.key, next)}
          />
        ))}
        {/* Not an `autoSupport` key: a top-level render switch with its own updater. */}
        <LabeledToggleInput
          label={_(msg`Simplified`)}
          helpText={simplifiedHint}
          title={simplifiedHint}
          checked={debugSimpleRender}
          onChange={onToggleDebugSimpleRender}
        />
        {/* The report's own switch, beside the switches it belongs with. The
            report itself is read on the panel, where a run is started, so this
            toggle is all the dialog carries of it. Session state, not a setting:
            a view switch the panel owns, like the Debug button it replaces. */}
        <LabeledToggleInput
          label={_(msg`Debug Mode`)}
          helpText={debugModeHint}
          title={debugModeHint}
          checked={debugMode}
          onChange={onToggleDebugMode}
        />
      </div>
    </section>
  );
}

/** The six calibration fields plus their master switch, as one grid. */
function CalibrationFields({
  draft,
  setDraft,
  locked,
}: {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  locked?: boolean;
}) {
  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      <ToggleField toggle={ADVANCED_CALIBRATION_TOGGLE} draft={draft} setDraft={setDraft} locked={locked} />
      {ADVANCED_CALIBRATION_KNOBS.map((knob) => (
        <NumberField key={knob.key} knob={knob} draft={draft} setDraft={setDraft} locked={locked} />
      ))}
    </div>
  );
}

export type AutoSupportSettingsBodyProps = {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  debugSimpleRender: boolean;
  onToggleDebugSimpleRender: () => void;
  /** The diagnostic switches (`Origin Colors`, `No Brace`), from the store: they
   *  apply the moment they are toggled and never mark the dialog dirty. */
  diagnostics: Record<AutoSupportDiagnosticKey, boolean>;
  onToggleDiagnostic: (key: AutoSupportDiagnosticKey, enabled: boolean) => void;
  /** Whether the panel shows the last run's diagnostics. Session state the panel owns. */
  debugMode: boolean;
  onToggleDebugMode: () => void;
  /**
   * The active preset is a built-in, whose block the store refuses to save over.
   * Every policy field is then disabled and says why on hover: an edit made here
   * could never be kept, so the dialog does not collect one — `Duplicate` is the
   * way out, and it selects the copy it makes.
   *
   * The diagnostics stay live: they are view switches rather than run policy, they
   * are excluded from the preset's dirtiness, and needing one to read the scene has
   * nothing to do with which preset is selected.
   */
  presetLocked: boolean;
  /**
   * The tab the dialog opens on. Defaults to the first policy section; the panel
   * shell passes the last one it used, and the render tests drive this to cover
   * every tab without a DOM.
   */
  initialTab?: AutoSupportTabKey;
}

export function AutoSupportSettingsBody({
  draft,
  setDraft,
  debugSimpleRender,
  onToggleDebugSimpleRender,
  diagnostics,
  onToggleDiagnostic,
  debugMode,
  onToggleDebugMode,
  presetLocked,
  initialTab = 'general',
}: AutoSupportSettingsBodyProps) {
  const { _ } = useLingui();
  const [activeTab, setActiveTab] = React.useState<AutoSupportTabKey>(initialTab);
  const activeTabDef = AUTO_SUPPORT_TABS.find((tab) => tab.key === activeTab) ?? AUTO_SUPPORT_TABS[0];

  // One renderer for a catalogue field, so a card's arrangement lives in
  // `AUTO_SUPPORT_FIELD_GROUPS` rather than in this file's JSX order.
  const renderField = (field: AutoSupportFieldRef) => {
    switch (field.kind) {
      case 'islandCoverage':
        return (
          <AutoSupportIslandCoverageField
            key="islandCoverage"
            draft={draft}
            setDraft={setDraft}
            presetLocked={presetLocked}
          />
        );
      case 'sizingTier':
        return (
          <AutoSupportSizingTierField
            key="sizingTier"
            draft={draft}
            setDraft={setDraft}
            disabled={presetLocked}
          />
        );
      case 'toggle': {
        const toggle = TOGGLE_BY_KEY.get(field.key);
        return toggle ? (
          <ToggleField key={field.key} toggle={toggle} draft={draft} setDraft={setDraft} locked={presetLocked} />
        ) : null;
      }
      case 'knob': {
        const knob = KNOB_BY_KEY.get(field.key);
        // Grid Spacing is editable only while Grid Support Roots is on.
        const disabledHint = field.key === 'gridSpacingMm' && !presetLocked && !draft.gridSupportRoots
          ? _(GRID_SPACING_DISABLED_HINT)
          : undefined;
        return knob ? (
          <NumberField
            key={field.key}
            knob={knob}
            draft={draft}
            setDraft={setDraft}
            locked={presetLocked}
            disabledHint={disabledHint}
          />
        ) : null;
      }
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden custom-scrollbar p-4 space-y-5">
        <AutoSupportPresetSelector draft={draft} setDraft={setDraft} />

        {/* A tab owns a handful of section cards, not the whole dialog. The
            cards used to share a 2-column grid and stretch to their row's
            height: a three-field section was drawn as tall as its seven-field
            neighbour, and that empty card was most of the dialog. Grouping the
            cards under four question-shaped tabs keeps each card sized to its
            own fields, gives the fields the dialog's full width, and leaves a
            tab that fits one screen. */}
        {/* The two surfaces as selector cards, the settings modal's sidebar
            idiom laid out 2-up: icon, name and the one-line scope, with the open
            one tinted and ringed in the accent. */}
        <div
          className="grid grid-cols-2 gap-2"
          role="tablist"
          aria-label={_(msg`Auto-support settings sections`)}
        >
          {AUTO_SUPPORT_TABS.map((tab) => {
            const active = tab.key === activeTab;
            const Icon = tab.key === 'general' ? SlidersHorizontal : Bug;
            const tint = 'var(--accent)';
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                title={_(tab.title)}
                onClick={() => setActiveTab(tab.key)}
                className="flex items-center gap-2.5 rounded-md border px-3 py-2 text-left transition-all duration-150"
                style={active
                  ? {
                      borderColor: `color-mix(in srgb, ${tint}, var(--border-subtle) 35%)`,
                      background: `color-mix(in srgb, ${tint}, var(--surface-0) 88%)`,
                      boxShadow: `0 0 0 1px color-mix(in srgb, ${tint}, transparent 76%) inset`,
                    }
                  : {
                      borderColor: 'var(--border-subtle)',
                      background: 'var(--surface-1)',
                    }}
              >
                <Icon
                  className="h-5 w-5 shrink-0"
                  style={{ color: active ? tint : 'var(--text-muted)' }}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span
                    className="block text-[13px] font-semibold leading-tight"
                    style={{ color: 'var(--text-strong)' }}
                  >
                    {_(tab.label)}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] leading-tight" style={{ color: 'var(--text-muted)' }}>
                    {_(tab.description)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        {activeTabDef.key === 'general' && activeTabDef.sections.map((sectionKey) => {
          const section = AUTO_SUPPORT_POLICY_SECTIONS.find((candidate) => candidate.key === sectionKey);
          if (!section) return null;
          return (
            <FieldCard key={section.key} section={section}>
              {AUTO_SUPPORT_FIELD_GROUPS[section.key].map((group, groupIndex) => (
                <React.Fragment key={group.key}>
                  {groupIndex > 0 && (
                    <div
                      className="col-span-full border-t"
                      style={{ borderColor: 'var(--border-subtle)' }}
                      aria-hidden="true"
                    />
                  )}
                  {group.fields.map(renderField)}
                </React.Fragment>
              ))}
            </FieldCard>
          );
        })}

        {activeTabDef.key === 'advanced' && (
          <>
            <DiagnosticsCard
              debugSimpleRender={debugSimpleRender}
              onToggleDebugSimpleRender={onToggleDebugSimpleRender}
              diagnostics={diagnostics}
              onToggleDiagnostic={onToggleDiagnostic}
              debugMode={debugMode}
              onToggleDebugMode={onToggleDebugMode}
            />

            {/* Calibration shares the diagnostics tab — both are read-at-a-run
                surfaces, not policy — and keeps its warning tone (the material
                modal's official-profile banner: `#d97706` mixed into the border
                and the surface). No callout text: the field tooltips carry it. */}
            <section
              className="rounded-xl border p-2.5"
              style={{
                borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 36%)',
                background: 'color-mix(in srgb, #d97706, var(--surface-1) 92%)',
              }}
            >
              <div className="ui-meta font-semibold uppercase tracking-wide" title={_(AUTO_SUPPORT_ADVANCED_SECTION.hint)}>
                {_(AUTO_SUPPORT_ADVANCED_SECTION.label)}
              </div>
              <div className="mt-1.5">
                <CalibrationFields draft={draft} setDraft={setDraft} locked={presetLocked} />
              </div>
            </section>
          </>
        )}
      </div>

      {/* The footer's actions are the preset's, in the reference's arrangement:
          Delete alone on the left, Reset and Save on the right. Save is the
          dialog's commit, so there is no separate Apply, and it leaves the dialog
          open — the preset list behind it is where the result shows. */}
      <AutoSupportSettingsFooterActions
        draft={draft}
        setDraft={setDraft}
      />
    </div>
  );
}
