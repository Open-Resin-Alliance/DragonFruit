//! Runs sideloaded plugin processes and routes their capability calls.
//!
//! The host half of the protocol in `docs/dev/plugins-sdk/protocol.md`: spawn the
//! payload, handshake, validate `ready` against the manifest, then send one
//! request at a time and correlate the answer by id.
//!
//! Today only `network` is routed. The process plumbing (spawn, handshake,
//! validation, idle shutdown, crash recovery) is capability-agnostic, so encoders
//! and file types reuse it rather than repeating it.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use dragonfruit_plugin_package as package;
use dragonfruit_plugin_sdk as sdk;
use serde_json::{json, Value};

use crate::plugin_registry::PluginNetworkResponse;
use crate::plugin_sideload;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// A plugin that has answered nothing for this long is stopped; the next request
/// starts a fresh process. Connectors hold sockets, so they should not live
/// forever on a machine that is not printing.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// A whole slice's encode stage, layer streaming included.
const ENCODE_TIMEOUT: Duration = Duration::from_secs(600);
/// Opening a file: the plugin reads a document and writes a container.
const IMPORT_TIMEOUT: Duration = Duration::from_secs(120);
/// One layer preview.
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(30);
/// First bytes of the v1 scene container a plugin writes.
pub const SCENE_CONTAINER_MAGIC: &[u8; 9] = b"DFIMPORT1";

type FrameStream = Receiver<Result<Option<sdk::Frame>, String>>;

struct RunningPlugin {
    child: Child,
    stdin: ChildStdin,
    frames: FrameStream,
    last_used: Instant,
}

type PluginSlot = Arc<Mutex<Option<RunningPlugin>>>;

static ROOT: OnceLock<PathBuf> = OnceLock::new();
static SLOTS: LazyLock<Mutex<HashMap<String, PluginSlot>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

/// Points the runtime at the installed-plugin directory. Called once at startup.
pub fn initialize(root: PathBuf) {
    let _ = ROOT.set(root);
}

/// Stops every plugin process. Called on app exit.
pub fn shutdown_all() {
    let Ok(mut slots) = SLOTS.lock() else {
        return;
    };
    for slot in slots.values() {
        if let Ok(mut guard) = slot.lock() {
            if let Some(mut plugin) = guard.take() {
                stop(&mut plugin);
            }
        }
    }
    slots.clear();
}

/// Routes a `plugin_network_request` payload to the sideloaded plugin that owns
/// its id.
///
/// `None` means "not a sideloaded plugin": the caller keeps whatever it would
/// have answered. Any failure inside the plugin comes back as a `5xx` response
/// rather than an IPC rejection, so the caller sees a status and a message.
pub fn handle_network_request(request_json: &str) -> Option<PluginNetworkResponse> {
    let root = ROOT.get()?;
    let request: Value = serde_json::from_str(request_json).ok()?;
    let plugin_id = request
        .get("pluginId")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())?;

    let manifest = plugin_sideload::installed_manifest(root, &plugin_id)?;
    if !manifest
        .capabilities
        .contains(&package::Capability::NetworkOperations)
    {
        return Some(PluginNetworkResponse {
            status: 403,
            body: json!({ "error": format!("plugin '{plugin_id}' does not declare networkOperations") }),
        });
    }

    Some(dispatch_network(root, &plugin_id, &manifest, request))
}

fn dispatch_network(
    root: &Path,
    plugin_id: &str,
    manifest: &package::Manifest,
    request: Value,
) -> PluginNetworkResponse {
    let slot = {
        let Ok(mut slots) = SLOTS.lock() else {
            return failure("plugin runtime is unavailable");
        };
        slots
            .entry(plugin_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    };
    let Ok(mut guard) = slot.lock() else {
        return failure("plugin process lock is poisoned");
    };

    retire_if_idle(&mut guard);

    if guard.is_none() {
        match start(root, plugin_id, manifest) {
            Ok(plugin) => *guard = Some(plugin),
            Err(error) => {
                log::warn!("[plugin-runtime] {plugin_id}: {error}");
                return failure(&error);
            }
        }
    }

    let request_id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let Some(plugin) = guard.as_mut() else {
        return failure("plugin process is gone");
    };

    match exchange(plugin, request_id, request) {
        Ok((status, body)) => PluginNetworkResponse { status, body },
        Err(error) => {
            log::warn!("[plugin-runtime] {plugin_id}: {error}");
            // A protocol failure means the process is out of step or dead; drop it
            // so the next call starts clean instead of talking to a broken pipe.
            if let Some(mut dead) = guard.take() {
                stop(&mut dead);
            }
            failure(&error)
        }
    }
}

fn failure(message: &str) -> PluginNetworkResponse {
    PluginNetworkResponse {
        status: 502,
        body: json!({ "error": message }),
    }
}

fn retire_if_idle(slot: &mut Option<RunningPlugin>) {
    let idle = slot
        .as_ref()
        .map(|plugin| plugin.last_used.elapsed() >= IDLE_TIMEOUT)
        .unwrap_or(false);
    let exited = slot
        .as_mut()
        .and_then(|plugin| plugin.child.try_wait().ok().flatten())
        .is_some();
    if idle || exited {
        if let Some(mut plugin) = slot.take() {
            stop(&mut plugin);
        }
    }
}

fn exchange(
    plugin: &mut RunningPlugin,
    request_id: u64,
    request: Value,
) -> Result<(u16, Value), String> {
    let message = sdk::HostMessage::Network {
        id: request_id,
        request,
    };
    send(plugin, &message)?;
    plugin.last_used = Instant::now();

    let deadline = Instant::now() + REQUEST_TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("plugin did not answer within 30 s".to_string());
        }
        match plugin.frames.recv_timeout(remaining) {
            Ok(Ok(Some(frame))) => match serde_json::from_slice::<sdk::PluginMessage>(&frame.payload) {
                Ok(sdk::PluginMessage::NetworkResult { id, status, body }) if id == request_id => {
                    return Ok((status, body));
                }
                // A stale answer for a request that already timed out.
                Ok(sdk::PluginMessage::NetworkResult { .. }) => continue,
                Ok(sdk::PluginMessage::Error { code, message }) => {
                    return Err(format!("plugin error {code}: {message}"));
                }
                Ok(other) => return Err(format!("unexpected plugin message: {other:?}")),
                Err(error) => return Err(format!("unreadable plugin message: {error}")),
            },
            Ok(Ok(None)) => return Err("plugin closed the control channel".to_string()),
            Ok(Err(error)) => return Err(error),
            Err(RecvTimeoutError::Timeout) => {
                return Err("plugin did not answer within 30 s".to_string());
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Err("plugin reader stopped".to_string());
            }
        }
    }
}

fn send(plugin: &mut RunningPlugin, message: &sdk::HostMessage) -> Result<(), String> {
    let payload = serde_json::to_vec(message).map_err(|error| format!("encode failed: {error}"))?;
    sdk::write_frame(&mut plugin.stdin, sdk::FrameKind::Json, &payload)
        .map_err(|error| format!("write failed: {error}"))
}

fn start(root: &Path, plugin_id: &str, manifest: &package::Manifest) -> Result<RunningPlugin, String> {
    start_with_ring(root, plugin_id, manifest, None)
}

fn start_with_ring(
    root: &Path,
    plugin_id: &str,
    manifest: &package::Manifest,
    ring_path: Option<&Path>,
) -> Result<RunningPlugin, String> {
    let plugin_dir = root.join(plugin_id);
    let executable = resolve_executable(&plugin_dir.join("payload"))?;

    let mut command = Command::new(&executable);
    if let Some(ring_path) = ring_path {
        command.env("DF_PLUGIN_RING", ring_path);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("failed to start '{}': {error}", executable.display()))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "plugin stdin is unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "plugin stdout is unavailable".to_string())?;
    if let Some(stderr) = child.stderr.take() {
        forward_stderr(stderr, plugin_id.to_string());
    }
    let frames = spawn_reader(stdout);

    let hello = sdk::HostMessage::Hello {
        proto: package::PROTOCOL_VERSION,
        transport: manifest.entry.transport,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    };
    let payload = serde_json::to_vec(&hello).map_err(|error| format!("encode failed: {error}"))?;
    sdk::write_frame(&mut stdin, sdk::FrameKind::Json, &payload)
        .map_err(|error| format!("handshake write failed: {error}"))?;

    let ready = match frames.recv_timeout(HANDSHAKE_TIMEOUT) {
        Ok(Ok(Some(frame))) => serde_json::from_slice::<sdk::PluginMessage>(&frame.payload)
            .map_err(|error| format!("unreadable ready message: {error}"))?,
        Ok(Ok(None)) => return Err("plugin exited before the handshake".to_string()),
        Ok(Err(error)) => return Err(error),
        Err(_) => return Err("plugin did not answer the handshake within 10 s".to_string()),
    };
    validate_ready(&ready, manifest)?;

    Ok(RunningPlugin {
        child,
        stdin,
        frames,
        last_used: Instant::now(),
    })
}

fn validate_ready(ready: &sdk::PluginMessage, manifest: &package::Manifest) -> Result<(), String> {
    let sdk::PluginMessage::Ready {
        plugin_id,
        capabilities,
        formats,
        ..
    } = ready
    else {
        return Err(format!("expected ready, got {ready:?}"));
    };

    if plugin_id != &manifest.id {
        return Err(format!(
            "plugin identifies itself as '{plugin_id}' but the package is '{}'",
            manifest.id
        ));
    }
    for capability in capabilities {
        if !manifest.capabilities.contains(capability) {
            return Err(format!("plugin serves {capability:?}, which the manifest does not declare"));
        }
    }
    for format in formats {
        let declared = manifest
            .formats
            .iter()
            .any(|entry| entry.extensions.iter().any(|ext| ext == &format.ext));
        if !declared {
            return Err(format!("plugin claims '{}', which the manifest does not declare", format.ext));
        }
    }
    Ok(())
}

/// The payload layout is `bin/<platform>/<executable>`; the manifest does not
/// carry the file name, so the directory decides.
fn resolve_executable(payload_dir: &Path) -> Result<PathBuf, String> {
    let platform_dir = payload_dir.join("bin").join(platform_name());
    let entries = std::fs::read_dir(&platform_dir).map_err(|error| {
        format!(
            "no plugin binary for this platform in '{}': {error}",
            platform_dir.display()
        )
    })?;
    for entry in entries.flatten() {
        if entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            let path = entry.path();
            // A zip does not carry the unix execute bit. Without it a universal
            // package would install on macOS/Linux and then fail to spawn.
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
            }
            return Ok(path);
        }
    }
    Err(format!("'{}' holds no plugin binary", platform_dir.display()))
}

fn platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn spawn_reader(stdout: ChildStdout) -> FrameStream {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            match sdk::read_frame(&mut reader) {
                Ok(Some(frame)) => {
                    if sender.send(Ok(Some(frame))).is_err() {
                        return;
                    }
                }
                Ok(None) => {
                    let _ = sender.send(Ok(None));
                    return;
                }
                Err(error) => {
                    let _ = sender.send(Err(error.to_string()));
                    return;
                }
            }
        }
    });
    receiver
}

fn forward_stderr(stderr: std::process::ChildStderr, plugin_id: String) {
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            log::info!("[plugin-runtime] {plugin_id}: {line}");
        }
    });
}

fn stop(plugin: &mut RunningPlugin) {
    let _ = send(plugin, &sdk::HostMessage::Shutdown);
    plugin.stdin.flush().ok();
    let deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < deadline {
        if plugin.child.try_wait().ok().flatten().is_some() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = plugin.child.kill();
    let _ = plugin.child.wait();
}

fn recv_frame(plugin: &mut RunningPlugin, deadline: Instant) -> Result<sdk::Frame, String> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("the plugin did not answer in time".to_string());
    }
    match plugin.frames.recv_timeout(remaining) {
        Ok(Ok(Some(frame))) => Ok(frame),
        Ok(Ok(None)) => Err("the plugin closed the control channel".to_string()),
        Ok(Err(error)) => Err(error),
        Err(RecvTimeoutError::Timeout) => Err("the plugin did not answer in time".to_string()),
        Err(RecvTimeoutError::Disconnected) => Err("the plugin reader stopped".to_string()),
    }
}

/// Decodes one layer preview PNG through the plugin's own container reader.
///
/// Previews are rare, so this opens a process for one answer instead of keeping a
/// session alive: the plugin gets a `preview` request, answers with a header and
/// then a bulk frame holding the PNG.
pub fn preview_with_plugin(
    root: &Path,
    plugin_id: &str,
    manifest: &package::Manifest,
    archive: &Path,
    layer: u32,
) -> Result<Vec<u8>, String> {
    let session_id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let mut plugin = start(root, plugin_id, manifest)?;
    let result = (|| -> Result<Vec<u8>, String> {
        send(
            &mut plugin,
            &sdk::HostMessage::Preview {
                id: session_id,
                path: archive.to_string_lossy().to_string(),
                layer,
            },
        )?;

        let deadline = Instant::now() + PREVIEW_TIMEOUT;
        let header = recv_frame(&mut plugin, deadline)?;
        let expected = match serde_json::from_slice::<sdk::PluginMessage>(&header.payload) {
            Ok(sdk::PluginMessage::PreviewPng { id, bytes }) if id == session_id => bytes,
            Ok(sdk::PluginMessage::Error { code, message }) => {
                return Err(format!("preview error {code}: {message}"));
            }
            Ok(other) => return Err(format!("unexpected preview message: {other:?}")),
            Err(error) => return Err(format!("unreadable preview message: {error}")),
        };

        let png = recv_frame(&mut plugin, deadline)?;
        if png.kind != sdk::FrameKind::Bulk {
            return Err("the preview payload was not a bulk frame".to_string());
        }
        if png.payload.len() as u64 != expected {
            return Err(format!(
                "the preview announced {expected} bytes and sent {}",
                png.payload.len()
            ));
        }
        Ok(png.payload)
    })();
    stop(&mut plugin);
    result
}

enum PreviewTanksOutcome {
    Tanks(Vec<(u32, Vec<u8>)>),
    FallbackLegacy,
}

/// Decodes one layer's per-tank preview PNGs through the plugin's own container reader.
pub fn preview_tanks_with_plugin(
    root: &Path,
    plugin_id: &str,
    manifest: &package::Manifest,
    archive: &Path,
    layer: u32,
) -> Result<Vec<(u32, Vec<u8>)>, String> {
    let session_id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let mut plugin = start(root, plugin_id, manifest)?;
    let result = (|| -> Result<PreviewTanksOutcome, String> {
        send(
            &mut plugin,
            &sdk::HostMessage::PreviewTanks {
                id: session_id,
                path: archive.to_string_lossy().to_string(),
                layer,
            },
        )?;

        let deadline = Instant::now() + PREVIEW_TIMEOUT;
        let header = recv_frame(&mut plugin, deadline)?;
        let entries = match serde_json::from_slice::<sdk::PluginMessage>(&header.payload) {
            Ok(sdk::PluginMessage::PreviewTankPngs { id, tanks }) if id == session_id => tanks,
            Ok(sdk::PluginMessage::Error { code, .. }) if code == "malformed-message" => {
                return Ok(PreviewTanksOutcome::FallbackLegacy);
            }
            Ok(sdk::PluginMessage::Error { code, message }) => {
                return Err(format!("preview error {code}: {message}"));
            }
            Ok(other) => return Err(format!("unexpected preview message: {other:?}")),
            Err(error) => return Err(format!("unreadable preview message: {error}")),
        };

        let mut out = Vec::with_capacity(entries.len());
        for entry in entries {
            let png = recv_frame(&mut plugin, deadline)?;
            if png.kind != sdk::FrameKind::Bulk {
                return Err("the preview payload was not a bulk frame".to_string());
            }
            if png.payload.len() as u64 != entry.bytes {
                return Err(format!(
                    "the preview announced {} bytes and sent {}",
                    entry.bytes,
                    png.payload.len()
                ));
            }
            out.push((entry.tank, png.payload));
        }
        Ok(PreviewTanksOutcome::Tanks(out))
    })();
    stop(&mut plugin);
    match result? {
        PreviewTanksOutcome::Tanks(tanks) => Ok(tanks),
        PreviewTanksOutcome::FallbackLegacy => {
            preview_with_plugin(root, plugin_id, manifest, archive, layer)
                .map(|png| vec![(0, png)])
        }
    }
}

/// Opens a file the package declares and returns the scene container it wrote.
///
/// The source bytes arrive from the renderer (a dropped `File` has no path worth
/// trusting), so the host writes them into a per-import directory, hands the
/// plugin both paths and reads the container back before removing the directory.
pub fn import_with_plugin(
    root: &Path,
    plugin_id: &str,
    manifest: &package::Manifest,
    file_name: &str,
    bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let session_id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let work_dir = root
        .join(plugin_id)
        .join(format!("import-{session_id}"));
    std::fs::create_dir_all(&work_dir)
        .map_err(|error| format!("failed to prepare the import directory: {error}"))?;

    let safe_name = sanitize_file_name(file_name);
    let input_path = work_dir.join(&safe_name);
    let output_path = work_dir.join("scene.dfimport");

    let outcome = (|| -> Result<Vec<u8>, String> {
        std::fs::write(&input_path, bytes)
            .map_err(|error| format!("failed to stage '{}': {error}", safe_name))?;

        let mut plugin = start(root, plugin_id, manifest)?;
        let result = (|| -> Result<(), String> {
            send(
                &mut plugin,
                &sdk::HostMessage::Import {
                    id: session_id,
                    input: input_path.to_string_lossy().to_string(),
                    output: output_path.to_string_lossy().to_string(),
                },
            )?;
            let deadline = Instant::now() + IMPORT_TIMEOUT;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("the importer did not answer within two minutes".to_string());
                }
                match plugin.frames.recv_timeout(remaining) {
                    Ok(Ok(Some(frame))) => match serde_json::from_slice::<sdk::PluginMessage>(&frame.payload) {
                        Ok(sdk::PluginMessage::ImportDone { .. }) => return Ok(()),
                        // The deadline covers the whole import, so progress waits for the next frame.
                        Ok(sdk::PluginMessage::Progress { .. }) => continue,
                        Ok(sdk::PluginMessage::Error { code, message }) => {
                            return Err(format!("import error {code}: {message}"));
                        }
                        Ok(other) => return Err(format!("unexpected import message: {other:?}")),
                        Err(error) => return Err(format!("unreadable import message: {error}")),
                    },
                    Ok(Ok(None)) => return Err("the importer closed the control channel".to_string()),
                    Ok(Err(error)) => return Err(error),
                    Err(RecvTimeoutError::Timeout) => {
                        return Err("the importer did not answer within two minutes".to_string());
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        return Err("the importer reader stopped".to_string());
                    }
                }
            }
        })();
        stop(&mut plugin);
        result?;

        let container = std::fs::read(&output_path)
            .map_err(|error| format!("the importer reported success but wrote no scene: {error}"))?;
        if !container.starts_with(SCENE_CONTAINER_MAGIC) {
            return Err("the importer wrote something other than a scene container".to_string());
        }
        Ok(container)
    })();

    let _ = std::fs::remove_dir_all(&work_dir);
    outcome
}

fn sanitize_file_name(name: &str) -> String {
    let base = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .replace([':', '*', '?', '"', '<', '>', '|'], "_");
    if base.is_empty() {
        "input.bin".to_string()
    } else {
        base
    }
}

/// One encode session against a plugin process: the ring, the process, the
/// slots it has handed back, and the result.
///
/// Both encode shapes use it: the batch path (PNG layers in memory) and the
/// streaming path, where the engine feeds RLE runs as it rasterises and only
/// names the output file at the end.
pub struct EncodeSession {
    plugin: RunningPlugin,
    /// Present over the ring transport; `None` in pipe mode.
    mapping: Option<memmap2::MmapMut>,
    layout: Option<sdk::RingLayout>,
    free_slots: Vec<u32>,
    finished: Option<(String, u64)>,
    session_id: u64,
    ring_path: Option<PathBuf>,
    transport: package::Transport,
}

impl EncodeSession {
    pub fn start(
        root: &Path,
        plugin_id: &str,
        manifest: &package::Manifest,
        format: &str,
        job: serde_json::Value,
        total_layers: u32,
        slot_bytes: u32,
    ) -> Result<Self, String> {
        let plugin_dir = root.join(plugin_id);
        let session_id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
        let transport = manifest.entry.transport;

        // Pipe mode carries each layer as a bulk frame on the control channel; the
        // ring is not created at all, so nothing maps memory the package did not ask
        // for. Ring mode sizes four slots for the largest layer.
        let (mut plugin, mapping, layout, ring_path) = if transport == package::Transport::Pipe {
            (start_with_ring(root, plugin_id, manifest, None)?, None, None, None)
        } else {
            let layout = sdk::RingLayout::new(4, slot_bytes.max(4096));
            let ring_path = plugin_dir.join(format!("session-{session_id}.ring"));
            let ring_file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(true)
                .open(&ring_path)
                .map_err(|error| format!("failed to create the ring mapping: {error}"))?;
            ring_file
                .set_len(layout.bytes_needed() as u64)
                .map_err(|error| format!("failed to size the ring mapping: {error}"))?;
            // SAFETY: this file is created here, mapped only by us, and the plugin
            // maps it read-write for the session. The ring's accessors order the two
            // sides.
            let mut mapping = unsafe { memmap2::MmapMut::map_mut(&ring_file) }
                .map_err(|error| format!("failed to map the ring: {error}"))?;
            sdk::init_ring(&mut mapping, layout)
                .map_err(|error| format!("failed to initialise the ring: {error}"))?;
            let plugin = start_with_ring(root, plugin_id, manifest, Some(&ring_path))?;
            (plugin, Some(mapping), Some(layout), Some(ring_path))
        };
        send(
            &mut plugin,
            &sdk::HostMessage::EncodeBegin {
                id: session_id,
                format: format.to_string(),
                layers: total_layers,
                job,
            },
        )?;

        let free_slots = layout
            .map(|layout| (0..layout.slot_count).rev().collect())
            .unwrap_or_default();
        Ok(Self {
            plugin,
            mapping,
            layout,
            free_slots,
            finished: None,
            session_id,
            ring_path,
            transport,
        })
    }

    /// Publishes one layer and answers with any progress the plugin reported
    /// while a slot was being waited for.
    pub fn send_layer(
        &mut self,
        kind: sdk::SlotKind,
        tank: u32,
        index: u32,
        bytes: &[u8],
    ) -> Result<Vec<(u32, u32)>, String> {
        let mut progress = Vec::new();

        if self.transport == package::Transport::Pipe {
            // One announcement, then the bytes on the same channel. The write blocks
            // when the plugin stops reading, which is the backpressure the ring gets
            // from its slot pool.
            send(
                &mut self.plugin,
                &sdk::HostMessage::EncodeLayer {
                    id: self.session_id,
                    index,
                    tank,
                    slot: 0,
                    kind,
                    bytes: bytes.len() as u64,
                },
            )?;
            sdk::write_frame(&mut self.plugin.stdin, sdk::FrameKind::Bulk, bytes)
                .map_err(|error| format!("failed to write layer {index}: {error}"))?;
            self.drain(&mut progress)?;
            return Ok(progress);
        }

        while self.free_slots.is_empty() {
            self.pump(Instant::now() + ENCODE_TIMEOUT, &mut progress)?;
        }
        let slot = self.free_slots.pop().expect("a free slot");
        sdk::publish_slot(
            self.mapping.as_mut().expect("ring mapping"),
            self.layout.as_ref().expect("ring layout"),
            slot,
            kind,
            index,
            tank,
            bytes,
            0,
            0,
        )
        .map_err(|error| format!("failed to publish layer {index}: {error}"))?;
        send(
            &mut self.plugin,
            &sdk::HostMessage::EncodeLayer {
                id: self.session_id,
                index,
                tank,
                slot,
                kind,
                bytes: bytes.len() as u64,
            },
        )?;
        self.drain(&mut progress)?;
        Ok(progress)
    }

    /// Ends the session, checks the plugin wrote the file it claimed, and
    /// returns any progress reported while the answer was awaited.
    pub fn finish(mut self, output: &Path) -> Result<Vec<(u32, u32)>, String> {
        send(
            &mut self.plugin,
            &sdk::HostMessage::EncodeEnd {
                id: self.session_id,
                output: output.to_string_lossy().to_string(),
            },
        )?;
        let deadline = Instant::now() + ENCODE_TIMEOUT;
        let mut progress = Vec::new();
        while self.finished.is_none() {
            self.pump(deadline, &mut progress)?;
        }
        let (path, _bytes) = self.finished.take().expect("an encode result");
        if !Path::new(&path).exists() {
            return Err(format!("the plugin reported '{path}' but wrote no file"));
        }
        Ok(progress)
    }

    fn drain(&mut self, progress: &mut Vec<(u32, u32)>) -> Result<(), String> {
        while let Ok(Ok(Some(frame))) = self.plugin.frames.try_recv() {
            self.apply(frame, progress)?;
        }
        Ok(())
    }

    fn pump(
        &mut self,
        deadline: Instant,
        progress: &mut Vec<(u32, u32)>,
    ) -> Result<(), String> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("the encoder did not finish within ten minutes".to_string());
        }
        match self.plugin.frames.recv_timeout(remaining) {
            Ok(Ok(Some(frame))) => self.apply(frame, progress),
            Ok(Ok(None)) => Err("the encoder closed the control channel".to_string()),
            Ok(Err(error)) => Err(error),
            Err(RecvTimeoutError::Timeout) => {
                Err("the encoder did not finish within ten minutes".to_string())
            }
            Err(RecvTimeoutError::Disconnected) => Err("the encoder reader stopped".to_string()),
        }
    }

    fn apply(&mut self, frame: sdk::Frame, progress: &mut Vec<(u32, u32)>) -> Result<(), String> {
        match serde_json::from_slice::<sdk::PluginMessage>(&frame.payload) {
            Ok(sdk::PluginMessage::SlotFree { slot }) => {
                if self.transport == package::Transport::Pipe {
                    return Ok(());
                }
                if !self.free_slots.contains(&slot) {
                    self.free_slots.push(slot);
                }
                Ok(())
            }
            Ok(sdk::PluginMessage::Progress { done, total, .. }) => {
                progress.push((done, total));
                Ok(())
            }
            Ok(sdk::PluginMessage::EncodeDone { path, bytes, .. }) => {
                self.finished = Some((path, bytes));
                Ok(())
            }
            Ok(sdk::PluginMessage::EncodeCancelled { .. }) => {
                Err("the encoder cancelled the job".to_string())
            }
            Ok(sdk::PluginMessage::Error { code, message }) => {
                Err(format!("encoder error {code}: {message}"))
            }
            Ok(other) => Err(format!("unexpected encoder message: {other:?}")),
            Err(error) => Err(format!("unreadable encoder message: {error}")),
        }
    }
}

impl Drop for EncodeSession {
    fn drop(&mut self) {
        // An unfinished session was cancelled: tell the plugin so it can close what
        // the session opened, wait briefly for the ack, then stop the process either
        // way. A plugin that is stuck cannot hold the host up.
        if self.finished.is_none() {
            let _ = send(
                &mut self.plugin,
                &sdk::HostMessage::EncodeCancel {
                    id: self.session_id,
                },
            );
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut progress = Vec::new();
            while Instant::now() < deadline {
                // The ack arrives as `EncodeCancelled`, which `apply` turns into the
                // error that stops this loop; anything else is progress and is
                // dropped with the session.
                if self.pump(deadline, &mut progress).is_err() {
                    break;
                }
            }
        }
        stop(&mut self.plugin);
        if let Some(ring_path) = &self.ring_path {
            let _ = std::fs::remove_file(ring_path);
        }
    }
}

/// Streams every rendered layer to a sideloaded encoder and waits for the file.
pub fn encode_with_plugin(
    root: &Path,
    plugin_id: &str,
    manifest: &package::Manifest,
    format: &str,
    job: serde_json::Value,
    layers: &[Vec<u8>],
    output_path: &Path,
    on_progress: &mut dyn FnMut(u32, u32),
) -> Result<(), String> {
    // Four slots sized for the largest layer: a 12K PNG is a couple of MB, and the
    // mapping only pages in what is touched.
    let largest = layers.iter().map(Vec::len).max().unwrap_or(0);
    let slot_bytes = ((largest.max(4096) + 4095) / 4096 * 4096) as u32;

    let mut session = EncodeSession::start(
        root,
        plugin_id,
        manifest,
        format,
        job,
        layers.len() as u32,
        slot_bytes,
    )?;
    for (index, bytes) in layers.iter().enumerate() {
        for (done, total) in session.send_layer(sdk::SlotKind::Png, 0, index as u32, bytes)? {
            on_progress(done, total);
        }
    }
    for (done, total) in session.finish(output_path)? {
        on_progress(done, total);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_test_support::{install_reference_plugin, platform_name, temp_dir};

    fn manifest(capabilities: Vec<package::Capability>) -> package::Manifest {
        crate::plugin_test_support::manifest("example.echo", capabilities)
    }

    fn ready(capabilities: Vec<sdk::Capability>, formats: Vec<&str>) -> sdk::PluginMessage {
        sdk::PluginMessage::Ready {
            plugin_id: "example.echo".to_string(),
            version: "1.0.0".to_string(),
            capabilities,
            formats: formats
                .into_iter()
                .map(|ext| sdk::FormatDecl {
                    ext: ext.to_string(),
                })
                .collect(),
        }
    }

    #[test]
    fn accepts_a_ready_that_matches_the_manifest() {
        let manifest = manifest(vec![package::Capability::NetworkOperations]);
        validate_ready(&ready(vec![sdk::Capability::NetworkOperations], vec![]), &manifest)
            .expect("matching ready");
    }

    #[test]
    fn refuses_an_undeclared_capability() {
        let manifest = manifest(vec![package::Capability::NetworkOperations]);
        let error = validate_ready(
            &ready(
                vec![
                    sdk::Capability::NetworkOperations,
                    sdk::Capability::SlicerEncoder,
                ],
                vec![],
            ),
            &manifest,
        )
        .expect_err("undeclared capability");
        assert!(error.contains("does not declare"), "{error}");
    }

    #[test]
    fn refuses_a_foreign_plugin_id() {
        let manifest = manifest(vec![package::Capability::NetworkOperations]);
        let mut ready = ready(vec![], vec![]);
        if let sdk::PluginMessage::Ready { plugin_id, .. } = &mut ready {
            *plugin_id = "someone.else".to_string();
        }
        assert!(validate_ready(&ready, &manifest).is_err());
    }

    #[test]
    fn resolves_the_binary_from_the_platform_directory() {
        let root = temp_dir("resolve");
        let bin = root.join("bin").join(platform_name());
        std::fs::create_dir_all(&bin).expect("bin dir");
        std::fs::write(bin.join("plugin"), b"x").expect("binary");
        let found = resolve_executable(&root).expect("resolve");
        assert_eq!(found, bin.join("plugin"));

        assert!(resolve_executable(&root.join("missing")).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Drives the SDK's reference network plugin through the real process
    /// boundary: spawn, handshake, request, answer, shutdown.
    #[test]
    fn round_trips_a_network_request_through_a_real_plugin_process() {
        let root = temp_dir("e2e");
        install_reference_plugin(
            &root,
            "echo_plugin",
            &manifest(vec![package::Capability::NetworkOperations]),
        );

        initialize(root.clone());

        let response = handle_network_request(
            r#"{"pluginId":"example.echo","operation":"printer/status"}"#,
        )
        .expect("routed to the sideloaded plugin");
        assert_eq!(response.status, 200, "body: {}", response.body);
        assert_eq!(response.body["state"], "printing");

        let unknown = handle_network_request(
            r#"{"pluginId":"example.echo","operation":"nope"}"#,
        )
        .expect("routed");
        assert_eq!(unknown.status, 404);

        assert!(
            handle_network_request(r#"{"pluginId":"not.installed","operation":"x"}"#).is_none(),
            "an unknown id must fall through to the caller"
        );

        // The declared-mode contract, answered by the SDK's full-feature example.
        let mut demo = crate::plugin_test_support::manifest(
            "example.full",
            vec![
                package::Capability::SlicerEncoder,
                package::Capability::NetworkOperations,
                package::Capability::FileType,
            ],
        );
        // The example's Ready advertises all three, so the manifest must too.
        demo.formats = vec![package::FormatDecl {
            id: "exf".to_string(),
            extensions: vec![".exf".to_string()],
            display_name: Some("Echo container".to_string()),
            layers: Some(package::LayerKind::Rle),
            requires_area_stats: false,
            multi_tank: false,
            format_versions: Vec::new(),
            file_extension_from_version: false,
            file_exportable: None,}];
        demo.file_types = vec![package::FileTypeDecl {
            extension: ".echo".to_string(),
            display_name: "Echo project".to_string(),
            is_scene_file: true,
        }];
        demo.network = Some(package::NetworkDecl {
            plugin_id: "example.full".to_string(),
            mode: "demo-echo".to_string(),
            display_name: Some("Echo Network".to_string()),
            hostnames: vec!["echo.local".to_string()],
            operations: Default::default(),
            remote_materials: Some(package::RemoteMaterialsDecl {
                primary_fields: vec![serde_json::json!({
                    "key": "exposureSec",
                    "label": "Exposure (s)",
                    "defaultValue": 2.5,
                    "kind": "number",
                })],
                basic_sections: vec![serde_json::json!({
                    "id": "print",
                    "title": "Print",
                    "keys": ["exposureSec"],
                })],
                advanced_sections: Vec::new(),
            }),
            monitoring: None,
        });
        install_reference_plugin(&root, "full_plugin", &demo);

        let connect = handle_network_request(
            r#"{"pluginId":"example.full","operation":"connect","host":"10.0.0.7"}"#,
        )
        .expect("routed");
        assert_eq!(connect.status, 200, "body: {}", connect.body);
        assert_eq!(connect.body["connected"], serde_json::json!(true));
        assert_eq!(connect.body["ipAddress"], serde_json::json!("10.0.0.7"));

        let status = handle_network_request(r#"{"pluginId":"example.full","operation":"status"}"#)
            .expect("routed");
        assert_eq!(status.body["stateText"], serde_json::json!("Idle"));
        assert_eq!(status.body["connected"], serde_json::json!(true));

        let discover = handle_network_request(
            r#"{"pluginId":"example.full","operation":"discover","scanScope":"subnet"}"#,
        )
        .expect("routed");
        assert_eq!(discover.body["done"], serde_json::json!(true));
        assert_eq!(discover.body["devices"][0]["hostName"], serde_json::json!("echo"));

        let start = handle_network_request(r#"{"pluginId":"example.full","operation":"start"}"#)
            .expect("routed");
        assert_eq!(start.body["ok"], serde_json::json!(true));

        // Chunked upload: the plugin is handed the local path and reads it itself.
        let source = root.join("job.zip");
        std::fs::write(&source, vec![7u8; 4096]).expect("upload source");
        let begin = handle_network_request(
            &json!({
                "pluginId": "example.full",
                "operation": "upload",
                "phase": "begin",
                "host": "http://10.0.0.7",
                "path": "job",
                "sourcePath": source.to_string_lossy(),
                "totalBytes": 4096,
            })
            .to_string(),
        )
        .expect("routed");
        assert_eq!(begin.status, 200, "body: {}", begin.body);
        let upload_id = begin.body["uploadId"].as_str().expect("upload id").to_string();

        let chunk = handle_network_request(
            &json!({
                "pluginId": "example.full",
                "operation": "upload",
                "phase": "chunk",
                "uploadId": upload_id,
                "offset": 0,
                "length": 2048,
            })
            .to_string(),
        )
        .expect("routed");
        assert_eq!(chunk.status, 200, "body: {}", chunk.body);
        assert_eq!(chunk.body["received"], serde_json::json!(2048));

        let end = handle_network_request(
            &json!({
                "pluginId": "example.full",
                "operation": "upload",
                "phase": "end",
                "uploadId": upload_id,
            })
            .to_string(),
        )
        .expect("routed");
        assert_eq!(end.status, 200, "body: {}", end.body);
        assert_eq!(end.body["ok"], serde_json::json!(true));
        assert_eq!(end.body["plateId"], serde_json::json!(1));

        shutdown_all();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Cancelling an encode drops the sink without `finish`; the session's `Drop`
    /// stops the process and removes the ring, so the plugin cannot be left holding
    /// a half-consumed session, and the next encode starts from a clean process.
    #[test]
    fn dropping_an_encode_session_stops_the_plugin_and_the_next_one_works() {
        let root = temp_dir("cancel");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: Some(package::LayerKind::Rle),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let session = EncodeSession::start(
            &root,
            "example.encoder",
            &manifest,
            ".exf",
            serde_json::json!({}),
            2,
            4096,
        )
        .expect("session starts");
        drop(session);

        let ring_files: Vec<String> = std::fs::read_dir(root.join("example.encoder"))
            .expect("plugin dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".ring"))
            .collect();
        assert!(ring_files.is_empty(), "rings left behind: {ring_files:?}");

        let mut second = EncodeSession::start(
            &root,
            "example.encoder",
            &manifest,
            ".exf",
            serde_json::json!({}),
            1,
            4096,
        )
        .expect("a fresh session starts");
        second
            .send_layer(sdk::SlotKind::Rle, 0, 0, &[])
            .expect("one layer");
        let output = root.join("after-cancel.exf");
        second.finish(&output).expect("finish");
        assert!(output.exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Opens a file through the reference importer and checks the container it
    /// wrote, then that the per-import directory is gone.
    #[test]
    fn imports_a_file_through_a_real_plugin_process() {
        let root = temp_dir("import");
        let manifest = package::Manifest {
            id: "example.importer".to_string(),
            capabilities: vec![package::Capability::FileType],
            formats: Vec::new(),
            file_types: vec![package::FileTypeDecl {
                extension: ".echo".to_string(),
                display_name: "Echo project".to_string(),
                is_scene_file: true,
            }],
            ..manifest(vec![package::Capability::FileType])
        };
        install_reference_plugin(&root, "echo_import", &manifest);

        let container = import_with_plugin(
            &root,
            "example.importer",
            &manifest,
            "job.echo",
            b"source-document",
        )
        .expect("import");

        assert!(container.starts_with(SCENE_CONTAINER_MAGIC));
        let model_count = u32::from_le_bytes(container[9..13].try_into().expect("count"));
        assert_eq!(model_count, 1);
        let meta_len = u32::from_le_bytes(container[13..17].try_into().expect("meta len")) as usize;
        let meta: serde_json::Value =
            serde_json::from_slice(&container[17..17 + meta_len]).expect("meta json");
        assert_eq!(meta["modelId"], "echo-0");
        assert_eq!(meta["positionCount"], 3);
        assert_eq!(meta["indexCount"], 3);

        let leftovers: Vec<PathBuf> = std::fs::read_dir(root.join("example.importer"))
            .expect("plugin dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with("import-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(leftovers.is_empty(), "import directories left behind: {leftovers:?}");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// A preview comes back as a header plus a bulk frame.
    #[test]
    fn reads_a_layer_preview_from_a_real_plugin_process() {
        let root = temp_dir("preview");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: None,
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..manifest(vec![package::Capability::SlicerEncoder])
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let archive = root.join("job.exf");
        std::fs::write(&archive, b"container").expect("archive");

        let png = preview_with_plugin(&root, "example.encoder", &manifest, &archive, 42)
            .expect("preview");
        assert!(png.starts_with(b"\x89PNG"), "a PNG-shaped payload came back");
        assert!(
            String::from_utf8_lossy(&png).contains(":42"),
            "the layer number reached the plugin"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_per_tank_layer_previews_from_a_real_plugin_process() {
        let root = temp_dir("preview-tanks");
        let mut manifest = package::Manifest {
            id: "example.full".to_string(),
            capabilities: vec![
                package::Capability::SlicerEncoder,
                package::Capability::NetworkOperations,
                package::Capability::FileType,
            ],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: None,
                requires_area_stats: false,
                multi_tank: true,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            file_types: vec![package::FileTypeDecl {
                extension: ".echo".to_string(),
                display_name: "Echo project".to_string(),
                is_scene_file: true,
            }],
            ..manifest(vec![
                package::Capability::SlicerEncoder,
                package::Capability::NetworkOperations,
                package::Capability::FileType,
            ])
        };
        let _ = &mut manifest;
        install_reference_plugin(&root, "full_plugin", &manifest);

        let archive = root.join("job.exf");
        std::fs::write(&archive, b"container").expect("archive");

        let tanks = preview_tanks_with_plugin(&root, "example.full", &manifest, &archive, 17)
            .expect("preview tanks");
        assert_eq!(tanks.len(), 2);
        assert_eq!(tanks[0].0, 0);
        assert_eq!(tanks[1].0, 1);
        assert!(tanks[0].1.starts_with(b"\x89PNG"));
        assert!(String::from_utf8_lossy(&tanks[0].1).contains(":17:tank:0"));
        assert!(String::from_utf8_lossy(&tanks[1].1).contains(":17:tank:1"));

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Streams layers through the ring to the reference encoder and checks the
    /// container it wrote.
    #[test]
    fn encodes_layers_through_a_real_plugin_process() {
        let root = temp_dir("encode");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: None,
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..manifest(vec![package::Capability::SlicerEncoder])
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let output = root.join("job.exf");
        let layers = vec![b"first-layer".to_vec(), b"second-layer".to_vec()];
        let mut progress: Vec<(u32, u32)> = Vec::new();

        encode_with_plugin(
            &root,
            "example.encoder",
            &manifest,
            ".exf",
            serde_json::json!({ "widthPx": 4096 }),
            &layers,
            &output,
            &mut |done, total| progress.push((done, total)),
        )
        .expect("encode");

        let written = std::fs::read(&output).expect("read output");
        assert!(written.starts_with(b"ECHOENC1.exf"), "container header missing");
        assert!(
            written.ends_with(b"layers=2"),
            "expected both layers, got {}",
            String::from_utf8_lossy(&written[written.len().saturating_sub(24)..])
        );
        assert_eq!(written.windows(11).filter(|window| *window == b"first-layer").count(), 1);
        assert_eq!(written.windows(12).filter(|window| *window == b"second-layer").count(), 1);
        assert_eq!(progress.last().copied(), Some((2, 2)));

        // The session's mapping is cleaned up with it.
        let leftovers: Vec<PathBuf> = std::fs::read_dir(root.join("example.encoder"))
            .expect("plugin dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("ring"))
            .collect();
        assert!(leftovers.is_empty(), "ring files left behind: {leftovers:?}");

        let _ = std::fs::remove_dir_all(&root);
    }
}
