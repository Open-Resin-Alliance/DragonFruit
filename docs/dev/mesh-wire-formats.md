# Mesh Wire Formats (DFIM)

`DFIM` is the one binary payload that carries a mesh across the IPC: one indexed mesh. It
is what the frontend uploads to the native mesh store, what the store returns, and what a
`.dfim` file holds. A native load answers with JSON naming the bodies it kept resident
(`mesh_load_resident`, `dev/native-mesh-store.md`), so no other mesh payload crosses.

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

## DFSP: support primitive records

The desktop slice does not send its supports as triangles. `walkSupportPrimitives`
(`src/features/slicing/rasterLayerZipExport.ts`) resolves every support the way the slice
mesh always did and hands each primitive, with its final values, to a sink; `dfspSink`
records them with `encodeDfsp` (`src/features/slicing/dfsp.ts`) and joins the raft meshes into
one DFIM. Rust decodes the records with `dragonfruit_mesh_core::primitives::dfsp::decode` and
builds each one's three.js geometry (`CylinderGeometry`, `SphereGeometry`, the contact disk's
frame) operation for operation in `f64`, so the triangles match three.js bit for bit.

Little-endian, every record 8-byte aligned:

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 4 | magic ASCII `DFSP` |
| 4 | 4 | version — `1` |
| 8 | 4 | table count |
| 12 | 4 | record count |
| 16 | … | the trig tables, then the records |

A **trig table** is `u32 kind`, `u32 n`, then `n + 1` pairs `(f64 sin, f64 cos)` for
`k = 0..=n`: kind 0 is a full turn, angle `(k / n) * (Math.PI * 2)`, kind 1 a half turn,
`(k / n) * Math.PI`. TypeScript computes them with `Math.sin` and `Math.cos`, so Rust never
evaluates a trig function and cannot disagree with the browser's. Each distinct `(kind, n)` a
record needs is written once: a cylinder of `r` radial segments needs `(0, r)`, a sphere
`(w, h)` needs `(0, w)` and `(1, h)`.

A **record** starts with `u32 kind, u32 pad`; a point is three `f64` (x, y, z):

| Kind | Size | Fields | Builds |
| --- | --- | --- | --- |
| 1 frustum | 80 | `start`, `end` (points), `radiusStart`, `radiusEnd` (`f64`), `radialSegments`, pad (`u32`) | `createFrustumGeometryBetween`: nothing for a non-finite or `<= 1e-6` length, radii clamped to `0.001` |
| 2 sphere | 48 | `center` (point), `radius` (`f64`), `widthSegments`, `heightSegments` (`u32`) | `SphereGeometry(radius, w, h)` moved to `center` |
| 3 disk | 96 | `pos`, `surfaceNormal` (points), `thickness`, `radius`, `penetration` (`f64`), `cylinderSegments`, `sphereWidthSegments`, `sphereHeightSegments`, pad (`u32`) | the contact disk's cylinder, then its cap sphere, placed by `getDiskCenter` and `getDiskRotation` |

Records build in order, so the support triangles come out in the order the walk emitted them.
`DfspError` names why a buffer does not decode: `dfsp/bad-magic`,
`dfsp/unsupported-version: {v}`, `dfsp/truncated`, `dfsp/missing-table: kind {k} n {n}` and
`dfsp/unknown-record: {kind}`.

The DFSP goes into the native mesh store as a buffer put (`putNativeBuffer`, header
`x-mesh-kind: buffer`) and the slice names it as `supportPrimitivesId` in its assembly
(`dev/native-mesh-store.md`). `scene slice` writes it to `supports.dfsp` beside the assembly
(`docs/reference/cli.md`). The STL and 3MF export still builds its supports in TypeScript.

## Bodies come from the loader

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

Bodies are separate meshes, so a body's vertices are not shared *across* bodies —
matching a 3MF, where each build item is an independent solid.

`mesh_load_resident` (`src-tauri/src/mesh_resident.rs`) calls the body dispatcher, with one
format-specific step in front of it: `stl_preview`. A binary STL announces its triangle
count in its 84-byte header, so a mesh too large to render is decimated into a single-body
preview there (`isPreview`, with `originalTriangleCount` and `modelTriangleCount`), and an
oversized ASCII STL is refused. With `classify` and a single body it also classifies, and
returns the report as `report`; the frontend passes it to prep as its
`bakedClassification`, which skips the native classify pass entirely. A caller that will
repair passes `classify: false`.

`mesh_load_resident_bytes` is the same pipeline for a source with no on-disk path — a VOXL
model's embedded mesh chunk, or a file expanded out of a zip — taking the file's bytes in the
request body. A `range` source to `mesh_load_resident` is that pipeline for bytes already on
disk: the caller passes `{ path, offset, length, compression }` and the range is read and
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
`classifyStoredMesh` inside its own build. Classify, analyze, both path repairs, the path
load, hollowing, hole punching, the organic cut, the island and overhang scans, the three
surfacing modes and slicing name their mesh by id, so concurrent passes each read their own
(`dev/native-mesh-store.md`).

## What a load deliberately drops

Matching the renderer's own loaders, so a cutover does not move geometry:

- **Units.** Neither loader scales by the model `unit=` attribute; geometry is
  in raw file units.
- **Materials and colors.** The renderer strips a mesh's `color` attribute and
  the app tints centrally, so one body is emitted per leaf mesh object — *not*
  one per material `pid` group (three splits a multi-material object into a mesh
  per material, which the app would otherwise import as several bodies).

## Compression and encoding

A DFIM upload or read is sent raw. There is no LZ4 anywhere in the repo. The in-tree codecs
are deflate (`flate2`, `zip`, and VOXL's `zlib` code — see `dev/voxl-format-spec.md`) and
zstd (via `plugins/lumen`).

## Superseded: DFST and DFMX

An earlier single-mesh `DFST` payload carried the STL path, with the preview counts in a
64-byte header. It was replaced by `DFMX`, which carried the same facts plus any number of
zlib-packed DFIM bodies. `DFMX` went in turn when the loaders started keeping their bodies
resident: the facts now ride in the load's JSON answer and the bodies never cross. ADR-0027
keeps the DFST decision as the record of why the preview path exists.

## Related pages

- `dev/tauri-ipc-bridge.md` — the IPC seam and the staging rules
- `dev/native-mesh-store.md` — meshes held under ids instead of the staging buffer
- `dev/formats.md` — the formats the app reads and writes
- `dev/voxl-format-spec.md` — the on-disk binary container and its `zlib` code
