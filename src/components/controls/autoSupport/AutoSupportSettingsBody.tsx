"use client";

import React from 'react';
import { Bug, Compass, GitBranch, Grid2x2, Layers, Ruler, ScanSearch, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { useLingui } from '@lingui/react';
import { msg } from '@lingui/core/macro';
import type { CSSProperties } from 'react';
import { LabeledNumberInput, LabeledToggleInput } from '@/components/settings/profileFormAtoms';
import type { AutoSupportSettings, AutoSupportDiagnosticKey } from '@/supports/autoSupport';
import {
  SIZING_BOUNDS_CONSTRAINTS,
  normalizeSizingBounds,
  type SizingBoundsFieldKey,
} from '@/supports/autoSupport/settings';
import { resolveEffectiveSizingBounds } from '@/supports/autoSupport/parameterSizing';
import { AutoSupportPresetSelector, AutoSupportSettingsFooterActions } from './AutoSupportPresets';
import { AutoSupportIslandCoverageField } from './AutoSupportIslandCoverageField';
import { AutoSupportStructureStyleField } from './AutoSupportStructureStyleField';
import { AutoSupportGeometrySection, CopyFromManualPresetControl } from './AutoSupportGeometrySection';
import {
  AutoSupportCategoryPresetsSection,
  adjustSizingBoundsPair,
} from './AutoSupportCategoryPresetsSection';
import { AutoSupportBracingSection } from './AutoSupportBracingSection';
import {
  BranchingLoadSvg,
  FanEnvelopeSvg,
  IslandDetectionSvg,
  IslandMergeRadiusSvg,
  MinimaReinforcementSvg,
  OverhangAngleSvg,
  StabilizationAnchorsSvg,
  SupportDensityGridSvg,
} from './AutoSupportDiagrams';
import { useLocaleFormat } from '@/hooks/useLocaleFormat';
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
  LOCKED_PROFILE_HINT,
  type AutoSupportFieldRef,
  type AutoSupportSectionDef,
  type AutoSupportTabKey,
  type KnobDef,
  type ToggleDef,
} from './autoSupportPanelTabs';

const FIELD_CARD_STYLE: CSSProperties = {
  borderColor: 'var(--border-subtle)',
  background: 'var(--surface-1)',
};

const VISUAL_FRAME_STYLE: CSSProperties = {
  borderColor: 'var(--border-subtle)',
  background: 'var(--surface-0)',
};

const decimalsForStep = (step: number) => (step < 0.1 ? 2 : step < 1 ? 1 : 0);

function normalizeFieldValue(min: number, max: number, step: number, raw: number): number {
  const clamped = Math.min(max, Math.max(min, raw));
  return Number(clamped.toFixed(decimalsForStep(step)));
}

export function updateGlobalSizingBoundsField(
  current: AutoSupportSettings,
  key: SizingBoundsFieldKey,
  value: number,
): AutoSupportSettings {
  const constraint = SIZING_BOUNDS_CONSTRAINTS[key];
  const clamped = normalizeFieldValue(constraint.min, constraint.max, constraint.step, value);
  const nextBounds = adjustSizingBoundsPair(
    current.sizingBounds,
    key,
    clamped,
    resolveEffectiveSizingBounds(null, current),
  );
  return {
    ...current,
    sizingBounds: normalizeSizingBounds(nextBounds) ?? {},
  };
}

function NumberField({
  knob,
  draft,
  setDraft,
  locked,
}: {
  knob: KnobDef;
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  locked?: boolean;
}) {
  const { _ } = useLingui();
  const hint = _(knob.hint);
  const label = _(knob.label);
  const help = locked ? _(LOCKED_PROFILE_HINT) : hint;

  const field = (
    <LabeledNumberInput
      label={label}
      unit={knob.unit || undefined}
      helpText={help}
      title={locked ? undefined : hint}
      disabled={locked}
      value={draft[knob.key]}
      step={knob.step}
      onChange={(value) => setDraft((current) => ({
        ...current,
        [knob.key]: normalizeFieldValue(knob.min, knob.max, knob.step, value),
      }))}
    />
  );

  if (!locked) return <div className="space-y-1">{field}</div>;
  return <Tooltip content={help} fullWidth wrapperClassName="w-full [&>*]:w-full">{field}</Tooltip>;
}

function ToggleField({
  toggle,
  draft,
  setDraft,
  locked,
}: {
  toggle: ToggleDef;
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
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
  return <Tooltip content={help} fullWidth wrapperClassName="w-full [&>*]:w-full">{field}</Tooltip>;
}

function renderSectionIcon(key: AutoSupportSectionDef['key']) {
  const iconProps = { className: 'h-4 w-4', style: { color: 'var(--accent)' }, 'aria-hidden': true as const };
  switch (key) {
    case 'structure':
      return <Layers {...iconProps} />;
    case 'geometry':
      return <Ruler {...iconProps} />;
    case 'bracing':
      return <Grid2x2 {...iconProps} />;
    case 'overhangs':
      return <Compass {...iconProps} />;
    case 'detection':
      return <ScanSearch {...iconProps} />;
    case 'distribution':
      return <GitBranch {...iconProps} />;
    case 'stability':
      return <ShieldCheck {...iconProps} />;
    case 'debug':
      return <SlidersHorizontal {...iconProps} />;
  }
}

function FieldCard({
  section,
  headerAction,
  children,
}: {
  section: AutoSupportSectionDef;
  headerAction?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { _ } = useLingui();

  return (
    <section className="rounded-md border p-3" style={FIELD_CARD_STYLE}>
      <div className="flex items-start gap-2">
        <span
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'color-mix(in srgb, var(--surface-2), transparent 8%)',
          }}
        >
          {renderSectionIcon(section.key)}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-xs font-semibold" style={{ color: 'var(--text-strong)' }}>
            {_(section.label)}
          </h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
            {_(section.hint)}
          </p>
        </div>
        {headerAction && <div className="shrink-0">{headerAction}</div>}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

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
  diagnostics: Record<AutoSupportDiagnosticKey, boolean>;
  onToggleDiagnostic: (key: AutoSupportDiagnosticKey, enabled: boolean) => void;
  debugMode: boolean;
  onToggleDebugMode: () => void;
}) {
  const { _ } = useLingui();
  const simplifiedHint = _(msg`Debug: simplified support render — contact disks/cones plus line vectors instead of full shafts`);
  const debugModeHint = _(msg`Debug: show the last run's sizing factors and forest report in the panel`);

  return (
    <section className="rounded-md border p-3" style={FIELD_CARD_STYLE}>
      <div className="flex items-start gap-2">
        <span
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'color-mix(in srgb, var(--surface-2), transparent 8%)',
          }}
        >
          <Bug className="h-4 w-4" style={{ color: 'var(--accent-secondary)' }} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-xs font-semibold" style={{ color: 'var(--text-strong)' }}>
            {_(DEBUG_DIAGNOSTICS_HEADING)}
          </h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
            {_(msg`Instant view switches that apply immediately without modifying the active preset.`)}
          </p>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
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
        <LabeledToggleInput
          label={_(msg`Simplified`)}
          helpText={simplifiedHint}
          title={simplifiedHint}
          checked={debugSimpleRender}
          onChange={onToggleDebugSimpleRender}
        />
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

function tabIcon(key: AutoSupportTabKey) {
  switch (key) {
    case 'structure':
      return Layers;
    case 'detection':
      return Compass;
    case 'stability':
      return GitBranch;
    case 'advanced':
      return Bug;
  }
}

export type AutoSupportSettingsBodyProps = {
  draft: AutoSupportSettings;
  setDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>>;
  debugSimpleRender: boolean;
  onToggleDebugSimpleRender: () => void;
  diagnostics: Record<AutoSupportDiagnosticKey, boolean>;
  onToggleDiagnostic: (key: AutoSupportDiagnosticKey, enabled: boolean) => void;
  debugMode: boolean;
  onToggleDebugMode: () => void;
  presetLocked: boolean;
  initialTab?: AutoSupportTabKey;
};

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
  initialTab = 'structure',
}: AutoSupportSettingsBodyProps) {
  const { _ } = useLingui();
  const fmt = useLocaleFormat();
  const [activeTab, setActiveTab] = React.useState<AutoSupportTabKey>(initialTab);
  const activeTabDef = AUTO_SUPPORT_TABS.find((tab) => tab.key === activeTab) ?? AUTO_SUPPORT_TABS[0];

  const latticeKnob = KNOB_BY_KEY.get('latticeSpacingMm');
  const sizeScaleKnob = KNOB_BY_KEY.get('sizeScale');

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
      case 'structureStyle':
        return (
          <AutoSupportStructureStyleField
            key="structureStyle"
            draft={draft}
            setDraft={setDraft}
            disabled={presetLocked}
            latticeSpacingControl={latticeKnob ? (
              <NumberField knob={latticeKnob} draft={draft} setDraft={setDraft} locked={presetLocked} />
            ) : undefined}
          />
        );
      case 'categoryPresets':
        return (
          <AutoSupportCategoryPresetsSection
            key="categoryPresets"
            draft={draft}
            setDraft={setDraft}
            disabled={presetLocked}
          />
        );
      case 'sizingGeometry': {
        const fallbackBounds = resolveEffectiveSizingBounds(null, draft);
        const fallbackBoundsOverrides = {
          minShaftDiameterMm: draft.sizingBounds.minShaftDiameterMm !== undefined,
          maxShaftDiameterMm: draft.sizingBounds.maxShaftDiameterMm !== undefined,
          minTipContactDiameterMm: draft.sizingBounds.minTipContactDiameterMm !== undefined,
          maxTipContactDiameterMm: draft.sizingBounds.maxTipContactDiameterMm !== undefined,
        };
        return (
          <div
            key="sizingGeometry"
            className="space-y-2 border-t pt-3"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
                  {_(msg`Fallback sizing`)}
                </div>
                <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {_(msg`Used by any category without a geometry preset or category sizing override. Support Size applies to every category.`)}
                </p>
              </div>
              <CopyFromManualPresetControl
                onCopy={(band) => setDraft((current) => ({ ...current, sizingBand: band }))}
                disabled={presetLocked}
                label={msg`Copy into fallback`}
                ariaLabel={msg`Copy a manual preset into the fallback band`}
              />
            </div>
            <AutoSupportGeometrySection
              band={draft.sizingBand}
              sizeScale={draft.sizeScale}
              onFieldChange={(key, value) => setDraft((current) => ({
                ...current,
                sizingBand: { ...current.sizingBand, [key]: value },
              }))}
              disabled={presetLocked}
              sizeScaleControl={sizeScaleKnob ? (
                <NumberField knob={sizeScaleKnob} draft={draft} setDraft={setDraft} locked={presetLocked} />
              ) : undefined}
              bounds={fallbackBounds}
              onBoundsFieldChange={(key, value) => setDraft((current) => updateGlobalSizingBoundsField(current, key, value))}
              overriddenBoundsFields={fallbackBoundsOverrides}
            />
          </div>
        );
      }
      case 'bracingSection':
        return (
          <AutoSupportBracingSection
            key="bracingSection"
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
        return knob ? (
          <NumberField key={field.key} knob={knob} draft={draft} setDraft={setDraft} locked={presetLocked} />
        ) : null;
      }
    }
  };

  const renderSection = (section: AutoSupportSectionDef) => {
    if (section.key === 'structure') {
      return (
        <FieldCard key={section.key} section={section}>
          {renderField({ kind: 'structureStyle' })}
        </FieldCard>
      );
    }

    if (section.key === 'geometry') {
      return (
        <FieldCard
          key={section.key}
          section={section}
        >
          <div className="space-y-3">
            {renderField({ kind: 'categoryPresets' })}
            {renderField({ kind: 'sizingGeometry' })}
          </div>
        </FieldCard>
      );
    }

    if (section.key === 'bracing') {
      return (
        <FieldCard key={section.key} section={section}>
          {renderField({ kind: 'bracingSection' })}
        </FieldCard>
      );
    }

    if (section.key === 'overhangs') {
      const fields = AUTO_SUPPORT_FIELD_GROUPS.overhangs.flatMap((group) => group.fields);
      return (
        <FieldCard key={section.key} section={section}>
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
                <OverhangAngleSvg overhangAngleDeg={draft.overhangSelfSupportAngleDeg} />
                <div
                  className="flex items-center justify-between border-t px-3 py-1.5"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                >
                  <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                    {_(msg`Self-Support Angle`)}
                  </span>
                  <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                    {fmt.quantity(draft.overhangSelfSupportAngleDeg, 0, 'degree')}
                  </span>
                </div>
              </div>
              <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
                <SupportDensityGridSvg
                  areaPerSupportMm2={draft.areaPerSupportMm2}
                  flatDensityBoost={draft.flatDensityBoost}
                  slopeRelaxFactor={draft.slopeRelaxFactor}
                  overhangAngleDeg={draft.overhangSelfSupportAngleDeg}
                />
                <div
                  className="grid grid-cols-2 divide-x border-t text-center"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                >
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Flat`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(Math.sqrt(Math.max(1, draft.areaPerSupportMm2)) * draft.flatDensityBoost, 1, 'mm')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Slope`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(Math.sqrt(Math.max(1, draft.areaPerSupportMm2)) * draft.slopeRelaxFactor, 1, 'mm')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {fields.map(renderField)}
            </div>
          </div>
        </FieldCard>
      );
    }

    if (section.key === 'distribution') {
      const fields = AUTO_SUPPORT_FIELD_GROUPS.distribution.flatMap((group) => group.fields);
      return (
        <FieldCard key={section.key} section={section}>
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
                <FanEnvelopeSvg
                  leafFanRadiusMm={draft.leafFanRadiusMm}
                  leafFanMaxAngleDeg={draft.leafFanMaxAngleDeg}
                />
                <div
                  className="grid grid-cols-2 divide-x border-t text-center"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                >
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Reach`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(draft.leafFanRadiusMm, 1, 'mm')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Max Angle`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(draft.leafFanMaxAngleDeg, 0, 'degree')}
                    </span>
                  </div>
                </div>
              </div>
              <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
                <BranchingLoadSvg
                  maxAttachmentsPerTrunk={draft.maxAttachmentsPerTrunk}
                  knotWeightedLeafNormals={draft.knotWeightedLeafNormals}
                />
                <div
                  className="grid grid-cols-2 divide-x border-t text-center"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                >
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Max Branches`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.fixed(draft.maxAttachmentsPerTrunk, 0)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Cap Orbiting`)}
                    </span>
                    <span className="text-xs font-semibold" style={{ color: 'var(--text-strong)' }}>
                      {draft.knotWeightedLeafNormals ? _(msg`On`) : _(msg`Off`)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {fields.map(renderField)}
            </div>
          </div>
        </FieldCard>
      );
    }

    if (section.key === 'stability') {
      const stabToggle = TOGGLE_BY_KEY.get('stabilizationEnabled');
      const minimaToggle = TOGGLE_BY_KEY.get('minimaReinforcementEnabled');
      return (
        <FieldCard key={section.key} section={section}>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
              <StabilizationAnchorsSvg enabled={draft.stabilizationEnabled} />
              <div
                className="border-t p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
              >
                {stabToggle && (
                  <ToggleField toggle={stabToggle} draft={draft} setDraft={setDraft} locked={presetLocked} />
                )}
              </div>
            </div>
            <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
              <MinimaReinforcementSvg enabled={draft.minimaReinforcementEnabled} />
              <div
                className="border-t p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
              >
                {minimaToggle && (
                  <ToggleField toggle={minimaToggle} draft={draft} setDraft={setDraft} locked={presetLocked} />
                )}
              </div>
            </div>
          </div>
        </FieldCard>
      );
    }

    if (section.key === 'detection') {
      const numericKeys = ['minIslandAreaMm2', 'tipInfluenceRadiusMm', 'coverageTargetPercent'] as const;
      const filterFields = AUTO_SUPPORT_FIELD_GROUPS.detection[1]?.fields ?? [];
      const effectiveCoveragePct = draft.supportAllIslands ? 100 : Math.round(draft.islandCoverageSlider * 100);
      return (
        <FieldCard key={section.key} section={section}>
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
                <IslandDetectionSvg
                  islandCoverageSlider={draft.islandCoverageSlider}
                  minIslandAreaMm2={draft.minIslandAreaMm2}
                  supportAllIslands={draft.supportAllIslands}
                  supportAllMinimaIslands={draft.supportAllMinimaIslands}
                  suppressTrivialOverhangLedges={draft.suppressTrivialOverhangLedges}
                />
                <div
                  className="grid grid-cols-2 divide-x border-t text-center"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                >
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Coverage`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(effectiveCoveragePct, 0, 'percent')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Min Size`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(draft.minIslandAreaMm2, 2, 'mm2')}
                    </span>
                  </div>
                </div>
              </div>
              <div className="rounded-md border overflow-hidden" style={VISUAL_FRAME_STYLE}>
                <IslandMergeRadiusSvg
                  tipInfluenceRadiusMm={draft.tipInfluenceRadiusMm}
                  coverageTargetPercent={draft.coverageTargetPercent}
                />
                <div
                  className="grid grid-cols-2 divide-x border-t text-center"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--surface-1)' }}
                >
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Merge Radius`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(draft.tipInfluenceRadiusMm, 1, 'mm')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {_(msg`Target`)}
                    </span>
                    <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-strong)' }}>
                      {fmt.quantity(draft.coverageTargetPercent, 0, 'percent')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="space-y-3">
              {renderField({ kind: 'islandCoverage' })}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {numericKeys.map((key) => renderField({ kind: 'knob', key }))}
              </div>
            </div>
            <div
              className="col-span-full border-t"
              style={{ borderColor: 'var(--border-subtle)' }}
              aria-hidden="true"
            />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {filterFields.map(renderField)}
            </div>
          </div>
        </FieldCard>
      );
    }

    return (
      <FieldCard key={section.key} section={section}>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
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
        </div>
      </FieldCard>
    );
  };

  const primaryTabs = AUTO_SUPPORT_TABS.filter((tab) => tab.key !== 'advanced');
  const secondaryTabs = AUTO_SUPPORT_TABS.filter((tab) => tab.key === 'advanced');

  const renderTabButton = (tab: (typeof AUTO_SUPPORT_TABS)[number]) => {
    const active = tab.key === activeTab;
    const Icon = tabIcon(tab.key);
    const tabColor = tab.key === 'advanced' ? 'var(--accent-secondary)' : 'var(--accent)';
    return (
      <button
        key={tab.key}
        type="button"
        role="tab"
        aria-selected={active}
        title={_(tab.title)}
        onClick={() => setActiveTab(tab.key)}
        className="w-full rounded-sm border px-2.5 py-1.5 text-left transition-all duration-150"
        style={active
          ? {
              borderColor: `color-mix(in srgb, ${tabColor}, var(--border-subtle) 35%)`,
              background: `color-mix(in srgb, ${tabColor}, var(--surface-0) 84%)`,
              boxShadow: `0 0 0 1px color-mix(in srgb, ${tabColor}, transparent 76%) inset`,
            }
          : {
              borderColor: 'var(--border-subtle)',
              background: 'var(--surface-1)',
            }}
      >
        <div className="flex items-center gap-2.5">
          <Icon
            className="h-5 w-5 shrink-0"
            style={{ color: active ? tabColor : 'var(--text-muted)' }}
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1">
            <span
              className="block text-[15px] font-semibold leading-tight"
              style={{ color: 'var(--text-strong)' }}
            >
              {_(tab.label)}
            </span>
            <span
              className="block min-w-0 flex-1 truncate text-xs leading-tight"
              style={{ color: 'var(--text-muted)' }}
            >
              {_(tab.description)}
            </span>
          </span>
        </div>
      </button>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <AutoSupportPresetSelector draft={draft} setDraft={setDraft} />

      <div className="flex-1 min-h-0 flex">
        <div
          className="w-72 shrink-0 min-h-0 p-2.5"
          style={{
            borderRight: '1px solid var(--border-subtle)',
            background: 'linear-gradient(180deg, color-mix(in srgb, var(--surface-1), transparent 6%), color-mix(in srgb, var(--accent-secondary), var(--surface-1) 96%))',
          }}
        >
          <div
            className="h-full min-h-0 overflow-y-auto custom-scrollbar flex flex-col"
            role="tablist"
            aria-label={_(msg`Auto-support settings sections`)}
          >
            <div className="space-y-1">
              {primaryTabs.map(renderTabButton)}
            </div>
            <div className="mt-auto space-y-1 pt-3">
              {secondaryTabs.map(renderTabButton)}
            </div>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden custom-scrollbar p-4">
          <div key={activeTab} className="animate-[settingsTabIn_180ms_ease-out] space-y-3">
            {activeTabDef.key !== 'advanced' && activeTabDef.sections.map((sectionKey) => {
              const section = AUTO_SUPPORT_POLICY_SECTIONS.find((candidate) => candidate.key === sectionKey);
              return section ? renderSection(section) : null;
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

                <section
                  className="rounded-md border p-3"
                  style={{
                    borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 36%)',
                    background: 'color-mix(in srgb, #d97706, var(--surface-1) 92%)',
                  }}
                >
                  <div className="flex items-start gap-2">
                    <span
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border"
                      style={{
                        borderColor: 'color-mix(in srgb, #d97706, var(--border-subtle) 45%)',
                        background: 'color-mix(in srgb, #d97706, var(--surface-1) 86%)',
                      }}
                    >
                      <SlidersHorizontal className="h-4 w-4" style={{ color: '#d97706' }} aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h3 className="text-xs font-semibold" style={{ color: 'var(--text-strong)' }}>
                        {_(AUTO_SUPPORT_ADVANCED_SECTION.label)}
                      </h3>
                      <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                        {_(AUTO_SUPPORT_ADVANCED_SECTION.hint)}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3">
                    <CalibrationFields draft={draft} setDraft={setDraft} locked={presetLocked} />
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      </div>

      <AutoSupportSettingsFooterActions draft={draft} setDraft={setDraft} />
    </div>
  );
}
