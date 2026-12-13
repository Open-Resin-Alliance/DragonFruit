# Scripting API roadmap

Status: plan, in progress (written 2026-10-20, status updated 2026-12-01). The decision it rests on is
[ADR-0045](../adr/0045-headless-scene-operations.md); each later step that
decides something gets its own ADR. Progress is tracked in issue #929.

The goal: drive DragonFruit without its window, the way Blender is driven with
`bpy`. Open a scene, add and place models, support them, slice and export, from
a script, a batch job or an AI agent, without a subcommand written by hand for
each operation.

## Status

| Milestone | State | Where |
| --- | --- | --- |
| H0: `scene slice` runs end to end in CI | done | #833 |
| H1: scene rules in pure modules, with parity tests | in progress | done: plate layout (#855, #857), CLI save round trip (#1058), plate logic (#940), remove a model (#948), the duplicate's mesh (#1060). Partly: support creation (#1029), shared but not yet pure. Open: #937, #936, #1114, #927 |
| H2: operation registry and a generic CLI | not started | |
| H3: TS scripts and a stdio session with an MCP adapter | not started | |
| H4: heavy native operations, in farm order | not started | prerequisite done: the native mesh store (ADR-0048) |
| H5: distribution decision and a Python client | not started | |

Update this table, and the tracking issue, with each pull request that moves a
milestone.

## Who it is for

Decided with the team, in this order of arrival:

1. **Us**: tests, CI and benches that drive the scene without the window.
2. **Power users and print farms**: batches of N models onto plates, supported,
   sliced and exported unattended.
3. **AI agents**, over MCP.

Headless first. Driving the open app (a local socket, as Meshmixer's mmApi does)
is designed to stay possible, not built.

## Where we started

As of `dev` @ `21e179b0` (2026-10-20). What has changed since is at the end of
the section.


- `scripts/dragonfruit-ts-cli.ts` has 27 `scene` and `support` subcommands, and
  most of them restate the app's rules by hand: `support add-trunk` builds Roots
  and the trunk field by field, `scene duplicate` copies the entry and offsets it
  by `--offset` (20 mm by default) with none of the app's placement,
  `scene remove-model` cascades to five support collections of
  the ten the file holds. `scene arrange` (`computeHighPrecisionArrangeUpdates`),
  `scene slice` (`assembleSliceJob`) and now plate layout (`plateLayout.ts`) are
  the exceptions: they run the app's own code.
- The rules live in hooks: `useSceneCollectionManager.ts` (8,289 lines on dev
  @ `21e179b0`) and `page.tsx` (11,786). History records closures pushed from
  those hooks, so it is not yet a reusable command model.
- The heavy operations are Tauri commands with state staged in the app process
  (hollow, punch, organic cut, repair, island scan, overhang scan). Outside Tauri
  the only way in is `rust/dragonfruit-cli` as a subprocess, which is how
  `scene slice` reaches the slicer.
- Each restated rule has drifted at least once. `scene slice` dropped every plate
  but the first and every CLI save stripped the plates (both fixed in #855), and
  `scene slice` was broken from #801 to 3d5ec9b1 without any workflow noticing
  (guarded since #833).

Since then: `scene remove-model` runs the app's support cascade (#948), a CLI
save writes back everything it loaded (#1058, with #924 and #1057), and
`scene duplicate` gives its copies their source's mesh (#1060). The native meshes
live in a store keyed by ids the caller passes back, not in staged process-wide
slots (ADR-0048); the store is still in `src-tauri`. The other restated rules are
the open H1 items.

An API built on this would be a third copy of the rules. The groundwork is a
scene core with no UI, and `assembleSliceJob` already shows the pattern works
here.

## What other tools do

| Tool | How | What DragonFruit takes from it |
| --- | --- | --- |
| Blender | Embedded CPython. `bpy.data` (data) against `bpy.ops` (operators bound to context). `blender -b -P script.py` | Operators that read "the current selection" break headless. Operations take explicit targets. |
| FreeCAD | Embedded Python. The GUI echoes each action as Python, so macro recording is free. App/Gui split (FreeCADCmd runs without the GUI) | The strict core/UI split is the foundation. Recording comes free only when every GUI action is a named operation. |
| Inkscape 1.x | `--actions="select-by-id:x; export-do"`, `--action-list`, `--actions-file`, `--shell` | Closest to what DragonFruit needs first: named actions, introspection, batches. |
| PrusaSlicer, Orca | CLI flags plus JSON or ini configs; little manipulation | A config file scales better than thirty flags. `slice run --job` already works this way. |
| Cura | The whole app is Python (Uranium); plugins see everything | Without a versioned API surface, every release breaks third-party scripts. |
| PyMeshLab | Bindings generated from the filter registry and its parameters | Generate clients (Python, MCP) from operation schemas; do not hand-write them. |
| Meshmixer (mmApi) | Python drives the open app over a socket | Live control works but ties scripts to the app's lifetime. A later phase. |
| Lychee, Chitubox | No public scripting API or documented CLI found | A differentiator for DragonFruit in resin. |

## Proposed shape

**One source of truth, several thin surfaces.** Proposed, not decided: the
registry and the surfaces each get an ADR when their milestone starts.

1. **Core: pure scene rules** (ADR-0045, H1), then **a registry of named
   operations** (H2). Each operation has a stable name (`scene.transform`,
   `plate.arrange`, `supports.auto`, `slice.run`), a parameter schema (JSON
   Schema, validated) and a function from scene data to new scene data or a
   patch. Targets are explicit ids. The GUI calls the same operations, and
   history records each one with its parameters, which is what later makes macro
   recording possible.
2. **Surfaces**, generated from the registry:
   - **A generic CLI**: `df op <name> --params …`, `df run job.json` (a sequence
     of operations, like `--actions-file`) and `df ops list --json`. It replaces
     the hand-written subcommands.
   - **TS/JS scripts**: `df script batch.ts`, importing the core with published
     types. Same language as the core, so no bridge.
   - **JSON-RPC over stdio**: `df serve --stdio`, in the manner of LSP and MCP,
     not REST. The session keeps the scene in memory between calls, where today's
     CLI loads and saves the `.voxl` on every command. On top of it, an **MCP
     adapter** (nearly free once operations carry JSON Schema) and a **thin Python
     client** generated from the schemas.
   Two rules every operation keeps, so that the surfaces stay interchangeable:
   - **The protocol does not assume its transport.** A request and its reply are
     plain data. Stdio is the first carrier, and nothing in an operation's schema
     depends on it.
   - **Objects are named by id or content hash, never by path.** Models and
     supports are referenced by their scene id, mesh bytes by a hash of their
     content. A path appears only in an operation whose job is I/O (open a
     `.voxl`, import an STL, export a print file). That operation resolves the
     path once and hands back ids. Today several CLI commands take `--mesh-dir`
     and read the meshes again on every call.
3. **Rust engine**: a `dragonfruit-cli` subprocess, as today. Heavy operations
   come out as subcommands sharing crates with the Tauri commands. napi-rs only if
   the subprocess cost is measured and turns out to matter.

**Why not embedded Python.** Blender embeds an interpreter because it is C and
C++ and needed a glue language. DragonFruit's glue is already TypeScript.
Embedding CPython means packaging it for universal macOS, Windows, Linux
(Flatpak) and ARM; Pyodide is over 10 MB and still cannot reach the native Rust
operations without a bridge. A JSON-RPC client gets Python there without that
cost.

## Milestones

Sized in pull requests, not time; the rest of DragonFruit's work runs alongside.

### H0: solid ground (done, #833)

The `CLI scene slice` job builds the Rust CLI and runs `npm run check:scene-slice`
on every pull request.

### H1: scene core v0 (in progress)

Pure rules for plates (done: `plateLayout.ts`, #855 and #857) and for models:
add, remove, transform, duplicate, group. The manager delegates to them and the
CLI drops its restated copies.

- Done: plate layout (#855, #857); the CLI save round trip, pinned by
  `cliSaveRoundTrip.test.ts` (#1058); plate logic, every problem and the order
  to fix them (#940); removing a model, one cascade over the support type
  registry for the store and the file (#948); the duplicate's mesh (#1060).
- Partly done: support creation (#1029). The CLI builds leaves, twigs, sticks
  and kickstands with the app's builders and the rules the app's placement
  applies, pinned by `cliSupportAuthoring.test.ts`. The builders still use THREE
  and read the settings store, so the module is headless rather than pure; see
  [the support system](../dev/support-system.md).
- Open, each with its issue:
  - Duplicate: the copies' supports and the app's placement (#937).
  - Transform: supports and linked models move with the model (#936).
  - Seat and centre on the plate: `place-on-platform` and `center-xy` disagree
    with the app, and so does `scene slice` for an unrotated mesh whose origin is
    not its centre (#1114).
  - Group and ungroup, once #927 decides where groups live in the file.
- **Done when** each moved rule has a parity test (the same operation from the
  app's path and the CLI's gives the same scene) and every rule that changes what
  is sliced has a case in `check:scene-slice`.

### H2: registry and generic CLI

Registry with schemas, `df ops list --json`, `df op`, `df run job.json`. The
hand-written subcommands become aliases or go. `slice run --job` already exists
on the Rust side and `scene slice` uses it.

- **Done when** adding an operation means registering it, without touching the
  CLI parser.

### H3: TS scripts and the stdio server

`df script x.ts` with published types; `df serve --stdio` (JSON-RPC with a
session) plus the MCP adapter.

- **Done when** an agent, over MCP, opens a `.voxl`, adds an STL, places it on
  plate 2, slices, and gets a valid `.ctb`.

### H4: heavy operations, in order of value to farms

Prerequisite, done: native meshes live under ids the caller passes back
(ADR-0048). Moving that store out of `src-tauri` into a crate the CLI can use is
part of this milestone.

1. Auto-supports: `runAutoPlaceRequest` already runs without UI (the
   auto-support bench uses it); the native island scan needs a
   `dragonfruit-cli` path.
2. Orient and arrange across plates: follows from H1.
3. Hollow and punch: need the mesh-modifier session first; the most expensive.
4. Repair and organic cut: out of scope unless there is room.

- **Done when** the farm batch script (N STLs → plates → supports → slice →
  export) runs end to end in CI on a small versioned corpus.

### H5: distribution decision and Python client

An ADR taken with what H1–H4 measured. The current recommendation: a
`dragonfruit` binary shipped beside the app, the TS core bundled (Node SEA or
`bun compile`) plus the existing Rust CLI, marked experimental. Ruled out for
now: running the app itself headless, since CEF needs a display and the targets
include Linux servers and ARM boards. The generated Python client ships as its
own package.

- **Done when** the ADR is accepted and, if it says yes, an experimental artifact
  is in the release builds.

## Out of scope, designed to stay possible

- An in-app script console and macro recording (FreeCAD style): ready once
  history records operations.
- Driving the open app over a local socket (mmApi style).
- Operations contributed by third-party plugins (sandboxing, versioning).

## Risks

- **Moving rules out of a manager that keeps growing.** The manager grew from
  6,088 to 8,289 lines between 2026-10-03 and 2026-10-20, and to 9,281 by
  2026-12-01. Mitigation: each moved rule lands with its parity test, and new
  scene rules are written as pure functions from the start ("Rules go to pure
  modules" in `AGENTS.md`).
- **Lingui macros and the React Compiler in Node.** The core must not import UI
  code; the CLI already loads the Lingui stubs (`scripts/test-unit/register.mjs`).
  A boundary check in the style of `scripts/check-plugin-boundaries.mjs` can keep
  UI imports out of the pure modules once there are enough of them.
