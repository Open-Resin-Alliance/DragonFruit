# Native Placement Session

The auto-support planner's expensive per-candidate loop (`fanLeafToHost`, root
merge, and the collision/normal kernels they share) also runs inside a persistent
Rust session on desktop. The JS planner remains the source of truth and the
fallback: Node, browsers, and any run without native precomputed geometry execute
the JS path unchanged.

The session owns a native mirror of the JS owned support draft, a spatial tip
index, and a per-session branch-cone cache. JS sends coarse batches (fan
placement jobs, one root-merge call) and applies the returned deltas to its own
draft instead of sending built entities back or issuing one RPC per candidate.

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
| `nativeRootMerge` | Runs the root-merge phase and returns `merged`, `mergedTrunkIds`, `refusals` and the draft delta. |
| `applyPlacementDelta` | Applies a native delta to the JS owned draft in op order, keeping the JS `PlacedTipSpatialIndex` and `settingsCodeHex` in lockstep. |

The request/response DTOs are concrete interfaces exported from the same module
(`PlacementSessionDraft`, `PlacementSessionFanPlaceJob`,
`PlacementSessionRootMergeOptions`, `PlacementSessionDeltaOp`, and friends).
Requests travel as UTF-8 JSON over the worker's sync native RPC bridge with a
`PLACEMENT_SESSION_RESPONSE_MAX_BYTES` response capacity; a null transport or
non-zero status makes the client return `null` so the caller falls back to JS.

## Planner lifecycle

`computeAutoSupportPlan` in `src/supports/autoSupport/autoPlace.ts` creates the
session lazily on the first native-eligible op (currently root merge). Before
calling a native op it runs `syncNativePlacementDraft`; after a successful
result it applies the delta with `applyPlacementDelta` and mirrors the JS log
line. Any transport failure or null response destroys the session, logs
`native placement session failed; falling back to JS`, and runs the existing JS
function for the remainder of the run. The session is destroyed in the wrapper's
`finally` path so registry entries never leak on success or error.

Other placement phases stay on their JS implementations until they are moved
behind the same fan-batch/root-merge session operations.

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

`handle_bytes` accepts one JSON request object and always returns one JSON
response object:

| `op` | Request fields | Response |
| ---- | -------------- | -------- |
| `create` | `cacheKey`, `modelId`, `settings`, `gridHostIds`, `draft`, `version` | `sessionId`, `version` |
| `destroy` | `sessionId` | `status` |
| `sync` | `sessionId`, `fromVersion`, `toVersion`, `ops` | `version` |
| `reset_draft` | `sessionId`, `draft`, `version` | `version` |
| `fan_place_batch` | `sessionId`, `jobs` | `version`, `results`, `delta` |
| `root_merge` | `sessionId`, `options` | `version`, `merged`, `mergedTrunkIds`, `refusals`, `delta` |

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
accepts a raw body and forwards it synchronously to
`placement_session::handle_bytes`, mirroring the coverage and branch-cone raw
commands. It is registered in `src-tauri/src/main.rs` alongside
`auto_support_contact_tip_cap_raw`.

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
