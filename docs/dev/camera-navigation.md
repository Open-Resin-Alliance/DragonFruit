# Camera Navigation

How the scene camera is driven, and the one invariant that keeps the
orthographic projection working.

## Projections

DragonFruit renders with either a `PerspectiveCamera` or an
`OrthographicCamera`, switched by `CameraProjectionController` in
`src/components/scene/SceneCanvas/SceneCanvasCameraControllers.tsx` (toggle is
the projection hotkey; the mode persists via
`src/components/settings/cameraProjectionPreferences.ts`). Orbit is handled by
`OrbitControls` from `@react-three/drei`.

`docs/adr/0032-camera-fov-projection-switching.md` records the FOV rules that
still hold: the perspective FOV is user-configurable, orthographic framing uses
the fixed `DEFAULT_FOV_DEG` so the slider never changes ortho scale, and
ortho-to-perspective solves camera distance rather than FOV.

## The derived-frustum invariant

An orthographic projection matrix does not depend on camera position, so
translating an ortho camera along its view axis does **not** change apparent
size — only the frustum extents do. The old implementation treated `camera.zoom`
as the navigation state and converted it to and from distance in every framing
path, which is where the cursor-zoom displacement, drag stalls, and runaway
SpaceMouse zoom came from.

The camera still *moves* through space, and what it has dollied past stays
drawn: the depth range is symmetric about the camera and deeply negative
(`ORTHO_NEAR`). That is not a leftover. Because the camera's distance **is** the
zoom, a near plane in front of it cannot work at a wide FOV: at FOV 70 with a
model 60 mm from the orbit target, the camera is already at the model's surface
while the view still shows ~84% of it, so a near plane there starts slicing the
model long before the view looks zoomed in. Symmetric depth is the only range
that keeps the whole scene drawn at every FOV.

The price is that the renderer and a stock raycast disagree by construction: a
pick ray starts at the camera plane and walks forward, so geometry the camera has
moved past is drawn but unreachable under the cursor, and support placement stops
working exactly where the user zoomed in to work. `src/components/scene/camera/pickRay.ts`
pays it: `setPickRayFromCamera` starts a ray at the near plane instead, so a pick
covers the same volume as the render. Every surface-aimed ray goes through it,
and R3F's shared event raycaster is patched to match (`OrthoPickRayAlignment`),
because that is how model hover, support clicks and placement hover resolve.

The camera system has a single ortho scale source: the dolly radius.

```
halfHeight = tan(fov / 2) * radius
radius     = |camera.position - controls.target|
camera.zoom = 1
```

`fov` is the app's live FOV setting, the same value perspective uses;
`ORTHO_REFERENCE_FOV_DEG` is only the fallback when a caller does not pass one.
Both projections therefore share one FOV, so **switching projection is the
identity** — same position, same apparent size, no compensation. (ADR-0032
previously kept ortho on a fixed default FOV; that is superseded here.)

`src/components/scene/camera/orthoDolly.ts` owns this. `syncOrthoFrustum`
derives the frustum from the current position, `applyOrthoFrustum` writes it for
an explicit radius (used by the SpaceMouse controllers), and
`dollyOrthoToCursor` performs a cursor-anchored dolly.

`OrthoFrustumSync` (same file as `CameraProjectionController`) keeps the frustum
in sync: it listens to OrbitControls' `change` event, re-derives on resize, and
runs once per frame as a safety net for programmatic moves that skip
`controls.update()`.

### Rules for camera code

- **Never set `camera.zoom` on the scene ortho camera.** Move `camera.position`
  and `controls.target`; the frustum follows. `zoom` is pinned to 1 by
  `syncOrthoFrustum`.
- **Framing is projection-agnostic.** A controller that lerps position and
  target to a fit distance frames correctly in both modes. `CameraIntroController`,
  `CameraHomeResetController`, `CameraFocusHotkeyController`,
  `CameraModeEntryFramingController`, and
  `src/volumeAnalysis/Islands/cameraFocusHelper.ts` all rely on this — they no
  longer touch zoom.
- **Real dolly lives in `SceneCanvas`.** In ortho, OrbitControls' zoom is
  disabled (`enableZoom={cameraProjectionMode === 'perspective'}`) and the
  `onTrackpadWheel` handler calls `dollyOrthoToCursor`. Perspective keeps
  OrbitControls' native dolly and `zoomToCursor`. Because the ortho path bypasses
  OrbitControls, it checks `controls.enabled` itself: a disabled OrbitControls is
  how every other owner of the camera announces itself (a live SpaceMouse
  gesture, the Home / focus / mode-framing animations), and the wheel must not
  dolly against them — otherwise it fights the SpaceMouse over the same radius.
- **The cursor dolly slides the camera sideways, never along the view axis.** In
  `dollyOrthoToCursor` the anchoring correction is computed in the camera's own
  basis (`anchorInView - ndc * halfExtent`) and applied on the right/up axes. It
  must not be built from two unprojected cursor points: taken before and after
  the move they sit on different camera planes, so their difference contains the
  dolly's own axial travel. Applying that as a translation cancels the dolly and
  hands the whole displacement to the returned target, which walks the orbit
  pivot a full dolly distance off whatever the user was orbiting, on every wheel
  step. The camera staying put and the pivot running forward is the symptom; a
  centred cursor must leave the pivot exactly where it is.
- **Ortho near/far stay symmetric about the camera.** `near = -far =
  -(radius + sceneRadius + ORTHO_DEPTH_MARGIN)`, so geometry behind the camera is
  still drawn; `ORTHO_NEAR`/`ORTHO_FAR` are the fallback when the scene radius is
  unknown. Do not move the near in front of the camera to make picking simpler: at
  a wide FOV the camera sits at the model's surface while the view is still
  zoomed out, so it would slice the model. Picking is handled on top of it
  instead, by `pickRay.ts`.
- **Every surface-aimed ray goes through `setPickRayFromCamera`.** It is
  `Raycaster.setFromCamera` plus the jump back to the near plane, which is what
  lets a ray reach what the camera has dollied past. A plain
  `raycaster.setFromCamera` is correct only for cameras that clip in front of
  themselves, and it fails silently: the cursor simply stops hitting anything on
  that surface. R3F's own event raycaster is patched for the same reason, so
  do not assume R3F's `e.point`/`e.ray` are uncorrected.
- **The radius reference is `controls.target`, never navlib's pivot.** The pivot a
  SpaceMouse gesture orbits is a different point (the active model's centre), and
  it is not where the frustum's scale comes from. Seeding the dolly radius from it
  re-scales the view on the first frame of a gesture — most visibly right after a
  Home reset, which puts the orbit target back on the home target and so maximises
  the difference. Deltas stay pivot-relative; the absolute seed does not.

## Trackpad gestures

A two-finger drag does not go through OrbitControls. `SceneCanvas`'s capture-phase
`wheel` listener resolves it to a `pan` or `orbit` (per the trackpad settings,
with the alternate modifier flipping between them), and the math for both lives
in `src/components/scene/camera/trackpadGesturePose.ts` — the module that used to
be inline in `SceneCanvas.applyTrackpadGesture`.

**The gesture never writes to the camera.** Each wheel event is folded into a
`TrackpadGesturePose` — the pose the gesture is *asking* for — and
`TrackpadGesturePoseApplier` (rendered inside the `<Canvas>`, beside
`HorizonLock`) eases `camera.position` and `controls.target` onto it once per
frame:

```
alpha = 1 - exp(-deltaMs / tau)      // tau from the camera-feel preset
```

`tau` is 0 for the `raw` preset (the pose is applied the frame it is read) and
40–70 ms otherwise, mirroring the damping OrbitControls already applies to a
mouse drag so both input devices land on the same feel. This is the fix for
trackpad motion arriving as one discrete step per wheel event while a mouse drag
glided: macOS hands over integral, frame-cadence deltas, so a 1:1 mapping of
delta → camera offset is visibly steppier than the damped mouse. Measured, in
the real app, a three-event pan moves the camera over 23 frames at
`precise` against 3 frames at `raw`, with the same total displacement.

Things worth knowing before touching it:

- **Never move the camera inside the wheel handler again.** The pose exists so
  that the applier is the only writer; a second writer reintroduces the stepping
  and races the applier for the same frame.
- **The pose's lifetime is `TRACKPAD_POSE_RELEASE_MS` of wheel silence, not the
  orbit interaction.** `handleOrbitStart` / `handleOrbitEnd` describe which
  subsystem owns *picking*, and they can fire in the middle of a gesture — the
  wheel-listener effect re-runs whenever one of the callbacks it closes over
  gets a new identity, which the first wheel event itself causes (it calls
  `onCameraChange`, that updates page state, and the changed callbacks rebuild
  the effect). Ending the gesture in that effect's cleanup killed the
  interaction on every event; the camera survived only because it was moved
  synchronously in the handler. The pose is therefore keyed on the wheel stream:
  the applier drops it once the events stop, and the seeding path re-seeds a
  fresh one if the last event is older than the same window.
- **Anything that is not a trackpad gesture takes the camera outright.**
  `handleOrbitStart` drops the pose when `trackpadGestureActionRef` is null (a
  mouse drag, OrbitControls' own wheel start), and the applier drops it when
  `controls.enabled === false` (a SpaceMouse gesture, the Home / focus /
  mode-framing animations), so nothing drags the camera back mid-drag.
- **Orientation can come from the pose.** A pan translates `position` and
  `target` by the same vector, so `lookAt` on the interpolated target reproduces
  the orbit basis exactly; an orbit recomputes `pose.quaternion` from its own
  basis. The applier always orients, which is what keeps a rolled SpaceMouse
  view re-levelled by `HorizonLock` from drifting back.
- **Seeding happens after `picking-orbit-start`**, because `HorizonLock`
  re-levels `camera.up` on that event and the pose must inherit the levelled
  up-vector rather than a SpaceMouse roll.

See `src/components/scene/camera/__tests__/trackpadGesturePose.test.ts` for the
radius, polar-clamp, screen-scale and blend properties, replayed over the
recorded captures in `src/components/scene/__tests__/wheelCaptures.fixture.ts`.

## Wheel zoom

The wheel used to dolly on the spot: OrbitControls applied its scale inside
`update()` for perspective, and `dollyOrthoToCursor` ran directly inside the
wheel handler for orthographic. Both are one discrete step per event, so a mouse
wheel — whole-number deltas — read as a jump while a damped drag glided.

The wheel now folds into the same kind of pose the trackpad gesture uses
(`src/components/scene/camera/wheelZoomPose.ts`) and `WheelZoomPoseApplier` eases
the camera onto it once per frame with the shared camera-feel time constant
(`cameraPoseTauMs`: 0 for `raw`, 40–70 ms otherwise). Cursor anchoring is kept in
both projections: perspective reproduces OrbitControls' `zoomToCursor` step (the
camera slides down the pointer ray) and orthographic reuses `dollyOrthoToCursor`
against a scratch camera posed like the pose.

Things worth knowing before touching it:

- **Never move the camera inside the wheel handler.** The capture-phase handler
  in `SceneCanvas.onTrackpadWheel` raises `picking-zoom-start` / `-change` itself
  and stops propagation, because it now owns the wheel for both projections —
  OrbitControls must not also dolly. (Its `enableZoom` stays on for touch
  pinch, which arrives as pointer events, not wheel.)
- **Each event does its maths against the pose, not the live camera.** The camera
  lags by design; computing the next step from it would shrink every step taken
  while the camera was catching up.
- **The applier snaps to the pose when it releases.** A translation residual
  after `WHEEL_ZOOM_POSE_RELEASE_MS` is sub-pixel, which is why the trackpad pose
  can simply be dropped; a zoom residual is a visible change of scale, so the
  last pose is applied in full before it is cleared.
- **Orthographic re-derives the frustum in the applier.** The zoom *is* the
  radius, so leaving it to `OrthoFrustumSync` would scale the view a frame behind
  the eased position.
- The wheel-zoom interaction (picking suspension) outlives the last event by
  `max(120 ms, 3 × tau)`, since the camera is still moving after the wheel stops.

`src/components/scene/camera/__tests__/wheelZoomPose.test.ts` pins the radius
scaling, the cursor anchoring in both projections, step composition, and the
OrbitControls-derived radius scale.

## Orbit pivot

Camera → Orbit pivot chooses what a rotate turns around: the view centre
(default) or the point under the cursor. This is the CAD-style pivot (Navisworks'
steering-wheel Orbit: "the model rotates around a pivot point while the view
remains fixed", pivot picked on the surface; Blender's turntable orbit with pivot
modes is the same shape).

**There is one camera controller and one projection of it, in both modes.**
Cursor mode is a setting on the ordinary `OrbitControls`, not a second camera
system: `PivotOrbitControls` (`src/components/scene/camera/orbitControlsPivot.ts`)
is a subclass of three's `OrbitControls` with a single addition — `anchorNdc`, the
pixel its `target` must project onto — and `PivotOrbitControls.tsx` is the R3F
binding (`makeDefault`, the store handshake, `start`/`change`/`end`). Everything
else is upstream: damping, speeds, pan, dolly, touch, the feel presets and the
`enabled`-means-someone-else-has-the-camera contract. `CursorOrbitPivot.tsx` is
the whole of the mode's own code: on a rotate press it resolves the pivot and
sets `target` plus `anchorNdc` to the press point's own pixel.

- **`anchoredAim.ts` solves the aim instead of iterating it.** Upstream aims at
  `target` on every `update()`, which can only put it in the middle of the screen
  — so an off-centre orbit centre slides away as the camera pitches. The solve
  carries the direction to the pivot onto the direction the anchor requires, and
  picks the roll (two closed-form roots) that levels the horizon. Iterating that
  aim instead oscillates as the view approaches the poles. `__tests__/anchoredAim`
  pins: a pivot already on its pixel reproduces the pose, the pixel survives the
  whole orbit, the horizon stays level, and the along-up degenerate case is
  refused.
- **Every scripted framing drops the cursor pivot.** The intro, Home, the mode
  entry framing and the focus hotkey drive `target` themselves and call
  `controls.update()` per frame; a cursor anchor would re-aim each of those frames
  to keep its old pixel, so the view would swing to the cursor instead of the
  model. All four call `clearCursorPivotAnchor` before they start. F resolves to
  the *active* model's bounding sphere — the pointer's hover is not consulted while
  there is an active model.
- **The SpaceMouse handoff drops the cursor pivot.** Both SpaceMouse controllers
  disable OrbitControls for the gesture and, on release, copy their own pivot into
  `controls.target` and re-enable — all in one tick, before any frame could notice
  the change. A cursor anchor left over from before the gesture then re-aimed the
  camera to put that new target back under the old pixel: the jump on release.
  Every handoff now calls `clearCursorPivotAnchor`, so the camera resumes on the
  SpaceMouse's pivot, which is the pose the gesture ended on.
- **While another owner has the controls, the anchor follows the target.**
  `CursorOrbitPivot` re-anchors on wherever the target projects if it moved while
  the controls were disabled (Home, a mode framing). That is the same no-op
  invariant as a pick — see `anchoredAim`'s "a pivot already on its pixel
  reproduces the pose". Panning never enters that path: it is this control's own
  target sliding, and the anchor travels with it.
- **The anchor is the pivot's own pixel, not the pointer's.** Both are the same
  place for a surface hit, but off the model the pivot is the model centre or the
  plate, which sit somewhere else on screen: anchoring those to the pointer would
  swing the view to bring them under the cursor. The press projects the resolved
  pivot and anchors there instead.
- **The pick moves nothing.** `anchorNdc` is seeded from the pixel the pivot
  already occupies, so the solve reproduces the current pose for the new target —
  no re-aim, no rescale, no jump on press. From there the pivot keeps that pixel
  through elevation, pan and zoom because the anchor is the orbit's invariant, not
  a pose difference computed per frame.
- **`anchorNdc` at (0, 0) is exactly upstream.** View-centre mode leaves it at the
  origin and the subclass returns straight after `super.update()`, so the default
  mode is stock OrbitControls behaviour.
- **The pivot is the nearest visible model surface under the pointer**; off any
  model it is the selected model's bounding-box centre, and with nothing selected
  the build plate (z = 0) clamped to the plate footprint
  (`src/components/scene/camera/orbitPivot.ts`). It is resolved on the press —
  beginning an orbit puts the models' CPU raycasting to sleep, so resolving on
  the orbit's start event found nothing.
- **A cursor pivot holds the orbit off the poles.** The level-horizon solve is
  exact everywhere except within a few degrees of vertical: there the world up is
  perpendicular to the screen up, so the sign of "which way is up" is decided by
  numerical noise and the frame flips as the orbit circles the pole. The control
  tightens `minPolarAngle`/`maxPolarAngle` to 0.2 rad while an anchor is set
  (restoring the app's own limits when it is not), so the orbit stops just short
  and the frame stays stable. `__tests__/anchoredAim` pins the uprightness outside
  that band.
- **The pose appliers run before the controls, not after.** `WheelZoomPoseApplier` and `TrackpadGesturePoseApplier` write the camera pose *and* orient it at the orbit target — the stock aim, which puts the target in the middle of the screen. `PivotOrbitControls` runs at frame priority -1 and has the last word on the orientation, so both appliers run at -2: without that ordering a cursor pivot is centred for the duration of every eased gesture and snaps back afterwards.
- **The wheel dollies straight in while a pivot is anchored.** OrbitControls'
  `zoomToCursor`, and the app's wheel pose that reproduces it, slide the camera
  down the pointer ray — which drags the orbit *target* toward the pointer, and
  the target is the picked pivot here. `applyWheelZoomToPose` takes
  `zoomToCursor: false` in that case: the camera slides along its own view axis,
  so the pivot stays where it was picked while the scale changes.
- **Orthographic picks slide the camera along its view axis.** In ortho the zoom
  *is* the camera→target distance (`orthoDolly.ts`), so adopting a pivot at a
  different depth would rescale the view. A parallel projection ignores where the
  camera sits along its own axis, so the pick moves the camera there until the
  dolly distance is restored: the pivot stays on the surface point that was
  clicked, and neither the image nor the frustum changes.
- **Framing by the app drops the anchor.** Home, the intro, focus and a plate
  switch set the target themselves; a target that is not the one this mode picked
  means a centred framing, so the anchor resets to the origin. Panning keeps it —
  that is the same target sliding, and the anchor is meant to slide with it.
- Known limits of the mode: mouse only (a touch has no cursor).

## SpaceMouse

Both SpaceMouse controllers (`NativeSpaceMouseController`,
`SpaceMouseController`) now dolly the camera and set the ortho frustum directly
from the radius via `applyOrthoFrustum` — no `zoom` conversion. The native path
integrates navlib's own per-frame axial delta onto the current radius (its
absolute axial distance is offset by the pivot it orbits, which need not be the
look target, so using it directly would jump at gesture start). The seed that
integration starts from is the frustum's own reference — the camera→orbit target
distance — so the first frame of a gesture keeps the scale the user is looking at.
The Gamepad-API path does the same with its own dolly (`orthoRadiusRef` in
`SpaceMouseController`): it seeds the radius from `controls.target` when it takes
over and changes it only by the axial dolly. Its look target is the orbit
framing, often at another depth, so deriving the radius from it instead re-scaled
the view at the start of every gesture — a visible "zoom click", repeated each
time deadzone jitter handed the camera back and took it again.
It also reports the end of navigation (`onNavigationActiveChange(false)`) only
at hand-back, after re-seating `controls.target`: `OrthoFrustumSync` resumes on
that report, and resuming during the idle frames before hand-back derived the
frustum from the stale target — a zoom bump at the end of a gesture, largest
after a sideways pan.
That re-seated target sits on the view axis, not at the picked pivot, so in ortho
the mouse orbits around that axis point after a SpaceMouse gesture; the
perspective path hands back its own look target instead.

The native path also **reports a perspective view to navlib while the camera is
orthographic** (`FORCE_PERSPECTIVE_IN_ORTHO`, plus a synthetic `view.focusDistance`
sized so navlib's perspective half-height equals the ortho view's). That is
deliberate: navlib's Camera / Target-Camera / Fly / Walk modes are
perspective-only, and reporting the truth left the driver producing no motion for
them at all. The price is the conversion around it — navlib's "zoom" is an eye
dolly that means nothing in ortho, its view commands are sized for a perspective
projection, and its pan scale follows the focus distance we report. Those are
maintained costs, not leftovers. `view.perspective = false` restores the native
extents-based ortho path (`applyNavlibOrthoExtents`) if the trade is ever
revisited.

`OrthoFrustumSync` is suspended while a SpaceMouse owns the camera
(`spaceMouseNavigationActive`); on hand-back the controller re-seats
`controls.target` along the view axis at the current radius, so the resumed sync
derives the same frustum with no pop.

SpaceMouse navigation keeps GPU picking live — unlike mouse orbit/pan/zoom, the
pointer is free during a SpaceMouse gesture, so hover should keep following the
camera. It therefore does **not** fire the `picking-pan-*` events (those pause
the picker and disable mesh raycast). Instead it fires
`spacemouse-navigation-start` / `-change` / `-end`, which only `useSceneAutosave`
listens to so saving still defers until the camera settles.

navlib can roll the view. Free orbit is only for the SpaceMouse: the roll is
kept after release so a tilted view can be inspected, and the horizon is
re-locked the moment the regular mouse starts driving the camera. That is
`HorizonLock` (in `SceneCanvasCameraControllers.tsx`): it snaps `camera.up` back
to world Z-up on the `picking-orbit-start` / `picking-pan-start` /
`picking-zoom-start` events. Those fire for every mouse and trackpad path —
including the custom trackpad gesture, which never emits OrbitControls' `start`
— and are not fired by SpaceMouse navigation, so it never fights navlib
mid-gesture. A React drag counter would miss prepare/transform mode, where the
interaction state is deliberately not tracked.

The native controller applies navlib's affine while `out.motion` is true (plus
the final frame) and for a **view command that arrives without motion** — a
fit/preset, which moves the eye a long way. Plain idle output is an echo of the
pose we reported, and applying it re-asserts navlib's up-vector, which would
leave the regular mouse orbiting a rolled horizon from app start with no pending
re-level.

A view command can arrive **without `motion`** (a Fit is not a drag). The Rust
bridge owns the pose shadow, and while idle it used to overwrite navlib's write
with JS's pushed pose before JS ever saw it — so such a command did nothing. JS
now sends back the `seq` / `extentsSeq` it has applied (`lastAppliedSeq`,
`lastAppliedExtentsSeq`); the bridge only lets JS overwrite once it has consumed
navlib's latest write. An extents write is handled as a pan/zoom by
`applyNavlibOrthoExtents` (box height → dolly radius, box centre → pan).

View commands need their scale handling too (`resolveOrthoNavRadius`): navlib
chooses their eye distance for a *perspective* projection, and under the derived
ortho frustum that distance *is* the scale — which is why a preset landed far too
close. Any frame that rotates past `ORTHO_VIEW_TURN_RAD` keeps the user's zoom
(presets reorient; an orbit never changes distance), and `isOrthoFitFrame` flags
a rotationless distance jump as a Fit. A Fit also keeps the scale, and the
controller fires a `camera-fit-request` window event;
`CameraFocusHotkeyController` runs the same focus the F key does, which frames
the model properly instead of trusting navlib's fit distance. Interactive dollies
still integrate navlib's axial delta as a real dolly.

Because hover keeps updating, the **support trunk router must not run per
frame** — it would pathfind continuously as the camera moves. `SceneCanvas` sets
`setSupportNavigationActive` (see
`src/supports/interaction/navigationActiveStore.ts`) while navigating;
`useTrunkPlacement`'s hover handler returns early on it, freezing the preview.
It re-routes once navigation stops. Mouse navigation needs no such gate because
its picking is paused, so no new hover arrives.

### Session lifetime

The navlib session belongs to the app, not to a render branch:
`useNativeSpaceMouseLifecycle` (`src/components/scene/camera/`) is called at the
app root beside `useSupportHistoryHandlers`, and it starts/stops the session with
the SpaceMouse *setting*. Both controllers render under
`cameraInteractionCycleEnabled` — false for the intro and for every Home reset —
so a lifecycle bound to their mount tore the session down and created a fresh
navlib client on each of those, resetting the driver's state and restarting the
pose handshake. The bridge is a process-wide singleton; nothing that comes and
goes with an animation may own it.

### Focus gating

SpaceMouse input is ignored unless DragonFruit's window is the OS-active window —
for as long as another application is in front, not merely while the window is
hidden. Both paths gate on the same fact, and they must agree:

- `src/components/scene/camera/windowFocus.ts` is the frontend's source
  (`getWindowFocused`), fed by Tauri's `onFocusChanged` — the OS window event —
  with the webview's own focus/blur as the fallback outside the shell. Both
  controllers retain it while mounted and return early on it in their frame loop.
- The native bridge tells navlib the same thing: `spacemouse::track_window_focus`
  forwards `WindowEvent::Focused` to `nav::set_focus`, which writes navlib's
  `active` / `focus` properties. Those are how the driver decides which
  application the puck drives at all, so claiming them unconditionally — as the
  session used to at `start` — leaves a backgrounded DragonFruit receiving motion
  it then has to ignore.

A gap in the pose handshake follows from both of the above, because navlib keeps
writing poses while nobody consumes them (while unfocused we stop syncing, and
while a controller is unmounted for an animation there is no frame loop at all).
`nav::set_focus` clears `motion` and re-claims the camera on return (`claim_pose`,
the same mechanism a fresh session uses); the controller sets `discardNextOutRef`
at mount and whenever the window regains focus, and the **first output received
after that is recorded as consumed without being applied**. Applying it would
replay the accumulated pose as a jump — and, because the ownership handshake keys
off the last applied `seq`, leaving it unconsumed would stall the handshake so JS
could never re-assert its own camera while navlib is idle.

### Linux: spacenavd

navlib exists only on Windows and macOS, so on Linux `spacemouse_native_start`
refuses and the Gamepad-API `SpaceMouseController` drives the camera. The
webview's Gamepad API rarely sees the puck there, though: spacenavd grabs the
device by default, and the Flatpak has no `/dev/input`. So the host reads
spacenavd itself:

- `src-tauri/src/spacemouse/spnav.rs` is a client for spacenavd's UNIX socket
  (`/run/spnav.sock`; 32-byte packets of eight native-endian `i32`s). It
  switches the connection to protocol v1 (spacenavd 1.0+) and subscribes to the
  **raw** axis and button events only. The processed motion events carry the
  user's `spnavrc` (axis swaps, inversions, sensitivity), which is tuned for
  other applications and would scramble the axes here; DragonFruit's own
  per-axis settings are the tuning surface, as on Windows and macOS. Raw axes
  are still in spacenavd's device-normalised Y-up frame, so `HID_FROM_SPNAV`
  maps them back to the HID order a browser pad reports. spacenavd rescales
  every absolute axis to ±500, so dividing by 500 yields the same ±1 values the
  Gamepad API reports, and the controller's tuning defaults and deadzone hold.
  The client runs on its own thread, reconnects every 2 s, emits once per HID
  report rather than once per axis, and zeroes the axes when the connection
  drops so a held axis cannot keep driving. A daemon older than 1.0 is logged
  and left alone.
- The `spacemouse_spnav_start` command starts that thread (idempotent) and
  returns the current `SpnavState` (`connected`, `axes`, `buttons`); every
  change after that is emitted as a `spacemouse://spnav` event with the same
  shape. On Windows and macOS the command returns an error.
- `src/components/scene/camera/spnavSpaceMouse.ts` turns that state into a
  synthetic `Gamepad` (`getSpnavGamepad`, id `SPNAV_DEVICE_ID`), started lazily
  on first call. `getCandidateGamepads` lists it ahead of the browser's pads, so
  the controller, the device list in Settings → 3D Mouse and the block list all
  treat it like any other detected 3D mouse. Listing it first also means that
  when spacenavd runs with `grab = false` and the browser sees the same puck,
  only the spacenavd copy drives the camera.

Focus gating is the frontend's alone here: spacenavd keeps sending motion to a
backgrounded DragonFruit, and the controller drops it through
`getWindowFocused` as it does for any Gamepad-API pad.

## Tests

`src/components/scene/camera/__tests__/spnavSpaceMouse.test.ts` covers the
synthetic pad; `spnav.rs` unit-tests the axis mapping and packet handling.
The mapping was also checked against a SpaceNavigator's evdev axes, with a
non-default `spnavrc` in place.

`src/components/scene/camera/__tests__/orthoDolly.test.ts` covers the frustum
derivation, wheel scale, cursor anchoring, radius clamping, and the zoom bake.

## Related

- `docs/adr/0032-camera-fov-projection-switching.md`
- `docs/dev/state-and-stores.md`
