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

- `MeshStore` with `put`, `get`, `take`, `owner_of`, `drop_ids`, `drop_other_frontend_clients`,
  `lease`, `release_lease` and `stats`; `mesh_store::global()` is the process's store.
- Readers that check the kind: `get_indexed` (shared, the entry stays), `get_indexed_many`
  (several, under one lock), `read_bytes` and `take_bytes` (an indexed mesh as DFIM, or a
  buffer), `take_indexed` and `take_indexed_counting_copies` (removes the entry; the latter
  returns an owned mesh, copied only when an operation still holds it), `hollow_source` and
  `organic_cut_source`.
- `Entry`: what an entry holds, a closed enum.
  - `Entry::Indexed`: a welded `IndexedMesh`, what every mesh command reads and delivers.
    It crosses the IPC as DFIM (`dev/mesh-wire-formats.md`): a put is decoded into it, and a
    read encodes it.
  - `Entry::Buffer`: an output that is not a mesh, as raw little-endian bytes. The command
    that returns its id says what is in it.
  - `Entry::Session`: what a long-lived operation keeps between calls.
    `Session::Hollow` holds a `HollowSource` (`hollow_source.rs`), and `Session::OrganicCut`
    an `OrganicCutSource` (`organic_cut_source.rs`).
  - `Entry::Packed` and `Entry::Spilled`: a leased indexed mesh the store compressed or wrote
    to disk to relieve its budget (see **Pinned meshes**). The readers that check the kind
    unpack it back into `Entry::Indexed` first; `get` returns the entry as it is.
- `Owner`: who an entry belongs to. `Owner::Frontend` is one page load.
- `StoreError`, whose string form starts with `mesh-store/<code>:`:
  - `Expired`: released to stay inside the budget, or a packed or spilled mesh that could not
    be read back.
  - `Unknown`: never stored, or dropped.
  - `WrongKind`: the id holds another kind than the reader asked for.
  - `Missing`: a command that reads several ids found some gone; the string is
    `mesh-store/missing: {id},{id}`, so the caller uploads only those again.

**Commands** (`src-tauri/src/mesh_store_ipc.rs`):

| Command | Does |
| --- | --- |
| `mesh_store_put` | Stores the raw request body, a DFIM mesh, as an indexed mesh (or, with `x-mesh-kind: buffer`, as a buffer); the client id rides in the `x-mesh-client-id` header. Returns the id. Refuses bytes that do not decode with `mesh-store/bad-mesh: <reason>`. |
| `mesh_store_read(meshId, release?)` | Returns an indexed mesh as DFIM, or a buffer's bytes. With `release` the entry is dropped as it is read. A session fails with `wrong_kind` and stays. |
| `mesh_store_drop(meshIds)` | Drops ids, returns how many were still there. A missing id is not an error. |
| `mesh_store_open_client(clientId)` | Announces a page load's client and drops the entries of earlier ones. |
| `mesh_store_stats` | `entries`, `bytes`, `peakBytes`, `budgetBytes`, `evictions`, `expiredReads`, `packedBytes` (budget bytes held packed), `spilledBytes` (disk bytes), `packs`, `spills`. |
| `mesh_store_lease(leaseId, meshIds, clientId)` | Keeps the present ids from eviction until the lease is released (a leased mesh is packed or spilled instead), and returns `{ missing }`, the ids already gone. A second call with the same `leaseId` adds to it. |
| `mesh_store_release_lease(leaseId)` | Ends a lease. An unknown lease is not an error. |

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

**Input ownership.** Every command reads its input and leaves it in the store: a model's
resident mesh outlives each operation on it. A command copies a mesh only to hand it to an
algorithm that changes its input in place.

| Command | Input | Why |
| --- | --- | --- |
| `mesh_repair_staged`, `mesh_classify_staged`, `mesh_hollow_staged`, `mesh_punch_staged`, `refine_display_mesh` | cloned from `get_indexed`, left as it was | the algorithm consumes its input |
| `mesh_analyze_staged`, the surfacing modes, `bake_vertex_occlusion`, the `mesh_store_*` changes, `export_mesh_file`, `slice_solid_native_to_temp_path` | borrowed (`get_indexed`, `get_indexed_many`), left as it was | read-only passes |
| the scans, `scan_mesh_minima` | borrowed; the world-space mesh is built from it and dropped after the scan | see `WorldTransform` below |
| `mesh_hollow_session_open`, `mesh_organic_cut_session_open` | shared: the session holds the stored `Arc` (the cut scales a copy unless its scale is 1) | entries never change, so sharing needs no copy |

An input the frontend uploaded for one command (an export's inline part, a slice's support
primitives and raft) is dropped by that command once read.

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
| `mesh_organic_cut_session_open(meshId, scale)` | `meshId`, at the model's `scale` per axis | the session's id |
| `mesh_organic_cut_session_geodesic_loop(sessionId, requestJson)` | `sessionId` | the seam's points (`f32`, three per point), directly |
| `mesh_organic_cut_session_membrane_preview(sessionId, requestJson)` | `sessionId` | `membraneId`, and `tenonId` when a tenon was built; `tenonTriangleCount` counts the tenon's triangles, which come first in that mesh, before the mortise's |
| `mesh_organic_cut_session_plane_tenon_preview(sessionId, requestJson)` | `sessionId` | `tenonId` when a tenon was built |
| `mesh_organic_cut_session_apply(sessionId, optionsJson)` | `sessionId`, left as it was | `partIds`, one mesh per part, largest first |

The session works on the mesh scaled to printed millimetres; what the frontend sends it is in
that space. Every mesh it returns (`partIds`, `membraneId`, `tenonId`) and the seam's points
come back unscaled, at the model's own scale; the report's points and frames do not.

The seam comes back in the response because it is asked for on every frame of a waypoint drag,
and a second round trip to read it would double that. A cut that refused (`engine: "noop"`)
returns no parts.

**Island and overhang scans** run on a model's resident mesh and leave it in the store. Each
takes `world: { center, matrix, mode }` and builds the world-space mesh itself
(`WorldTransform` in `src-tauri/src/mesh_resident.rs`): `mode: "oneRounding"` is
`matrix · (p − center)` rounded to `f32` once, wound back when the matrix mirrors
(`prepareWorldGeom`); `"translateThenMatrix"` translates by `−center` and then applies
`matrix`, rounding after each (`prepareTransformedGeom`). `matrix` is a three.js
`Matrix4.elements` array. The placed mesh keeps the stored mesh's triangle and vertex order, so
every id in a result addresses the model's geometry.

| Command | Input | Result |
| --- | --- | --- |
| `run_island_scan_native(paramsJson, meshId, world)` | `meshId` | the scan, directly |
| `scan_islands_staged(meshId, world, …)` | `meshId` | the scan, directly |
| `scan_overhangs_staged(meshId, world, …)` | `meshId` | the regions and the topple report, directly |
| `scan_mesh_minima(meshId, world, k?)` | `meshId` | the local minima, directly; `vertex_index` and `seed_triangle_id` address the placed mesh |

**Surfacing** (the three remesh modes, see `dev/shrink-wrap.md`) runs on the store only, and
requires the id. The input stays for the caller to drop; the rebuilt mesh belongs to the input's
owner. The frontend runs both modes the app reaches on the model's resident mesh through
`withResidentMesh` and reads the result with `geometryFromResident`, which keeps it resident.

| Command | Input | Result |
| --- | --- | --- |
| `mesh_shrinkwrap_staged(optionsJson, meshId, progressToken?)` | `meshId`, left as it was | `meshId` in the report |
| `mesh_tet_surface_staged(optionsJson, meshId, progressToken?)` | `meshId`, left as it was | `meshId` in the report |
| `mesh_solid_remesh_staged(optionsJson, meshId, progressToken?)` | `meshId`, left as it was | `meshId` in the report |

`mesh_repair_read_positions`, which read the register back after these commands, is gone.

**Slicing** reads the scene from the store as an assembly: the model parts by their resident
ids and transforms, the supports as primitive records (DFSP) and the raft as one mesh. Rust
assembles the slice in the order `IndexedSliceMeshBuilder` (`rasterLayerZipExport.ts`) does,
model sections first, straight into the rasterizer's triangles
(`assemble_triangles` in the slicing engine's `assembly.rs`), so no world-space copy of the
scene is built. The parts stay resident; the support primitives (a buffer put with
`x-mesh-kind: buffer`) and the raft are dropped once read. The frontend holds a lease on every
id from the uploads to the call, so nothing is evicted in between.

`assemblyJson` is
`{ plateOffsetMm: [dx, dy], parts: [{ meshId, center, matrix, ranges: [{ start, end, section, tank }] }], supportPrimitivesId, raftMeshId }`:
`center` (`[x, y, z]`, subtracted first) and `matrix` (`Matrix4.elements`) may be `null`,
`section` is `"model"` or `"support"`, and the two ids may be `null`. The job's model triangle
count and per-triangle tanks come from the assembly, not from `jobJson`.

| Command | Input | Result |
| --- | --- | --- |
| `slice_solid_native_to_temp_path(jobJson, assemblyJson, cancelToken?)` | the assembly's ids; any missing ones fail with `mesh-store/missing` | the archive's temp path, with `meshInput`: `bytes` (what the inputs cost the budget), `modelTriangleCount` and `triangleCount` of the assembled slice |
| `mesh_slice_assembly_max_z(assemblyJson)` | the assembly's ids, all left in the store | the highest z the assembled slice reaches (`IndexedSliceMeshBuilder.maxZ`), for the job's layer count |
| `cancel_slicing(cancelToken)` | the token of the run to stop | whether a run had it |

The slice metrics modal shows the store before the slice and after it, the evictions and
expired reads in between, and `meshInput`.

**Mesh export** (STL and 3MF from the desktop app) names the scene's parts in order:
`{ kind: "resident", meshId, matrix }` for a model's resident mesh and its world matrix, and
`{ kind: "inline", meshId }` for a mesh already in world space (the supports and rafts, uploaded
for the export and dropped once read). Rust writes the file from the index one part at a time
(`for_each_export_part` in `dragonfruit-mesh-core`'s `assembly.rs`), so it holds at most one
part's world vertices: STL facet by facet, 3MF with each vertex once.

| Command | Input | Result |
| --- | --- | --- |
| `export_mesh_file(partsJson, destPath, format)` | the parts' ids; any missing ones fail with `mesh-store/missing` | `destPath` |

**Import and the AO bake** run on resident meshes. The native loader keeps each body it
parses as an `Indexed` entry of the caller's client and reports the ids; prep (classify,
repair, centring) runs on those ids, and the frontend reads only the final mesh back, with
`geometryFromResident` (`src/utils/residentMesh.ts`), which records the id against the
geometry. The bake and the display-mesh refine then name that id through `withResidentMesh`
instead of uploading the geometry. A mesh parsed in TypeScript (a TS plugin handler's import,
a file the native loader cannot read) is uploaded once by `processGeometry` and takes the
same path. A plugin with a native importer parses in Rust and keeps its models resident, as
the loader does (`plugin_native_import`, `dev/tauri-ipc-bridge.md`).

| Command | Input | Result |
| --- | --- | --- |
| `mesh_load_resident({ source, classify, clientId, stepLinearMm?, stepAngularRad? })` | `source`: `{ kind: "path", path }` | JSON: `bodies: [{ meshId, vertexCount, triangleCount }]`, `isPreview`, `originalTriangleCount`, `modelTriangleCount`, `report`, `repairedFloats`, `totalVertices` |
| `mesh_load_resident_bytes` | the file's bytes, with `x-mesh-client-id`, `x-mesh-classify` and, for a STEP, `x-mesh-step-linear` / `x-mesh-step-angular` | the same JSON |
| `plugin_native_import({ pluginId, path, clientId })` | a file a plugin's native importer reads | JSON: `leaseId`, and per model `meshId`, `shell` and `cavity` (`null` unless hollowed), the counts and the payload fields; every id is leased under `leaseId` (`dev/tauri-ipc-bridge.md`) |
| `plugin_native_import_bytes` | the file's bytes, with `x-plugin-id`, `x-file-name` and `x-mesh-client-id` | the same JSON |
| `mesh_store_snapshot_bytes({ meshId })` | `meshId`, left as it was | the mesh's corners in triangle order as little-endian `f32`, raw: the bytes a corner snapshot base64-encodes |
| `voxl_open_file({ path })` | a `.voxl` path | the scene's JSON chunks and the ranges of the chunks left in the file; nothing is stored (`dev/tauri-ipc-bridge.md`) |
| `voxl_load_mesh({ sourceId, range, classify, clientId })` | a `MESH` chunk of an opened scene file | the `mesh_load_resident` JSON |
| `voxl_load_bodies({ sourceId, range, targetCenter, clientId })` | a `BODY` chunk of an opened scene file | `[{ meshId, vertexCount, triangleCount }]` |
| `voxl_load_modifier_mesh({ sourceId, range, clientId })` | a modifier snapshot chunk of an opened scene file | `{ meshId, vertexCount, triangleCount }` |
| `mesh_store_sanitize({ meshId })` | `meshId`, left as it was | `{ meshId, repairedFloats, totalVertices }`; the input id when nothing was repaired |
| `mesh_store_concat({ meshIds, clientId })` | the ids, left as they were | `{ meshId }` |
| `mesh_scene_finalize({ meshId, center })` | `meshId`, left as it was | `{ meshId, translation }`; the input id when `center` is false |
| `mesh_store_bbox({ meshId })` | `meshId` | `{ min, max }` |
| `mesh_store_transform({ meshId, pre, matrix, post, mode, swapWhenMirrored })` | `meshId`, left as it was | `{ meshId }` |
| `mesh_store_extract_ranges({ meshId, ranges })` | `meshId`, left as it was; `ranges` are `[start, end)` triangle ranges | `{ meshIds }`, one per range, vertices in first-reference order |
| `mesh_store_mirror({ meshId, axes })` | `meshId`, left as it was; `axes` of `"x"`, `"y"`, `"z"` | `{ meshId }`, wound back once per axis |
| `mesh_store_reweld_exact({ meshId })` | `meshId`, left as it was | `{ meshId }`, rebuilt from its corners welding bit-identical positions |
| `mesh_store_hash({ meshId })` | `meshId` | the content hash (`content_hash`) as a number |
| `refine_display_mesh({ meshId, clientId })` | `meshId`, left as it was | `{ meshId }` of the display mesh; `meshId` is `null` when nothing needed splitting |
| `bake_vertex_occlusion({ meshId, expectedVertices, rays? })` | `meshId`, left as it was | one `f32` per vertex, in vertex order, directly |

Prep drops each intermediate id once the next step replaces it; the final one belongs to the
geometry's record, which `releaseGeometryStorage` forgets and a collected geometry drops.

**TypeScript** (`src/utils/nativeMeshStore.ts`) is the only frontend module that calls the
primitives:

- A model's mesh goes through `residentMesh.ts`. A mesh the frontend builds for one command
  (an export's inline part, a slice's raft) is put, named in that command, and dropped by it.
- `resultMeshId(commandResult, command)` returns the result id a command reported as `meshId`.
- `openNativeMeshClient(core)` returns this page load's client id, opening it on first use.
- `putNativeMesh`, `putNativeIndexedMesh`, `putNativeDfim` (DFIM bytes already encoded),
  `putNativeBuffer` (raw bytes stored as a buffer, with `x-mesh-kind: buffer`),
  `readNativeMesh`, `readNativeBuffer`, `dropNativeMeshes`, `nativeMeshStoreStats`.
- `NativeMeshStoreError` with `code` `expired`, `unknown`, `missing` or `wrong_kind`, and
  `asNativeMeshStoreError` to recognise one in a rejected command.

`src/utils/residentMesh.ts` also offers `cloneResidentGeometry(geometry)`, a clone recorded
against the same resident copy, for a caller that keeps a copy of a model's geometry (the
hollow and hole punch sources). `src/utils/geometrySnapshot.ts` remembers the resident id of the
last 16 geometries it snapshotted, keyed by the snapshot's length and an FNV-1a hash of it;
`restoreGeometryFromSnapshot(snapshot)` rebuilds a snapshot it remembers with
`mesh_store_reweld_exact`, so the restored model is resident, and any other in TypeScript
(`geometryFromSnapshot`).

`src/utils/meshHollowing.ts` holds the hollow session on the frontend:

- `openHollowSession(geometry, sourceKey)` returns the open session for that key, or opens a
  new one from the geometry's resident mesh and drops the previous.
- `previewHollowSession`, `applyHollowSession` and `selectRemovedVoxelsInPolygon` take its id.
- A preview reads every output once and drops it, including the ones the caller does not use.
  `applyHollowSession` and `hollowFromGeometry` keep the hollowed mesh resident and return a
  geometry viewing it; `hollowStoredMesh(core, meshId, options)` hollows a stored mesh and
  returns the result's id. When the store has lost the session, it is forgotten, so the next
  `openHollowSession` opens a new one; the error still reaches the caller.

`src/utils/meshPunching.ts` punches the source geometry's resident mesh, which a punch leaves
as it was: `punchFromGeometry(geometry, options)` returns a geometry viewing the punched mesh,
kept resident, and `punchStoredMesh(core, meshId, options)` returns the result's id.

`src/features/organicCut/meshOrganicCut.ts` holds the organic cut session:

- `openCutSource(geometry, sourceKey, scale)` returns the open session as a `CutSource` (its id
  and the scale the session holds its mesh at), or opens a new one from the geometry's
  resident mesh and drops the previous. A new geometry object under the same key, or a new
  scale, opens a new session.
- `computeGeodesicLoop`, `computeMembranePreview`, `computePlaneTenonPreview` and
  `cutFromSource` take the `CutSource` and scale what they send by it; the meshes and seams
  come back unscaled, and only the report's points and the tenon frame are unscaled here.
  The cut's parts stay resident.

## Sessions

A session is an entry that keeps an operation's expensive state between calls. Hollowing
opens one per source geometry: the session parses the mesh once and keeps the voxel grid it
builds, and the grid is rebuilt only when the resolution or the rotation changes. Changing the
shell, the infill or the blockers reuses it. The organic cut opens one the same way and keeps
the geodesic solver it builds for the first seam, so dragging a waypoint only walks the graph.

- **A session shares its source.** It holds the stored mesh's `Arc`, which no command changes,
  so the resident mesh it was opened from stays the model's.
- **A session is dropped like any id.** `openHollowSession` drops the previous session when
  the source changes. Commands already running on the old one hold their own reference and
  finish; a command sent with its id afterwards fails with `unknown`.
- **The budget counts the parsed source, not the grid or the solver.** Both are built on
  first use and their size depends on the settings or the mesh, so `HollowSource::byte_len`
  and `OrganicCutSource::byte_len` leave them out for now.
- **Two sessions never see each other's mesh.** `hollow_sessions_on_two_meshes_never_see_each_other`
  and `organic_cut_sessions_on_two_meshes_never_see_each_other` in `mesh_repair.rs` run two
  sessions from several threads at once.

## Pinned meshes

A lease pins its meshes: undo history leases the meshes only it holds under
`history:<stepKey>`, and a native plugin import leases its models under `plugin-import:<n>`
until the import has prepped them. Dropping a leased id frees it at once; the lease skips
it. Over budget, the store relieves pressure one step at a time
(`relieve_pressure` in `mesh_store.rs`), least recently used first:

1. Evict an unleased entry. This is free, so a leased mesh is not packed while one remains.
2. Pack a leased indexed mesh into `Entry::Packed` with `dragonfruit_mesh_core::packed`
   (`rust/dragonfruit-mesh-core/src/packed.rs`): lossless, chunked, each chunk deflated on its
   own in parallel, positions as byte planes and indices as zig-zag deltas. A detailed mesh
   packs to under half its size.
3. Spill a packed mesh to `dragonfruit-undo/` under the system temp dir as `Entry::Spilled`,
   which costs the budget nothing. Spilled meshes past `MAX_SPILLED_BYTES` (4 GiB) of disk are
   evicted.

The entry just put is never evicted or packed. A put past the budget relieves it on a
background thread, one at a time; past 1.25 × the budget, or in a store from `MeshStore::new`,
the put relieves it before it returns. A relief step swaps an entry only if its slot still
holds what the step read, so two passes on the same entry cannot both apply.

A read of a packed or spilled mesh (`get_indexed`, `get_indexed_many`, `read_bytes`, the
takes) unpacks it back into the slot, deletes its file, and may relieve the budget again. A
mesh that cannot be read back (a deleted or corrupt file) is evicted and the read fails with
`expired`. Spilled meshes never outlive the process: the process store empties
`dragonfruit-undo/` when it starts.

## Usage

A pass on a model's geometry runs on its resident mesh and reads the result back resident:

```ts
const result = await withResidentMesh(core, geometry, (meshId) => (
  classifyStoredMesh(core, meshId, options)
));
return { report: result.report, geometry: await geometryFromResident(core, result.meshId) };
```

A command that reads a file has no input id, so it names the client instead:

```ts
const clientId = await openNativeMeshClient(core);
const reportJson = await core.invoke<string>('mesh_repair_from_path', { filePath, optionsJson, progressToken: null, clientId });
```

On the Rust side, a repair command reads its input as the table under **Input ownership**
says, picks its result's owner with `MeshStore::result_owner` (or `Owner::client` for a
command that reads a file) and stores the result with `deliver_result` (in `mesh_repair.rs`).

## Constraints

- **Drop what you put.** A mesh put for one command is dropped once that command has read
  it, and a result only read once (a preview) is read with `readNativeMesh` and `release`. A
  result that replaces a model is read with `geometryFromResident`, whose record owns it. A
  command that returns several ids needs each one read or dropped, sessions included. A
  forgotten id is held until the budget releases it or the page reloads.
- **Entries do not change.** An operation reads its input and stores a new result; it never
  writes into the entry it was given.
- **Only a resident copy is uploaded again.** `withResidentMesh` re-uploads a geometry whose
  copy the store released; any other id that expired (a session, a result) is logged and the
  error reaches the caller.
- **Keep the store free of Tauri types.** It is driven directly by `cargo test`, and it moves to
  a crate once the mesh operations leave `src-tauri`.
- **Results indexed against geometry still travel with the geometry.** A stored mesh has the
  frontend's vertices and triangles in the frontend's order, so it is safe to index against,
  but a command that returns per-element values for a mesh the frontend renders should keep
  taking that mesh in the request until its family moves; see the rule in `tauri-ipc-bridge.md`.
- **The budget follows the machine.** `resident_budget_bytes` derives it from total and
  available RAM: `max(512 MiB, min(total / 4, available − 2 GiB))`.

## Related pages

- [Tauri IPC and Native Bridge](tauri-ipc-bridge.md): the IPC seam and the staging rules
- [Mesh Wire Formats](mesh-wire-formats.md): what the loaders return
- [Mesh Repair Passes](mesh-repair-passes.md): what the repair commands run
- [ADR-0048](../adr/0048-native-mesh-store.md): the decision and the migration order
