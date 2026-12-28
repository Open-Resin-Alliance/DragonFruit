# AGENTS.md

Instructions for coding agents working in this repo. `CLAUDE.md` points here.

## Main behavioral guidelines

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

### 1. Think before coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### 2. Simplicity first

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

### 3. Surgical changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

### 4. Goal-driven execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

### 5. It's a group project, keep the project tidy.

 **Comments:** 
 
 - Default to none where appropriate. 
 - State a reason only where it is not obvious from the code.
 - Do not narrate process (ie "previously", "before"), use first-person, or provide measurement receipts (counts, named test files as evidence).
 - Keep byte offsets, format layout, and constraints invisible from the code.
 - Code comments describe what the code is doing in strictly conscise terms.
 - Same for commit messages — short and plain, 4 lines or fewer if possible.

 **Helpers:** 
 - A variety of existing geometry and math helpers exist in src/utils.
 - Check the helpers before creating new ones, use them where appropriate.
 - If a helper is going to be used multiple times in Dragonfruit, create it once, add it to utils, then import the function.

 **Structure:**
 - Support specific code does not leave src/supports.
 - Some of the support specific code still exists in modules throughout the codebase. It will eventually be refactored, do not add to the mess.

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

---


## New interfaces require dev documentation

Any feature that ships **new developer-facing interfaces** — a framework,
contract, registry, public module API, IPC command, or config schema — MUST
also ship fleshed-out dev documentation explaining how to use it. The feature
is not done until the docs are.

Docs live under `docs/dev/` (framework/contract docs) or `docs/reference/`
(user-facing contracts), are listed in `website/src/data/docs-nav.json` under
**Developer Guide**, and are updated alongside behavior changes (see
`docs/dev/index.md`).

What "fleshed out" means — cover at least:

- What the interface is for and when to reach for it
- The files/functions/types that form the public surface
- A minimal usage example
- Any constraints (leaf-module rules, reload semantics, boundaries)
- Related pages

Reference example: `docs/dev/experiments-framework.md`.

Run `npm run check:docs` before you push. It verifies that every path and code
symbol a document cites still exists, that no page pins a line number (they
drift within a week), and that the site nav matches what is on disk. It runs
in CI. It reads the working tree rather than git, so a stale build under one of
its code roots can mask a real problem: a leftover `src-tauri/frontend-dist`
bundle that still contained a deleted symbol made the check pass locally while
CI, on a clean checkout, failed on it. Deliberate exceptions — schematic names, external APIs, symbols named
precisely because they were removed — go in
`scripts/docs-accuracy-allowlist.json` **with a reason**.

## The published site

`dragonfruit-slicer.com` is one Astro build in `website/`, published as one
GitHub Pages artifact:

- **The landing page** owns the site root (`website/src/pages/index.astro`,
  `website/src/pages/builds.astro`).
- **The documentation** is the `docs/` Markdown rendered by the site's own
  viewer under `/docs/` (`website/src/pages/docs/[...slug].astro`,
  `website/src/lib/docs.ts`, `website/src/layouts/DocsLayout.astro`). CI exports
  `main` and `dev` snapshots with `scripts/prepare-docs-versions.mjs`; `main` is
  the default even when the site is built from `dev`, and a switcher offers the
  other branch. `docs-nav.json` is the current branch's nav; older refs use their
  own `mkdocs.yml`.

`cd website && npm run dev` serves both halves at http://localhost:4321;
`npm run check` plus `npm run build` is the gate (there is no test suite). The
old root-level document URLs are forwarding pages generated by Astro from the
same nav. `docs/dev/site-and-landing.md` is the long version of how the build,
the viewer, the assets and the updater feeds fit together. Read it before
changing anything under `website/` or `.github/workflows/docs-pages.yml`.

The site's stylesheet is openresin.org's design language, copied into
`website/src/styles/ora.css`; the two repositories share no package, so a change
to a token or a primitive belongs in both by hand. The site's colours are
DragonFruit's own (the app's `src/app/globals.css`), not the alliance's.

## Lint

The repo still carries thousands of pre-existing ESLint problems, so
`npm run lint` (full repo) is not a gate and will stay red for a long while.
What gates CI is `npm run check:lint`: it lints only the directories listed in
`scripts/lint-clean-dirs.json` and fails on any error **or** warning there.

Coverage grows one directory at a time. To put a directory under lint control,
clean it until `npx eslint <dir> --max-warnings 0` passes, then add it to the
list. Never take a directory off the list to turn a build green, and when a
listed directory is renamed, follow the rename in the list — the check fails on
missing entries precisely so coverage cannot be lost silently.

Rust follows the same rule with rustfmt and Clippy together:
`npm run check:rust-lint` checks the directories listed in
`scripts/rust-lint-clean-dirs.json`. To add one, get
`npm run check:rust-lint -- <dir>` to pass. Fix with
`npm run check:rust-lint:fix`, which formats the covered files only;
`cargo fmt` and `cargo clippy --fix` also rewrite the plugin submodules that
`#[path]` pulls into our crates.

Meshes are indexed everywhere; `npm run check:no-soup` fails on triangle-soup
code (non-indexed geometry, soup store/IPC helpers, BVHs built outside
`src/utils/bvh.ts`). STL bytes are the only soup, read by welding parsers and
written from the index.

## React Compiler skips

A component or hook the React Compiler skips loses its memoisation, and its
dependency lists become stale closures (#941). `npm run check:compiler-skips`
fails on a new skip; `docs/dev/react-compiler.md` has the fix for each reason
it prints, and the codemod for `try` and `import()`.

## page.tsx — Home is wiring only

`Home` in `src/app/page.tsx` is being split into components that own their
state (#1110), and stays uncompiled until then. Leave it the same size or smaller:

- New UI owns its state. Its `useState`, effects and store subscriptions live in
  the component that renders it, and that component reads stores itself instead
  of taking snapshots as props from `Home`. `Home` passes ids and callbacks.
- Rules go to pure modules (ADR-0045). A manager hook that hands its state back
  to `Home` moves code without shrinking what `Home` renders.

## Consult the developer docs first

Before reverse-engineering how a system works from the source, check the
developer docs — `docs/dev/` (frameworks, contracts, invariants) and
`docs/reference/` (hotkeys, file formats, support anatomy). `docs/dev/index.md`
is the index and the documentation sidebar (`website/src/data/docs-nav.json`) is
the map.

Most cross-cutting systems are documented: history/undo-redo, registration
seams, state stores, config schemas, the Tauri IPC bridge, hotkeys, plugins,
experiments, the support system, and the Rust side: the slicing engine
(`docs/dev/slicing-engine/`), island detection, the RTSP relay and the OS
thumbnailers. Read the relevant page before grepping the
codebase — it names the exact files and invariants you would otherwise spend
time re-deriving. Only fall back to source reading when the docs don't answer
the question.

## Where documentation lives

| Location | Holds | Published |
| --- | --- | --- |
| `AGENTS.md` | Agent guidelines and hard rules | no |
| `CONTEXT.md` | Domain glossary — use its terms, not synonyms | no |
| `docs/dev/`, `docs/reference/` | Contracts, invariants, frameworks | yes |
| `docs/adr/` | Decisions and the reasoning behind them | yes |
| `docs/internal/` | Working inboxes, agent instructions, research, plans | **no** |
| `src/**/AGENTS.md` | Directory-scoped notes. Gitignored — local working aids, may not exist | no |

Documentation goes under `docs/`, never beside the code it describes. The only
Markdown elsewhere is what has to be elsewhere: the root files (`README.md`,
`AGENTS.md`/`CLAUDE.md`, `CONTEXT.md`, `CODE_OF_CONDUCT.md`), GitHub's issue
templates and instructions under `.github/`, each plugin's own `README.md` (the
app serves `plugins/<id>/README.md` to the Plugin Studio at runtime), and the
licence or provenance notes beside a separately licensed or vendored crate.

`docs/internal/` is excluded by `website/src/data/docs-nav.json`'s `exclude`
list but is versioned and reviewed like everything else — see
`docs/internal/README.md`.

Two files named `backlog.md` exist and they are different things:
`docs/dev/backlog.md` is the published record of known gotchas, temporary rules,
and desired architectural directions; `docs/internal/backlog.md` is the
unpublished capture inbox for incidental findings, whose entries are deleted
when closed. Read the header of either before adding to it.

## Agent skills

### Issue tracker

Issues live in GitHub Issues (external PRs are not a triage surface). See `docs/internal/agents/issue-tracker.md`.

### Triage labels

Default label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/internal/agents/triage-labels.md`.

### Domain docs

Single-context repo — one `CONTEXT.md` at the root plus `docs/adr/`. See
`docs/internal/agents/domain.md`.

## i18n / Lingui — every user-visible string goes through the catalog

Never write user-visible text as a bare literal. JSX text, text-bearing props
(`title`, `label`, `aria-label`, `placeholder`, …) and labels in data arrays are
wrapped: `<Trans>…</Trans>` in JSX, `_(msg\`…\`)` for props, `msg` descriptors at
module scope for data. Build a sentence as one message with placeholders and
`<0>…</0>` tags, never by concatenating fragments — word order differs per
language. When the same English word means two things (the "Light" theme vs the
"Light" preset), give the messages a `context`. After adding strings, run
`npm run i18n:extract` and leave the new entries untranslated in every catalog:
translations go through Crowdin, not through code changes.

CI enforces this with `npm run check:i18n-literals`, which works like `check:lint`:
it covers only the directories and files listed in `scripts/i18n-clean-dirs.json`
and fails on any unwrapped literal there. Coverage grows one path at a time —
`node scripts/check-i18n-literals.mjs --suggest` lists clean directories not yet on
the list, and `--report <path>` shows what is left to wrap in one. Never take a path
off the list to turn a build green, and follow renames in it. Text that is genuinely
not translatable (a brand) takes an `i18n-ignore` comment on its line or the line
above; a developer-only section (a debug overlay, raw protocol commands) sits
between `i18n-ignore-start` and `i18n-ignore-end` comments and stays in English.
Units are translatable — other scripts write them with their own glyphs
("мм", "מ״מ") — so a displayed number, with or without a unit, goes through
`useLocaleFormat()` (`fmt.fixed`, `fmt.quantity`, `fmt.unit`), never `toFixed`. See
`docs/dev/localization.md`.

## i18n / Lingui — interpolation gotcha

Do not add interpolating `msg` translations (`` msg`${x} …` ``) inline inside a React
component or hook. React Compiler renames the interpolated locals in production builds
(`minutes` → `minutes_2`), which desyncs the message id from the compiled catalog, so
production renders the placeholders raw (`{minutes_2}`). Dev looks fine and hides it.

Rule (temporary, until Lingui moves to the Babel macro ordered before React Compiler):
translations that interpolate values live in **module-scope helper functions** (e.g. the
duration formatters in `src/app/page.tsx`), which React Compiler leaves untouched. See
`docs/dev/backlog.md`.

## Undo/redo — history handlers

Register and push through the typed façade (`createTypedHistory<Map>()` per domain), not
the raw `pushHistory`/`registerHistoryHandler`. The map binds each action type to its
payload, so a push can't drift from the handler that inverts it. Copy an existing domain
(`src/supports/history/`, `src/features/mesh-smoothing/history/`) for the shape.

Two invariants that mimicry won't teach — get either wrong and undo breaks **silently**:

- **Register at an app-root / always-mounted lifetime**, never gated on a render component.
  Handlers gated on a mesh being on screen mean Ctrl+Z stops working depending on the render
  tree (the bug this seam fixed). Supports register via `useSupportHistoryHandlers()` at the
  app root; scene/mesh-smoothing register in always-mounted hooks.
- **Everything pushed to the stack needs a handler**, or an unhandled entry strands the stack.
  A handler returning `false` means "unrecoverable"; the entry is discarded.
- **Don't push markers**: an entry with no undo behaviour is a Ctrl+Z that does nothing
  visible. To detect edits since some point, use `subscribeHistoryChanges` (see `useSlicedPlates`).

## Rust crate version bumps

**A branch that changes a crate under `rust/` must bump that crate's `version`
before the branch is pushed.** Check every crate the diff touches before the
first commit. A crate counts as changed when the branch touches any of:

- its source, tests or `build.rs`;
- its `Cargo.toml` dependencies — a dependency-only bump for a CVE included;
- code it compiles in through `#[path]`: `dragonfruit-slicing-engine` builds
  `plugins/athena` and the `plugins/anycubic` submodule, so editing those
  changes the engine.

A `Cargo.lock` that moved only because another crate's version changed does not
count. `src-tauri` is the app: it follows the next section, not this one.

The native crates under `rust/` (`dragonfruit-islands`, `dragonfruit-mesh-core`,
`dragonfruit-slicing-engine`, …) are **standalone crates** — there is no workspace
root — consumed by the Tauri shell via path dependencies in
`src-tauri/Cargo.toml`. Because path deps always resolve, a stale `version` is
invisible locally but breaks the lock file, caches, and any versioned consumer.

**Bump each crate once per branch — one step above the base, not one step per
commit that touches the crate.** A consumer reads the version as "how far past
the release I have" and gets one answer per branch; a branch that bumps on every
commit tells it nothing. Read the base before touching the field:

```bash
git show origin/dev:rust/<crate>/Cargo.toml | sed -n '3p'
```

- The branch's version is that number plus **one** semver step: `minor` when the
  branch adds features to that crate, `patch` when it only fixes bugs there.
- Fourteen commits each bumping `dragonfruit-mesh-repair` left the branch at
  `0.15.0` against `0.5.0` on the base. That is the failure this rule exists to
  stop; if a branch would genuinely need two steps, it is two branches.
- If another crate or the shell pins it by version, update that requirement to
  match.
- Then run `npm run check:cargo-locks:fix`. A version bump alone leaves
  **every** lockfile that records the crate stale, including other crates', and
  this refreshes them all. `npm run check:cargo-locks` (what CI runs) should then
  pass. Finish with `cargo check` in the crate.

## App version — do not bump unprompted

NEVER bump the DragonFruit main app version unprompted — `package.json` `version`, `src-tauri/tauri.conf.json` `version`, and `src-tauri/Cargo.toml` `[package] version` must stay on the current release (currently `0.1.15`) unless the user explicitly asks for a release/version bump. The `rust/*` crate bumps above are required, not merely allowed; the main app version is release-driven and user-controlled.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
