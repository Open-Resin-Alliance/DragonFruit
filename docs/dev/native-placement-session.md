# Native Placement Session

The auto-support planner's expensive per-candidate loops (`fanLeafToHost`, root
merge, rehost/consolidation passes, resize validation, trunk routing, and the
collision/normal kernels they share) also run inside a persistent Rust session
on desktop. The JS planner remains the source of truth and the fallback: Node,
browsers, and any run without native precomputed geometry execute the JS path
unchanged.

The session owns a native mirror of the JS owned support draft, a spatial tip
index, and per-session geometry caches. JS sends coarse batches (fan placement
jobs, whole-phase repair passes, one root-merge call, trunk route batches) and
applies the returned deltas to its own draft instead of sending built entities
back or issuing one RPC per candidate.

## Public surface (web worker side)

`src/supports/autoSupport/nativePlacementSession.ts` is the worker-side client:

| Symbol | Purpose |
| ------ | ------- |
| `isNativePlacementSessionAvailable` | True when `canUseNativeRpc()` is active and the mesh has a native precompute query context (`getNativeQueryContext()`). |
| `buildDraftSnapshotDto` | Derives the geometry/index fields the native kernels read from a `SupportState`; omits UI-only fields and unrelated entity fields. |
| `createNativePlacementSession` | Creates a session from a snapshot, model id, resolved `PlacementSessionSettings`, grid host ids and starting draft version. |
| `syncNativePlacementDraft` | Sends `draftMutationsSince` ops (or `reset_draft` when the log is unavailable) so the native mirror matches the JS draft. |
| `destroyNativePlacementSession` | Releases the session; safe to call on a missing session. |
| `nativeFanPlaceBatch` | Runs sequential fan placement jobs against the session draft. |
| `nativeFanPlaceOneshotAsync` | Runs one main-thread async `fan_place_oneshot` fan batch without creating a session; used by residual slice closure. |
| `nativeRootMerge` | Runs the root-merge phase and returns `merged`, `mergedTrunkIds`, `refusals` and the draft delta. |
| `nativeRehostLongLeaves` | Rehosts long leaves onto closer hosts in one native pass. |
| `nativeResolveCrossOrphans` | Resolves cross-model orphans against native hosts; returns replacements and unresolved contacts. |
| `nativeConsolidateTrunks` | Consolidates unloaded host trunks into overhang leaves in up to three native passes. |
| `nativeValidateAndCullOrphans` | Validates support contact/host references and returns the orphan list plus culling delta. |
| `nativeCheckHostShaftsBlocked` | Checks a batch of thickened trunk shafts against the model in parallel. |
| `nativeAddStressBraces` | Runs the targeted stress-brace pass, creating brace knots and braces and returning the draft delta. |
| `nativeBuildAutoBracedSnapshot` | Runs the full auto-bracing engine (Voronoi groups, ladder/zigzag patterns, kickstand generation, reconciliation) and returns counts plus the draft delta. |
| `buildNativeTrunk` | Builds a root, trunk segments, contact cone and route from a placement (or runs the native router first), returning the full JS-compatible trunk build result. |
| `buildNativeLeaf` | Builds a leaf contact cone against the native geometry (optionally orbiting a cap anchor toward the parent knot) and returns the JS-shape leaf entity; `buildLeafData` adds the settings hex and falls back to JS when native geometry is unavailable. |
| `tryBuildGridLeafNative` | Evaluates the grid attachment leaf gate natively (knot-below-tip, 2.5 mm span, configured lean cap, native leaf build with cap-anchor orbit, frustum clearance) or reports a clean refusal. |
| `selectGridAttachmentNative` | Walks a host trunk's segments top-down natively, trying leaf and branch grafts with knot collision, length-aware departure gates, floored shaft fallback, and returns the first 45-degree member or steepest fallback decision; grid placement falls back to the JS loop when native geometry is unavailable. |
| `selectGridAttachmentBatchNative` | Runs the same attachment walk over a batch of candidate host trunks in one native request and reports the winning host type/id plus decision; `attachToHost` uses it before falling back to per-host selection. |
| `selectGridNearbyAttachmentBatchNative` | Runs the batch attachment walk over ordered neighbour-node host groups in one native request and reports the winning node key/host type/id plus decision; `findNeighborAttachment` uses it before the per-neighbour fallback. |
| `checkGridTrunkCollisionNative` | Resolves a grid trunk's segment endpoints natively from its root stack/flare and tests all shaft segments against the model; `trunkCollidesWithMesh` uses it before the JS endpoint/collision fallback. |
| `generateContactPerturbationsNative` | Generates bounded disk-covering surface perturbations natively (nearby downward triangles, closest-point ring/azimuth sampling, bridge/contact validity, normal synthesis, tip-conflict checks, score/dedupe/quadrant selection); contact retry fallback to JS when native geometry is unavailable. |
| `clusterUncoveredCellsNative` | Clusters uncovered footprint cells natively via 0.25 mm grid-neighbor BFS with angle-aware Z continuity, min-area/span filtering and centroid/nearest-voxel snapping; coverage gap-fill uses it for large uncovered sets before the JS fallback. |
| `buildNativeBranch` | Resolves branch cone placement (or consumes a precomputed cone placement/tip profile) and builds the branch/joint/segment chain natively; `buildBranchData` adds the settings hex and falls back to JS when native geometry is unavailable. |
| `extractLeafCapAnchorNative` | Extracts a leaf cap anchor from native spherical-cap sampling and the downward-normal guard; grid leaf placement falls back to JS cap extraction when native geometry is unavailable. |
| `computeThinWallProbeNative` | Probes inward from a contact through native BVH raycasts to find thin-wall-safe penetration depth; `computeThinWallMaxSafePenetrationMm` falls back to JS when native geometry is unavailable. |
| `isUnresolvedTipInsideNative` | Tests unresolved tips for burial with native exact signed distance and the minima thin-rim underside ray guard; placement preflight falls back to JS when native geometry is unavailable. |
| `isSupportBlockedContactNative` | Resolves support-blocker hits through native ray/face-index queries over the supplied blocked triangle set; JS support-blocker ray/face checks remain the fallback. |
| `deduplicateCandidatesNative` | Runs candidate deduplication (influence/restack, crowd suppression, bridge checks, floor rays) and returns retained IDs plus field updates. |
| `generateCandidatesNative` | Runs island pruning, overhang/micro snapping, footprint sampling, pair splitting, standoff/trivial-ledge filters, support-blocker culling and priority scoring in the native session; returns candidates and updated claimed micro ids. Footprints travel as little-endian `Float32` base64 and fall back to JS above the synchronous payload guard. |
| `generateGridCandidatesNative` | Runs density-grid candidate sampling for overhang islands (region spacing, compact/shallow adjustments, centerline/lattice + boundary ring, pinned-anchor avoidance, birth-zone contour fill, micro snapping, per-point standoff and blocker checks). Triangle-backed islands sample the mesh surface by upward ray and carry face normals, synthesis regimes and `preResolved`. Perimeter-loop regions use native inset boundary resampling plus rotated/axis-aligned hex infill and Z-graded spacing. World-grid mode falls back to JS. |
| `filterAlreadySupportedNative` | Buckets existing support contacts on the 6 mm XY grid and filters candidates already covered within 3 mm (using native solid-surface bridge checks); falls back to the JS filter when native geometry is unavailable. |
| `resolveNativeSurfaceNormalSingle` / `resolveNativeSurfaceNormalsBatch` | Resolves placement surface normals and leaf-cap anchors in Rust; single queries cover placement cache misses, batches prewarm the worker normal cache via Rayon. |
| `routeNativeTrunksBatch` | Routes a batch of V3 trunks in parallel via Rayon and returns route results for the JS cache; also serves individual `calculateSmartPlacementV3` cache misses when native RPC/precompute is available. |
| `checkTrunkBlockedNative` | Tests grid-snapped trunk or branch segments against the native shaft-clearance kernel (optional clearance override), falling back to JS `isShaftBlocked` when native geometry is unavailable. |
| `checkConeFrustumClearNative` | Tests a contact-cone sweep against the native cone/tip-window clearance kernel; `isContactConeFrustumClearOnMesh` falls back to the JS SDF path when native geometry or precomputed SDF is absent. |
| `checkSurfaceContactValidNative` | Tests whether a contact lies on the surface facing outward using native exact signed distances; `isSurfaceContactValid` falls back to JS SDF when no mesh is supplied. |
| `applyPlacementDelta` | Applies a native delta to the JS owned draft in op order, keeping the JS `PlacedTipSpatialIndex` and `settingsCodeHex` in lockstep. |

The request/response DTOs are concrete interfaces exported from the same module
(`PlacementSessionDraft`, `PlacementSessionFanPlaceJob`,
`PlacementSessionRootMergeOptions`, `PlacementSessionDeltaOp`, and friends).
Requests travel as UTF-8 JSON over the worker's sync native RPC bridge with a
`PLACEMENT_SESSION_RESPONSE_MAX_BYTES` response capacity; a null transport or
non-zero status makes the client return `null` so the caller falls back to JS.

## Planner lifecycle

`computeAutoSupportPlan` in `src/supports/autoSupport/autoPlace.ts` creates the
session lazily on the first native-eligible op. Before calling a native op it
runs `syncNativePlacementDraft`; after a successful result it applies the delta
with `applyPlacementDelta` and mirrors the JS log line. Any transport failure or
null response destroys the session, logs `native placement session failed;
falling back to JS`, and runs the existing JS function for the remainder of the
run. The session is destroyed in the wrapper's `finally` path so registry
entries never leak on success or error. Trunk route prefetch seeds the JS
`nativeTrunkRouteCache` from one `route_trunks_batch` call; the cache is cleared
in the same `finally` path.

Residual slice closure runs on the main thread where the worker's sync RPC
transport is unavailable. Each verification run creates a resident native
session via async `create` and reuses it across closure passes (`reset_draft`
then `fan_place_batch`), destroying it in the verifier's `finally`; if the
resident path fails it falls back to the one-shot async `fan_place_oneshot` IPC
via `nativeFanPlaceOneshotAsync`. Without a native query context or a successful
response, closure falls back to the JS fan path.

## Protocol and native modules

Rust lives in `rust/dragonfruit-auto-support/src/placement_session/`:

| File | Role |
| ---- | ---- |
| `mod.rs` | Session registry (bounded LRU), JSON dispatch, `handle_bytes`, sync/reset lifecycle and delta version tracking. |
| `protocol.rs` | Camel-case request/response/entity DTOs shared with the TS client. Vectors accept `[x, y, z]` or `{x, y, z}` on input and serialize as objects. |
| `draft.rs` | Insertion-ordered `NativeDraft` mirror, sync delta application, attachment counts, host segment spans, fan shaft samples, sibling index and leaf path index. |
| `tip_index.rs` | Port of the JS `PlacedTipSpatialIndex` (spatial hash, conflict rules, supersede/register helpers). |
| `settings.rs` | `SessionSettings`: every numeric/effective JS setting resolved on the JS side. |
| `geometry.rs` | Ported mesh kernels: normal synthesis, surface/blocked contact queries, SDF shaft/cone collision, contact-cone recompute, branch-cone placement, support path crossing, buckling/lean formulas. |
| `fan.rs` | Port of `fanLeafToHost` plus the leaf/branch builders, hosted-branch builder and continuous/nearest candidate collection. |
| `root_merge.rs` | Port of `mergeNearbyTrunkRoots`, including lattice/manual refusals, multi-contact passes, rollback ops and refusal tallies. |
| `phase_ops.rs` | Whole-phase rehost, cross-orphan repair and trunk-consolidation passes, including their delta emission and summaries. |
| `resize_ops.rs` | Port of `validateAndCullOrphans` and `isHostShaftBlocked`, including parallel shaft clearance checks. |
| `trunk_router.rs` | Port of `calculateSmartPlacementV3` and escape-joint routing, exposed as a Rayon-parallel trunk batch. |
| `trunk_builder.rs` | Port of `buildTrunkData` / `buildTrunkDataFromPlacement`: joint-chain normalization, root/segment/socket construction, contact-cone recompute, model-entry validation, and route result assembly. |
| `candidate_ops.rs` | Native candidate kernels: `deduplicateCandidates` spatial/restack/bridge algorithm, `generateCandidates` pruning/micro-snap/sampling and the cantilever standoff measurement. |
| `auto_brace.rs` | Auto-bracing port: support samples, rung anchors, mesh clearance, Voronoi grouping, two-axis pair selection, kickstand generation, ladder/zigzag patterns, post-ladder reconciliation, and the targeted stress-brace pass. |

`handle_bytes` accepts one JSON request object and always returns one JSON
response object:

| `op` | Request fields | Response |
| ---- | -------------- | -------- |
| `create` | `cacheKey`, `modelId`, `settings`, `gridHostIds`, `draft`, `version` | `sessionId`, `version` |
| `destroy` | `sessionId` | `status` |
| `sync` | `sessionId`, `fromVersion`, `toVersion`, `ops` | `version` |
| `reset_draft` | `sessionId`, `draft`, `version` | `version` |
| `fan_place_batch` | `sessionId`, `jobs` | `version`, `results`, `delta` |
| `fan_place_oneshot` | `cacheKey`, `modelId`, `settings`, `gridHostIds`, `draft`, `version`, `jobs`, `stopOnFailure` | `version`, `results`, `delta` |
| `root_merge` | `sessionId`, `options` | `version`, `merged`, `mergedTrunkIds`, `refusals`, `delta` |
| `rehost_long_leaves` | `sessionId`, `options` | `version`, `rehostedCount`, `replacements`, `delta` |
| `resolve_cross_orphans` | `sessionId`, `options` | `version`, `resolved`, `needStandalone`, `delta` |
| `consolidate_trunks` | `sessionId`, `options` | `version`, `converted`, `failed`, `refusals`, `delta` |
| `resolve_normals_batch` | `cacheKey`, `settings`, `queries` | `results` |
| `route_trunks_batch` | `cacheKey`, `requests` | `results` |
| `check_trunk_blocked` | `cacheKey`, `segments` (`start`, `end`, optional `diameter`), `shaftDiameterMm`, optional `clearanceMm` | `status`, `result` (`blocked`) |
| `check_cone_frustum` | `cacheKey`, `start`, `end`, `startRadiusMm`, `endRadiusMm` | `status`, `result` (`clear`) |
| `check_surface_contact` | `cacheKey`, `pos`, `normal` | `status`, `result` (`valid`) |
| `validate_and_cull_orphans` | `sessionId`, `preserveManual`, `modelId`, `dryRun` | `version`, `orphans`, `delta` |
| `check_host_shafts_blocked` | `sessionId`, `trunkIds` | `blockedIds` |
| `add_stress_braces` | `sessionId`, `options` (`requests`, brace diameter/span, allowed models, optional `braceMaxZ`) | `version`, `added`, `skipped`, `changed`, `reasons`, `bracedEntityIds`, `delta` |
| `build_auto_braced_snapshot` | `sessionId`, `settings` (pattern/distance/interval/seed/span/remove), `options` (`modelId`, `grid`, `braceMaxZ`, kickstand root profile) | `version`, `generatedBraceCount`, `removedBraceCount`, `skippedSupportCount`, `changed`, `autoBraceStatus`, `delta` |
| `build_trunk` | `cacheKey`, `request` (tip, profile, route or precomputed placement, overrides, settings code) | `status`, `result` (`root`, `trunk`, `route`, optional `error`/`warning`) |
| `build_leaf` | `cacheKey`, model/tip/knot/cone inputs, resolved default tip settings, optional cap anchor/orbit flag | `status`, `result` (`leaf`) |
| `try_build_grid_leaf` | `cacheKey`, tip/knot inputs, shaft/max-angle and resolved tip defaults, optional cap anchor | `status`, `result` (`leaf` or null) |
| `select_grid_attachment` | `cacheKey`, host entity + root pos, tip pos/normal, model id, branch angle, attach step, occupied flag, optional tip contact diameter, attachment settings (shaft/tip/root/flare/leaf-cap) | `status`, `result` (`decision` with member entity, knot, member kind, or null) |
| `select_grid_attachment_batch` | same shared fields as `select_grid_attachment` plus `hosts` list (hostTypeId, hostId, hostEntity, hostRootPos) | `status`, `result` (`hostTypeId`, `hostId`, `decision` or null) |
| `select_grid_nearby_attachment_batch` | same shared fields plus ordered `groups` (nodeKey + hosts list) | `status`, `result` (`nodeKey`, `hostTypeId`, `hostId`, `decision` or null) |
| `check_grid_trunk_collision` | `cacheKey`, trunk entity, root pos, shaft diameter, root disk/cone heights, base-flare enabled/height | `status`, `result` (`blocked`) |
| `generate_contact_perturbations` | `cacheKey`, origin pos, tip diameter, max candidates/extended/relaxed flags, exclude ids, tip entries snapshot, synthesis options | `status`, `result` (`candidates` with pos/raw/synth normals, regime, offset, score) |
| `cluster_uncovered_cells` | region overhang angle/base Z, uncovered cells, min cluster area, layer height, min cluster span | `status`, `result` (`clusters` with x/y/z) |
| `extract_leaf_cap_anchor` | `cacheKey`, `tipPos`, `normal`, `contactRadiusMm`, `leafRimSlackDeg` | `status`, `result` (`anchor` or null) |
| `compute_thin_wall_probe` | `cacheKey`, `pos`, `normal`, `maxProbeMm` | `status`, `result` (`value` or null) |
| `check_unresolved_tip` | `cacheKey`, `pos`, `isMinima` | `status`, `result` (`inside`) |
| `check_contact_blocked` | `cacheKey`, `pos`, optional `knownFaceIndex`, `blockedTriangleIndices` | `status`, `result` (`blocked`) |
| `build_branch` | `cacheKey`, model/tip/knot/cone inputs, shaft diameter, resolved default tip settings, optional tip profile and precomputed cone placement | `status`, `result` (`branch`, `blocked`) |
| `deduplicate_candidates` | `cacheKey` (optional), `candidates`, `settings` (radius/crowd policy) | `status`, `result` (`retainedIds`, `updates`) |
| `generate_candidates` | `cacheKey`, `islands`, `settings` (resolved placement policy, layer height, micro attractors, claimed micro ids, blocked triangles) | `status`, `result` (`candidates`, `claimedMicroIds`) |
| `generate_grid_candidates` | `cacheKey`, `islands`, `settings` (grid density/spacing/policy, extra loop inset, pinned islands, micro attractors, claimed ids, blockers, normal-synthesis mode/contact radius/dev overrides) | `status`, `result` (`candidates`, `claimedMicroIds`) |
| `filter_supported_candidates` | `cacheKey` (optional), `candidates` (`id`, `tipPos`), `existingTips` | `status`, `result` (`retainedIds`) |

Status codes: `0` ok, `1` missing session or version mismatch, `2` bad request
or unknown op, `3` geometry unavailable (native precompute not installed for the
session cache key). Malformed JSON returns `{"status":2,"error":"..."}`. A
`sync` whose `fromVersion` differs from the session version fails with status
`1`; the client responds with one `reset_draft` retry before falling back.

Delta ops use the JS draft mutation vocabulary: `addEntity`, `replaceEntity`,
`removeEntity`, `addPrimitive`, `replacePrimitive`, `removePrimitive`.
`invalidate` is rejected by `sync`. Native mutations emit ops in the exact JS
mutation order (including add/remove rollback pairs), advance the returned
version by one per op, and stamp `settingsOverride` on leaf/branch adds so JS
can encode the exact `settingsCodeHex` (`applySizingOverridesToSettings`); the
entity JSON itself omits `settingsCodeHex`.

## Tauri bridge

`auto_support_placement_session_raw` in `src-tauri/src/auto_support_native.rs`
accepts a raw body and forwards it to `placement_session::handle_bytes`,
mirroring the coverage and branch-cone raw commands. It is registered in
`src-tauri/src/main.rs` alongside `auto_support_contact_tip_cap_raw`. Worker
calls reach it through the sync RPC bridge; main-thread oneshot closure calls
use `nativeFanPlaceOneshotAsync` over Tauri's async `invoke`.

## Parity fixtures and tests

`scripts/export-placement-session-fixture.ts` runs the JS planner functions on
box-floor/box-wall meshes and writes normalized fixtures to
`rust/dragonfruit-auto-support/tests/fixtures/`. Random UUIDs are replaced by
stable structural labels, coordinates are rounded to nine decimals, and every
emitted delta op is captured from the owned draft's mutation log (including
rollback add/remove pairs). `rust/dragonfruit-auto-support/tests/placement_session_parity.rs`
prepares the same soup through `get_or_prepare`, drives the session over the
JSON protocol, and requires exact outcomes/refusals plus geometry deltas within
`1e-9`. Regenerate fixtures after changing either side:

```powershell
npx tsx --import ./scripts/test-unit/register.mjs scripts/export-placement-session-fixture.ts
cargo test --manifest-path rust/dragonfruit-auto-support/Cargo.toml --test placement_session_parity
```

## Constraints

- **Owned drafts only.** Native deltas are applied through the JS draft
  mutators; never replace the whole `SupportState`.
- **Single model per session.** Sessions are keyed by the native precompute
  query context (`cacheKey`); `gridHostIds` and settings are snapshotted at
  create time.
- **Lockstep indices.** The session's tip index is seeded from the snapshot and
  updated only where the JS code updates its index; `applyPlacementDelta` must
  mirror the same entity add/remove tip registration on the JS side.
- **Fallback is mandatory.** Never make the planner depend on the native bridge
  being present; any failure drops back to the JS planner for the rest of the
  run.
- **Settings resolved in JS.** Rust reads `SessionSettings`; a kernel needing a
  new setting gets the exact JS-resolved value in the DTO rather than a second
  default calculation.

## Related pages

- [Auto-Supports](auto-supports.md)
- [Tauri IPC and Native Bridge](tauri-ipc-bridge.md)
- [Native Mesh Store](native-mesh-store.md)
- [Support System](support-system.md)
