"use client";

import React from 'react';
import * as THREE from 'three';
import { assignFields } from '@/utils/compilerControlFlow';
import { getSceneClipPlanes } from '@/features/slicing/sceneClipStore';
import { MODEL_EDGE_OVERLAY_ENABLED } from '@/hooks/useStlGeometry';
import { useFrame, useThree } from '@react-three/fiber';
import { usePicking } from '@/components/picking';
import { MeshShaderMaterial, StressForceHeatmapMaterial, type MatcapVariant, type MeshShaderType } from '@/features/shaders/mesh';
import type { PrintabilityReport, SupportFrameStressReport } from '@/supports/autoSupport';
import { isKeyPressedSync } from '@/hotkeys/hotkeyStore';
import { OpaqueWireOverlayMaterial } from '@/features/shaders/mesh/opaqueWireMesh';
import {
  beginMeshSmoothingStroke,
  updateMeshSmoothingStroke,
  setMeshSmoothingHover,
} from '@/features/mesh-smoothing/brushController';
import {
  beginMeshSmoothingEngineStroke,
  recordMeshSmoothingEngineStrokeSample,
  ensureMeshSmoothingEngineReady,
} from '@/features/mesh-smoothing/meshSmoothingEngine';
import {
  getSupportBlockerBrushSizeMm,
  paintSupportBlockers,
  beginSupportBlockerStroke,
  setSupportBlockerHover,
} from '@/supports/autoSupport/supportBlockers';
import type { TransformMode, ModelTransform } from '@/hooks/useModelTransform';
import { useSupportPainterStore } from '@/features/support-painter/state/store';
import {
  PaintedOverlayMesh,
  SupportPainterCursor,
  useSupportPainterInteraction,
} from '@/features/support-painter/viewport';
import type { SupportMode } from '@/supports/types';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { emitImmediateModelHover } from '@/supports/interaction/pointerOcclusion';
import { MARQUEE_CANDIDATE_TINT_FACTOR } from '@/utils/marqueeCandidateTint';
import { getSupportPlacementGuideZ } from './supportPlacementGuideStore';
import { useOptimisticSelectedModelId } from './optimisticModelSelection';
import { BAKED_OCCLUSION_ATTRIBUTE, bakedOcclusionStrength, subscribeToBakedOcclusionVersions } from '@/features/scene/bakedOcclusion';
import { prewarmSupportPlacementAsync } from '@/supports/PlacementLogicV3/supportPlacementPrewarm';
import { modelGeometryOf, setModelNodeGeometries } from '@/supports/autoSupport/meshStore';

// Scratch raycaster reused for clip-zone fallback raycasts.
/** three-mesh-bvh reads `firstHitOnly` off the raycaster; three's own type lacks it. */
type BvhRaycaster = THREE.Raycaster & { firstHitOnly?: boolean };
const _clipFallbackRaycaster: BvhRaycaster = new THREE.Raycaster();
const _plateScale = new THREE.Vector3();

/**
 * Printed millimetres per unit of `object`'s mesh. The brushes are sized in millimetres
 * and paint the mesh in its own units, so a model scaled on the plate needs its radius
 * divided by this. A non-uniform scale gets the mean.
 */
function mmPerMeshUnit(object: THREE.Object3D): number {
  _plateScale.setFromMatrixScale(object.matrixWorld);
  const scale = Math.cbrt(Math.abs(_plateScale.x * _plateScale.y * _plateScale.z));
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}
const _interiorCavityRaycaster: BvhRaycaster = new THREE.Raycaster();
const _interiorCavityRaycastMesh = new THREE.Mesh();

// Mini-cache for clip-aware fallback raycasts.  Near the clip boundary the
// primary hit oscillates between visible/clipped zones, causing a BVH
// raycast on ~50% of pointer-move frames.  Caching the previous fallback
// result by quantised ray origin + direction eliminates redundant raycasts
// when the pointer hasn't moved meaningfully.
const _clipCacheQuant = 0.15; // mm position quantisation
const EMPTY_BODY_INDICES: number[] = [];

/** Stencil passes for the selection silhouette: the mask, then the rim above the scene. */
const MATERIAL_OUTLINE_MASK_ORDER = 100000;
const MATERIAL_OUTLINE_ORDER = 100001;
const MATERIAL_HOVER_OUTLINE_MASK_ORDER = 99998;
const MATERIAL_HOVER_OUTLINE_ORDER = 99999;

/**
 * One body of a multi-body 3MF. When a body is selected it has to sit above its
 * X-rayed neighbours even where a neighbour's surface is nearer the camera (a box
 * around a sphere), so the selected body is drawn last, in the transparent pass,
 * without depth testing. Everything else behaves like any opaque surface.
 */
/**
 * The support placement guide's material. Width, colour and opacity are written
 * by `stylePlacementGuide`, so changing one does not rebuild the material and
 * recompile its shader.
 */
function createPlacementGuideMaterial(planes: THREE.Plane[]): THREE.ShaderMaterial {
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    clippingPlanes: planes,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    toneMapped: false,
    uniforms: {
      uPlaneZ: { value: 0 },
      uLineWidthMm: { value: 0 },
      uLineColor: { value: new THREE.Color() },
      uOpacity: { value: 0 },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;

      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      uniform float uPlaneZ;
      uniform float uLineWidthMm;
      uniform vec3 uLineColor;
      uniform float uOpacity;

      void main() {
        // How steeply the surface crosses the guide plane: 1 on a vertical
        // wall, 0 on a face lying in the plane.
        vec3 worldNormal = normalize(vWorldNormal);
        float slope = sqrt(max(0.0, 1.0 - worldNormal.z * worldNormal.z));

        // Distance from the plane's contour measured *along the surface*, so
        // uLineWidthMm paints the same stripe width at any tilt. Measured in
        // world Z alone the stripe smears to width / sin(tilt) -- a wide band
        // on shallow faces, the whole face on one parallel to the plane.
        float surfaceDist = abs(vWorldPos.z - uPlaneZ) / max(slope, 0.02);

        float baseHalfWidth = max(0.0005, uLineWidthMm * 0.5);
        float aa = max(fwidth(surfaceDist) * 1.15, 0.0012);
        float feather = min(
          max(aa * 1.15, baseHalfWidth * 0.16),
          max(aa * 1.1, baseHalfWidth * 0.55)
        );

        float lineMask = 1.0 - smoothstep(baseHalfWidth - feather, baseHalfWidth + feather, surfaceDist);
        if (lineMask <= 0.001) discard;

        // A face lying in the plane has no contour to trace, only a coincident
        // region: keep it a faint wash rather than a stripe as wide as the face.
        // Above ~3 degrees of tilt the stripe is real and gets full strength.
        float slopeFade = mix(0.18, 1.0, smoothstep(0.01, 0.06, slope));

        float alpha = uOpacity * lineMask * slopeFade;
        gl_FragColor = vec4(uLineColor, alpha);
      }
    `,
  });
  return material;
}

function stylePlacementGuide(
  material: THREE.ShaderMaterial,
  lineWidthMm: number | undefined,
  opacity: number | undefined,
  color: string | undefined,
): void {
  material.uniforms.uLineWidthMm.value = Math.max(0.02, lineWidthMm ?? 0.24);
  material.uniforms.uOpacity.value = THREE.MathUtils.clamp(opacity ?? 0.62, 0, 1);
  (material.uniforms.uLineColor.value as THREE.Color).set(color ?? '#baf72e');
}

/** No bake has landed in a render that has no window. */
function noBakedAo(): number {
  return 0;
}

/** The AO strength `geometry` draws with: 0 until a bake covering every vertex lands in it. */
function bakedAoStrengthOf(geometry: THREE.BufferGeometry, intensity: number): number {
  const occlusion = geometry.getAttribute(BAKED_OCCLUSION_ATTRIBUTE);
  return occlusion && occlusion.count === geometry.getAttribute('position').count
    ? bakedOcclusionStrength(intensity)
    : 0;
}

/**
 * A raycast that delegates to THREE.Mesh.prototype.raycast unless the ghost is
 * dissolved close to the camera. Both flags are read at call time.
 */
function createSupportDimRaycast(
  dimmed: { readonly current: boolean },
  blocked: { readonly current: boolean },
): THREE.Mesh['raycast'] {
  return function supportDimRaycast(
    this: THREE.Mesh,
    raycaster: THREE.Raycaster,
    intersects: THREE.Intersection[],
  ) {
    if (dimmed.current && blocked.current) return;
    // Hit the model's own mesh, not the display mesh it draws, so every
    // `faceIndex` a consumer reads addresses `geometry` — the mesh the scans,
    // the blockers and the BVH are built on.
    const own = modelGeometryOf(this);
    const drawn = this.geometry;
    if (own === drawn) {
      THREE.Mesh.prototype.raycast.call(this, raycaster, intersects);
      return;
    }
    this.geometry = own;
    try {
      THREE.Mesh.prototype.raycast.call(this, raycaster, intersects);
    } finally {
      this.geometry = drawn;
    }
  } as THREE.Mesh['raycast'];
}

/** Hands a mounted node to a ref a parent passed in, callback or object. */
function forwardNode<T>(ref: React.Ref<T> | undefined, node: T | null): void {
  if (typeof ref === 'function') ref(node);
  else if (ref) (ref as React.RefObject<T | null>).current = node;
}

/**
 * The ghost material for a dimmed model while supports are edited, with a Bayer
 * dither dissolve driven by `userData.ditherAmount` (0 = solid, 1 = gone).
 */
function createSupportDimMaterial(color: THREE.ColorRepresentation, opacity: number): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color,
    transparent: true,
    opacity,
    roughness: 0.55,
    metalness: 0.02,
    side: THREE.FrontSide,
    depthWrite: true,
  });
  // Custom cache key ensures this program is never shared with other MeshStandardMaterials.
  mat.customProgramCacheKey = () => 'df-support-dim-dither';
  // The frame loop ramps this one uniform; the compiled program shares it.
  const ditherAmount: THREE.IUniform<number> = { value: 0.0 };
  mat.userData.ditherAmount = ditherAmount;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms['uDitherAmount'] = ditherAmount;
    shader.fragmentShader = 'uniform float uDitherAmount;\n' + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <dithering_fragment>',
      `#include <dithering_fragment>
if (uDitherAmount > 0.0) {
int _bx = int(mod(gl_FragCoord.x, 4.0));
int _by = int(mod(gl_FragCoord.y, 4.0));
vec4 _brow;
if      (_by == 0) _brow = vec4( 0.0,  8.0,  2.0, 10.0);
else if (_by == 1) _brow = vec4(12.0,  4.0, 14.0,  6.0);
else if (_by == 2) _brow = vec4( 3.0, 11.0,  1.0,  9.0);
else               _brow = vec4(15.0,  7.0, 13.0,  5.0);
float _bv;
if      (_bx == 0) _bv = _brow.x;
else if (_bx == 1) _bv = _brow.y;
else if (_bx == 2) _bv = _brow.z;
else               _bv = _brow.w;
if (uDitherAmount > _bv / 16.0) discard;
}`,
    );
  };
  return mat;
}

function BodySurface({
  geometry,
  position,
  color,
  shaderType,
  selected,
  hiddenBySelectedBody,
  hovered,
  useVertexColors,
  hoverTintColor,
  selectedTintColor,
  hoverTintStrength,
  selectedTintStrength,
  matcapVariant,
  flatUseVertexColors,
  materialRoughness,
  clippingPlanes,
  xrayOpacity,
  heatmapMinAngle,
  heatmapMaxAngle,
  heatmapColors,
  bakedAoStrength,
  stressHeatmapReport,
  printabilityHeatmap,
}: {
  geometry: THREE.BufferGeometry;
  position: THREE.Vector3;
  color?: string;
  shaderType: MeshShaderType;
  selected: boolean;
  /** X-rayed while another body of the same model is selected: masked against it. */
  hiddenBySelectedBody: boolean;
  hovered: boolean;
  useVertexColors: boolean;
  hoverTintColor?: string;
  selectedTintColor?: string;
  hoverTintStrength?: number;
  selectedTintStrength?: number;
  matcapVariant?: MatcapVariant;
  flatUseVertexColors?: boolean;
  materialRoughness?: number;
  clippingPlanes: THREE.Plane[];
  xrayOpacity?: number;
  heatmapMinAngle?: number;
  heatmapMaxAngle?: number;
  heatmapColors?: string[];
  bakedAoStrength?: number;
  stressHeatmapReport?: SupportFrameStressReport | null;
  /** Demand-side paint; drawn by the same heatmap material when present. */
  printabilityHeatmap?: PrintabilityReport | null;
}) {
  const meshRef = React.useRef<THREE.Mesh>(null);
  // An X-rayed neighbour is stencil-masked against the selected body's silhouette,
  // which is drawn by its rim pass. That keeps the selected body's own surface an
  // ordinary opaque draw — lifting it through the transparent pass made a hollow
  // box self-overdraw and look like glass.
  const savedByMaterial = React.useRef(new Map<string, {
    stencilWrite: boolean;
    stencilRef: number;
    stencilFunc: THREE.StencilFunc;
    stencilFail: THREE.StencilOp;
    stencilZFail: THREE.StencilOp;
    stencilZPass: THREE.StencilOp;
  }>());

  React.useEffect(() => {
    const material = meshRef.current?.material as THREE.Material | undefined;
    if (!material) return;
    const saved = savedByMaterial.current;
    const key = material.uuid;

    if (hiddenBySelectedBody) {
      if (!saved.has(key)) {
        saved.set(key, {
          stencilWrite: material.stencilWrite,
          stencilRef: material.stencilRef,
          stencilFunc: material.stencilFunc,
          stencilFail: material.stencilFail,
          stencilZFail: material.stencilZFail,
          stencilZPass: material.stencilZPass,
        });
      }
      material.stencilWrite = true;
      material.stencilRef = 1;
      material.stencilFunc = THREE.NotEqualStencilFunc;
      material.stencilFail = THREE.KeepStencilOp;
      material.stencilZFail = THREE.KeepStencilOp;
      material.stencilZPass = THREE.KeepStencilOp;
    } else {
      const prior = saved.get(key);
      if (!prior) return;
      Object.assign(material, prior);
      saved.delete(key);
    }
    material.needsUpdate = true;
  }, [hiddenBySelectedBody, shaderType]);

  return (
    <mesh
      ref={meshRef}
      geometry={geometry}
      position={position}
      renderOrder={selected ? 0 : 10010}
      raycast={() => {}}
    >
      {stressHeatmapReport || printabilityHeatmap ? (
        <StressForceHeatmapMaterial
          report={stressHeatmapReport}
          printability={printabilityHeatmap}
          clippingPlanes={clippingPlanes}
          materialRoughness={materialRoughness}
        />
      ) : (
        <MeshShaderMaterial
          shaderType={shaderType}
          isSelected={selected}
          isHovered={hovered}
          useVertexColors={useVertexColors}
          hoverTintColor={hoverTintColor}
          selectedTintColor={selectedTintColor}
          hoverTintStrength={hoverTintStrength}
          selectedTintStrength={selectedTintStrength}
          meshColor={color}
          matcapVariant={matcapVariant}
          flatUseVertexColors={flatUseVertexColors}
          materialRoughness={materialRoughness}
          clippingPlanes={clippingPlanes}
          xrayOpacity={xrayOpacity}
          heatmapMinAngle={heatmapMinAngle}
          heatmapMaxAngle={heatmapMaxAngle}
          heatmapColors={heatmapColors}
          bakedAoStrength={bakedAoStrength}
        />
      )}
    </mesh>
  );
}

type MaterialOutlineRimProps = {
  geometry: THREE.BufferGeometry;
  position: THREE.Vector3;
  scale: number;
  color: string;
  opacity: number;
  maskOrder: number;
  rimOrder: number;
  planes?: THREE.Plane[];
};

/**
 * A stencil-masked silhouette: backfaces of the model, expanded, drawn only where
 * the model's own stencil is clear, with no depth test.
 *
 * Without the mask a depth-test-free rim paints the whole model; without clearing
 * the depth test it is hidden under the plate and grid, which draw after it.
 */
function MaterialOutlineRim({
  geometry,
  position,
  scale,
  color,
  opacity,
  maskOrder,
  rimOrder,
  planes,
}: MaterialOutlineRimProps) {
  return (
    <>
      <mesh geometry={geometry} position={position} renderOrder={maskOrder} raycast={() => {}}>
        <meshBasicMaterial
          colorWrite={false}
          depthWrite={false}
          depthTest={false}
          stencilWrite
          stencilRef={1}
          stencilFunc={THREE.AlwaysStencilFunc}
          stencilZPass={THREE.ReplaceStencilOp}
          clippingPlanes={planes}
        />
      </mesh>
      <mesh geometry={geometry} position={position} scale={scale} renderOrder={rimOrder} raycast={() => {}}>
        <meshBasicMaterial
          color={color}
          side={THREE.BackSide}
          transparent
          opacity={opacity}
          depthWrite={false}
          depthTest={false}
          // Mask wrote 1 across the model; draw the rim only where it is not 1.
          stencilWrite
          stencilRef={1}
          stencilFunc={THREE.NotEqualStencilFunc}
          stencilFail={THREE.KeepStencilOp}
          stencilZFail={THREE.KeepStencilOp}
          stencilZPass={THREE.KeepStencilOp}
          toneMapped={false}
          clippingPlanes={planes}
        />
      </mesh>
    </>
  );
}
let _clipCacheKey = '';
let _clipCacheResult: THREE.Intersection | null = null;

function clipRayCacheKey(ray: THREE.Ray): string {
    const Q = _clipCacheQuant;
    const o = ray.origin;
    const d = ray.direction;
    // Quantise origin (position) and direction (unit vector × 1000 for precision).
    return `${Math.round(o.x / Q)},${Math.round(o.y / Q)},${Math.round(o.z / Q)},${Math.round(d.x * 1000)},${Math.round(d.y * 1000)},${Math.round(d.z * 1000)}`;
}

/**
 * When the primary ray hit falls in the clipped (hidden) portion of a mesh,
 * find the nearest hit within the visible Z range by raycasting with `near`
 * set just past the clipped surface. This skips the outer wall entirely and
 * uses firstHitOnly=true so the BVH stops at the very first triangle hit —
 * O(log n) instead of scanning all faces.
 *
 * Results are cached by quantised ray so near-duplicate pointer moves
 * (common at clip boundaries) skip the BVH entirely.
 */
function findClipAwareHit(
  ray: THREE.Ray,
  mesh: THREE.Object3D,
  clipLower: number | null | undefined,
  clipUpper: number | null | undefined,
  primaryDistance: number,
): THREE.Intersection | null {
  // Check ray cache — skip BVH if the ray hasn't changed meaningfully.
  const cacheKey = clipRayCacheKey(ray) + `,${clipLower ?? ''},${clipUpper ?? ''}`;
  if (cacheKey === _clipCacheKey) {
    return _clipCacheResult;
  }

  const rc = _clipFallbackRaycaster;
  rc.ray.copy(ray);
  // Skip past the already-found clipped surface.
  rc.near = primaryDistance + 0.05;
  // Bound the search — models fit within the build volume.
  rc.far = primaryDistance + 500;
  rc.firstHitOnly = true;
  const hits: THREE.Intersection[] = [];
  (mesh as THREE.Mesh).raycast(rc, hits);
  // Reset to safe defaults.
  rc.near = 0;
  rc.far = Infinity;
  rc.firstHitOnly = false;
  if (hits.length === 0) {
    _clipCacheKey = cacheKey;
    _clipCacheResult = null;
    return null;
  }
  const hit = hits[0];
  if (
    (clipUpper != null && hit.point.z > clipUpper) ||
    (clipLower != null && hit.point.z < clipLower)
  ) {
    _clipCacheKey = cacheKey;
    _clipCacheResult = null;
    return null;
  }
  _clipCacheKey = cacheKey;
  _clipCacheResult = hit;
  return hit;
}

function findInteriorCavityHit(
  ray: THREE.Ray,
  modelMesh: THREE.Object3D,
  cavityGeometry: THREE.BufferGeometry,
  modelId: string,
): THREE.Intersection | null {
  const rc = _interiorCavityRaycaster;
  rc.ray.copy(ray);
  // The ray comes from the camera, so its origin sits wherever the current zoom
  // puts it — hundreds of scene units away, and the number grows without bound as
  // the user zooms out. An absolute bound here silently misses the cavity (the
  // first hit is simply out of range) and both the hole-punch and the support
  // press then bail, which is what "interior placement stopped working" looks
  // like. `firstHitOnly` already makes this cheap, so there is no bound to keep.
  rc.near = 0;
  rc.far = Infinity;
  rc.firstHitOnly = true;

  const mesh = _interiorCavityRaycastMesh;
  mesh.geometry = cavityGeometry;
  mesh.matrixWorld.copy(modelMesh.matrixWorld);
  mesh.matrixAutoUpdate = false;
  mesh.userData = {
    modelId,
    supportPlacementSurface: 'interior',
  };

  const hits: THREE.Intersection[] = [];
  mesh.raycast(rc, hits);

  rc.near = 0;
  rc.far = Infinity;
  rc.firstHitOnly = false;

  if (hits.length === 0) return null;
  const hit = hits[0];
  hit.object = mesh;
  return hit;
}

/**
 * Check whether any non-model intersection exists in the visible clip zone.
 * Used to decide if a clipped model-mesh hit should let events propagate
 * through to support objects behind the clipped surface.
 */
function hasVisibleNonModelIntersection(
  intersections: THREE.Intersection[],
  modelObject: THREE.Object3D,
  clipLower: number | null | undefined,
  clipUpper: number | null | undefined,
): boolean {
  for (const int of intersections) {
    // Skip the model mesh itself (can appear multiple times for inner wall)
    if (int.object === modelObject) continue;
    // Gizmo handles have their own interaction system (GPU pick +
    // isGizmoHoverCategory); skip them here so a behind-the-model gizmo
    // doesn't incorrectly trigger cross-section event propagation.
    if (int.object.userData?.isGizmoHandle) continue;
    // Check the hit is within visible clip bounds
    if (clipUpper != null && int.point.z > clipUpper) continue;
    if (clipLower != null && int.point.z < clipLower) continue;
    return true;
  }
  return false;
}

function hasVisibleHolePunchIntersection(
  intersections: THREE.Intersection[],
  clipLower: number | null | undefined,
  clipUpper: number | null | undefined,
): boolean {
  for (const hit of intersections) {
    if (hit.object.userData.isHolePunch !== true) continue;
    if (clipUpper != null && hit.point.z > clipUpper) continue;
    if (clipLower != null && hit.point.z < clipLower) continue;
    return true;
  }
  return false;
}

function StlMeshComponent({
  geometry,
  displayGeometry,
  clipLower,
  clipUpper,
  meshColor,
  meshRef,
  actualMeshRef,
  materialRoughness,
  bakedAoIntensity = 1,
  shaderType,
  matcapVariant,
  flatUseVertexColors,
  xrayOpacity,
  heatmapMinAngle,
  heatmapMaxAngle,
  heatmapColors,
  transform,
  mode,
  transformMode,
  isActiveModel,
  onSmoothingGeometryActivate,
  onSupportClick,
  onHolePunchClick,
  onHolePunchHover,
  onOrganicCutClick,
  onSupportHover,
  onActiveModelChange,
  onSelectModeDragStart,
  disableRaycast,
  blockSupportPlacement,
  modelId,
  isSelected,
  materialOutlineEnabled = false,
  bodyGeometries,
  bodyColors,
  selectedBodyIndices = EMPTY_BODY_INDICES,
  isMarqueeCandidate,
  onModelHoverPointChange,
  onModelHoverModelChange,
  revealGhostOpacity,
  hoverTintColor,
  selectedTintColor,
  hoverTintStrength,
  selectedTintStrength,
  supportNonSelectedOpacity,
  showOutOfBoundsOverlay,
  outOfBoundsMin,
  outOfBoundsMax,
  outOfBoundsStripeColor,
  supportPlacementGuideEnabled,
  supportPlacementGuideColor,
  supportPlacementGuideLineWidthMm,
  supportPlacementGuideOpacity,
  suppressModelInteraction,
  isExternallyHovered,
  deferExternalTransformUpdates,
  supportSectionGeometry,
  modelSectionGeometry,
  nonManifold = false,
  higherContrastModelEdges = false,
  edgeGeometry,
  blockerEditMode = false,
  interiorView = false,
  cavityGeometry,
  stressHeatmapReport = null,
  printabilityHeatmap = null,
  children,
}: {
  /** The model's own mesh: picking, painting, smoothing and the triangle-id overlays use it. */
  geometry: THREE.BufferGeometry;
  /** What to draw instead, when the model has a display mesh (see `GeometryWithBounds`). */
  displayGeometry?: THREE.BufferGeometry;
  clipLower?: number | null;
  clipUpper?: number | null;
  meshColor?: string;
  /** Ref to the group (for gizmo positioning) */
  meshRef?: React.Ref<THREE.Group | null>;
  /** Ref to the actual mesh (for outline effect) */
  actualMeshRef?: React.Ref<THREE.Mesh | null>;
  materialRoughness?: number;
  /** Multiplier on the baked occlusion's strength; 0 means the bake is off. */
  bakedAoIntensity?: number;
  shaderType: MeshShaderType;
  matcapVariant?: import('@/features/shaders/mesh').MatcapVariant;
  flatUseVertexColors?: boolean;
  xrayOpacity?: number;
  heatmapMinAngle?: number;
  heatmapMaxAngle?: number;
  heatmapColors?: string[];
  /** When true, overlays black edge lines on model geometry for better shape definition. */
  higherContrastModelEdges?: boolean;
  /** Hard-edge geometry for the overlay, built when the setting is on. */
  edgeGeometry?: THREE.EdgesGeometry | null;
  /** When true, suppresses the edge overlay (e.g. during voxel blocker editing). */
  blockerEditMode?: boolean;
  interiorView?: boolean;
  /** Interior cavity mesh to render as solid in Interior View Mode. */
  cavityGeometry?: THREE.BufferGeometry | null;
  transform?: ModelTransform | null;
  mode?: SupportMode;
  transformMode?: TransformMode;
  isActiveModel?: boolean;
  onSmoothingGeometryActivate?: (geometry: THREE.BufferGeometry | null) => void;
  onSupportClick?: (hit: THREE.Intersection) => void;
  onHolePunchClick?: (hit: THREE.Intersection) => void;
  onHolePunchHover?: (hit: THREE.Intersection | null) => void;
  onOrganicCutClick?: (hit: THREE.Intersection) => void;
  onSupportHover?: (hit: THREE.Intersection | null) => void;
  onActiveModelChange?: (id: string | null, options?: { selectionMode?: 'single' | 'toggle' | 'add' }) => void;
  /** In Select mode, left pointer-down on a model reports a potential XY-drag
   *  start (model + screen coords). The scene owns the actual drag. */
  onSelectModeDragStart?: (modelId: string, clientX: number, clientY: number) => void;
  disableRaycast?: boolean;
  blockSupportPlacement?: boolean;
  suppressNextClickRef?: React.RefObject<boolean>;
  /** Model ID for picking registration */
  modelId: string;
  /**
   * A multi-body 3MF's bodies, in this model's local space. When their resolved
   * colours differ (or one is selected) each body is drawn on its own so it can
   * carry its own material colour without splitting the model.
   */
  bodyGeometries?: THREE.BufferGeometry[];
  /** Resolved colour per body, aligned with `bodyGeometries`. */
  bodyColors?: Array<string | undefined>;
  /** Indices of this model's bodies that are selected. */
  selectedBodyIndices?: number[];
  /**
   * Draw a silhouette around the selected model. Multi-material printing colours
   * each mesh by its resin, so the selection tint alone can disappear into a
   * similar hue; the outline is the second, colour-independent cue.
   */
  materialOutlineEnabled?: boolean;
  /** Whether model is selected (tints material) */
  isSelected?: boolean;
  /** Whether model is currently inside marquee drag window */
  isMarqueeCandidate?: boolean;
  onModelHoverPointChange?: (point: THREE.Vector3 | null) => void;
  onModelHoverModelChange?: (modelId: string | null) => void;
  revealGhostOpacity?: number;
  hoverTintColor?: string;
  selectedTintColor?: string;
  hoverTintStrength?: number;
  selectedTintStrength?: number;
  supportNonSelectedOpacity?: number;
  interactionLodActive?: boolean;
  showOutOfBoundsOverlay?: boolean;
  outOfBoundsMin?: THREE.Vector3 | null;
  outOfBoundsMax?: THREE.Vector3 | null;
  outOfBoundsStripeColor?: string;
  /** Mounts the placement guide overlay; hover and drag enter/leave only, never per move. */
  supportPlacementGuideEnabled?: boolean;
  supportPlacementGuideColor?: string;
  supportPlacementGuideLineWidthMm?: number;
  supportPlacementGuideOpacity?: number;
  suppressModelInteraction?: boolean;
  isExternallyHovered?: boolean;
  /** While true, do not overwrite group transform from props (used during active gizmo drag). */
  deferExternalTransformUpdates?: boolean;
  /** When present (model+support mixed import), this geometry contains only the support-section
   *  triangles and is rendered as an orange overlay on top of the main mesh. */
  supportSectionGeometry?: THREE.BufferGeometry | null;
  /** When present (model+support mixed import), this geometry contains only the model-section
   *  (part) triangles. The non-manifold red overlay is scoped to this so it never stripes the
   *  supports. Falls back to the full geometry when there is no split (whole mesh is the part). */
  modelSectionGeometry?: THREE.BufferGeometry | null;
  /** When true, the model failed the manifold_csg status check (any non-manifold
   *  status). A red/clear checkerboard pattern is overlaid on the part to flag it. */
  nonManifold?: boolean;
  /** Frame stress report driving the surface peel force & hotspot heatmap shader. */
  stressHeatmapReport?: SupportFrameStressReport | null;
  /** Live printability verdict; its mask paints uncovered footprint cells on the underside. */
  printabilityHeatmap?: PrintabilityReport | null;
  children?: React.ReactNode;
}) {
  // Access GPU picking state to detect gizmo hover
  // A viewport click announces its model before the page selection render
  // lands; only the clicked mesh changes tint for that frame.
  const optimisticSelectedModelId = useOptimisticSelectedModelId();
  // A pending single-selection click is authoritative for the tint, so the
  // previous model clears in the same frame instead of waiting for the commit.
  const isEffectivelySelected = optimisticSelectedModelId !== null
    ? optimisticSelectedModelId === modelId
    : !!isSelected;
  // In multi-material mode the mesh colour *is* the assigned resin, so selection is
  // carried by the rim alone; tinting would hide the colour the user just chose.
  // Hover keeps its tint, which is transient and not the selection cue.
  const selectionTintActive = isEffectivelySelected && !materialOutlineEnabled;

  // Inverted-hull silhouette: backfaces of the model, pushed out along a uniform
  // scale. Sharing the geometry costs no extra vertex memory, and the shell is
  // mounted only while this model is selected in multi-material mode. Thin and
  // white on purpose - a rim, not a halo, and independent of the resin colour.
  const materialHoverOutlineScale = React.useMemo(() => {
    if (!materialOutlineEnabled) return 1;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const radius = geometry.boundingSphere?.radius ?? 0;
    if (!(radius > 0)) return 1;
    return 1 + Math.min(0.008, 0.18 / radius);
  }, [geometry, materialOutlineEnabled]);

  const materialOutlineScale = React.useMemo(() => {
    if (!materialOutlineEnabled || !isEffectivelySelected) return 1;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const radius = geometry.boundingSphere?.radius ?? 0;
    if (!(radius > 0)) return 1;
    // A hairline: about 0.3 mm on a typical part, capped so small parts do not
    // get a fat rim.
    return 1 + Math.min(0.012, 0.3 / radius);
  }, [geometry, isEffectivelySelected, materialOutlineEnabled]);

  // Per-body drawing: only when the bodies actually differ in colour, or one is
  // selected. A single-colour model keeps the one-mesh path.
  // While one body is being worked on, its neighbours turn to X-ray: the selected
  // body is the only solid one, and what it hides is visible through it.
  const hasBodySelection = selectedBodyIndices.length > 0;
  const bodyRenderInfos = React.useMemo(() => {
    // Interior view draws its own cavity shell, and only the merged surface.
    if (interiorView || !bodyGeometries || bodyGeometries.length < 2) return null;
    const resolved = bodyGeometries.map((_, index) => bodyColors?.[index] ?? meshColor);
    const distinct = new Set(resolved).size;
    if (distinct < 2 && selectedBodyIndices.length === 0) return null;
    return bodyGeometries.map((geometry, index) => ({
      geometry,
      color: resolved[index],
      selected: selectedBodyIndices.includes(index),
    }));
  }, [bodyColors, bodyGeometries, interiorView, meshColor, selectedBodyIndices]);

  // Note: This works because StlMesh is rendered inside PickingProvider
  const { hit } = usePicking(); // Import usePicking at top if not already used inside StlMesh
  const [isPointerHovered, setIsPointerHovered] = React.useState(false);
  const { camera } = useThree();
  const suppressNextHolePunchClickRef = React.useRef(false);
  // Same idea as hole-punch: when a pointer-down lands on a not-yet-active model
  // (a reselection click), suppress the FOLLOWING click so it only selects the
  // model instead of also dropping a cut waypoint. Captured at pointer-down
  // because by click time the model may already have become active.
  const suppressNextOrganicCutClickRef = React.useRef(false);

  const smoothingScratchLocalPointRef = React.useRef(new THREE.Vector3());
  const supportDimCameraLocalPointRef = React.useRef(new THREE.Vector3());
  const supportDimWorldScaleRef = React.useRef(new THREE.Vector3());
  const supportDimMaterialRef = React.useRef<THREE.MeshStandardMaterial | null>(null);
  const supportDimRaycastBlockedRef = React.useRef(false);
  // Kept current after each render — readable inside stable callbacks without causing re-renders.
  const isSupportDimmedRef = React.useRef(false);
  // Stable shim assigned to mesh.raycast so there is one consistent owner — no
  // two code paths fight over the value. Made on first use; see createSupportDimRaycast.
  const supportDimRaycastRef = React.useRef<THREE.Mesh['raycast'] | null>(null);

  // The scene's two shared planes, updated in place by the clip store. The
  // identity and length never change, so a scrub never recompiles a material.
  const planes = getSceneClipPlanes();

  React.useEffect(() => {
    if (mode === 'prepare' && transformMode === 'smoothing' && isActiveModel) {
      ensureMeshSmoothingEngineReady(geometry);
    }
  }, [geometry, isActiveModel, mode, transformMode]);

  // Calculate center offset for positioning
  const centerOffset = React.useMemo(() => {
    const bbox =
      geometry.boundingBox ??
      new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position') as THREE.BufferAttribute);
    return bbox.getCenter(new THREE.Vector3());
  }, [geometry]);

  const meshLocalOffset = React.useMemo(
    () => new THREE.Vector3(-centerOffset.x, -centerOffset.y, -centerOffset.z),
    [centerOffset.x, centerOffset.y, centerOffset.z],
  );

  const localGeometryBounds = React.useMemo(() => {
    return (
      geometry.boundingBox?.clone()
      ?? new THREE.Box3().setFromBufferAttribute(geometry.getAttribute('position') as THREE.BufferAttribute)
    );
  }, [geometry]);

  // The viewport draws the display mesh: the same surface with its long faces split
  // for the AO. Picking, painting, smoothing and the overlays keyed by triangle id
  // stay on `geometry`, the model's own mesh — the raycast swaps it in. Two
  // views draw `geometry` itself because they are about its triangles: the
  // wireframe shader, and smoothing, which edits `geometry` in place mid-stroke.
  const isSmoothingThisModel = mode === 'prepare' && transformMode === 'smoothing' && Boolean(isActiveModel);
  const renderGeometry = displayGeometry && shaderType !== 'wireframe' && !isSmoothingThisModel
    ? displayGeometry
    : geometry;

  // Baked per-vertex occlusion (see docs/dev/backlog.md). The bake attaches the
  // attribute in the background, so a model can gain it while mounted, and the
  // geometry object keeps its identity: the strength is read from the store on
  // every bake that lands, not from the `models` array, which every landing bake
  // used to replace and invalidate the clearance map and the raft with.
  const bakedAoStrength = React.useSyncExternalStore(
    subscribeToBakedOcclusionVersions,
    () => bakedAoStrengthOf(renderGeometry, bakedAoIntensity),
    noBakedAo,
  );

  const hasVertexColorAttribute = React.useMemo(() => {
    const colorAttr = geometry.getAttribute('color');
    return !!colorAttr && colorAttr.count > 0;
  }, [geometry]);

  // Edges geometry for Higher Contrast Model Edges overlay. Built by the
  // geometry's own producer when the setting is on (see buildModelEdgeGeometry)
  // and cached on GeometryWithBounds, so every remount reuses one build — no
  // render-time or per-mount cost here.
  const edgeLinesGeometry = edgeGeometry ?? null;

  // Derive edge color from the selection accent color so edges read as a dark,
  // saturated shade of the accent (e.g. pink accent → dark burgundy edges)
  // instead of generic black. Proportional scaling preserves hue at low luminance.
  const edgeLinesColor = React.useMemo(() => {
    const base = selectedTintColor ?? '#ec2a77';
    const hex = base.replace('#', '');
    if (hex.length !== 6) return '#1a1a1a';
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    // Scale all channels proportionally to ~22% brightness — dark enough for
    // edge contrast but the hue ratio is preserved so it reads as a tint of
    // the accent, not generic black.
    const scale = 0.22;
    const dr = Math.round(r * scale).toString(16).padStart(2, '0');
    const dg = Math.round(g * scale).toString(16).padStart(2, '0');
    const db = Math.round(b * scale).toString(16).padStart(2, '0');
    return `#${dr}${dg}${db}`;
  }, [selectedTintColor]);

  // Internal ref for the mesh element to control raycasting
  const internalMeshRef = React.useRef<THREE.Mesh>(null);
  const groupRef = React.useRef<THREE.Group | null>(null);

  const isSupportPainterStoreActive = useSupportPainterStore((state) => state.isActive);
  const isSupportPainterActive = mode === 'support' && (transformMode === 'supportPainter' || isSupportPainterStoreActive);
  const detachActivePainterPointerHandlers = Boolean(isSupportPainterActive && isActiveModel);
  useSupportPainterInteraction(internalMeshRef, detachActivePainterPointerHandlers, modelId);

  // The model's own mesh and its cavity live beside the node, not in its
  // `userData`: three deep-copies `userData` through JSON on every clone, which
  // would serialize both geometries (see setModelNodeGeometries). A layout
  // effect, so they are in place before the first raycast reaches the node.
  React.useLayoutEffect(() => {
    const mesh = internalMeshRef.current;
    if (!mesh) return;
    setModelNodeGeometries(mesh, { raycast: geometry, cavity: cavityGeometry ?? null });
    return () => setModelNodeGeometries(mesh, null);
  }, [geometry, cavityGeometry]);

  const { register, unregister } = usePicking();
  const pickIdRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    if (!internalMeshRef.current) return;
    
    pickIdRef.current = register({
      category: 'model',
      objectId: modelId,
      object: internalMeshRef.current,
    });

    return () => {
      if (pickIdRef.current !== null) {
        unregister(pickIdRef.current);
        pickIdRef.current = null;
      }
    };
  }, [modelId, register, unregister]);

  /**
   * Warm the distance field and column maps for the model that can receive
   * placement, so the first Support hover never pays the router's cold-start
   * build.
   *
   * The build runs in the column-map worker, but preparing it copies the
   * model's position array, which is large enough to matter on a plate. So it
   * runs in either editing mode, once the model has settled: opening Support
   * later then finds the map already built, instead of the first hover paying
   * for it. Prepare warms the active clearance only; Support warms the pinned
   * presets' maps as well.
   */
  React.useEffect(() => {
    if ((mode !== 'prepare' && mode !== 'support') || !isActiveModel) return;
    if (transform && transform.scale.x * transform.scale.y * transform.scale.z < 0) return;
    const mesh = internalMeshRef.current;
    if (!mesh) return;

    let cancelled = false;
    const warm = () => {
      if (cancelled) return;
      void prewarmSupportPlacementAsync(
        mesh,
        () => cancelled,
        { allClearances: mode === 'support' },
      ).catch(() => {
        // The warmup is opportunistic; an unaccelerated mesh must not break
        // the scene. The hover path reports the same problem if it matters.
      });
    };
    // Debounced: a transform drag replaces the timer on every frame, so the
    // worker is asked once the model settles rather than once per pointer move.
    // Long enough that a gesture's release is settled, never on its frame.
    const handle = window.setTimeout(warm, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [mode, isActiveModel, geometry, transform]);

  const defaultPosition = React.useMemo(() => new THREE.Vector3(0, 0, 0), []);
  const defaultQuaternion = React.useMemo(() => new THREE.Quaternion(), []);
  const defaultScale = React.useMemo(() => new THREE.Vector3(1, 1, 1), []);

  // Toggle raycasting based on camera movement to optimize performance
  const previousDisableState = React.useRef<boolean | undefined>(undefined);
  const disableRaycastPropRef = React.useRef(!!disableRaycast);
  const orbitInteractionRaycastDisabledRef = React.useRef(false);
  const raycastDisabledRef = React.useRef<THREE.Mesh['raycast']>(() => undefined);

  const applyRaycastDisabledState = React.useCallback(() => {
    const mesh = internalMeshRef.current;
    if (!mesh) return;

    const shouldDisable = disableRaycastPropRef.current || orbitInteractionRaycastDisabledRef.current;
    if (previousDisableState.current === shouldDisable) return;

    previousDisableState.current = shouldDisable;
    if (supportDimRaycastRef.current === null) {
      supportDimRaycastRef.current = createSupportDimRaycast(isSupportDimmedRef, supportDimRaycastBlockedRef);
    }
    mesh.raycast = shouldDisable ? raycastDisabledRef.current : supportDimRaycastRef.current;
  }, []);

  React.useEffect(() => {
    disableRaycastPropRef.current = !!disableRaycast;
    applyRaycastDisabledState();
  }, [applyRaycastDisabledState, disableRaycast]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;

    let resumeInteractionTimeoutId: number | null = null;

    const clearPendingResume = () => {
      if (resumeInteractionTimeoutId === null) return;
      window.clearTimeout(resumeInteractionTimeoutId);
      resumeInteractionTimeoutId = null;
    };

    const scheduleInteractionResume = (event: Event) => {
      const resumeAfterMs = Math.max(0, Number((event as CustomEvent<{ resumeAfterMs?: number }>).detail?.resumeAfterMs ?? 0));
      clearPendingResume();

      if (resumeAfterMs <= 0) {
        orbitInteractionRaycastDisabledRef.current = false;
        applyRaycastDisabledState();
        return;
      }

      resumeInteractionTimeoutId = window.setTimeout(() => {
        resumeInteractionTimeoutId = null;
        orbitInteractionRaycastDisabledRef.current = false;
        applyRaycastDisabledState();
      }, resumeAfterMs);
    };

    const handleInteractionStart = () => {
      clearPendingResume();
      orbitInteractionRaycastDisabledRef.current = true;
      applyRaycastDisabledState();
    };
    const handleOrbitEnd = (event: Event) => scheduleInteractionResume(event);
    const handlePanEnd = (event: Event) => scheduleInteractionResume(event);
    const handleZoomEnd = (event: Event) => scheduleInteractionResume(event);

    window.addEventListener('picking-orbit-start', handleInteractionStart);
    window.addEventListener('picking-orbit-end', handleOrbitEnd);
    window.addEventListener('picking-pan-start', handleInteractionStart);
    window.addEventListener('picking-pan-end', handlePanEnd);
    window.addEventListener('picking-zoom-start', handleInteractionStart);
    window.addEventListener('picking-zoom-end', handleZoomEnd);
    window.addEventListener('pointerup', handleOrbitEnd, true);
    window.addEventListener('pointercancel', handleOrbitEnd, true);
    window.addEventListener('blur', handleOrbitEnd);

    return () => {
      window.removeEventListener('picking-orbit-start', handleInteractionStart);
      window.removeEventListener('picking-orbit-end', handleOrbitEnd);
      window.removeEventListener('picking-pan-start', handleInteractionStart);
      window.removeEventListener('picking-pan-end', handlePanEnd);
      window.removeEventListener('picking-zoom-start', handleInteractionStart);
      window.removeEventListener('picking-zoom-end', handleZoomEnd);
      window.removeEventListener('pointerup', handleOrbitEnd, true);
      window.removeEventListener('pointercancel', handleOrbitEnd, true);
      window.removeEventListener('blur', handleOrbitEnd);
      clearPendingResume();
    };
  }, [applyRaycastDisabledState]);

  React.useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    if (deferExternalTransformUpdates) return;

    group.position.copy(transform?.position ?? defaultPosition);
    group.quaternion.copy(transform ? quaternionFromGlobalEuler(transform.rotation) : defaultQuaternion);
    group.scale.copy(transform?.scale ?? defaultScale);
  }, [defaultPosition, defaultQuaternion, defaultScale, deferExternalTransformUpdates, transform]);

  const schedulePointerHover = React.useCallback((next: boolean) => {
    setIsPointerHovered((prev) => (prev === next ? prev : next));
  }, []);

  React.useEffect(() => {
    if (!detachActivePainterPointerHandlers) return;
    schedulePointerHover(false);
    onModelHoverPointChange?.(null);
    onModelHoverModelChange?.(null);
    emitImmediateModelHover(null);
    onSupportHover?.(null);
  }, [
    detachActivePainterPointerHandlers,
    onModelHoverModelChange,
    onModelHoverPointChange,
    onSupportHover,
    schedulePointerHover,
  ]);

  // Use a group for proper gizmo positioning
  // Group has the transform, mesh inside is offset to center the geometry
  const baseShaderType: MeshShaderType = shaderType === 'opaque_wire_mesh' ? 'soft_clay' : shaderType;
  const showOpaqueWireOverlay = shaderType === 'opaque_wire_mesh';
  const hasGpuModelHoverId = hit.category === 'model' && typeof hit.objectId === 'string' && hit.objectId.length > 0;
  const isGizmoHoverCategory = hit.category === 'gizmo';
  const isSupportLikeHoverCategory = hit.category === 'support' || hit.category === 'segment' || hit.category === 'joint' || hit.category === 'knot' || hit.category === 'raft';
  const shouldSuppressModelInteraction = !!suppressModelInteraction;
  const isSupportShiftGesture = (
    event: {
      shiftKey?: boolean;
      nativeEvent?: { shiftKey?: boolean } | null;
      sourceEvent?: { shiftKey?: boolean } | null;
    } | null | undefined,
  ) => mode === 'support' && !!(
    event?.shiftKey
    || event?.nativeEvent?.shiftKey
    || event?.sourceEvent?.shiftKey
  );
  const hasExternalHoverSource = isExternallyHovered !== undefined;
  const isExternallyHoveredModel = !shouldSuppressModelInteraction && !!isExternallyHovered;
  const isHoveredModelFromPicking = !shouldSuppressModelInteraction && (
    hasGpuModelHoverId
      ? hit.objectId === modelId
      : (!isGizmoHoverCategory && isPointerHovered)
  );
  const isHoveredModel = hasExternalHoverSource
    ? isExternallyHoveredModel
    : (isExternallyHoveredModel || isHoveredModelFromPicking);
  const isMarqueeHovered = !shouldSuppressModelInteraction && !!isMarqueeCandidate;
  // Multi-material meshes show their resin; hover is a faint rim, not a tint.
  const hoverTintActive = (isHoveredModel || isMarqueeHovered) && !materialOutlineEnabled;
  const isSupportDimmed = typeof supportNonSelectedOpacity === 'number';
  React.useLayoutEffect(() => {
    isSupportDimmedRef.current = isSupportDimmed;
  }, [isSupportDimmed]);
  const dimmedBaseOpacity = isSupportDimmed
    ? Math.min(0.95, Math.max(0.04, supportNonSelectedOpacity))
    : null;

  // Imperative material with Bayer 4×4 dither injected via onBeforeCompile.
  // Created once (stable across re-renders) so the shader is compiled exactly once.
  const supportDimMaterialObj = React.useMemo(
    () => (isSupportDimmed ? createSupportDimMaterial(meshColor ?? '#c8c8ce', dimmedBaseOpacity ?? 0.5) : null),
    // dimmedBaseOpacity is always 0.5 at runtime but included for correctness.
    [isSupportDimmed, meshColor, dimmedBaseOpacity],
  );

  // Keep supportDimMaterialRef in sync (used by useFrame) and update clipping planes.
  React.useLayoutEffect(() => {
    supportDimMaterialRef.current = supportDimMaterialObj;
    if (!supportDimMaterialObj) return;
    assignFields(supportDimMaterialObj, { clippingPlanes: planes });
    return () => { supportDimMaterialRef.current = null; };
  }, [supportDimMaterialObj, planes]);

  // Dispose GPU resources when material is recreated or component unmounts.
  React.useEffect(() => {
    return () => { supportDimMaterialObj?.dispose(); };
  }, [supportDimMaterialObj]);



  useFrame(() => {
    if (!isSupportDimmed) return;

    const mesh = internalMeshRef.current;
    const material = supportDimMaterialRef.current;
    if (!mesh || !material || dimmedBaseOpacity == null) return;

    const localPoint = supportDimCameraLocalPointRef.current;
    localPoint.copy(camera.position);
    mesh.worldToLocal(localPoint);

    const localDistanceToBounds = localGeometryBounds.distanceToPoint(localPoint);
    mesh.getWorldScale(supportDimWorldScaleRef.current);
    const worldScale = supportDimWorldScaleRef.current;
    const distanceScaleFactor = Math.max(
      1e-6,
      Math.max(Math.abs(worldScale.x), Math.abs(worldScale.y), Math.abs(worldScale.z)),
    );
    const distanceToBoundsMm = localDistanceToBounds * distanceScaleFactor;

    // Wider range so ghosting starts dissolving well before the camera reaches the model.
    const proximityFadeRangeMm = 80;
    const proximityT = THREE.MathUtils.clamp(1 - (distanceToBoundsMm / proximityFadeRangeMm), 0, 1);

    // Opacity: 0.5 (far) → 0.08 (close). Dithering handles the remaining visibility.
    const targetOpacity = THREE.MathUtils.lerp(dimmedBaseOpacity, 0.08, proximityT);
    const nextOpacity = THREE.MathUtils.lerp(material.opacity, targetOpacity, 0.18);
    if (Math.abs(nextOpacity - material.opacity) > 0.0005) {
      material.opacity = nextOpacity;
    }

    const shouldDepthWrite = nextOpacity > 0.2;
    if (material.depthWrite !== shouldDepthWrite) {
      material.depthWrite = shouldDepthWrite;
      material.needsUpdate = true;
    }

    // Bayer dither dissolve — ramps 0 (far, no dither) → 1 (close, fully discarded).
    const ditherAmount = material.userData.ditherAmount as THREE.IUniform<number> | undefined;
    if (ditherAmount) {
      const currentDither = ditherAmount.value;
      const nextDither = THREE.MathUtils.lerp(currentDither, proximityT, 0.18);
      if (Math.abs(nextDither - currentDither) > 0.0005) {
        ditherAmount.value = nextDither;
      }
    }

    // Update proximity block — supportDimRaycastRef reads this ref at call time,
    // so no direct mesh.raycast mutation is needed here.
    const shouldBlockRaycast = proximityT >= 0.25 && !isKeyPressedSync('shift');
    if (supportDimRaycastBlockedRef.current !== shouldBlockRaycast) {
      supportDimRaycastBlockedRef.current = shouldBlockRaycast;
    }
  });

  const supportSectionTintColor = React.useMemo(() => {
    const base = new THREE.Color('#a3a3a3');
    const supportTint = new THREE.Color('#c8752a');

    // Support sections need a stronger tint response than the base model
    // color blend so orange remains legible under scene lighting.
    const selectionStrength = Math.min(1, Math.max(0.88, selectedTintStrength ?? 0.75));
    const hoverStrength = Math.min(1, Math.max(0.65, hoverTintStrength ?? 0.5));

    if (isEffectivelySelected) {
      return base.clone().lerp(supportTint, selectionStrength).getStyle();
    }

    if (isHoveredModel) {
      return base.clone().lerp(supportTint, hoverStrength).getStyle();
    }

    if (isMarqueeHovered) {
      return base.clone().lerp(supportTint, hoverStrength * MARQUEE_CANDIDATE_TINT_FACTOR).getStyle();
    }

    return base.getStyle();
  }, [hoverTintStrength, isHoveredModel, isMarqueeHovered, isEffectivelySelected, selectedTintStrength]);

  const supportSectionOpacity = React.useMemo(() => {
    if (typeof revealGhostOpacity === 'number') {
      return Math.min(0.95, Math.max(0.04, revealGhostOpacity));
    }
    if (typeof supportNonSelectedOpacity === 'number') {
      return Math.min(0.95, Math.max(0.04, supportNonSelectedOpacity));
    }
    return 1;
  }, [revealGhostOpacity, supportNonSelectedOpacity]);

  const outOfBoundsMaterial = React.useMemo(() => {
    if (!showOutOfBoundsOverlay || !outOfBoundsMin || !outOfBoundsMax) return null;

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      uniforms: {
        boundsMin: { value: outOfBoundsMin.clone() },
        boundsMax: { value: outOfBoundsMax.clone() },
        stripeFreq: { value: 0.22 },
        stripeAlpha: { value: 0.42 },
        stripeColor: { value: new THREE.Color(outOfBoundsStripeColor ?? '#b6ff2e') },
      },
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        varying vec3 vWorldPos;
        uniform vec3 boundsMin;
        uniform vec3 boundsMax;
        uniform float stripeFreq;
        uniform float stripeAlpha;
        uniform vec3 stripeColor;

        void main() {
          bool outside =
            vWorldPos.x < boundsMin.x || vWorldPos.x > boundsMax.x ||
            vWorldPos.y < boundsMin.y || vWorldPos.y > boundsMax.y ||
            vWorldPos.z < boundsMin.z || vWorldPos.z > boundsMax.z;

          if (!outside) discard;

          float stripeSeed = (vWorldPos.x + vWorldPos.y + vWorldPos.z) * stripeFreq;
          float band = step(0.5, fract(stripeSeed));
          vec3 colorA = stripeColor;
          vec3 colorB = vec3(1.0, 1.0, 1.0);
          vec3 color = mix(colorA, colorB, band);

          gl_FragColor = vec4(color, stripeAlpha);
        }
      `,
    });

    return material;
  }, [outOfBoundsMax, outOfBoundsMin, outOfBoundsStripeColor, showOutOfBoundsOverlay]);

  const supportPlacementGuideMaterial = React.useMemo(
    // Only the active model in placement mode draws the guide; every other mounted
    // model used to build a ShaderMaterial it never rendered and then write its
    // uniform on every frame.
    () => (supportPlacementGuideEnabled ? createPlacementGuideMaterial(planes) : null),
    [planes, supportPlacementGuideEnabled],
  );

  // Before the first frame, so a new material never draws with its zeroed style.
  React.useLayoutEffect(() => {
    if (!supportPlacementGuideMaterial) return;
    stylePlacementGuide(
      supportPlacementGuideMaterial,
      supportPlacementGuideLineWidthMm,
      supportPlacementGuideOpacity,
      supportPlacementGuideColor,
    );
  }, [
    supportPlacementGuideColor,
    supportPlacementGuideLineWidthMm,
    supportPlacementGuideMaterial,
    supportPlacementGuideOpacity,
  ]);

  // Plane Z is read from the store every frame instead of arriving as a prop:
  // the cursor and a tip drag move it continuously, and any update deferred to
  // a render pass quantizes it, which steps the line by z / tan(surface tilt)
  // on screen.
  useFrame(() => {
    if (!supportPlacementGuideMaterial) return;
    const planeZ = getSupportPlacementGuideZ();
    assignFields(supportPlacementGuideMaterial.uniforms.uPlaneZ, {
      value: typeof planeZ === 'number' && Number.isFinite(planeZ) ? planeZ : 0,
    });
  });

  // Red/clear striped overlay flagging a non-manifold model (failed the
  // manifold_csg status check). Uses the SAME world-space stripe seed and
  // frequency as the out-of-bounds overlay (see outOfBoundsMaterial above) so
  // the red stripes land directly on the green out-of-bounds stripes and, being
  // translucent, blend with them where the two overlap.
  const nonManifoldCheckerMaterial = React.useMemo(() => {
    if (!nonManifold) return null;

    return new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      clippingPlanes: planes,
      side: THREE.DoubleSide,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      uniforms: {
        // Match the out-of-bounds overlay's stripe frequency so the patterns coincide.
        uStripeFreq: { value: 0.22 },
        uColor: { value: new THREE.Color('#ff0000') },
        uOpacity: { value: 0.72 },
      },
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        varying vec3 vWorldPos;
        uniform float uStripeFreq;
        uniform vec3 uColor;
        uniform float uOpacity;

        void main() {
          // Identical seed to the out-of-bounds shader; its green (colorA) band
          // is where step(0.5, fract(seed)) == 0, so draw red there to overlap it.
          float stripeSeed = (vWorldPos.x + vWorldPos.y + vWorldPos.z) * uStripeFreq;
          float band = step(0.5, fract(stripeSeed));
          if (band > 0.5) discard; // clear on the non-green bands
          gl_FragColor = vec4(uColor, uOpacity);
        }
      `,
    });
  }, [nonManifold, planes]);

  React.useEffect(() => {
    return () => {
      nonManifoldCheckerMaterial?.dispose();
    };
  }, [nonManifoldCheckerMaterial]);

  React.useEffect(() => {
    return () => {
      outOfBoundsMaterial?.dispose();
    };
  }, [outOfBoundsMaterial]);

  React.useEffect(() => {
    return () => {
      supportPlacementGuideMaterial?.dispose();
    };
  }, [supportPlacementGuideMaterial]);

  return (
    <group
      userData={{ dfPerfGroup: 'models' }}
      ref={(node) => {
        groupRef.current = node;
        forwardNode(meshRef, node);
      }}
    >
      <mesh
        ref={(node) => {
          // Assign to refs
          internalMeshRef.current = node;
          forwardNode(actualMeshRef, node);
          if (node) applyRaycastDisabledState();
        }}
        userData={{ modelId, thumbnailTintTarget: 'modelMesh' }}
        geometry={renderGeometry}
        position={meshLocalOffset}
        renderOrder={baseShaderType === 'xray' ? 10010 : isSupportDimmed ? 2 : 0}
        onClick={detachActivePainterPointerHandlers ? undefined : (e) => {
          if (isSupportShiftGesture(e)) {
            // In support mode, Shift+click on an inactive ghost should explicitly
            // switch active model, even when close-range pass-through is enabled.
            if (mode === 'support' && onActiveModelChange && !isActiveModel) {
              e.stopPropagation();
              onActiveModelChange(modelId);
              return;
            }

            // Keep existing behavior for active model interactions: Shift should
            // not place supports via mesh click.
            e.stopPropagation();
            return;
          }

          if (shouldSuppressModelInteraction) {
            e.stopPropagation();
            return;
          }

          if (mode === 'prepare' && transformMode === 'organicCut' && onOrganicCutClick) {
            // Select-only when this click is a (re)selection rather than a draw:
            // either the model isn't active yet, OR the pointer-down landed on a
            // not-yet-active model (captured into the suppress ref) and selection
            // made it active mid-gesture. Without the ref, reselecting a model
            // would also drop a stray waypoint.
            const shouldOnlySelect = suppressNextOrganicCutClickRef.current || !isActiveModel;
            suppressNextOrganicCutClickRef.current = false;
            if (shouldOnlySelect) {
              e.stopPropagation();
              if (onActiveModelChange) {
                onActiveModelChange(modelId, { selectionMode: 'single' });
              }
              return;
            }

            const firstIsGizmo = e.intersections[0]?.object.userData?.isGizmoHandle === true;
            if (isGizmoHoverCategory || firstIsGizmo) {
              return;
            }

            e.stopPropagation();
            onOrganicCutClick(e as unknown as THREE.Intersection);
            return;
          }

          if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchClick) {
            const shouldOnlySelect = suppressNextHolePunchClickRef.current || !isActiveModel;
            suppressNextHolePunchClickRef.current = false;
            if (shouldOnlySelect) {
              e.stopPropagation();
              if (onActiveModelChange) {
                onActiveModelChange(modelId, { selectionMode: 'single' });
              }
              return;
            }

            const firstIsGizmo = e.intersections[0]?.object.userData?.isGizmoHandle === true;
            if (isGizmoHoverCategory || firstIsGizmo) {
              return;
            }

            let clickHit: THREE.Intersection = e as unknown as THREE.Intersection;
            const isClippedHit =
              (clipUpper != null && e.point.z > clipUpper) ||
              (clipLower != null && e.point.z < clipLower);
            // A placed punch behind a clipped or X-Ray front face owns the click.
            // Other scene geometry must not prevent placement on the cavity wall.
            if ((isClippedHit || (interiorView && cavityGeometry)) && hasVisibleHolePunchIntersection(e.intersections, clipLower, clipUpper)) {
              return;
            }
            if (isClippedHit || (interiorView && cavityGeometry)) {
              const fallback = interiorView && cavityGeometry
                ? findInteriorCavityHit(e.ray, e.object, cavityGeometry, modelId)
                : findClipAwareHit(e.ray, e.object, clipLower, clipUpper, e.distance);
              if (!fallback) return;
              clickHit = fallback;
            }
            if (!isClippedHit && !(interiorView && cavityGeometry)) e.stopPropagation();
            onHolePunchClick(clickHit);
            return;
          }

          // Prepare mode selection is handled on pointer-down for lower latency.
          if (mode === 'prepare') {
            // When transforming the already-active model, avoid consuming clicks so
            // gizmo handles (e.g. center XY disc) can receive the event chain.
            if (transformMode === 'transform' && isActiveModel) {
              return;
            }

            // Let gizmo handles (especially center XY disc) receive clicks without
            // model-level event swallowing. GPU pick (isGizmoHoverCategory) handles
            // the visual-overlap case (depthTest=false). Also check if the nearest
            // raycast hit is a gizmo handle (covers the 1-frame GPU pick lag).
            const firstIsGizmo = e.intersections[0]?.object.userData?.isGizmoHandle === true;
            if (isGizmoHoverCategory || firstIsGizmo) {
              return;
            }
            e.stopPropagation();
            return;
          }

          if (mode === 'support' && onActiveModelChange && !isActiveModel) {
            if (!(interiorView && cavityGeometry)) e.stopPropagation();
            onActiveModelChange(modelId);

            // In support mode, first click should select the model only.
            // Placement is allowed only after a model is actively selected.
            return;
          }

          // Support placement in support mode — muted while painting blockers or support painter.
          if (mode === 'support' && onSupportClick && transformMode !== 'supportBlockers' && transformMode !== 'supportPainter' && !isSupportPainterActive) {
            if (blockSupportPlacement) return;

            // When cross-section is active and a visible support is behind
            // the model surface, let the click propagate to the support
            // instead of consuming it for placement.
            const crossSectionActiveClick = clipUpper != null || clipLower != null;
            if (crossSectionActiveClick && hasVisibleNonModelIntersection(e.intersections, e.object, clipLower, clipUpper)) {
              return; // Don't stop propagation — support will handle the click.
            }

            // In interior view, if a non-model object (placed support, hole punch)
            // is behind the X-Ray front face, let the click propagate to it instead
            // of placing a new support on the interior surface.
            if ((interiorView && cavityGeometry) && hasVisibleNonModelIntersection(e.intersections, e.object, null, null)) {
              return;
            }

            let clickHit: THREE.Intersection = e as unknown as THREE.Intersection;
            const isClippedHit =
              (clipUpper != null && e.point.z > clipUpper) ||
              (clipLower != null && e.point.z < clipLower);
            if (isClippedHit || (interiorView && cavityGeometry)) {
              const fallback = interiorView && cavityGeometry
                ? findInteriorCavityHit(e.ray, e.object, cavityGeometry, modelId)
                : findClipAwareHit(e.ray, e.object, clipLower, clipUpper, e.distance);
              if (!fallback) return;
              clickHit = fallback;
            }
            if (!(interiorView && cavityGeometry)) e.stopPropagation();
            onSupportClick(clickHit);
          }
        }}
        onPointerMove={detachActivePainterPointerHandlers ? undefined : (e) => {
          if (isSupportShiftGesture(e)) {
            if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchHover) {
              onHolePunchHover(null);
            }
            if (!hasExternalHoverSource) schedulePointerHover(false);
            onModelHoverPointChange?.(null);
            onModelHoverModelChange?.(null);
            emitImmediateModelHover(null);
            if (mode === 'support' && onSupportHover) {
              onSupportHover(null);
            }
            return;
          }

          // GPU pick (isGizmoHoverCategory) handles visual gizmo overlap.
          // Also check if the nearest raycast hit is a gizmo handle (1-frame
          // GPU pick lag guard). Only the nearest hit matters — a gizmo behind
          // the model in the ray should not suppress model hover.
          const firstIsGizmo = e.intersections[0]?.object.userData?.isGizmoHandle === true;
          if (shouldSuppressModelInteraction || isGizmoHoverCategory || firstIsGizmo) {
            if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchHover) {
              onHolePunchHover(null);
            }
            if (!hasExternalHoverSource) schedulePointerHover(false);
            onModelHoverPointChange?.(null);
            onModelHoverModelChange?.(null);
            emitImmediateModelHover(null);
            return;
          }

          const isTopMostIntersection = e.intersections[0]?.object === e.object;
          if (!isTopMostIntersection) {
            if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchHover) {
              onHolePunchHover(null);
            }
            if (!hasExternalHoverSource) schedulePointerHover(false);
            return;
          }

          // When cross-section is active and a visible support (or other
          // non-model object) exists behind the model surface, let the event
          // propagate so the support can receive hover — even if the model
          // hit itself is in the visible zone (the ray may graze the outer
          // wall on the way to a support visible through the opening).
          //
          // Also propagate when the primary model hit is in the clipped
          // (invisible) zone — supports & instanced meshes inside the cavity
          // must receive hover events even if they don't appear in the R3F
          // intersection list at this stage.  In that case we still fall
          // through to the placement-preview logic below so the clip-aware
          // inner-wall hover preview can show.
          const crossSectionActive = clipUpper != null || clipLower != null;
          const primaryInClippedZone = crossSectionActive && (
            (clipUpper != null && e.point.z > clipUpper) ||
            (clipLower != null && e.point.z < clipLower)
          );
          // Let events propagate when non-model geometry is behind the model.
          const propagateForNonModel = crossSectionActive && hasVisibleNonModelIntersection(e.intersections, e.object, clipLower, clipUpper);
          if (propagateForNonModel && !primaryInClippedZone) {
            // Non-model is visible but model hit is in visible zone — suppress
            // model hover and don't consume the event.
            if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchHover) {
              onHolePunchHover(null);
            }
            if (!hasExternalHoverSource) schedulePointerHover(false);
            onModelHoverPointChange?.(null);
            onModelHoverModelChange?.(null);
            emitImmediateModelHover(null);
            if (mode === 'support' && onSupportHover) {
              onSupportHover(null);
            }
            return;
          }

          // For clipped-zone hits, don't stop propagation but fall through
          // to the placement-preview section so inner-wall hover still works.
          // In interior view, always let events propagate so placed supports
          // and hole punches behind the X-Ray front face can receive hover.
          if (!primaryInClippedZone && !(interiorView && cavityGeometry)) {
            e.stopPropagation();
          }

          const interiorViewRedirect = interiorView && cavityGeometry;
          if (primaryInClippedZone) {
            // Primary hit is invisible — suppress model hover highlight but
            // continue to the placement-preview section below.
            if (!hasExternalHoverSource) schedulePointerHover(false);
            onModelHoverPointChange?.(null);
            onModelHoverModelChange?.(null);
            emitImmediateModelHover(null);
          } else if (interiorViewRedirect) {
            // Interior View: redirect hover to the cavity surface behind the X-Ray front face
            if (!hasExternalHoverSource) schedulePointerHover(true);
            onModelHoverModelChange?.(modelId);
            emitImmediateModelHover(modelId);
            const interiorHit = findInteriorCavityHit(e.ray, e.object, cavityGeometry, modelId);
            onModelHoverPointChange?.(interiorHit?.point.clone() ?? e.point.clone());
          } else {
            if (!hasExternalHoverSource) schedulePointerHover(true);
            onModelHoverPointChange?.(e.point.clone());
            onModelHoverModelChange?.(modelId);
            emitImmediateModelHover(modelId);
          }

          if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchHover) {
            let hoverHit: THREE.Intersection | null = e as unknown as THREE.Intersection;
            if (primaryInClippedZone) {
              const fallback = findClipAwareHit(e.ray, e.object, clipLower, clipUpper, e.distance);
              hoverHit = fallback ?? null;
            } else if (interiorViewRedirect) {
              hoverHit = findInteriorCavityHit(e.ray, e.object, cavityGeometry, modelId) ?? null;
            }
            onHolePunchHover(hoverHit);
          }

          if (mode === 'prepare' && transformMode === 'smoothing' && isActiveModel) {
            if (isGizmoHoverCategory || isSupportLikeHoverCategory) {
              setMeshSmoothingHover(null, null);
            } else {
              const normal = e.face?.normal
                ? e.face.normal
                  .clone()
                  .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(e.object.matrixWorld))
                  .normalize()
                : null;
              updateMeshSmoothingStroke(e.point.clone(), normal);

              // Apply smoothing only while the left mouse button is held.
              if ((e.buttons & 1) === 1 && !disableRaycast) {
                const localPoint = smoothingScratchLocalPointRef.current;
                localPoint.copy(e.point);
                e.object.worldToLocal(localPoint);

                recordMeshSmoothingEngineStrokeSample(geometry, localPoint);
              }
            }
          }
          if ((mode === 'prepare' || mode === 'support') && transformMode === 'supportBlockers' && isActiveModel) {
            if (isGizmoHoverCategory || isSupportLikeHoverCategory) {
              setSupportBlockerHover(null, null);
            } else {
              const normal = e.face?.normal
                ? e.face.normal
                  .clone()
                  .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(e.object.matrixWorld))
                  .normalize()
                : null;
              setSupportBlockerHover(e.point.clone(), normal);

              // Paint blockers only while the left mouse button is held.
              if ((e.buttons & 1) === 1 && !disableRaycast) {
                const localPoint = smoothingScratchLocalPointRef.current;
                localPoint.copy(e.point);
                e.object.worldToLocal(localPoint);

                paintSupportBlockers(modelId, geometry, localPoint, getSupportBlockerBrushSizeMm() / mmPerMeshUnit(e.object));
              }
            }
          }

          if (mode === 'support' && onSupportHover && transformMode !== 'supportBlockers' && transformMode !== 'supportPainter' && !isSupportPainterActive) {
            // Mute hover when placement is blocked
            if (blockSupportPlacement) return;

            // Preview should only appear on the actively selected model.
            if (!isActiveModel) {
              onSupportHover(null);
              return;
            }

            // Mute hover if hovering a gizmo OR support (using GPU picking for accuracy)
            if (isGizmoHoverCategory) {
              onSupportHover(null);
              return;
            }

            let hoverHit: THREE.Intersection = e as unknown as THREE.Intersection;
            const isClippedHit =
              (clipUpper != null && e.point.z > clipUpper) ||
              (clipLower != null && e.point.z < clipLower);
            if (isClippedHit || (interiorView && cavityGeometry)) {
              // Redirect to interior surface (cross-section clip zone or interior view)
              const fallback = interiorView && cavityGeometry
                ? findInteriorCavityHit(e.ray, e.object, cavityGeometry, modelId)
                : findClipAwareHit(e.ray, e.object, clipLower, clipUpper, e.distance);
              if (!fallback) {
                onSupportHover(null);
                return;
              }
              hoverHit = fallback;
            }

            onSupportHover(hoverHit);
          }
        }}
        onPointerOut={detachActivePainterPointerHandlers ? undefined : (e) => {
          const stillOverAnyModel = Array.isArray(e.intersections)
            && e.intersections.some((entry) => !!entry?.object?.userData?.modelId);

          if (stillOverAnyModel) {
            return;
          }

          if (!hasExternalHoverSource) schedulePointerHover(false);
          onModelHoverPointChange?.(null);
          onModelHoverModelChange?.(null);
          emitImmediateModelHover(null);

          if ((mode === 'prepare' || mode === 'support') && transformMode === 'hollowing' && onHolePunchHover) {
            onHolePunchHover(null);
          }

          if (mode === 'prepare' && transformMode === 'smoothing' && isActiveModel) {
            setMeshSmoothingHover(null, null);
          }
          if ((mode === 'prepare' || mode === 'support') && transformMode === 'supportBlockers' && isActiveModel) {
            setSupportBlockerHover(null, null);
          }

          if (mode === 'support' && onSupportHover) {
            onSupportHover(null);
          }
        }}
        onPointerDown={detachActivePainterPointerHandlers ? undefined : (e) => {
          if (isSupportShiftGesture(e)) {
            return;
          }

          // The hole-punch click must know whether this press already selected
          // the model: in Support the hollowing tool owns the canvas, so only
          // its suppress flag is set here, not Prepare's selection dance.
          if (!shouldSuppressModelInteraction && mode === 'support' && transformMode === 'hollowing' && onHolePunchClick && e.button === 0) {
            suppressNextHolePunchClickRef.current = !isActiveModel;
          }

          if (!shouldSuppressModelInteraction && mode === 'prepare' && e.button === 0) {
            // While transforming the selected model, don't consume pointer-down at
            // the model layer; this keeps gizmo handle clicks responsive.
            if (transformMode === 'transform' && isActiveModel) {
              return;
            }

            if (transformMode === 'hollowing' && onHolePunchClick) {
              suppressNextHolePunchClickRef.current = !isActiveModel;
            } else {
              suppressNextHolePunchClickRef.current = false;
            }

            if (transformMode === 'organicCut' && onOrganicCutClick) {
              suppressNextOrganicCutClickRef.current = !isActiveModel;
            } else {
              suppressNextOrganicCutClickRef.current = false;
            }

            // If the pointer is over a gizmo handle, do not consume the event at
            // the model layer; let gizmo drag interactions win.
            // GPU pick (isGizmoHoverCategory) handles the visual-overlap case.
            // Also check if the nearest raycast hit is a gizmo handle to guard
            // against the 1-frame GPU pick lag at click time.
            const firstIsGizmo = e.intersections[0]?.object.userData?.isGizmoHandle === true;
            if (isGizmoHoverCategory || firstIsGizmo) {
              return;
            }

            const isClippedHollowingHit = transformMode === 'hollowing' && (
              (clipUpper != null && e.point.z > clipUpper) ||
              (clipLower != null && e.point.z < clipLower)
            );
            if (!isClippedHollowingHit && !(interiorView && cavityGeometry)) e.stopPropagation();
            window.__modelClickGuardUntil = performance.now() + 48;
            window.__modelClickedThisFrame = true;
            window.setTimeout(() => {
              window.__modelClickedThisFrame = false;
            }, 0);
            window.dispatchEvent(
              new CustomEvent('model-clicked', {
                detail: { modelId: modelId },
              }),
            );

            if (onActiveModelChange) {
              const native = (e as unknown as { nativeEvent?: MouseEvent }).nativeEvent;
              const selectionMode = native?.ctrlKey || native?.metaKey
                ? 'toggle'
                : native?.shiftKey
                  ? 'add'
                  : 'single';
              onActiveModelChange(modelId, { selectionMode });
            }

            // Select mode: report a potential XY drag. Only for a plain
            // single-select press — ctrl/shift are multi-select gestures and
            // shift+drag is the marquee selection, so neither should move.
            if (transformMode === 'select') {
              const native = (e as unknown as { nativeEvent?: MouseEvent }).nativeEvent;
              if (!native?.ctrlKey && !native?.metaKey && !native?.shiftKey) {
                onSelectModeDragStart?.(modelId, e.clientX, e.clientY);
              }
            }
          }

          if (mode === 'prepare' && transformMode === 'smoothing' && isActiveModel && e.button === 0) {
            const normal = e.face?.normal
              ? e.face.normal
                .clone()
                .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(e.object.matrixWorld))
                .normalize()
              : null;
            beginMeshSmoothingStroke(e.point.clone(), normal);

            onSmoothingGeometryActivate?.(geometry);
            beginMeshSmoothingEngineStroke(geometry, mmPerMeshUnit(e.object));
          }
          if ((mode === 'prepare' || mode === 'support') && transformMode === 'supportBlockers' && isActiveModel && e.button === 0) {
            beginSupportBlockerStroke(modelId);

            const localPoint = smoothingScratchLocalPointRef.current;
            localPoint.copy(e.point);
            e.object.worldToLocal(localPoint);

            paintSupportBlockers(modelId, geometry, localPoint, getSupportBlockerBrushSizeMm() / mmPerMeshUnit(e.object));
          }
        }}
      >
        {bodyRenderInfos ? (
          // The bodies below draw the surface; this mesh stays for picking and the
          // overlay passes, which all use the merged geometry.
          <meshBasicMaterial colorWrite={false} depthWrite={false} />
        ) : interiorView && cavityGeometry ? (
          <meshStandardMaterial
            color={meshColor ?? '#c8c8ce'}
            transparent
            opacity={0.12}
            roughness={0.55}
            metalness={0.02}
            clippingPlanes={planes}
            side={THREE.FrontSide}
            depthWrite={false}
            depthTest={true}
          />
        ) : typeof revealGhostOpacity === 'number' ? (
          <meshStandardMaterial
            color={meshColor ?? '#c8c8ce'}
            transparent
            opacity={Math.min(0.95, Math.max(0.04, revealGhostOpacity))}
            roughness={0.55}
            metalness={0.02}
            clippingPlanes={planes}
            side={THREE.FrontSide}
            depthWrite={false}
          />
        ) : typeof supportNonSelectedOpacity === 'number' ? (
          supportDimMaterialObj ? <primitive object={supportDimMaterialObj} attach="material" /> : null
        ) : stressHeatmapReport || printabilityHeatmap ? (
          <StressForceHeatmapMaterial
            report={stressHeatmapReport}
            printability={printabilityHeatmap}
            clippingPlanes={planes}
            materialRoughness={materialRoughness}
          />
        ) : (
          <MeshShaderMaterial
            shaderType={baseShaderType}
            isSelected={selectionTintActive}
            isHovered={hoverTintActive}
            useVertexColors={hasVertexColorAttribute}
            hoverTintColor={hoverTintColor}
            selectedTintColor={selectedTintColor}
            hoverTintStrength={hoverTintStrength}
            selectedTintStrength={selectedTintStrength}
            meshColor={meshColor}
            matcapVariant={matcapVariant}
            flatUseVertexColors={flatUseVertexColors}
            materialRoughness={materialRoughness}
            clippingPlanes={planes}
            xrayOpacity={xrayOpacity}
            heatmapMinAngle={heatmapMinAngle}
            heatmapMaxAngle={heatmapMaxAngle}
            heatmapColors={heatmapColors}
            bakedAoStrength={bakedAoStrength}
          />
        )}
      </mesh>

      {bodyRenderInfos?.map((info) => (
        <React.Fragment key={info.geometry.uuid}>
          <BodySurface
            geometry={info.geometry}
            position={meshLocalOffset}
            color={info.color}
            shaderType={hasBodySelection && !info.selected ? 'xray' : baseShaderType}
            selected={info.selected && !materialOutlineEnabled}
            hiddenBySelectedBody={hasBodySelection && !info.selected}
            hovered={info.selected && hoverTintActive}
            useVertexColors={Boolean(info.geometry.getAttribute('color'))}
            hoverTintColor={hoverTintColor}
            selectedTintColor={selectedTintColor}
            hoverTintStrength={hoverTintStrength}
            selectedTintStrength={selectedTintStrength}
            matcapVariant={matcapVariant}
            flatUseVertexColors={flatUseVertexColors}
            materialRoughness={materialRoughness}
            clippingPlanes={planes}
            xrayOpacity={xrayOpacity ?? 0.3}
            heatmapMinAngle={heatmapMinAngle}
            heatmapMaxAngle={heatmapMaxAngle}
            heatmapColors={heatmapColors}
            bakedAoStrength={bakedAoStrength}
            stressHeatmapReport={stressHeatmapReport}
            printabilityHeatmap={printabilityHeatmap}
          />
          {info.selected && (
            <MaterialOutlineRim
              geometry={info.geometry}
              position={meshLocalOffset}
              scale={materialOutlineScale}
              color="#ffffff"
              opacity={1}
              maskOrder={MATERIAL_OUTLINE_MASK_ORDER}
              rimOrder={MATERIAL_OUTLINE_ORDER}
              planes={planes}
            />
          )}
        </React.Fragment>
      ))}

      {/* Selection is the rim in multi-material mode, because the mesh colour is the
          assigned resin. Hover gets a fainter grey rim instead of a tint. */}
      {materialOutlineEnabled && isEffectivelySelected && selectedBodyIndices.length === 0 && (
        <MaterialOutlineRim
          geometry={renderGeometry}
          position={meshLocalOffset}
          scale={materialOutlineScale}
          color="#ffffff"
          opacity={1}
          maskOrder={MATERIAL_OUTLINE_MASK_ORDER}
          rimOrder={MATERIAL_OUTLINE_ORDER}
          planes={planes}
        />
      )}
      {materialOutlineEnabled && !isEffectivelySelected && (isHoveredModel || isMarqueeHovered) && (
        <MaterialOutlineRim
          geometry={renderGeometry}
          position={meshLocalOffset}
          scale={materialHoverOutlineScale}
          color="#9aa0aa"
          opacity={0.55}
          maskOrder={MATERIAL_HOVER_OUTLINE_MASK_ORDER}
          rimOrder={MATERIAL_HOVER_OUTLINE_ORDER}
          planes={planes}
        />
      )}

      {/* ── Interior View Mode: cavity shell visual-only ── */}
      {interiorView && cavityGeometry && (
        <>
          {/* Cavity interior rendered with user's shader — visual-only, main mesh handles interaction */}
          <mesh geometry={cavityGeometry} position={meshLocalOffset} renderOrder={1} raycast={() => null}>
            <MeshShaderMaterial
              shaderType={baseShaderType}
              isSelected={selectionTintActive}
              isHovered={hoverTintActive}
              useVertexColors={false}
              hoverTintColor={hoverTintColor}
              selectedTintColor={selectedTintColor}
              hoverTintStrength={hoverTintStrength}
              selectedTintStrength={selectedTintStrength}
              meshColor={meshColor}
              matcapVariant={matcapVariant}
              flatUseVertexColors={flatUseVertexColors}
              materialRoughness={materialRoughness}
              clippingPlanes={planes}
              xrayOpacity={xrayOpacity}
              heatmapMinAngle={heatmapMinAngle}
              heatmapMaxAngle={heatmapMaxAngle}
              heatmapColors={heatmapColors}
            />
          </mesh>
        </>
      )}

      {!interiorView && showOpaqueWireOverlay && (
        <mesh geometry={geometry} position={meshLocalOffset} renderOrder={1} raycast={() => null}>
          <OpaqueWireOverlayMaterial clippingPlanes={planes} />
        </mesh>
      )}

      {!interiorView && MODEL_EDGE_OVERLAY_ENABLED && higherContrastModelEdges && !showOpaqueWireOverlay && baseShaderType !== 'wireframe' && !blockerEditMode && edgeLinesGeometry && (
        <lineSegments geometry={edgeLinesGeometry} position={meshLocalOffset} renderOrder={2} raycast={() => null}>
          <lineBasicMaterial color={edgeLinesColor} transparent opacity={0.55} depthTest polygonOffset polygonOffsetFactor={-1} polygonOffsetUnits={-1} clippingPlanes={planes} />
        </lineSegments>
      )}

      {outOfBoundsMaterial && (
        <mesh geometry={renderGeometry} position={meshLocalOffset} renderOrder={3} raycast={() => null}>
          <primitive object={outOfBoundsMaterial} attach="material" />
        </mesh>
      )}

      {supportPlacementGuideEnabled && supportPlacementGuideMaterial && (
        <mesh geometry={renderGeometry} position={meshLocalOffset} renderOrder={4} raycast={() => null}>
          <primitive object={supportPlacementGuideMaterial} attach="material" />
        </mesh>
      )}

      {nonManifoldCheckerMaterial && (
        // Scope the red flag to the model section (the part) so supports are never
        // striped. Falls back to the full geometry when there is no model/support
        // split, in which case the whole mesh is the part.
        <mesh
          geometry={modelSectionGeometry ?? renderGeometry}
          position={meshLocalOffset}
          renderOrder={5}
          raycast={() => null}
        >
          <primitive object={nonManifoldCheckerMaterial} attach="material" />
        </mesh>
      )}

      {supportSectionGeometry && (
        <mesh geometry={supportSectionGeometry} position={meshLocalOffset} renderOrder={2} raycast={() => null}>
          <meshStandardMaterial
            color={supportSectionTintColor}
            transparent={supportSectionOpacity < 0.999}
            opacity={supportSectionOpacity}
            roughness={materialRoughness ?? 0.9}
            metalness={0.02}
            clippingPlanes={planes}
            side={THREE.FrontSide}
            polygonOffset
            polygonOffsetFactor={-1}
            polygonOffsetUnits={-1}
          />
        </mesh>
      )}

      <PaintedOverlayMesh
        modelId={modelId}
        geometry={geometry}
        position={meshLocalOffset}
        visible={mode === 'support'}
        isPainterActive={isSupportPainterActive && !!isActiveModel}
        forceDoubleSide={Boolean(interiorView || shaderType === 'xray' || shaderType === 'wireframe')}
        meshRef={internalMeshRef}
      />

      <SupportPainterCursor
        modelId={modelId}
        meshRef={internalMeshRef}
        position={meshLocalOffset}
        visible={isSupportPainterActive && !!isActiveModel}
      />

      {children}
    </group>
  );
}

export const StlMesh = React.memo(StlMeshComponent);
StlMesh.displayName = 'StlMesh';
