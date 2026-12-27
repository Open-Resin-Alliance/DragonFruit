/**
 * The frontend's side of hole punching. Every punch runs on the native mesh store
 * (`nativeMeshStore.ts`) against the source geometry's resident mesh (`residentMesh.ts`), which
 * a punch leaves as it was. The result stays resident and the geometry returned views it; see
 * `docs/dev/native-mesh-store.md`.
 */
import * as THREE from 'three';
import { resultMeshId } from './nativeMeshStore';
import { geometryFromResident, withResidentMesh } from './residentMesh';
import { type TauriCoreModule, loadTauriCore } from './tauriMeshBridge';

export interface PunchSpec {
  centerNorm: [number, number, number];
  radiusMm: number;
  radiusYMm?: number;
  direction?: [number, number, number];
  lengthMm?: number;
}

export interface PunchOptions {
  punches: PunchSpec[];
}

export interface PunchReport {
  sourceTriangleCount: number;
  outputTriangleCount: number;
  removedTriangleCount: number;
  punchCount: number;
}

export interface PunchResult {
  report: PunchReport;
  /** Views the punched mesh, which stays resident. */
  geometry: THREE.BufferGeometry;
}

/** Runs `mesh_punch_staged` on the stored mesh `meshId`; the result stays resident under its id. */
export async function punchStoredMesh(
  core: TauriCoreModule,
  meshId: string,
  options: PunchOptions,
): Promise<{ report: PunchReport; meshId: string }> {
  const reportJson = await core.invoke<string>('mesh_punch_staged', {
    optionsJson: JSON.stringify(options),
    meshId,
  });
  const report = JSON.parse(reportJson) as PunchReport & { meshId?: string };
  const resultId = resultMeshId(report, 'mesh_punch_staged');
  delete report.meshId;
  return { report, meshId: resultId };
}

/** Punches a geometry. Returns null outside the Tauri runtime. */
export async function punchFromGeometry(
  geometry: THREE.BufferGeometry,
  options: PunchOptions,
): Promise<PunchResult | null> {
  const core = await loadTauriCore();
  if (!core) return null;
  const punched = await withResidentMesh(core, geometry, (meshId) => punchStoredMesh(core, meshId, options));
  return { report: punched.report, geometry: await geometryFromResident(core, punched.meshId) };
}
