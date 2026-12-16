# History and Undo/Redo

DragonFruit has a single, app-wide undo/redo history. Every editable domain
(supports, mesh smoothing, scene composition) registers actions against it and
pushes state through it. There is one history stack per session; Ctrl+Z / Ctrl+Shift+Z
drive it.

This page is the formal version of the guidance in `AGENTS.md` ("Undo/redo —
history handlers"). Read the invariants in **Constraints** before writing any
history code.

## Architecture

Three layers:

1. **Untyped core store** — `src/history/historyStore.ts`. Module-level singleton
   (`undoStack`, `redoStack`, `handlerMap`) with plain-string action types. No React.
2. **Typed façade** — `src/history/typedHistory.ts`. Binds an action type to its
   payload type via a generic map, so a push can't drift from the handler that
   inverts it.
3. **Domain modules** — e.g. `src/supports/history/`, `src/features/mesh-smoothing/history/`,
   the scene delta registry in `src/features/scene/useSceneCollectionManager.ts`.

Types live in `src/history/types.ts`:

```ts
export type HistoryDirection = 'undo' | 'redo';

export interface HistoryAction<Type extends string = string, Payload = unknown> {
  type: Type;
  description?: string;      // human-readable, shown in the undo/redo toast
  payload: Payload;          // serialized state needed to invert the action
  origin?: HistoryOrigin;    // stamped by pushHistory, not by the domain
}

export type HistoryHandler = (action: HistoryAction, direction: HistoryDirection) => boolean | void;
```

`origin` (`{ appMode, transformMode }`) is stamped centrally from an app-installed
provider so an undo can restore the tool the edit was made in. `page.tsx` only
restores the tools in `HISTORY_TRANSFORM_MODES`; a tool missing from that list
leaves the user where they are. When the entry belongs to another workspace,
the switch skips that workspace's remembered tool, which would otherwise
replace the restored one. Anything inside a tool (the hollowing solid-area edit
mode, the Support panel) is not part of the origin; a domain that needs it
restores it in its own handler.

## Using the typed façade (per domain)

Never call `pushHistory` / `registerHistoryHandler` directly — always go through
`createTypedHistory<Map>()`. The map binds each action type constant to its
payload type.

```ts
// actionTypes.ts
export const DO_THING = 'dom:do-thing' as const;
export type DoThingPayload = { before: Foo; after: Foo };
export type DomainHistoryPayloadMap = { [DO_THING]: DoThingPayload };

// history.ts
const history = createTypedHistory<DomainHistoryPayloadMap>();
export const pushDomainHistory = history.push;
export const registerDomainHistoryHandler = history.register;

// handlers.ts — register at app-root lifetime
export function registerDomainHistoryHandlers(): () => void {
  const unreg = registerDomainHistoryHandler(DO_THING, (payload, direction) => {
    if (!payload?.before || !payload?.after) return false;   // decline = discard
    if (direction === 'undo') apply(payload.before); else apply(payload.after);
    return true;
  });
  return unreg;
}
export function useDomainHistoryHandlers() {
  useEffect(() => registerDomainHistoryHandlers(), []);
}

// push site
pushDomainHistory({ type: DO_THING, description: 'Do thing', payload: { before, after } });
```

The `createTypedHistory` API is exactly `push` and `register`. Clearing and
subscribing go directly on the store: `clearHistory()`, `subscribeHistory`,
`subscribeHistoryOperations`, `subscribeHistoryDebug`. `peekUndo()` returns the
entry the next undo would pop, for code that has to know whether its own last
push is still on top; `peekHistoryStacks()` returns both stacks, bottom to top,
for code that ranks entries by their distance from the cursor. Both return the
stacks' own entries: read them, never mutate them.

Payloads are `structuredClone`d on every push and every stack hop, so typed
arrays (`Float32Array`, `Uint32Array`) survive and callers may mutate after
pushing. A push with `{ payloadOwned: true }` skips the clone: use it only for a
payload nothing else will mutate.

### Byte budget and discards

A push may pass `{ bytes }`: what the entry keeps alive, its payload and any
side registry it points into together. The store sums `bytes` over both stacks
and, after each push, discards the oldest undo entries until the sum fits
`MAX_HISTORY_BYTES_DESKTOP` (4 GiB, under Tauri) or `MAX_HISTORY_BYTES_WEB`
(512 MiB). It always keeps the newest entry. There is no entry-count limit.

An entry is *discarded* when the store drops it for good: a budget eviction, a
redo entry cleared by a new push, an entry its handler declined, `clearHistory`,
`discardHistoryEntries`, or a push made while pushes are suppressed. A domain
whose entries hold anything outside the payload frees it in a discard callback:

```ts
const history = createTypedHistory<DomainHistoryPayloadMap>(LABELS, {
  onDiscard: (type, payload) => registry.delete(payload.key),
});
history.push({ type: DO_THING, payload: { key } }, { payloadOwned: true, bytes: estimate(key) });
```

`onDiscard` is `registerHistoryDiscard(type, callback)` for every type in the
labels. `discardHistoryEntries(match)` removes every entry on either stack that
`match` selects and returns how many went; a handler that finds its step's data
gone after it already reported success uses it to drop the step.

### Suppressing pushes

`suppressHistoryPushes()` returns a release function. Until every caller has
released, each push is discarded instead of landing. A caller that records one
step for a whole operation suppresses the pushes its inner calls make, diffs the
state before and after, and pushes that diff once it has released.

```ts
const release = suppressHistoryPushes();
try {
  runOperationThatPushesInternally();
} finally {
  release();
}
pushDomainHistory({ type: DO_THING, payload: diff(before, after) });
```

### Support edits as entity deltas

`SUPPORT_EDIT_REPLACE`, `SUPPORT_MULTI_DELETE`, `SUPPORT_AUTO_BRACE_REPLACE` and
`SUPPORT_AUTO_PLACE` carry `{ changes }`: the entities that differ between the
state before and after the edit, from `diffSupportStates` in
`src/supports/history/supportDelta.ts`. The support store is copy-on-write, so an
unchanged entity is the same object in both states and a changed one keeps its
previous object; the diff compares by identity and holds entities by reference,
without copying. `pushSupportDelta` diffs, skips an edit that changed nothing, and
pushes with `bytes` of `SUPPORT_ENTITY_BYTES` per change. The handler writes one
side back with `applySupportEntityChanges` in `src/supports/state.ts`, which
leaves every untouched collection's identity alone. Capture the before-state as
the live state (`getSnapshot()`), never a `cloneSupportState` copy: a deep copy
shares no entity with the edited state, so every entity would count as changed.

## Dispatch semantics

When `undo()` / `redo()` pops an entry, dispatch runs every registered handler
for the action type and resolves to one of three outcomes:

| Handler situation                          | Result      | Store behavior                                                  |
| ------------------------------------------ | ----------- | --------------------------------------------------------------- |
| Handler returns `true` (or nothing)        | `applied`   | Entry moves to the opposite stack; `subscribeHistoryOperations` fires |
| Handler returns `false`                    | `declined`  | Entry **discarded** — the state needed is gone and stays gone   |
| No handler registered for the type         | `no-handler`| Entry **pushed back onto the same stack** to replay later       |

A `false` return is stable across retries, so the entry is discarded rather than
kept — keeping it would pin the top of the stack and block every entry beneath
it. A missing handler keeps the entry so it replays once a handler registers;
this is the **stranded-stack hazard** (see below).

## Constraints

1. **Push and register through the typed façade**, never raw
   `pushHistory` / `registerHistoryHandler`.
2. **Register at app-root / always-mounted lifetime**, never gated on a render
   component. Handlers gated on a mesh being on screen make Ctrl+Z stop working
   depending on the render tree — silently. Supports register via
   `useSupportHistoryHandlers()` at the app root (`src/app/page.tsx`); scene and
   mesh-smoothing register in always-mounted hooks.
3. **Everything pushed to the stack needs a handler.** An unhandled entry
   strands the stack: `undo()` pops it, finds no handler, and pushes it back
   forever. A marker with no undo behavior would need a pass-through
   (`() => true`), but prefer not to push one. Each marker is a Ctrl+Z that does
   nothing visible. The post-slice marker cost one per sliced plate, and after a
   multi-plate slice undo looked broken. To learn whether the scene changed since
   some point, subscribe to history changes instead (`subscribeHistoryChanges`,
   as `useSlicedPlates` does).
4. **A new push clears the redo stack.**
5. **`origin` is stamped centrally** by `setHistoryOriginProvider`, not by
   domains. `subscribeHistoryOperations` drives tool restore + toast.

## Payload shapes

### Live scene transform batches

`useSceneCollectionManager` normally pushes one scene snapshot whenever
`updateModelTransforms` runs. Controls that emit multiple live updates during a
single gesture may pass `{ pushHistory: false }`, capture the original model and
support transforms before the first update, and call
`commitModelTransformsHistory` once when the gesture ends.

```ts
const beforeTransforms = scene.models.map(({ id, transform }) => ({
  id,
  transform: {
    position: transform.position.clone(),
    rotation: transform.rotation.clone(),
    scale: transform.scale.clone(),
  },
}));
const supportBefore = captureTransformSupportSnapshot();

scene.updateModelTransforms(liveUpdates, { pushHistory: false });

const supportAfter = captureTransformSupportSnapshot();
scene.commitModelTransformsHistory(beforeTransforms, 'Move Selected Models', {
  includeSupportState: true,
  supportBefore: supportBefore.support,
  supportAfter: supportAfter.support,
  kickstandBefore: supportBefore.kickstand,
  kickstandAfter: supportAfter.kickstand,
});
```

Transient updates are intentionally absent from undo history. The gesture-end
commit records the original and final states as the one reversible action.
Attached support and kickstand snapshots must cover that same before/after
gesture so undo restores the complete selection atomically. Capture every model
that the gesture may move, including linked peers; models omitted from
`beforeTransforms` cannot be restored by the resulting entry.

#### Bottom-anchored scaling

Panel scaling, scale reset, and gizmo scaling preserve each mesh's lowest
world-space Z, rather than its centre Z or a global lift target. Use
`preserveModelBottom` from `src/features/scene/selectionLiftDrop.ts` with the
model's transform from the start of the edit and the next candidate transform:

```ts
const anchored = preserveModelBottom(
  { ...model, transform: beforeTransform },
  nextTransform,
);
```

The helper returns a cloned transform and adjusts only `position.z`, using the
mesh vertices and the bounding-box centre offset, so tilted meshes are anchored
to their actual lowest point. Retain the same before-transform throughout a live
edit to avoid drift. Multi-selection scaling keeps horizontal spacing changes
but anchors each model independently. Do not apply plate/lift snapping to scaling
previews or commits: that would overwrite the preserved height. Record the
adjusted position and scale together in the existing single history step.

`src/components/organisms/panels/PreparePanelStack.tsx` routes scale edits and
Reset Scale through the shared selection handlers even when exactly one model
is selected. Do not send that single-model branch directly to
`transformHook.setScale` or `transformHook.resetScale`: those setters update only
the scale, not the compensating position. `TransformControls` uses its required
`onScaleCommit` callback for scale-field blur and Reset Scale, independently of
the generic `onTransformCommit` callback. This keeps scale history in one scene
step without changing the existing move/rotation commit paths:

```tsx
onScaleChange={handleScaleSelectedModels}
onResetScale={() => handleResetSelectedModels('scale')}
onScaleCommit={handleSelectionTransformCommit}
```

See [Transform and Positioning](../workflows/transform-and-positioning.md).

Three payload patterns exist:

- **Inline state** — the common case for supports: the payload carries the full
  surrounding subgraph (`branches`, `braces`, `kickstands`, …) so an add can be
  undone and a remove re-added with cascades intact.
- **Typed arrays** — mesh smoothing pushes `{ geometryKey, uniqueIds, before, after }`
  and the handler writes the recorded deltas back into the topology.
  A stroke over faces longer than the brush is the exception: it splits them first
  (`refineUnderStroke`), which changes the triangles, so it lands as a snapshot step
  through `replaceModelGeometry` instead, under the same "Brush stroke" label.
- **Scene deltas** — whole-scene actions push a `{ key }` pointing into
  `sceneDeltaRegistry` (in `useSceneCollectionManager.ts`), which holds what the
  step changed (see **Scene deltas** below).

**A move is a delta, not a copy.** A transform step stores the model's before and
after transform as `supportMoves` on the delta, and the history handler replays
`transformSupportsForModel` (inverse on undo) instead of restoring support
entities. Only a caller that also changes support *content* (an explicit
`supportBefore`/`supportAfter`) records entity changes.

### Scene deltas

A scene step stores only what changed. `src/features/scene/sceneHistoryDelta.ts`
holds the pure part:

- `SceneState` — models, active model, selection, and optionally plates, printer
  and support store, all by reference.
- `SceneDelta` — `changed` (per model, only the fields that differ, transforms
  compared by value), `added` and `removed` (the model and its index), and, when
  they differ, `selection`, `plates`, `printer`, `support` (entity changes from
  `diffSupportStates`), `supportMoves`, `modifiers`, a `setting` (build volume or
  plate layout) and a `mirror` operation.
- `diffSceneStates(before, after)`, `isEmptySceneDelta`, `applyModelDelta(models,
  delta, direction)`, `deltaGeometries(delta)` (the meshes the step keeps
  reachable) and `estimateSceneDeltaBytes`, which is what the step charges the
  history byte budget: the geometry no live model holds, 700 bytes per support
  entity and 1 KB per model record.

`pushSceneSnapshotHistory(before, after, …)` keeps its snapshot signature and diffs
the two snapshots; `pushSceneDelta(delta, description, modelId?)` pushes a delta a
caller built itself. Both push nothing for an empty delta. `applySceneDelta` writes
one side back: modifiers, setting, colours, models, selection, printer, plates,
then supports (or a reset when no model is left).

History is linear: every write that changes the scene is a step, so a delta
always applies to the state it was recorded against. Writes that used to bypass
history — imports, a build volume edit, a plate layout change, Scan for supports
and Undo repairs — push steps of their own. Every model write in the scene
manager goes through `commitModels`, which updates `modelsRef` before React
commits, so a step taken right after a write sees it.

The scene domain's `onDiscard` removes the registry entry, releases its lease
(below) and, on an idle callback, releases the geometry no live model, clipboard
entry or remaining step still holds. `getSceneHistoryBytes()` reports the
registry's total for the history debug panel.

### Scene transactions

An operation that makes many inner writes and pushes — an import that splits
supports, an autosave restore — runs inside `runSceneTransaction(run)`.
It captures the scene, suppresses pushes while `run` works, captures the scene
again and pushes the diff under the label `run` returns (`null` pushes nothing).
Transactions nest; only the outermost one records. `loadFiles`, `importSceneFile`
and `importSceneFiles` are transactions. `importSceneFile(file, { suppressHistory:
true })` restores without a step and then clears the history, which is how the
autosave recovery starts with an empty stack.

### Cooling mesh steps

In the desktop app, a step's meshes leave the JS heap once they are not near the
undo cursor. After every push of a mesh step and after every warm-up,
`coolOlderMeshSteps` ranks the mesh steps by distance from the cursor (undo
entries 0, 2, 4… from the top, redo entries 1, 3, 5…) and keeps the
`HOT_MESH_STEPS` (two) nearest in JS. `coolStep` uploads each of the others'
meshes that no live model, clipboard entry or hot step holds, pins them in the
native store under the lease `history:<key>` (`pinResidentMeshes` in
`src/utils/residentMesh.ts`), then drops their position and index
(`releasePositionAndIndex` in `src/utils/releaseGeometry.ts`); every other
attribute stays. The store packs and spills pinned meshes under pressure (see
[Native Mesh Store](native-mesh-store.md), **Pinned meshes**).

Undo or redo of a cold step goes through `warmStep`, which reads the meshes back,
restores the arrays and the resident record, rebuilds the BVH where there was
one and unpins. Steps that need a warm-up, or a mirror, are applied in order on
one promise chain, so a fast undo after them cannot overtake them. A step whose
meshes the store lost is discarded with a `[SceneHistory] step data is gone`
warning instead of being counted as applied. The web build does not cool: its
geometry stays in JS and `MAX_HISTORY_BYTES_WEB` bounds it.

### Releasing scene geometry

- `releaseGeometryStorage` drops attributes, index, morph data, BVH and the
  centered-position cache. GPU disposal alone left the arrays alive behind
  stale fibers and render lists. It is only used for geometry nothing can draw
  any more: the deferred-disposal queue keeps its arrays (a swapped mesh can
  still be in a render list for a frame), and a discarded step schedules the
  release on an idle callback that re-checks the retained set before touching
  anything, and waits out any running scene transaction.
- Prepare's merged support geometry is per model and is released when the model
  is deleted (the delete path calls `releasePrepareMergedSupportsFor`). The
  entry is re-pointed at an empty geometry before its buffers go: a stale view,
  mounted prop or fiber can still hold the entry object, and dropping only the
  map slot left hundreds of MB alive. A *replaced* entry is different — the
  previous mesh stays drawn until the replacement publishes, so that path keeps
  its arrays and only frees the GPU buffers.
- The mesh chunk store is swept when the scene empties too, not only when models
  arrive; skipping the empty case retained every deleted model's compressed
  mesh (~150-200 MB on a loaded scene).

### Plates on the scene snapshot

Beds ride on the same snapshot as the models, so an entry that changes the plate
list records them too: `captureSceneSnapshot` in
`src/features/scene/useSceneCollectionManager.ts` takes `{ plates, activePlateId }`
in its options, and `applySceneDelta` puts them back. Plates are compared only when
both snapshots carry them, so a models-only entry leaves the list exactly as it is.

`addPlate` and `removePlate` push such a snapshot. `removePlate` asks
`deleteModels` for `{ pushHistory: false }` and pushes the single entry itself:
undoing a models-only entry alone would bring the models back onto a bed that is
still gone and leave them on another plate. It keeps its synchronous signature for
callers and pushes from the deletion's completion, because `deleteModels` yields
to the UI before it finishes.

### Printer on the scene snapshot

Every snapshot records the printer it was taken under — `captureSceneSnapshot` always fills
`printerProfileId` from the profile store, and `applySceneDelta` puts it back when it differs.
The beds are spaced by the build volume, so an entry taken under one printer and undone under
another would restore models against frames that never applied to them.

Switching printers is a step of its own, pushed by the layout effect in
`useSceneCollectionManager` that watches the profile. That effect is also what shifts the
models with their beds when the cascade re-spaces them, and it remembers the footprint the
beds were laid out on in `laidOutFootprintRef`. `applySceneDelta` moves that memory along
with the restored printer: without it, restoring a step would look like a printer switch
and shift the models a second time.

Editing a profile's build volume, or the plate layout, is a step too when the scene has
models: the delta carries a `setting` with the old and new value. Applying it writes the
layout memory first and then the value (`updatePrinterProfile`, `saveMultiPlateSettings`),
so the layout effects see nothing to redo and the models land exactly where the step put
them.

### Geometry replacements with external modifiers

`scene.replaceModelGeometry` in `src/features/scene/useSceneCollectionManager.ts` accepts `{ meshModifiersAfter, meshModifiersBefore? }` for hollowing operations that must undo geometry and externally stored `ModelMeshModifiers` together. Pass the complete modifier value as `meshModifiersAfter` (or `null` to delete it); without it or `historyBefore`, the replacement creates no history entry. The optional `meshModifiersBefore` overrides the history before-state when Apply follows a draft edited over an earlier Apply: that geometry is hollow already, so restoring the draft verbatim would hollow it again at slice time, and the before-state is the earlier baked hollow instead.

```ts
scene.replaceModelGeometry(modelId, hollowedGeometry, 'Apply Hollowing', {
  meshModifiersAfter: appliedModifiers,
  meshModifiersBefore: previousBakedOrUnhollowedModifiers,
});
```

The scene history handler restores the modifier store before the models. A first Apply records the draft it applied, blockers included, as its before-state (the draft edits are steps of their own), and Remove Hollowing deletes the hollowing field while retaining unrelated modifiers. Later panel edits can create a new unbaked hollowing draft; Apply commits that draft as baked geometry. Step geometry remains available for redo; `useHollowingManager` and `prepareModelGeometry` discard only derived source, cavity, preview, and slice-preparation caches on reversal.

A tool that previews its change on the live model passes `historyBefore: { transform?, supportState? }` instead, so the step's before-state is the model as it was before the preview, and `transformAfter` so the final transform lands with the geometry in the same update.

Mirror records an operation rather than two meshes. It installs the baked mesh with pushes suppressed and then pushes `pushSceneDelta` with the transform change, the support changes and `mirror: { modelId, axes }`. Undo and redo mirror the model's current mesh again — `mirrorGeometryResident` in the desktop app, `bakeWithFlips` on the web — which restores the earlier mesh bit for bit, and then apply the rest of the delta. The step keeps no geometry.

### Mesh modifier edits

Hollowing and hole-punch drafts — the panel settings, the placed holes, the open
face — live in the model's mesh modifiers, and the panels resync from them
whenever the active model changes (the sync effect in `src/app/page.tsx`). So an
edit to a draft becomes undoable by recording the modifiers, and nothing else:

```ts
scene.setModelMeshModifiers(modelId, nextModifiers, {
  historyDescription: 'Edit Hole',
  merge: true,
});
```

With `historyDescription`, `setModelMeshModifiers` in
`src/features/scene/useSceneCollectionManager.ts` pushes a scene step whose
`modifiers` holds the modifiers before and after. Without it, the
write is not a step: use that for writes the app makes on its own (adopting a
rotation stamp, resyncing to what Rust accepted), never for a user's edit.

`merge` is for fields that report every keystroke and wheel notch. A write with
`merge` folds into the previous step when that step has the same description,
is for the same model, is less than a second old and is still on top of the
undo stack (`peekUndo()`); the step's after-modifiers are updated in place.
Discrete actions — adding, moving or deleting a hole — never merge.

An edit that also swaps the geometry (applying, removing or resetting holes)
passes the modifiers to `replaceModelGeometry` as `meshModifiersAfter` instead,
so the mesh and the modifiers that describe it go back as one step. Writing
the modifiers separately afterwards would leave two steps, the first of which
undoes the mesh but not the drafts.

### Hollowing solid areas

Solid areas ("blockers" in the code) are their own domain, `src/features/hollowing/history/`, with one
action, `hollowing:blockers-edit`, whose payload is the model's sorted
blocked-voxel indices before and after a click, a lasso or Clear. While the
blocker edit mode is open on that model, the handler moves the blockers being
edited; once Done has committed them, it moves the committed ones in the
modifiers and reopens the edit mode on that model, so undo goes back to where
the step was made. Steps walked through from there are still committed ones
and keep moving both sets until a new stroke starts an edit of its own. Done
itself pushes nothing: the edits already are the steps. A step
whose expected indices no longer match — from an edit session that ended
without Done — is declined and discarded.

## Keyboard wiring

`src/hotkeys/useUndoRedoHotkeys.ts` is the only keyboard entry point. Keydown
(capture) → `HotkeyRegistryManager` pushes the key into `hotkeyStore` → the
subscription notices the rising edge of `GLOBAL.UNDO` / `GLOBAL.REDO` and calls
`undo()` / `redo()`. Redo is checked first because it is a strict superset
(Ctrl+Shift+Z suppresses Ctrl+Z while held). No tool switches it off: the
solid-area edit mode pushes to the app's history like every other tool (see
**Hollowing solid areas**).

## Related pages

- `dev/registration-seams.md`
- `dev/state-and-stores.md`
- `reference/hotkeys.md`
