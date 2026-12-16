//! Imports a compiled-in plugin's file type in Rust. The plugin parses the file; the host
//! sanitises each model, splits a hollowed one into shell and cavity, and keeps every mesh
//! resident under one lease, so the frontend receives mesh ids and JSON only.
//! `docs/dev/plugins-complex-contributing.md` has the contract.
//!
//! The work is in plain functions over a `MeshStore`, so `cargo test` drives it without Tauri.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use dragonfruit_mesh_core::mesh::IndexedMesh;
use dragonfruit_mesh_core::mesh_ops;
use rayon::prelude::*;
use serde::Serialize;
use serde_json::value::RawValue;
use tauri::ipc::{InvokeBody, Request};

use crate::mesh_pool::on_mesh_pool;
use crate::mesh_resident::ResidentBody;
use crate::mesh_store::{self, Entry, MeshStore, Owner};

/// The file a native importer reads.
pub enum NativeImportSource<'a> {
    Path(&'a Path),
    Bytes { file_name: &'a str, bytes: &'a [u8] },
}

// Called and built by plugin importers, of which a build may have none.
#[allow(dead_code)]
impl NativeImportSource<'_> {
    /// The file's name, `""` when the path has none.
    pub fn file_name(&self) -> &str {
        match self {
            Self::Path(path) => path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(""),
            Self::Bytes { file_name, .. } => file_name,
        }
    }

    pub fn read(&self) -> Result<Cow<'_, [u8]>, String> {
        match self {
            Self::Path(path) => std::fs::read(path)
                .map(Cow::Owned)
                .map_err(|e| format!("read {}: {e}", path.display())),
            Self::Bytes { bytes, .. } => Ok(Cow::Borrowed(bytes)),
        }
    }
}

/// Runs on the mesh pool: `par_iter` inside an import spreads over it.
pub trait NativeFileImporter: Send + Sync {
    fn import(&self, source: &NativeImportSource<'_>) -> Result<Vec<NativeSceneModel>, String>;
}

#[allow(dead_code)]
pub struct NativeSceneModel {
    pub model_id: Option<String>,
    pub obj_name: Option<String>,
    /// Shell triangles first; a hollowed model's cavity triangles follow from `cavity_triangle_start`.
    pub mesh: IndexedMesh,
    pub cavity_triangle_start: Option<usize>,
    pub transform: NativeTransform,
    /// DragonFruit's support document (`DragonfruitImportFormat`), passed through.
    pub support_data: Option<Box<RawValue>>,
    /// `ModelMeshModifiers` without snapshots; the host writes the hollowing snapshots.
    pub mesh_modifiers: Option<serde_json::Value>,
    pub skip_classification: bool,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct NativeVec3 {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

/// `rotation` is a three.js Euler in radians, order XYZ.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct NativeTransform {
    pub position: NativeVec3,
    pub rotation: NativeVec3,
    pub scale: NativeVec3,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeImportResponse {
    lease_id: String,
    models: Vec<NativeImportedModel>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeImportedModel {
    mesh_id: String,
    vertex_count: usize,
    triangle_count: usize,
    repaired_floats: u32,
    shell: Option<ResidentBody>,
    cavity: Option<ResidentBody>,
    model_id: Option<String>,
    obj_name: Option<String>,
    transform: NativeTransform,
    support_data: Option<Box<RawValue>>,
    mesh_modifiers: Option<serde_json::Value>,
    skip_classification: bool,
}

/// A validated model with its shell and cavity split out, before anything is stored.
struct PreparedModel {
    model: NativeSceneModel,
    repaired_floats: u32,
    shell_and_cavity: Option<(IndexedMesh, IndexedMesh)>,
}

/// Every id an import put, leased; released and dropped unless the import finished.
struct LeaseGuard<'a> {
    store: &'a MeshStore,
    owner: Owner,
    lease_id: String,
    ids: Vec<String>,
    armed: bool,
}

impl<'a> LeaseGuard<'a> {
    fn new(store: &'a MeshStore, owner: Owner) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self {
            store,
            owner,
            lease_id: format!("plugin-import:{}", NEXT.fetch_add(1, Ordering::Relaxed)),
            ids: Vec::new(),
            armed: true,
        }
    }

    /// Stores `mesh` and leases it before a later put can evict it.
    fn keep(&mut self, mesh: IndexedMesh) -> Result<ResidentBody, String> {
        let (vertex_count, triangle_count) = (mesh.positions.len(), mesh.triangles.len());
        let mesh_id = self
            .store
            .put(self.owner.clone(), Entry::Indexed(Arc::new(mesh)));
        self.ids.push(mesh_id.clone());
        let missing = self
            .store
            .lease(&self.lease_id, self.owner.clone(), &[&mesh_id]);
        if !missing.is_empty() {
            return Err(format!(
                "plugin import: {mesh_id} was evicted before its lease"
            ));
        }
        Ok(ResidentBody {
            mesh_id,
            vertex_count,
            triangle_count,
        })
    }

    fn disarm(mut self) -> String {
        self.armed = false;
        std::mem::take(&mut self.lease_id)
    }
}

impl Drop for LeaseGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.store.release_lease(&self.lease_id);
            self.store.drop_ids(&self.ids);
        }
    }
}

/// Runs `importer` and keeps its models resident for `owner` under one lease, which the
/// frontend releases once it has prepared them.
pub(crate) fn import_resident(
    store: &MeshStore,
    owner: &Owner,
    plugin_id: &str,
    importer: &dyn NativeFileImporter,
    source: &NativeImportSource<'_>,
) -> Result<NativeImportResponse, String> {
    let models = importer.import(source)?;
    if models.is_empty() {
        return Err(format!("plugin '{plugin_id}' returned no models"));
    }
    let mut lease = LeaseGuard::new(store, owner.clone());
    let mut imported = Vec::with_capacity(models.len());
    // Bounded chunks, so the store can pack earlier models while later ones are prepared.
    let chunk = rayon::current_num_threads().max(1);
    let mut models = models.into_iter().enumerate();
    loop {
        let batch: Vec<_> = models.by_ref().take(chunk).collect();
        if batch.is_empty() {
            break;
        }
        let prepared = batch
            .into_par_iter()
            .map(|(index, model)| prepare(plugin_id, index, model))
            .collect::<Result<Vec<_>, _>>()?;
        for PreparedModel {
            model,
            repaired_floats,
            shell_and_cavity,
        } in prepared
        {
            let body = lease.keep(model.mesh)?;
            let (shell, cavity) = match shell_and_cavity {
                Some((shell, cavity)) => (Some(lease.keep(shell)?), Some(lease.keep(cavity)?)),
                None => (None, None),
            };
            imported.push(NativeImportedModel {
                mesh_id: body.mesh_id,
                vertex_count: body.vertex_count,
                triangle_count: body.triangle_count,
                repaired_floats,
                shell,
                cavity,
                model_id: model.model_id,
                obj_name: model.obj_name,
                transform: model.transform,
                support_data: model.support_data,
                mesh_modifiers: model.mesh_modifiers,
                skip_classification: model.skip_classification,
            });
        }
    }
    Ok(NativeImportResponse {
        lease_id: lease.disarm(),
        models: imported,
    })
}

fn prepare(
    plugin_id: &str,
    index: usize,
    mut model: NativeSceneModel,
) -> Result<PreparedModel, String> {
    let vertices = model.mesh.positions.len();
    let triangles = model.mesh.triangles.len();
    if triangles == 0 {
        return Err(format!(
            "plugin '{plugin_id}' returned model {index} without triangles"
        ));
    }
    if model
        .mesh
        .triangles
        .iter()
        .flatten()
        .any(|&vertex| vertex as usize >= vertices)
    {
        return Err(format!(
            "plugin '{plugin_id}' returned model {index} with an index past its {vertices} vertices"
        ));
    }
    let repaired_floats = mesh_ops::sanitize_non_finite(&mut model.mesh);
    let shell_and_cavity = match model.cavity_triangle_start {
        None => None,
        Some(start) => {
            if start == 0 || start >= triangles {
                return Err(format!(
                    "plugin '{plugin_id}' returned model {index} with a cavity start outside its {triangles} triangles"
                ));
            }
            let hollowing_enabled = model
                .mesh_modifiers
                .as_ref()
                .and_then(|modifiers| modifiers.pointer("/hollowing/enabled"))
                == Some(&serde_json::Value::Bool(true));
            if !hollowing_enabled {
                return Err(format!(
                    "plugin '{plugin_id}' returned model {index} with a cavity but no enabled hollowing modifier"
                ));
            }
            Some((
                mesh_ops::extract_triangle_range(&model.mesh, 0, start),
                mesh_ops::extract_triangle_range(&model.mesh, start, triangles),
            ))
        }
    };
    Ok(PreparedModel {
        model,
        repaired_floats,
        shell_and_cavity,
    })
}

fn registered(plugin_id: &str) -> Result<&'static dyn NativeFileImporter, String> {
    static IMPORTERS: OnceLock<HashMap<&'static str, Box<dyn NativeFileImporter>>> =
        OnceLock::new();
    IMPORTERS
        .get_or_init(|| {
            crate::plugin_registry::generated_native_importers()
                .into_iter()
                .collect()
        })
        .get(plugin_id)
        .map(|importer| &**importer)
        .ok_or_else(|| format!("plugin '{plugin_id}' has no native importer"))
}

fn import_json(
    plugin_id: &str,
    owner: &Owner,
    source: &NativeImportSource<'_>,
) -> Result<String, String> {
    let response = import_resident(
        mesh_store::global(),
        owner,
        plugin_id,
        registered(plugin_id)?,
        source,
    )?;
    serde_json::to_string(&response).map_err(|e| format!("serialize plugin import: {e}"))
}

/// Imports the file at `path` with `pluginId`'s native importer for `clientId`. Returns a
/// `NativeImportResponse` as JSON; the frontend releases its `leaseId`.
#[tauri::command]
pub async fn plugin_native_import(
    plugin_id: String,
    path: String,
    client_id: String,
) -> Result<String, String> {
    let owner = Owner::client(&client_id, "plugin_native_import")?;
    on_mesh_pool("plugin_native_import", move || {
        import_json(
            &plugin_id,
            &owner,
            &NativeImportSource::Path(Path::new(&path)),
        )
    })
    .await
}

/// `plugin_native_import` for a file's bytes sent as the raw request body. The plugin rides in
/// `x-plugin-id`, the percent-encoded file name in `x-file-name`, the client in
/// `x-mesh-client-id`.
#[tauri::command]
pub async fn plugin_native_import_bytes(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("plugin_native_import_bytes expects a raw binary body".into());
    };
    let header = |name: &str| -> Result<String, String> {
        let value = request
            .headers()
            .get(name)
            .ok_or_else(|| format!("missing {name} header"))?;
        let text = value
            .to_str()
            .map_err(|error| format!("invalid {name} header: {error}"))?;
        Ok(percent_encoding::percent_decode_str(text)
            .decode_utf8()
            .map_err(|error| format!("invalid {name} header: {error}"))?
            .into_owned())
    };
    let plugin_id = header("x-plugin-id")?;
    let file_name = header("x-file-name")?;
    let owner = Owner::client(
        &header(crate::mesh_store_ipc::CLIENT_ID_HEADER)?,
        "plugin_native_import_bytes",
    )?;
    // `Request` only lends its body.
    let bytes = bytes.clone();
    on_mesh_pool("plugin_native_import_bytes", move || {
        import_json(
            &plugin_id,
            &owner,
            &NativeImportSource::Bytes {
                file_name: &file_name,
                bytes: &bytes,
            },
        )
    })
    .await
}

/// A stored mesh's triangle corners in the layout `snapshotGeometryPositions` encodes.
#[tauri::command]
pub async fn mesh_store_snapshot_bytes(mesh_id: String) -> Result<tauri::ipc::Response, String> {
    crate::mesh_resident::blocking("mesh_store_snapshot_bytes", move || {
        let mesh = mesh_store::global().get_indexed(&mesh_id)?;
        Ok(tauri::ipc::Response::new(corner_bytes(&mesh)))
    })
    .await
}

/// Each triangle's three corners in order, as little-endian `f32` x, y, z.
pub(crate) fn corner_bytes(mesh: &IndexedMesh) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(mesh.triangles.len() * 36);
    for triangle in &mesh.triangles {
        for &vertex in triangle {
            let p = mesh.positions[vertex as usize];
            for value in [p.x, p.y, p.z] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_mesh_core::mesh::Vec3;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    fn client() -> Owner {
        Owner::Frontend("native-import-test".into())
    }

    fn tetra(offset: f32) -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(offset, 0.0, 0.0),
                Vec3::new(offset + 2.0, 0.5, 0.25),
                Vec3::new(offset + 0.5, 3.0, 0.75),
                Vec3::new(offset + 0.25, 0.5, 4.0),
            ],
            triangles: vec![[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]],
        }
    }

    fn vec3(x: f64, y: f64, z: f64) -> NativeVec3 {
        NativeVec3 { x, y, z }
    }

    fn model(offset: f32) -> NativeSceneModel {
        NativeSceneModel {
            model_id: None,
            obj_name: None,
            mesh: tetra(offset),
            cavity_triangle_start: None,
            transform: NativeTransform {
                position: vec3(0.0, 0.0, 0.0),
                rotation: vec3(0.0, 0.0, 0.0),
                scale: vec3(1.0, 1.0, 1.0),
            },
            support_data: None,
            mesh_modifiers: None,
            skip_classification: false,
        }
    }

    fn hollowed(offset: f32) -> NativeSceneModel {
        NativeSceneModel {
            cavity_triangle_start: Some(2),
            mesh_modifiers: Some(json!({ "hollowing": { "enabled": true, "mode": "cavity" } })),
            ..model(offset)
        }
    }

    /// Hands back the models it was built with.
    struct Returns(Mutex<Option<Vec<NativeSceneModel>>>);

    impl NativeFileImporter for Returns {
        fn import(&self, _: &NativeImportSource<'_>) -> Result<Vec<NativeSceneModel>, String> {
            Ok(self.0.lock().unwrap().take().unwrap_or_default())
        }
    }

    fn import(
        store: &MeshStore,
        models: Vec<NativeSceneModel>,
    ) -> Result<NativeImportResponse, String> {
        let source = NativeImportSource::Bytes {
            file_name: "scene.zzp",
            bytes: &[],
        };
        import_resident(
            store,
            &client(),
            "probe",
            &Returns(Mutex::new(Some(models))),
            &source,
        )
    }

    #[test]
    fn a_hollowed_model_keeps_its_shell_and_cavity_resident() {
        let store = MeshStore::new(1 << 20);
        let support = r#"{"roots":[{"id":"r1","tip":[1.5,2,3]}],"v":2}"#;
        let first = NativeSceneModel {
            model_id: Some("a".into()),
            transform: NativeTransform {
                position: vec3(1.0, 2.0, 3.0),
                rotation: vec3(0.0, 0.5, 0.0),
                scale: vec3(1.0, 1.0, 1.0),
            },
            support_data: Some(RawValue::from_string(support.into()).unwrap()),
            ..hollowed(0.0)
        };
        let response = import(&store, vec![first, model(5.0)]).unwrap();
        let text = serde_json::to_string(&response).unwrap();
        assert!(
            text.contains(support),
            "supportData passes through as written"
        );
        assert!(!text.contains("Base64"), "{text}");
        let json: Value = serde_json::from_str(&text).unwrap();
        assert!(json["leaseId"]
            .as_str()
            .unwrap()
            .starts_with("plugin-import:"));

        let hollow = &json["models"][0];
        assert_eq!(hollow["triangleCount"], 4);
        assert_eq!(hollow["shell"]["triangleCount"], 2);
        assert_eq!(hollow["cavity"]["triangleCount"], 2);
        assert_eq!(hollow["modelId"], "a");
        assert_eq!(hollow["objName"], Value::Null);
        assert_eq!(
            hollow["meshModifiers"],
            json!({ "hollowing": { "enabled": true, "mode": "cavity" } })
        );
        assert_eq!(
            hollow["transform"],
            json!({
                "position": { "x": 1.0, "y": 2.0, "z": 3.0 },
                "rotation": { "x": 0.0, "y": 0.5, "z": 0.0 },
                "scale": { "x": 1.0, "y": 1.0, "z": 1.0 },
            })
        );
        for id in [
            &hollow["meshId"],
            &hollow["shell"]["meshId"],
            &hollow["cavity"]["meshId"],
        ] {
            store.get_indexed(id.as_str().unwrap()).unwrap();
        }

        let cavity = store
            .get_indexed(hollow["cavity"]["meshId"].as_str().unwrap())
            .unwrap();
        let source = tetra(0.0);
        let expected: Vec<u8> = source.triangles[2..4]
            .iter()
            .flatten()
            .flat_map(|&v| {
                let p = source.positions[v as usize];
                [p.x, p.y, p.z]
            })
            .flat_map(f32::to_le_bytes)
            .collect();
        assert_eq!(expected.len(), 72);
        assert_eq!(corner_bytes(&cavity), expected);

        let plain = &json["models"][1];
        assert_eq!(plain["shell"], Value::Null);
        assert_eq!(plain["cavity"], Value::Null);
        assert_eq!(store.stats().entries, 4);
    }

    #[test]
    fn leased_models_are_packed_rather_than_evicted_under_pressure() {
        let store = MeshStore::new(400);
        let response = import(&store, vec![hollowed(0.0), model(5.0)]).unwrap();
        store.put(client(), Entry::Buffer(vec![0; 4096]));
        let stats = store.stats();
        assert_eq!(stats.evictions, 0);
        assert!(stats.packs > 0, "{stats:?}");
        for model in &response.models {
            store.get_indexed(&model.mesh_id).unwrap();
            for part in model.shell.iter().chain(&model.cavity) {
                store.get_indexed(&part.mesh_id).unwrap();
            }
        }
    }

    #[test]
    fn a_failed_import_releases_its_lease_and_drops_what_it_stored() {
        let store = MeshStore::new(1 << 20);
        // More good models than one prepared chunk, so some are stored before the bad one.
        let good = rayon::current_num_threads() + 1;
        let mut models: Vec<_> = (0..good).map(|i| model(i as f32 * 5.0)).collect();
        let mut bad = model(0.0);
        bad.mesh.triangles[1] = [0, 1, 9];
        models.push(bad);
        let error = import(&store, models).unwrap_err();
        assert_eq!(
            error,
            format!("plugin 'probe' returned model {good} with an index past its 4 vertices")
        );
        assert_eq!(store.stats().entries, 0);
    }

    #[test]
    fn a_malformed_model_is_refused_with_its_reason() {
        let store = MeshStore::new(1 << 20);
        let refused = |models: Vec<NativeSceneModel>| import(&store, models).unwrap_err();

        assert_eq!(refused(vec![]), "plugin 'probe' returned no models");

        let mut empty = model(0.0);
        empty.mesh.triangles.clear();
        assert_eq!(
            refused(vec![empty]),
            "plugin 'probe' returned model 0 without triangles"
        );

        let mut past = model(0.0);
        past.mesh.triangles[2] = [1, 7, 3];
        assert_eq!(
            refused(vec![model(5.0), past]),
            "plugin 'probe' returned model 1 with an index past its 4 vertices"
        );

        for start in [0, 4] {
            let outside = NativeSceneModel {
                cavity_triangle_start: Some(start),
                ..hollowed(0.0)
            };
            assert_eq!(
                refused(vec![outside]),
                "plugin 'probe' returned model 0 with a cavity start outside its 4 triangles"
            );
        }

        for modifiers in [None, Some(json!({ "hollowing": { "enabled": false } }))] {
            let disabled = NativeSceneModel {
                mesh_modifiers: modifiers,
                ..hollowed(0.0)
            };
            assert_eq!(
                refused(vec![disabled]),
                "plugin 'probe' returned model 0 with a cavity but no enabled hollowing modifier"
            );
        }

        assert_eq!(store.stats().entries, 0);
        assert_eq!(
            registered("probe").err().unwrap(),
            "plugin 'probe' has no native importer"
        );
    }
}
