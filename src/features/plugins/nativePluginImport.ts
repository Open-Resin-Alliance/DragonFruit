import type { ModelMeshModifiers } from '@/features/mesh-modifiers/types';
import type { ResidentPrepSource } from '@/hooks/useStlGeometry';
import { bytesToBase64 } from '@/utils/base64';
import { openNativeMeshClient } from '@/utils/nativeMeshStore';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';

type NativeVec3 = { x: number; y: number; z: number };

/** A mesh the import left resident in the native mesh store. */
export type NativePluginImportMesh = { meshId: string; vertexCount: number; triangleCount: number };

/** One model of a native plugin import. `meshId` is the whole model, cavity included. */
export type NativePluginImportModel = NativePluginImportMesh & {
  repairedFloats: number;
  /** The model without its cavity, when it was hollowed. */
  shell: NativePluginImportMesh | null;
  /** The cavity on its own, when the model was hollowed. */
  cavity: NativePluginImportMesh | null;
  modelId: string | null;
  objName: string | null;
  transform: { position: NativeVec3; rotation: NativeVec3; scale: NativeVec3 };
  supportData: unknown;
  meshModifiers: ModelMeshModifiers | null;
  skipClassification: boolean;
};

/** What `plugin_native_import` answers. Every mesh id is held by `leaseId` until it is released. */
export type NativePluginImportResult = { leaseId: string; models: NativePluginImportModel[] };

/** A native model's meshes, by store id, with the counts their prep needs. */
export type NativeSceneMesh = {
  meshId: string;
  source: ResidentPrepSource;
  shell: { meshId: string; source: ResidentPrepSource } | null;
  cavity: { meshId: string; triangleCount: number } | null;
};

/**
 * Imports `file` with the plugin's Rust importer. A file with a path is read from
 * disk by Rust; any other file's bytes are sent as the raw body.
 */
export async function importWithNativePlugin(
  core: TauriCoreModule,
  pluginId: string,
  file: File,
  filePath: string | undefined,
): Promise<NativePluginImportResult> {
  const clientId = await openNativeMeshClient(core);
  const json = filePath
    ? await core.invoke<string>('plugin_native_import', { pluginId, path: filePath, clientId })
    : await core.invoke<string>('plugin_native_import_bytes', new Uint8Array(await file.arrayBuffer()), {
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-plugin-id': pluginId,
        'x-file-name': encodeURIComponent(file.name),
        'x-mesh-client-id': clientId,
      },
    });
  return JSON.parse(json) as NativePluginImportResult;
}

/**
 * A resident mesh as a base64 corner snapshot, the format `snapshotGeometryPositions`
 * writes. `count` is corners, three per triangle.
 */
export async function readResidentSnapshot(
  core: TauriCoreModule,
  meshId: string,
  triangleCount: number,
): Promise<{ base64: string; count: number }> {
  const raw = await core.invoke<ArrayBuffer | Uint8Array | number[]>('mesh_store_snapshot_bytes', { meshId });
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength !== triangleCount * 36) {
    throw new Error(`Snapshot of mesh ${meshId} has ${bytes.byteLength} bytes, expected ${triangleCount * 36}.`);
  }
  return { base64: bytesToBase64(bytes), count: triangleCount * 3 };
}

/** Each native model as the payload a TS file-type handler returns, with its resident meshes beside it. */
export function nativeScenePayloads(
  result: NativePluginImportResult,
): Array<{ payload: unknown; resident: NativeSceneMesh }> {
  return result.models.map((model) => ({
    payload: {
      transform: model.transform,
      modelId: model.modelId ?? undefined,
      objName: model.objName ?? undefined,
      supportData: model.supportData,
      meshModifiers: model.meshModifiers ?? undefined,
      skipClassification: model.skipClassification,
    },
    resident: {
      meshId: model.meshId,
      source: {
        repairedFloats: model.repairedFloats,
        totalVertices: model.vertexCount,
        triangleCount: model.triangleCount,
      },
      shell: model.shell
        ? {
          meshId: model.shell.meshId,
          source: {
            repairedFloats: model.repairedFloats,
            totalVertices: model.shell.vertexCount,
            triangleCount: model.shell.triangleCount,
          },
        }
        : null,
      cavity: model.cavity ? { meshId: model.cavity.meshId, triangleCount: model.cavity.triangleCount } : null,
    },
  }));
}
