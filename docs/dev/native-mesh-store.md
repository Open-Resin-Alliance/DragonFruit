# Native Mesh Store

The native mesh store holds meshes on the Rust side under ids the caller passes back. Put a
mesh, get an id, name the id in each command, and collect each result by the id the command
returns. Reach for it whenever a native mesh operation needs a mesh from the frontend: passes
that use it can run at the same time on different meshes, which the staging register could not do.

[ADR-0048](../adr/0048-native-mesh-store.md) records the decision and the migration order.

## Why not the staging register

The register was one process-wide slot, and the next command that read staging read whatever
was there. Two passes in flight on two meshes read each other's mesh and nothing errored, so
the frontend had to queue every pass. Slicing was the last family on it. The slot is gone, and
every command that reads a mesh requires its id.

## Public surface

**Rust** (`src-tauri/src/mesh_store.rs`, no Tauri types):

- `MeshStore` with `put`, `get`, `take`, `owner_of`, `drop_ids`, `drop_other_frontend_clients`
  and `stats`; `mesh_store::global()` is the process's store.
- Readers that check the kind: `get_indexed` (shared, the entry stays), `read_bytes` and
  `take_bytes` (an indexed mesh as DFIM, or a buffer), `take_indexed` and
  `take_indexed_counting_copies` (removes the entry; the latter returns an owned mesh, copied
  only when an operation still holds it), `hollow_source` and `organic_cut_source`.
- An upload: `begin_upload`, `append_upload` and `finish_upload` (see the commands below).
  An upload in progress is not an entry: it cannot be read, and goes with its client like an
  entry does. Its finished entry costs the budget nothing, and the budget never releases it:
  an upload is for one command to take straight away (the slice), so counting it would only
  push kept meshes out to make room for one that leaves a moment later. Anything kept goes
  through `put`.
- `Entry`: what an entry holds, a closed enum.
  - `Entry::Indexed`: a welded `IndexedMesh`, what every mesh command reads and delivers.
    It crosses the IPC as DFIM (`dev/mesh-wire-formats.md`): a put or an upload is decoded
    into it, and a read encodes it.
  - `Entry::Buffer`: an output that is not a mesh, as raw little-endian bytes. The command
    that returns its id says what is in it.
  - `Entry::Session`: what a long-lived operation keeps between calls.
    `Session::Hollow` holds a `HollowSource` (`hollow_source.rs`), and `Session::OrganicCut`
    an `OrganicCutSource` (`organic_cut_source.rs`).
- `Owner`: who an entry belongs to. `Owner::Frontend` is one page load.
- `StoreError`, whose string form starts with `mesh-store/<code>:`:
  - `Expired`: released to stay inside the budget.
  - `Unknown`: never stored, or dropped.
  - `WrongKind`: the id holds another kind than the reader asked for.

**Commands** (`src-tauri/src/mesh_store_ipc.rs`):

| Command | Does |
| --- | --- |
| `mesh_store_put` | Stores the raw request body, a DFIM mesh, as an indexed mesh; the client id rides in the `x-mesh-client-id` header. Returns the id. Refuses bytes that do not decode with `mesh-store/bad-mesh: <reason>`. |
| `mesh_store_begin(clientId, totalBytes)` | Starts an upload of a DFIM mesh of about `totalBytes`, sent in chunks, and returns the id its entry will have. Reserves `totalBytes` up front when it can. |
| `mesh_store_append` | Appends the raw request body to the upload named in the `x-mesh-upload-id` header. Returns the bytes received. |
| `mesh_store_finish(meshId)` | Decodes the upload into an indexed mesh under its id. Returns `meshId` and `bytes`. Refuses bytes that do not decode with `mesh-store/bad-mesh: <reason>`. |
| `mesh_store_read(meshId, release?)` | Returns an indexed mesh as DFIM, or a buffer's bytes. With `release` the entry is dropped as it is read. A session fails with `wrong_kind` and stays. |
| `mesh_store_drop(meshIds)` | Drops ids, returns how many were still there. A missing id is not an error. |
| `mesh_store_open_client(clientId)` | Announces a page load's client and drops the entries of earlier ones. |
| `mesh_store_stats` | `entries`, `bytes`, `peakBytes`, `budgetBytes`, `evictions`, `expiredReads`. |

**Operation commands on the store.** A command on a mesh requires its `meshId`; a command
that reads a file requires the `clientId` its result belongs to. The result goes into the
store, owned by the client, or by whoever owns the input when the command names no client, and
its id comes back as `meshId` in the command's JSON.

| Command | Input | Result |
| --- | --- | --- |
| `mesh_analyze_staged` | `meshId` | none (analysis only) |
| `mesh_classify_staged` | `meshId` | `meshId` in the report |
| `mesh_repair_staged` | `meshId` | `meshId` in the report |
| `mesh_repair_from_path`, `mesh_repair_parts_from_path` | a file path | `meshId` in the report, with `clientId` |
| `mesh_load_from_path` | a file path | the id itself, with `clientId` |

**Input ownership.** A staged command takes, borrows, clones or shares its input, by what its
caller does with the input afterwards. None copies a mesh it does not have to.

| Command | Input | Why |
| --- | --- | --- |
| `mesh_repair_staged`, `mesh_classify_staged`, `mesh_hollow_staged` | taken (`take_indexed_counting_copies`): the id is gone afterwards | the caller runs them inside `withNativeMesh`, which only drops the input afterwards |
| `mesh_analyze_staged`, `mesh_shrinkwrap_staged`, `mesh_tet_surface_staged`, `mesh_solid_remesh_staged` | borrowed (`get_indexed`), left as it was | read-only passes |
| `mesh_punch_staged` | cloned from `get_indexed`, left as it was | the punch consumes its input, and the preview re-punches the stored source on every change |
| `mesh_hollow_session_open`, `mesh_organic_cut_session_open` | shared: the session holds the stored `Arc` | entries never change, so sharing needs no copy |
| the scans, `scan_mesh_minima`, `slice_solid_native_to_temp_path`, `export_mesh_file`, `bake_vertex_occlusion` | taken | the frontend put the mesh for that one command |

A command that takes its input copies it only when another operation still holds the same
entry; the slice reports that as `meshInput.takeCopied`.

**Hollowing** requires its ids. Every result belongs to the owner of the input, or of the session.

| Command | Input | Result |
| --- | --- | --- |
| `mesh_hollow_staged(optionsJson, meshId)` | `meshId` | `meshId`, and `cavityId` when the mode leaves an interior surface |
| `mesh_hollow_session_open(meshId)` | `meshId` | the session's id |
| `mesh_hollow_session_preview(sessionId, optionsJson)` | `sessionId` | `meshId`, `cavityId`, `infillId`, and four buffers (see below) |
| `mesh_hollow_session_apply(sessionId, optionsJson)` | `sessionId` | `meshId` and `cavityId`, as `mesh_hollow_staged` |
| `mesh_hollow_session_select_removed_voxels(sessionId, requestJson)` | `sessionId` | the selected voxel indices (`u32`), directly |

The preview's buffers are `removedVoxelCentersId` and `blockedVoxelCentersId` (`f32`, three
per voxel) and `removedVoxelIndicesId` and `blockedVoxelIndicesId` (`u32`). `cavityId` and
`infillId` appear only when the mode produces them.

**Hole punching** runs on the store only, and its command requires the id too. It keeps
nothing between runs, so it has no session: the preview keeps its source as a stored mesh
and punches it again by id on every change.

| Command | Input | Result |
| --- | --- | --- |
| `mesh_punch_staged(optionsJson, meshId)` | `meshId`, left in the store as it was | `meshId`, owned by the input's owner |

**Organic cut** runs on a session only. Every call the cut tool makes, from the seam to the
cut itself, names the session, and every mesh it returns belongs to the session's owner.

| Command | Input | Result |
| --- | --- | --- |
| `mesh_organic_cut_session_open(meshId)` | `meshId` | the session's id |
| `mesh_organic_cut_session_geodesic_loop(sessionId, requestJson)` | `sessionId` | the seam's points (`f32`, three per point), directly |
| `mesh_organic_cut_session_membrane_preview(sessionId, requestJson)` | `sessionId` | `membraneId`, and `tenonId` when a tenon was built; `tenonTriangleCount` counts the tenon's triangles, which come first in that mesh, before the mortise's |
| `mesh_organic_cut_session_plane_tenon_preview(sessionId, requestJson)` | `sessionId` | `tenonId` when a tenon was built |
| `mesh_organic_cut_session_apply(sessionId, optionsJson)` | `sessionId`, left as it was | `partIds`, one mesh per part, largest first |

The seam comes back in the response because it is asked for on every frame of a waypoint drag,
and a second round trip to read it would double that. A cut that refused (`engine: "noop"`)
returns no parts.

**Island and overhang scans** run on the store only, and require their ids. Each scan takes
its mesh out of the store, so the id is gone once the scan has it; the frontend puts the
world-space mesh for one scan and has nothing to collect afterwards.

| Command | Input | Result |
| --- | --- | --- |
| `run_island_scan_native(paramsJson, meshId)` | `meshId`, taken | the scan, directly |
| `scan_islands_staged(meshId, …)` | `meshId`, taken | the scan, directly |
| `scan_islands_from_path(filePath, …, overhangMeshId?)` | a file path, and `overhangMeshId`, taken, for the overhang pass | the scan, directly |
| `scan_overhangs_staged(meshId, …)` | `meshId`, taken | the regions and the topple report, directly |
| `scan_mesh_minima(meshId, k?)` | `meshId`, taken | the local minima, directly; `vertex_index` and `seed_triangle_id` address that mesh |

`scan_islands_from_path` classifies overhang on the file mesh when `overhangMeshId` is absent,
and also when the store no longer has it, which it logs.

**Surfacing** (the three remesh modes, see `dev/shrink-wrap.md`) runs on the store only, and
requires the id. The input stays for the caller to drop; the rebuilt mesh belongs to the input's
owner. The frontend runs both modes the app reaches through `withNativeMesh` and collects the
result with `takeResultMesh`.

| Command | Input | Result |
| --- | --- | --- |
| `mesh_shrinkwrap_staged(optionsJson, meshId, progressToken?)` | `meshId`, left as it was | `meshId` in the report |
| `mesh_tet_surface_staged(optionsJson, meshId, progressToken?)` | `meshId`, left as it was | `meshId` in the report |
| `mesh_solid_remesh_staged(optionsJson, meshId, progressToken?)` | `meshId`, left as it was | `meshId` in the report |

`mesh_repair_read_positions`, which read the register back after these commands, is gone.

**Slicing** runs on the store only. The slice mesh always goes in as an upload, so it never
pushes kept meshes out of the budget. The frontend builds it once as one indexed mesh
(`IndexedSliceMeshBuilder` in `rasterLayerZipExport.ts`, model sections first) and sends it as
DFIM chunks. The slice takes its entry, so the id is spent once the command starts; an export
that fails or is aborted before then drops it. It builds the rasterizer's triangles from the
mesh and drops the mesh before rasterizing. Nothing bounds the slice mesh but the machine's
memory.

| Command | Input | Result |
| --- | --- | --- |
| `slice_solid_native_to_temp_path(jobJson, meshId, cancelToken?)` | `meshId`, taken | the archive's temp path, with `meshInput`: `bytes`, `takeCopied`, `takeNs` |
| `cancel_slicing(cancelToken)` | the token of the run to stop | whether a run had it |

The slice metrics modal shows the store before the upload and after the slice, the evictions
and expired reads in between, and `meshInput`.

**Mesh export** (STL and 3MF from the desktop app) sends the scene's mesh as DFIM the same way,
as an upload (`exportMeshToFile`), and the export takes it. The output file is written in Rust
from the index: STL facet by facet, 3MF with each vertex once.

| Command | Input | Result |
| --- | --- | --- |
| `export_mesh_file(meshId, destPath, format)` | `meshId`, taken | `destPath` |

**The AO bake's kept meshes.** A loader that has a model's welded mesh in hand keeps it as an
`Indexed` entry when the caller says a bake will follow, and writes its id into the `DFMX`
payload (`dev/mesh-wire-formats.md`); the bake names the id instead of being sent the mesh
again.

| Command | Input | Result |
| --- | --- | --- |
| `load_mesh_range(…, bakeClientId?)` | a file range, and the client to keep the mesh for | `DFMX`, naming the kept mesh when a single body was kept |
| `refine_display_mesh` | a DFIM mesh, and the client in `x-mesh-client-id` | `DFMX`, naming the kept display mesh |
| `bake_vertex_occlusion({ meshId, expectedVertices, rays? })` | `meshId`, taken: a kept mesh or an upload | one `f32` per vertex, in vertex order, directly |

The bake takes the entry whether or not it can use it: the vertex-count guard that refuses a
geometry that moved on leaves nothing a later bake could use. The frontend asks for a kept
mesh only when a bake will follow (`bakeClientForLoad`: a discrete GPU and the Ambient
Occlusion slider above zero), and drops it itself when the bake does not take it
(`releaseKeptMesh`: the slider went to zero, prep failed, the geometry was replaced). What is
left after that, a model deleted before its bake, goes with the page load or the budget.

**TypeScript** (`src/utils/nativeMeshStore.ts`) is the only frontend module that calls the
primitives:

- `withNativeMesh(core, geometry, pass)` stores a geometry for the length of `pass` and drops it
  afterwards, whether the pass succeeds or not. `withNativeIndexedMesh(core, mesh, pass)` does
  the same for an `IndexedMeshArrays`; a command that takes its input leaves it nothing to drop.
- `takeResultMesh(core, commandResult, command)` reads a command's result as
  `IndexedMeshArrays` and drops it.
- `openNativeMeshClient(core)` returns this page load's client id, opening it on first use.
- `beginNativeUpload(core, totalBytes)` starts an upload and returns its `meshId` with
  `append(chunk)` and `finish()`; the slice and the mesh export (`exportMeshToFile`) send
  their mesh this way.
- `putNativeMesh`, `putNativeIndexedMesh`, `readNativeMesh`, `readNativeBuffer`,
  `dropNativeMeshes`, `nativeMeshStoreStats` for the cases the two helpers above do not cover.
  `putNativeIndexedMesh` takes a mesh the caller has already changed, such as the organic
  cut's, scaled to printed size.
- `NativeMeshStoreError` with `code` `expired`, `unknown` or `wrong_kind`, and
  `asNativeMeshStoreError` to recognise one in a rejected command.

`src/utils/meshHollowing.ts` holds the hollow session on the frontend:

- `openHollowSession(geometry, sourceKey)` returns the open session for that key, or opens a
  new one and drops the previous.
- `previewHollowSession`, `applyHollowSession` and `selectRemovedVoxelsInPolygon` take its id.
- Every output id a command returns is read once and dropped, including the ones the caller
  does not use. When the store has lost the session, it is forgotten, so the next
  `openHollowSession` opens a new one; the error still reaches the caller.

`src/utils/meshPunching.ts` does the same for hole punching, with a stored source in place of
a session:

- `openPunchSource(geometry, sourceKey)` returns the stored source for that key, or puts the
  geometry and drops the previous source.
- `punchStoredSource(sourceId, options)` punches it and collects the result;
  `punchFromGeometry` punches a geometry once, inside `withNativeMesh`.

`src/features/organicCut/meshOrganicCut.ts` holds the organic cut session:

- `openCutSource(geometry, sourceKey, scale)` returns the open session as a `CutSource` (its id
  and the scale its mesh was stored at), or opens a new one and drops the previous. A new
  geometry object under the same key, or a new scale, opens a new session.
- `computeGeodesicLoop`, `computeMembranePreview`, `computePlaneTenonPreview` and
  `cutFromSource` take the `CutSource`, scale what they send by it and unscale what they read.

## Sessions

A session is an entry that keeps an operation's expensive state between calls. Hollowing
opens one per source geometry: the session parses the mesh once and keeps the voxel grid it
builds, and the grid is rebuilt only when the resolution or the rotation changes. Changing the
shell, the infill or the blockers reuses it. The organic cut opens one the same way and keeps
the geodesic solver it builds for the first seam, so dragging a waypoint only walks the graph.

- **A session shares its source.** It holds the stored mesh's `Arc`, which no command changes.
  Once it is open, the entry it was opened from can be dropped; `openHollowSession` drops it
  straight away. A family that only re-reads its source, as hole punching does, holds it as a
  plain stored mesh.
- **A session is dropped like any id.** `openHollowSession` drops the previous session when
  the source changes. Commands already running on the old one hold their own reference and
  finish; a command sent with its id afterwards fails with `unknown`.
- **The budget counts the parsed source, not the grid or the solver.** Both are built on
  first use and their size depends on the settings or the mesh, so `HollowSource::byte_len`
  and `OrganicCutSource::byte_len` leave them out for now.
- **Two sessions never see each other's mesh.** `hollow_sessions_on_two_meshes_never_see_each_other`
  and `organic_cut_sessions_on_two_meshes_never_see_each_other` in `mesh_repair.rs` run two
  sessions from several threads at once.

## Usage

A pass on a geometry, from `classifyFromGeometry` in `src/utils/meshRepair.ts`:

```ts
return withNativeMesh(core, geometry, async (meshId) => {
  const reportJson = await core.invoke<string>('mesh_classify_staged', { optionsJson, meshId });
  const raw: unknown = JSON.parse(reportJson);
  const mesh = await takeResultMesh(core, raw, 'mesh_classify_staged');
  return { report: normalizeMeshHealthReport(raw), mesh };
});
```

A command that reads a file has no input id, so it names the client instead:

```ts
const clientId = await openNativeMeshClient(core);
const meshId = await core.invoke<string>('mesh_load_from_path', { filePath, clientId });
```

On the Rust side, a repair command reads its input as the table under **Input ownership**
says, picks its result's owner with `result_owner` (or `client_owner` for a command that reads
a file) and stores the result with `deliver_result` (all in `mesh_repair.rs`).

## Constraints

- **Drop what you put.** Use `withNativeMesh` for inputs and `takeResultMesh` (or
  `readNativeMesh` with `release`) for results. A command that returns several ids needs each
  one read or dropped, sessions included. A forgotten id is held until the budget releases it
  or the page reloads.
- **Entries do not change.** An operation reads its input and stores a new result; it never
  writes into the entry it was given.
- **No retry on `expired`.** It means an id was held longer than the budget allowed. The error is
  logged and reaches the caller; re-uploading silently would hide that.
- **Keep the store free of Tauri types.** It is driven directly by `cargo test`, and it moves to
  a crate once the mesh operations leave `src-tauri`.
- **Results indexed against geometry still travel with the geometry.** A stored mesh has the
  frontend's vertices and triangles in the frontend's order, so it is safe to index against,
  but a command that returns per-element values for a mesh the frontend renders should keep
  taking that mesh in the request until its family moves; see the rule in `tauri-ipc-bridge.md`.
- **The budget is provisional.** `DEFAULT_BUDGET_BYTES` is 2 GiB until `mesh_store_stats` has
  measured the peak on a dense multi-plate scene.

## Related pages

- [Tauri IPC and Native Bridge](tauri-ipc-bridge.md): the IPC seam and the staging rules
- [Mesh Wire Formats](mesh-wire-formats.md): what the loaders return
- [Mesh Repair Passes](mesh-repair-passes.md): what the repair commands run
- [ADR-0048](../adr/0048-native-mesh-store.md): the decision and the migration order
