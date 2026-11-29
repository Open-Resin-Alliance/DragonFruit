//! Control messages. These are the only shapes either side may send today.
//!
//! Wire shape is JSON with a `type` tag, camelCase fields:
//!
//! ```json
//! {"type":"hello","proto":1,"transport":"shm","appVersion":"0.4.0"}
//! {"type":"ready","pluginId":"printbio.multimaterial","version":"0.1.0-p0",
//!  "capabilities":["slicerEncoder"],"formats":[{"ext":".pbm"}]}
//! {"type":"shutdown"}
//! {"type":"error","code":"unsupported-protocol","message":"…"}
//! ```

use serde::{Deserialize, Serialize};

use crate::ring::SlotKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Capability {
    SlicerEncoder,
    NetworkOperations,
    FileType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Transport {
    /// Bulk bytes cross the shared ring; the pipe carries control only.
    Shm,
    /// Bulk bytes cross the pipe as `Bulk` frames.
    Pipe,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatDecl {
    /// Extension the encoder claims, leading dot: `.pbm`.
    pub ext: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HostMessage {
    #[serde(rename_all = "camelCase")]
    Hello {
        proto: u32,
        transport: Transport,
        app_version: String,
    },
    Shutdown,
    /// One network operation. `id` is the host's correlation id; the answer is a
    /// `networkResult` carrying the same id.
    #[serde(rename_all = "camelCase")]
    Network {
        id: u64,
        request: serde_json::Value,
    },
    /// Starts an encode session. `layers` is the total the host will send; the
    /// session ends when the host sends `encodeEnd`, not when a count is reached.
    #[serde(rename_all = "camelCase")]
    EncodeBegin {
        id: u64,
        format: String,
        layers: u32,
        job: serde_json::Value,
    },
    /// One rasterised layer, published into ring slot `slot`.
    #[serde(rename_all = "camelCase")]
    EncodeLayer {
        id: u64,
        index: u32,
        /// Which tank the layer prints from; absent on protocol-1 hosts, which
        /// only ever sent Tank 1.
        #[serde(default)]
        tank: u32,
        slot: u32,
        kind: SlotKind,
        bytes: u64,
    },
    /// Finalises a session: the plugin writes its container to `output`.
    #[serde(rename_all = "camelCase")]
    EncodeEnd {
        id: u64,
        output: String,
    },
    #[serde(rename_all = "camelCase")]
    EncodeCancel {
        id: u64,
    },
    /// Asks for one layer's preview from an encoded file. The answer is a
    /// `previewPng` header followed by a bulk frame holding the PNG.
    #[serde(rename_all = "camelCase")]
    Preview {
        id: u64,
        path: String,
        layer: u32,
    },
    /// Asks for one layer's per-tank preview PNGs from a multi-tank file.
    /// The answer is a `previewTankPngs` header followed by one bulk frame per
    /// declared tank entry.
    #[serde(rename_all = "camelCase")]
    PreviewTanks {
        id: u64,
        path: String,
        layer: u32,
    },
    /// Open a file the manifest declares. `output` is a path the host created;
    /// write the scene container there.
    #[serde(rename_all = "camelCase")]
    Import {
        id: u64,
        input: String,
        output: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTankEntry {
    pub tank: u32,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PluginMessage {
    #[serde(rename_all = "camelCase")]
    Ready {
        plugin_id: String,
        version: String,
        capabilities: Vec<Capability>,
        formats: Vec<FormatDecl>,
    },
    #[serde(rename_all = "camelCase")]
    NetworkResult {
        id: u64,
        status: u16,
        body: serde_json::Value,
    },
    /// A slot is consumed and the host may reuse it.
    #[serde(rename_all = "camelCase")]
    SlotFree { slot: u32 },
    #[serde(rename_all = "camelCase")]
    Progress { id: u64, done: u32, total: u32 },
    #[serde(rename_all = "camelCase")]
    EncodeDone { id: u64, path: String, bytes: u64 },
    #[serde(rename_all = "camelCase")]
    EncodeCancelled { id: u64 },
    #[serde(rename_all = "camelCase")]
    ImportDone { id: u64, path: String },
    #[serde(rename_all = "camelCase")]
    PreviewPng { id: u64, bytes: u64 },
    #[serde(rename_all = "camelCase")]
    PreviewTankPngs {
        id: u64,
        tanks: Vec<PreviewTankEntry>,
    },
    #[serde(rename_all = "camelCase")]
    Error { code: String, message: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_uses_the_wire_casing() {
        let hello = HostMessage::Hello {
            proto: 1,
            transport: Transport::Shm,
            app_version: "0.4.0".to_string(),
        };
        let json = serde_json::to_string(&hello).expect("serialize");
        assert_eq!(
            json,
            r#"{"type":"hello","proto":1,"transport":"shm","appVersion":"0.4.0"}"#
        );
        assert_eq!(serde_json::from_str::<HostMessage>(&json).unwrap(), hello);
    }

    #[test]
    fn network_messages_use_the_wire_casing() {
        let request = HostMessage::Network {
            id: 11,
            request: serde_json::json!({"operation":"printer/status"}),
        };
        assert_eq!(
            serde_json::to_string(&request).expect("serialize"),
            r#"{"type":"network","id":11,"request":{"operation":"printer/status"}}"#
        );

        let result = PluginMessage::NetworkResult {
            id: 11,
            status: 200,
            body: serde_json::json!({"state":"printing"}),
        };
        assert_eq!(
            serde_json::to_string(&result).expect("serialize"),
            r#"{"type":"networkResult","id":11,"status":200,"body":{"state":"printing"}}"#
        );
    }

    #[test]
    fn encode_messages_use_the_wire_casing() {
        let begin = HostMessage::EncodeBegin {
            id: 7,
            format: ".apf".to_string(),
            layers: 1200,
            job: serde_json::json!({ "widthPx": 4096 }),
        };
        assert_eq!(
            serde_json::to_string(&begin).expect("serialize"),
            r#"{"type":"encodeBegin","id":7,"format":".apf","layers":1200,"job":{"widthPx":4096}}"#
        );

        let end = HostMessage::EncodeEnd {
            id: 7,
            output: "job.apf".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&end).expect("serialize"),
            r#"{"type":"encodeEnd","id":7,"output":"job.apf"}"#
        );

        let layer = HostMessage::EncodeLayer {
            id: 7,
            index: 0,
            tank: 0,
            slot: 3,
            kind: SlotKind::Png,
            bytes: 1024,
        };
        assert_eq!(
            serde_json::to_string(&layer).expect("serialize"),
            r#"{"type":"encodeLayer","id":7,"index":0,"tank":0,"slot":3,"kind":"png","bytes":1024}"#
        );

        let done = PluginMessage::EncodeDone {
            id: 7,
            path: "job.apf".to_string(),
            bytes: 4096,
        };
        assert_eq!(
            serde_json::to_string(&done).expect("serialize"),
            r#"{"type":"encodeDone","id":7,"path":"job.apf","bytes":4096}"#
        );
    }

    #[test]
    fn ready_uses_the_wire_casing() {
        let ready = PluginMessage::Ready {
            plugin_id: "printbio.multimaterial".to_string(),
            version: "0.1.0-p0".to_string(),
            capabilities: vec![Capability::SlicerEncoder],
            formats: vec![FormatDecl {
                ext: ".pbm".to_string(),
            }],
        };
        let json = serde_json::to_string(&ready).expect("serialize");
        assert_eq!(
            json,
            r#"{"type":"ready","pluginId":"printbio.multimaterial","version":"0.1.0-p0","capabilities":["slicerEncoder"],"formats":[{"ext":".pbm"}]}"#
        );
    }

    #[test]
    fn preview_tanks_messages_use_the_wire_casing() {
        let req = HostMessage::PreviewTanks {
            id: 9,
            path: "job.zip".to_string(),
            layer: 12,
        };
        assert_eq!(
            serde_json::to_string(&req).expect("serialize"),
            r#"{"type":"previewTanks","id":9,"path":"job.zip","layer":12}"#
        );

        let resp = PluginMessage::PreviewTankPngs {
            id: 9,
            tanks: vec![
                PreviewTankEntry {
                    tank: 0,
                    bytes: 128,
                },
                PreviewTankEntry {
                    tank: 1,
                    bytes: 256,
                },
            ],
        };
        assert_eq!(
            serde_json::to_string(&resp).expect("serialize"),
            r#"{"type":"previewTankPngs","id":9,"tanks":[{"tank":0,"bytes":128},{"tank":1,"bytes":256}]}"#
        );
    }
}
