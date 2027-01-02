import React, { useMemo, useEffect } from 'react';
import * as THREE from 'three';
import { getSceneClipPlanes } from '@/features/slicing/sceneClipStore';

/**
 * Renders FEA-eligible slender protrusion surface highlights (0°–90° downward band)
 * in translucent pale periwinkle directly on the model triangles, layered under
 * overhang paint.
 *
 * Mounted inside the model's local frame (same context as StlMesh / IslandOverhangOverlay),
 * centered by `-centerOffset`.
 */

export const SLENDER_PROTRUSION_OVERLAY_COLOR = '#a5b4fc';
export const SLENDER_PROTRUSION_OVERLAY_OPACITY = 0.46;
export const SLENDER_PROTRUSION_RENDER_ORDER = 994;
export const SLENDER_PROTRUSION_POLYGON_OFFSET = { factor: -1, units: -1 } as const;

/** Build a merged non-indexed BufferGeometry containing only the requested triangle IDs. */
export function buildSlenderProtrusionOverlayGeometry(
  geometry: THREE.BufferGeometry | null | undefined,
  triangleIds: ArrayLike<number> | null | undefined,
): THREE.BufferGeometry | null {
  if (!geometry || !triangleIds || triangleIds.length === 0) return null;
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos || pos.count < 3) return null;

  const index = geometry.index;
  const maxTriCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const positions: number[] = [];

  for (let i = 0; i < triangleIds.length; i++) {
    const ti = triangleIds[i];
    if (ti < 0 || ti >= maxTriCount) continue;
    const i0 = index ? index.getX(ti * 3) : ti * 3;
    const i1 = index ? index.getX(ti * 3 + 1) : ti * 3 + 1;
    const i2 = index ? index.getX(ti * 3 + 2) : ti * 3 + 2;
    positions.push(
      pos.getX(i0), pos.getY(i0), pos.getZ(i0),
      pos.getX(i1), pos.getY(i1), pos.getZ(i1),
      pos.getX(i2), pos.getY(i2), pos.getZ(i2),
    );
  }

  if (positions.length === 0) return null;
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  return out;
}

export interface SlenderProtrusionOverlayProps {
  /** Raw model geometry (local frame, may be indexed or non-indexed). */
  geometry: THREE.BufferGeometry;
  /** Deduplicated triangle face indices on FEA-eligible slender protrusions. */
  triangleIds: Uint32Array | readonly number[];
}

export function SlenderProtrusionOverlay({
  geometry,
  triangleIds,
}: SlenderProtrusionOverlayProps) {
  const centerOffset = useMemo(() => {
    if (!geometry) return new THREE.Vector3();
    const bbox = geometry.boundingBox ?? new THREE.Box3().setFromBufferAttribute(
      geometry.getAttribute('position') as THREE.BufferAttribute,
    );
    return bbox.getCenter(new THREE.Vector3());
  }, [geometry]);

  const overlayGeometry = useMemo(
    () => buildSlenderProtrusionOverlayGeometry(geometry, triangleIds),
    [geometry, triangleIds],
  );

  const clippingPlanes = getSceneClipPlanes();

  const material = useMemo(() => {
    return new THREE.MeshBasicMaterial({
      color: new THREE.Color(SLENDER_PROTRUSION_OVERLAY_COLOR),
      transparent: true,
      opacity: SLENDER_PROTRUSION_OVERLAY_OPACITY,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: SLENDER_PROTRUSION_POLYGON_OFFSET.factor,
      polygonOffsetUnits: SLENDER_PROTRUSION_POLYGON_OFFSET.units,
      clippingPlanes,
    });
  }, [clippingPlanes]);

  useEffect(() => {
    return () => {
      overlayGeometry?.dispose();
    };
  }, [overlayGeometry]);

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  if (!overlayGeometry) return null;

  return (
    <group
      position={[-centerOffset.x, -centerOffset.y, -centerOffset.z]}
      userData={{ noStencil: true }}
    >
      <mesh
        geometry={overlayGeometry}
        renderOrder={SLENDER_PROTRUSION_RENDER_ORDER}
        raycast={() => null}
      >
        <primitive object={material} attach="material" />
      </mesh>
    </group>
  );
}
