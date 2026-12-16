# Contributing Complex Plugins

This guide is the implementation framework for **complex plugins** in DragonFruit.

Use this path when your plugin requires executable behavior (protocol handlers, upload logic, Tauri integration, native encoders). If your change is data-only, use a simple manifest plugin instead.

---

## 1) Decision: simple or complex?

Choose **complex plugin** if you need one or more of:

- custom network/protocol operations
- custom upload flow or progress semantics
- desktop/runtime behavior in Tauri
- custom container format encoder in native Rust

Choose **simple plugin** if you only need:

- printer preset packs
- material templates
- metadata + assets

---

## 2) Architecture principles

Complex plugin contributions must follow these rules:

1. **Plugin-owned behavior stays in `plugins/<vendor>/...`**
2. **Core app surfaces stay generic** (no vendor hardcoding in shared routes/registries)
3. **Registration is generated, not hand-wired**
4. **Allowlist + integrity checks are required**

---

## 3) Required integration flow

### 3.1 Source of truth

Each complex plugin must provide:

- `plugins/<vendor>/pluginDefinition.ts`
  - default export of `ComplexPluginDefinition`
  - includes `capabilities` block

### 3.2 Allowlist

Add plugin id to:

- `src/config/complex-plugin-allowlist.json`

### 3.3 Generated registration

Generator:

- `scripts/generate-plugin-registry.mjs`

Generated outputs:

- `src/features/plugins/generatedBuiltinComplexPlugins.ts`
- `src/features/plugins/generatedBuiltinComplexPluginNetworkHandlers.ts`
- `src/features/plugins/generatedBuiltinComplexPluginUploadHandlers.ts`
- `src/features/plugins/generatedBuiltinComplexPluginFileTypeHandlers.ts`
- `src-tauri/src/generated_builtin_plugins.rs`
- `rust/dragonfruit-slicing-engine/src/encoders/generated_plugin_encoders.rs`
- `src-tauri/generated_crate_requirements.toml` (audit of all plugin cargo dependencies)

Do not edit generated files manually.

---

## 4) Capability contract and entrypoints

`capabilities` in `pluginDefinition.ts` must match the files you provide.

| Capability flag            | Required file(s)                                                       | Required export                       |
| -------------------------- | ---------------------------------------------------------------------- | ------------------------------------- |
| `networkOperations: true`  | `plugins/<vendor>/network/networkHandlers.ts`                          | `handlePluginNetworkOperation`        |
| `uploadWithProgress: true` | `plugins/<vendor>/network/index.ts`                                    | `uploadPrintJobWithProgress`          |
| `tauriRuntimePlugin: true` | `plugins/<vendor>/rust/plugin.rs` + `plugins/<vendor>/rust/network.rs` | runtime registration/dispatch symbols |
| `slicerEncoder: true`      | `plugins/<vendor>/slicing/rust/encoder_impl.rs`                        | `create_plugin_encoder()`             |
| `fileType: true`           | `plugins/<vendor>/fileTypeHandlers.ts`                                 | `handleFileTypeImport`                |
| `nativeFileType: true`     | `plugins/<vendor>/import/rust/importer_impl.rs`                        | `create_plugin_importer()`            |

If capabilities and files disagree, generation fails intentionally.

### 4.1) File type import capability

Set `fileType: true` when your plugin can import files of a given extension into DragonFruit scenes.

The plugin must:

1. Declare one or more `fileTypes` entries in `pluginDefinition.ts` (see type `PluginFileTypeDefinition` in `complexPluginContracts.ts`).
2. Export `handleFileTypeImport` from `fileTypeHandlers.ts`.

**`pluginDefinition.ts` example** (file-type plugin):

```ts
import type { ComplexPluginDefinition } from "@/features/plugins/complexPluginContracts";

const PLUGIN_DEFINITION: ComplexPluginDefinition = {
  id: "my-format",
  manifest: {
    id: "my-format-builtin",
    name: "My Format",
    version: "0.1.0",
  },
  capabilities: {
    networkOperations: false,
    uploadWithProgress: false,
    slicerEncoder: false,
    tauriRuntimePlugin: false,
    fileType: true,
  },
  fileTypes: [
    {
      fileExtension: ".myf",
      displayName: "My Format Scene",
      isSceneFile: true,
      importWarning: {
        title: "Importing My Format",
        body: "Some details may not import perfectly.",
        storageKey: "dragonfruit.myFormatImportWarningDismissed",
      },
    },
  ],
};

export default PLUGIN_DEFINITION;
```

**`fileTypeHandlers.ts` required shape**:

```ts
import type { PluginFileTypeHandler } from "@/features/plugins/pluginFileTypeBridge";
import type { PluginFileTypeDefinition } from "@/features/plugins/complexPluginContracts";

export const handleFileTypeImport: PluginFileTypeHandler = async (
  file: File,
  fileTypeDefinition: PluginFileTypeDefinition,
) => {
  // Parse and convert the file here.
  // Return success: false with a user-facing error message on failure.
  return {
    success: true,
    payload: {
      /* parsed scene data */
    },
  };
};
```

The host reads `GENERATED_BUILTIN_COMPLEX_PLUGIN_FILE_TYPE_HANDLERS` from the generated registry to dispatch file imports to the correct plugin at runtime. The host also reads the `fileTypes` metadata (from the definition) to build OS-level file picker filters and drive scene file routing.

**Naming rule**: File-type plugin code must use the format's technical acronym (e.g. `LYS`), never brand or product names.

### 4.1.1) Native file type import (optional)

Set `nativeFileType: true` to run the whole import in Rust, the way the app's own STL, 3MF
and STEP loaders do. Rust parses the file, every model stays resident in the native mesh
store (`native-mesh-store.md`), and the frontend receives only store ids and JSON: no mesh
crosses IPC. Use it when a format's meshes are large enough that parsing them in TypeScript
and uploading them costs more than the rest of the import.

The plugin provides:

1. `fileTypes` entries, as in 4.1. They drive the pickers and the routing for both tiers.
2. `plugins/<vendor>/import/rust/importer_impl.rs`, exporting
   `create_plugin_importer() -> Box<dyn NativeFileImporter>`.

The file compiles inside `src-tauri`: the generator includes it with `#[path]` from
`src-tauri/src/generated_builtin_plugins.rs`, so it uses `crate::` paths and that crate's
dependencies. Add no Cargo crate for it.

```rust
use dragonfruit_mesh_core::mesh::IndexedMesh;

use crate::plugin_native_import::{
    NativeFileImporter, NativeImportSource, NativeSceneModel, NativeTransform, NativeVec3,
};

struct MyFormatImporter;

impl NativeFileImporter for MyFormatImporter {
    fn import(&self, source: &NativeImportSource<'_>) -> Result<Vec<NativeSceneModel>, String> {
        let bytes = source.read()?;
        let mesh: IndexedMesh = parse_my_format(&bytes)?;
        let zero = NativeVec3 { x: 0.0, y: 0.0, z: 0.0 };
        Ok(vec![NativeSceneModel {
            model_id: None,
            obj_name: Some(source.file_name().to_string()),
            mesh,
            cavity_triangle_start: None,
            transform: NativeTransform {
                position: zero,
                rotation: zero,
                scale: NativeVec3 { x: 1.0, y: 1.0, z: 1.0 },
            },
            support_data: None,
            mesh_modifiers: None,
            skip_classification: false,
        }])
    }
}

pub fn create_plugin_importer() -> Box<dyn NativeFileImporter> {
    Box::new(MyFormatImporter)
}
```

`NativeImportSource` is `Path` for a file the app opened from disk and `Bytes` for one
without a path (a file out of a zip, a browser drop). `read()` returns the bytes either way;
`file_name()` returns the name.

| `NativeSceneModel` field | Meaning |
| --- | --- |
| `model_id`, `obj_name` | the model's id and name, as a TS payload's `modelId` / `objName` |
| `mesh` | the model's indexed mesh; a hollowed model's shell triangles come first |
| `cavity_triangle_start` | a hollowed model's first cavity triangle; `None` otherwise |
| `transform` | position, rotation (a three.js Euler in radians, order XYZ) and scale |
| `support_data` | DragonFruit's support document, passed through untouched |
| `mesh_modifiers` | the model's `ModelMeshModifiers`, without snapshots |
| `skip_classification` | as a TS payload's `skipClassification` |

**Hollowed models.** Return the baked model: shell triangles `0..start`, cavity triangles
`start..`, the order `mergeCavityIntoShell` gives a TS handler's cavity. Set
`mesh_modifiers.hollowing.enabled` to `true` and leave the snapshots out. The host keeps the
shell and the cavity resident and asks the user whether to bake the hollowing, then writes
the modifier as it does for a TS handler: the cavity snapshot either way (baked in, or kept
for Interior View and a later bake), and the shell snapshot only when the cavity is baked,
so Remove Hollowing has a solid to put back.

The host refuses an import that returns no models, a model without triangles, an index past
the model's vertices, a cavity start outside its triangles, or a cavity without an enabled
hollowing modifier. It replaces non-finite coordinates with 0, as the app's loaders do.

**Threading.** `import` runs on the mesh pool (`mesh_pool()` in `src-tauri/src/mesh_pool.rs`),
so a `par_iter` inside it spreads over that pool. Never hold a lock across a rayon call: a
waiting pool thread can pick up another import that needs the same lock.

**Web build.** Native import is desktop only. A plugin that also sets `fileType: true` and
ships `fileTypeHandlers.ts` serves the web build from its TS handler; on desktop the Rust
importer runs. Without `fileType`, the web build refuses the file with
`<display name> import needs the desktop app.`

---

### 4.2) Scene payloads in a slice job (optional)

A format sometimes needs data the app owns rather than data a setting names - LUMEN's
`embedVoxlScene` wants the editor scene serialized into the file. Declare the pair in
`pluginDefinition.ts` and the host bakes it:

```ts
jobMetadataPayloads: [
  {
    settingPath: 'lumen.embedVoxlScene',   // merged-settings metadataPath; `true` asks for it
    payloadPath: 'lumen.voxlSceneBase64',  // metadata path the base64 payload lands on
    payload: 'voxl-scene',                 // the kind of payload; the host implements the kinds it knows
  },
],
```

Notes:

- The host owns the kinds. `voxl-scene` is the serialized editor scene (VOXL V2 bytes,
  base64) and is the only kind today; a kind a build does not implement is skipped, so a
  plugin may declare something newer than the app without failing the slice.
- The bake is best-effort: a setting that is off, no models to serialize, or a
  serialization failure all leave the metadata unchanged rather than half-written. Your
  encoder decides what a missing payload means for a job - LUMEN refuses one whose
  setting asked for a scene it did not receive.
- No host code names your plugin: the declaration is data.

### 4.3) Output file types and shell thumbnails (optional)

A format the plugin *writes* can declare itself, which is what gives it a thumbnail in
Explorer, Finder and the freedesktop file managers without any host code naming it.
Add `outputFileTypes.json` beside `pluginDefinition.ts`:

```json
[
  {
    "fileExtension": ".example",
    "mimeType": "application/vnd.example.print",
    "uti": "org.openresinalliance.example",
    "displayName": "Example Print",
    "thumbnail": {
      "magic": "EXMP",
      "version": { "type": "u32", "at": 4, "equals": 1 },
      "directory": {
        "offset": { "type": "u64", "at": 8 },
        "count": { "type": "u32", "at": 16 },
        "entrySize": 32
      },
      "entry": {
        "type": { "at": 0 },
        "offset": { "type": "u64", "at": 4 },
        "size": [{ "type": "u64", "at": 20 }, { "type": "u64", "at": 12 }],
        "flags": { "type": "u32", "at": 28, "sealedBit": 4, "roleMask": 15, "roleOrder": [1, 0, 2, 3] }
      },
      "previewChunks": ["PREV"],
      "payload": { "encoding": "png" },
      "trailer": { "magic": "LEND", "size": 8 }
    }
  }
]
```

The `thumbnail` locator is the grammar the native providers interpret - the type in
`PluginThumbnailLocator` (`complexPluginContracts.ts`) is its schema, and
`src/config/core-output-file-types.json` is the core `.voxl` declaration to copy from.
In short: a magic, an optional version gate, where the chunk table is (fixed, or a
field in the header), how its entries are laid out, which chunk types hold a preview,
and how to get a PNG out of the payload - stored in the chunk, or base64 inside its
JSON, optionally zlib-compressed, optionally ranked by a role in the entry flags.

Notes:

- **The registry generator validates the declaration** (field widths and offsets, role
  handling, payload encoding, duplicate extensions across plugins) and compiles it into
  the table the providers read. Run `npm run generate:plugin-registry`, which the build
  hooks already do.
- **It has to be data, not code.** The macOS QuickLook extension cannot spawn a process,
  so a plugin's preview is found by interpreting this grammar in the provider - a
  format whose preview must be *computed* rather than found (a mask rendered on the
  fly, a vendor pixel format) cannot be described here and is not supported yet.
- **A preview is a `PREV`-style chunk of PNG bytes.** If the format stores several,
  list their roles in `roleOrder` and the largest is used; if a payload can be sealed,
  name `sealedBit` and sealed previews are skipped rather than failed on.
- The Windows class, the QuickLook plist and the Linux MIME/thumbnailer entry are all
  generated from these declarations, so nothing else has to change to ship a new one.
- **The file association stays the app's.** These declarations drive the *preview* and
  the type identifiers; which application opens a file is the app's own statement about
  itself, and lives in its `bundle.fileAssociations` (`src-tauri/tauri.conf.json`).

### 4.4) Multiple container formats per plugin (optional)

If your plugin supports multiple container formats (e.g., Anycubic with both AFF and AZFF), provide:

- `plugins/<vendor>/slicing/formats.json`
  - Schema: object mapping format type names to metadata
  - Each format lists supported file extensions
  - Generator validates extensions match registered encoder outputs
  - Optional: rich metadata (displayName, version, notes)

**Example** (`plugins/anycubic/slicing/formats.json`):

```json
{
  "AFF": {
    "extensions": [".aff", ".pmwb"],
    "displayName": "Anycubic AFF Format",
    "version": "1.0",
    "notes": "Standard AFF container format for Anycubic printers"
  },
  "AZFF": {
    "extensions": [".azff"],
    "displayName": "Anycubic AZFF (Enhanced)",
    "version": "2.0",
    "notes": "Enhanced AZFF format with improved compression"
  }
}
```

**Encoder function signature** (Rust):

```rust
pub fn create_plugin_encoder() -> Vec<Box<dyn FormatEncoder>> {
    vec![
        Box::new(AffPluginEncoder),
        Box::new(AzffPluginEncoder),
    ]
}
```

The function returns multiple encoder instances, one per format. Each encoder's `output_format()` method must match at least one extension in `formats.json`.

### 4.5) Required Cargo crates for slicer encoder (optional)

If your encoder implementation requires extra Rust crates beyond the core `dragonfruit-slicing-engine` deps, declare them in:

- `plugins/<vendor>/slicing/rust/requiredCrates.toml`
  - Schema: TOML matching Cargo.toml `[dependencies]` and `[optional-dependencies]` sections
  - A dependency is either a version spec (`ndarray = "0.15"`) or a path into your own
    checkout (`my-crate = { path = "../rust/my-crate" }`), relative to the file that
    declares it — for a crate that is not on crates.io, such as a reference encoder that
    ships with the plugin. Path dependencies are not version-checked; the path has to
    exist at generation time.
  - Generator validates version conflicts (strict: incompatible versions will fail the build)
  - Generator auto-merges into `dragonfruit-slicing-engine/Cargo.toml`, rewriting a
    declared path so it resolves from the engine crate
  - All declared crates become available to encoder code via `use ...`

**Example** (`plugins/anycubic/slicing/rust/requiredCrates.toml`):

```toml
[dependencies]
imageproc = { version = "0.23", features = ["image-hashing"] }
ndarray = "0.15"
numpy = { version = "0.20", optional = true }

[optional-dependencies]
gpu-utils = "1.2"

[features]
default = []
cuda-support = ["gpu-utils"]

[notes]
purpose = "Image processing and optional GPU support for AFF rendering"
minimum-rust = "1.75"
```

**Encoder code can then use** (within `encoder_impl.rs`):

```rust
use imageproc::processing;
use ndarray::Array2D;

pub fn create_plugin_encoder() -> Vec<Box<dyn FormatEncoder>> {
    vec![Box::new(AffPluginEncoder)]
}
```

**Version conflict resolution**: If two plugins declare the same crate with different versions, generator will fail with a clear error. Plugins must coordinate on compatible versions or be in separate builds.

---

## 5) Minimal template

`plugins/<vendor>/pluginDefinition.ts`:

```ts
import type { ComplexPluginDefinition } from "@/features/plugins/complexPluginContracts";

const PLUGIN_DEFINITION: ComplexPluginDefinition = {
  id: "<vendor-id>",
  manifest: {
    id: "<vendor-id>-builtin",
    name: "<Vendor Plugin>",
    version: "0.1.0",
  },
  capabilities: {
    networkOperations: false,
    uploadWithProgress: false,
    slicerEncoder: false,
    tauriRuntimePlugin: false,
    fileType: false,
  },
};

export default PLUGIN_DEFINITION;
```

---

## 6) Validation commands (required)

Run these before opening a PR:

1. `npm run generate:plugin-registry`
2. `npm run check:plugin-allowlist`
3. `npm run check:generated-plugin-registry`
4. `cargo check --manifest-path rust/dragonfruit-slicing-engine/Cargo.toml` (validates cargo crate merges)
5. `npm run build`
6. `cargo check --manifest-path src-tauri/Cargo.toml`

Optional but recommended:

- `npm test`

---

## 7) Error matrix (generator failures)

| Error pattern                                                                       | Meaning                                                                                         | Fix                                                                                             |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `Discovered plugin(s) not in allowlist`                                             | Plugin folder contains `pluginDefinition.ts` but ID is missing from allowlist                   | Add ID to `src/config/complex-plugin-allowlist.json`                                            |
| `Warning: allowlisted plugin(s) missing locally`                                    | Allowlist includes plugin IDs whose local sources are absent (often missing submodule checkout) | Initialize submodules to validate those plugins locally; CI should run with full plugin sources |
| `must declare a capabilities block`                                                 | Plugin definition omits `capabilities`                                                          | Add `capabilities` object                                                                       |
| `declares networkOperations=true but is missing network/networkHandlers.ts`         | Capability/file mismatch                                                                        | Add file or set capability false                                                                |
| `has network/networkHandlers.ts but capabilities.networkOperations is not true`     | Extra file for disabled capability                                                              | Set capability true or remove file                                                              |
| `declares uploadWithProgress=true but is missing network/index.ts`                  | Capability/file mismatch                                                                        | Add file or set capability false                                                                |
| `declares slicerEncoder=true but is missing slicing/rust/encoder_impl.rs`           | Capability/file mismatch                                                                        | Add file or set capability false                                                                |
| `declares tauriRuntimePlugin=true but is missing rust/plugin.rs or rust/network.rs` | Capability/file mismatch                                                                        | Add both files or set capability false                                                          |
| `declares fileType=true but is missing fileTypeHandlers.ts`                         | Capability/file mismatch                                                                        | Add `fileTypeHandlers.ts` or set capability false                                               |
| `has fileTypeHandlers.ts but capabilities.fileType is not true`                     | Extra file for disabled capability                                                              | Set `fileType: true` or remove the file                                                         |
| `formats.json exists but is not valid JSON`                                         | Malformed JSON in formats.json                                                                  | Fix JSON syntax                                                                                 |
| `formats.json declares extensions not matching any encoder output_format()`         | Extension in formats.json has no corresponding encoder                                          | Add encoder or remove extension from formats.json                                               |
| `create_plugin_encoder() declares slicerEncoder=true but returns no encoders`       | Encoder function returns empty vec                                                              | Return at least one encoder instance                                                            |
| `requiredCrates.toml exists but is not valid TOML`                                  | Malformed TOML in requiredCrates.toml                                                           | Fix TOML syntax (test with `toml-cli`)                                                          |
| `requiredCrates.toml: crate X version conflict (plugin A: 0.5, plugin B: 0.6)`      | Two plugins declare same crate with incompatible versions                                       | Coordinate plugin versions or split into separate builds                                        |
| `requiredCrates.toml declares crate with invalid semver`                            | Version string not valid semver (e.g., `latest`)                                                | Use explicit version constraint (e.g., `^1.0` or `0.5`), or `{ path = "…" }` for a local crate |
| `requiredCrates.toml: crate X has an empty path`                                     | `{ path = "" }` declares nothing                                                                | Point it at the crate directory                                                                  |
| `requiredCrates.toml: crate X is an inline table this registry understands only as { path = "..." }` | An inline table with keys the generator does not support (e.g. `features`)       | Declare a plain version spec, or move the features into the crate's own manifest                 |

---

## 8) Safety requirements

Complex plugin PRs must preserve DragonFruit’s safety guarantees:

- no runtime code fetching/eval
- no untrusted binary execution paths
- strict input validation on network and file boundaries
- explicit timeout/error handling in protocol operations

---

## 9) PR checklist

Before requesting review:

- [ ] Plugin logic is isolated under `plugins/<vendor>/...`
- [ ] `pluginDefinition.ts` exists, default-exports, and declares capabilities
- [ ] Plugin ID is allowlisted
- [ ] If `fileType: true`: `fileTypeHandlers.ts` exists and exports `handleFileTypeImport`; at least one entry in `pluginDefinition.ts` `fileTypes` array
- [ ] If `slicerEncoder: true`: `encoder_impl.rs` exists and `create_plugin_encoder()` function is properly exported
- [ ] If supporting multiple formats: `formats.json` exists and all extensions have matching encoders
- [ ] If using extra cargo crates: `requiredCrates.toml` exists (if needed) and is valid TOML with semver versions
- [ ] Generated registries are up-to-date and committed
- [ ] No vendor hardcoding leaked into generic app routes/registries
- [ ] Docs updated ([Plugin Framework](plugins-framework.md) + plugin-local README)
- [ ] Validation commands pass

---

## 10) Review expectations

Reviewers will evaluate:

- architectural isolation and maintainability
- compatibility with generated registration framework
- safety and failure semantics
- clarity of docs and migration impact
- regression risk against existing plugins

---

## 11) Useful references

- Framework overview: [Plugin Framework](plugins-framework.md)
- Athena reference implementation: `plugins/athena/README.md`
- Generic plugin network route: `src/app/api/network/plugin/route.ts`
- Plugin settings UI: `src/components/settings/PluginsSettingsTab.tsx`
- Tauri plugin registry: `src-tauri/src/plugin_registry.rs`
