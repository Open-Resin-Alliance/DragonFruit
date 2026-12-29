# Auto-Support Presets

A preset is a named `autoSupport` settings block: the run policy an automatic
support pass follows — support density, overhang self-support angle, merge
radius, fan limits, the sizing band. Picking a preset applies the whole block;
the collection, the active selection and the preset file format are owned by
`src/supports/Settings/autoSupportPresets.ts`, and the built-ins' translated
names by `src/supports/Settings/autoSupportPresetMessages.ts`.

This is what the Auto Support panel's light/medium/heavy quick-select becomes: a
list the user can extend, rename, duplicate and share as a file.

## Category presets

`AutoSupportSettings.categoryPresets` adds optional per-category geometry and
density overrides to the existing auto-support preset. The map is keyed by
`AutoSupportSizingCategory` (`island`, `reinforcement`, `overhang` or
`stabilization`); each value is an `AutoSupportCategoryPreset`. Missing fields
inherit the selected category geometry preset, then the global `autoSupport`
block, and an empty map preserves today's behavior.

| Category | Geometry preset | Sizing override | Density override |
| --- | --- | --- | --- |
| `island` | Support Studio preset id for island/first-layer supports | `sizingBand`, `sizingBounds` | `islandCoverageSlider` |
| `reinforcement` | Support Studio preset id for reinforcement contacts | `sizingBand`, `sizingBounds` | `reinforcementRingRadiusMm`, `reinforcementRingCount` |
| `overhang` | Support Studio preset id for overhang supports | `sizingBand`, `sizingBounds` | `areaPerSupportMm2`, `overhangSelfSupportAngleDeg` |
| `stabilization` | Support Studio preset id for stabilization teeth | `sizingBand`, `sizingBounds` | `stabilizationSpacingMm`, `stabilizationButtressSpacingMm` |

`sizingBounds` sits beside `sizingBand` at both levels: `AutoSupportSettings.sizingBounds`
(default `{}`) for the global fallback, and `AutoSupportCategoryPreset.sizingBounds` for one
category. Each is a partial `SizingBounds` (`minShaftDiameterMm`, `maxShaftDiameterMm`,
`minTipContactDiameterMm`, `maxTipContactDiameterMm`); `normalizeSizingBounds` drops absent
or non-finite fields, clamps each present field with `SIZING_BOUNDS_CONSTRAINTS`, and keeps
`min <= max`. `applyAutoSupportSettingsPatch` merges a patch's `sizingBounds` per field and
clears the block with an empty object. `settingsForSizingCategory()` leaves both
`sizingBand` and `sizingBounds` from the category entry out of its density block, so a
category bound stays isolated from the global fallback; `effectiveSettingsForCategory()`
combines them for category-scoped sizing, and `resolveEffectiveSizingBounds` resolves
category `sizingBounds` over global `sizingBounds` over the monotone band-derived envelope.
Absent fields inherit those band-derived bounds.

The public surface is:

- `src/supports/autoSupport/settings.ts`: `AutoSupportCategoryPreset`,
  `AutoSupportSizingCategory`, `categoryPresets`,
  `settingsForSizingCategory()` and `applyAutoSupportSettingsPatch()`.
- `src/components/controls/autoSupport/AutoSupportCategoryPresetsSection.tsx`:
  the category selector, Support Studio geometry dropdown, per-field sizing
  overrides and density fields. It exports `updateCategorySizingBandField()` and
  `copyCategorySizingBand()` for those scoped edits. It is registered in
  `autoSupportPanelTabs.ts` and rendered by `AutoSupportSettingsBody.tsx` in
  **Support Geometry**.
- `src/supports/autoSupport/parameterSizing.ts`:
  `sizingCategoryForCandidate()` maps `CandidatePoint.source` to a category,
  `activeSizingBandForCategory()` and `activeSizingBandForCandidate()` resolve
  that category's Support Studio band and merge its partial `sizingBand`
  overrides, and `sizeParameters()` uses the resolved band.
  `effectiveSettingsForCategory()` combines the category's density and
  angle overrides with that band, so candidate generation, deduplication,
  traction optimization, force-budget additions, gap fill and placement all see
  one effective block per support kind. `effectiveOverhangSelfSupportAngleDeg()`
  exposes the overhang angle the island scan uses. A missing or deleted preset
  falls back to the run's `sizingBand`; it never fails the run.
- `src/supports/autoSupport/autoPlaceWorkerClient.ts` and
  `autoPlace.worker.shared.ts`: `resolvedSizingBandsForRun()` resolves every
  referenced custom band on the main thread and sends it as
  `AutoPlaceWorkerPayload.sizingBands`, because the worker has no preset store.

Minimal settings:

```ts
const settings = normalizeAutoSupportSettings({
  ...createDefaultAutoSupportSettings(),
  categoryPresets: {
    island: { islandCoverageSlider: 0.3 },
    reinforcement: { reinforcementRingRadiusMm: 2.5, reinforcementRingCount: 3 },
    overhang: {
      sizingPreset: 'anchor',
      sizingBand: {
        shaftDiameterMm: 0.72,
        tipLengthMm: 4.5,
      },
      sizingBounds: {
        minShaftDiameterMm: 0.72,
        maxTipContactDiameterMm: 0.6,
      },
      areaPerSupportMm2: 5,
      overhangSelfSupportAngleDeg: 35,
    },
    stabilization: {
      stabilizationSpacingMm: 2.5,
      stabilizationButtressSpacingMm: 8,
    },
  },
});
```

Constraints:

- Category keys and density field names are fixed. Unknown keys are dropped;
  optional numeric values are clamped with `AUTO_SUPPORT_CONSTRAINTS` or
  `AUTO_SUPPORT_CATEGORY_CONSTRAINTS`.
- `sizingPreset` is an open Support Studio id, not an auto-support preset id.
  The global `sizingBand` is still required and remains the fallback for any
  category field left unset and for a category with no resolvable preset.
- `categoryPresets[category].sizingBand` is a partial `SizingBand`: only the
  fields present are overridden, and each present field is clamped with
  `SIZING_BAND_CONSTRAINTS`. Resolution is per field:
  category `sizingBand` > the category's Support Studio preset band > the
  global `sizingBand`. A category can carry a geometry-only override with no
  `sizingPreset`; it inherits the remaining global fields.
- `sizingBounds` is a partial `SizingBounds` normalized by `normalizeSizingBounds`
  with `min <= max`. Resolution per bound is category `sizingBounds` > global
  `autoSupport.sizingBounds` > the band-derived envelope (`resolveEffectiveSizingBounds`);
  absent fields inherit the envelope.
- First-layer/start islands stay in the `island` category. `CandidatePoint.isStart`
  does not create a fifth preset category.
- Density inheritance is per field: an absent category entry or absent field
  uses the global value/engine constant. The resolved overhang block drives
  grid candidate density, traction optimization, surplus culling and
  force-budget additions; the resolved island, reinforcement and stabilization
  blocks drive their own candidates' geometry and spacing. **Clear category
  overrides** in the category selector removes the whole entry; Reset in the
  dialog restores the selected preset.

Related pages: [Auto-Support Preset Format](../reference/auto-support-preset-format.md),
[Auto-Supports](auto-supports.md), [Support System](support-system.md).

## Separate from the Support Studio presets

These are **two systems**, and neither store knows the other exists:

| | Support Studio presets | Auto-support presets |
| --- | --- | --- |
| File | `src/supports/Settings/presets.ts` | `src/supports/Settings/autoSupportPresets.ts` |
| Answers | how a *manually placed* support is built | how an automatic run is policed |
| Payload | tip / shaft / roots / base-flare geometry, and `autoSupport` is excluded from what they save | the `autoSupport` block and nothing else |
| Storage | `support-presets-v1` | `auto-support-presets-v1` |
| UX | pinned slots, hotkeys, reordering, one selection driving the whole settings panel | pick per run, save / revert, import / export |

They have no shared storage, state or files. The optional `categoryPresets` map is
the one coupling: a category can name a Support Studio preset id for geometry
and/or override individual sizing fields, while the global `sizingBand` remains
the fallback. See [Category presets](#category-presets).
A payload written by the band-as-data build carries a `sizingBand` object; the store
runs `migrateLegacySizingPreset` (from `src/supports/autoSupport/settings.ts`) as it
adopts or imports a payload, migrating a legacy global `sizingPreset` to that band.

## Public surface

| Function | Does |
| --- | --- |
| `getAutoSupportPresets()` | the collection: built-ins first, then the user's presets. One array per state, so a selection change hands React a new reference too |
| `getAutoSupportPreset(id)` | one preset, or `undefined` |
| `getActiveAutoSupportPresetId()` | the selected preset id, or `null` |
| `setActiveAutoSupportPreset(id)` | selects a preset and applies its block; `null` clears the selection without touching the settings |
| `createAutoSupportPreset(name)` | captures the live `autoSupport` block as a new preset and selects it |
| `saveAutoSupportPreset(id)` | writes the live block into a custom preset — the UI's Save; returns `false` on a built-in (`isBuiltIn: true`) or unknown id |
| `renameAutoSupportPreset(id, name)` | renames a user preset, returning the name actually applied; `null` for a built-in or unknown id |
| `duplicateAutoSupportPreset(id)` | copies a preset (built-ins included) under a new name, without selecting it |
| `deleteAutoSupportPreset(id)` | deletes a user preset; a built-in is refused |
| `restoreAutoSupportFactoryDefaults()` | puts the built-ins back to their factory settings, leaving the user's presets and the live settings alone (store-level helper with no UI caller) |
| `resetToActivePreset()` | re-applies the active preset over the live settings — the UI's Revert |
| `isAutoSupportPresetDirty()` | whether the live block still matches the active preset |
| `exportAutoSupportPresetToJson(id)` | the preset as a JSON document |
| `importAutoSupportPresetFromJson(text)` | validates a document and adds it, selecting and applying it |
| `translateAutoSupportPresetName(preset, translate)` | the display name: translated by id for a built-in, stored name otherwise |
| `subscribeToAutoSupportPresets(listener)` | subscription for React |
| `getAutoSupportPresetsSnapshot()` | client snapshot for `useSyncExternalStore` |
| `getAutoSupportPresetsServerSnapshot()` | server snapshot for `useSyncExternalStore`: a stable built-ins-only list |

Also exported: `AutoSupportPreset`, `AutoSupportPresetSettings`,
`AutoSupportPresetDocument`, `AUTO_SUPPORT_PRESETS_STORAGE_KEY`,
`AUTO_SUPPORT_ACTIVE_PRESET_ID_STORAGE_KEY`,
`AUTO_SUPPORT_PRESET_DOCUMENT_KIND` and `AUTO_SUPPORT_PRESET_FORMAT_VERSION`.

Nothing here reads or writes geometry. A preset's settings object is
`AutoSupportSettings` plus whatever other keys the file carried, so a preset
written by a newer build round-trips through this one unchanged.

## Built-ins

`light`, `medium` and `heavy`, whose settings are the Auto Support panel's tier
values — the same blocks the Support Studio preset store gives to Detail, Structure and
Anchor. Reusing those ids and values is what keeps existing users' settings where
they are.

Built-ins are defined in code and treated as the reserved tier:

- a stored record for a built-in id is locked (`isBuiltIn: true`) — the factory
  record is the base on every load;
- they cannot be renamed (their title is translated by id at render, so a stored
  rename could never be displayed) or deleted (the panel's tier row and the file
  format are defined in terms of those ids);
- they **cannot** be saved over (`saveAutoSupportPreset` returns `false` on a
  built-in) — users must **Duplicate** into a custom preset to edit and save,
  and `restoreAutoSupportFactoryDefaults()` has no UI caller.

## Storage and reload

| Key | Holds |
| --- | --- |
| `auto-support-presets-v1` | the collection: `{ byId, allIds }` |
| `auto-support-active-preset-id-v1` | the active preset id |

The active id is deliberately **not** duplicated inside the collection key: one
fact, one home, so the two cannot disagree. Both keys are written on every
change that touches them.

The collection is read **once, at module load**, and repaired there rather than
guarded at every read:

- unknown ids (never written, or from a build that no longer knows them) are dropped
- duplicate ids collapse to their first occurrence
- a record whose id is missing from the order is appended, so a preset cannot be lost
- a record whose settings are unusable keeps its name and gets the default block
- an active id that names nothing becomes no selection

No preset is active until the user picks one. Inferring a selection from the live
settings — as the Support Studio preset store does — would put a preset's name on settings
the user never tied to it, and the first knob edit would then read as a rewrite
of that preset.

## Active preset and the dirty state

Selecting a preset applies its block through the settings store, so the applied
values are the preset's and no stale keys survive from the previous one.

Editing a knob afterwards does **not** rewrite the preset and does **not** detach
it. `isAutoSupportPresetDirty()` turns true and the UI offers Save
(`saveAutoSupportPreset`) or Revert (`resetToActivePreset`). The alternatives were
worse: silently rewriting the preset destroys the reference point the user
reverts to, and silently clearing the selection loses the fact that they started
from one.

Only the keys the live settings block can hold take part in that comparison, so
a preset carrying a knob this build does not know never reads as permanently
edited.

## Preset files

Export writes one JSON document, described for users in
[Auto-Support Preset Format](../reference/auto-support-preset-format.md):

```json
{
  "kind": "dragonfruit-auto-support-preset",
  "formatVersion": 1,
  "exportedAt": "2026-01-01T00:00:00.000Z",
  "preset": { "name": "Heavy 0.05", "settings": { "areaPerSupportMm2": 5 } }
}
```

`kind` and `formatVersion` are matched exactly — an unknown one is a hard reject
with no migration attempt, the same rule the theme-profile importer follows. Each
rejection throws an `Error` whose message is meant to be shown as-is:

| Message | Cause |
| --- | --- |
| `Invalid auto-support preset file: not valid JSON.` | the text does not parse |
| `Invalid auto-support preset file: expected a JSON object.` | it parses, but is not an object |
| `Invalid auto-support preset file: unsupported kind.` | wrong or missing `kind` |
| `Invalid auto-support preset file: unsupported format version <value>.` | wrong or missing `formatVersion` |
| `Invalid auto-support preset file: missing preset.` | no `preset` object |
| `Invalid auto-support preset file: missing preset name.` | empty or absent `preset.name` |
| `Invalid auto-support preset file: settings must be an object.` | `preset.settings` is not an object |

An import that passes is added under a de-duplicated name, selected, and applied;
a rejected one adds nothing.

## Usage

```tsx
import { useSyncExternalStore } from 'react';
import {
  getActiveAutoSupportPresetId,
  getAutoSupportPresets,
  getAutoSupportPresetsServerSnapshot,
  getAutoSupportPresetsSnapshot,
  isAutoSupportPresetDirty,
  setActiveAutoSupportPreset,
  subscribeToAutoSupportPresets,
} from '@/supports/Settings/autoSupportPresets';

function usePresets() {
  useSyncExternalStore(
    subscribeToAutoSupportPresets,
    getAutoSupportPresetsSnapshot,
    getAutoSupportPresetsServerSnapshot,
  );
  return {
    presets: getAutoSupportPresets(),
    activeId: getActiveAutoSupportPresetId(),
    dirty: isAutoSupportPresetDirty(),
  };
}
```

The dirty flag follows the settings store as well, so a component that shows it
should also subscribe to `subscribeToSettings` from `src/supports/Settings/state.ts`.

```ts
setActiveAutoSupportPreset('light');   // apply the light policy
updateAutoSupportSettings({ areaPerSupportMm2: 12 });   // user edits a knob
isAutoSupportPresetDirty();            // true — the preset is untouched
saveAutoSupportPreset('light');        // false — built-ins are locked
const copy = duplicateAutoSupportPreset('light');
if (copy) saveAutoSupportPreset(copy.id); // save into the custom copy, or:
resetToActivePreset();                 // discard it
```

## Tests

`src/supports/__tests__/autoSupportPresets.test.ts` covers CRUD, the load repair
pass, the storage round trip, the dirty/save/revert cycle, import/export, every
rejection message and built-in integrity against the Support Studio preset table
plus the settings-key forward compatibility the format promises.

The test file loads the store through `require` with the require cache entry
deleted first: the module reads storage exactly once, at load, so a fresh
instance is the only way to exercise that path.
