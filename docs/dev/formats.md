# Formats

This page is the developer-facing index for DragonFruit format contracts.

## VOXL

VOXL is DragonFruit’s native scene container.

- V1: JSON-based legacy profile — **not read**; only pre-release builds ever wrote it, so a V1 file is refused with an "unsupported version" prompt. See the spec appendix.
- V2/V3: binary chunk container — the header `version` is the compat floor (`2`, or `3` when identical-geometry dedup shares a MESH chunk), not the writer generation. The current writer emits authoring revision 3.4.

Contracts include chunk typing, compression validation, bounds checks, support payload compatibility, model modifier persistence (`meshModifiers`) for re-editable workflows like hollowing, baked mesh classification (`classification`) so a reload does not re-run the model/support classifier, the scene's build plates (`plates`, with stable ids and names), and the printer the scene was written for (`printer`, embedded whole with its materials so a custom profile travels and an import can offer to switch instead of dropping a packed plate into a smaller machine).

See: `dev/voxl-format-spec.md`

## LYS extraction context

LYS scene import relies on binary geometry extraction plus transform/support mapping.

Important extraction points:

- Geometry binary payload includes header + index buffer + vertex buffer.
- Correct payload offsets and topology reconstruction are required for valid mesh output.
- Import pipeline must preserve transform parity and support reconstruction consistency.

See: `dev/lys-mesh-extraction-spec.md`

## STL

STL remains core for mesh input/output and offline export composition.

When exporting with supports/raft enabled, generated geometry should remain aligned with viewport semantics.

## STEP

STEP (ISO 10303-21, AP203/AP214/AP242) is a B-rep format, so the native loader
tessellates it before the mesh pipeline sees it. Two readers run in order in
`io::step` (`rust/dragonfruit-mesh-repair`):

- `stepmesh` first: watertight or an error, one body per placed solid, in
  millimetres whatever the file's units. Most parts exported by a CAD tool take
  this path.
- OpenCASCADE (`occt-wasm`, compiled to WebAssembly and loaded through
  `wasmtime`) when `stepmesh` refuses: assemblies, surface models, and faces
  `stepmesh` cannot lay out. It meshes every face the file has and applies
  assembly placements. The kernel is created once per process (the module
  compiles on the first fallback, several seconds) and its shape arena is
  released after each import.

Both readers take the quality the caller passes (Import Defaults → **STEP
Import Quality**): `fine` is a 0.01 mm chord and 0.1 rad between neighbouring
edges, `standard` 0.02 mm / 0.2 rad, `coarse` (the old fixed value) 0.05 mm /
0.5 rad. Fine is the default. The angle is what decides whether a curved face
reads as round, so it moves with the level. A STEP is never classified: a CAD
file carries no support section. A file neither reader can mesh is an error
naming both reasons. macOS needs the JIT entitlement in
`src-tauri/entitlements.plist`, since Cranelift compiles the module at run time.
The web build has no native side, so `loadStepGeometry` throws there.

See: `reference/file-formats.md`
