# Mesh Wire Formats (DFIM, DFMX)

Two binary payloads carry meshes across the IPC. `DFIM` is one indexed mesh: what the
frontend uploads to the native mesh store, what the store returns, and what a `.dfim` file
holds. `DFMX` wraps one or more DFIM bodies with the facts a load needs: it is written by
`encode_mesh_bodies` and returned by the `load_mesh_*` commands and by
`refine_display_mesh` (a model's display mesh: no bodies when there is nothing to split,
otherwise one, kept for the bake when the caller asked).

## DFIM

An indexed mesh: unique vertex positions and triangle indices into them. Written by
`dragonfruit_mesh_core::dfim::encode` and `encodeDfim` (`src/utils/dfim.ts`), read by
`dfim::decode` and `decodeDfim`. Little-endian, every field 4-byte aligned:

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 4 | magic ASCII `DFIM` |
| 4 | 4 | version — `1` |
| 8 | 4 | vertex count `V` |
| 12 | 4 | triangle count `T` |
| 16 | 12V | positions, `f32` x, y, z per vertex |
| 16 + 12V | 12T | indices, `u32` a, b, c per triangle |

The length is exactly `16 + 12V + 12T`. Triangle order is significant and every producer
and consumer keeps it: triangle ids (the classification's model-first prefix, island
`triangleIds`, tank indices) address it. Unreferenced vertices are allowed.

Both decoders reject four cases. The Rust reasons, from `DfimError`, are below;
`decodeDfim` throws an `Error` whose message starts `decodeDfim:`.

- `dfim/bad-magic`: the first four bytes are not `DFIM`.
- `dfim/unsupported-version: {v}`: a version other than `1`.
- `dfim/length: expected {e} bytes, got {a}`: a payload shorter or longer than the counts
  say.
- `dfim/index-out-of-range: triangle {t} index {i} >= {v} vertices`.

The native store refuses an upload that does not decode with `mesh-store/bad-mesh: <reason>`.
`decodeDfim` returns views into the bytes when they are 4-byte aligned, and aligned copies
otherwise.

## DFMX

Little-endian, versioned, and holds one or more *bodies*. Each body is one zlib-packed DFIM
mesh, packed by `encode_body_deflated`. There are no normals: the renderer shades flat.

### Layout

Header (32 bytes):

| Offset | Size | Field |
| --- | --- | --- |
| 0..3 | 4 | magic `DFMX` (`0x44464D58`) |
| 4..7 | 4 | version — `4` |
| 8..11 | 4 | flags — bit 0 `IS_PREVIEW` |
| 12..15 | 4 | body count |
| 16..19 | 4 | original input triangle count |
| 20..23 | 4 | model-section triangle count (`0` when absent) |
| 24..27 | 4 | metadata JSON byte length (`0` when absent) |
| 28..31 | 4 | kept-mesh id length in bytes, `0` when the loader kept none |

Body table: `bodyCount` entries of 8 bytes, in payload order — triangle count
(4 bytes) and the length of that body's packed stream (4 bytes).

Kept-mesh id: that many bytes of UTF-8 right after the table, the native mesh store id
of the mesh the loader kept for the model's AO bake.

Payload: each body in table order, as a zlib stream. Offsets are derived from the
table; there is no per-body offset scalar. A body unpacks to its DFIM mesh, whose
triangle count must equal its table entry's. The metadata JSON, when present, is the
last `metadataLength` bytes — a reader that does not know the key reads the bodies and
ignores the tail. `decodeDfmx` accepts version 4 only.

**Why the bodies are packed.** The transfer and the single main thread that receives
and prepares each model take turns during an import, so the volume is what a load pays.
zlib level 1 is the fastest level, and runs per model on the import's critical path.
Each body is its own stream so a reader turns one body into one geometry without
unpacking another's bytes.

The reader unpacks with the platform's `DecompressionStream`, four bodies at a time —
**not `fflate`'s async pool**, which in this app's `crossOriginIsolated` webview waits
on its workers through `SharedArrayBuffer`/`Atomics` and blocks the main thread the
pool exists to free (that cost 2.8-10 s stalls at scene open and, once, a content
process the watchdog had to declare dead). That is why `decodeDfmx` is asynchronous;
the unpacked DFIM is a fresh buffer the geometry views directly.

The metadata is the classification report for the load. `load_mesh_file`
classifies a **single-body** load itself, when the caller asks for it, and ships
the report here, so the frontend has nothing to stage or round-trip for the
common case: the geometry arrives section-ordered, and the frontend passes the
report to `processGeometry` as its `bakedClassification`, which skips the native
classify pass entirely. A caller that will repair passes `classify: false`. A
multi-body 3MF is left to the frontend, whose merged geometry is its own
construction.

Bodies are separate meshes, so a body's vertices are not shared *across* bodies —
matching a 3MF, where each build item is an independent solid.

The reader is `decodeDfmx` (`src/utils/dfmx.ts`), which returns the bodies
plus the header facts a preview needs (flags, original and model counts). Each packed
body is a view into the payload buffer — the payload is the body of a `fetch` response
(Tauri's IPC is a custom-protocol fetch) and belongs to that call — and the unpacked
DFIM becomes the geometry's storage, so nothing is copied twice.

**The kept-mesh id keeps the mesh off the wire a second time.** The loader has each
model's mesh in hand when it encodes the payload, so when the caller will bake the AO it
keeps that mesh in the native mesh store (an `Indexed` entry, `dev/native-mesh-store.md`)
and names it here, and `refine_display_mesh` does the same for a display mesh; the AO bake
names that mesh instead of uploading it again. The bake returns one value per vertex of the
kept mesh, which is the geometry's own vertex table. A bake whose geometry is no longer that
mesh — a repair, a swap, a clone — or whose kept mesh is gone uploads the geometry instead,
and the native side refuses a mesh whose vertex count disagrees with the caller's.

## Bodies come from the loader, not this format

What counts as a body is the loader's decision:

- `io::load_mesh_from_path` returns a single mesh and is what analysis and repair
  use.
- `io::load_mesh_bodies_from_path` returns every body a file declares. `stl`, `obj` and `dfim` give one body; `3mf` gives one per
  `<build><item>` expanded through its components, with the composed transform
  baked into the vertices (`three_mf::load_bodies`).

  A component may name a **part** rather than an object in the same file:
  BambuStudio and OrcaSlicer put each object in `3D/Objects/object_N.model` and
  write `<component p:path="/3D/Objects/object_N.model" objectid="1" />` in
  `3D/3dmodel.model`. Every `.model` entry in the archive is parsed and keyed by
  its normalized entry name, and a component with a `p:path` resolves its
  `objectid` inside that part. Without it those exporters' files fail outright
  with `object 1 referenced but not defined`, which is every Bambu or Orca export
  rather than an edge case.

`load_mesh_file` calls the body dispatcher, with one format-specific step in
front of it: `stl_special_case_response`. A binary STL announces its triangle
count in its 84-byte header, so a mesh too large to render is decimated into a
single-body preview there (flagging `IS_PREVIEW` and filling the model count),
and an oversized ASCII STL is refused. The TS seam is
`loadMeshFileFromNativePath` (`src/features/slicing/tauri/nativeSlicerBridge.ts`).

`load_mesh_bytes` is the same pipeline for a source with no on-disk path — a VOXL
model's embedded mesh chunk, or a file expanded out of a zip. It takes the file's
bytes in the request body and writes the same payload, so both share one decoder.
`load_mesh_range` is that pipeline for bytes that are already on disk: the caller
passes `(sourcePath, offset, length, compression)` and the file's range is read and
inflated inside Rust, so a VOXL scene never holds its meshes' bytes in the webview.

**Nothing a loader returns is refined.** Every loader returns the mesh as written,
because that mesh is the model: what is saved, exported, sliced and indexed by
triangle id. `refine_coarse_faces` is not idempotent — run over a mesh it already
produced, it splits more — so when the loaders refined, a VOXL `MESH` chunk (the
scene's refined geometry) came back grown: 81,282 triangles as 126,386 on the
reported scene, its `classification` boundary dropped, the classifier re-run, and
the mesh grown again on the next save. The renderer refines a copy it draws instead
(`refine_display_mesh`, see docs/dev/tauri-ipc-bridge.md). A VOXL written while the
loaders still refined stores that refined mesh, and is read as it stores it.

**The repair passes run on the native mesh store.** The VOXL import builds four models
concurrently, and a model whose stored classification does not address its payload runs
`classifyFromGeometry` inside its own build. Classify, analyze, both path repairs, the path
load, hollowing, hole punching, the organic cut, the island and overhang scans, the three
surfacing modes and slicing put their mesh into the native mesh store and name it by id,
so concurrent passes each read their own (`dev/native-mesh-store.md`).

## What DFMX deliberately drops

Matching the renderer's own loaders, so a cutover does not move geometry:

- **Units.** Neither loader scales by the model `unit=` attribute; geometry is
  in raw file units.
- **Materials and colors.** The renderer strips a mesh's `color` attribute and
  the app tints centrally, so one body is emitted per leaf mesh object — *not*
  one per material `pid` group (three splits a multi-material object into a mesh
  per material, which the app would otherwise import as several bodies).

## Compression and encoding

Only DFMX bodies are compressed (zlib, above); a DFIM upload or read is sent raw. There is
no LZ4 anywhere in the repo. The in-tree codecs are deflate (`flate2`, `zip`, and VOXL's
`zlib` code — see `dev/voxl-format-spec.md`) and zstd (via `plugins/lumen`).

## Superseded: DFST

An earlier single-mesh `DFST` payload carried the STL path, with the preview
counts in a 64-byte header. It was retired when the STL load folded into
`load_mesh_file`: `DFMX` carries the same facts (flag, original count, model
count) plus any number of bodies, so one format now serves every input.
ADR-0027 keeps the DFST decision as the record of why the preview path exists.

## Related pages

- `dev/tauri-ipc-bridge.md` — the IPC seam and the staging rules
- `dev/native-mesh-store.md` — meshes held under ids instead of the staging buffer
- `dev/formats.md` — the formats the app reads and writes
- `dev/voxl-format-spec.md` — the on-disk binary container and its `zlib` code
