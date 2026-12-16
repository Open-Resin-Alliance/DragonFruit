# Tauri IPC and Native Bridge

The desktop app (Tauri) exposes **109** native commands to the frontend
(`#[tauri::command]` under `src-tauri/src/`, all registered in the single
`tauri::generate_handler![…]` list in `main.rs`).

`src/features/slicing/tauri/nativeSlicerBridge.ts` is the **intended** seam: it
holds 26 named wrappers and is where the cross-language conventions below are
centralized. It is not yet the only one. Today there are also **84 direct
`invoke(...)` call sites in 29 other modules**, reaching ~70 distinct commands —
nine of those modules are React components (`SettingsModal.tsx`,
`PrintingPanel.tsx`, `SliceCompletedModal.tsx`, the settings tabs, `page.tsx`).

So the rule is directional, not descriptive:

- **New commands**: add a named wrapper in `nativeSlicerBridge.ts` and call that.
  Do not add a new direct `invoke` from a component.
- **Existing direct call sites**: leave them alone unless you are already
  changing that code. Consolidating all 84 is a deliberate refactor of its own —
  see `dev/backlog.md`.

Regenerate these counts rather than trusting them:

```bash
grep -rn '#\[tauri::command\]' src-tauri/src | wc -l
grep -rhoE '\binvoke(<[^>]*>)?\(' src plugins --include=*.ts --include=*.tsx \
  --exclude=nativeSlicerBridge.ts | wc -l
```

## How a command is wired

1. **Rust side** — declare `#[tauri::command] async fn cmd_name(args: SomeArgs) -> Result<T, String>`
   in `src-tauri/src/main.rs` (or a command module like `mesh_repair.rs`, `sdf.rs`,
   `network.rs`, `plugin_registry.rs`). Arguments are deserializable structs with
   `#[serde(rename_all = "camelCase")]` so TS keys map to snake_case fields.
   Register it in the single `tauri::generate_handler![…]` list in `main.rs`.
2. **TS side** — add a wrapper in `nativeSlicerBridge.ts`:

   ```ts
   export async function pickOpenFilesWithNativeDialog(
     category: NativeOpenDialogCategory,
     multiple = false,
     sceneExtensions?: string[],
   ): Promise<NativePickedOpenFile[]> {
     const core = await loadTauriCore();
     if (!core) throw new Error('…only available in DragonFruit Desktop (Tauri runtime).');
     return core.invoke<NativePickedOpenFile[]>('pick_open_files', {
       args: { category, multiple, ...(sceneExtensions !== undefined ? { sceneExtensions } : {}) },
     });
   }
   ```

   `loadTauriCore()` lazily imports `@tauri-apps/api/core` and gates on
   `__TAURI_INTERNALS__`, so the web build (no Tauri) can import the module
   safely and fail at call time with a clear message.

3. **Events** — long-running native work streams progress via Tauri events, e.g.
   `listen('slicer://progress', …)`. Wrappers that need progress expose a
   callback or a subscription rather than blocking on the invoke.

## Conventions to respect

- **Results indexed against geometry must be computed on that geometry.**
  If a command's output is addressed *by element* — triangle ids, per-vertex
  values, region masks — name the mesh the frontend renders (its resident copy in
  the native mesh store, `native-mesh-store.md`, which `withResidentMesh` keeps in
  step with the geometry) and return values in the same order or index space. A
  result in world space takes the placement as `world: { center, matrix, mode }`
  and Rust builds the world mesh without reordering it. Do **not** re-load the
  file on the Rust side: that gives the Rust code a mesh that can differ from the
  one the frontend will map onto, and the difference is invisible until it
  renders as misaligned triangles or disconnected speckles. The island scanner
  learned this first, overhang classification second, the ambient-occlusion bake
  third — see the gotcha entry in `dev/backlog.md` for the whole history.
  Commands that *produce* or *transform* a mesh (`mesh_repair_staged`, hollowing,
  the `mesh_store_*` changes) read their input from the store and store a new
  mesh, so there is nothing to index against.
- **A raw-body command cannot also take arguments.** A command declared with
  `request: tauri::ipc::Request` has no JSON body, so any sibling parameter is
  rejected at the call site — *"expected a value for key … but the IPC call used
  a bytes payload"*. Put options in request headers, or keep them as crate
  constants; `mesh_store_put`, `mesh_load_resident_bytes`, `plugin_native_import_bytes` and
  `file_write_append` carry their client and file handles in headers for this reason.
- **Header values are visible ASCII: keep user text out of them.** An HTTP
  header value may only hold bytes `0x20`–`0x7E`; `HeaderValue::to_str` rejects
  the rest, so a header carrying a *path* breaks the moment the path has an
  umlaut, accent or CJK character. This shipped: the destination of a chunked
  write rode in a header, and every save into a folder such as
  `Tatsächliche Dokumente` failed on its first chunk. Pass the text once as a
  JSON argument and put an ASCII id in the header instead: `file_write_open { path }`
  returns the handle each `file_write_append` names.
- **camelCase in TS → snake_case in Rust.** `serde(rename_all = "camelCase")`
  on the args struct handles the field names; keep payloads flat.
- **Binary vs JSON.** Large binary payloads use raw bodies rather than a
  giant JSON argument. A mesh goes into the native mesh store as a raw-body
  `mesh_store_put` (once, while it stays resident) and the command names its id;
  an output file goes through the file writer (`file_write_open`/`append`/`close`).
- **Atomic writes.** File writes go through `scene_file_begin/commit/discard_atomic`
  so an interrupted save can't corrupt an existing file. Use these for any
  new write path, not `write_bytes_to_path` straight to a user file.
- **File writes have a handle each.** `file_write_open` returns a handle per file
  (`src-tauri/src/file_writer.rs`), so overlapping writes to different files never
  touch each other. Scene-file writes still go through `runExclusiveNativeWrite`
  so two saves of one scene commit in the order they were asked for. A page
  reload mid-write leaves that file open until the app exits.
- **Cancellation.** Long-running commands (slicing, SDF, A* pathfinding) support
  a cancel command. A run takes a token its caller mints, and the cancel names it
  (`cancel_slicing { cancelToken }`, `mesh_repair_cancel { progressToken }`), so a
  cancel stops that run and no other (`src-tauri/src/cancel_tokens.rs`). Always
  offer cancellation for anything that runs longer than a second.

## Baked ambient occlusion (`bake_vertex_occlusion`)

`bake_vertex_occlusion({ meshId, expectedVertices, rays? })` bakes per-vertex ambient
occlusion for an indexed mesh in the native mesh store (`dev/native-mesh-store.md`) and leaves
the entry as it was. The response is the values as little-endian `f32`, one per vertex in the
mesh's vertex order, which is the geometry's own vertex table, so the frontend attaches them as
they are.

**Why an id.** It is an instance of the geometry-indexed rule in *Conventions to respect*
above: the id names the geometry's resident copy, whose vertices are the geometry's own, and
`expectedVertices` (the geometry's `position.count`, `0` to skip the check) refuses one whose
vertex count moved on.

The algorithm lives in `dragonfruit-mesh-core::vertex_occlusion` (testable
without Tauri, `cargo test -p dragonfruit-mesh-core`), the boundary is
`src-tauri/src/ao_vertex.rs`, and the frontend side is
`src/features/scene/bakedOcclusion.ts` — which attaches the values as the
`aBakedAo` attribute that `softClay` samples. It is on for everyone — it was the
`model-ao` experiment until the bake got cheap enough to ship — with a no-op left
in the plain web build (`canBakeOcclusion()` is false, so the material's strength
uniform stays 0).

Measured bake cost (release), from `cargo test -p dragonfruit-mesh-core --release
-- --ignored --nocapture bench_vertex_occlusion` (a sphere fixture; `verts` are
welded, and the cost tracks vertices × rays rather than triangles):

| triangles | vertices | bake |
| --- | --- | --- |
| 40k | 19.8k | 11 ms |
| 160k | 79.6k | 45 ms |
| 640k | 319k | 203 ms |

On real print geometry, as the meshes arrive *after* refinement, the bake measures
81 ms for the 171k-triangle mesh a 150k one refines into, and **4.8 s for a
2.78M-triangle one** (1.41M vertices, 8 rays, 341 ns per vertex, minimum of five
runs — this machine varies by more than 10% run to run, so single samples are not
worth quoting). Most of the cost is rays, and most of *that* is genuine: with the
reach at 8% of the diagonal, a ray that is **not** occluded — the majority — has to
establish that nothing blocks it anywhere in that sphere. `Bvh` in
`dragonfruit-mesh-core` is therefore flat and leaf-batched (32-byte nodes, 8
triangles per leaf, near-first traversal pruned at the caller's distance; re-measured
at 4, 8 and 16 faces per leaf, 8 still wins). The enum-per-triangle tree it replaced
built 4.3M nodes over 150 MB for that model and spent 15.4 s on the same rays; the
flat one spends 4.8 s.

What the traversal spends its time on is proving the *nearest* hit, so the cheapest
gains are the ones that stop proving it earlier. It may now stop at the first hit
inside the falloff plateau rather than the nearest hit overall, because a hit there
weighs full strength either way — a tenth of the bake on the 2.78M model. The bake runs
on the stored mesh's own vertices, so there is no weld on the native side to disagree with
the frontend about which corners are the same vertex.

Things that do *not* help, all measured: sorting the occluder's vertices along a
Morton curve (1.02×, and this time 1.22× *slower* with the sort included — the cost
is not memory layout), gathering each triangle's vertices into the tree (8% faster
on the 2.78M model for 36 bytes per face, i.e. 100 MB of transient allocation, so
reverted), and dropping the per-ray direction normalisation, which looks redundant
on an orthonormal basis but is not: 13.7% of that model's values move by up to 0.038,
because the rounding error the division removes is enough to flip grazing rays onto
different triangles. Clustering the occluder down to a 250k-triangle budget is 2.3×
faster but moves the field by a mean of 0.19, because the cell size that budget
implies collapses the model's own detail.

### What the material gets: a turned fan, 32 rays, one graph pass

The shipped recipe is the bake with the fan turned per vertex at 32 rays, then one
graph pass; `dev/ambient-occlusion.md` is the page for it, including the GPU
accelerator and its fallback ladder. The measurements and the reasoning follow.

`bake_smoothed_vertex_occlusion` is what `ao_vertex.rs` calls on the CPU, and it is three
things stacked, each measured against a reference built from two 64-ray bakes:

| | puck (384,324 verts) | poussin (85,395) |
| --- | --- | --- |
| fixed fan, 8 rays (what shipped) | RMS 0.0554, roughness 0.0303 | RMS 0.0534, roughness 0.0323 |
| turned fan, 32 rays, one graph pass | RMS 0.0242, roughness 0.0097 | RMS 0.0195, roughness 0.0098 |

Roughness here is the mean deviation from a vertex's one-ring average, which is
the mesh-space form of the striping a zoomed view shows. The two levers are
independent: rays buy accuracy, and the graph pass buys smoothness. The pass
alone over the *fixed* fan moves the field 12% closer to the reference; over a
*turned* fan it moves it 34% closer, because a fixed fan's discretisation error
is a function of the local surface shape and is therefore correlated between
neighbours, and averaging correlated error removes nothing. Decorrelating without
following it with a pass is worse than leaving the fan fixed — that is the grain
a per-vertex rotation shipped once and was reverted for — so the two belong
together or not at all.

The pass is one iteration of `out = 0.4·self + 0.6·mean(one-ring)`. One, because
a second leaves the field *further* from the reference than the first (0.0521
against 0.0508 on the puck): it has started averaging the field's own
sub-millimetre detail rather than the estimator's noise. The graph is the mesh's
own connectivity, duplicates included, built as a CSR adjacency inside
`mesh-core`.

32 rays, not eight, is the shipped count: it is where the estimate stops being the
dominant error (0.024 against 0.056 RMS) for a bake of 1.9 s on the puck instead
of 0.5 s, on an idle callback per model. 64 rays reaches 0.008 RMS and costs
3.8 s — the trade a GPU bake is for, which is why that path is worth having even
though the CPU one is correct.

### Occlusion is weighted by how far away the occluder is

A boolean "is anything in the way" query makes a flat base under a mass of detail
as dark as a crevice, and that reads as dirt rather than as shape. The bake asks
for the *nearest* hit instead, and weights it: full weight within a plateau of 15%
of the reach, then a straight taper to nothing at the reach itself.

The plateau matters as much as the taper. An earlier version tapered from zero and
scaled by the *mesh's median edge*, which is tessellation density rather than
feature size: on a densely triangulated model that lands at a couple of
millimetres, so a cape's folds, whose occluders sit five to ten millimetres away,
lost their shading outright while the flat base it was meant to clean kept
everything the material's strength could not put back. The reach is a fraction of
the model's diagonal, so tying the falloff to it keys the weighting to the size
features are actually made at.

Measured on the model the report came from, over three versions of the same bake:

| | flat base (mean / spread) | deepest 5% |
| --- | --- | --- |
| unweighted | 0.915 / 0.121 | 0.250 |
| median-edge falloff | 0.999 / 0.009 | 0.697 |
| plateau and taper | 0.970 / 0.062 | 0.426 |

which the material's `BAKED_OCCLUSION_STRENGTH` maps back to a rendered surface:
at 0.75 the deepest 5% renders at 0.57 against 0.55 for the unweighted bake, so
folds look as they did, while the flat base renders at 0.98 against 0.95. The two
constants are a pair: changing one without the other makes the model flat or
dirty. The bake costs about 30% more than an unweighted one, because a nearest-hit query
cannot stop at the first hit — only at the first hit inside the plateau.

### Faces too long to carry a per-vertex field

The bake samples at vertices, so a face is the resolution it renders at: a base
triangulated as a fan has spokes an order of magnitude longer than the geometry
around it, and the occlusion cast by what sits above it, which varies at about a
millimetre, gets drawn as one straight ramp per spoke. That is the wedge pattern a
low-poly base shows, and no per-vertex trick removes it. Fading the value where the
span is long does not separate a coarse base from a genuine crevice, since both sit
on short edges, and smoothing does not help either: on a fan the mesh-graph
neighbours are ten millimetres away in space.

**The fix is a second mesh, not a change to the model's.** `refine_coarse_faces`
(`dragonfruit-mesh-repair::io`) splits faces longer than 2% of the model's
diagonal, a quarter of the occlusion reach. It used to run inside the loaders, on
the model itself, so that the triangle ids the overhang scan, support placement,
masks and caches index would never move under them. That made the model the file
was not: every load grew it, an export wrote the grown mesh (a re-exported Benchy
went from 11 to 19 MB), a VOXL stored it and the next load grew it again, and
every path that built a mesh outside the loaders — a VOXL chunk parsed in the
renderer, a plugin import, an operation's result — escaped it.

Now the loaders read every file as written, and the renderer refines a copy it
only draws: the model's *display mesh* (`GeometryWithBounds.displayGeometry`).
The scene asks for it in one place, a reconciler in `useSceneCollectionManager`
that calls `requestDisplayGeometry` (`src/features/scene/displayMesh.ts`) for any
model mesh without one — loaded, replaced by an operation, split by a cut,
restored by undo — memoized per mesh, and attaches it when it lands. The AO bakes
the display mesh; saving, exporting, slicing, scans and operations read the
model's. A headless session never asks, so the CLIs and the scripting API see the
same meshes the app saves.

The request is `refine_display_mesh({ meshId, clientId })`: the model mesh's resident id
(`withResidentMesh` uploads it first when it has none), and the client the display mesh is kept
for. The answer is `{ meshId }`: `null` when the mesh had nothing to split, otherwise the
refined mesh, which stays resident and is read back with `geometryFromResident`, so the AO
names it instead of uploading it. The mesh's shared edges are what the refinement splits. It is asked only below
`DISPLAY_REFINE_MAX_TRIANGLES` (400k) and only when an edge is longer than the
limit: the command costs the mesh in traffic, and a mesh with faces too long for
the field is a mesh with few of them, so the meshes that need it are the ones
small enough to send. Above that limit a large mesh with a few huge faces draws
its own mesh, which is a real gap and the rarer one.

Measured on that base, when the refinement still ran on the model: the longest
edge went from 16.8mm to 1.1mm, its vertices from 1608 to 10261, the mesh from
150k to 171k triangles (+14%), the bake from 63ms to 74ms, and the refinement
itself costs 10ms. Meshes that are already fine have nothing to split, so the
common case pays one pass over the triangles and nothing else.

The budget was the second half. It was `1.3x` the *current* triangle count, spent
longest-edge-first, which is proportional to the mesh that most needs it: measured
on a 12-triangle 120mm block, `1.3x` bought 14 triangles and left the longest edge
untouched at 169.71mm, 48.7x the 3.49mm target, so the model that most shows the
wedge was the one refinement could not touch. `refinement_budget` now returns the
larger of that fraction and a 250k-triangle headroom, which is invisible on the
2.13M-triangle parts the fraction exists to protect (the fraction allows 639k
there). Measured after: the 20-triangle plate-and-boss goes to 9856 triangles with
its longest edge at 2.67mm, against a 3.40mm target, and the reported 768,734-
triangle figure to 772,626 with its longest edge from 4.20mm to 0.81mm (+0.5%).

What that is worth at the shading: rendering the plate-and-boss before and after,
the field the coarse mesh draws differs from the refined one by a mean of 0.014,
a p99 of 0.113 and up to 0.448, and the difference is a star of wedges radiating
from the one dark vertex the plate's fan puts under the boss. The refined field
has no such structure. Subdivision of planar faces changes no geometry: the block's
signed volume is identical before and after.

The frontend keeps two bakes in flight (`AO_BAKE_CONCURRENCY` in
`useSceneCollectionManager.ts`): each command is parallel across vertices on its
own, but the tree build and the transfer are serial phases, and in a
multi-model scene overlapping them is worth more than one model finishing sooner.

### The estimator's second output, and the lean in it (crate only — nothing consumes it yet)

`dragonfruit-mesh-core::vertex_occlusion` also returns the *visibility moment*
(`VertexVisibility::moment`): the cosine-weighted average of the directions that
escaped, `(1/N) Σ ωᵢ·(1 − wᵢ)`, in the mesh's own frame. It is three accumulates
per sample out of the same ray bundle, not a second bake — measured, the bench
above moves by less than its own run-to-run spread. Two things read it, and they
are one fact: `normalize(moment)` is the vertex's **bent normal**, and the
moment's component in the tangent plane is the occlusion field's **gradient** —
the fan's own moment is the fixed axis `(0, 0, 2/3)·n`, so the blocked and
unblocked moments are two views of one number. The gradient is what a
reconstruction carrying the slope needs, and the slope is what the wedge above is
made of: a chord through three vertex values has a discontinuous slope across
every edge, and a field that carries the slope does not.

Neither is wired up. `ao_vertex.rs` still returns one `f32` per vertex and
`softClay` still multiplies by `aBakedAo`. What blocks it is a property of the
fan, measured in the crate's own tests: eight samples do not sum to their axis —
the mean is 0.057 off it, a **4.85° lean** (16 rays: 0.030, 2.58°; 32: 0.016,
1.39°; 64: 0.009, 0.75°) — and the lean is *coherent*, the same direction in
every vertex's own tangent frame, so an open surface would read as uniformly
tilted rather than as noise. A directional payload wants that decorrelated, or a
higher ray count (which is not free).

Doing the decorrelation by rotating each vertex's fan by a hash of its position
was tried and reverted. It does turn the lean into incoherent error, and the
scalar's mean moved by only 0.002 and its p5 by 0.006 on two occluding fixtures —
the wrong measurement, because it says the field did not *shift*, not that it
stopped being *smooth*. Incoherent at the vertex scale is grain wherever the
screen resolves single triangles as pixels: on the model this was reported
against, 768,734 triangles on a 24mm figure, a zoomed view puts several pixels on
one triangle and the surface speckles. A directional payload wants error that
stays smooth across neighbours, which the per-vertex hash is exactly the opposite
of.

**The moment is a direction, not the slope, and the difference is not a
constant.** A direction moment weights every blocked direction equally; the
derivative of the field weights each by how far away its occluder is, because
moving the receiver moves a far silhouette less than a near one. For a
differential occluder patch the two kernels differ by exactly `1/|d|`, so a
blocked moment weighted by `w/t` was accumulated as a slope — and measured
against the field's own box-smoothed finite difference on a 0.2mm floor facing a
6mm wall, the ratio between them runs 0.6, 0.6, 2.5, 4.0, 4.7, 5.9, 8.6, 12.3,
21.8, 56 across ten stations from the wall out to the reach. The 4 the
differential case predicts is there in the middle of that run and nowhere else,
because past it what the accumulator is differentiating is the falloff weighting
and not the geometry, and next to the wall the occluder subtends a solid angle
the differential case does not describe. So the moment is what a reconstruction
should take its *direction* from, and an estimator of the slope itself is still
open. It was reverted rather than shipped: nothing consumes a payload whose
magnitude is off by two orders of magnitude at the ends of its range.

## Where the AO bake's mesh comes from (`bake_vertex_occlusion`)

`meshId` is the geometry's resident copy (`withResidentMesh` in `src/utils/residentMesh.ts`):
the mesh an import or the display-mesh refine read the geometry from, or an upload the bake
makes first for a geometry with no valid record — a plugin's geometry, one edited in place.
Both guards are the caller's protection: the id must still be in the store, and its vertex
count must equal `expectedVertices`. An id the store has evicted is uploaded again and the
bake rerun.

## Native mesh loading (`mesh_load_resident`, `mesh_load_resident_bytes`)

One command reads a mesh in Rust and keeps each body in the native mesh store
(`dev/native-mesh-store.md`); the answer is JSON naming the bodies by id. Prep runs on
those ids, and the renderer reads only the prepared mesh back.

`mesh_load_resident({ source, classify, clientId, stepLinearMm?, stepAngularRad? })` takes a
`source` of `{ kind: "path", path }`. A path dispatches through
`io::load_mesh_bodies_from_path` — `stl`/`obj` give one body; `3mf` gives one per
`<build><item>` expanded through its components, with transforms baked — reads each body as
written, and adds one STL-only step in front: a mesh too large to render (its triangle count
read from the binary-STL header) is decimated into a preview, and an oversized ASCII STL is
refused. A `step`/`stp` path goes to the STEP reader at the caller's tessellation quality
(`stepLinearMm`, `stepAngularRad`; the native default when absent), one body per solid. Each
body's non-finite coordinates are replaced with 0 before it is kept.

With `classify` true and a single body, the loader also runs the model/support
classifier and returns its report as `report`, so a classify-only import has nothing
left to run. A caller that will repair passes `classify: false`: that pass classifies
too, and its report is the one that matters. A STEP is never classified: a CAD file
carries no support section.

Materials and units are dropped, matching the renderer's loaders. The TS seam is
`loadResidentMesh` in `src/utils/tauriMeshBridge.ts`.

`mesh_load_resident_bytes` is the twin for a source with no on-disk path — a VOXL's
embedded mesh chunk, or a file expanded out of a zip. The body is the raw file
(binary or ASCII STL, or a STEP recognised by its `ISO-10303-21` header), and the answer is
the same JSON. Its client, `classify` flag and STEP quality ride in `x-mesh-client-id`,
`x-mesh-classify`, `x-mesh-step-linear` and `x-mesh-step-angular` headers, because a raw-body
command cannot also take JSON arguments. The TS seam is `loadResidentMeshBytes`.

Both loaders run on the mesh pool (`mesh_pool()`, `src-tauri/src/mesh_pool.rs`), as do the
staged analyze, classify and repair passes and the VOXL mesh loads. The pool has one thread per
hardware thread (`available_parallelism`), and it is what bounds a batch: a multi-file import,
a VOXL scene's meshes and a plugin scene's models are handed over at once and the pool queues
them. Only large files go one or two at a time, to bound the memory of parses in flight
(`computeImportBatchConcurrency` in `src/utils/runWithConcurrency.ts`). The light store
operations (concat, transform, bbox) stay on the blocking pool, so they never wait behind a
parse.

Both loaders classify a single-body load when asked, so an import that will not
repair has nothing left to run: the mesh is kept section-ordered, the report
comes back with the ids, and the frontend passes it to `processResidentMesh` as
`bakedClassification`. Which imports ask is `wantsLoaderClassification`
(`useStlGeometry.ts`): a classify-only import does; one that may auto-repair does
not, because that pass classifies too. A VOXL model's stored `classification` is
never read: the loader classifies the payload it loads (`voxl-format-spec.md`,
revision 3.3).

### Deferred post-processing

Not used for the BVH and the flattening planes: an import builds both inside
`processGeometry`, while the import's progress modal is up. Deferring them to idle
was tried and reverted: the work is the same either way, and paying it while the
user is already waiting beats stuttering while they interact. Together they are
0.4-0.9 s per model, which is the largest main-thread cost an import has left and
the reason they are the next thing to move (see `backlog.md`).

The AO bake is not deferred either — it starts *early*, before the BVH and the
planes, so the GPU works while the main thread does; a batch import (a VOXL scene,
several files at once) takes the wait once for the whole batch instead of per model
(`_deferOcclusionBake`). `ambient-occlusion.md` owns that contract.

`finalizeModelGeometryPostProcessing` and the AO sweep remain for the paths that
genuinely need them: a geometry swapped in by a repair, a boolean cut or a hole
punch, and a model restored from a project.

## Native plugin import (`plugin_native_import`, `plugin_native_import_bytes`)

A compiled-in plugin with `nativeFileType` imports its files in Rust
(`plugins-complex-contributing.md`, 4.1.1). `src-tauri/src/plugin_native_import.rs` looks the
plugin's `NativeFileImporter` up in `generated_native_importers`, runs it on the mesh pool,
and keeps every model it returns resident for the caller's client. The TS seam is
`src/features/plugins/nativePluginImport.ts` (`importWithNativePlugin`, `nativeScenePayloads`,
`readResidentSnapshot`).

| Command | Arguments | Result |
| --- | --- | --- |
| `plugin_native_import` | `pluginId`, `path`, `clientId` | the import JSON below |
| `plugin_native_import_bytes` | the file's bytes, with `x-plugin-id`, `x-file-name` (percent-encoded) and `x-mesh-client-id` | the same JSON |
| `mesh_store_snapshot_bytes` | `meshId` | the mesh's corners in triangle order, x, y, z as little-endian `f32`, raw |

```json
{ "leaseId": "plugin-import:1", "models": [{
  "meshId": "m7", "vertexCount": 8, "triangleCount": 12, "repairedFloats": 0,
  "shell": { "meshId": "m8", "vertexCount": 4, "triangleCount": 4 },
  "cavity": { "meshId": "m9", "vertexCount": 4, "triangleCount": 4 },
  "modelId": "a", "objName": null,
  "transform": { "position": {"x":0,"y":0,"z":0}, "rotation": {"x":0,"y":0,"z":0}, "scale": {"x":1,"y":1,"z":1} },
  "supportData": { "roots": [] }, "meshModifiers": { "hollowing": { "enabled": true } },
  "skipClassification": false }] }
```

`meshId` is the whole model. For a hollowed model, `shell` and `cavity` are its two triangle
ranges, each stored on its own; both are `null` otherwise. Every id is leased under `leaseId`
as soon as it is stored, so a later model's put packs it rather than evicting it. The
frontend releases the lease once the import has prepped its models, and drops the ids it does
not keep. It reads the cavity's snapshot with `mesh_store_snapshot_bytes` either way; baking
the hollowing also reads the shell's and drops `shell` and `cavity`, and keeping the model
solid drops `meshId` and `cavity`. A failed import releases its lease and drops what it
stored before returning the error.

## Opening a scene file natively (`voxl_open_file`)

A `.voxl` opened from a path is read in Rust, so the file's bytes never enter the webview.
`src-tauri/src/voxl_source.rs` reads its directory and JSON chunks and keeps the file open
under a **source id**; every other chunk is loaded into the native mesh store, or copied into
a save, by range. The TS seam is `src/features/scene/voxl/voxlSource.ts` (`openVoxlNative`,
`voxlDocumentFromNative`, `loadVoxlMesh`, `loadVoxlBodies`, `loadVoxlModifierMesh`,
`readVoxlFileRange`). A web build, or a file with no path, keeps `parseVoxlBinaryV2` over the
bytes.

| Command | Arguments | Result |
| --- | --- | --- |
| `voxl_open_file` | `path` | `{ sourceId, meta, scene, models, supports, extensions, materials, meshes, bodies, originals, modifiers }` |
| `voxl_load_mesh` | `sourceId`, `range`, `classify`, `clientId` | the `mesh_load_resident` response, as JSON |
| `voxl_load_bodies` | `sourceId`, `range`, `targetCenter`, `clientId` | `[{ meshId, vertexCount, triangleCount }]` |
| `voxl_load_modifier_mesh` | `sourceId`, `range`, `clientId` | `{ meshId, vertexCount, triangleCount }` |
| `voxl_source_read` | `sourceId`, `offset`, `length` | the stored bytes, raw |
| `file_write_append_range` | `handle`, `sourceId`, `offset`, `length` | the output file's length so far |

`voxl_open_file` returns the JSON chunks as stored (`scene`, `models`, `extensions` and
`materials` are `null` when the file has none) and loads nothing. `meshes`, `bodies` and
`originals` list each `MESH`, `BODY` and `ORIG` chunk as `{ index, range }`, and `modifiers` each
`HSRC`/`CAVT`/`PSRC` snapshot as `{ kind, index, range }`, with `range`
`{ offset, compressedSize, compression, uncompressedSize }`. A failed open registers no source.
The header and directory errors match `parseVoxlBinaryV2`'s.

The import loads a model's chunks while it builds that model, a few models at a time, so only
the meshes in flight are held raw. `voxl_load_mesh` parses a `MESH` range and keeps it for
`clientId`, classified when `classify` is set, with the response `mesh_load_resident` gives.
`voxl_load_bodies` keeps each body of a `BODY` range as stored, moved by `targetCenter` minus the
centre the bodies were captured around.

```ts
const parsed = voxlDocumentFromNative(await openVoxlNative(path));
const load = await loadVoxlMesh(parsed.native!.meshRanges.get(modelId)!, true);
// Later, a hollowing snapshot left in the file:
const { meshId } = await loadVoxlModifierMesh(hollowing.sourcePositionsRange);
```

`voxl_load_modifier_mesh` reads one snapshot range, welds its corners at bit-identical
positions and keeps the mesh for `clientId`. `voxl_source_read` returns a range as stored
(compressed), for a save that has to hold the bytes. `file_write_append_range` copies a range
straight into a file writer's handle, so a save of an unchanged chunk never reads it into the
webview.

**Source lifetime.** A source stays open until the app exits; nothing closes it. A save
replaces the scene file by rename, which leaves the open handle on the old file, so its
ranges stay readable after the path holds a newer file or none. A file written *in place*
cannot be trusted: every read compares the handle's length and times with those at open.

| Error prefix | Meaning |
| --- | --- |
| `voxl-source/unknown: <id>` | no source has that id |
| `voxl-source/changed: <id>` | the opened file was written in place since it was opened |
| `voxl-source/out-of-bounds` | the range runs past the end of the file |
| `voxl-source/short-read` | the file ended before the range did |
| `voxl-source/bad-snapshot` | a snapshot is not a whole number of triangles |

## The Rust side of the seam

Where the TS side is a set of wrappers, the native side keeps little state across
commands, and none of it is a single slot that two calls could share by accident:

- `SLICER_POOL: OnceLock<ThreadPool>` in `main.rs` — the Rayon pool jobs run on.
- `MESH_POOL` in `mesh_pool.rs` — the Rayon pool mesh loads, the import's repair passes and
  plugin importers run on. `on_mesh_pool` runs a command's work there and returns a panic as
  the command's error, since a panic inside a Rayon `spawn` would abort the app.
- Meshes that operations read and produce live in the native mesh store
  (`native-mesh-store.md`, ADR-0048), under ids the caller passes back.
- Open output files live in the file writer (`file_writer.rs`), one handle per file.
- Opened scene files live in `voxl_source.rs`, one source per open, until the app exits.

Cancel flags are per run, keyed by the caller's token (`cancel_tokens.rs`).

**The runtime backend is a compile-time choice.** `src-tauri/Cargo.toml` builds
Tauri with `default-features = false` and selects the backend by feature —
`tauri-wry` or `tauri-cef` (`tauri-cef = ["tauri/cef"]`, used for Linux CEF
builds). `main.rs` branches on `#[cfg(feature = "tauri-cef")]`, so anything
touching the app handle type has to compile under both.

## Dialog helpers

Native pickers are wrapped with explicit filter control:

- `pick_open_files` takes a `category` (`mesh`/`scene`/`bundle`). Scene dialogs
  accept an optional `sceneExtensions` override so gated file types (see
  `dev/experiments-framework.md`) are hidden from the filter.
- `pick_save_path` takes `defaultFilename` + `filters`.
- `local_backup_pick_directory` is a folder picker.

## Guardrails

- `npm run build` type-checks the TS side, so a wrapper whose *signature* drifts
  from its callers fails the build. Note what this does **not** catch: the
  command name is a plain string, so a wrapper naming a command that no longer
  exists in Rust type-checks fine and fails at runtime. Nothing verifies the two
  sides agree — grep the Rust side when renaming a command.
- The `toNativeMetadataPayload` mapper is exported and covered by a crossing
  contract test — update the test when the metadata shape changes.
- `cargo check --manifest-path src-tauri/Cargo.toml` before touching the Rust side.

## Related pages

- `dev/experiments-framework.md` (dialog extension gating)
- `dev/backlog.md` (native twin optimization roadmap)
