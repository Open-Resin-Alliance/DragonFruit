# Island Detection

## Purpose

The `dragonfruit-islands` crate identifies **unsupported regions** (islands) in 3D printed models. An island is a contiguous group of solid pixels on a layer that has no support from the layer below — these regions will fail to print correctly on resin printers without added supports.

Ported from the TypeScript implementation in `src/volumeAnalysis/IslandScan/` to native Rust for performance. Achieves **7-8x faster island scanning** and **28x faster end-to-end** (including rasterization) compared to single-threaded TypeScript.

## Crate Structure

```text
rust/dragonfruit-islands/
├── Cargo.toml
├── src/
│   ├── lib.rs                — Crate root (module declarations)
│   ├── geometry.rs           — Re-exports from dragonfruit-slicing-engine
│   ├── model.rs              — Core domain types (Value Objects, Entities)
│   ├── rle.rs                — RLE Domain Service (stateless mask algebra)
│   ├── scan.rs               — Per-layer scan Domain Service
│   ├── tracker.rs            — IslandTracker Aggregate Root
│   ├── pipeline.rs           — Application Service (orchestration)
│   ├── rasterize.rs          — Triangle-to-RLE rasterization (scanline fill)
│   └── bin/
│       ├── island_bench.rs   — Synthetic speed benchmark
│       ├── island_diff.rs    — Semantic comparison of TS vs Rust output
│       ├── island_harness.rs — Run pipeline against golden fixtures
│       ├── island_ipc_debug.rs — IPC debugging tool
│       ├── island_scan_cli.rs  — Standalone island scan CLI
│       └── island_stl_bench.rs — Real STL file benchmark
```

### Dependencies

```
dragonfruit-slicing-engine  ← geometry types (Vec3, Triangle, build_triangles)
       ↑
dragonfruit-islands    ← this crate (island detection library + tooling)
       ↑
src-tauri (Tauri app)  ← imports islands directly for IPC command
```

### DDD Building Block Mapping

| Concept | DDD Type | Rust Type |
|---|---|---|
| `RleRun`, `RleMask`, `RleLabels` | Value Object | Immutable-by-convention, `Clone + PartialEq` |
| `RleLabelRun`, `ComponentInfo` | Value Object | Per-component statistics |
| `IslandId` | Value Object (Newtype) | `struct IslandId(u32)` — type-safe ID |
| `Island` | Entity | Has `id: IslandId`, mutable lifecycle |
| `IslandTracker` | Aggregate Root | Owns all Islands, enforces merge invariants |
| `scan_layer()` | Domain Service | Stateless per-layer detection |
| RLE operations | Domain Service | Stateless mask algebra |
| `run_island_scan()` | Application Service | Orchestrates the pipeline |
| `IslandScanJob` | Value Object (Command) | Input parameters |
| `IslandScanResult` | Value Object (Result) | Output data |

## Pipeline

Three-phase pipeline matching the TypeScript `ScanOrchestrator`:

```text
Phase 1: Per-layer scan (parallel via rayon)
  Rasterization is independent per layer and tracking is not, so the streaming
  pipeline rasterizes RASTERIZE_CHUNK_LAYERS layers at a time in parallel, then
  feeds that chunk to the tracker in order. Peak memory stays bounded by the
  chunk rather than the volume, and the labels are bit-identical to the
  sequential loop (`z_bucket_streaming_matches_unbucketed_reference`).
  For each layer:
    supported  = current_mask AND Dilate(prev_mask, buffer)
    candidates = current_mask MINUS supported
    labels     = ConnectedComponents(candidates)

Phase 2: Island tracking (sequential — cross-layer dependency)
  For each layer:
    solid_components = CCL(solid_mask)
    For each solid component:
      Find overlapping island IDs from previous layer
      → 0 overlaps: new island
      → 1 overlap:  continuation (update existing)
      → N overlaps: merge (create placeholder, evaluate after 30 layers)

Phase 3: Volume calculation + filtering
  For each island:
    volume = Σ(per_layer_area × layer_height)
  Filter: remove placeholders, remove islands below min_area threshold
  Reassign placeholder pixels to resolved parent islands
```

### Why Phase 2 is sequential

Each layer's island labels depend on the previous layer's island labels. The tracker maintains state (pending merges, parent chains) that must be updated in order.

### Why RLE is fast

The RLE representation makes algorithm complexity proportional to **object perimeter**, not grid area. For the Lilith wing model (659×804 grid, 3.1% fill), CPU processes ~3K runs per layer vs 530K pixels in a dense grid — a 150x working-set reduction.

## Key Algorithms

### RLE Operations (`rle.rs`)

All operations work directly on sorted run lists, never decoding to dense grids:

- **`rle_encode`** — Binary grid → RLE conversion
- **`rle_intersect_dilated(A, B, buffer)`** — Computes `A AND Dilate(B, buffer)`.
- **`rle_subtract(A, B)`** — Computes `A AND NOT B`. Two-pointer sweep.
- **`rle_label_components(mask, connectivity)`** — Two-pass connected component labeling on RLE data using union-find. Supports 4 and 8 connectivity.

### Island Tracker (`tracker.rs`)

Aggregate Root managing cross-layer island propagation:

- **Overlap detection**: Searches a `±neighborhood` pixel window in the previous layer's island labels.
- **Merge handling**: Creates a placeholder island and records a `PendingMerge`. After 30 layers (evaluation window), the candidate with the highest cumulative overlap becomes the parent.
- **Parent resolution**: Chains of placeholders resolved via iterative traversal with cycle protection.

## Tests

### Unit Tests (15 total)

Run with: `cargo nextest run -p dragonfruit-islands`

**RLE tests** (`rle.rs` — 7 tests):
- `encode_decode_roundtrip`, `encode_decode_labels_roundtrip`
- `subtract_basic`, `intersect_dilated_basic`
- `label_components_4_connectivity`, `label_components_8_connectivity`
- `pixel_count`

**Scan tests** (`scan.rs` — 3 tests):
- `first_layer_all_candidates`, `supported_pixels_removed`, `buffer_expands_support`

**Tracker tests** (`tracker.rs` — 2 tests):
- `single_island_tracked_across_layers`, `two_separate_islands`

**Pipeline tests** (`pipeline.rs` — 3 tests):
- `pipeline_single_cube_no_islands_after_layer_0`, `pipeline_two_separated_cubes`, `pipeline_overhang_creates_new_island`

### Golden File Parity Tests

Validates Rust output against TypeScript golden data across 5 synthetic meshes. Fixtures are **generated** (not checked in):

```bash
# Step 1: Generate golden fixtures from TypeScript (run from repo root)
npx tsx scripts/island-debug-export.ts --synthetic all --output fixtures/island-scan/

# Step 2: Run Rust harness (from rust/dragonfruit-islands/)
for mesh in cube two-cubes t-overhang bridge hollow; do
  cargo run --bin island_harness -- \
    --fixture ../../fixtures/island-scan/$mesh --stage tracker \
    --output ../../fixtures/island-scan/$mesh/rust-output
done

# Step 3: Validate parity
for mesh in cube two-cubes t-overhang bridge hollow; do
  echo "=== $mesh ==="
  cargo run --bin island_diff -- \
    --golden ../../fixtures/island-scan/$mesh \
    --actual ../../fixtures/island-scan/$mesh/rust-output
done
```

### Real STL Benchmark

```bash
# Rust benchmark (from rust/dragonfruit-islands/)
cargo run --release --bin island_stl_bench -- path/to/model.stl

# TypeScript benchmark (from repo root)
npx tsx scripts/island-stl-bench.ts path/to/model.stl

# Synthetic benchmark
cargo run --release --bin island_bench
```

**Results on `lilith-lilith-part1.stl`** (958K triangles, 1345 layers, 951×478 grid, 8.9% fill):

| | TypeScript | Rust (rayon) | Speedup |
|---|---|---|---|
| Rasterization | 68,904 ms | 1,779 ms | **38.7x** |
| Island scan | 1,516 ms | 392 ms | **3.9x** |
| Total | 70,419 ms | 2,170 ms | **32.4x** |
| Islands found | 93 | 93 | **exact match** |

**Results on `lilith-lilith-leftwing.stl`** (406K triangles, 2030 layers, 659×804 grid, 3.1% fill):

| | TypeScript | Rust (rayon) | Speedup |
|---|---|---|---|
| Rasterization | 35,540 ms | 1,051 ms | **33.8x** |
| Island scan | 1,874 ms | 256 ms | **7.3x** |
| Total | 37,415 ms | 1,307 ms | **28.6x** |
| Islands found | 14 | 14 | **exact match** |

## Tooling Binaries

Run from `rust/dragonfruit-islands/`:

| Binary | Purpose | Usage |
|---|---|---|
| `island_harness` | Run pipeline against golden fixtures | `cargo run --bin island_harness -- --fixture <dir> --stage <rle\|scan\|tracker\|full>` |
| `island_diff` | Semantic comparison of TS vs Rust output | `cargo run --bin island_diff -- --golden <dir> --actual <dir>` |
| `island_bench` | Synthetic speed benchmark | `cargo run --release --bin island_bench` |
| `island_stl_bench` | Real STL file benchmark | `cargo run --release --bin island_stl_bench -- <file.stl>` |

## Tauri IPC Integration

The island scan is exposed to the frontend through Tauri commands. All of them
name the model's resident mesh in the native mesh store (`withResidentMesh`, see
`native-mesh-store.md`), which is uploaded as DFIM only when the store has no
current copy, plus `world: { center, matrix, mode }`, the transform that places
it on the plate; no mesh crosses the boundary as a JSON number array.

| Command | Used for | Placement (`world.mode`) |
|---|---|---|
| `run_island_scan_native` | Volume Analysis (RLE volume + per-layer labels) | `translateThenMatrix` (`prepareTransformedGeom`) |
| `scan_islands_staged` | Islands panel | `oneRounding` (`useIslands` `worldPlacement`) |
| `scan_overhangs_staged` | last-resort client detector's overhang pass | `oneRounding` |
| `scan_mesh_minima` | last-resort client detector's minima pass | `oneRounding` |

`scan_islands_staged` runs voxel islands, mesh minima and overhang
classification **concurrently on one welded mesh**, and the topple report comes
from the same overhang pass. Its `triangleIds` index the rendered geometry.

### IPC Flow

```text
Frontend                         Tauri IPC                  Rust Backend
────────                         ─────────                  ────────────
mesh_store_put()         ────►  DFIM body        ──────►  native mesh store
  ◄─ meshId ─────────────────────────────────────────

run_island_scan_native() ────►  { paramsJson,    ──────►  read the mesh by id
                                  meshId, world }         spawn_blocking {
                                                           place it (world)
                                                           build triangles
  ◄─ islandscan://progress ──  window.emit()   ◄──────    rasterize (rayon, chunked)
  ◄─ islandscan://progress ──  window.emit()   ◄──────    run_island_scan_streaming()
  ◄─ NativeIslandScanResult ─  return JSON     ◄──────    serialize
}

scan_islands_staged(...)  ───►  meshId, world,    ──────►  spawn_blocking {
                                  params                   read the mesh by id, place it
                                                           thread A: rasterize + scan (voxel)
                                                           thread B: minima
                                                           thread C: overhang classification
                                                           thread D: topple report
                                                           thread A: surface-snap (after voxel)
                                                         }
  ◄─ island-scan-progress  ──  window.emit()    ◄──────
  ◄─ { voxelIslands, minimaIslands,
       overhangIslands, stability }             ◄──────
```

### The stored-mesh contract

- **Place the rendered triangles.** `world.center` is the geometry's bounding-box
  centre and `world.matrix` the model's `Matrix4.elements`; Rust builds the
  world-space mesh exactly as `transformedIndexedMesh` (`oneRounding`) or
  `BufferGeometry.translate` + `applyMatrix4` (`translateThenMatrix`) would. The
  placed mesh keeps the geometry's triangle order, so an overhang `triangleId` is
  the rendered triangle id and the overlay can copy the exact triangles it is
  shading.
- **The mesh stays resident.** A scan reads the model's resident copy and leaves it
  in the store; a second scan of an unchanged model uploads nothing.
- **The client-side fallback** (`detectVoxelIslands`) still builds the world-space
  mesh in TypeScript, with `transformedIndexedMesh`.
- **Overhang triangle ids are remapped by centroid on ingestion.** A loader
  (LYS in particular) can re-index or reorder the same triangles, leaving the
  raw ids pointing at unrelated faces. `OverhangRegion.triangleCentroids` is
  returned by the scan, and `remapOverhangTriangleIds` maps each centroid through
  the model's centre and pose onto the rendered index/non-index order before
  any region reaches the overlay or placement. If any centroid fails to resolve,
  the region's ids are cleared and a dev `[IslandsPerf]` warning names the geometry,
  so the overlay is hidden rather than drawn on wrong faces.

### Noise Filtering in Minima & Overhangs

- **0D sublevel persistence & signed winding in `mesh_minima.rs`**: `scan_minima_internal` sorts
  vertices by world Z and runs an Elder-Rule Union-Find height filtration to
  assign each local minimum its vertical saddle-to-minimum persistence
  (`LocalMinimum.persistence_mm` / `persistenceMm`) and accumulated sub-saddle
  basin area (`LocalMinimum.basin_area_mm2` / `basinAreaMm2`). Co-Z flat plateaus
  collapse to a single minimum, and shallow dimples (`persistence_mm < k * layer_height_mm`
  and `basin_area_mm2 < 0.25`) are pruned before BVH interior filtering. Signed
  downward ray winding (`exits > entries`) filters minima buried inside closed
  or overlapping kitbash shells regardless of local vertex normal orientation.
- **Self-supporting micro-overhangs, buried shells, thin air gaps & chamfers in `overhang.rs`**:
  `classify_overhangs` discards downward triangles buried inside solid geometry
  (`exits > entries`) or inside enclosed unprintable thin air gaps
  (`is_unreachable_thin_air_gap`: vertical clearance `<= 3 * layer_height`
  clamped to `0.12–0.16 mm`, or `<= 0.35 mm` with all four `35°` escape rays
  occluded within `0.80 mm`), then runs `filter_self_supporting_micro_overhangs`
  to drop degenerate slivers (`projected_area_mm2 < 0.02`), sub-tip overhang
  facets (`projected_area_mm2 < 0.12` and `major_span < 0.6`), and small
  (`< 4.0 mm²`) regions anchored along a lower edge to a rising non-overhang
  wall whenever their horizontal run stays below the angle-ramped self-support
  band (`0.30 mm` at `<= 15°` up to `1.20 mm` at `45°`).
- **Voxel & minima unreachable air-gap pruning (`mesh_minima.rs`)**:
  `scan_minima_internal` and `scan_islands_from_mesh` apply the same
  reachability checks (downward signed winding + `is_unreachable_thin_air_gap`),
  pruning buried overlapping-shell artifacts and thin air-gap slits before
  islands enter the UI or auto-support pipeline.

### Closed-Loop Combined Slice Verification (`verify_supports_slice_islands`)

`verify_supports_slice_islands` (`verify_combined_slice_islands` in
`src-tauri/src/mesh_minima.rs`, registered in `src-tauri/src/main.rs`) accepts
the model's stored world-space indexed mesh id (`modelMeshId`) and an optional
support mesh id, concatenates the support geometry onto the model's `IndexedMesh`
(a copy is built only for the combined scan), and runs `run_island_scan_streaming`
from `max(0, bbox.min.z - 2 * layerHeight)` through `bbox.max.z` with
`min_island_area_mm2 = 0.0001`. Each still-detached island is checked against
the model BVH (`Bvh::nearest_triangle`) to ignore support-only geometry and
passed through `contact_is_reachable`, returning only real reachable model
starts that remain unsupported in the combined slice stack (`VoxelIsland[]`
with `rv*` ids).

`verify_supports_slice_islands_reusable` is the cached variant the auto-support
planner calls: the model's per-layer masks, detached starts and verification
layers stay cached per scan key, and supports arrive as compact primitive
buffers (`supportPrimitivesId`, `supportPrimitivesPatchId`) instead of a
tessellated support mesh. A patch pass rasterizes only the primitive delta and
rescans only the layers the patch touches, narrowing the surviving detached
starts monotonically.

### Files

| File | Purpose |
|---|---|
| `src-tauri/src/main.rs` | `run_island_scan_native` IPC command (uses `dragonfruit_islands::*` directly) |
| `src-tauri/src/mesh_minima.rs` | `scan_islands_staged` (voxel + minima + overhang), `scan_mesh_minima`, and the `verify_supports_slice_islands` checks |
| `src-tauri/src/overhang.rs` | `scan_overhangs_staged` for the client-detector fallback |
| `src/volumeAnalysis/IslandScan/nativeIslandScan.ts` | TS bridge (`runIslandScanNative()`) |
| `src/volumeAnalysis/IslandScan/useIslandManager.ts` | React hook with `useNativeScan` toggle |
| `src/volumeAnalysis/Islands/useIslands.ts` | Islands panel scan; sends the model's resident id and placement and maps the combined result |

## Design Notes

### Frontend: scans run unprompted

`useIslands` (`src/volumeAnalysis/Islands/useIslands.ts`) no longer waits to be asked. It scans a pose once it first appears — import, scene load, model switch — and again after a transform edit settles (scale, rotate, move), debounced by `AUTO_SCAN_SETTLE_MS` (320 ms) so dragging scans only where it stops and a superseded pass discards itself through `scanEpochRef`.

The pass carries `scanKind: 'auto'`; only `scanKind: 'manual'` — the panel's own Scan button — raises the blocking dialog, so an import or a rotate is reported through the panels and never covers the viewport. A background pass also reports no progress at all: the state update per tick would re-render the page for a bar nothing is showing.

It runs on idle (`requestIdleCallback`, 320 ms settle first) and sends the model through `withResidentMesh` to `scan_islands_staged`, never building a triangle soup in the browser; an unchanged resident mesh is reused rather than uploaded again, and the client-side fallback (`transformedIndexedMesh` plus `scan_overhangs_staged`) is reached only when the native scan fails. Results are cached per pose (`scanCache`, keyed by the model, geometry and pose/settings), so returning to a pose costs nothing.


### GPU acceleration — evaluated and rejected

An experimental GPU path (wgpu compute shaders) was prototyped and removed because CPU+RLE is consistently faster:

1. **RLE algorithmic advantage** — CPU processes only occupied runs (~3K per layer), not the full grid (~530K pixels).
2. **Dense readback overhead** — GPU output must be read back as dense grids (400MB–2.8GB across the memory bus).
3. **Low arithmetic intensity** — Dilation requires 25 reads per pixel.
4. **Sequential cross-layer dependency** — prevents full GPU batching.

### Deterministic rasterization

Per-layer mask rasterization delegates to `rasterize_triangles_at_z_nonzero_spans` (deterministic non-zero winding scanline rasterizer in `dragonfruit-slicing-engine`), producing coalesced RLE spans with consistent orientation across runs.

## Dependencies

| Crate | Purpose |
|-------|---------|
| `dragonfruit-slicing-engine` | Geometry types (`Vec3`, `Triangle`, `build_triangles`) and `rasterize_triangles_at_z_nonzero_spans` |
| `serde` | Serialization for island types |
| `rayon` | Parallel rasterization |
| `clap` | CLI argument parsing for tooling binaries |
