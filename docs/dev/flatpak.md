# DragonFruit Flatpak

Flatpak packaging for DragonFruit. Adds a sandboxed, auto-updating Linux
install path alongside the existing `.deb`, `.rpm`, and `.AppImage` bundles.

## Design summary

- **Runtime**: `org.freedesktop.Platform//24.08`
- **Bundled CEF**: matches the `.deb`/`.rpm`/`.AppImage` Linux build path
  (Tauri `feat/cef` fork — fixes issue #83 Wayland+Nvidia crash). CEF runs
  with `--no-sandbox` because Flatpak's own bwrap sandbox already provides
  namespace isolation.
- **No thumbnailer**: the file-manager thumbnailer is intentionally not
  included — host file managers cannot execute binaries inside a Flatpak
  sandbox. See [ADR-0041](../adr/0041-flatpak-thumbnailer.md) for the investigation. Users wanting file
  manager thumbnails should install the `.deb`.

## Files in `flatpak/`

| File | Purpose |
|------|---------|
| `org.openresinalliance.dragonfruit.yml` | flatpak-builder manifest (fast path — consumes pre-built binary) |
| `org.openresinalliance.dragonfruit.metainfo.xml` | AppStream metadata |
| `org.openresinalliance.dragonfruit.desktop` | Desktop entry |
| `staging/dragonfruit-mime.xml` | MIME definitions for DragonFruit's output formats (staged from the generated payload) |
| `staging/dragonfruit-imports.xml` | MIME definitions for LYS, CHITUBOX, and CTP (shared with `.deb` and `.rpm`) |
| `launcher.sh` | `/app/bin/dragonfruit` wrapper — sets CEF flags and `LD_LIBRARY_PATH` |

## Building the bundle

### Host prerequisites

Install flatpak + flatpak-builder + runtimes:

```bash
# Fedora
sudo dnf install -y flatpak flatpak-builder appstream desktop-file-utils
# Ubuntu — the manifest uses --device=input, which needs Flatpak >= 1.15.6;
# Ubuntu 22.04's 1.12 rejects it.
sudo add-apt-repository -y ppa:flatpak/stable
sudo apt-get update
sudo apt-get install -y flatpak flatpak-builder appstreamcli desktop-file-utils

flatpak remote-add --if-not-exists --user flathub \
    https://flathub.org/repo/flathub.flatpakrepo

flatpak install --user -y flathub \
    org.freedesktop.Platform//24.08 \
    org.freedesktop.Sdk//24.08
```

### Build steps

From the DragonFruit repo root, run the standard Tauri build:

```bash
npm run tauri:build
```

When `flatpak-builder`, `appstreamcli`, and `desktop-file-validate` are on
PATH, `tauri-build.mjs` automatically:

1. Stages CEF shared libraries (`scripts/bundle-cef-libs.sh`)
2. Validates `.desktop` and `metainfo.xml`
3. Stages the binary + CEF blobs + icons into `flatpak/staging/`
4. Runs `flatpak-builder` against the manifest
5. Exports the bundle to `src-tauri/target/release/bundle/flatpak/`
6. Cleans up `flatpak/staging/`

If any of the three tools are missing, the Flatpak step is silently skipped
and the Tauri build completes normally with deb/rpm/AppImage bundles only.

Output: `src-tauri/target/release/bundle/flatpak/dragonfruit-<version>-x86_64.flatpak`

### Install and run

```bash
flatpak install --user -y src-tauri/target/release/bundle/flatpak/dragonfruit-*.flatpak
flatpak run org.openresinalliance.dragonfruit
```

Use the file manager’s **Open With → DragonFruit** for VOXL, LUMEN, STL, OBJ,
3MF, LYS, CHITUBOX, and CTP files. Flatpak forwards the selected files without
needing access to the rest of their directories. Installing the bundle does not
set your default-app preferences. LYS, CHITUBOX, and CTP import requires the
corresponding plugin to be enabled in DragonFruit.

## Building inside the `cef-linux-build` Docker container

The swamp-managed `cef-linux-build` Fedora 43 container has the repo mounted
at `/build` and already contains the compiled Tauri artifacts from previous
builds. Full sequence:

```bash
# Ensure container is running
swamp model method run cef-linux-build apply

# Enter container
docker exec -it df-cef-build bash

# Inside container:
dnf install -y flatpak flatpak-builder appstream desktop-file-utils
flatpak remote-add --if-not-exists --user flathub \
    https://flathub.org/repo/flathub.flatpakrepo
flatpak install --user -y flathub \
    org.freedesktop.Platform//24.08 org.freedesktop.Sdk//24.08

cd /build
npm run tauri:build
```

## Runtime permissions

The Flatpak is granted:

| Permission | Why |
|------------|-----|
| `--share=ipc` | CEF zygote ↔ renderer shared memory |
| `--share=network` | Printer discovery + uploads (HTTP) |
| `--socket=wayland` `--socket=fallback-x11` | Display |
| `--socket=pulseaudio` | (benign; no audio currently used) |
| `--device=dri` | GPU acceleration for Three.js preview |
| `--device=input` `--filesystem=/run/udev:ro` | 3D mouse via the Gamepad API (needs Flatpak 1.15.6+; udev is how Chromium finds gamepads) |
| `--filesystem=xdg-documents` `--filesystem=xdg-download` | Initial read/write for common save locations |
| `--filesystem=/mnt:ro` `--filesystem=/media:ro` `--filesystem=/run/media:ro` | Drag and drop from network shares and removable drives |
| `--talk-name=org.freedesktop.portal.*` | File picker + notifications + open-uri via `rfd` crate |

**Not granted** (deliberate): `--filesystem=host`, `--share=home`, USB/serial
devices. Other file I/O outside `~/Documents` and `~/Downloads` goes via the
xdg-desktop-portal file chooser; the `rfd` crate detects Flatpak automatically.

## Known limitations

- **No file-manager thumbnails**: dropping the `dragonfruit-voxl-thumbnailer`
  binary; see [ADR-0041](../adr/0041-flatpak-thumbnailer.md).
- **No USB/serial printer support**: DragonFruit talks to printers over
  HTTP/LAN only, so this is not a regression — but worth knowing if that
  changes upstream.
- **Single-architecture**: x86_64 only in v0.1.3 (mirrors current CI).
  aarch64 is future work.

## Related docs

- `docs/internal/flathub-submission.md` — submission checklist and blockers (internal, not published)
- [ADR-0041](../adr/0041-flatpak-thumbnailer.md) — thumbnailer investigation
- Root `scripts/tauri-build.mjs` — Linux build path with auto Flatpak post-build
- Root `scripts/bundle-cef-libs.sh` — CEF library staging
