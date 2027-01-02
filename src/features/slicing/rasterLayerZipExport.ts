import JSZip from 'jszip';
import { asciiFileBaseName } from '@/features/slicing/plateSliceNaming';
import * as THREE from 'three';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import { type MaterialProfile, type PrinterProfile, getActiveMaterialProfile, getActivePrinterProfile } from '@/features/profiles/profileStore';
import { calculateTipOffset } from '@/supports/rendering/calculateTipOffset';
import {
  getSavedSlicingPerformanceSettings,
  type PngCompressionStrategy,
} from '@/components/settings/performancePreferences';
import { getSnapshot as getSupportSnapshot } from '@/supports/state';
import { SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import { getRaftSettings, getRaftSettingsForModel } from '@/supports/Rafts/Crenelated/RaftState';
import { collectModelPlateFootprint, type PlateFootprintSource } from '@/supports/Rafts/Crenelated/geometry/modelPlateFootprint';
import { raftBandTopMm } from '@/supports/Rafts/Crenelated/geometry/computeRaftFootprint';
import { buildRaftMeshesForCircles } from '@/supports/Rafts/Crenelated/geometry/buildRaftMeshesForCircles';
import type { PolygonWithHoles } from '@/supports/Rafts/Crenelated/geometry/polygonSet2d';
import {
  collectRaftBaseCirclesByModel,
  fromRaftModelKey,
  RAFT_UNASSIGNED_MODEL_KEY,
} from '@/supports/Rafts/Crenelated/raftFootprintCircles';
import type { Brace, ContactDisk, Segment, SupportState, Vec3 } from '@/supports/types';
import { braceSpanDiameters } from '@/supports/SupportTypes/Brace/braceSpanDiameters';
import { taperWidthAlong } from '@/supports/SupportPrimitives/Shaft/shaftTaperGeometry';
import { getFinalSocketPosition } from '@/supports/SupportPrimitives/ContactCone/contactConeUtils';
import { clampContactPenetration } from '@/supports/SupportPrimitives/ContactCone/types';
import { calculateDiskThickness, getDiskCenter, getDiskRotation } from '@/supports/SupportPrimitives/ContactDisk/contactDiskUtils';
import { getBezierPointAtT } from '@/supports/Curves/BezierUtils';
import { resolveSegmentEndpoints, type ShaftEntity } from '@/supports/SupportPrimitives/Knot/segmentEndpoints';
import {
  buildSliceJobManifestNodes,
  describeSliceJobModel,
  resolveSliceLayerCount,
  resolveSliceRasterSettings,
  type SliceJobManifestModel,
  type SliceRasterSettings,
} from '@/features/slicing/sliceJobAssembly';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { JOINT_DIAMETER_OFFSET_MM } from '@/supports/constants';
import { DFIM_HEADER_BYTES, dfimByteLength, mergeIndexedMeshes, writeDfimHeader, type IndexedMeshArrays } from '@/utils/dfim';
import { indexedMeshFromGeometry, weldExactGeometry } from '@/utils/indexedGeometry';
import { encodeDfsp, type DfspRecord } from '@/features/slicing/dfsp';

export type RasterLayerZipExportOptions = {
  models: LoadedModel[];
  printerProfile: PrinterProfile;
  materialProfile: MaterialProfile;
  filenameBase: string;
  supportTipShrinkPercent?: number;
  outputMode?: 'download' | 'return';
  abortSignal?: AbortSignal;
  onProgress?: (done: number, total: number, phase: string) => void;
  /**
   * Where the plate being sliced sits in the cascade. The rasterizer maps the
   * origin to the plate centre, so a plate that is not the first one has to be
   * handed geometry shifted back to the origin; models and their supports alike.
   */
  plateOffsetMm?: { dxMm: number; dyMm: number };
};

function createAbortError(message = 'Slicing canceled by user.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }

  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function emitMeshPrepDiagnostic(
  phase: string,
  done: number,
  total: number,
  extra?: Record<string, unknown>,
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('dragonfruit:slicing-progress', {
    detail: {
      phase,
      done,
      total,
      ...extra,
    },
  }));
}

export type RasterLayerZipArtifact = {
  blob: Blob;
  outputName: string;
  totalLayers: number;
};

type RasterizedLayerEntry = {
  name: string;
  blob: Blob;
};

type RasterizationResult = {
  settings: SliceRasterSettings;
  totalLayers: number;
  tallestObjectHeightMm: number;
  visibleModels: LoadedModel[];
  layerEntries: RasterizedLayerEntry[];
  manifest: Record<string, unknown>;
};

export type RasterizedLayerStackForWasm = {
  widthPx: number;
  heightPx: number;
  layerHeightMm: number;
  totalLayers: number;
  tallestObjectHeightMm: number;
  layerPngs: Uint8Array[];
  metadataJson: string;
};

export type SolidSliceMeshForWasm = {
  sourceWidthPx: number;
  sourceHeightPx: number;
  widthPx: number;
  heightPx: number;
  xPackingMode: 'none' | 'rgb8_div3' | 'gray3_div2';
  pngCompressionStrategy: PngCompressionStrategy;
  mirrorX: boolean;
  mirrorY: boolean;
  modelTriangleCount: number;
  /** Resin tanks this job prints; `1` unless the printer splits its resin. */
  tankCount: number;
  /** Tank per triangle, in the mesh's triangle order. Absent on single-tank jobs. */
  triangleTankIndex?: Uint32Array;
  buildWidthMm: number;
  buildDepthMm: number;
  layerHeightMm: number;
  totalLayers: number;
  tallestObjectHeightMm: number;
  mesh: IndexedSliceMesh;
  meshBounds: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  };
  /** The sliced models as the job metadata names them. */
  models: SliceJobManifestModel[];
};

type RasterTriangle = {
  zMin: number;
  zMax: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
};

type WorldMesh = IndexedMeshArrays & { zMin: Float32Array; zMax: Float32Array };

export type ProjectedCrossSectionContext = {
  mesh: WorldMesh;
  quantizedBucketsByStep: Map<string, ProjectedCrossSectionQuantizedBuckets>;
};

type ProjectedCrossSectionQuantizedBuckets = {
  stepMm: number;
  baseLayer: number;
  buckets: number[][];
};

type SliceSegment2D = {
  x1: number;
  y1: number;
  dxDy: number;
  yMin: number;
  yMax: number;
  wind: number;
};

function clampLayerIndex(index: number, totalLayers: number): number {
  if (index < 0) return 0;
  if (index >= totalLayers) return totalLayers - 1;
  return index;
}

function buildLayerTriangleBuckets(
  triangles: RasterTriangle[],
  totalLayers: number,
  layerHeightMm: number,
): number[][] {
  const buckets: number[][] = Array.from({ length: totalLayers }, () => []);

  for (let triIndex = 0; triIndex < triangles.length; triIndex += 1) {
    const tri = triangles[triIndex];
    if (tri.zMax < 0) continue;

    const startLayer = clampLayerIndex(Math.floor(tri.zMin / layerHeightMm), totalLayers);
    const endLayer = clampLayerIndex(Math.floor(tri.zMax / layerHeightMm), totalLayers);

    for (let layer = startLayer; layer <= endLayer; layer += 1) {
      buckets[layer].push(triIndex);
    }
  }

  return buckets;
}

function shouldEmitProgress(layerIndex: number, totalLayers: number): boolean {
  if (layerIndex === 0) return true;
  if (layerIndex === totalLayers - 1) return true;
  return layerIndex % 10 === 9;
}

function sameIndexSet(a: number[] | null, b: number[]): boolean {
  if (!a) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const nav = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { msSaveOrOpenBlob?: (payload: Blob, name?: string) => boolean })
    : null;

  if (nav?.msSaveOrOpenBlob) {
    nav.msSaveOrOpenBlob(blob, filename);
    return;
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Browser download APIs are unavailable in this runtime.');
  }

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';

  document.body?.appendChild(anchor);
  anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  anchor.remove();

  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

const MESH_BLOCK_ELEMENTS = 1 << 20;

type BlockElements = Float32Array | Uint32Array;

/** Append-only typed storage in fixed blocks, so growth never reallocates or copies. */
class BlockArray<T extends BlockElements> {
  private readonly blocks: T[] = [];

  private readonly createBlock: (length: number) => T;

  length = 0;

  constructor(createBlock: (length: number) => T) {
    this.createBlock = createBlock;
  }

  push(value: number): void {
    const offset = this.length & (MESH_BLOCK_ELEMENTS - 1);
    if (offset === 0) this.blocks.push(this.createBlock(MESH_BLOCK_ELEMENTS));
    this.blocks[this.blocks.length - 1][offset] = value;
    this.length += 1;
  }

  *filled(): Generator<T> {
    for (let i = 0; i < this.blocks.length; i += 1) {
      const used = Math.min(MESH_BLOCK_ELEMENTS, this.length - i * MESH_BLOCK_ELEMENTS);
      yield this.blocks[i].subarray(0, used) as T;
    }
  }

  copyInto(target: T, offset: number): void {
    for (const block of this.filled()) {
      target.set(block, offset);
      offset += block.length;
    }
  }
}

type TankRun = { count: number; tank: number };

function appendTankRun(runs: TankRun[], count: number, tank: number): void {
  const last = runs[runs.length - 1];
  if (last?.tank === tank) last.count += count;
  else runs.push({ count, tank });
}

/** A slice mesh as one DFIM payload: the model section's triangles, then the support section's. */
export class IndexedSliceMesh {
  readonly vertexCount: number;

  readonly triangleCount: number;

  readonly modelTriangleCount: number;

  readonly byteLength: number;

  private readonly positions: BlockArray<Float32Array>;

  private readonly modelIndices: BlockArray<Uint32Array>;

  private readonly supportIndices: BlockArray<Uint32Array>;

  private readonly tankRuns: readonly TankRun[];

  constructor(
    positions: BlockArray<Float32Array>,
    modelIndices: BlockArray<Uint32Array>,
    supportIndices: BlockArray<Uint32Array>,
    tankRuns: readonly TankRun[],
  ) {
    this.positions = positions;
    this.modelIndices = modelIndices;
    this.supportIndices = supportIndices;
    this.tankRuns = tankRuns;
    this.vertexCount = positions.length / 3;
    this.modelTriangleCount = modelIndices.length / 3;
    this.triangleCount = this.modelTriangleCount + supportIndices.length / 3;
    this.byteLength = dfimByteLength(this.vertexCount, this.triangleCount);
  }

  triangleTankIndex(): Uint32Array {
    const tanks = new Uint32Array(this.triangleCount);
    let at = 0;
    for (const run of this.tankRuns) {
      tanks.fill(run.tank, at, at + run.count);
      at += run.count;
    }
    return tanks;
  }

  *chunks(targetBytes: number): Generator<Uint8Array> {
    let remaining = this.byteLength;
    let chunk = new Uint8Array(Math.min(targetBytes, remaining));
    let filled = 0;
    for (const segment of this.byteSegments()) {
      for (let offset = 0; offset < segment.byteLength;) {
        const count = Math.min(chunk.byteLength - filled, segment.byteLength - offset);
        chunk.set(segment.subarray(offset, offset + count), filled);
        filled += count;
        offset += count;
        if (filled === chunk.byteLength) {
          yield chunk;
          remaining -= filled;
          chunk = new Uint8Array(Math.min(targetBytes, remaining));
          filled = 0;
        }
      }
    }
  }

  toArrays(): IndexedMeshArrays {
    const positions = new Float32Array(this.vertexCount * 3);
    this.positions.copyInto(positions, 0);
    const index = new Uint32Array(this.triangleCount * 3);
    this.modelIndices.copyInto(index, 0);
    this.supportIndices.copyInto(index, this.modelIndices.length);
    return { positions, index };
  }

  private *byteSegments(): Generator<Uint8Array> {
    const header = new Uint8Array(DFIM_HEADER_BYTES);
    writeDfimHeader(new DataView(header.buffer), this.vertexCount, this.triangleCount);
    yield header;
    for (const source of [this.positions, this.modelIndices, this.supportIndices]) {
      for (const block of source.filled()) yield new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
    }
  }
}

export type IndexedSliceMeshRange = { start: number; end: number; section: 'model' | 'support'; tank: number };

export class IndexedSliceMeshBuilder {
  private readonly positions = new BlockArray((length) => new Float32Array(length));

  private readonly modelIndices = new BlockArray((length) => new Uint32Array(length));

  private readonly supportIndices = new BlockArray((length) => new Uint32Array(length));

  private readonly modelTankRuns: TankRun[] = [];

  private readonly supportTankRuns: TankRun[] = [];

  private maxZValue = -Infinity;

  private minXValue = Infinity;

  private minYValue = Infinity;

  private minZValue = Infinity;

  private maxXValue = -Infinity;

  private maxYValue = -Infinity;

  /**
   * World -> plate-local shift, applied to every vertex this builder takes.
   * Slicing a plate that is not the first one in the cascade has to hand the
   * rasterizer geometry centred on the origin, and both the models and their
   * supports arrive in world coordinates, so the shift lives here rather than at
   * each producer.
   */
  private readonly offsetX: number;

  private readonly offsetY: number;

  constructor(plateOffsetMm?: { dxMm: number; dyMm: number }) {
    this.offsetX = -(plateOffsetMm?.dxMm ?? 0);
    this.offsetY = -(plateOffsetMm?.dyMm ?? 0);
  }

  get modelTriangleCount(): number {
    return this.modelIndices.length / 3;
  }

  get triangleCount(): number {
    return (this.modelIndices.length + this.supportIndices.length) / 3;
  }

  get maxZ(): number {
    return this.maxZValue;
  }

  get meshBounds() {
    return {
      minX: this.minXValue,
      minY: this.minYValue,
      minZ: this.minZValue,
      maxX: this.maxXValue,
      maxY: this.maxYValue,
      maxZ: this.maxZValue,
    };
  }

  addGeometry(
    geometry: THREE.BufferGeometry,
    matrix: THREE.Matrix4 | null,
    center: THREE.Vector3 | null,
    ranges: readonly IndexedSliceMeshRange[],
  ): void {
    const position = geometry.getAttribute('position');
    if (!position) return;
    const index = geometry.getIndex();
    if (!index) throw new Error('IndexedSliceMeshBuilder.addGeometry: geometry has no index');

    const base = this.positions.length / 3;
    const v = new THREE.Vector3();
    for (let i = 0; i < position.count; i += 1) {
      if (center) {
        v.set(position.getX(i) - center.x, position.getY(i) - center.y, position.getZ(i) - center.z);
      } else {
        v.set(position.getX(i), position.getY(i), position.getZ(i));
      }
      if (matrix) v.applyMatrix4(matrix);
      const x = v.x + this.offsetX;
      const y = v.y + this.offsetY;
      const z = v.z;
      this.positions.push(x);
      this.positions.push(y);
      this.positions.push(z);
      if (x < this.minXValue) this.minXValue = x;
      if (y < this.minYValue) this.minYValue = y;
      if (z < this.minZValue) this.minZValue = z;
      if (x > this.maxXValue) this.maxXValue = x;
      if (y > this.maxYValue) this.maxYValue = y;
      if (z > this.maxZValue) this.maxZValue = z;
    }

    // A mirroring matrix inverts winding; the rasterizer fills by face-normal sign (fill_wind), so swap b<->c. (#334)
    const flipWinding = matrix !== null && matrix.determinant() < 0;
    const idx = index.array;
    const triangleTotal = Math.floor(idx.length / 3);
    for (const range of ranges) {
      const end = Math.min(range.end, triangleTotal);
      if (end <= range.start) continue;
      const indices = range.section === 'model' ? this.modelIndices : this.supportIndices;
      for (let t = range.start; t < end; t += 1) {
        const b = idx[t * 3 + 1];
        const c = idx[t * 3 + 2];
        indices.push(base + idx[t * 3]);
        indices.push(base + (flipWinding ? c : b));
        indices.push(base + (flipWinding ? b : c));
      }
      appendTankRun(range.section === 'model' ? this.modelTankRuns : this.supportTankRuns, end - range.start, range.tank);
    }
  }

  finish(): IndexedSliceMesh {
    return new IndexedSliceMesh(
      this.positions,
      this.modelIndices,
      this.supportIndices,
      [...this.modelTankRuns, ...this.supportTankRuns],
    );
  }
}

function composeModelMatrix(transform: LoadedModel['transform']): THREE.Matrix4 {
  const q = quaternionFromGlobalEuler(transform.rotation);
  return new THREE.Matrix4().compose(transform.position, q, transform.scale);
}

function appendGeometryTriangles(sink: IndexedSliceMeshBuilder, geometry: THREE.BufferGeometry): void {
  if (!geometry.getAttribute('position')) return;
  // Extruded raft parts are unindexed; the exact weld keeps every coordinate and the triangle order.
  const indexed = geometry.getIndex() ? geometry : weldExactGeometry(geometry);
  sink.addGeometry(indexed, null, null, [{ start: 0, end: geometryTriangleCount(indexed), section: 'support', tank: 0 }]);
}

function createFrustumGeometryBetween(
  start: THREE.Vector3,
  end: THREE.Vector3,
  radiusStart: number,
  radiusEnd: number,
  radialSegments = 12,
): THREE.BufferGeometry | null {
  const dir = end.clone().sub(start);
  const length = dir.length();
  if (!Number.isFinite(length) || length <= 1e-6) return null;

  const r0 = Math.max(0.001, radiusStart);
  const r1 = Math.max(0.001, radiusEnd);
  const geom = new THREE.CylinderGeometry(r1, r0, length, radialSegments, 1, false);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  const m = new THREE.Matrix4().compose(
    start.clone().add(end).multiplyScalar(0.5),
    q,
    new THREE.Vector3(1, 1, 1),
  );
  geom.applyMatrix4(m);
  return geom;
}

/** Receives the support walk's primitives with every placement value resolved. */
export interface SupportPrimitiveSink {
  /** `createFrustumGeometryBetween`. */
  frustum(start: THREE.Vector3, end: THREE.Vector3, radiusStart: number, radiusEnd: number, radialSegments: number): void;
  /** A `SphereGeometry` moved to `center`. */
  sphere(center: Vec3, radius: number, widthSegments: number, heightSegments: number): void;
  /** A contact disk's cylinder, then its cap sphere. */
  disk(
    pos: Vec3,
    surfaceNormal: Vec3,
    thickness: number,
    radius: number,
    penetration: number,
    cylinderSegments: number,
    sphereWidthSegments: number,
    sphereHeightSegments: number,
  ): void;
  /** A raft mesh, in world space. */
  mesh(geometry: THREE.BufferGeometry): void;
}

/** Builds each primitive with three.js into the builder's support section. */
export function threeGeometrySink(builder: IndexedSliceMeshBuilder): SupportPrimitiveSink {
  const append = (geometry: THREE.BufferGeometry, matrix: THREE.Matrix4) => {
    geometry.applyMatrix4(matrix);
    appendGeometryTriangles(builder, geometry);
    geometry.dispose();
  };
  return {
    frustum(start, end, radiusStart, radiusEnd, radialSegments) {
      const geometry = createFrustumGeometryBetween(start, end, radiusStart, radiusEnd, radialSegments);
      if (!geometry) return;
      appendGeometryTriangles(builder, geometry);
      geometry.dispose();
    },
    sphere(center, radius, widthSegments, heightSegments) {
      append(
        new THREE.SphereGeometry(radius, widthSegments, heightSegments),
        new THREE.Matrix4().makeTranslation(center.x, center.y, center.z),
      );
    },
    disk(pos, surfaceNormal, thickness, radius, penetration, cylinderSegments, sphereWidthSegments, sphereHeightSegments) {
      const center = getDiskCenter(pos, surfaceNormal, thickness);
      const groupMatrix = new THREE.Matrix4().compose(
        new THREE.Vector3(center.x, center.y, center.z),
        getDiskRotation(surfaceNormal),
        new THREE.Vector3(1, 1, 1),
      );
      append(
        new THREE.CylinderGeometry(radius, radius, thickness + penetration, cylinderSegments),
        groupMatrix.clone().multiply(new THREE.Matrix4().makeTranslation(0, -penetration / 2, 0)),
      );
      append(
        new THREE.SphereGeometry(radius, sphereWidthSegments, sphereHeightSegments),
        groupMatrix.clone().multiply(new THREE.Matrix4().makeTranslation(0, thickness / 2, 0)),
      );
    },
    mesh(geometry) {
      appendGeometryTriangles(builder, geometry);
    },
  };
}

export type DfspSupportPrimitives = { dfsp: Uint8Array; raft: IndexedMeshArrays | null };

/** Records each primitive for the native slicer; the raft meshes are joined in order. */
export function dfspSink(): SupportPrimitiveSink & { finish(): DfspSupportPrimitives } {
  const records: DfspRecord[] = [];
  const rafts: IndexedMeshArrays[] = [];
  const point = (p: Vec3): Vec3 => ({ x: p.x, y: p.y, z: p.z });
  return {
    frustum(start, end, radiusStart, radiusEnd, radialSegments) {
      records.push({ kind: 'frustum', start: point(start), end: point(end), radiusStart, radiusEnd, radialSegments });
    },
    sphere(center, radius, widthSegments, heightSegments) {
      records.push({ kind: 'sphere', center: point(center), radius, widthSegments, heightSegments });
    },
    disk(pos, surfaceNormal, thickness, radius, penetration, cylinderSegments, sphereWidthSegments, sphereHeightSegments) {
      records.push({
        kind: 'disk',
        pos: point(pos),
        surfaceNormal: point(surfaceNormal),
        thickness,
        radius,
        penetration,
        cylinderSegments,
        sphereWidthSegments,
        sphereHeightSegments,
      });
    },
    mesh(geometry) {
      if (!geometry.getAttribute('position')) return;
      rafts.push(indexedMeshFromGeometry(geometry.getIndex() ? geometry : weldExactGeometry(geometry)));
    },
    finish: () => ({ dfsp: encodeDfsp(records), raft: rafts.length > 0 ? mergeIndexedMeshes(rafts) : null }),
  };
}

function appendJointSphere(
  sink: SupportPrimitiveSink,
  pos: { x: number; y: number; z: number },
  diameter: number,
  radialSegments: number,
): void {
  const radius = Math.max(0.001, diameter * 0.5);
  const heightSegments = Math.max(3, Math.floor(radialSegments * 0.75));
  sink.sphere(pos, radius, radialSegments, heightSegments);
}

type SupportSliceTessellation = {
  shaftRadialSegments: number;
  bezierRadialSegments: number;
  bezierSteps: number;
  rootRadialSegments: number;
  contactConeRadialSegments: number;
  jointRadialSegments: number;
};

/** Exported for `local-only/slice-goldens/`; not part of the public surface. */
export function resolveSupportSliceTessellation(
  supportState: ReturnType<typeof getSupportSnapshot>,
  visibleModelIds: ReadonlySet<string>,
  visibleRootIds: ReadonlySet<string>,
): SupportSliceTessellation {
  // Only geometry in this export may influence its detail level.
  let segmentCount = 0;
  let shaftlessCount = 0;

  for (const descriptor of SUPPORT_TYPES) {
    const collection = supportState[descriptor.location.key] as unknown as Record<string, { modelId?: string; segments?: unknown[] }>;
    for (const entity of Object.values(collection ?? {})) {
      if (!entity.modelId || !visibleModelIds.has(entity.modelId)) continue;
      if (descriptor.hasSegments) segmentCount += entity.segments?.length ?? 0;
      else shaftlessCount += 1;
    }
  }

  let rootCount = 0;
  for (const root of Object.values(supportState.roots)) {
    if (visibleModelIds.has(root.modelId) || visibleRootIds.has(root.id)) rootCount += 1;
  }
  const primitiveCount = segmentCount + rootCount + shaftlessCount;

  if (segmentCount >= 20_000 || primitiveCount >= 24_000) {
    return {
      shaftRadialSegments: 3,
      bezierRadialSegments: 3,
      bezierSteps: 4,
      rootRadialSegments: 4,
      contactConeRadialSegments: 4,
      jointRadialSegments: 4,
    };
  }

  if (segmentCount >= 8_000 || primitiveCount >= 10_000) {
    return {
      shaftRadialSegments: 6,
      bezierRadialSegments: 6,
      bezierSteps: 6,
      rootRadialSegments: 8,
      contactConeRadialSegments: 6,
      jointRadialSegments: 6,
    };
  }

  if (segmentCount >= 3_000 || primitiveCount >= 4_000) {
    return {
      shaftRadialSegments: 8,
      bezierRadialSegments: 7,
      bezierSteps: 8,
      rootRadialSegments: 10,
      contactConeRadialSegments: 8,
      jointRadialSegments: 8,
    };
  }

  return {
    shaftRadialSegments: 12,
    bezierRadialSegments: 10,
    bezierSteps: 12,
    rootRadialSegments: 14,
    contactConeRadialSegments: 12,
    jointRadialSegments: 12,
  };
}

function appendSegmentPrimitive(
  sink: SupportPrimitiveSink,
  start: THREE.Vector3,
  end: THREE.Vector3,
  diameter: number,
  segment?: { type?: string; controlPoint1?: { x: number; y: number; z: number }; controlPoint2?: { x: number; y: number; z: number } },
  tessellation?: { shaftRadialSegments?: number; bezierRadialSegments?: number; bezierSteps?: number },
  endDiameter: number = diameter,
): void {
  const startRadius = Math.max(0.001, diameter * 0.5);
  const endRadius = Math.max(0.001, endDiameter * 0.5);
  const shaftRadialSegments = Math.max(3, Math.floor(tessellation?.shaftRadialSegments ?? 12));
  const bezierRadialSegments = Math.max(3, Math.floor(tessellation?.bezierRadialSegments ?? 10));
  const bezierSteps = Math.max(2, Math.floor(tessellation?.bezierSteps ?? 12));

  if (segment?.type === 'bezier' && segment.controlPoint1 && segment.controlPoint2) {
    const p0 = { x: start.x, y: start.y, z: start.z };
    const p1 = segment.controlPoint1;
    const p2 = segment.controlPoint2;
    const p3 = { x: end.x, y: end.y, z: end.z };
    const widthAt = taperWidthAlong(bezierSteps + 1, diameter, endDiameter);

    let prev = new THREE.Vector3(start.x, start.y, start.z);
    for (let i = 1; i <= bezierSteps; i += 1) {
      const t = i / bezierSteps;
      const p = getBezierPointAtT(p0, p1, p2, p3, t);
      const cur = new THREE.Vector3(p.x, p.y, p.z);
      const r0 = Math.max(0.001, widthAt(i - 1) * 0.5);
      const r1 = Math.max(0.001, widthAt(i) * 0.5);
      sink.frustum(prev, cur, r0, r1, bezierRadialSegments);
      prev = cur;
    }
    return;
  }

  sink.frustum(start, end, startRadius, endRadius, shaftRadialSegments);
}

function appendContactConePrimitive(
  sink: SupportPrimitiveSink,
  cone: {
    pos: { x: number; y: number; z: number };
    normal: { x: number; y: number; z: number };
    surfaceNormal?: { x: number; y: number; z: number };
    diskLengthOverride?: number;
    profile: { contactDiameterMm: number; bodyDiameterMm: number; type?: string; diskThicknessMm?: number; maxStandoffMm?: number; standoffAngleThreshold?: number; penetrationMm?: number; maxSafePenetrationMm?: number };
  },
  radialSegments = 12,
  penetrationMm = 0,
  tipScale = 1,
): void {
  const socket = getFinalSocketPosition(cone as any);
  const effectiveNormal = cone.surfaceNormal ?? cone.normal;
  const clampedPenetrationMm = clampContactPenetration(penetrationMm, cone.profile.maxSafePenetrationMm);
  const segments = Math.max(4, Math.floor(radialSegments));
  const contactRadius = Math.max(0.05, cone.profile.contactDiameterMm * 0.5);
  const tipRadius = Math.max(0.05, cone.profile.contactDiameterMm * 0.5 * tipScale);
  const start = new THREE.Vector3(
    cone.pos.x - effectiveNormal.x * clampedPenetrationMm,
    cone.pos.y - effectiveNormal.y * clampedPenetrationMm,
    cone.pos.z - effectiveNormal.z * clampedPenetrationMm,
  );
  // Disk profiles mirror SupportGeometryGenerator: a ContactDisk cylinder from the
  // penetrated contact up to coneStart, then the cone body from coneStart to the socket.
  // Tip shrink narrows only the contact face; the coneStart seam keeps the authored radius.
  let coneStart = start;
  let coneStartRadius = tipRadius;
  if (cone.profile.type === 'disk') {
    const thickness = cone.diskLengthOverride ?? calculateDiskThickness(effectiveNormal, cone.normal, cone.profile as any);
    coneStart = new THREE.Vector3(
      cone.pos.x + effectiveNormal.x * thickness,
      cone.pos.y + effectiveNormal.y * thickness,
      cone.pos.z + effectiveNormal.z * thickness,
    );
    coneStartRadius = contactRadius;
    sink.frustum(start, coneStart, tipRadius, contactRadius, segments);
  }
  const end = new THREE.Vector3(socket.x, socket.y, socket.z);
  sink.frustum(
    coneStart,
    end,
    coneStartRadius,
    Math.max(0.05, cone.profile.bodyDiameterMm * 0.5),
    segments,
  );
}

function appendContactDiskPrimitive(
  sink: SupportPrimitiveSink,
  disk: ContactDisk,
  radialSegments: number,
  penetrationMm = 0.05,
  tipScale = 1,
): void {
  const thickness = disk.diskLengthOverride ?? calculateDiskThickness(disk.surfaceNormal, disk.coneAxis, disk.profile);
  const radius = Math.max(0.01, disk.contactDiameterMm * 0.5 * tipScale);
  const clampedPenetrationMm = clampContactPenetration(penetrationMm, disk.profile.maxSafePenetrationMm);

  const segments = Math.max(4, Math.floor(radialSegments));
  const heightSegments = Math.max(3, Math.floor(segments * 0.75));
  sink.disk(disk.pos, disk.surfaceNormal, thickness, radius, clampedPenetrationMm, segments, segments, heightSegments);
}

/** Exported for `local-only/slice-goldens/`; not part of the public surface. */
export function buildSupportAndRaftWorldTriangles(
  visibleModelIds: Set<string>,
  sink: IndexedSliceMeshBuilder,
  supportTipShrinkPercent = 0,
  /** Visible models, whose plate footprint the raft has to clear. */
  plateClearanceModels: readonly PlateFootprintSource[] = [],
): void {
  walkSupportPrimitives(visibleModelIds, supportTipShrinkPercent, plateClearanceModels, threeGeometrySink(sink));
}

/** Every visible support's primitives, then the raft meshes, in slice mesh order. */
export function walkSupportPrimitives(
  visibleModelIds: ReadonlySet<string>,
  supportTipShrinkPercent: number,
  /** Visible models, whose plate footprint the raft has to clear. */
  plateClearanceModels: readonly PlateFootprintSource[],
  sink: SupportPrimitiveSink,
): void {
  if (visibleModelIds.size === 0) return;

  const supportState = getSupportSnapshot();
  const tipScale = 1 - supportTipShrinkPercent / 100;
  const seenJointIds = new Set<string>();
  const JOINT_BLEND_MM = JOINT_DIAMETER_OFFSET_MM * 0.75;
  const visibleRootIds = new Set<string>();
  const rootModelKeyById = new Map<string, string>();
  
  const material = getActiveMaterialProfile();
  const printer = getActivePrinterProfile();
  const tipPenetrationMm = (material && printer) 
    ? (() => {
        const pxX = printer.pixelSize?.x ? printer.pixelSize.x / 1000 : (printer.buildVolumeMm?.width ?? 143) / (printer.display?.resolutionX ?? 2560);
        const pxY = printer.pixelSize?.y ? printer.pixelSize.y / 1000 : (printer.buildVolumeMm?.depth ?? 89) / (printer.display?.resolutionY ?? 1620);
        return calculateTipOffset(material.antiAliasingSettings, material.layerHeightMm, pxX, pxY);
      })()
    : 0;

  for (const trunk of Object.values(supportState.trunks)) {
    if (!visibleModelIds.has(trunk.modelId)) continue;
    visibleRootIds.add(trunk.rootId);
    if (!rootModelKeyById.has(trunk.rootId)) {
      rootModelKeyById.set(trunk.rootId, trunk.modelId);
    }
  }

  for (const kickstand of Object.values(supportState.kickstands)) {
    if (!visibleModelIds.has(kickstand.modelId)) continue;
    visibleRootIds.add(kickstand.rootId);
    if (!rootModelKeyById.has(kickstand.rootId)) {
      rootModelKeyById.set(kickstand.rootId, kickstand.modelId);
    }
  }

  const tessellation = resolveSupportSliceTessellation(supportState, visibleModelIds, visibleRootIds);
  const segmentTessellation = {
    shaftRadialSegments: tessellation.shaftRadialSegments,
    bezierRadialSegments: tessellation.bezierRadialSegments,
    bezierSteps: tessellation.bezierSteps,
  };

  const rootTopRadiusByRootId = new Map<string, number>();
  for (const trunk of Object.values(supportState.trunks)) {
    const firstDiameter = trunk.segments[0]?.diameter;
    if (Number.isFinite(firstDiameter) && firstDiameter! > 0) {
      rootTopRadiusByRootId.set(trunk.rootId, Math.max(0.05, firstDiameter! * 0.5));
    }
  }
  for (const kickstand of Object.values(supportState.kickstands)) {
    const firstDiameter = kickstand.segments[0]?.diameter;
    if (Number.isFinite(firstDiameter) && firstDiameter! > 0) {
      rootTopRadiusByRootId.set(kickstand.rootId, Math.max(0.05, firstDiameter! * 0.5));
    }
  }

  for (const root of Object.values(supportState.roots)) {
    const rootVisibleByModel = visibleModelIds.has(root.modelId);
    const rootVisibleByLink = visibleRootIds.has(root.id);
    if (!rootVisibleByModel && !rootVisibleByLink) continue;

    // Mirror proxy hasSolidBottom logic: collapse disk height and shift root up so it
    // sits flush on top of the solid raft rather than extending through it.
    const effectiveDiskHeight = Math.max(0.01, root.diskHeight);
    const verticalOffset = 0;
    const base = new THREE.Vector3(
      root.transform.pos.x,
      root.transform.pos.y,
      root.transform.pos.z + verticalOffset,
    );
    const rootRadius = Math.max(0.05, root.diameter * 0.5);
    const topRadius = rootTopRadiusByRootId.get(root.id) ?? Math.max(0.05, rootRadius * 0.45);
    const diskTop = base.clone().add(new THREE.Vector3(0, 0, effectiveDiskHeight));
    const coneTop = diskTop.clone().add(new THREE.Vector3(0, 0, Math.max(0.01, root.coneHeight)));

    sink.frustum(base, diskTop, rootRadius, rootRadius, tessellation.rootRadialSegments);
    sink.frustum(diskTop, coneTop, rootRadius, topRadius, tessellation.rootRadialSegments);
  }

  /**
   * Every support's root, shaft, joints and contacts, in registry order.
   *
   * One loop rather than several because `seenJointIds` deduplicates joint
   * spheres across all types: a joint shared between a kickstand and the trunk
   * it braces is emitted by whichever type reaches it first, so the iteration
   * order is part of the output.
   */
  const emitJoint = (joint: { id: string; pos: Vec3; diameter: number } | undefined | null) => {
    if (!joint || seenJointIds.has(joint.id)) return;
    seenJointIds.add(joint.id);
    appendJointSphere(
      sink,
      joint.pos,
      Math.max(0.001, joint.diameter - JOINT_BLEND_MM),
      tessellation.jointRadialSegments,
    );
  };

  for (const descriptor of SUPPORT_TYPES) {
    const collection = supportState[descriptor.location.key] as unknown as Record<string, Record<string, unknown>>;

    for (const entity of Object.values(collection ?? {})) {
      const modelId = entity.modelId as string | undefined;
      if (!modelId || !visibleModelIds.has(modelId)) continue;

      // The hosts an endpoint kind needs. A type declaring neither still
      // resolves, because its segments carry both their own joints.
      const root = descriptor.ownsRoot
        ? supportState.roots[entity.rootId as string] ?? null
        : null;
      // Which field names the knot is declared by the edges, not assumed:
      // trunks have none, branches use parentKnotId, kickstands hostKnotId,
      // braces startKnotId and endKnotId.
      const knotEdges = descriptor.edges.filter((edge) => edge.to === 'knots');
      const knotAt = (position: number) => {
        const edge = knotEdges[position];
        return edge ? supportState.knots[entity[edge.field] as string] ?? null : null;
      };
      const hostKnot = knotAt(0);

      // A type that owns a plate root or hangs from a knot cannot be placed
      // without it; each old per-type loop skipped on this same condition.
      if (descriptor.lower.kind === 'plateRoot' && !root) continue;
      if (descriptor.lower.kind === 'knot' && !hostKnot) continue;

      // An inline root belongs to the entity rather than to supportState.roots,
      // so the shared root walk above never sees it.
      if (descriptor.lower.kind === 'inlineRoot') {
        const base = new THREE.Vector3(
          (entity.rootPos as Vec3).x,
          (entity.rootPos as Vec3).y,
          (entity.rootPos as Vec3).z,
        );
        const top = base.clone().add(new THREE.Vector3(0, 0, Math.max(0.01, entity.rootHeight as number)));
        sink.frustum(
          base,
          top,
          Math.max(0.05, (entity.rootBaseDiameter as number) * 0.5),
          Math.max(0.05, (entity.rootTopDiameter as number) * 0.5),
          tessellation.rootRadialSegments,
        );
        emitJoint(entity.joint as Parameters<typeof emitJoint>[0]);
      }

      const segments = (entity.segments as Segment[] | undefined) ?? [];
      const shaft = entity as unknown as ShaftEntity;
      segments.forEach((seg, index) => {
        const endpoints = resolveSegmentEndpoints(shaft, seg, index, { root, hostKnot });
        if (!endpoints) return;

        appendSegmentPrimitive(
          sink,
          new THREE.Vector3(endpoints.start.x, endpoints.start.y, endpoints.start.z),
          new THREE.Vector3(endpoints.end.x, endpoints.end.y, endpoints.end.z),
          Math.max(0.05, seg.diameter),
          seg as any,
          segmentTessellation,
        );

        emitJoint(seg.bottomJoint);
        emitJoint(seg.topJoint);
      });

      // A brace spans its two knots instead of carrying a shaft. Its diameter
      // mirrors the renderer: derived from the host knots and capped by profile.diameter.
      if (descriptor.lower.kind === 'knot' && descriptor.upper.kind === 'knot' && !descriptor.hasSegments) {
        const endKnot = knotAt(1);
        if (!hostKnot || !endKnot) continue;
        const { startDiameterMm, endDiameterMm } = braceSpanDiameters(
          entity as unknown as Pick<Brace, 'profile'>,
          hostKnot,
          endKnot,
        );
        appendSegmentPrimitive(
          sink,
          new THREE.Vector3(hostKnot.pos.x, hostKnot.pos.y, hostKnot.pos.z),
          new THREE.Vector3(endKnot.pos.x, endKnot.pos.y, endKnot.pos.z),
          Math.max(0.001, startDiameterMm),
          entity.curve as any,
          segmentTessellation,
          Math.max(0.001, endDiameterMm),
        );
      }

      for (const field of descriptor.contactFields) {
        const contact = entity[field];
        if (!contact) continue;
        const kind = field === descriptor.lower.field ? descriptor.lower.kind : descriptor.upper.kind;
        if (kind === 'disk') {
          appendContactDiskPrimitive(sink, contact as ContactDisk, tessellation.contactConeRadialSegments, tipPenetrationMm, tipScale);
        } else {
          appendContactConePrimitive(sink, contact as any, tessellation.contactConeRadialSegments, tipPenetrationMm, tipScale);
        }
      }
    }
  }

  const LEGACY_UNASSIGNED_VISIBLE_KEY = '__unassigned_visible__';
  const visibleRoots: SupportState['roots'] = {};
  for (const root of Object.values(supportState.roots)) {
    const effectiveModelId = visibleModelIds.has(root.modelId)
      ? root.modelId
      : visibleRootIds.has(root.id)
        ? (rootModelKeyById.get(root.id) ?? root.modelId ?? LEGACY_UNASSIGNED_VISIBLE_KEY)
        : null;
    if (!effectiveModelId) continue;
    visibleRoots[root.id] = effectiveModelId === root.modelId
      ? root
      : { ...root, modelId: effectiveModelId };
  }

  const circlesByModel = collectRaftBaseCirclesByModel(
    { ...supportState, roots: visibleRoots },
    { fallbackModelKey: RAFT_UNASSIGNED_MODEL_KEY },
  );

  if (circlesByModel.size > 0) {
    // A model standing on the plate keeps the sliced raft out of itself, exactly
    // as the viewport does — preview and print must not disagree.
    const clearanceByBandTop = new Map<number, PolygonWithHoles[]>();
    const getClearanceForBandTop = (bandTop: number): PolygonWithHoles[] => {
      let clearance = clearanceByBandTop.get(bandTop);
      if (!clearance) {
        clearance = collectModelPlateFootprint(plateClearanceModels, bandTop);
        clearanceByBandTop.set(bandTop, clearance);
      }
      return clearance;
    };

    for (const [modelKey, circles] of circlesByModel) {
      if (circles.length === 0) continue;

      const modelId = fromRaftModelKey(modelKey, RAFT_UNASSIGNED_MODEL_KEY);
      if (!modelId) continue;
      if (modelId !== LEGACY_UNASSIGNED_VISIBLE_KEY && !visibleModelIds.has(modelId)) continue;

      const raft = modelId !== LEGACY_UNASSIGNED_VISIBLE_KEY
        ? getRaftSettingsForModel(modelId)
        : getRaftSettings();
      if (raft.bottomMode === 'off') continue;

      const clearance = getClearanceForBandTop(raftBandTopMm(raft));
      // The one raft builder: base (or line beams) then wall, as the estimate
      // measures them. A model in the way drops whole beams, never cuts them.
      for (const mesh of buildRaftMeshesForCircles({ circles, raft, clearance })) {
        sink.mesh(mesh.geometry);
        disposeTempMesh(mesh);
      }
    }
  }
}

function disposeTempMesh(mesh: THREE.Mesh | null | undefined): void {
  if (!mesh) return;
  mesh.geometry?.dispose();
  if (Array.isArray(mesh.material)) {
    mesh.material.forEach((m) => m?.dispose());
  } else {
    mesh.material?.dispose();
  }
}

function mirrorWorldX(xMm: number, mirrorX: boolean): number {
  return mirrorX ? -xMm : xMm;
}

function mirrorWorldY(yMm: number, mirrorY: boolean): number {
  return mirrorY ? -yMm : yMm;
}

function toPixelX(xMm: number, minX: number, widthMm: number, widthPx: number): number {
  const normalized = (xMm - minX) / widthMm;
  return normalized * (widthPx - 1);
}

function toPixelY(yMm: number, minY: number, depthMm: number, heightPx: number): number {
  // Canvas Y increases downward, build plate Y increases upward.
  const base = 1 - ((yMm - minY) / depthMm);
  return base * (heightPx - 1);
}

function getCanvas(widthPx: number, heightPx: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(widthPx, heightPx);
  }

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = widthPx;
    canvas.height = heightPx;
    return canvas;
  }

  throw new Error('No canvas implementation available in this runtime.');
}

async function nanodlpPackRgbaToPngBlob(
  sourceRgba: Uint8ClampedArray,
  sourceWidthPx: number,
  sourceHeightPx: number,
  outputWidthPx: number,
  packingMode: SliceRasterSettings['xPackingMode'],
): Promise<Blob> {
  const outCanvas = getCanvas(outputWidthPx, sourceHeightPx);
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: false }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!outCtx) {
    throw new Error('Failed to create 2D context for NanoDLP packing.');
  }

  const outImage = new ImageData(outputWidthPx, sourceHeightPx);
  const out = outImage.data;

  if (packingMode === 'rgb8_div3') {
    const requiredSubpixels = outputWidthPx * 3;
    const padTotal = Math.max(0, requiredSubpixels - sourceWidthPx);
    const padLeft = Math.floor(padTotal / 2);

    for (let y = 0; y < sourceHeightPx; y += 1) {
      const srcRow = y * sourceWidthPx;
      const outRow = y * outputWidthPx;
      for (let x = 0; x < outputWidthPx; x += 1) {
        const sx = x * 3 - padLeft;
        const pOut = (outRow + x) * 4;
        const r = sx >= 0 && sx < sourceWidthPx ? sourceRgba[(srcRow + sx) * 4] : 0;
        const g = sx + 1 >= 0 && sx + 1 < sourceWidthPx ? sourceRgba[(srcRow + sx + 1) * 4] : 0;
        const b = sx + 2 >= 0 && sx + 2 < sourceWidthPx ? sourceRgba[(srcRow + sx + 2) * 4] : 0;
        out[pOut] = r;
        out[pOut + 1] = g;
        out[pOut + 2] = b;
        out[pOut + 3] = 255;
      }
    }
  } else if (packingMode === 'gray3_div2') {
    const requiredSubpixels = outputWidthPx * 2;
    const padTotal = Math.max(0, requiredSubpixels - sourceWidthPx);
    const padLeft = Math.floor(padTotal / 2);

    for (let y = 0; y < sourceHeightPx; y += 1) {
      const srcRow = y * sourceWidthPx;
      const outRow = y * outputWidthPx;
      for (let x = 0; x < outputWidthPx; x += 1) {
        const sx = x * 2 - padLeft;
        const a = sx >= 0 && sx < sourceWidthPx ? sourceRgba[(srcRow + sx) * 4] : 0;
        const b = sx + 1 >= 0 && sx + 1 < sourceWidthPx ? sourceRgba[(srcRow + sx + 1) * 4] : 0;
        const gray = ((a + b) >> 1);
        const pOut = (outRow + x) * 4;
        out[pOut] = gray;
        out[pOut + 1] = gray;
        out[pOut + 2] = gray;
        out[pOut + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < sourceHeightPx; y += 1) {
      const srcRow = y * sourceWidthPx;
      const outRow = y * outputWidthPx;
      for (let x = 0; x < outputWidthPx; x += 1) {
        const sx = Math.min(sourceWidthPx - 1, x);
        const gray = sourceRgba[(srcRow + sx) * 4];
        const pOut = (outRow + x) * 4;
        out[pOut] = gray;
        out[pOut + 1] = gray;
        out[pOut + 2] = gray;
        out[pOut + 3] = 255;
      }
    }
  }

  outCtx.putImageData(outImage, 0, 0);
  return canvasToPngBlob(outCanvas);
}

async function canvasToPngBlob(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Blob> {
  if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type: 'image/png' });
  }

  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise<Blob>((resolve, reject) => {
    htmlCanvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Failed to encode layer image to PNG.'));
        return;
      }
      resolve(blob);
    }, 'image/png');
  });
}

function buildTriangles(
  models: LoadedModel[],
  settings: SliceRasterSettings,
  printer: PrinterProfile,
): RasterTriangle[] {
  const widthMm = Math.max(1, printer.buildVolumeMm.width);
  const depthMm = Math.max(1, printer.buildVolumeMm.depth);
  const minX = -widthMm * 0.5;
  const minY = -depthMm * 0.5;

  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();

  const triangles: RasterTriangle[] = [];

  for (const model of models) {
    const matrix = composeModelMatrix(model.transform);
    // A negative-determinant model transform (mirror / negative scale) reflects
    // vertices without reordering them, inverting each triangle's winding. Swap
    // b<->c so the baked model stays outward-wound for the rasterizer. (#334)
    const flipWinding = matrix.determinant() < 0;
    const center = model.geometry.center;
    const geometry = model.geometry.geometry;
    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();

    if (!position) continue;

    const readVertex = (vertexIndex: number, target: THREE.Vector3) => {
      target.set(
        position.getX(vertexIndex) - center.x,
        position.getY(vertexIndex) - center.y,
        position.getZ(vertexIndex) - center.z,
      );
      target.applyMatrix4(matrix);
      return target;
    };

    if (index) {
      const idx = index.array;
      for (let i = 0; i < idx.length; i += 3) {
        const a = Number(idx[i]);
        const b = Number(idx[i + 1]);
        const c = Number(idx[i + 2]);

        readVertex(a, v0);
        readVertex(flipWinding ? c : b, v1);
        readVertex(flipWinding ? b : c, v2);

        const zMin = Math.min(v0.z, v1.z, v2.z);
        const zMax = Math.max(v0.z, v1.z, v2.z);

        const v0x = mirrorWorldX(v0.x, settings.mirrorX);
        const v0y = mirrorWorldY(v0.y, settings.mirrorY);
        const v1x = mirrorWorldX(v1.x, settings.mirrorX);
        const v1y = mirrorWorldY(v1.y, settings.mirrorY);
        const v2x = mirrorWorldX(v2.x, settings.mirrorX);
        const v2y = mirrorWorldY(v2.y, settings.mirrorY);

        triangles.push({
          zMin,
          zMax,
          x1: toPixelX(v0x, minX, widthMm, settings.widthPx),
          y1: toPixelY(v0y, minY, depthMm, settings.heightPx),
          x2: toPixelX(v1x, minX, widthMm, settings.widthPx),
          y2: toPixelY(v1y, minY, depthMm, settings.heightPx),
          x3: toPixelX(v2x, minX, widthMm, settings.widthPx),
          y3: toPixelY(v2y, minY, depthMm, settings.heightPx),
        });
      }
    } else {
      const count = position.count;
      for (let i = 0; i < count; i += 3) {
        readVertex(i, v0);
        readVertex(flipWinding ? i + 2 : i + 1, v1);
        readVertex(flipWinding ? i + 1 : i + 2, v2);

        const zMin = Math.min(v0.z, v1.z, v2.z);
        const zMax = Math.max(v0.z, v1.z, v2.z);

        const v0x = mirrorWorldX(v0.x, settings.mirrorX);
        const v0y = mirrorWorldY(v0.y, settings.mirrorY);
        const v1x = mirrorWorldX(v1.x, settings.mirrorX);
        const v1y = mirrorWorldY(v1.y, settings.mirrorY);
        const v2x = mirrorWorldX(v2.x, settings.mirrorX);
        const v2y = mirrorWorldY(v2.y, settings.mirrorY);

        triangles.push({
          zMin,
          zMax,
          x1: toPixelX(v0x, minX, widthMm, settings.widthPx),
          y1: toPixelY(v0y, minY, depthMm, settings.heightPx),
          x2: toPixelX(v1x, minX, widthMm, settings.widthPx),
          y2: toPixelY(v1y, minY, depthMm, settings.heightPx),
          x3: toPixelX(v2x, minX, widthMm, settings.widthPx),
          y3: toPixelY(v2y, minY, depthMm, settings.heightPx),
        });
      }
    }
  }

  return triangles;
}

function buildWorldMesh(models: LoadedModel[]): WorldMesh {
  const builder = new IndexedSliceMeshBuilder();
  for (const model of models) {
    builder.addGeometry(model.geometry.geometry, composeModelMatrix(model.transform), model.geometry.center, [
      { start: 0, end: getModelTriangleCount(model), section: 'model', tank: 0 },
    ]);
  }

  const visibleModelIds = new Set(models.filter((model) => model.visible).map((model) => model.id));
  buildSupportAndRaftWorldTriangles(visibleModelIds, builder, 0, models);

  const { positions, index } = builder.finish().toArrays();
  const triangleCount = index.length / 3;
  const zMin = new Float32Array(triangleCount);
  const zMax = new Float32Array(triangleCount);
  for (let t = 0; t < triangleCount; t += 1) {
    const az = positions[index[t * 3] * 3 + 2];
    const bz = positions[index[t * 3 + 1] * 3 + 2];
    const cz = positions[index[t * 3 + 2] * 3 + 2];
    zMin[t] = Math.min(az, bz, cz);
    zMax[t] = Math.max(az, bz, cz);
  }
  return { positions, index, zMin, zMax };
}

type TriangleCorners = {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  cx: number;
  cy: number;
  cz: number;
};

function readTriangleCorners(mesh: WorldMesh, triangle: number, out: TriangleCorners): void {
  const { positions, index } = mesh;
  const a = index[triangle * 3] * 3;
  const b = index[triangle * 3 + 1] * 3;
  const c = index[triangle * 3 + 2] * 3;
  out.ax = positions[a];
  out.ay = positions[a + 1];
  out.az = positions[a + 2];
  out.bx = positions[b];
  out.by = positions[b + 1];
  out.bz = positions[b + 2];
  out.cx = positions[c];
  out.cy = positions[c + 1];
  out.cz = positions[c + 2];
}

/** Returns the number of triangles in a model that belong to the actual
 *  model body (excluding imported support geometry). When explicit
 *  isSupportGeometry flag is set, it overrides repair report bounds.
 *  When the repair report has identified a clear model/support split this
 *  is the split point; when the mesh is flagged as entirely support-dominant
 *  the count is zero. */
export function effectiveModelTriangleCount(model: LoadedModel, totalTriCount = getModelTriangleCount(model)): number {
  if (model.isSupportGeometry === true) {
    return 0;
  }
  if (model.isSupportGeometry === false) {
    return totalTriCount;
  }
  const report = model.geometry.meshDefects?.nativeRepairReport;
  const modelTriCount = report?.model_triangle_count;
  if (modelTriCount != null && modelTriCount > 0) {
    return Math.min(Math.floor(modelTriCount), totalTriCount);
  }
  if (report?.likely_support_geometry) return 0;
  return totalTriCount;
}

/** Returns the total triangle count for a model's geometry
 *  (used for both counting and iteration bounds). */
export function getModelTriangleCount(model: LoadedModel): number {
  return geometryTriangleCount(model.geometry.geometry);
}

function geometryTriangleCount(geometry: THREE.BufferGeometry): number {
  const position = geometry.getAttribute('position');
  if (!position) return 0;
  const index = geometry.getIndex();
  if (index) return Math.floor(index.count / 3);
  return Math.floor(position.count / 3);
}

function countModelWorldTriangles(models: LoadedModel[]): number {
  let count = 0;
  for (const model of models) {
    count += effectiveModelTriangleCount(model);
  }
  return count;
}

export function buildProjectedCrossSectionZRange(models: LoadedModel[]): { min: number; max: number } | null {
  const visibleModels = models.filter((model) => model.visible);
  if (visibleModels.length === 0) return null;

  const mesh = buildWorldMesh(visibleModels);
  if (mesh.zMin.length === 0) return null;

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < mesh.zMin.length; i += 1) {
    minZ = Math.min(minZ, mesh.zMin[i]);
    maxZ = Math.max(maxZ, mesh.zMax[i]);
  }

  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) return null;
  return { min: minZ, max: maxZ };
}

function layerRangeForTriangle(zMin: number, zMax: number, layerHeightMm: number, totalLayers: number): [number, number] | null {
  if (totalLayers <= 0 || layerHeightMm <= 0) return null;

  const last = totalLayers - 1;
  const start = Math.ceil((zMin / layerHeightMm) - 0.5);
  const end = Math.floor((zMax / layerHeightMm) - 0.5);

  if (end < 0 || start > last) return null;

  const clampedStart = Math.max(0, Math.min(last, start));
  const clampedEnd = Math.max(0, Math.min(last, end));
  if (clampedEnd < clampedStart) return null;
  return [clampedStart, clampedEnd];
}

function buildLayerWorldTriangleBuckets(
  mesh: WorldMesh,
  totalLayers: number,
  layerHeightMm: number,
): number[][] {
  const buckets: number[][] = Array.from({ length: totalLayers }, () => []);

  for (let triIndex = 0; triIndex < mesh.zMin.length; triIndex += 1) {
    const range = layerRangeForTriangle(mesh.zMin[triIndex], mesh.zMax[triIndex], layerHeightMm, totalLayers);
    if (!range) continue;

    const [start, end] = range;
    for (let layer = start; layer <= end; layer += 1) {
      buckets[layer].push(triIndex);
    }
  }

  return buckets;
}

function buildProjectedCrossSectionQuantizedBuckets(
  mesh: WorldMesh,
  stepMm: number,
): ProjectedCrossSectionQuantizedBuckets {
  const safeStepMm = Math.max(0.0001, stepMm);
  const eps = 1e-6;
  let minLayer = Infinity;
  let maxLayer = -Infinity;

  for (let triIndex = 0; triIndex < mesh.zMin.length; triIndex += 1) {
    const start = Math.ceil((mesh.zMin[triIndex] - eps) / safeStepMm);
    const end = Math.floor((mesh.zMax[triIndex] + eps) / safeStepMm);
    if (end < start) continue;
    if (start < minLayer) minLayer = start;
    if (end > maxLayer) maxLayer = end;
  }

  if (!Number.isFinite(minLayer) || !Number.isFinite(maxLayer)) {
    return {
      stepMm: safeStepMm,
      baseLayer: 0,
      buckets: [],
    };
  }

  const buckets = Array.from({ length: Math.max(0, maxLayer - minLayer + 1) }, () => [] as number[]);

  for (let triIndex = 0; triIndex < mesh.zMin.length; triIndex += 1) {
    const start = Math.ceil((mesh.zMin[triIndex] - eps) / safeStepMm);
    const end = Math.floor((mesh.zMax[triIndex] + eps) / safeStepMm);
    if (end < start) continue;

    for (let layer = start; layer <= end; layer += 1) {
      buckets[layer - minLayer].push(triIndex);
    }
  }

  return {
    stepMm: safeStepMm,
    baseLayer: minLayer,
    buckets,
  };
}

function getProjectedCrossSectionTriangleIndicesAtZ(
  context: ProjectedCrossSectionContext,
  zMm: number,
  quantizedStepMm?: number,
): number[] | null {
  if (!Number.isFinite(quantizedStepMm) || !quantizedStepMm || quantizedStepMm <= 0) {
    return null;
  }

  const safeStepMm = Math.max(0.0001, quantizedStepMm);
  const bucketKey = safeStepMm.toFixed(5);
  let bucketSet = context.quantizedBucketsByStep.get(bucketKey);
  if (!bucketSet) {
    bucketSet = buildProjectedCrossSectionQuantizedBuckets(context.mesh, safeStepMm);
    context.quantizedBucketsByStep.set(bucketKey, bucketSet);
  }

  const layerIndex = Math.round(zMm / safeStepMm);
  const bucketIndex = layerIndex - bucketSet.baseLayer;
  if (bucketIndex < 0 || bucketIndex >= bucketSet.buckets.length) {
    return [];
  }

  return bucketSet.buckets[bucketIndex];
}

function edgePlaneIntersectionXY(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  z: number,
): [number, number] | null {
  const dz1 = az - z;
  const dz2 = bz - z;
  const crosses = (dz1 <= 0 && dz2 > 0) || (dz2 <= 0 && dz1 > 0);
  if (!crosses) return null;

  const denom = bz - az;
  if (Math.abs(denom) < 1e-8) return null;

  const t = (z - az) / denom;
  return [ax + (bx - ax) * t, ay + (by - ay) * t];
}

function pushDistinctPoint(points: Array<[number, number]>, point: [number, number]): void {
  const eps = 1e-5;
  for (let i = 0; i < points.length; i += 1) {
    if (Math.abs(points[i][0] - point[0]) <= eps && Math.abs(points[i][1] - point[1]) <= eps) {
      return;
    }
  }
  points.push(point);
}

function buildLayerSegmentsFromWorldTriangles(
  mesh: WorldMesh,
  triangleIndices: number[],
  zMm: number,
  settings: SliceRasterSettings,
  printer: PrinterProfile,
): SliceSegment2D[] {
  const widthMm = Math.max(1, printer.buildVolumeMm.width);
  const depthMm = Math.max(1, printer.buildVolumeMm.depth);
  const minX = -widthMm * 0.5;
  const minY = -depthMm * 0.5;

  const segments: SliceSegment2D[] = [];
  const tri: TriangleCorners = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, cx: 0, cy: 0, cz: 0 };

  for (let i = 0; i < triangleIndices.length; i += 1) {
    const triIndex = triangleIndices[i];
    if (zMm < mesh.zMin[triIndex] || zMm > mesh.zMax[triIndex]) continue;
    readTriangleCorners(mesh, triIndex, tri);

    const ux = tri.bx - tri.ax;
    const uy = tri.by - tri.ay;
    const uz = tri.bz - tri.az;
    const vx = tri.cx - tri.ax;
    const vy = tri.cy - tri.ay;
    const vz = tri.cz - tri.az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    // Line-of-intersection direction for tri plane ∩ z=const plane (n × +Z)
    const dirX = ny;
    const dirY = -nx;

    const points: Array<[number, number]> = [];
    const p01 = edgePlaneIntersectionXY(tri.ax, tri.ay, tri.az, tri.bx, tri.by, tri.bz, zMm);
    if (p01) pushDistinctPoint(points, p01);

    const p12 = edgePlaneIntersectionXY(tri.bx, tri.by, tri.bz, tri.cx, tri.cy, tri.cz, zMm);
    if (p12) pushDistinctPoint(points, p12);

    const p20 = edgePlaneIntersectionXY(tri.cx, tri.cy, tri.cz, tri.ax, tri.ay, tri.az, zMm);
    if (p20) pushDistinctPoint(points, p20);

    if (points.length < 2) continue;

    let p1 = points[0];
    let p2 = points[1];
    if (Math.abs(dirX) > 1e-10 || Math.abs(dirY) > 1e-10) {
      const segX = p2[0] - p1[0];
      const segY = p2[1] - p1[1];
      if ((segX * dirX + segY * dirY) < 0) {
        p1 = points[1];
        p2 = points[0];
      }
    }

    const p1xMm = mirrorWorldX(p1[0], settings.mirrorX);
    const p1yMm = mirrorWorldY(p1[1], settings.mirrorY);
    const p2xMm = mirrorWorldX(p2[0], settings.mirrorX);
    const p2yMm = mirrorWorldY(p2[1], settings.mirrorY);

    const x1 = toPixelX(p1xMm, minX, widthMm, settings.widthPx);
    const y1 = toPixelY(p1yMm, minY, depthMm, settings.heightPx);
    const x2 = toPixelX(p2xMm, minX, widthMm, settings.widthPx);
    const y2 = toPixelY(p2yMm, minY, depthMm, settings.heightPx);

    const dy = y2 - y1;
    if (Math.abs(dy) < 1e-8) continue;
    const wind = dy > 0 ? 1 : -1;

    segments.push({
      x1,
      y1,
      dxDy: (x2 - x1) / dy,
      yMin: Math.min(y1, y2),
      yMax: Math.max(y1, y2),
      wind,
    });
  }

  return segments;
}

function buildRowSegmentBuckets(heightPx: number, segments: SliceSegment2D[]): number[][] {
  const rowBuckets: number[][] = Array.from({ length: heightPx }, () => []);
  const Y_EPSILON = 1e-9;

  for (let segIndex = 0; segIndex < segments.length; segIndex += 1) {
    const seg = segments[segIndex];
    // Strict half-open ownership: ySample in [yMin, yMax)
    const rowStart = Math.ceil(seg.yMin - 0.5);
    const rowEnd = Math.ceil(seg.yMax - 0.5 - Y_EPSILON) - 1;

    if (rowEnd < 0 || rowStart >= heightPx) continue;

    const start = Math.max(0, Math.min(heightPx - 1, rowStart));
    const end = Math.max(0, Math.min(heightPx - 1, rowEnd));
    for (let row = start; row <= end; row += 1) {
      rowBuckets[row].push(segIndex);
    }
  }

  return rowBuckets;
}

function rasterizeSolidSegmentsToImage(
  widthPx: number,
  heightPx: number,
  segments: SliceSegment2D[],
  imageData: ImageData,
  baseOpaqueBlack: Uint8ClampedArray,
): void {
  const data = imageData.data;
  data.set(baseOpaqueBlack);

  const rowBuckets = buildRowSegmentBuckets(heightPx, segments);
  const intersections: Array<{ x: number; wind: number }> = [];
  const X_EPSILON = 1e-6;

  for (let y = 0; y < heightPx; y += 1) {
    intersections.length = 0;
    const ySample = y + 0.5;

    const rowSegs = rowBuckets[y];
    for (let i = 0; i < rowSegs.length; i += 1) {
      const seg = segments[rowSegs[i]];
      const x = seg.x1 + (ySample - seg.y1) * seg.dxDy;
      if (!Number.isFinite(x)) continue;
      intersections.push({ x, wind: seg.wind });
    }

    if (intersections.length === 0) continue;
    intersections.sort((a, b) => a.x - b.x);

    let winding = 0;
    let i = 0;
    while (i < intersections.length) {
      const x = intersections[i].x;
      let deltaWind = 0;
      while (i < intersections.length && Math.abs(intersections[i].x - x) <= X_EPSILON) {
        deltaWind += intersections[i].wind;
        i += 1;
      }

      winding += deltaWind;
      if (winding === 0 || i >= intersections.length) continue;

      const nextX = intersections[i].x;
      if (Math.abs(nextX - x) <= X_EPSILON) continue;
      const xStart = Math.ceil(Math.max(0, Math.min(x, nextX)));
      const xEnd = Math.floor(Math.min(widthPx - 1, Math.max(x, nextX)));

      if (xEnd >= xStart) {
        let pixelIndex = (y * widthPx + xStart) * 4;
        for (let x = xStart; x <= xEnd; x += 1) {
          data[pixelIndex] = 255;
          data[pixelIndex + 1] = 255;
          data[pixelIndex + 2] = 255;
          pixelIndex += 4;
        }
      }
    }
  }
}

async function rasterizeLayerStack(options: RasterLayerZipExportOptions): Promise<RasterizationResult> {
  throwIfAborted(options.abortSignal);
  const visibleModels = options.models.filter((model) => model.visible);
  if (visibleModels.length === 0) {
    throw new Error('No visible models available for slicing.');
  }

  const settings = resolveSliceRasterSettings(options);
  const mesh = buildWorldMesh(visibleModels);
  if (mesh.zMax.length === 0) {
    throw new Error('Unable to prepare world-space triangles from visible models.');
  }

  let maxZ = 0;
  for (let i = 0; i < mesh.zMax.length; i += 1) {
    maxZ = Math.max(maxZ, mesh.zMax[i]);
  }

  const { totalLayers, tallestObjectHeightMm } = resolveSliceLayerCount({
    maxZMm: maxZ,
    printerProfile: options.printerProfile,
    layerHeightMm: settings.layerHeightMm,
  });

  const rasterWidthPx = settings.sourceResolutionX;
  const rasterHeightPx = settings.sourceResolutionY;

  const canvas = getCanvas(rasterWidthPx, rasterHeightPx);
  const ctx = canvas.getContext('2d', { willReadFrequently: false }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) {
    throw new Error('Failed to create 2D rendering context for slicing.');
  }

  const layerTriangleBuckets = buildLayerWorldTriangleBuckets(mesh, totalLayers, settings.layerHeightMm);
  let emptyLayerPngBlob: Blob | null = null;
  let previousLayerTriangleIndices: number[] | null = null;
  let previousLayerPngBlob: Blob | null = null;
  const baseOpaqueBlack = new Uint8ClampedArray(rasterWidthPx * rasterHeightPx * 4);
  for (let i = 3; i < baseOpaqueBlack.length; i += 4) {
    baseOpaqueBlack[i] = 255;
  }
  const reusableImageData = new ImageData(rasterWidthPx, rasterHeightPx);
  reusableImageData.data.set(baseOpaqueBlack);
  ctx.putImageData(reusableImageData, 0, 0);
  const layerEntries: RasterizedLayerEntry[] = [];

  for (let layerIndex = 0; layerIndex < totalLayers; layerIndex += 1) {
    throwIfAborted(options.abortSignal);
    const zStart = layerIndex * settings.layerHeightMm;
    const zSample = (layerIndex + 0.5) * settings.layerHeightMm;

    const activeTriangleIndices = layerTriangleBuckets[layerIndex];
    let pngBlob: Blob;

    if (activeTriangleIndices.length === 0) {
      if (!emptyLayerPngBlob) {
        reusableImageData.data.set(baseOpaqueBlack);
        ctx.putImageData(reusableImageData, 0, 0);
        if (settings.xPackingMode === 'none') {
          emptyLayerPngBlob = await canvasToPngBlob(canvas);
        } else {
          emptyLayerPngBlob = await nanodlpPackRgbaToPngBlob(
            reusableImageData.data,
            rasterWidthPx,
            rasterHeightPx,
            settings.widthPx,
            settings.xPackingMode,
          );
        }
      }
      pngBlob = emptyLayerPngBlob;
    } else if (sameIndexSet(previousLayerTriangleIndices, activeTriangleIndices) && previousLayerPngBlob) {
      pngBlob = previousLayerPngBlob;
    } else {
      const segments = buildLayerSegmentsFromWorldTriangles(
        mesh,
        activeTriangleIndices,
        zSample,
          {
            ...settings,
            widthPx: rasterWidthPx,
            heightPx: rasterHeightPx,
          },
        options.printerProfile,
      );

      if (segments.length === 0) {
        if (!emptyLayerPngBlob) {
          reusableImageData.data.set(baseOpaqueBlack);
          ctx.putImageData(reusableImageData, 0, 0);
          if (settings.xPackingMode === 'none') {
            emptyLayerPngBlob = await canvasToPngBlob(canvas);
          } else {
            emptyLayerPngBlob = await nanodlpPackRgbaToPngBlob(
              reusableImageData.data,
              rasterWidthPx,
              rasterHeightPx,
              settings.widthPx,
              settings.xPackingMode,
            );
          }
        }
        pngBlob = emptyLayerPngBlob;
      } else {
        rasterizeSolidSegmentsToImage(
          rasterWidthPx,
          rasterHeightPx,
          segments,
          reusableImageData,
          baseOpaqueBlack,
        );
        if (settings.xPackingMode === 'none') {
          ctx.putImageData(reusableImageData, 0, 0);
          pngBlob = await canvasToPngBlob(canvas);
        } else {
          pngBlob = await nanodlpPackRgbaToPngBlob(
            reusableImageData.data,
            rasterWidthPx,
            rasterHeightPx,
            settings.widthPx,
            settings.xPackingMode,
          );
        }
      }
    }

    previousLayerTriangleIndices = activeTriangleIndices;
    previousLayerPngBlob = pngBlob;

    const layerUm = Math.round(zStart * 1000);
    const layerName = `layer_${String(layerIndex).padStart(5, '0')}_z_${String(layerUm).padStart(6, '0')}um.png`;
    layerEntries.push({ name: layerName, blob: pngBlob });

    if (shouldEmitProgress(layerIndex, totalLayers)) {
      options.onProgress?.(layerIndex + 1, totalLayers, 'Rasterizing layers');
    }

    if (layerIndex % 16 === 15) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      throwIfAborted(options.abortSignal);
    }
  }

  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    mode: 'raster_layer_zip_solid_v1',
    notes: [
      'JS fallback generates solid cross-sections via plane intersections and scanline fill.',
      'Used when plugin-owned WASM encoding path is unavailable or fails.',
    ],
    ...buildSliceJobManifestNodes({
      printerProfile: options.printerProfile,
      materialProfile: options.materialProfile,
      settings,
      scene: { totalLayers, tallestObjectHeightMm, models: visibleModels.map(describeSliceJobModel) },
    }),
  };

  emitMeshPrepDiagnostic('Mesh prep: complete', 4, 4, {
    triangleCount: mesh.zMax.length,
    totalLayers,
  });

  return {
    settings,
    totalLayers,
    tallestObjectHeightMm,
    visibleModels,
    layerEntries,
    manifest,
  };
}

export async function rasterizeLayersForWasm(options: RasterLayerZipExportOptions): Promise<RasterizedLayerStackForWasm> {
  const rasterized = await rasterizeLayerStack(options);
  const layerPngs: Uint8Array[] = [];

  for (let i = 0; i < rasterized.layerEntries.length; i += 1) {
    const bytes = new Uint8Array(await rasterized.layerEntries[i].blob.arrayBuffer());
    layerPngs.push(bytes);
  }

  return {
    widthPx: rasterized.settings.widthPx,
    heightPx: rasterized.settings.heightPx,
    layerHeightMm: rasterized.settings.layerHeightMm,
    totalLayers: rasterized.totalLayers,
    tallestObjectHeightMm: rasterized.tallestObjectHeightMm,
    layerPngs,
    metadataJson: JSON.stringify(rasterized.manifest),
  };
}

/** The tank list of a printer that splits its resin across tanks; empty otherwise. */
export function multiTankMaterials(printerProfile: PrinterProfile): string[] {
  const tankMaterials = printerProfile.tankMaterials ?? [];
  return printerProfile.materialMode === 'multiTank' && tankMaterials.length > 1 ? tankMaterials : [];
}

/** A model to slice and the triangle count of the mesh it is sliced from. */
export type SliceMeshItem = { model: LoadedModel; triangleCount: number };

export type SliceMeshPart = {
  /** The item the part comes from. */
  item: number;
  /** The split body the part is, by index into the model's `splitBodies`; absent for the model's own mesh. */
  body?: number;
  geometry: THREE.BufferGeometry;
  matrix: THREE.Matrix4;
  center: THREE.Vector3;
  ranges: IndexedSliceMeshRange[];
};

/** The models' meshes as the slice mesh takes them, in order, each with its section ranges. */
export function sliceMeshParts(items: readonly SliceMeshItem[], printerProfile: PrinterProfile): SliceMeshPart[] {
  // A multi-tank printer prints a body from the tank its material sits in. The
  // mapping is the material's position in the printer's tank list; anything
  // unassigned (or a single-tank printer) falls back to Tank 1.
  const tankMaterials = multiTankMaterials(printerProfile);
  const multiTank = tankMaterials.length > 0;
  const tankForMaterial = (materialId: string | undefined): number => {
    if (!multiTank || !materialId) return 0;
    const index = tankMaterials.indexOf(materialId);
    return index >= 0 ? index : 0;
  };
  const usesBodyTanks = (model: LoadedModel): boolean => (
    multiTank
    && (model.splitBodies?.length ?? 0) > 1
    && (model.bodyMaterialProfileIds?.some((id) => !!id) ?? false)
  );

  const parts: SliceMeshPart[] = [];
  items.forEach(({ model, triangleCount: totalTris }, item) => {
    const matrix = composeModelMatrix(model.transform);
    const center = model.geometry.center;
    const modelTriCount = effectiveModelTriangleCount(model, totalTris);
    const supportRange = { start: modelTriCount, end: totalTris, section: 'support', tank: 0 } as const;
    if (usesBodyTanks(model)) {
      // Bodies live in the merged model's space, so its center and matrix apply.
      model.splitBodies?.forEach((body, index) => {
        const materialId = model.bodyMaterialProfileIds?.[index] ?? model.materialProfileId;
        parts.push({
          item,
          body: index,
          geometry: body.geometry,
          matrix,
          center,
          ranges: [{ start: 0, end: geometryTriangleCount(body.geometry), section: 'model', tank: tankForMaterial(materialId) }],
        });
      });
      if (modelTriCount < totalTris) parts.push({ item, geometry: model.geometry.geometry, matrix, center, ranges: [supportRange] });
      return;
    }
    parts.push({
      item,
      geometry: model.geometry.geometry,
      matrix,
      center,
      ranges: [
        { start: 0, end: modelTriCount, section: 'model', tank: tankForMaterial(model.materialProfileId) },
        supportRange,
      ],
    });
  });
  return parts;
}

export async function buildSolidSliceMeshForWasm(options: RasterLayerZipExportOptions): Promise<SolidSliceMeshForWasm> {
  const visibleModels = options.models.filter((model) => model.visible);
  if (visibleModels.length === 0) {
    throw new Error('No visible models available for slicing.');
  }

  emitMeshPrepDiagnostic('Mesh prep: start', 0, 4, {
    visibleModelCount: visibleModels.length,
  });

  const settings = resolveSliceRasterSettings(options);
  const perfSettings = getSavedSlicingPerformanceSettings();

  const modelTriangleEstimate = countModelWorldTriangles(visibleModels);
  console.warn('[SupportAA] collector input partitions', {
    models: visibleModels.map((model) => {
      const totalTriangles = getModelTriangleCount(model);
      const effectiveModelTriangles = effectiveModelTriangleCount(model);
      const report = model.geometry.meshDefects?.nativeRepairReport;
      return {
        id: model.id,
        name: model.name,
        totalTriangles,
        effectiveModelTriangles,
        effectiveSupportTriangles: totalTriangles - effectiveModelTriangles,
        reportModelTriangles: report?.model_triangle_count ?? null,
        likelySupportGeometry: report?.likely_support_geometry === true,
        geometryCenter: model.geometry.center.toArray(),
        position: model.transform.position.toArray(),
        rotation: model.transform.rotation.toArray().slice(0, 3),
        scale: model.transform.scale.toArray(),
      };
    }),
    modelTriangleEstimate,
  });
  // Preserve closed surfaces, including their out-of-volume portions. The
  // rasterizer needs those crossings to determine winding at the plate edge.
  const builder = new IndexedSliceMeshBuilder(options.plateOffsetMm);

  const tankMaterials = multiTankMaterials(options.printerProfile);
  const multiTank = tankMaterials.length > 0;

  // Model section first (the native side takes it as the prefix), then support.
  const items = visibleModels.map((model) => ({ model, triangleCount: getModelTriangleCount(model) }));
  for (const part of sliceMeshParts(items, options.printerProfile)) {
    builder.addGeometry(part.geometry, part.matrix, part.center, part.ranges);
  }
  const modelTriangleCount = builder.modelTriangleCount;
  emitMeshPrepDiagnostic('Mesh prep: models', 1, 4, {
    modelTriangleEstimate,
    triangleCountAfterModels: builder.triangleCount,
  });

  const visibleModelIds = new Set(visibleModels.map((model) => model.id));
  buildSupportAndRaftWorldTriangles(visibleModelIds, builder, options.supportTipShrinkPercent ?? 0, visibleModels);
  emitMeshPrepDiagnostic('Mesh prep: supports', 2, 4, {
    triangleCountAfterSupports: builder.triangleCount,
  });

  if (builder.triangleCount === 0) {
    throw new Error('Unable to prepare world-space triangles from visible models.');
  }

  const maxZ = Number.isFinite(builder.maxZ)
    ? Math.max(0, builder.maxZ)
    : 0;

  const { totalLayers, tallestObjectHeightMm } = resolveSliceLayerCount({
    maxZMm: maxZ,
    printerProfile: options.printerProfile,
    layerHeightMm: settings.layerHeightMm,
  });

  const mesh = builder.finish();
  console.warn('[SupportAA] collector finalized', {
    modelTriangleCount,
    totalTriangleCount: mesh.triangleCount,
    supportTriangleCount: mesh.triangleCount - modelTriangleCount,
    vertexCount: mesh.vertexCount,
    meshBytes: mesh.byteLength,
    meshBounds: builder.meshBounds,
  });
  emitMeshPrepDiagnostic('Mesh prep: finalize', 3, 4, {
    vertexCount: mesh.vertexCount,
    triangleCount: mesh.triangleCount,
    meshBytes: mesh.byteLength,
    totalLayers,
    modelTriangleCount,
  });

  return {
    sourceWidthPx: settings.sourceResolutionX,
    sourceHeightPx: settings.sourceResolutionY,
    widthPx: settings.widthPx,
    heightPx: settings.heightPx,
    xPackingMode: settings.xPackingMode,
    pngCompressionStrategy: perfSettings.pngCompressionStrategy,
    mirrorX: settings.mirrorX,
    mirrorY: settings.mirrorY,
    modelTriangleCount,
    tankCount: multiTank ? tankMaterials.length : 1,
    ...(multiTank ? { triangleTankIndex: mesh.triangleTankIndex() } : {}),
    buildWidthMm: Math.max(1, options.printerProfile.buildVolumeMm.width),
    buildDepthMm: Math.max(1, options.printerProfile.buildVolumeMm.depth),
    layerHeightMm: settings.layerHeightMm,
    totalLayers,
    tallestObjectHeightMm,
    mesh,
    meshBounds: builder.meshBounds,
    models: visibleModels.map(describeSliceJobModel),
  };
}

export function buildProjectedCrossSectionContext(models: LoadedModel[]): ProjectedCrossSectionContext | null {
  const visibleModels = models.filter((model) => model.visible);
  if (visibleModels.length === 0) return null;

  const mesh = buildWorldMesh(visibleModels);
  if (mesh.zMin.length === 0) return null;

  return {
    mesh,
    quantizedBucketsByStep: new Map(),
  };
}

export function buildProjectedCrossSectionLoopsAtZFromContext(options: {
  context: ProjectedCrossSectionContext;
  zMm: number;
  quantizedStepMm?: number;
}): THREE.Vector2[][] {
  const mesh = options.context.mesh;
  if (mesh.zMin.length === 0) return [];

  const zMm = options.zMm + 1e-5;
  const triangleIndices = getProjectedCrossSectionTriangleIndicesAtZ(
    options.context,
    options.zMm,
    options.quantizedStepMm,
  );
  const segments: Array<[[number, number], [number, number]]> = [];

  const triangleCount = triangleIndices ? triangleIndices.length : mesh.zMin.length;
  const tri: TriangleCorners = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, cx: 0, cy: 0, cz: 0 };
  for (let i = 0; i < triangleCount; i += 1) {
    const triIndex = triangleIndices ? triangleIndices[i] : i;
    if (zMm < mesh.zMin[triIndex] || zMm > mesh.zMax[triIndex]) continue;
    readTriangleCorners(mesh, triIndex, tri);

    const ux = tri.bx - tri.ax;
    const uy = tri.by - tri.ay;
    const uz = tri.bz - tri.az;
    const vx = tri.cx - tri.ax;
    const vy = tri.cy - tri.ay;
    const vz = tri.cz - tri.az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    // Line-of-intersection direction for tri plane ∩ z=const plane (n × +Z)
    const dirX = ny;
    const dirY = -nx;

    const points: Array<[number, number]> = [];
    const p01 = edgePlaneIntersectionXY(tri.ax, tri.ay, tri.az, tri.bx, tri.by, tri.bz, zMm);
    if (p01) pushDistinctPoint(points, p01);

    const p12 = edgePlaneIntersectionXY(tri.bx, tri.by, tri.bz, tri.cx, tri.cy, tri.cz, zMm);
    if (p12) pushDistinctPoint(points, p12);

    const p20 = edgePlaneIntersectionXY(tri.cx, tri.cy, tri.cz, tri.ax, tri.ay, tri.az, zMm);
    if (p20) pushDistinctPoint(points, p20);

    if (points.length === 2) {
      let p1 = points[0];
      let p2 = points[1];
      if (Math.abs(dirX) > 1e-10 || Math.abs(dirY) > 1e-10) {
        const segX = p2[0] - p1[0];
        const segY = p2[1] - p1[1];
        if ((segX * dirX + segY * dirY) < 0) {
          p1 = points[1];
          p2 = points[0];
        }
      }
      segments.push([p1, p2]);
    }
  }

  const loops: THREE.Vector2[][] = [];
  const pointsEqual = (a: [number, number], b: [number, number], eps = 1e-5) => (
    Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps
  );

  while (segments.length > 0) {
    const [start, end] = segments.shift()!;
    const loop: Array<[number, number]> = [start, end];

    let changed = true;
    while (changed && segments.length > 0) {
      changed = false;

      for (let s = 0; s < segments.length; s += 1) {
        const [a, b] = segments[s];
        const first = loop[0];
        const last = loop[loop.length - 1];

        if (pointsEqual(last, a)) {
          loop.push(b);
          segments.splice(s, 1);
          changed = true;
          break;
        }
        if (pointsEqual(last, b)) {
          loop.push(a);
          segments.splice(s, 1);
          changed = true;
          break;
        }
        if (pointsEqual(first, a)) {
          loop.unshift(b);
          segments.splice(s, 1);
          changed = true;
          break;
        }
        if (pointsEqual(first, b)) {
          loop.unshift(a);
          segments.splice(s, 1);
          changed = true;
          break;
        }
      }
    }

    if (loop.length >= 3) {
      loops.push(loop.map(([x, y]) => new THREE.Vector2(x, y)));
    }
  }

  return loops;
}

export async function exportRasterLayerZip(options: RasterLayerZipExportOptions): Promise<RasterLayerZipArtifact> {
  throwIfAborted(options.abortSignal);
  const rasterized = await rasterizeLayerStack(options);

  const zip = new JSZip();
  const zipFolder = zip.folder('layers');
  if (!zipFolder) {
    throw new Error('Failed to initialize layers folder in ZIP.');
  }

  for (let i = 0; i < rasterized.layerEntries.length; i += 1) {
    throwIfAborted(options.abortSignal);
    const layer = rasterized.layerEntries[i];
    zipFolder.file(layer.name, layer.blob);
  }

  zip.file('manifest.json', JSON.stringify(rasterized.manifest, null, 2));

  options.onProgress?.(rasterized.totalLayers, rasterized.totalLayers, 'Compressing ZIP');
  throwIfAborted(options.abortSignal);

  const outputBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'STORE',
  });

  throwIfAborted(options.abortSignal);

  const outputName = `${asciiFileBaseName(options.filenameBase)}_layers.zip`;
  if (options.outputMode !== 'return') {
    triggerBlobDownload(outputBlob, outputName);
  }

  return {
    blob: outputBlob,
    outputName,
    totalLayers: rasterized.totalLayers,
  };
}
