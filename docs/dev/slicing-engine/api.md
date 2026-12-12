# API Reference

## Public re-exports

From `rust/dragonfruit-slicing-engine/src/lib.rs`:

- `slice_with_progress_v3`
- `slice_with_progress_v3_to_path`
- `SlicerV3Error`
- `SlicingPerfV3`
- `SliceJobV3`
- `SliceArtifactV3`
- `ProgressCallbackV3`

## Entrypoints

### In-memory output

`slice_with_progress_v3(job, on_progress, cancel_flag)`

Use when the caller needs final container bytes returned directly.

### Path output

`slice_with_progress_v3_to_path(job, output_path, on_progress, cancel_flag)`

Use when writing directly to disk/temp path to avoid extra large byte copies across boundaries.

### Prebuilt triangles

`slice_with_progress_v3_to_path_from_triangles(job, triangles, output_path, on_progress, cancel_flag)`
and `slice_with_progress_v3_to_path_from_projected_triangles(…)` slice a
`Vec<Triangle>` the caller built with `geometry::build_triangles` (or
`geometry::build_triangles_projected`), ignoring the job's `vertices_xyz` and
`triangle_indices`. A caller holding an indexed mesh builds the triangles, drops
the mesh, then slices, so mesh and triangles are never resident together with a
copy in the job.

The `_projected_` variant takes triangles whose pixel fields already hold
`PixelProjection::from_job(job)`; any raster pass with a different projection
(an SSAA raster job, for instance) re-projects them, so the output is identical
either way. `engine::can_preproject_triangles_for_job(job)` says whether that
projection is the one the rasterizer will use, i.e. whether pre-projecting
saves work:

```rust
use dragonfruit_slicing_engine::engine::*;
use dragonfruit_slicing_engine::geometry::*;

// positions: &[[f32; 3]], faces: &[[u32; 3]]
let perf = if can_preproject_triangles_for_job(&job) {
    let proj = PixelProjection::from_job(&job);
    let triangles = build_triangles_projected(positions, faces, &proj);
    slice_with_progress_v3_to_path_from_projected_triangles(&job, triangles, path, None, None)?
} else {
    let triangles = build_triangles(positions, faces);
    slice_with_progress_v3_to_path_from_triangles(&job, triangles, path, None, None)?
};
```

## Core job contract: `SliceJobV3`

Important fields:

- geometry: `vertices_xyz` (`x,y,z` per vertex) and `triangle_indices` (three vertex indices per triangle)
- layering: `layer_height_mm`, `total_layers`
- raster dims: `source_width_px`, `source_height_px`
- logical output dims: `width_px`, `height_px`
- packing mode: `x_packing_mode` (`none`, `rgb8_div3`, `gray3_div2`)
- build volume: `build_width_mm`, `build_depth_mm`
- output selection: `output_format`
- AA controls: `anti_aliasing_level`, `minimum_aa_alpha_percent`, `aa_on_supports`, `aa_preserve_material_boundaries`
- transforms: `mirror_x`, `mirror_y`
- encode hints: `png_compression_strategy`, `container_compression_level`
- metadata passthrough: `metadata_json`
- tanks: `tank_count` (default `1`) and `triangle_tank_index` (default empty)

### Multi-tank jobs

A job with `tank_count > 1` draws one film per tank. `triangle_tank_index` is
aligned with the job's triangles and names the tank each model triangle prints from
(`0` = Tank 1). An empty vector means every triangle is in Tank 1, which is what
a single-material job sends, so the field is additive for existing callers.
`aa_preserve_material_boundaries` defaults to `true` on deserialization and keeps
touching boundaries between materials unaffected by anti-aliasing across 2D Blur,
Coverage/SSAA, and 3DAA while keeping outside edges anti-aliased.

Support geometry — triangles at or after `model_triangle_count`, when that count
is non-zero — always prints from Tank 1 (index `0`) whatever the assignment
says. `tanks::partition_triangles_by_tank` applies that rule and returns one
`TankTriangles` entry per tank, in tank order, keeping triangle order within a
tank. `SliceJobV3::tank_for_triangle(index)` is the per-triangle check.

The intended pipeline is one framebuffer/RLE stream per tank per layer; the
partition is the first step there, and encoders gain the per-tank streams next.

### Physical-width rasterization rule

`effective_render_width_px()` returns `source_width_px`, so rasterization happens at physical sub-pixel width even when output PNG width is logically reduced by packing.

## Result types

### `SliceArtifactV3`

- `bytes: Vec<u8>`
- `perf: SlicingPerfV3`

### `SlicingPerfV3`

Timing counters (ns):

- `total_ns`
- `index_build_ns`
- `render_wall_ns`
- `render_ns`
- `png_encode_ns`
- `archive_encode_ns`
- `layers`

Helpers: `total_s()`, `layers_per_second()`.

## Progress model

`ProgressCallbackV3` receives `SliceProgressUpdateV3 { done, total, phase }`, where phase is one of:

- `Slicing`
- `Encoding`
- `Finalizing`

V3.1 reports progress on worker arrival, then the Tauri bridge throttles UI emits (~8ms) while always emitting first/final/phase-change updates.

## Error model (`SlicerV3Error`)

Primary variants:

- `Cancelled`
- `UnsupportedOutput(String)`
- `InvalidDimensions { .. }`
- `InvalidLayerSettings { .. }`
- `InvalidBuildVolume { .. }`
- `InvalidVertexBuffer(usize)`, `InvalidTriangleBuffer(usize)`, `TriangleIndexOutOfRange { .. }`
- `InvalidModelTriangleCount { .. }`, `InvalidTankAssignment { .. }`
- `Png(String)`
- `Zip(String)`
- `Json(String)`
- `MissingRenderedLayerPayload(String)`

## Format support lookup

Supported extensions are runtime-resolved from encoder registry:

- `encoders::registry::supported_output_formats()`

If no encoder matches `output_format`, engine returns `UnsupportedOutput` with a supported list.

## Validation rules

`validate_job` checks:

- all pixel dimensions > 0
- finite and positive layer/build settings
- `total_layers > 0`

Entry points that read the job's geometry also check `vertices_xyz.len() % 3 == 0`,
`triangle_indices.len() % 3 == 0` and every index below the vertex count. Every
entry point checks `model_triangle_count` against the triangle count and a
non-empty `triangle_tank_index` has one entry per triangle.
