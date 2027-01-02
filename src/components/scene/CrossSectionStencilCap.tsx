"use client";

import React from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { assignFields } from '@/utils/compilerControlFlow';
import { buildPeelTexture, writePeelOverlaySliceAtZ } from '@/features/shaders/mesh/stressForceHeatmap';
import type { PeelOverlay } from '@/supports/autoSupport';
import type { ModelTransform } from '@/hooks/useModelTransform';
import { quaternionFromGlobalEuler } from '@/utils/rotation';

/** Per-model transforms mutated imperatively while a gizmo drag is active.
 *  The stencil passes follow these per-frame (like the meshes themselves do)
 *  so the cap doesn't lag behind until the drag commits through React. */
export type CrossSectionLiveTransforms = ReadonlyMap<string, ModelTransform>;

export type CrossSectionStencilCapEntry = {
  id: string;
  geometry: THREE.BufferGeometry;
  center: THREE.Vector3;
  transform: ModelTransform;
  minZ?: number;
  maxZ?: number;
};

type CrossSectionStencilCapProps = {
  entries: CrossSectionStencilCapEntry[];
  /** Live per-model transforms during gizmo drags; stencil passes follow them
   *  per-frame so the cap moves with the mesh instead of snapping on release. */
  liveTransformsRef?: React.RefObject<CrossSectionLiveTransforms | null>;
  /** The root to collect stencil geometry from, read after commit. */
  sourceObjectRef?: React.RefObject<THREE.Object3D | null> | null;
  /** Changes whenever the geometry under `sourceObjectRef` should be collected again. */
  sourceObjectVersion?: unknown;
  /**
   * Extra roots to collect stencil geometry from, for geometry that does not live
   * under `sourceObjectRef`: in select mode the active model's supports are parented
   * to its own group, while the world's stay in the support drag group, and a cap
   * that only saw one of them closed neither.
   */
  extraSources?: ReadonlyArray<THREE.Object3D | null | undefined>;
  /** A stable token for `extraSources`, which is rebuilt on every render. */
  extraSourcesKey?: unknown;
  y: number;
  /** The y position of the OTHER clip boundary (if dual-cut is active).
   *  When provided, the stencil geometry is clipped by both planes so
   *  the stencil count matches the actual clipped model — eliminating
   *  stencil bleed at the opposing cut. */
  otherClipY?: number | null;
  color?: string;
  planeWidthMm: number;
  planeHeightMm: number;
  /**
   * Where the bed's volume sits, in world millimetres.
   *
   * The cap plane spans a build volume, so it has to be laid over the bed being worked
   * on: left at the origin it covers the first bed and nothing else, which is why the pink
   * scrubbing stencil showed up on plate 1 while another bed was sliced.
   */
  planeOffsetMm?: { dxMm: number; dyMm: number };
  visible?: boolean;
  capOpacity?: number;
  capDepthTest?: boolean;
  glowThicknessMm?: number;
  glowOpacity?: number;
  glowColor?: string;
  direction?: 'top' | 'bottom';
  renderOrderOffset?: number;
  peelOverlay?: PeelOverlay | null;
  debugOverrides?: CrossSectionCapDebugOverrides;
};

export type CrossSectionCapDebugSide = 'front' | 'back' | 'double';
export type CrossSectionCapDebugClipMode = 'upper' | 'lower';
export type CrossSectionCapDebugStencilMode = 'standard' | 'mirrored';

export type CrossSectionCapDebugOverrides = {
  side?: CrossSectionCapDebugSide;
  offsetMm?: number;
  rotationXDeg?: number;
  clipMode?: CrossSectionCapDebugClipMode;
  stencilMode?: CrossSectionCapDebugStencilMode;
  depthTest?: boolean;
};

type StaticStencilMeshEntry = {
  kind: 'single';
  key: string;
  geometry: THREE.BufferGeometry;
  matrix: THREE.Matrix4;
  minZ: number;
  maxZ: number;
};

type StaticStencilInstancedEntry = {
  kind: 'instanced';
  key: string;
  geometry: THREE.BufferGeometry;
  count: number;
  matrixElements: Float32Array;
  minZ: number;
  maxZ: number;
};

type StaticStencilEntry = StaticStencilMeshEntry | StaticStencilInstancedEntry;

type VisibleStaticStencilInstancedEntry = {
  key: string;
  geometry: THREE.BufferGeometry;
  capacity: number;
  matrixElements: Float32Array;
};

type ModelStencilPassEntry = {
  id: string;
  geometry: THREE.BufferGeometry;
  matrix: THREE.Matrix4;
  offset: THREE.Vector3;
  minZ: number;
  maxZ: number;
};

function StaticInstancedStencilPass({
  geometry,
  capacity,
  matrixElements,
  backMaterial,
  frontMaterial,
  backRenderOrder,
  frontRenderOrder,
}: {
  geometry: THREE.BufferGeometry;
  capacity: number;
  matrixElements: Float32Array;
  backMaterial: THREE.Material;
  frontMaterial: THREE.Material;
  backRenderOrder: number;
  frontRenderOrder: number;
}) {
  const backRef = React.useRef<THREE.InstancedMesh>(null);
  const frontRef = React.useRef<THREE.InstancedMesh>(null);

  React.useLayoutEffect(() => {
    const back = backRef.current;
    const front = frontRef.current;
    if (!back || !front) return;

    const tempMatrix = new THREE.Matrix4();
    for (let i = 0; i < capacity; i += 1) {
      tempMatrix.fromArray(matrixElements, i * 16);
      back.setMatrixAt(i, tempMatrix);
      front.setMatrixAt(i, tempMatrix);
    }

    back.count = capacity;
    front.count = capacity;
    back.instanceMatrix.needsUpdate = true;
    front.instanceMatrix.needsUpdate = true;
  }, [capacity, matrixElements]);

  return (
    <>
      <instancedMesh
        ref={backRef}
        args={[geometry, undefined, capacity]}
        material={backMaterial}
        renderOrder={backRenderOrder}
        frustumCulled={false}
        raycast={() => null}
      />
      <instancedMesh
        ref={frontRef}
        args={[geometry, undefined, capacity]}
        material={frontMaterial}
        renderOrder={frontRenderOrder}
        frustumCulled={false}
        raycast={() => null}
      />
    </>
  );
}

const StaticInstancedStencilPassMemo = React.memo(
  StaticInstancedStencilPass,
  (prev, next) => (
    prev.geometry === next.geometry
    && prev.capacity === next.capacity
    && prev.matrixElements === next.matrixElements
    && prev.backMaterial === next.backMaterial
    && prev.frontMaterial === next.frontMaterial
    && prev.backRenderOrder === next.backRenderOrder
    && prev.frontRenderOrder === next.frontRenderOrder
  ),
);
StaticInstancedStencilPassMemo.displayName = 'StaticInstancedStencilPassMemo';

function ModelStencilPass({
  entry,
  liveTransformsRef,
  backMaterial,
  frontMaterial,
  backRenderOrder,
  frontRenderOrder,
}: {
  entry: ModelStencilPassEntry;
  liveTransformsRef?: React.RefObject<CrossSectionLiveTransforms | null>;
  backMaterial: THREE.Material;
  frontMaterial: THREE.Material;
  backRenderOrder: number;
  frontRenderOrder: number;
}) {
  const groupRef = React.useRef<THREE.Group>(null);
  const followingLiveRef = React.useRef(false);

  // Gizmo drags move meshes imperatively without React renders, so the
  // committed entry.matrix goes stale mid-drag. Follow the live transform
  // per-frame, and restore the committed matrix once the drag ends.
  useFrame(() => {
    const group = groupRef.current;
    if (!group) return;
    const live = liveTransformsRef?.current?.get(entry.id) ?? null;
    if (live) {
      group.matrix.compose(live.position, quaternionFromGlobalEuler(live.rotation), live.scale);
      group.matrixWorldNeedsUpdate = true;
      followingLiveRef.current = true;
    } else if (followingLiveRef.current) {
      group.matrix.copy(entry.matrix);
      group.matrixWorldNeedsUpdate = true;
      followingLiveRef.current = false;
    }
  });

  return (
    <group key={`stencil-cap-${entry.id}`}>
      <group ref={groupRef} matrix={entry.matrix} matrixAutoUpdate={false}>
        <mesh
          geometry={entry.geometry}
          position={entry.offset}
          material={backMaterial}
          renderOrder={backRenderOrder}
          frustumCulled
          raycast={() => null}
        />
        <mesh
          geometry={entry.geometry}
          position={entry.offset}
          material={frontMaterial}
          renderOrder={frontRenderOrder}
          frustumCulled
          raycast={() => null}
        />
      </group>
    </group>
  );
}

const ModelStencilPassMemo = React.memo(
  ModelStencilPass,
  (prev, next) => (
    prev.entry === next.entry
    && prev.liveTransformsRef === next.liveTransformsRef
    && prev.backMaterial === next.backMaterial
    && prev.frontMaterial === next.frontMaterial
    && prev.backRenderOrder === next.backRenderOrder
    && prev.frontRenderOrder === next.frontRenderOrder
  ),
);
ModelStencilPassMemo.displayName = 'ModelStencilPassMemo';

function StaticSingleStencilPass({
  entry,
  backMaterial,
  frontMaterial,
  backRenderOrder,
  frontRenderOrder,
}: {
  entry: StaticStencilMeshEntry;
  backMaterial: THREE.Material;
  frontMaterial: THREE.Material;
  backRenderOrder: number;
  frontRenderOrder: number;
}) {
  return (
    <group key={`stencil-source-pass-${entry.key}`}>
      <group matrix={entry.matrix} matrixAutoUpdate={false}>
        <mesh
          geometry={entry.geometry}
          material={backMaterial}
          renderOrder={backRenderOrder}
          frustumCulled
          raycast={() => null}
        />
        <mesh
          geometry={entry.geometry}
          material={frontMaterial}
          renderOrder={frontRenderOrder}
          frustumCulled
          raycast={() => null}
        />
      </group>
    </group>
  );
}

const StaticSingleStencilPassMemo = React.memo(
  StaticSingleStencilPass,
  (prev, next) => (
    prev.entry === next.entry
    && prev.backMaterial === next.backMaterial
    && prev.frontMaterial === next.frontMaterial
    && prev.backRenderOrder === next.backRenderOrder
    && prev.frontRenderOrder === next.frontRenderOrder
  ),
);
StaticSingleStencilPassMemo.displayName = 'StaticSingleStencilPassMemo';

function materialContributesToStencil(material: THREE.Material): boolean {
  const mat = material as THREE.Material & {
    opacity?: number;
    transparent?: boolean;
    visible?: boolean;
  };

  if (mat.visible === false) return false;
  if (typeof mat.opacity === 'number' && mat.opacity <= 1e-3) return false;
  return true;
}

function meshContributesToStencil(mesh: THREE.Mesh): boolean {
  if (!mesh.visible) return false;

  const material = mesh.material;
  if (Array.isArray(material)) {
    return material.some((mat) => materialContributesToStencil(mat));
  }

  if (!material) return false;
  return materialContributesToStencil(material);
}

/**
 * Whether the object sits under a group excluded from the cap stencil.
 *
 * Scan overlays (the island overhang volume) are painted on top of the model
 * but are not part of its solid; feeding them to the stencil made the cap cover
 * the region the cross-section was cutting away.
 */
function isNoStencilSubtree(node: THREE.Object3D): boolean {
  let current: THREE.Object3D | null = node;
  while (current) {
    if (current.userData?.noStencil === true) return true;
    current = current.parent;
  }
  return false;
}

function composeTransformMatrix(transform: ModelTransform): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    transform.position,
    quaternionFromGlobalEuler(transform.rotation),
    transform.scale,
  );
}

const worldBoundsScratch = new THREE.Box3();

function getGeometryWorldZBounds(geometry: THREE.BufferGeometry, matrixWorld: THREE.Matrix4): { min: number; max: number } | null {
  let boundingBox = geometry.boundingBox;
  if (!boundingBox) {
    geometry.computeBoundingBox();
    boundingBox = geometry.boundingBox;
  }

  if (!boundingBox) return null;

  worldBoundsScratch.copy(boundingBox);
  worldBoundsScratch.applyMatrix4(matrixWorld);
  return { min: worldBoundsScratch.min.z, max: worldBoundsScratch.max.z };
}

function composeCenteredGeometryMatrix(matrix: THREE.Matrix4, center: THREE.Vector3): THREE.Matrix4 {
  const centerOffset = new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z);
  return new THREE.Matrix4().multiplyMatrices(matrix, centerOffset);
}

const INSTANCED_STENCIL_Z_BUCKET_MM = 6;
const STENCIL_RENDER_ORDER_BASE = 9800;
const STENCIL_MODEL_BACK_ORDER = STENCIL_RENDER_ORDER_BASE + 0.1;
const STENCIL_MODEL_FRONT_ORDER = STENCIL_RENDER_ORDER_BASE + 0.2;
const STENCIL_SOURCE_BACK_ORDER = STENCIL_RENDER_ORDER_BASE + 0.3;
const STENCIL_SOURCE_FRONT_ORDER = STENCIL_RENDER_ORDER_BASE + 0.4;
const STENCIL_GLOW_BACK_ORDER = STENCIL_RENDER_ORDER_BASE + 0.44;
const STENCIL_GLOW_FRONT_ORDER = STENCIL_RENDER_ORDER_BASE + 0.445;
const STENCIL_CAP_ORDER = STENCIL_RENDER_ORDER_BASE + 0.45;

type CachedModelStencilEntry = { signature: string; item: ModelStencilPassEntry };

/** One stencil entry per model, reusing the cached one while its signature holds; drops the rest. */
function updateModelStencilEntries(
  entries: ReadonlyArray<CrossSectionStencilCapEntry>,
  cache: Map<string, CachedModelStencilEntry>,
): ModelStencilPassEntry[] {
  const liveIds = new Set<string>();
  const next: ModelStencilPassEntry[] = [];

  for (const entry of entries) {
    liveIds.add(entry.id);
    const { transform, center, geometry, minZ: providedMinZ, maxZ: providedMaxZ } = entry;
    const signature = [
      geometry.uuid,
      center.x.toFixed(5),
      center.y.toFixed(5),
      center.z.toFixed(5),
      transform.position.x.toFixed(5),
      transform.position.y.toFixed(5),
      transform.position.z.toFixed(5),
      transform.rotation.x.toFixed(5),
      transform.rotation.y.toFixed(5),
      transform.rotation.z.toFixed(5),
      transform.scale.x.toFixed(5),
      transform.scale.y.toFixed(5),
      transform.scale.z.toFixed(5),
    ].join('|');

    const cached = cache.get(entry.id);
    if (cached && cached.signature === signature) {
      next.push(cached.item);
      continue;
    }

    const matrix = composeTransformMatrix(transform);
    const worldMatrix = composeCenteredGeometryMatrix(matrix, center);
    const hasProvidedBounds = Number.isFinite(providedMinZ) && Number.isFinite(providedMaxZ);
    const resolvedMinZ = hasProvidedBounds ? Number(providedMinZ) : null;
    const resolvedMaxZ = hasProvidedBounds ? Number(providedMaxZ) : null;

    let minZ = resolvedMinZ;
    let maxZ = resolvedMaxZ;

    if (minZ == null || maxZ == null) {
      const bounds = getGeometryWorldZBounds(geometry, worldMatrix);
      if (!bounds) continue;
      minZ = bounds.min;
      maxZ = bounds.max;
    }

    const rebuilt: ModelStencilPassEntry = {
      id: entry.id,
      geometry,
      matrix,
      offset: new THREE.Vector3(-center.x, -center.y, -center.z),
      minZ,
      maxZ,
    };

    cache.set(entry.id, {
      signature,
      item: rebuilt,
    });
    next.push(rebuilt);
  }

  for (const cachedId of cache.keys()) {
    if (!liveIds.has(cachedId)) {
      cache.delete(cachedId);
    }
  }

  return next;
}

const NO_STENCIL_ENTRIES: StaticStencilEntry[] = [];

/** The stencil geometry under every root present. */
function collectStaticStencilEntriesUnder(roots: ReadonlyArray<THREE.Object3D | null | undefined>): StaticStencilEntry[] {
  const results: StaticStencilEntry[] = [];
  for (const root of roots) {
    if (root) collectStaticStencilEntries(root, results);
  }
  return results;
}

/**
 * Collect the stencil geometry under one root.
 *
 * The supports a cap has to close are not always under a single object: in select
 * mode the active model's supports are parented to its own group, and the world's
 * are in the support drag group, so the cap takes both roots. Counting a mesh
 * twice is harmless - the cap draws where the stencil is non-zero, and +2 or -2
 * is still non-zero.
 */
function collectStaticStencilEntries(
    sourceObject: THREE.Object3D,
    results: StaticStencilEntry[],
): void {
    const instanceMatrix = new THREE.Matrix4();
    const worldInstanceMatrix = new THREE.Matrix4();

    sourceObject.updateWorldMatrix(true, true);
    sourceObject.traverse((node) => {
      if (isNoStencilSubtree(node)) return;
      const mesh = node as THREE.Mesh;
      if (!mesh?.isMesh) return;
      if (!meshContributesToStencil(mesh)) return;
      const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
      if (!geometry || !geometry.getAttribute('position')) return;

      const maybeInstancedMesh = mesh as THREE.InstancedMesh;
      if (maybeInstancedMesh.isInstancedMesh && maybeInstancedMesh.count > 0) {
        const initialCount = maybeInstancedMesh.count;
        const matrixElements = new Float32Array(initialCount * 16);
        const minBounds = new Float32Array(initialCount);
        const maxBounds = new Float32Array(initialCount);
        let acceptedCount = 0;

        for (let i = 0; i < initialCount; i += 1) {
          maybeInstancedMesh.getMatrixAt(i, instanceMatrix);
          worldInstanceMatrix.multiplyMatrices(mesh.matrixWorld, instanceMatrix);
          const bounds = getGeometryWorldZBounds(geometry, worldInstanceMatrix);
          if (!bounds) continue;
          minBounds[acceptedCount] = bounds.min;
          maxBounds[acceptedCount] = bounds.max;

          worldInstanceMatrix.toArray(matrixElements, acceptedCount * 16);
          acceptedCount += 1;
        }

        if (acceptedCount === 0) return;

        const compactMatrixElements = acceptedCount === initialCount
          ? matrixElements
          : matrixElements.slice(0, acceptedCount * 16);

        const compactMinBounds = minBounds
          ? (acceptedCount === initialCount ? minBounds : minBounds.slice(0, acceptedCount))
          : null;
        const compactMaxBounds = maxBounds
          ? (acceptedCount === initialCount ? maxBounds : maxBounds.slice(0, acceptedCount))
          : null;

        const compactMinBoundsSafe = compactMinBounds as Float32Array;
        const compactMaxBoundsSafe = compactMaxBounds as Float32Array;

        const bucketSize = Math.max(0.1, INSTANCED_STENCIL_Z_BUCKET_MM);
        const buckets = new Map<number, {
          matrixValues: number[];
          minZ: number;
          maxZ: number;
          count: number;
        }>();

        for (let instanceIndex = 0; instanceIndex < acceptedCount; instanceIndex += 1) {
          const minZ = compactMinBoundsSafe[instanceIndex];
          const maxZ = compactMaxBoundsSafe[instanceIndex];
          const centerZ = (minZ + maxZ) * 0.5;
          const bucketKey = Math.floor(centerZ / bucketSize);

          let bucket = buckets.get(bucketKey);
          if (!bucket) {
            bucket = {
              matrixValues: [],
              minZ,
              maxZ,
              count: 0,
            };
            buckets.set(bucketKey, bucket);
          }

          bucket.minZ = Math.min(bucket.minZ, minZ);
          bucket.maxZ = Math.max(bucket.maxZ, maxZ);
          bucket.count += 1;

          const matrixOffset = instanceIndex * 16;
          for (let elementIndex = 0; elementIndex < 16; elementIndex += 1) {
            bucket.matrixValues.push(compactMatrixElements[matrixOffset + elementIndex]);
          }
        }

        if (buckets.size <= 1) {
          let minZ = Number.POSITIVE_INFINITY;
          let maxZ = Number.NEGATIVE_INFINITY;
          for (let i = 0; i < acceptedCount; i += 1) {
            minZ = Math.min(minZ, compactMinBoundsSafe[i]);
            maxZ = Math.max(maxZ, compactMaxBoundsSafe[i]);
          }

          results.push({
            kind: 'instanced',
            key: `${mesh.uuid}:instanced`,
            geometry,
            count: acceptedCount,
            matrixElements: compactMatrixElements,
            minZ,
            maxZ,
          });
          return;
        }

        for (const [bucketKey, bucket] of buckets) {
          results.push({
            kind: 'instanced',
            key: `${mesh.uuid}:instanced:zbucket:${bucketKey}`,
            geometry,
            count: bucket.count,
            matrixElements: new Float32Array(bucket.matrixValues),
            minZ: bucket.minZ,
            maxZ: bucket.maxZ,
          });
        }
        return;
      }

      // A batched support is a plain mesh whose geometry is an
      // `InstancedBufferGeometry`: the batch writes each instance's transform
      // into the geometry's `instanceMatrix` attribute, and its own material
      // applies it. A stencil material does not, so drawing that geometry once
      // would stamp a single instance at the batch origin. Read the attribute
      // and feed the cap's instanced pass instead.
      const instancedGeometry = geometry as THREE.InstancedBufferGeometry;
      if (instancedGeometry.isInstancedBufferGeometry) {
        const matrixAttribute = instancedGeometry.getAttribute('instanceMatrix') as THREE.InstancedBufferAttribute | undefined;
        if (matrixAttribute && matrixAttribute.count > 0) {
          const count = matrixAttribute.count;
          const matrixElements = new Float32Array(count * 16);
          const meshMatrix = mesh.matrixWorld;
          for (let i = 0; i < count; i += 1) {
            instanceMatrix.fromArray(matrixAttribute.array as ArrayLike<number>, i * 16);
            worldInstanceMatrix.multiplyMatrices(meshMatrix, instanceMatrix);
            worldInstanceMatrix.toArray(matrixElements, i * 16);
          }
          results.push({
            kind: 'instanced',
            key: `${mesh.uuid}:instanced`,
            geometry,
            count,
            matrixElements,
            minZ: Number.NEGATIVE_INFINITY,
            maxZ: Number.POSITIVE_INFINITY,
          });
          return;
        }
      }

      const worldMatrix = mesh.matrixWorld.clone();
      const bounds = getGeometryWorldZBounds(geometry, worldMatrix);
      if (!bounds) return;

      results.push({
        kind: 'single',
        key: mesh.uuid,
        geometry,
        matrix: worldMatrix,
        minZ: bounds.min,
        maxZ: bounds.max,
      });
    });
}

function CrossSectionStencilCapInner({
  entries,
  liveTransformsRef,
  sourceObjectRef,
  sourceObjectVersion,
  extraSources,
  extraSourcesKey,
  y,
  otherClipY,
  color = '#ffffff',
  planeWidthMm,
  planeHeightMm,
  planeOffsetMm,
  visible = true,
  capOpacity = 1,
  capDepthTest = true,
  glowThicknessMm = 0,
  glowOpacity = 0,
  glowColor,
  direction = 'top',
  renderOrderOffset = 0,
  peelOverlay,
  debugOverrides,
}: CrossSectionStencilCapProps) {
  const isBottom = direction === 'bottom';

  const effectiveClipMode: CrossSectionCapDebugClipMode = debugOverrides?.clipMode ?? (isBottom ? 'lower' : 'upper');
  const effectiveStencilMode: CrossSectionCapDebugStencilMode = debugOverrides?.stencilMode ?? 'standard';
  const effectiveSide: CrossSectionCapDebugSide = debugOverrides?.side ?? (isBottom ? 'back' : 'front');
  // Top cap sits slightly above the cut plane; bottom cap sits slightly below.
  const effectiveOffsetMm = debugOverrides?.offsetMm ?? (isBottom ? -1e-4 : 1e-4);
  const effectiveRotationXDeg = debugOverrides?.rotationXDeg ?? 0;

  const MODEL_BACK_ORDER = STENCIL_MODEL_BACK_ORDER + renderOrderOffset;
  const MODEL_FRONT_ORDER = STENCIL_MODEL_FRONT_ORDER + renderOrderOffset;
  const SOURCE_BACK_ORDER = STENCIL_SOURCE_BACK_ORDER + renderOrderOffset;
  const SOURCE_FRONT_ORDER = STENCIL_SOURCE_FRONT_ORDER + renderOrderOffset;
  const GLOW_BACK_ORDER = STENCIL_GLOW_BACK_ORDER + renderOrderOffset;
  const GLOW_FRONT_ORDER = STENCIL_GLOW_FRONT_ORDER + renderOrderOffset;
  const CAP_ORDER = STENCIL_CAP_ORDER + renderOrderOffset;

  // Primary clip plane for this cap's stencil pass.
  //   • Top cap:    Plane(0,0,-1, y)  → keeps z ≤ y (same as model's clipUpper)
  //   • Bottom cap: Plane(0,0,1, -y)  → keeps z ≥ y (same as model's clipLower)
  // As in Three.js clipping-stencil example, stencil geometry uses only this
  // primary plane. The cap plane itself is clipped by the other boundary.
  const [clipPlane] = React.useState(() => (
    effectiveClipMode === 'lower'
      ? new THREE.Plane(new THREE.Vector3(0, 0, 1), -y)
      : new THREE.Plane(new THREE.Vector3(0, 0, -1), y)
  ));

  // The "other" clip plane constrains the stencil geometry to the same
  // region the real model is clipped to.  For the top cap (upper clip mode),
  // the other plane is the lower boundary and vice-versa.
  // Mutated in place like the primary clip plane, so slider dragging doesn't
  // recreate materials every frame.
  const [otherClipPlane] = React.useState(() => new THREE.Plane());
  const hasOtherClip = otherClipY != null;

  React.useLayoutEffect(() => {
    if (effectiveClipMode === 'lower') {
      clipPlane.normal.set(0, 0, 1);
      assignFields(clipPlane, { constant: -y });
    } else {
      clipPlane.normal.set(0, 0, -1);
      assignFields(clipPlane, { constant: y });
    }
  }, [clipPlane, effectiveClipMode, y]);

  React.useLayoutEffect(() => {
    if (otherClipY == null) return;
    // The other boundary is the opposite direction from this cap's clip.
    // Top cap (upper) → other boundary is lower: Plane(0,0,1, -otherClipY)
    // Bottom cap (lower) → other boundary is upper: Plane(0,0,-1, otherClipY)
    if (effectiveClipMode === 'upper') {
      otherClipPlane.normal.set(0, 0, 1);
      assignFields(otherClipPlane, { constant: -otherClipY });
    } else {
      otherClipPlane.normal.set(0, 0, -1);
      assignFields(otherClipPlane, { constant: otherClipY });
    }
  }, [effectiveClipMode, otherClipPlane, otherClipY]);

  const stencilBase = React.useMemo(() => {
    const material = new THREE.MeshBasicMaterial();
    material.depthWrite = false;
    material.depthTest = false;
    material.colorWrite = false;
    material.stencilWrite = true;
    material.stencilFunc = THREE.AlwaysStencilFunc;
    return material;
  }, []);

  // Secondary clip plane for the cap plane itself when dual-cutting.
  const capClipPlanes = React.useMemo(() => {
    if (!hasOtherClip) return null;
    return [otherClipPlane];
  }, [hasOtherClip, otherClipPlane]);

  const stencilBack = React.useMemo(() => {
    const material = stencilBase.clone();
    material.side = THREE.BackSide;
    // IMPORTANT: Keep stencil source clipped by the PRIMARY plane only.
    // Clipping stencil source by both boundaries makes the source geometry
    // open at both ends, which can corrupt winding parity (e.g. bottom cap
    // appearing both up into the model and down out of it).
    material.clippingPlanes = [clipPlane];
    const op = effectiveStencilMode === 'mirrored' ? THREE.DecrementWrapStencilOp : THREE.IncrementWrapStencilOp;
    material.stencilFail = op;
    material.stencilZFail = op;
    material.stencilZPass = op;
    return material;
  }, [clipPlane, effectiveStencilMode, stencilBase]);

  const stencilFront = React.useMemo(() => {
    const material = stencilBase.clone();
    material.side = THREE.FrontSide;
    material.clippingPlanes = [clipPlane];
    const op = effectiveStencilMode === 'mirrored' ? THREE.IncrementWrapStencilOp : THREE.DecrementWrapStencilOp;
    material.stencilFail = op;
    material.stencilZFail = op;
    material.stencilZPass = op;
    return material;
  }, [clipPlane, effectiveStencilMode, stencilBase]);

  const capPlaneGeometry = React.useMemo(() => {
    return new THREE.PlaneGeometry(
      Math.max(1, planeWidthMm),
      Math.max(1, planeHeightMm),
    );
  }, [planeHeightMm, planeWidthMm]);

  const invalidate = useThree((state) => state.invalidate);
  const peelTexture = React.useMemo(
    () => (peelOverlay ? buildPeelTexture(peelOverlay) : null),
    [peelOverlay],
  );
  React.useEffect(() => {
    if (peelTexture && peelTexture.enabled > 0 && peelOverlay) {
      writePeelOverlaySliceAtZ(peelTexture.tex, peelOverlay, y);
    }
    invalidate();
  }, [peelTexture, peelOverlay, y, invalidate]);
  React.useEffect(() => () => {
    if (peelTexture && peelTexture.enabled > 0) peelTexture.tex.dispose();
  }, [peelTexture]);

  const capPlaneMaterial = React.useMemo(() => {
    const resolvedOpacity = Math.max(0, Math.min(1, capOpacity));
    const isOpaqueCap = resolvedOpacity >= 0.999;
    const resolvedSide = effectiveSide === 'back'
      ? THREE.BackSide
      : effectiveSide === 'double'
        ? THREE.DoubleSide
        : THREE.FrontSide;
    if (peelTexture && peelTexture.enabled > 0) {
      return new THREE.ShaderMaterial({
        uniforms: {
          uPeelTex: { value: peelTexture.tex },
          uPeelMin: { value: peelTexture.min },
          uPeelInvSize: { value: peelTexture.invSize },
          uOpacity: { value: resolvedOpacity },
        },
        vertexShader: `
          varying vec3 vCapWorldPos;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vCapWorldPos = wp.xyz;
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: `
          uniform sampler2D uPeelTex;
          uniform vec2 uPeelMin;
          uniform vec2 uPeelInvSize;
          uniform float uOpacity;
          varying vec3 vCapWorldPos;
          void main() {
            vec2 uv = (vCapWorldPos.xy - uPeelMin) * uPeelInvSize;
            float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
            float peelRaw = texture2D(uPeelTex, uv).r * inside;
            // Stefan pressure scales as width^2; sqrt restores linear contrast so
            // thin disconnected islands (hands, blades, cape rims) stay readable
            // alongside the widest torso core.
            float peel = sqrt(clamp(peelRaw, 0.0, 1.0));

            vec3 cBase  = vec3(0.271, 0.294, 0.349);  // #454b59
            vec3 cCool  = vec3(0.180, 0.490, 0.608);  // #2e7d9b
            vec3 cTeal  = vec3(0.180, 0.714, 0.490);  // #2eb67d
            vec3 cAmber = vec3(0.961, 0.620, 0.043);  // #f59e0b
            vec3 cCrit  = vec3(0.894, 0.329, 0.329);  // #e45454

            vec3 col = mix(cCool, cTeal, smoothstep(0.08, 0.42, peel));
            col = mix(col, cAmber, smoothstep(0.42, 0.76, peel));
            col = mix(col, cCrit, smoothstep(0.76, 0.98, peel));

            float peelScaled = peel * 4.0;
            float peelDeriv = max(fwidth(peelScaled), 1e-4);
            float isoDist = abs(fract(peelScaled - 0.5) - 0.5) / peelDeriv;
            float isoLine = (1.0 - smoothstep(0.0, 1.25, isoDist)) * step(0.08, peel) * step(peel, 0.95);
            col = mix(col, vec3(1.0), isoLine * 0.28);

            vec3 outCol = mix(cBase, col, clamp(smoothstep(0.01, 0.10, peel) * 0.95, 0.0, 1.0));
            gl_FragColor = vec4(outCol, uOpacity);
          }
        `,
        side: resolvedSide,
        clippingPlanes: capClipPlanes,
        transparent: !isOpaqueCap,
        depthWrite: isOpaqueCap,
        depthTest: debugOverrides?.depthTest ?? capDepthTest,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp,
        stencilZFail: THREE.ReplaceStencilOp,
        stencilZPass: THREE.ReplaceStencilOp,
      });
    }
    const material = new THREE.MeshBasicMaterial({
      color,
      side: resolvedSide,
      clippingPlanes: capClipPlanes,
      transparent: !isOpaqueCap,
      opacity: resolvedOpacity,
      // Opaque caps must contribute depth so later transparent passes
      // (e.g. build plate helpers) don't overdraw and make the cap look
      // like it's rendering behind the plate.
      depthWrite: isOpaqueCap,
      depthTest: debugOverrides?.depthTest ?? capDepthTest,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.ReplaceStencilOp,
      stencilZFail: THREE.ReplaceStencilOp,
      stencilZPass: THREE.ReplaceStencilOp,
    });
    return material;
  }, [capClipPlanes, capDepthTest, capOpacity, color, debugOverrides?.depthTest, effectiveSide, peelTexture]);

  const glowPlaneMaterial = React.useMemo(() => {
    if (glowThicknessMm <= 0 || glowOpacity <= 0) return null;

    const material = new THREE.MeshBasicMaterial({
      color: glowColor ?? color,
      side: THREE.DoubleSide,
      clippingPlanes: capClipPlanes,
      transparent: true,
      opacity: Math.max(0, Math.min(1, glowOpacity)),
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.ReplaceStencilOp,
      stencilZFail: THREE.ReplaceStencilOp,
      stencilZPass: THREE.ReplaceStencilOp,
    });

    return material;
  }, [capClipPlanes, color, glowColor, glowOpacity, glowThicknessMm]);

  // R3F adds and removes meshes from the support group during the commit phase,
  // after render, so the traversal runs once that commit has landed: a layout
  // effect, whose state update renders again before the frame is painted. The
  // extras are rebuilt every render and keyed by `extraSourcesKey`, so the
  // traversal reads the latest ones from a ref.
  const extraSourcesRef = React.useRef(extraSources);
  React.useLayoutEffect(() => {
    extraSourcesRef.current = extraSources;
  });
  const [staticSourceEntries, setStaticSourceEntries] = React.useState<StaticStencilEntry[]>(NO_STENCIL_ENTRIES);
  React.useLayoutEffect(() => {
    setStaticSourceEntries(collectStaticStencilEntriesUnder([sourceObjectRef?.current, ...(extraSourcesRef.current ?? [])]));
  }, [sourceObjectRef, sourceObjectVersion, extraSourcesKey]);

  // Entries whose geometry and transform are unchanged keep their object, so the
  // passes memoized on them skip the render.
  const [modelStencilEntryCache] = React.useState(() => new Map<string, CachedModelStencilEntry>());
  const modelStencilEntries = React.useMemo(
    () => updateModelStencilEntries(entries, modelStencilEntryCache),
    [entries, modelStencilEntryCache],
  );

  const visibleModelStencilEntries = React.useMemo(() => {
    // IMPORTANT: Do not z-filter here. Cached world bounds can be stale or
    // conservative while transforms/support primitives update, which can
    // incorrectly suppress an entire cap pass (especially the lower cap).
    // Stencil clipping planes already constrain actual fragments precisely.
    return modelStencilEntries;
  }, [modelStencilEntries]);

  const visibleStaticSingleEntries = React.useMemo(() => {
    const visibleSingles: StaticStencilMeshEntry[] = [];
    for (const entry of staticSourceEntries) {
      if (entry.kind !== 'single') continue;
      if (y < entry.minZ || y > entry.maxZ) continue;
      visibleSingles.push(entry);
    }
    return visibleSingles;
  }, [staticSourceEntries, y]);

  // Only the instances that reach the cap's plane can contribute to it. The
  // batches are bucketed by Z when the source is traversed, so this drops the
  // buckets the plane never crosses instead of drawing every support instance
  // twice per frame.
  const visibleStaticInstancedEntries = React.useMemo<VisibleStaticStencilInstancedEntry[]>(() => {
    const visibleInstanced: VisibleStaticStencilInstancedEntry[] = [];

    for (const entry of staticSourceEntries) {
      if (entry.kind !== 'instanced') continue;
      if (y < entry.minZ || y > entry.maxZ) continue;

      visibleInstanced.push({
        key: entry.key,
        geometry: entry.geometry,
        capacity: entry.count,
        matrixElements: entry.matrixElements,
      });
    }

    return visibleInstanced;
  }, [staticSourceEntries, y]);

  const hasVisibleStaticSource = visibleStaticSingleEntries.length > 0 || visibleStaticInstancedEntries.length > 0;

  React.useEffect(() => {
    return () => {
      stencilBase.dispose();
      stencilBack.dispose();
      stencilFront.dispose();
      capPlaneGeometry.dispose();
      capPlaneMaterial.dispose();
      glowPlaneMaterial?.dispose();
    };
  }, [capPlaneGeometry, capPlaneMaterial, glowPlaneMaterial, stencilBack, stencilBase, stencilFront]);

  const modelStencilPassNodes = React.useMemo(() => {
    return visibleModelStencilEntries.map((entry) => (
      <ModelStencilPassMemo
        key={`stencil-cap-${entry.id}`}
        entry={entry}
        liveTransformsRef={liveTransformsRef}
        backMaterial={stencilBack}
        frontMaterial={stencilFront}
        backRenderOrder={MODEL_BACK_ORDER}
        frontRenderOrder={MODEL_FRONT_ORDER}
      />
    ));
  }, [liveTransformsRef, stencilBack, stencilFront, visibleModelStencilEntries, MODEL_BACK_ORDER, MODEL_FRONT_ORDER]);

  const staticSingleStencilPassNodes = React.useMemo(() => {
    return visibleStaticSingleEntries.map((entry) => (
      <StaticSingleStencilPassMemo
        key={`stencil-source-pass-${entry.key}`}
        entry={entry}
        backMaterial={stencilBack}
        frontMaterial={stencilFront}
        backRenderOrder={SOURCE_BACK_ORDER}
        frontRenderOrder={SOURCE_FRONT_ORDER}
      />
    ));
  }, [stencilBack, stencilFront, visibleStaticSingleEntries, SOURCE_BACK_ORDER, SOURCE_FRONT_ORDER]);

  const staticInstancedStencilPassNodes = React.useMemo(() => {
    return visibleStaticInstancedEntries.map((entry) => (
      <StaticInstancedStencilPassMemo
        key={`stencil-source-instanced-pass-${entry.key}`}
        geometry={entry.geometry}
        capacity={entry.capacity}
        matrixElements={entry.matrixElements}
        backMaterial={stencilBack}
        frontMaterial={stencilFront}
        backRenderOrder={SOURCE_BACK_ORDER}
        frontRenderOrder={SOURCE_FRONT_ORDER}
      />
    ));
  }, [stencilBack, stencilFront, visibleStaticInstancedEntries, SOURCE_BACK_ORDER, SOURCE_FRONT_ORDER]);

  if (!visible || (visibleModelStencilEntries.length === 0 && !hasVisibleStaticSource)) return null;

  return (
    <group>
      {modelStencilPassNodes}

      {staticSingleStencilPassNodes}

      {staticInstancedStencilPassNodes}

      {glowPlaneMaterial && glowThicknessMm > 0 && (
        <>
          <mesh
            geometry={capPlaneGeometry}
            material={glowPlaneMaterial}
            position={[planeOffsetMm?.dxMm ?? 0, planeOffsetMm?.dyMm ?? 0, y + Math.max(1e-4, glowThicknessMm)]}
            renderOrder={GLOW_BACK_ORDER}
            frustumCulled
            raycast={() => null}
          />
          <mesh
            geometry={capPlaneGeometry}
            material={glowPlaneMaterial}
            position={[planeOffsetMm?.dxMm ?? 0, planeOffsetMm?.dyMm ?? 0, y - Math.max(1e-4, glowThicknessMm)]}
            renderOrder={GLOW_FRONT_ORDER}
            frustumCulled
            raycast={() => null}
          />
        </>
      )}

      <mesh
        geometry={capPlaneGeometry}
        material={capPlaneMaterial}
        position={[planeOffsetMm?.dxMm ?? 0, planeOffsetMm?.dyMm ?? 0, y + effectiveOffsetMm]}
        rotation={effectiveRotationXDeg !== 0 ? [THREE.MathUtils.degToRad(effectiveRotationXDeg), 0, 0] : undefined}
        renderOrder={CAP_ORDER}
        frustumCulled
        raycast={() => null}
        onAfterRender={(renderer) => {
          (renderer as THREE.WebGLRenderer).clearStencil();
        }}
      />
    </group>
  );
}

const areCrossSectionStencilCapPropsEqual = (
  prev: Readonly<CrossSectionStencilCapProps>,
  next: Readonly<CrossSectionStencilCapProps>,
) => {
  return (
    prev.entries === next.entries
    && prev.liveTransformsRef === next.liveTransformsRef
    && prev.sourceObjectRef === next.sourceObjectRef
    && prev.sourceObjectVersion === next.sourceObjectVersion
    && prev.extraSourcesKey === next.extraSourcesKey
    && prev.y === next.y
    && prev.otherClipY === next.otherClipY
    && prev.color === next.color
    && prev.planeWidthMm === next.planeWidthMm
    && prev.planeHeightMm === next.planeHeightMm
    && prev.planeOffsetMm?.dxMm === next.planeOffsetMm?.dxMm
    && prev.planeOffsetMm?.dyMm === next.planeOffsetMm?.dyMm
    && prev.visible === next.visible
    && prev.capOpacity === next.capOpacity
    && prev.capDepthTest === next.capDepthTest
    && prev.glowThicknessMm === next.glowThicknessMm
    && prev.glowOpacity === next.glowOpacity
    && prev.glowColor === next.glowColor
    && prev.direction === next.direction
    && prev.renderOrderOffset === next.renderOrderOffset
    && prev.peelOverlay === next.peelOverlay
    && prev.debugOverrides?.side === next.debugOverrides?.side
    && prev.debugOverrides?.offsetMm === next.debugOverrides?.offsetMm
    && prev.debugOverrides?.rotationXDeg === next.debugOverrides?.rotationXDeg
    && prev.debugOverrides?.clipMode === next.debugOverrides?.clipMode
    && prev.debugOverrides?.stencilMode === next.debugOverrides?.stencilMode
    && prev.debugOverrides?.depthTest === next.debugOverrides?.depthTest
  );
};

const CrossSectionStencilCapMemo = React.memo(CrossSectionStencilCapInner, areCrossSectionStencilCapPropsEqual);
CrossSectionStencilCapMemo.displayName = 'CrossSectionStencilCapMemo';

export function CrossSectionStencilCap(props: CrossSectionStencilCapProps) {
  return <CrossSectionStencilCapMemo {...props} />;
}
