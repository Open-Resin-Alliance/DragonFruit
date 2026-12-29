import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@lingui/react';
import type { MessageDescriptor } from '@lingui/core';
import { i18n } from '../../i18n';
import type { AutoSupportSettings, ForestReport, SizingDebugInfo, AutoSupportSizingCategory } from '@/supports/autoSupport';
import type { AutoSupportPreset } from '@/supports/Settings/autoSupportPresets';
import type { AutoSupportSettingsBodyProps } from '@/components/controls/autoSupport/AutoSupportSettingsBody';
import type { AutoSupportRunDiagnosticsProps } from '@/components/controls/autoSupport/AutoSupportRunDiagnostics';
import type { AutoSupportSectionDef } from '@/components/controls/autoSupport/autoSupportPanelTabs';
import { getSettings, updateAutoSupportSettings } from '@/supports/Settings/state';
import {
  createAutoSupportPreset,
  getActiveAutoSupportPresetId,
  getAutoSupportPreset,
  getAutoSupportPresets,
} from '@/supports/Settings/autoSupportPresets';
import {
  modelHasExistingSupports,
  prepareReplaceSupports,
  handleReplaceSupportsOutcome,
  handleReplaceSupportsError,
  autoPlaceNoopMessage,
  formatBatchReplaceSubtitle,
} from '@/components/controls/AutoSupportPanel';
import { SupportFocusToggleView } from '@/components/controls/SupportFocusToggle';
import { ModelManagerPanel } from '@/components/controls/ModelManagerPanel';
import { clearHistory, getUndoCount, undo } from '../../history/historyStore';
import { registerSupportHistoryHandlers } from '../history/useSupportHistoryHandlers';
import { commitAutoPlacePlan } from '../autoSupport/autoPlace';
import { resetStore, getSnapshot, getSupportCollectionsSnapshot, setSnapshot } from '../state';
import type { SupportState, Trunk } from '../types';

/**
 * The panel's settings dialog, mounted without a DOM.
 *
 * `AutoSupportSettingsBody` is the dialog's whole surface (the preset strip, the
 * field cards, the disclosure and the footer), so rendering it is the panel's
 * settings surface under test. There is no jsdom in this repo — component tests
 * render to static markup — which the body supports by construction: it is
 * store-free, taking the draft it edits plus the last run's diagnostics as props.
 *
 * The Lingui macros are stubbed for every unit test by `scripts/test-unit/register.mjs`.
 */

let AutoSupportSettingsBody: React.ComponentType<AutoSupportSettingsBodyProps>;
let AutoSupportCategoryPresetsSection: React.ComponentType<{
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  initialCategory?: AutoSupportSizingCategory;
}>;
let AutoSupportRunDiagnostics: React.ComponentType<AutoSupportRunDiagnosticsProps>;
let selectAutoSupportPreset: (id: string, setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>) => void;
let deleteActiveAutoSupportPreset: (setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>) => void;
let autoSupportPresetOptions: (
  presets: readonly AutoSupportPreset[],
  activeId: string | null,
  translate: (descriptor: MessageDescriptor) => string,
) => Array<{ value: string; label: string; disabled?: boolean; icon?: React.ReactNode; rightContent: string }>;
let AutoSupportPresetSelect: React.ComponentType<{
  presets: readonly AutoSupportPreset[];
  activeId: string | null;
  onSelect: (id: string) => void;
  activeHint?: MessageDescriptor;
}>;
let AutoSupportActionsRow: React.ComponentType<{
  autoLift: boolean;
  onAutoLiftChange: (enabled: boolean) => void;
  busy: boolean;
  canRun: boolean;
  onRun: () => void;
  runTitle: string;
}>;
let policySections: ReadonlyArray<AutoSupportSectionDef>;
let autoSupportTabs: ReadonlyArray<{ key: string; label: MessageDescriptor; title: MessageDescriptor }>;
let autoSupportTabForSection: Record<string, string>;
let diagnosticToggles: ReadonlyArray<{ key: string }>;
let tierHints: Record<string, MessageDescriptor>;

before(async () => {
  ({ AutoSupportSettingsBody } = await import('@/components/controls/autoSupport/AutoSupportSettingsBody'));
  ({ AutoSupportCategoryPresetsSection } = await import('@/components/controls/autoSupport/AutoSupportCategoryPresetsSection'));
  ({ AutoSupportRunDiagnostics } = await import('@/components/controls/autoSupport/AutoSupportRunDiagnostics'));
  ({ selectAutoSupportPreset, deleteActiveAutoSupportPreset } = await import('@/components/controls/autoSupport/AutoSupportPresets'));
  ({ autoSupportPresetOptions } = await import('@/components/controls/autoSupport/AutoSupportPresetSelect'));
  ({ AutoSupportPresetSelect } = await import('@/components/controls/autoSupport/AutoSupportPresetSelect'));
  ({ AutoSupportActionsRow } = await import('@/components/controls/autoSupport/AutoSupportActionsRow'));
  const tabsMod = await import('@/components/controls/autoSupport/autoSupportPanelTabs');
  policySections = tabsMod.AUTO_SUPPORT_POLICY_SECTIONS;
  autoSupportTabs = tabsMod.AUTO_SUPPORT_TABS;
  autoSupportTabForSection = tabsMod.AUTO_SUPPORT_TAB_FOR_SECTION;
  diagnosticToggles = tabsMod.DIAGNOSTIC_TOGGLES;
  tierHints = tabsMod.TIER_HINTS;
});

const SIZING_DEBUG: SizingDebugInfo = {
  modelVolumeMm3: 12_345,
  estimatedWeightG: 13.2,
  totalCandidates: 187,
  weightPerSupportG: 0.07,
  modelSizeMm: 82,
  loadShareG: 0.06,
  sizeFactor: 1.12,
  loadFactor: 1.0,
  avgIslandAreaMm2: 3.4,
  standaloneHosts: 41,
  gridInfillHosts: 44,
  shaftDiameterRange: { min: 0.98, max: 1.21, avg: 1.04 },
  tipContactRange: { min: 0.28, max: 0.42, avg: 0.34 },
};

const BODY_PROPS = {
  setDraft: () => {},
  debugSimpleRender: false,
  onToggleDebugSimpleRender: () => {},
  diagnostics: { debugSupportOriginColors: false, debugSkipAutoBracing: false, debugConsolidatedIslandTint: false, debugSlenderProtrusionOverlay: false },
  onToggleDiagnostic: () => {},
  debugMode: false,
  onToggleDebugMode: () => {},
  presetLocked: false,
} satisfies Omit<AutoSupportSettingsBodyProps, 'draft'>;

/** What a run hands the panel's diagnostics. */
const FOREST_REPORT = {
  hostCount: 56,
  leafCount: 70,
  branchCount: 12,
  trees: [{}, {}],
} as unknown as ForestReport;

function renderBody(
  draft: AutoSupportSettings = getSettings().autoSupport,
  overrides: Partial<AutoSupportSettingsBodyProps> = {},
): string {
  // `createElement` rather than JSX so this stays a `.ts` file, which is the
  // glob the supports suite is run with.
  const markup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportSettingsBody, { ...BODY_PROPS, draft, ...overrides }),
    ),
  );
  // Static markup escapes text ("Density &amp; Sizing"); the assertions read labels.
  return markup.replace(/&amp;/g, '&');
}

function renderCategory(category: AutoSupportSizingCategory): string {
  const markup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportCategoryPresetsSection, {
        draft: getSettings().autoSupport,
        setDraft: (() => {}) as React.Dispatch<React.SetStateAction<AutoSupportSettings>>,
        initialCategory: category,
      }),
    ),
  );
  return markup.replace(/&amp;/g, '&');
}

function renderRunDiagnostics(
  // Defaults, not `??`: an explicit `null` is the "no run yet" case.
  sizingDebug: SizingDebugInfo | null = SIZING_DEBUG,
  forestReport: ForestReport | null = FOREST_REPORT,
): string {
  const markup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportRunDiagnostics, {
        sizingDebug,
        forestReport,
        onShowForestReport: () => {},
      }),
    ),
  );
  return markup.replace(/&amp;/g, '&');
}

test('each section renders on its own tab and diagnostics stay on the advanced tab', () => {
  const detection = renderBody(undefined, { initialTab: 'detection' as never });
  assert.ok(detection.includes('Island Coverage'));
  assert.ok(!detection.includes('Origin Colors'), 'other tabs are not rendered on detection');

  const advanced = renderBody(undefined, { initialTab: 'advanced' });
  assert.ok(advanced.includes('Origin Colors'));
  assert.ok(!advanced.includes('Sizing Debug'), 'run diagnostics live on the panel, not the dialog');

  for (const section of policySections) {
    const tabMarkup = renderBody(undefined, { initialTab: autoSupportTabForSection[section.key] as never });
    assert.ok(tabMarkup.includes(String(section.label.message)), `${section.label.message} must render on its tab`);
  }
});

test('the run diagnostics are the panel\'s: the sizing inputs and the report button', () => {
  const markup = renderRunDiagnostics();

  // Both halves of the last run's report, where the run was started.
  assert.ok(markup.includes('Sizing Debug'), 'the sizing inputs must be on the panel');
  assert.ok(markup.includes('Show Forest Report'), 'the report button must be on the panel');
  assert.ok(markup.includes('56H 70L 12B · 2 trees'), 'the report button must carry the last run tally');

  // Disclosed, not dumped: the sizing numbers are behind the caret until it opens.
  assert.ok(!markup.includes('Model volume'), 'the sizing inputs must start disclosed, not open');

  // Nothing run yet renders neither, rather than two empty frames.
  assert.equal(
    renderRunDiagnostics(null, null),
    '',
    'a panel with no run yet must render no diagnostics',
  );
});

test('the diagnostic switches read the store, not the dialog’s draft', () => {
  // The draft says both are off while the store has Origin Colors on. A
  // diagnostic is applied the moment it is toggled, so the card must show the
  // store's state: reading the draft here is what made these switches look like
  // unsaved edits the user had to save or discard.
  const markup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportSettingsBody, {
        ...BODY_PROPS,
        draft: {
          ...getSettings().autoSupport,
          debugSupportOriginColors: false,
          debugSkipAutoBracing: false,
          debugConsolidatedIslandTint: false,
          debugSlenderProtrusionOverlay: false,
        },
        diagnostics: { debugSupportOriginColors: true, debugSkipAutoBracing: false, debugConsolidatedIslandTint: false, debugSlenderProtrusionOverlay: false },
        initialTab: 'advanced',
      }),
    ),
  );

  const switchAfter = (label: string) => /aria-checked="(true|false)"/.exec(markup.slice(markup.indexOf(label)))?.[1];
  assert.equal(switchAfter('Origin Colors'), 'true', 'Origin Colors must show what the store holds');
  assert.equal(switchAfter('No Brace'), 'false', 'No Brace must show what the store holds');
});

test('a built-in’s fields are locked, and each says to duplicate it', () => {
  // The fields live on their sections' tabs now, so the sweep covers every tab
  // that holds run policy; the diagnostics tab is deliberately excluded below.
  const policyTabKeys = [...new Set(autoSupportTabs.filter((tab) => tab.key !== 'advanced').map((tab) => tab.key))];
  const renderTab = (tab: string, presetLocked: boolean) => renderBody(undefined, { initialTab: tab as never, presetLocked });

  // Every field control — a knob's input, a toggle's switch, the tier's trigger —
  // is disabled. The dialog's preset selector is *not* a field in this sense: it is
  // preset management, and it stays live so Duplicate can be reached at all, so the
  // fields are matched by the class only they carry.
  const fieldControls = (markup: string) => markup.match(/<(?:input|button)[^>]*ui-input w-full h-\[36px\][^>]*>/g) ?? [];
  // The *attribute*, not the substring: every field carries the class
  // `disabled:pointer-events-none`, so `includes('disabled')` is always true.
  const editable = (markup: string) => fieldControls(markup).filter((tag) => !/\sdisabled=""/.test(tag));

  assert.ok(
    policyTabKeys.some((tab) => editable(renderTab(tab, false)).length > 0),
    'a preset of the user’s own must offer fields to edit',
  );
  for (const tab of policyTabKeys) {
    assert.equal(
      editable(renderTab(tab, true)).length,
      0,
      `nothing the user could edit on their own preset may stay editable on a built-in (${tab} tab)`,
    );
  }

  // The lock's text reaches both affordances — the ⓘ's accessible name, which is in
  // the markup, and the hover popover, whose content is a prop and only mounts on
  // hover. What a static render can prove is the first; the second is the same
  // string handed to the app's tooltip.
  const locked = renderTab('structure', true);
  assert.ok(locked.includes('Duplicate it and edit the copy'), 'a locked field must say how to edit it');
  assert.ok(!renderTab('structure', false).includes('Duplicate it and edit the copy'), 'an editable field must not claim to be locked');

  // The two switches that are not run policy stay live: a diagnostic is a view
  // switch, excluded from the preset's dirtiness, and reading the scene with one has
  // nothing to do with which preset is selected.
  const diagnosticsTab = renderTab('advanced', true);
  const liveSwitches = (diagnosticsTab.match(/<button[^>]*role="switch"[^>]*>/g) ?? [])
    .filter((tag) => !/\sdisabled=""/.test(tag));
  assert.equal(
    liveSwitches.length,
    diagnosticToggles.length + 2,
    'every diagnostic switch, plus Simplified and Debug Mode, must stay usable while a built-in is selected',
  );
});

test('a numeric knob is a labelled field with its unit and a stepper, never a slider', () => {
  const markup = renderBody(undefined, { initialTab: 'detection' as never });
  const stability = markup;

  // Only the dedicated Island Coverage policy control uses a range slider;
  // every numeric knob stays a labelled stepper field.
  const rangeInputs = markup.match(/<input[^>]*type="range"[^>]*>/g) ?? [];
  assert.equal(rangeInputs.length, 1, 'only the Island Coverage slider may render type="range"');
  assert.ok(rangeInputs[0].includes('aria-label="Island Coverage"'), 'the sole range input must be Island Coverage');

  // The unit rides inside the field (Support Studio's convention), so the label is
  // the name alone. The visible text is what proves the label half: the carets'
  // accessible names still carry the unit, which is the other half of this.
  const visibleText = markup.replace(/<[^>]*>/g, ' ');
  assert.ok(visibleText.includes('Min Island Size'), 'the name is the label');
  assert.ok(!visibleText.includes('Min Island Size (mm²)'), 'the unit must not ride on the label');
  assert.ok(!visibleText.includes('Self-Support Angle (°)'), 'nor on this one');
  assert.ok(markup.includes('>mm²</span>'), 'the unit renders inside the field');
  assert.ok(stability.includes('>°</span>'), 'and each field carries its own');
  assert.ok(stability.replace(/<[^>]*>/g, ' ').includes('Self-Support Angle'), 'the stability tab carries its angle');
  // The stepper is the field's own, and its two carets name the field — unit and all.
  assert.ok(markup.includes('aria-label="Increase Min Island Size (mm²)"'));
  assert.ok(markup.includes('aria-label="Decrease Min Island Size (mm²)"'));

  // A toggle is the pill the material editor's switches use, not a slider.
  assert.ok(markup.includes('role="switch"'));
  assert.ok(markup.includes('aria-checked="true"'));
});

test('category preset controls render in Support Geometry', () => {
  const markup = renderBody(undefined, { initialTab: 'structure' });
  assert.ok(markup.includes('Support category'), 'category selector must render');
  assert.ok(markup.includes('Category geometry preset'), 'geometry preset selector must render');
  assert.ok(markup.includes('Category density'), 'density controls must render');
  assert.ok(markup.includes('Island Coverage'), 'island density control must render');
});

test('each category exposes its density controls', () => {
  assert.ok(renderCategory('island').includes('Island Coverage'));
  const reinforcement = renderCategory('reinforcement');
  assert.ok(reinforcement.includes('Reinforcement Ring Radius'));
  assert.ok(reinforcement.includes('Reinforcement Ring Count'));
  const overhang = renderCategory('overhang');
  assert.ok(overhang.includes('Area per Support'));
  assert.ok(overhang.includes('Self-Support Angle'));
  const stabilization = renderCategory('stabilization');
  assert.ok(stabilization.includes('Stabilization Tooth Spacing'));
  assert.ok(stabilization.includes('Buttress Tooth Spacing'));
});

test('the preset strip carries the reference actions, and the footer the commit pair', () => {
  const markup = renderBody(undefined, { initialTab: 'detection' as never });
  const visibleText = markup.replace(/<[^>]*>/g, ' ');

  // The strip sits above the fields: the selector, then exactly the three
  // actions the reference keeps beside it.
  assert.ok(markup.includes('aria-label="Auto-support preset"'));
  assert.ok(markup.indexOf('Auto-support preset') < markup.indexOf('Detection'), 'the preset strip must sit above the sections');
  for (const action of ['Rename', 'Duplicate', 'Export', 'Import']) {
    assert.ok(visibleText.includes(action), `the preset strip is missing the "${action}" action`);
  }

  // `New` is the dropdown's own menu entry, not a button in the strip; there is no
  // second row of collection actions and no factory restore.
  assert.ok(!visibleText.includes('New'), 'the strip still shows a New control');
  assert.ok(!visibleText.includes('Restore factory presets'), 'the dropped restore action is still rendered');

  // The footer is the reference's: Delete on the left, Reset + Save on the right,
  // with no separate Apply.
  for (const action of ['Delete', 'Reset', 'Save']) {
    assert.ok(visibleText.includes(action), `the dialog footer is missing the "${action}" action`);
  }
  assert.ok(!visibleText.includes('Apply'), 'the footer still shows an Apply action');
  assert.ok(!visibleText.includes('unsaved changes'), 'the removed dirty strip is still rendered');

  const builtIns = getAutoSupportPresets().filter((preset) => preset.isBuiltIn);
  assert.deepEqual(builtIns.map((preset) => preset.id), ['light', 'medium', 'heavy']);
});

test('the modified marker rides on the dirty preset name, and only when it is dirty', () => {
  // Clean: a preset applied and untouched is not marked.
  selectAutoSupportPreset('light', () => {});
  const clean = renderBody();
  assert.ok(clean.includes('aria-label="Auto-support preset"'), 'a clean preset must not be announced as modified');
  assert.ok(!clean.includes('aria-label="Auto-support preset, modified"'));
  assert.ok(!clean.includes('Light *'), 'a clean preset must not carry the star');

  // A knob edit staged in the draft — the store is still clean — marks the name,
  // because that is what a user means by "this preset is modified".
  const edited = renderBody({ ...getSettings().autoSupport, areaPerSupportMm2: 7 });
  assert.ok(edited.includes('Light *'), 'a staged knob edit must mark the preset name');
  assert.ok(
    edited.includes('aria-label="Auto-support preset, modified"'),
    'the modified state must be exposed to assistive tech',
  );
  assert.ok(edited.includes('The settings no longer match this preset'), 'the trigger must explain the marker');

  // And so does a live block that has drifted from the preset.
  updateAutoSupportSettings({ areaPerSupportMm2: 8 });
  const drifted = renderBody();
  assert.ok(drifted.includes('Light *'), 'a drifted live block must mark the preset name');
});


test('selecting a preset applies it to the settings and to the dialog draft', () => {
  assert.ok(getAutoSupportPreset('light'));

  let draft = getSettings().autoSupport;
  selectAutoSupportPreset('light', (next) => {
    draft = typeof next === 'function' ? next(draft) : next;
  });

  // The store's own contract — the applied block, normalized — is its tests';
  // what matters here is that the dialog's draft is what was just applied, so
  // the fields show it.
  assert.equal(getActiveAutoSupportPresetId(), 'light');
  assert.deepEqual(draft, getSettings().autoSupport);
});

test('deleting the selected preset falls back to the balanced built-in', () => {
  const mine = createAutoSupportPreset('Mine');
  assert.equal(getActiveAutoSupportPresetId(), mine.id);

  deleteActiveAutoSupportPreset(() => {});

  // The store's own contract is "nothing selected"; the dialog's fallback is what
  // keeps a run policy on screen, so it is what is asserted here.
  assert.equal(getActiveAutoSupportPresetId(), 'medium');
  assert.ok(!getAutoSupportPresets().some((preset) => preset.id === mine.id), 'the deleted preset is gone');
});

test('Save refuses a built-in preset and is offered for a custom one', () => {
  const saveButton = (markup: string) => {
    const end = markup.indexOf('>Save</button>');
    if (end < 0) return '';
    return markup.slice(markup.lastIndexOf('<button', end), end);
  };

  // Something to save either way, so the preset's kind is the only difference.
  selectAutoSupportPreset('light', () => {});
  updateAutoSupportSettings({ areaPerSupportMm2: 7 });

  const builtIn = renderBody();
  assert.ok(saveButton(builtIn).includes('disabled=""'), 'Save must be refused while a built-in is selected');
  assert.ok(
    builtIn.includes('A built-in preset cannot be saved over'),
    'the refusal must say how to keep the edits',
  );

  createAutoSupportPreset('Mine');
  updateAutoSupportSettings({ areaPerSupportMm2: 8 });

  const custom = renderBody();
  assert.ok(!saveButton(custom).includes('disabled=""'), 'Save must be offered for a custom preset');
});

/** The panel's preset selector, mounted without a DOM like the dialog's body. */
function renderPresetSelect(activeId: string | null): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportPresetSelect, {
        presets: getAutoSupportPresets(),
        activeId,
        onSelect: () => {},
      }),
    ),
  );
}

/** The panel's action row: Lift/Drop and Generate, mounted without a DOM. */
function renderActionsRow(autoLift: boolean, busy = false, canRun = true): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportActionsRow, {
        autoLift,
        onAutoLiftChange: () => {},
        busy,
        canRun,
        onRun: () => {},
        runTitle: 'Scan for islands if needed, then place automatic supports on this model',
      }),
    ),
  );
}

test('the panel’s selector offers the profiles a user saved, not only the built-ins', () => {
  // Named apart from the preset the Save test makes, whose name is taken.
  const mine = createAutoSupportPreset('Panel Profile');
  const options = autoSupportPresetOptions(
    getAutoSupportPresets(),
    getActiveAutoSupportPresetId(),
    (descriptor) => i18n._(descriptor),
  );

  // The row the panel used to render was `filter(isBuiltIn)`, so a saved profile
  // was unreachable from the panel at all. The built-ins lead, the user's follow.
  assert.deepEqual(
    options.slice(0, 3).map((option) => option.value),
    ['light', 'medium', 'heavy'],
    'the built-ins lead the list',
  );
  assert.ok(
    options.some((option) => option.value === mine.id && option.label === 'Panel Profile'),
    'a saved profile must be offered under the name it was saved with',
  );
  assert.equal(options.find((option) => option.value === 'light')?.label, 'Light', 'built-in names stay translated');
  assert.equal(
    options.find((option) => option.value === mine.id)?.rightContent,
    'Custom',
    'a saved profile is marked as the user’s own',
  );
  assert.equal(
    options.find((option) => option.value === 'light')?.rightContent,
    'Built-in',
    'and a shipped one as built in',
  );

  // The trigger renders the selected option's label, so a custom profile being
  // active is what the panel reads while it is selected.
  const markup = renderPresetSelect(mine.id);
  assert.ok(markup.includes('aria-label="Auto-support preset"'));
  assert.ok(markup.includes('Panel Profile'), 'the panel must show the custom profile it is on');

  // The tier hint stays with the built-ins it describes.
  const onBuiltIn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportPresetSelect, {
        presets: getAutoSupportPresets(),
        activeId: 'light',
        onSelect: () => {},
        activeHint: tierHints.light,
      }),
    ),
  );
  assert.ok(onBuiltIn.includes('Sparse supports'), 'selecting a built-in must explain what it is for');
});

test('the panel’s run actions pair Lift/Drop with Generate, one to one', () => {
  const dropped = renderActionsRow(false);
  const lifted = renderActionsRow(true);

  // The lift control is the row's first button; Generate is the second.
  const liftButton = (markup: string) => markup.slice(0, markup.indexOf('</button>') + 9);

  // A toggle button in the app's standard shape: the pressed state is the
  // accessibility fact, the accent fill is what carries it visually, and the label
  // says which way the flag is set.
  // The label is the action a press performs, not the state it leaves behind.
  assert.ok(dropped.includes('Lift Model'), 'a model on the plate offers Lift Model');
  assert.ok(lifted.includes('Drop Model'), 'a lifted model offers Drop Model');
  assert.ok(dropped.includes('aria-pressed="false"'), 'a dropped model is announced as not lifted');
  assert.ok(lifted.includes('aria-pressed="true"'), 'a lifted model is announced as lifted');
  assert.ok(
    liftButton(lifted).includes('color-mix(in srgb, var(--accent), var(--surface-1) 85%)'),
    'the accent fill is what marks the model as lifted',
  );
  assert.ok(
    !liftButton(dropped).includes('color-mix(in srgb, var(--accent), var(--surface-1) 85%)'),
    'the dropped state must not carry the accent fill',
  );

  // Dropped keeps the lighter fill the dropdown above uses, so the column holds
  // together. Nothing is struck through: the state is in the words.
  assert.ok(liftButton(dropped).includes('background:var(--surface-1)'), 'dropped takes the dropdown’s lighter fill');
  assert.ok(liftButton(lifted).includes('background:color-mix'), 'lifted takes the accent fill instead');
  assert.ok(!dropped.includes('line-through'), 'the label must not be crossed out');
  assert.ok(
    dropped.includes('Lift the selected models to the lift distance'),
    'a press must say what lifting the model does for a run',
  );
  assert.ok(
    lifted.includes('Return the selected models to the height'),
    'and what dropping it undoes',
  );

  // Sentence case: the upper-case pill it started as reads as shouting beside a
  // quiet dropdown.
  assert.ok(!dropped.includes('uppercase'), 'the label must not be all caps');

  // Generate sits beside it, in the accent outline, and reports a run in flight.
  assert.ok(dropped.includes('Generate'), 'the run button is in the same row');
  assert.equal((dropped.match(/<svg/g) ?? []).length, 2, 'both buttons carry an icon');
  assert.ok(renderActionsRow(false, true).includes('Running…'), 'a run in flight reads Running…');
  assert.ok(
    renderActionsRow(false, false, false).includes('disabled=""'),
    'Generate is disabled while no run is possible',
  );
});

test('the panel’s selector names the unselected state instead of rendering an empty trigger', () => {
  const options = autoSupportPresetOptions(
    getAutoSupportPresets(),
    null,
    (descriptor) => i18n._(descriptor),
  );

  assert.equal(options[0].value, '', 'the placeholder is the unmatched value the trigger falls back to');
  assert.equal(options[0].disabled, true, 'the state itself is not a choice');
  assert.equal(options[0].label, 'Custom — not a preset');
  assert.ok(renderPresetSelect(null).includes('Custom — not a preset'));
});

test('MED-03[b] modelHasExistingSupports detects all support types per model', () => {
  resetStore();
  const baseSnap = getSnapshot();

  // False when store is empty
  assert.equal(modelHasExistingSupports(baseSnap, 'model-1'), false);

  // False when supports exist for a different model
  const otherModelSnap: SupportState = {
    ...baseSnap,
    stumps: {
      stump1: { id: 'stump1', modelId: 'model-2', typeId: 'stump' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(otherModelSnap, 'model-1'), false);
  assert.equal(modelHasExistingSupports(otherModelSnap, 'model-2'), true);

  // True when model has ONLY stumps
  const stumpsOnly: SupportState = {
    ...baseSnap,
    stumps: {
      stump1: { id: 'stump1', modelId: 'model-1', typeId: 'stump' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(stumpsOnly, 'model-1'), true);

  // True when model has ONLY sticks
  const sticksOnly: SupportState = {
    ...baseSnap,
    sticks: {
      stick1: { id: 'stick1', modelId: 'model-1', typeId: 'stick' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(sticksOnly, 'model-1'), true);

  // True when model has ONLY twigs
  const twigsOnly: SupportState = {
    ...baseSnap,
    twigs: {
      twig1: { id: 'twig1', modelId: 'model-1', typeId: 'twig' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(twigsOnly, 'model-1'), true);

  // True when model has braces
  const bracesOnly: SupportState = {
    ...baseSnap,
    braces: {
      brace1: { id: 'brace1', modelId: 'model-1', typeId: 'brace' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(bracesOnly, 'model-1'), true);

  // True when model has kickstands
  const kickstandsOnly: SupportState = {
    ...baseSnap,
    kickstands: {
      ks1: { id: 'ks1', modelId: 'model-1', typeId: 'kickstand' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(kickstandsOnly, 'model-1'), true);

  // True when entity references a root owned by model-1
  const rootOnly: SupportState = {
    ...baseSnap,
    roots: {
      root1: { id: 'root1', modelId: 'model-1' } as any,
    },
    trunks: {
      trunk1: { id: 'trunk1', rootId: 'root1', typeId: 'trunk' } as any,
    },
  };
  assert.equal(modelHasExistingSupports(rootOnly, 'model-1'), true);
});

test('run outcome messages distinguish no-op and stale states', () => {
  assert.equal(autoPlaceNoopMessage('placed', true), null, 'a changed run needs no notice');
  const states = ['no-candidates', 'already-supported', 'all-deduplicated', 'disabled', 'stale', 'cancelled'] as const;
  const messages = states.map((status) => autoPlaceNoopMessage(status, false)?.message);
  assert.ok(messages.every(Boolean), 'every unchanged status has a notice');
  assert.equal(new Set(messages).size, states.length, 'each status reads differently');
});

test('MED-03[b] Replace all orchestration pushes exactly 1 history entry and undo() restores pre-replace supports', () => {
  const disposeHandlers = registerSupportHistoryHandlers();
  try {
    clearHistory();
    resetStore();

    // 1. Set up an existing support in the snapshot
    const initialTrunk = {
      id: 'pre-existing-trunk',
      modelId: 'model-1',
      typeId: 'trunk',
      contactCone: { pos: { x: 0, y: 0, z: 10 } },
    } as any;
    setSnapshot({
      ...getSnapshot(),
      trunks: { [initialTrunk.id]: initialTrunk },
    });

    assert.equal(modelHasExistingSupports(getSnapshot(), 'model-1'), true);
    assert.equal(getUndoCount(), 0);

    // Immediate replace: prepareReplaceSupports removes supports and captures replaceBefore
    const prep = prepareReplaceSupports('model-1');
    assert.equal(prep.removedCount, 1);
    assert.ok(prep.replaceBefore);
    assert.equal(getUndoCount(), 0, 'Must NOT push history during prepare/removal');
    assert.equal(modelHasExistingSupports(getSnapshot(), 'model-1'), false);

    // Simulate successful auto-place with replaceBefore override
    const newTrunk = {
      id: 'new-auto-trunk',
      modelId: 'model-1',
      typeId: 'trunk',
      contactCone: { pos: { x: 5, y: 5, z: 10 } },
    } as any;
    const fakePlan: any = {
      before: getSnapshot(),
      support: { ...getSnapshot(), trunks: { [newTrunk.id]: newTrunk } },
      analytics: { timings: {} },
      result: { changed: true, placed: { trunks: 1 }, rejected: 0, status: 'success' },
    };

    const res = commitAutoPlacePlan(fakePlan, prep.replaceBefore);
    handleReplaceSupportsOutcome(prep.replaceBefore, res);

    // Assert EXACTLY 1 history entry pushed
    assert.equal(getUndoCount(), 1, 'Replace all must push exactly 1 history entry');
    assert.ok(getSnapshot().trunks['new-auto-trunk'], 'New trunk should be live');
    assert.ok(!getSnapshot().trunks['pre-existing-trunk'], 'Old trunk should be replaced');

    // Single undo() restores pre-replace state
    undo();
    assert.equal(getUndoCount(), 0);
    assert.ok(getSnapshot().trunks['pre-existing-trunk'], 'Old trunk must be restored on single undo');
    assert.ok(!getSnapshot().trunks['new-auto-trunk'], 'New trunk must be undone');

    // 2. Deferred post-scan replace where 0 islands placed (!changed)
    clearHistory();
    const prep2 = prepareReplaceSupports('model-1');
    assert.equal(prep2.removedCount, 1);
    assert.equal(getUndoCount(), 0);

    // simulate no islands / no changes: keep the existing forest instead of
    // leaving the model stripped (no history entry needed)
    handleReplaceSupportsOutcome(prep2.replaceBefore, { changed: false } as any);
    assert.equal(getUndoCount(), 0, 'an empty replacement does not record a destructive edit');
    assert.equal(modelHasExistingSupports(getSnapshot(), 'model-1'), true);
    assert.ok(getSnapshot().trunks['pre-existing-trunk'], 'pre-replace supports remain in place');

    // 3. Error case restores state cleanly
    clearHistory();
    const prep3 = prepareReplaceSupports('model-1');
    assert.equal(prep3.removedCount, 1);
    handleReplaceSupportsError(prep3.replaceBefore, new Error('placement failed'));
    assert.equal(getUndoCount(), 0, 'No history entry on error');
    assert.ok(getSnapshot().trunks['pre-existing-trunk'], 'Pre-replace supports restored on error');
  } finally {
    disposeHandlers();
  }
});

test('Replace rollback preserves a newer edit made while the run was in flight', () => {
  const disposeHandlers = registerSupportHistoryHandlers();
  try {
    clearHistory();
    resetStore();

    const preExisting: Trunk = {
      id: 'pre-existing-trunk',
      modelId: 'model-1',
      typeId: 'trunk',
      rootId: 'root-x',
      segments: [],
    };
    setSnapshot({
      ...getSnapshot(),
      trunks: { [preExisting.id]: preExisting },
    });

    const prep = prepareReplaceSupports('model-1');
    const postClearCollections = getSupportCollectionsSnapshot();

    // A newer edit lands before the failed run's rollback.
    const newerEdit: Trunk = {
      id: 'newer-edit-trunk',
      modelId: 'model-1',
      typeId: 'trunk',
      rootId: 'root-y',
      segments: [],
    };
    setSnapshot({
      ...getSnapshot(),
      trunks: { [newerEdit.id]: newerEdit },
    });

    handleReplaceSupportsError(prep.replaceBefore, new Error('placement failed'), postClearCollections);

    assert.ok(getSnapshot().trunks[newerEdit.id], 'the intervening edit is preserved');
    assert.equal(
      getSnapshot().trunks[preExisting.id],
      undefined,
      'the stale rollback did not overwrite the newer state',
    );
    assert.equal(getUndoCount(), 0, 'no history entry was pushed');
  } finally {
    disposeHandlers();
  }
});

test('Detection shows Island Coverage regimes and disables the slider under All Islands or preset lock', () => {
  const base = getSettings().autoSupport;

  // Regime readouts across slider values
  const regimes: Array<[number, string, string]> = [
    [0, '0%', 'Necessary Only'],
    [0.3, '30%', 'Balanced'],
    [0.5, '50%', 'High Detail'],
    [0.8, '80%', 'Dense Micro'],
    [1, '100%', 'All Islands'],
  ];
  for (const [value, pct, label] of regimes) {
    const html = renderBody({ ...base, islandCoverageSlider: value, supportAllIslands: false }, { initialTab: 'detection' as never });
    assert.ok(html.includes(pct), `expected ${pct} for slider=${value}`);
    assert.ok(html.includes(label), `expected regime "${label}" for slider=${value}`);
    const rangeTag = html.match(/<input[^>]*type="range"[^>]*>/)?.[0] ?? '';
    assert.ok(rangeTag.length > 0, 'Island Coverage range input must render');
    assert.doesNotMatch(rangeTag, /\sdisabled=""/, `slider must be enabled when unlocked and supportAllIslands=false (value=${value})`);
  }

  // supportAllIslands === true overrides display to 100% / All Islands and disables slider
  const allOnHtml = renderBody({ ...base, islandCoverageSlider: 0.2, supportAllIslands: true }, { initialTab: 'detection' as never });
  const allOnRange = allOnHtml.match(/<input[^>]*type="range"[^>]*>/)?.[0] ?? '';
  assert.match(allOnRange, /\sdisabled=""/, 'slider must be disabled when supportAllIslands is true');
  assert.match(allOnRange, /value="1"/, 'slider value must show 1 (100%) when supportAllIslands is true');
  assert.ok(allOnHtml.includes('100%'), 'readout must display 100% when supportAllIslands is true');
  assert.ok(allOnHtml.includes('Support All Islands is enabled'), 'help text must explain why slider is overridden');

  // presetLocked === true disables slider and uses LOCKED_PROFILE_HINT
  const lockedHtml = renderBody({ ...base, islandCoverageSlider: 0.3, supportAllIslands: false }, { presetLocked: true, initialTab: 'detection' as never });
  const lockedRange = lockedHtml.match(/<input[^>]*type="range"[^>]*>/)?.[0] ?? '';
  assert.match(lockedRange, /\sdisabled=""/, 'slider must be disabled when presetLocked is true');
  assert.ok(lockedHtml.includes('Duplicate it and edit the copy'), 'locked slider must carry LOCKED_PROFILE_HINT');
});

test('hybrid and full lattice are parked: disabled, marked Coming Soon, and their controls stay hidden', () => {
  const base = getSettings().autoSupport;
  const treeHtml = renderBody({ ...base, structureStyle: 'tree' }, { initialTab: 'structure' as never });
  assert.ok(!treeHtml.includes('Lattice Spacing'), 'tree mode must hide Lattice Spacing');
  assert.ok(!treeHtml.includes('Quick Spacing'), 'tree mode must hide Quick Spacing');
  assert.equal((treeHtml.match(/Coming Soon!/g) ?? []).length, 2, 'both parked options carry a Coming Soon chip');

  for (const style of ['hybrid', 'lattice'] as const) {
    const html = renderBody({ ...base, structureStyle: style, latticeSpacingMm: 5 }, { initialTab: 'structure' as never });
    assert.ok(!html.includes('Lattice Spacing'), `${style} parked mode must hide Lattice Spacing`);
    assert.ok(!html.includes('Quick Spacing'), `${style} parked mode must hide Quick Spacing`);
    assert.equal((html.match(/Coming Soon!/g) ?? []).length, 2, 'parked options keep their Coming Soon chips');
    const radios = html.match(/<button[^>]*role="radio"[^>]*>/g) ?? [];
    assert.equal(radios.length, 3, 'three structure style cards render');
    assert.doesNotMatch(radios[0], /\sdisabled=""/, 'tree stays selectable');
    assert.match(radios[0], /aria-checked="true"/, 'a stale parked style falls back to Tree visually');
    assert.match(radios[1], /\sdisabled=""/, 'hybrid is disabled');
    assert.match(radios[2], /\sdisabled=""/, 'lattice is disabled');
  }
});

test('category preset controls allow clearing geometry back to global band, enforce min/max bounds, highlight overridden fields, and ignore no-op blurs', async () => {
  const categoryMod = await import('@/components/controls/autoSupport/AutoSupportCategoryPresetsSection') as Record<string, any>;
  assert.equal(typeof categoryMod.categoryGeometryOptions, 'function', 'categoryGeometryOptions helper exported');
  assert.equal(typeof categoryMod.updateCategoryGeometry, 'function', 'updateCategoryGeometry helper exported');
  assert.equal(typeof categoryMod.updateCategorySizingBandField, 'function', 'updateCategorySizingBandField helper exported');
  assert.equal(typeof categoryMod.copyCategorySizingBand, 'function', 'copyCategorySizingBand helper exported');
  assert.equal(typeof categoryMod.updateCategoryDensity, 'function', 'updateCategoryDensity helper exported');

  const options = categoryMod.categoryGeometryOptions(
    [{ id: 'detail', name: 'Detail' }, { id: 'custom', name: 'My Custom' }],
    'detail',
    (d: MessageDescriptor) => (d.message === 'Detail' ? 'Detalle' : i18n._(d)),
  );
  const globalOpt = options.find((opt: { value: string; disabled?: boolean }) => opt.value === '');
  assert.ok(globalOpt, 'Use global sizing band option exists');
  assert.notEqual(globalOpt.disabled, true, 'Use global sizing band must be selectable so geometry override can be cleared');
  const detailOpt = options.find((opt: { value: string }) => opt.value === 'detail');
  assert.equal(detailOpt?.label, 'Detalle', 'built-in preset names translate through the translator');
  const customOpt = options.find((opt: { value: string }) => opt.value === 'custom');
  assert.equal(customOpt?.label, 'My Custom', 'custom preset names stay verbatim');

  // Clearing geometry back to '' preserves existing density overrides on the same category.
  const withBoth: AutoSupportSettings = {
    ...getSettings().autoSupport,
    categoryPresets: {
      island: { sizingPreset: 'detail', islandCoverageSlider: 0.85 },
    },
  };
  const clearedGeom = categoryMod.updateCategoryGeometry(withBoth, 'island', '');
  assert.deepEqual(clearedGeom.categoryPresets, {
    island: { islandCoverageSlider: 0.85 },
  });

  // A blur on an untouched category density field passes the inherited global value;
  // it must NOT materialize a categoryPresets entry or dirty the active preset.
  const cleanBase: AutoSupportSettings = {
    ...getSettings().autoSupport,
    areaPerSupportMm2: 10,
    categoryPresets: {},
  };
  const afterNoopBlur = categoryMod.updateCategoryDensity(
    cleanBase,
    'overhang',
    'areaPerSupportMm2',
    10,
    { min: 1, max: 30, step: 0.5, defaultValue: 10 },
  );
  assert.equal(afterNoopBlur, cleanBase, 'untouched blur with inherited value leaves draft reference unchanged');
  assert.deepEqual(afterNoopBlur.categoryPresets, {}, 'no phantom category override written');

  // LabeledNumberInput receives min/max bounds and highlights overridden fields only.
  const overhangMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportCategoryPresetsSection, {
        draft: {
          ...cleanBase,
          // Out-of-bounds raw draft value proves LabeledNumberInput received min=20.
          overhangSelfSupportAngleDeg: 5,
          categoryPresets: {
            overhang: { areaPerSupportMm2: 16 },
          },
        },
        setDraft: (() => {}) as React.Dispatch<React.SetStateAction<AutoSupportSettings>>,
        initialCategory: 'overhang',
      }),
    ),
  );
  assert.ok(overhangMarkup.includes('value="20"'), 'LabeledNumberInput clamps below-min angle to constraint.min=20');
  const highlightedInputs = overhangMarkup.match(/#f59e0b/g) ?? [];
  assert.ok(highlightedInputs.length > 0, 'overridden category density field renders amber highlight');

  const cleanMarkup = renderCategory('overhang');
  assert.ok(!cleanMarkup.includes('#f59e0b'), 'inherited category density fields render without override highlight');

  const geometryBase: AutoSupportSettings = {
    ...cleanBase,
    sizingBand: { ...cleanBase.sizingBand, shaftDiameterMm: 1.1 },
    categoryPresets: {
      overhang: {
        sizingPreset: 'detail',
        areaPerSupportMm2: 16,
        sizingBand: { tipLengthMm: 4 },
      },
    },
  };
  const afterField = categoryMod.updateCategorySizingBandField(geometryBase, 'overhang', 'shaftDiameterMm', 0.7);
  assert.deepEqual(afterField.categoryPresets.overhang, {
    sizingPreset: 'detail',
    areaPerSupportMm2: 16,
    sizingBand: { tipLengthMm: 4, shaftDiameterMm: 0.7 },
  }, 'field edit patches only the category band and preserves its other overrides');
  assert.deepEqual(afterField.sizingBand, geometryBase.sizingBand, 'field edit leaves the global band unchanged');
  assert.equal(afterField.categoryPresets.island, undefined, 'field edit leaves other categories unchanged');

  const copiedBand = { ...geometryBase.sizingBand, shaftDiameterMm: 0.9 };
  const afterCopy = categoryMod.copyCategorySizingBand(afterField, 'overhang', copiedBand);
  assert.deepEqual(afterCopy.categoryPresets.overhang?.sizingBand, copiedBand, 'copy replaces the category band');
  assert.equal(afterCopy.categoryPresets.overhang?.sizingPreset, 'detail', 'copy preserves the geometry preset reference');
  assert.equal(afterCopy.categoryPresets.overhang?.areaPerSupportMm2, 16, 'copy preserves density overrides');
  assert.deepEqual(afterCopy.sizingBand, geometryBase.sizingBand, 'copy leaves the global band unchanged');
});

test('Support Geometry separates category sizing overrides from the fallback band', () => {
  const base = getSettings().autoSupport;
  const draft: AutoSupportSettings = {
    ...base,
    sizingBand: { ...base.sizingBand, shaftDiameterMm: 1.1 },
    categoryPresets: {
      island: { sizingBand: { shaftDiameterMm: 0.55, tipLengthMm: 4 } },
    },
  };
  const html = renderBody(draft, { initialTab: 'structure' as never });
  assert.ok(html.includes('Category sizing overrides'), 'category sizing override section is labeled');
  assert.ok(html.includes('These tip, shaft, and root values apply only to the selected support category'), 'category scope hint is explicit');
  assert.ok(html.includes('Fallback sizing'), 'global fallback section is labeled');
  assert.ok(html.includes('Used by any category without a geometry preset or category sizing override'), 'fallback scope hint is explicit');
  assert.ok(html.includes('Copy into category'), 'category copy action is scoped');
  assert.ok(html.includes('Copy into fallback'), 'fallback copy action is scoped');
  assert.ok(html.includes('value="0.55"'), 'category fields display effective override values');
  assert.ok(html.includes('value="1.1"'), 'fallback fields display the global band');
  assert.ok(html.includes('#f59e0b'), 'overridden category geometry fields are highlighted');
});

test('category and global sizing bounds edits stay scoped, adjust min/max pairs, and clear together with category overrides', async () => {
  const categoryMod = await import('@/components/controls/autoSupport/AutoSupportCategoryPresetsSection') as Record<string, any>;
  const bodyMod = await import('@/components/controls/autoSupport/AutoSupportSettingsBody') as Record<string, any>;
  const geometryMod = await import('@/components/controls/autoSupport/AutoSupportGeometrySection') as Record<string, any>;
  const { resolveEffectiveSizingBounds } = await import('@/supports/autoSupport');
  assert.equal(typeof categoryMod.updateCategorySizingBoundsField, 'function', 'updateCategorySizingBoundsField helper exported');
  assert.equal(typeof bodyMod.updateGlobalSizingBoundsField, 'function', 'updateGlobalSizingBoundsField helper exported');
  assert.equal(typeof categoryMod.clearCategory, 'function', 'clearCategory helper exported');

  const base: AutoSupportSettings = {
    ...getSettings().autoSupport,
    sizingBounds: {},
    categoryPresets: {},
  };

  const catEdit = categoryMod.updateCategorySizingBoundsField(base, 'island', 'minShaftDiameterMm', 0.6);
  assert.deepEqual(catEdit.categoryPresets.island?.sizingBounds, { minShaftDiameterMm: 0.6 });
  assert.deepEqual(catEdit.sizingBounds, {}, 'category bounds edit leaves global bounds unchanged');

  const globalEdit = bodyMod.updateGlobalSizingBoundsField(base, 'maxShaftDiameterMm', 2.2);
  assert.deepEqual(globalEdit.sizingBounds, { maxShaftDiameterMm: 2.2 });
  assert.deepEqual(globalEdit.categoryPresets, {}, 'global bounds edit leaves category presets unchanged');
  assert.equal(
    resolveEffectiveSizingBounds('island', globalEdit).maxShaftDiameterMm,
    2.2,
    'category inherits global size bounds when it leaves them unset',
  );

  const clampedGlobal = bodyMod.updateGlobalSizingBoundsField(base, 'minShaftDiameterMm', 99);
  assert.deepEqual(
    clampedGlobal.sizingBounds,
    { minShaftDiameterMm: 3, maxShaftDiameterMm: 3 },
    'bounds clamp to the field constraint and carry the pair with them',
  );

  const raisedMin = categoryMod.updateCategorySizingBoundsField(base, 'island', 'minShaftDiameterMm', 2.5);
  assert.deepEqual(
    raisedMin.categoryPresets.island?.sizingBounds,
    { minShaftDiameterMm: 2.5, maxShaftDiameterMm: 2.5 },
    'raising min above the effective max raises max with it',
  );
  const loweredMax = categoryMod.updateCategorySizingBoundsField(raisedMin, 'island', 'maxShaftDiameterMm', 0.5);
  assert.deepEqual(
    loweredMax.categoryPresets.island?.sizingBounds,
    { minShaftDiameterMm: 0.5, maxShaftDiameterMm: 0.5 },
    'lowering max below the effective min lowers min with it',
  );

  const tipMin = categoryMod.updateCategorySizingBoundsField(base, 'island', 'minTipContactDiameterMm', 1.2);
  assert.deepEqual(
    tipMin.categoryPresets.island?.sizingBounds,
    { minTipContactDiameterMm: 1.2, maxTipContactDiameterMm: 1.2 },
    'raising min tip raises max tip with it',
  );
  const tipMax = categoryMod.updateCategorySizingBoundsField(tipMin, 'island', 'maxTipContactDiameterMm', 0.4);
  assert.deepEqual(
    tipMax.categoryPresets.island?.sizingBounds,
    { minTipContactDiameterMm: 0.4, maxTipContactDiameterMm: 0.4 },
    'lowering max tip lowers min tip with it',
  );

  const globalMin = bodyMod.updateGlobalSizingBoundsField(base, 'minShaftDiameterMm', 2.9);
  assert.deepEqual(globalMin.sizingBounds, { minShaftDiameterMm: 2.9, maxShaftDiameterMm: 2.9 });
  const globalMax = bodyMod.updateGlobalSizingBoundsField(globalMin, 'maxShaftDiameterMm', 0.6);
  assert.deepEqual(globalMax.sizingBounds, { minShaftDiameterMm: 0.6, maxShaftDiameterMm: 0.6 });

  const cleared = categoryMod.clearCategory(tipMin, 'island');
  assert.equal(cleared.categoryPresets.island, undefined, 'clearing category overrides drops its sizing bounds');
});

test('category bounds render min/max controls and highlight explicit bounds only', () => {
  const base = getSettings().autoSupport;
  const withBounds = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportCategoryPresetsSection, {
        draft: {
          ...base,
          categoryPresets: {
            overhang: { sizingBounds: { minShaftDiameterMm: 0.55 } },
          },
        },
        setDraft: (() => {}) as React.Dispatch<React.SetStateAction<AutoSupportSettings>>,
        initialCategory: 'overhang',
      }),
    ),
  );
  assert.ok(withBounds.includes('Min Tip Contact'), 'min tip bound control renders');
  assert.ok(withBounds.includes('Max Tip Contact'), 'max tip bound control renders');
  assert.ok(withBounds.includes('Min Shaft Diameter'), 'min shaft bound control renders');
  assert.ok(withBounds.includes('Max Shaft Diameter'), 'max shaft bound control renders');
  assert.ok(withBounds.includes('value="0.55"'), 'explicit category bound renders its value');
  assert.ok(withBounds.includes('#f59e0b'), 'explicit category bound field is highlighted');

  const cleanBounds = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(AutoSupportCategoryPresetsSection, {
        draft: { ...base, categoryPresets: {} },
        setDraft: (() => {}) as React.Dispatch<React.SetStateAction<AutoSupportSettings>>,
        initialCategory: 'overhang',
      }),
    ),
  );
  assert.ok(!cleanBounds.includes('#f59e0b'), 'unset category bounds render without override highlight');
});


test('auto-support dropdowns carry category, preset, and tier colour swatches', async () => {
  const categoryMod = await import('@/components/controls/autoSupport/AutoSupportCategoryPresetsSection');
  const options = categoryMod.categoryGeometryOptions(
    [{ id: 'detail', name: 'Detail' }, { id: 'custom', name: 'My Custom' }],
    'detail',
    (descriptor: MessageDescriptor) => i18n._(descriptor),
  );
  for (const option of options) {
    assert.ok(option.icon, `${option.value} option carries an icon`);
  }
  const iconHtml = (value: string) => renderToStaticMarkup(options.find((opt) => opt.value === value)?.icon);
  assert.ok(iconHtml('').includes('var(--text-muted)'), 'fallback option uses a hollow muted swatch');
  assert.ok(iconHtml('detail').includes('#38bdf8'), 'manual preset option uses its preset colour');
  assert.ok(iconHtml('custom').includes('var(--accent)'), 'unknown preset falls back to the accent colour');

  assert.ok(renderCategory('island').includes('#0a84ff'), 'island category trigger shows its swatch colour');
  assert.ok(renderCategory('overhang').includes('#ff9f0a'), 'overhang category trigger shows its swatch colour');

  assert.ok(renderPresetSelect('light').includes('#38bdf8'), 'light tier swatch renders in the trigger');
  assert.ok(renderPresetSelect('medium').includes('#f59e0b'), 'medium tier swatch renders in the trigger');
  assert.ok(renderPresetSelect('heavy').includes('#fb7185'), 'heavy tier swatch renders in the trigger');

  const rows = autoSupportPresetOptions(
    getAutoSupportPresets(),
    getActiveAutoSupportPresetId(),
    (descriptor) => i18n._(descriptor),
  );
  for (const id of ['light', 'medium', 'heavy']) {
    const row = rows.find((option) => option.value === id);
    assert.ok(row?.icon, `${id} menu row carries a swatch icon`);
  }
});

test('SupportFocusToggle renders On/Off states and the configured keycap', () => {
  const renderToggle = (enabled: boolean) => renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(SupportFocusToggleView, {
        enabled,
        keycap: 'F',
        onToggle: () => {},
      }),
    ),
  );

  const onMarkup = renderToggle(true);
  assert.ok(onMarkup.includes('Single object focus'), 'toggle names the setting');
  assert.ok(onMarkup.includes('On'), 'enabled state reads On');
  assert.ok(onMarkup.includes('>F<'), 'toggle shows the F keycap');
  assert.ok(onMarkup.includes('aria-pressed="true"'), 'enabled state is pressed');

  const offMarkup = renderToggle(false);
  assert.ok(offMarkup.includes('Off'), 'disabled state reads Off');
  assert.ok(offMarkup.includes('>F<'), 'toggle still shows the F keycap');
  assert.ok(offMarkup.includes('aria-pressed="false"'), 'disabled state is not pressed');
});

test('batch replace subtitle reports how many selected models have supports', () => {
  const translate = (descriptor: MessageDescriptor) => i18n._(descriptor);

  assert.equal(
    formatBatchReplaceSubtitle(translate, 1, 5),
    '1 of 5 selected models already has supports. How would you like to proceed?',
  );
  assert.equal(
    formatBatchReplaceSubtitle(translate, 2, 5),
    '2 of 5 selected models already have supports. How would you like to proceed?',
  );
});

test('ModelManagerPanel exposes Select All only with multiple visible models and marks all-selected', () => {
  const model = (id: string, visible = true) => ({
    id,
    name: id,
    visible,
    polygonCount: 12,
    fileSizeBytes: 1024,
  }) as never;
  const renderPanel = (models: unknown[], selectedModelIds: string[]) => renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { i18n },
      React.createElement(ModelManagerPanel, {
        models: models as never,
        activeModelId: 'a',
        selectedModelIds,
        onSelect: () => {},
        onSelectAllModels: () => {},
        onDelete: () => {},
        onVisibilityChange: () => {},
      }),
    ),
  );

  const partial = renderPanel([model('a'), model('b')], ['a']);
  assert.ok(partial.includes('aria-label="Select all visible models"'), 'Select All button renders for multiple visible models');
  assert.ok(partial.includes('title="Select all visible models"'), 'unselected button describes the action');
  assert.ok(partial.includes('aria-pressed="false"'), 'partial selection is not all-selected');

  const all = renderPanel([model('a'), model('b'), model('hidden', false)], ['a', 'b']);
  assert.ok(all.includes('title="All visible models are selected"'), 'all visible selected is reflected in the tooltip');
  assert.ok(all.includes('aria-pressed="true"'), 'all visible selected marks the toggle pressed');

  const single = renderPanel([model('a')], ['a']);
  assert.ok(!single.includes('aria-label="Select all visible models"'), 'a single visible model has no Select All button');
});
