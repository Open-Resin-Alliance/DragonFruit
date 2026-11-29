# Support registry: open findings

Defects and open questions found while converting the support system to derive
from `src/supports/supportTypeRegistry.ts`. **Only live items are here** —
resolved ones are archived outside the repo.

**Status.** `open` is a live defect or an undecided question. `recheck` tests
clean but changes visible behaviour, so it wants a second pair of eyes.
`partly fixed` means the seam landed and call sites remain.

**Record who decided, and on what evidence.** An entry with neither is not a
decision — mark it open.

## Geometry and slicing

| bug | where | status |
| --- | ----- | ------ |
| The proxy layer's shaft fallback is a hardcoded 5mm for trunk, which declares `shaftFallback.stubLengthMm: 10`. The proxy view and the export/slice paths disagree for a trunk with no top joint and no contact | `SupportTypes/Trunk/trunkProxyGeometry.ts`, `segmentEndpoints.ts` | **open** — decide which number is right before changing either side |
| The slice path chains kickstand segment endpoints (each starts where the last ended, ignoring `bottomJoint`); the renderer reads the joints, so screen and slice may disagree | `buildSupportAndRaftWorldTriangles` vs `segmentEndpoints` | **open** — 576 triangles' difference on 3 kickstands. Blocks collapsing the per-type slice blocks |
| `raftThickness` is read in the slice triangle builder and never used | `buildSupportAndRaftWorldTriangles` | **open** — shifting it 1 micron changed no output. Either the raft should affect slice geometry and does not, or the line is dead |
| Kickstand declares `shaftTaper` but registers no knot-diameter rule, so a knot on its tapered terminal segment takes the flat segment diameter where a twig's tracks the taper | `SupportTypes/Kickstand`, `resolveKnotDiameter` | **open** — one `registerKnotDiameterRule` call; needs the taper math and a decision on the 10% joint oversize. Visible geometry change |
| Moving a model also moves knots riding the contact cone of a leaf belonging to a DIFFERENT model, when that leaf hangs off a knot on the moved model's shaft | `state.ts` `transformSupportsForModel` | **open** — pre-existing, confirmed against pre-refactor code. Defensible as "connected geometry moves together"; `transformPseudoShaftKnots.test.ts` pins current behaviour rather than endorsing it |
| The second settling pass in the knot-geometry chain may be dead work: across the suite it fires once and changes nothing, and deleting it leaves every test and golden green | `state.ts` `settleKnotDependentGeometry` | **open** — either it guards a convergence case no fixture reaches, or one pass already settles everything. Removing behaviour on green tests alone is the trap; needs a decision |

## Placement and auto-support

| bug | where | status |
| --- | ----- | ------ |
| **The joint-drag contact solve has no collision sweep.** `moveJoint` takes a `mesh` and runs `calculateSafeOffset`, but its only production caller passes `undefined`, so a dragged joint's cone is positioned by angle alone and can be pushed into the model. The contact-disk path does it correctly | `jointDragController`, `jointUtils` collision branch | **open — pre-existing, on `dev` too.** Not a one-line fix: a joint drag never raycasts the model, so there is no hit to take a mesh from. Needs a deliberate mesh source at drag time |
| Auto-placement's 12mm cavity-bridge cap has never rejected anything: it measures from `contactConeB`, which the stick builder sorts to be the *upper* cone, giving ~0 every time | `autoPlace.ts` cavity bridge | **open** — measuring from the declared `lower` contact would start rejecting long bridges, a real behaviour change |
| **The post-placement fanning loop cannot place a leaf.** `computeRegionCoverage` compares X/Y only, covering a footprint within ~4mm; the fan's reach at the 30° cap is also 4mm, leaving no band. Raising the cap to 45° opens one, but every candidate then lands in `tooFar` or `sameZ` | `autoPlace.ts` fanning pass, `coverage.ts` | **open — measured.** The loop runs and evaluates but never places, so `MAX_FANNING_PASSES` is unobservable. Delete it or widen its reach |
| **Under default settings the gridless merge never promotes a branch.** `branchDepartureAngleDeg` measures the first joint rather than the knot→tip chord, so it reads ~62° where the gate needs ≤27 | `autoPlace.ts` merge block | **open — pinned by `__tests__/mergeBranchPromotion.test.ts`.** A geometry question: measure on the chord, or leave steeply? |
| Four stump auto-placement policy fields have no readers (`minSpacingMm`, `minXyMm`, `minAreaMm2`, `shaftMultiplier`), and `autoPlacementFor`/`typesWithAutoPlacement` have no callers. Comments in `parameterSizing.ts` describe the ×1.25 girth as live; nothing applies it | `supportTypeRegistry.ts`, `parameterSizing.ts` | **open** — a print-quality decision. `minSpacingMm` needs a spacing notion the near-plate pass lacks; `shaftMultiplier` needs `parameterSizing` to consume it |
| A kickstand hosted on a BRANCH is not counted toward its column's stabiliser coverage: the owner map is built from `snapshot.trunks` alone, so the kickstand is skipped and an extra one may be placed | `SupportTypes/Kickstand/kickstandStabiliser.ts` | **open — needs a product call.** Completing the map is NOT the fix: the surrounding group logic is keyed on trunk ids. If the intent changes, attribute a branch-hosted kickstand to the trunk its branch hangs from via `findShaftOwnerOfSegment` |
| Auto-placement picks its collision predicate by type literal; the three take different arguments and answer the same question | `autoPlace.ts`, `checkAttachment` | **open** — wants a registry-side collision descriptor. Deferred: the predicates differ in shape, not just name |
| The twig-vs-stick cutoff is decided in two places — the registry's `placementRule` and an independent recompute — agreeing by duplication rather than construction | `useTrunkPlacement`, `supportTypeRegistry` | **open** — the registry side landed; the caller was never switched over |

## Interaction and UI

| bug | where | status |
| --- | ----- | ------ |
| The elastic-chain branch in the knot drag-end path writes branch segments before the movement gate, so a click on a trunk-hosted knot with branches may commit geometry the user never dragged | `useKnotInteraction` drag end | **open — not investigated.** Nothing exercises it; needs a manual check before deciding where the gate belongs |
| The support inspector debug readout is reported not working; two `useEffect` blocks omit `setSceneHoveredSupportId` from their dependency arrays | `SupportRenderer` hover effects, `sceneHoverStore` | **open — not reproduced.** The alias is stable, so a stale closure is unlikely to be the whole story; check whether the hover store is written but never read |
| **Twig has a sidebar panel that nothing can open.** It declares `offersSidebarPanel` but is not in `EDITABLE_SUPPORT_TYPES`, and the only writers of the active panel are the tab and the editable target | `Settings/sidebarPanels.ts`, `SupportSidebar.tsx` | **open** — either it should be reachable, or the flag is true by mistake |
| **Two layout flags ask about the trunk PANEL where the intent looks like the PAGE.** The support-info tab is shared by trunk, leaf, branch and twig, which render the same field body without either flag | `SupportSidebar.tsx` | **open** — a UI question. Look at a leaf panel at a narrow width; the change is `tabKind === 'supportInfo'` in both places |
| The multi-select delete history entry says `Delete ${n} supports` unconditionally and counts ids *selected* rather than removed | `useSupportInteractionManager` | **open** — cosmetic; the count needs a decision |
| The manager routes support-hover and support-click to leaf and branch placement, but both return no-ops | `useSupportInteractionManager`, `useLeafPlacement`, `useBranchPlacement` | **open** — intentional for branch, unexplained for leaf. Decide whether the routing or the handlers should go |
| `skipDependentGeometry` is declared on an updater and passed `true` by nobody | `updateKnot` | **open** — a drag-time fast path no drag path uses |
| Raft crenulation gap/spacing controls silently no-op unless `wallEnabled` is on | `RaftRenderer` | **open** — UX, gate or disable the controls |
| `TwigRenderer` omits `isInteractable` where the other three pass it | `TwigRenderer` | **open** — harmless while the default is true |
| A twig whose two contact diameters differ should leave the batched pass and render detailed | `SupportRenderer` `buildPlainShaftSet` | **recheck** — needs a deliberate mismatched-diameter case |
| Kickstand joint drags left the gizmo handle at the raw pointer position while the shaft was clamped | `JointGizmo` `applyMoveDelta` | **recheck** — collapsing the arms gave kickstand the same clamp as trunk/branch. A visible change to a drag that shipped this way |
| The `E` hotkey now reaches kickstand in both directions, and a knot hosting a kickstand or brace is reachable where it was not | `useSupportInteractionManager` key handler | **behaviour change, flagged** — derived from declared `hostedBy` edges. Revert to an explicit two-type list if unwanted |

## Settings and plugins

| bug | where | status |
| --- | ----- | ------ |
| **Settings have no type dimension.** `SupportSettings` is keyed by anatomy in one module-level object, so there is one `shaft.diameterMm` for the whole app; the field labelled "Trunk Diameter" writes it and every type reads it | `Settings/state.ts`, `SupportSidebar.tsx` | **partly fixed** — the second registry is gone (panel flags derive from the registry, previews self-register). The settings themselves remain global |
| **The LYS plugin's `HostEntry` union hand-writes the type names**, and a site narrows it into `KickstandHostTypeId`; after a rename the narrowing fails. `plugins/chitubox-import` carries the same shape | `plugins/lys-import/converter/types.ts`, `chitubox-import` | **open — blocked by the submodule boundary.** Neither plugin is broken today; the sites surface only under a rename. Also latent: `HostEntry` has five arms but `supportKind` admits only two |
| `removeExistingBracing` is an auto-bracing setting with no UI, defaulted true, so auto-bracing always replaces its own braces | `autoBracing/settings.ts` | **open** — surface it or drop the field |
| **Importing a `<type>Registration.ts` module directly throws.** `state.ts` runs a load-time completeness check assuming it is the module graph's entry point | `state.ts`, every `<type>Registration.ts` | **open — latent.** The app is safe and the call-time throw covers the real failure, but the modules are unsafe to import directly. Drop the load-time check or make it lazy |

## Lessons (fixed, but they changed how we verify)

Each names a check that looks sufficient and is not. The rule is the point; the
case is the evidence for it.

| rule | evidence |
| --- | --- |
| **A per-type block per type is a list that goes stale silently** — the type nobody wrote a block for is skipped, with no error and no empty result | `isolateImportedSupportPayload` re-identified imports in eight hand-written blocks and had none for stumps. Importing a scene twice gave one stump, not two — the exact collision its own docblock promised to prevent |
| **A primitive reachable by two types is still one record**; a dedicated channel for one of them clones it twice, and the duplicate is invisible on screen | Clipboard capture put a kickstand's root and host knot in `roots`/`knots` AND in two payload fields. Pasting gave 5 roots and 3 knots where 4 and 2 were due, leaking one ownerless root per paste. The test was green because it hand-built the payload and asserted a multiset |
| **A walk that skips a category needs one arm per member**, not one for the member it was written against | All three loops in `transformSupportsForModel` skipped `ownsRoot` types as "transformed above" — true for trunk, false for kickstand, which had no loop. It was transformed after the commit by a pass with its own `notify()`, so one drag notified twice, and a second store subscription and version counter grew downstream to wait on it |
| **A nested wire entry duplicates what the flat collections already hold** — and a writer that fills only the nest leaves consumers blind | A kickstand's entry nested its root and host knot while naming both by id. The LYS plugin and the CLI never filled `roots[]`/`knots[]`, so those primitives existed only inside the wrapper |
| **A comment asserting an invariant is not evidence of it**, and can be what hides the defect | Raft base circles counted every kickstand root twice across four call sites, each under a comment claiming the two inputs were distinct |
| **A store invariant is only true of the entry points that enforce it** | `mergeFromImportFormat` inserted entities without stamping `typeId` while `loadFromImportFormat` stamped every one; a knot's diameter came out `1` instead of `1.1` |
| **A slot filled by self-registration needs a load-time assertion that it was filled** — a module nothing imports never runs, so the slot reads as legitimately empty | Three anatomy previews registered nothing and fell through to the trunk diagram. No test and no golden saw it |
| **A hand-written union of type ids survives a rename with no error**, so a union needs a negative case rather than a green suite | `KickstandHostKind = 'trunk' \| 'branch'` renamed clean. Now derived, with `@ts-expect-error` negatives |
| **A detail renderer's prop name is checked by nothing** when handed under a computed key | Renaming the near-plate type left `StumpRenderer` reading `anchor`: the prop arrived `undefined` and the scene crashed at draw time with 0 tsc errors and a green suite. `supportTypeFolders.test.ts` now asserts the prop matches `singular` |
| **A descriptor's `label` is a second spelling of the type's name** and cannot be derived — English plurals are irregular | `label: 'Anchors'` survived the rename to `stump`; the debug overlay read "Anchors: 1 / 1" with every metric green. A test now asserts each label shares its type's stem |
| **A payload's KEY is a collection name**, so a rename silently drops entities from every scene saved before it | Six meshes and ~1,100 vertices vanished from an export fixture with no error. `importMigrations.ts` rewrites former keys and stamps, declared per descriptor as `renamedFrom` |
| **When a module imports every type's file by path, that list must be GENERATED** | A hand-written import list orphaned one path on a rename; because the scene loads that module, 253 tests never ran, and the failure named a module path rather than the type |
| **A rename harness that does not rename every naming point manufactures errors** | One probe renamed `types.ts` but not the registry, guessed collection plurals as `<type>s` (so `branches`/`leaves` were never renamed), and reported 53, 7, 10, then 0 errors as its edit set was corrected. Print the failing SOURCE LINE, not a count |
| **`npx tsc --noEmit` under-reports when an incremental build exists** — use `-p tsconfig.json`, and treat a suspiciously clean run as unverified | Twice a plain run printed nothing while `-p` reported real errors in the same tree. Neither the suite nor the goldens catch it: they run through `tsx`, not `tsc` |
| **The support goldens are not rename-invariant, and should not be** | They store each entity's `typeId` as a value. "Byte-identical" is a statement about a refactor, not about a rename |
