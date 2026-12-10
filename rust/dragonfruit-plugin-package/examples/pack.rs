//! Reference packer: builds a `.dfplugin` from a vendor binary.
//!
//! This is the shape the published SDK's packaging tool will have; it exists
//! here so the host side can be exercised with a real package and so a vendor
//! can see exactly what the format contains.
//!
//! ```text
//! cargo run --example pack -- \
//!   --out /tmp/alphaprint.dfplugin \
//!   --binary /tmp/alphaprint-plugin \
//!   --id alphabeta.alphaprint \
//!   --name "AlphaPrint Format" \
//!   --version 1.0.0 \
//!   --vendor AlphaBeta \
//!   --format .apf \
//!   --passphrase "correct horse battery staple"
//! ```
//!
//! A universal package repeats `--binary` once per platform, each followed by
//! `--binary-platform windows|macos|linux`; the host runs the one for its own OS.
//! A single `--binary` with no platform defaults to the build host.
//!
//! The publisher key comes from `--seed` (hex, 32 bytes) when given, otherwise a
//! fixed development seed is used and reported so the same key can be reused
//! across test imports.

use std::collections::BTreeMap;
use std::path::PathBuf;

use dragonfruit_plugin_package as package;

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|value| value == name)
        .and_then(|index| args.get(index + 1))
        .cloned()
}

/// Every value given for a repeatable flag, in order.
fn arg_all(name: &str) -> Vec<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .enumerate()
        .filter(|(_, value)| value.as_str() == name)
        .filter_map(|(index, _)| args.get(index + 1).cloned())
        .collect()
}

fn seed_bytes() -> [u8; 32] {
    match arg("--seed") {
        Some(hex) if hex.len() == 64 => {
            let mut seed = [0u8; 32];
            for index in 0..32 {
                seed[index] = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16)
                    .expect("seed must be hex");
            }
            seed
        }
        _ => [7u8; 32],
    }
}

fn main() {
    let out = arg("--out").unwrap_or_else(|| "plugin.dfplugin".to_string());
    let binaries = arg_all("--binary");
    if binaries.is_empty() {
        panic!("--binary <path> is required (repeat it for a universal package)");
    }
    let binary_platforms = arg_all("--binary-platform");
    let id = arg("--id").unwrap_or_else(|| "example.plugin".to_string());
    let name = arg("--name").unwrap_or_else(|| "Example Plugin".to_string());
    let version = arg("--version").unwrap_or_else(|| "0.1.0".to_string());
    let vendor = arg("--vendor").unwrap_or_else(|| "Example Vendor".to_string());
    let format = arg("--format");
    let format_name = arg("--format-name");
    let network = arg("--network").is_some();
    let network_mode = arg("--network-mode");
    let network_name = arg("--network-name");
    let network_hosts = arg_all("--network-host");
    let remote_materials_path = arg("--remote-materials");
    let asset_paths = arg_all("--asset");
    let requires_area_stats = arg("--area-stats").is_some();
    let multi_tank = arg("--multi-tank").is_some();
    // `--format-version id:label[:default]`, repeatable. The id is the value a
    // printer profile stores and, with `--file-extension-from-version`, the output
    // file extension.
    let format_versions: Vec<package::FormatVersionDecl> = arg_all("--format-version")
        .iter()
        .map(|entry| {
            let mut parts = entry.splitn(3, ':');
            let id = parts.next().unwrap_or("").trim().to_string();
            let label = parts.next().unwrap_or(&id).trim().to_string();
            let is_default =
                matches!(parts.next(), Some(flag) if flag.trim().eq_ignore_ascii_case("default"));
            package::FormatVersionDecl {
                id,
                label,
                is_default,
            }
        })
        .collect();
    let file_extension_from_version = arg("--file-extension-from-version").is_some();
    // A format that only ships to a device has no file to keep; the renderer
    // hides every save affordance and forces the printer through network setup.
    let file_exportable = arg("--no-file-export").map(|_| false);
    let transport = match arg("--transport").as_deref() {
        None | Some("shm") => package::Transport::Shm,
        Some("pipe") => package::Transport::Pipe,
        Some(other) => panic!("--transport accepts 'shm' or 'pipe', not '{other}'"),
    };
    let job_metadata_path = arg("--job-metadata");
    let network_monitoring_path = arg("--network-monitoring");
    let format_extension = format.clone().unwrap_or_else(|| ".apf".to_string());
    // An empty passphrase is not a passphrase: sealing with "" only looks like
    // protection. Treat it as an unsealed package.
    let passphrase = arg("--passphrase").filter(|value| !value.trim().is_empty());
    let min_app_version = arg("--min-app-version").unwrap_or_else(|| "0.1.0".to_string());
    let layer_kind = match arg("--layers").as_deref() {
        None | Some("png") => None,
        Some("rle") => Some(package::LayerKind::Rle),
        Some("mask") => Some(package::LayerKind::RawMask),
        Some(other) => panic!("--layers accepts 'png', 'rle' or 'mask', not '{other}'"),
    };
    let presets_path = arg("--presets");
    let templates_path = arg("--templates");
    let material_settings_path = arg("--material-settings");
    let file_type = arg("--file-type");
    let file_type_name = arg("--file-type-name").unwrap_or_else(|| "Project file".to_string());

    // One binary per platform, or a single binary defaulting to the build host.
    // A universal package is `--binary win.exe --binary-platform windows
    // --binary main-macos --binary-platform macos ...`.
    // A package is universal by construction: exactly one binary for each of the
    // three platforms. Shipping a package that cannot run on two of them is what the
    // old host-default behaviour allowed, and it is how a "plugin" ends up installable
    // but unspawnable elsewhere.
    if binary_platforms.len() != binaries.len() {
        panic!(
            "--binary-platform must be given once per --binary ({} platforms for {} binaries)",
            binary_platforms.len(),
            binaries.len(),
        );
    }
    let platforms: Vec<&'static str> = binary_platforms
        .iter()
        .map(|value| match value.trim().to_ascii_lowercase().as_str() {
            "windows" => "windows",
            "macos" => "macos",
            "linux" => "linux",
            other => panic!("--binary-platform accepts windows, macos or linux, not '{other}'"),
        })
        .collect();
    for required in ["windows", "macos", "linux"] {
        if !platforms.contains(&required) {
            panic!("a package must carry a binary for all three platforms; missing {required}");
        }
    }
    if platforms.len() != 3 {
        panic!("a package carries exactly one binary per platform; got {platforms:?}");
    }
    let platform_for = |index: usize| -> &'static str { platforms[index] };
    let key = package::signing_key_from_seed(seed_bytes());
    let manifest = package::Manifest {
        format_version: package::FORMAT_VERSION,
        id: id.clone(),
        name,
        version,
        vendor: package::Vendor {
            name: vendor,
            homepage: None,
        },
        min_app_version,
        // Declared from the flags, not assumed: a package that only imports files
        // must not claim an encoder, or the host would try to slice with it.
        capabilities: {
            let mut capabilities = Vec::new();
            if format.is_some() {
                capabilities.push(package::Capability::SlicerEncoder);
            }
            if file_type.is_some() {
                capabilities.push(package::Capability::FileType);
            }
            if network {
                capabilities.push(package::Capability::NetworkOperations);
            }
            if capabilities.is_empty() {
                panic!("a package must declare a capability: pass --format, --file-type or --network");
            }
            capabilities
        },
        entry: package::Entry {
            kind: package::EntryKind::Process,
            proto: package::PROTOCOL_VERSION,
            transport,
        },
        publisher: package::Publisher {
            key: package::publisher_key_for(&key),
        },
        payload: package::PayloadRef {
            sha256: String::new(),
            bytes: 0,
            seal: None,
        },
        formats: format
            .iter()
            .map(|_| package::FormatDecl {
            id: "custom".to_string(),
            extensions: vec![format_extension.clone()],
            display_name: format_name.clone(),
            layers: layer_kind,
            requires_area_stats,
            multi_tank,
            format_versions: format_versions.clone(),
            file_extension_from_version,
            file_exportable,
        })
            .collect(),
        printer_presets: presets_path
            .map(|path| read_json_array(&path))
            .unwrap_or_default(),
        material_templates: templates_path
            .map(|path| read_json_array(&path))
            .unwrap_or_default(),
        material_settings: material_settings_path
            .map(|path| read_material_settings(&path))
            .unwrap_or_default(),
        job_metadata_payloads: job_metadata_path
            .map(|path| read_job_metadata(&path))
            .unwrap_or_default(),
        network: network.then(|| package::NetworkDecl {
            plugin_id: id.clone(),
            mode: network_mode.clone().unwrap_or_else(|| {
                panic!("--network also needs --network-mode <slug>: that slug is what a printer profile stores")
            }),
            display_name: network_name.clone(),
            hostnames: network_hosts.clone(),
            operations: Default::default(),
            remote_materials: remote_materials_path.as_deref().map(read_remote_materials),
            monitoring: network_monitoring_path.as_deref().map(read_network_monitoring),
        }),
        file_types: file_type
            .iter()
            .map(|extension| package::FileTypeDecl {
                extension: extension.clone(),
                display_name: file_type_name.clone(),
                is_scene_file: true,
            })
            .collect(),
    };

    let mut payload_files = BTreeMap::new();
    for (index, binary) in binaries.iter().enumerate() {
        let binary_path = PathBuf::from(binary);
        let binary_name = binary_path
            .file_name()
            .and_then(|value| value.to_str())
            .expect("binary file name");
        let platform = platform_for(index);
        let target = format!("bin/{platform}/{binary_name}");
        if payload_files.contains_key(&target) {
            panic!("two binaries target '{target}'");
        }
        payload_files.insert(target, std::fs::read(&binary_path).expect("read binary"));
    }
    // Assets keep their file name: a preset references `echo_printer.png`, and a
    // nested path would need this tool to invent a layout the package never asked for.
    for asset in &asset_paths {
        let path = PathBuf::from(asset);
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .expect("asset file name");
        payload_files.insert(
            format!("assets/{name}"),
            std::fs::read(&path).expect("read asset"),
        );
    }

    let payload = package::build_payload_zip(&payload_files).expect("payload zip");
    let package_bytes = match passphrase {
        Some(passphrase) => package::build_package_sealed(&manifest, &payload, &passphrase, &key),
        // An unsealed package is a test artifact: it carries the payload ZIP as-is.
        None => package::build_package(&manifest, &payload, None, [0u8; 24], [0u8; 16], &key),
    }
    .expect("build package");

    std::fs::write(&out, &package_bytes).expect("write package");

    let inspected = package::inspect(&package_bytes).expect("inspect own package");
    println!("wrote {out}");
    println!("publisher key:       {}", manifest.publisher.key);
    println!("publisher fingerprint: {}", inspected.publisher_fingerprint);
    println!("sealed:              {}", inspected.sealed);
}

/// Reads a JSON array of presets or templates for the manifest. Kept as opaque
/// objects here: the renderer normalises them with the same code the simple tier
/// uses, so a package cannot slip a shape past two different validators.
/// `{ "byOutput": {"<format>": {...}}, "byOutputAndMode": {"<format>": {"<mode>": {...}}} }`
/// `{ "busyResponseGraceMs": 45000, … }`
fn read_network_monitoring(path: &str) -> package::NetworkMonitoringDecl {
    let text = std::fs::read_to_string(path).expect("read network monitoring");
    serde_json::from_str(&text).expect("network monitoring must match the manifest field")
}

/// JSON array of `{ settingPath, payloadPath, payload }`.
fn read_job_metadata(path: &str) -> Vec<package::JobMetadataPayloadDecl> {
    let text = std::fs::read_to_string(path).expect("read job metadata");
    serde_json::from_str(&text).expect("job metadata must match the manifest field")
}

/// `{ "primaryFields": [...], "basicSections": [...], "advancedSections": [...] }`
fn read_remote_materials(path: &str) -> package::RemoteMaterialsDecl {
    let text = std::fs::read_to_string(path).expect("read remote materials");
    serde_json::from_str(&text).expect("remote materials must match the manifest field")
}

fn read_material_settings(path: &str) -> package::MaterialSettingsDecl {
    let text = std::fs::read_to_string(path).expect("read material settings");
    serde_json::from_str(&text).expect("material settings must match the manifest field")
}

fn read_json_array(path: &str) -> Vec<serde_json::Value> {
    let text = std::fs::read_to_string(path).unwrap_or_else(|error| panic!("read {path}: {error}"));
    let value: serde_json::Value =
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("parse {path}: {error}"));
    match value {
        serde_json::Value::Array(items) => items,
        _ => panic!("{path} must hold a JSON array"),
    }
}
