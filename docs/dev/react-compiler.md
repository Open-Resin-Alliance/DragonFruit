# React Compiler

The React Compiler memoises every component and hook it can, but it skips a
whole function when it meets a construct it cannot model, and it skips
silently. A skipped function gets no memoisation and its hand-written
dependency lists are taken literally, so a missing dependency is a stale
closure (#941). The app relies on the compiler: with it turned off, `page.tsx`
re-rendered in a loop. `Home` itself stays uncompiled until #1110 splits it.

`npm run check:compiler-skips` runs the compiler over `src` and fails when a
function it skips is not listed in `scripts/compiler-skips.json`, or when a
listed one now compiles. This page is the fix for each skip reason it prints.

## Fixing a skip

1. `node scripts/check-compiler-skips.mjs --report` prints every skipped
   function with its reason. Find the reason below.
2. For `try` and dynamic `import()` skips, run the codemod first:
   `node scripts/codemods/compiler-control-flow.mjs --skipped` rewrites every
   file the report names (`--dry-run` to preview, or pass file paths). It
   prints the cases it leaves alone; rewrite those by hand.
3. Fix the rest with the recipes below, then run the check again until the
   function leaves the report.
4. `node scripts/check-compiler-skips.mjs --write` takes the fixed functions off
   the debt list.

A function the compiler must not compile goes in the list's `accepted` section
with the reason, written by hand. Everything `--write` adds goes under `debt`.

## Recipes by skip reason

### `try` statements

Reasons: *Handle TryStatement with a finalizer*, *Handle TryStatement without a
catch clause*, *Handle ThrowStatement inside of try/catch*, *Support value
blocks (conditional, logical, optional chaining, etc) within a try/catch
statement*.

The compiler accepts only `try { … } catch (e) { … }` whose `try` block has no
`throw` and no value blocks (`?:`, `&&`, `||`, `??`, `?.`). Write the rest
through `src/utils/compilerControlFlow.ts`; the compiler cannot see into those
helpers, so the same control flow compiles:

| Written as | Becomes |
| ---------- | ------- |
| `try { … } catch (e) { … }` with a value block or `throw` inside | `const attempted = attempt(() => { … }); if (!attempted.ok) { const e = attempted.error; … }` |
| the same around `await` | `const attempted = await attemptAsync(async () => { … })` |
| `try { … } finally { cleanup }` | `withCleanup(() => { … }, () => { cleanup })`, or `withCleanupAsync` |
| `throw error` inside a `try` | `raise(error)` |

`attempt` returns the work's value as `attempted.value`, so a `return` inside
the `try` becomes `if (attempted.ok) return attempted.value;`. The codemod does
this only when the `return` is the block's last statement. When a `return` sits
earlier, or the block uses `break` or `continue`, compute the result inside
`attempt` and do the jump after it.

A long `try` that touches no state, such as a fetch with fallbacks or image
processing, reads better as a module-level function: the compiler only
compiles components and hooks, so plain `try` works there, and the effect keeps
just the state updates. `fetchSponsorAvatarDataUrl` in `SponsorsCarousel.tsx`
and `trimImageBackground` in `ProfileSettingsModal.tsx` are examples.

### Dynamic `import()`

Reason: *Handle Import expressions*.

Hoist the import into a module-level loader and call that:

```ts
// Module level, after the imports.
const loadDialog = () => import('@tauri-apps/plugin-dialog');

// In the component or hook.
const { save } = await loadDialog();
```

### Ref reads during render

Reason: *Cannot access refs during render*.

Read `.current` in an effect or an event handler, never in the function body
or in a value the body computes. A value the render shows belongs in state, a
memo, or `useSyncExternalStore` (see [State and Stores](state-and-stores.md)).

The compiler recognises refs by name. A ref that arrives in a parameter or an
options object should land in a binding ending in `Ref`
(`{ deps: depsRef }`), so reads and writes of `.current` inside callbacks count
as ref access rather than as mutation of a frozen value.

### Mutating R3F objects

Reason: *This value cannot be modified*.

The compiler freezes everything a hook returns: the camera, renderer, controls
and raycaster from `useThree`, and whatever a `useMemo` built. Their fields are
the three.js API, so assign through `assignFields` from
`src/utils/compilerControlFlow.ts`, which is `Object.assign` as a call and so
still runs setters such as `needsUpdate`:

```ts
const { gl, camera } = useThree();
React.useEffect(() => {
  assignFields(gl, { localClippingEnabled: enabled });
}, [gl, enabled]);

useFrame(() => {
  assignFields(camera, { zoom: next });
  camera.updateProjectionMatrix();
});
```

The compiler only objects to the assignment itself: method calls such as
`camera.position.set(...)` compile as they are. An object created inside the
effect is not frozen either, so assign to it directly. Reading the store fresh
from `get()` inside the effect also compiles.

### Disabled lint rules and `'use no memo'`

Reasons: *one or more React ESLint rules were disabled*, *Opted out with a 'use
no memo' directive*.

An `eslint-disable` for a `react-hooks/*` rule turns the compiler off for the
whole function. Fix what the rule reports instead; the lint finding is usually
the same construct the compiler cannot handle. `'use no memo'` belongs only on a
function that must stay hook-free, and goes under `accepted` with the reason.

### Declaration order

Reason: *Cannot access variable before it is declared*.

Declare refs and values above the callbacks that use them, even when the
callback only runs later.

### Syntax the compiler has not implemented

| Reason | Rewrite |
| ------ | ------- |
| *Handle tagged template with interpolations* | Move the tagged template (Lingui's `` msg`…${x}` ``) into a module-level helper that takes `_` and the values. Lingui interpolations belong there anyway; see [Backlog](backlog.md). |
| *Handle ??= operators* | `if (x == null) x = value;` |
| *Handle get functions in ObjectExpression* | A plain property, or a function the caller calls. |
| *Expression type … cannot be safely reordered* | A destructuring default that is an expression (`angle = Math.PI / 6`): use a module-level constant (`angle = DEFAULT_ANGLE`). |
| *Unexpected terminal kind … for logical test block* | Pull the `?.` or `&&` out of the loop or `if` test into a `const` above it. |
| *Cannot reassign variables declared outside of the component/hook* | Write module state through a module-level function. |

## Patterns that compile but behave wrong

The compiler keys a memo on the values its body reads, not on the dependency
list. A dependency the body only names disappears: `void counter`, a revision
counter, or a store snapshot listed beside a read from a registry or module
cache. The read then runs once per mount, or only when its own arguments
change. `react-hooks/exhaustive-deps` reports such a list as having an
*unnecessary dependency*. Read the value out of the snapshot itself
(`useModelBaseResinMl` does this), or pass the signal through `recomputeOn`
from `src/utils/compilerControlFlow.ts`:

```ts
// The profile snapshot moves with the plugin registry, where the presets live.
const presets = React.useMemo(
  () => recomputeOn(profileState, getAvailablePrinterPresets),
  [profileState],
);
```

An effect that runs on every transform step and sets state re-renders the tree
even when nothing changed. Derive the value in render where it can be, as the
resin estimate does from a measured cache and each model's scale. Otherwise
keep the previous state with the updaters in `src/utils/stateUpdaters.ts`:
`clearList`, `replaceList` and `keepIfShallowEqual`.
