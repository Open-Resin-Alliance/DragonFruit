# Auto-Support Worker

Auto-placement is seconds of synchronous work on a model that needs a few
hundred supports, and it used to run on the main thread: the window stopped
painting (the stall detector in `src/utils/debug/mainThreadHeartbeat.ts` logs
those blocks), and every control was dead until it finished. The run now
happens on a worker thread.

## What it is

Three modules, one protocol:

| File | Role |
|---|---|
| `src/supports/autoSupport/autoPlace.worker.shared.ts` | The wire types, the mesh/island serializers, and `runAutoPlaceRequest`, the worker's body |
| `src/supports/autoSupport/autoPlace.worker.ts` | The shell: `onmessage` → `runAutoPlaceRequest` → `postMessage` |
| `src/supports/autoSupport/autoPlaceWorkerClient.ts` | `runAutoPlaceInWorker`, which builds the payload, drives the worker and commits the plan |

The body lives in the shared module rather than in the shell so it can be
called in-process. That is what makes the equivalence test possible: importing
the shell in Node would evaluate `self.onmessage`.

## Usage

```ts
import { runAutoPlaceInWorker } from '@/supports/autoSupport/autoPlaceWorkerClient';

const result = await runAutoPlaceInWorker(islands, modelId, getSettings().autoSupport);
```

It returns the same `AutoPlaceResult` as `runAutoPlace` and commits the same
thing: one `setSnapshot` and one undoable history entry, through
`commitAutoPlacePlan`. With no `Worker` in the environment (tests, plain
browser) it falls back to the in-process run, so callers never branch on which
path they got.

## The seeding contract

`computeAutoSupportPlan` is pure with respect to the stores it *writes* (one
commit at the end, see [Auto-Supports](auto-supports.md)), but it still reads
module state across the pipeline:

- the settings store, through `getSettings()` (including `appSettings.presets`
  and `sizingBands` resolved via `resolvedSizingBandsForRun`),
- the per-model raft settings, through `getRaftSettingsForModel(modelId)` (`RaftState.ts`),
- the support snapshot, through `getSnapshot()` (the gap-fill coverage pass),
- the model mesh, cavity mesh, and brace clearance store, through `getModelMesh()`
  and `meshGeometryStore`.

(Note: `supportBlockers.ts` remains deferred/unwired in the worker.)

A worker thread has its own copies of this state, so every run seeds them from
the `AutoPlaceWorkerPayload` first, in `seedAutoPlaceEnvironment`. **A new read of
module state inside the plan must be seeded here too**, or the worker will quietly
place different supports than the main thread. `__tests__/autoPlaceWorker.test.ts`
pins the equality (support state, analytics and placement counts) so that
mistake fails a test instead of shipping.

Two details that are not obvious:

- **The mesh carries its normals.** three's raycast takes `face.normal` from
  the geometry's `normal` attribute when it is present and computes it from the
  positions when it is not, and the two disagree in the eighth decimal. The
  plan stores those normals on contact cones, so dropping the attribute makes a
  worker run differ from an in-process one in the last digits. `normals` is
  part of the wire format for that reason.
- **The mesh is registered for brace clearance.** `linePassesMeshClearance`
  allows a brace when no mesh is registered for the model id, with a one-time
  warning, so a worker without the mesh would cheerfully brace through the
  model. `seedAutoPlaceEnvironment` registers it.

## Cost and caching

- The mesh is copied onto the wire, never transferred: the main thread keeps
  rendering from the same buffers. The client caches the serialized form by
  `modelMeshKey` (geometry uuid, attribute versions, pose) and the worker caches
  the rebuilt mesh, so a repeat run pays neither the copy nor the BVH build.
- Building the BVH in the worker measured **~210 ms at 500k triangles**, which
  is why the rebuild is cached rather than per-run.
- Islands serialize as plain points and typed arrays. `structuredClone` drops
  prototypes, so `island.contact` arrives as a plain `{x,y,z}`; the plan only
  reads those fields. The test asserts that too, so a future method call on the
  contact fails loudly.

## Native accelerators

Desktop runs can prepare geometry in Rust before the worker plans, and send
probe-heavy kernels over a synchronous worker ↔ main ↔ Tauri bridge. Every
native path keeps the JS implementation as its fallback; the worker never
requires Tauri to produce a plan.

- **Precompute.** `src/supports/autoSupport/nativePrecompute.ts` uploads the
  world-space model soup to the native mesh store and calls
  `auto_support_precompute`. Rust builds the quantized signed-distance grid
  and column-clearance maps in `rust/dragonfruit-auto-support/src/lib.rs`,
  keyed by mesh identity, pose, layer height, raster pitch and requested
  clearances. `auto_support_precompute_read` returns the typed buffers, which
  `installNativePrecomputeOnMesh` installs on the pooled `SDFCache`. The cache
  key travels on `NativeAutoSupportPrecompute.cacheKey`.
- **Sync RPC.** `autoPlace.worker.ts` installs a transport on
  `src/supports/autoSupport/nativeRpcClient.ts`. A request allocates a
  `SharedArrayBuffer`, posts it to the main thread with the raw payload, and
  waits on `Atomics.wait`; `src/supports/autoSupport/nativeRpcMain.ts` invokes
  the Tauri command and writes the reply into that buffer. The main thread
  stays free while Rust runs.
- **Frame CG.** `solveFrameCgNative` sends a frame system and RHS to
  `auto_support_frame_solve_raw`; `rust/dragonfruit-auto-support/src/frame_solver.rs`
  caches the assembled system by key and solves the PCG system. Missing cache
  entries or an unavailable bridge fall through to the JS solver in
  `supportGraphStress.ts`.
- **Escape-joint search.** When the pooled SDF has both an installed native
  distance grid and a matching column-clearance map,
  `src/supports/PlacementLogicV3/nativeEscapeJoint.ts` sends the joint search
  to `auto_support_escape_joint_raw`. `rust/dragonfruit-auto-support/src/router_search.rs`
  mirrors the JS `findEscapeJoint` probe order, adaptive SDF march, column map
  verdict and roots-volume base check. Without either native input, or on a
  native cache miss, `findEscapeJoint` runs its existing JS loop. The native
  reply's probe and roots counts feed the normal router diagnostics.
+- **Native voxel coverage.** `src/supports/autoSupport/nativeCoverage.ts`
  sends footprint coverage queries to `auto_support_coverage_raw`;
  `rust/dragonfruit-auto-support/src/coverage.rs` mirrors
  `visitVoxelCoverage` and `hasSolidSurfaceBridge` against the cached world
  mesh + BVH. It returns per-region coverage, uncovered cells, and the longest
  free span cell used by gap-fill convergence, falling back to the JS engine
  when the native geometry cache or sync RPC is unavailable.
- **Native placement session.** `src/supports/autoSupport/nativePlacementSession.ts`
  drives `rust/dragonfruit-auto-support/src/placement_session/` for batched fan
  placement, root merge, rehost/cross-repair/consolidation passes, resize
  orphan validation and shaft clearance, Rayon-parallel trunk routing, native
  trunk construction (root/segments/contact cone/route), candidate
  deduplication (influence/restack, crowd and bridge gates), full auto-bracing
  (Voronoi grouping, kickstand generation, ladder/zigzag braces,
  reconciliation), and the targeted stress-brace pass.
  Every op returns a draft delta that JS applies through `applyPlacementDelta`;
  any transport failure drops the session and falls back to JS for the rest of
  the run. Residual slice closure runs on the main thread: it keeps one
  resident async session open per verification run (`create`/`reset_draft`/
  `fan_place_batch`) and falls back to the one-shot `fan_place_oneshot` op via
  `nativeFanPlaceOneshotAsync` instead of the worker's sync RPC transport.
- **Geometry warmup, not speculative planning.** While a model is idle in
  Support Studio, the client seeds the persistent worker with geometry analysis
  caches (`warmAutoPlaceWorker`). It does not run or pre-verify a speculative
  plan: Generate always plans and verifies the selected state, and a failed
  warmup retires the worker so confirmed mesh/island keys cannot leak into a
  later run.
- **Pose-independent mesh reuse.** The island scan and auto-support precompute
  share one local-space native mesh entry (`localMeshKey`) and the
  `mesh_store_transform` command derives a world-space soup from it for a new
  pose. Re-orienting a part no longer rebuilds or re-uploads the model soup in
  JS; it only transforms the cached local triangles natively and refreshes the
  pose-keyed precompute. Column-map construction de-duplicates repeated
  triangle corners before stamping clearance balls.
- **Plan and verification caches.** The worker caches the last completed plan
  by a hash of the model mesh, pose/cavity, app/support settings, material,
  islands and canonical base support state: support collections plus
  other-model suppression policy, excluding pointer selection/hover fields and
  the current model's previous suppression bookkeeping. A cache hit overlays
  the caller's live interaction state so committing never restores stale
  selection. Slice verification hashes the same canonical support geometry
  with mesh, pose/cavity, grid/profile settings and support state, and its
  cache hit also overlays live interaction state. Cache entries are returned
  as clones so callers can mutate the returned plan without changing the
  cache, and cache fields remain out of deterministic geometry comparisons. A
  repeat Generate against the same geometry/settings/support state reuses both
  caches; changed pose, settings or support state misses and recomputes.
- **Verification soup reuse.** Export-side support triangle soup imported by
  `sliceVerification.ts` keeps a per-verification-run cache keyed by support
  entity identity and JSON signature (including host/root dependencies). The
  initial scan and the final read-only scan after closure reuse unchanged
  triangle chunks instead of rebuilding every support geometry, while
  `sliceVerification` returns the same transformed model and support soup
  expected by the native verifier.
- **Verification timing split.** `ForestReport.speed.verification` separates
  soup extraction, upload, native scan, drop, and closure subphases (pool
  collection, normal resolution, fan placement, placement and bridge work).
  This is diagnostic only; it does not alter support decisions.
- **Verification cache.** `auto_support_precompute` also warms the verification
  model cache for the active layer height/raster grid. Slice verification's
  native model entry (`mesh_minima.rs`) caches the welded model, BVH/normals and
  per-layer model RLE masks by mesh id and grid; each reusable scan rasterizes
  only the small support soup, unions its masks with the cached model masks,
  and runs per-layer scanning in parallel before the sequential island tracker.
  The model entry is dropped if its mesh id leaves the native store.
- **Diagnostics stay out of geometry.** `ForestReport.speed` records wall
  time, per-phase timings, verification scan/closure split, native
  precompute/frame-solver use and mesh-cache upload/reuse counts. Those fields
  are not part of deterministic plan equality, slice-verification status or
  undo snapshots.

## Constraints

- **No module-scope DOM access anywhere in the worker's import graph.** The
  worker evaluates its whole graph before it can receive a request, and a worker
  realm has no `window`. One debug helper that installed `window.__dfPerf` at
  import time was enough to kill the worker silently: the request was never
  answered and the app sat on "Generating Supports" with nothing happening. It
  only reproduced under the dev server, whose worker shim throws on DOM access
  precisely to catch this, so a production build would have hidden it.
  `__tests__/autoPlaceWorkerClosure.test.ts` walks the graph from the worker
  entry and fails on any module-scope side effect that is not in its allowlist
  with a reason; `installPerfConsoleAPI` is now called from the app root
  (`page.tsx`) instead of from `pathfindingPerf` itself.
- The worker body must stay DOM-free at *runtime* too, and the obvious guard is
  wrong in a way that hides itself. The dev server's worker realm **defines**
  `window` as an object whose *property access* throws
  `ReferenceError: window is not defined` (a trap for DOM use in a worker), so:

  | check | dev worker | real DOM |
  |---|---|---|
  | `typeof window === 'undefined'` | `false` — the guard lets you through | `false` |
  | `window.document` | **throws** | fine |

  Both worker failures came from that first row: `installPerfConsoleAPI` at
  module scope got past its `typeof` guard and died on the next line, then
  `setSnapshot` → `emitSupportInteractionReset` did the same inside the run.
  Use `hasWindow()` from `@/utils/dom`, which reads a property inside a `try`;
  every `typeof window` in the worker's import closure goes through it.
  `__tests__/autoPlaceWorker.test.ts` runs the whole plan, bracing included, in
  both realms (no `window`, and the trapping one) and asserts the placement is
  unchanged, so a new DOM reach fails a test rather than the app.
- The worker is long-lived and per-app, not per-run: it keeps the last mesh and
  the last environment. It owns no state that must survive a model switch,
  because every run re-seeds.
- A run that is cancelled or that throws leaves nothing behind: the plan
  commits nothing until the end, and the client's fallback path is the same
  function the main thread uses.
- The worker acks the request (`{type:'started'}`) before planning, and the
  client gives up if no ack arrives within
  `AUTO_PLACE_WORKER_STARTUP_TIMEOUT_MS` (10 s). Without it, a worker that died
  loading its graph left the caller waiting forever. The plan blocks its own
  thread, so the run reports progress from *inside* it: `computeAutoSupportPlan`
  takes an optional `AutoPlaceProgressCallback`, the shell posts
  `{type:'progress', progress}` for each one, and the client forwards them to
  the panel's store. A worker that dies mid-run is still indistinguishable from
  a slow one, though — the timeout deliberately does not cover that.
- **Progress carries its position in the run, not just a fraction.**
  `AutoPlaceProgress` is `{phase, done, total, phaseNumber?, phaseCount?}`:
  `done`/`total` count inside one pass, while `phaseNumber`/`phaseCount` place
  that pass in `AUTO_PLACE_STEPS` (`autoPlaceProgress.ts`), the ordered list the
  run reports through. A pass missing from that list reports no number. The
  modal turns the pair into one monotonic bar — each pass owns a share of the
  track — and offsets the placement steps by the island scan's pass count when
  the same click had to scan first, so the counter runs across the whole
  Generate action rather than restarting at every pass.
- **A worker failure falls back to the in-process run**, loudly and one-way:
  `runAutoPlaceInWorker` logs the failure (with the worker's own stack, which is
  what names the module) and retries on the main thread, and the client retires
  the worker for the rest of the session so a broken one cannot quietly become
  the normal path. The worker is an optimisation, so a run that blocks the UI
  for a while beats a run that does nothing. `resetAutoPlaceWorker()` puts it
  back.

## Not done yet

- **Cancel.** Progress is wired: the placement pass reports every 16th
  candidate through `computeAutoSupportPlan`'s callback, the shell posts it as
  `{type:'progress'}`, the client forwards it to the panel's store
  (`setAutoSupportProgress`), and the modal shows a ticking elapsed counter
  (`OrientElapsed`) plus the pass counter and the run's overall share. The store
  clears when the run ends. Cancel is still missing, and the modal is still modal — there is no way
  out of a long run but to wait. It is safe by construction: terminate the
  worker, reject the pending request, and the store is untouched.
- **A failed run is only reported in the console.** The panel logs the error and
  the busy overlay clears, but nothing in the UI says the run failed, so a
  failure still looks like "it did nothing". A toast needs a new message
  string and a callback into the panel; the startup timeout's message is
  written to be actionable in the meantime.
- The remaining placement cost profile, and why a worker comes before any Rust
  port, is in [Backlog and Known Gotchas](backlog.md) under
  "computeAutoSupportPlan is superlinear in support count".

## Related pages

- [Auto-Supports](auto-supports.md) — the pipeline this runs
- [State and Stores](state-and-stores.md) — the stores that get seeded
- [Performance Debugging](performance-debugging.md) — the stall detector, and
  how to profile the run
