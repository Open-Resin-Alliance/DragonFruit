import * as THREE from 'three';

export const ROI_METALLIC_VERTEX_SHADER = /* glsl */ `
#include <clipping_planes_pars_vertex>

attribute vec4 aPackedStyle; // rgb: slot color [0..1], a: 8-bit flags (0-2 edgeMask, 3-4 corner, 5 activeRoi, 6 blocker, 7 dimmed)

varying vec3 vColor;
varying vec3 vBarycentric;
varying vec3 vBoundaryEdges;
varying float vIsActiveRoi;
varying vec3 vNormal;
varying vec3 vViewPosition;

void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  #include <clipping_planes_vertex>

  float flags = floor(aPackedStyle.a * 255.0 + 0.5);
  float e0 = mod(flags, 2.0);
  float e1 = mod(floor(flags * 0.5), 2.0);
  float e2 = mod(floor(flags * 0.25), 2.0);
  float corner = mod(floor(flags * 0.125), 4.0);

  vColor = aPackedStyle.rgb;
  vBarycentric = corner < 0.5
    ? vec3(1.0, 0.0, 0.0)
    : (corner < 1.5 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0));
  vBoundaryEdges = vec3(e0, e1, e2);
  vIsActiveRoi = mod(floor(flags * 0.03125), 2.0);
  vNormal = normalize(normalMatrix * normal);
  vViewPosition = -mvPosition.xyz;

  gl_Position = projectionMatrix * mvPosition;
}
`;

export const ROI_METALLIC_FRAGMENT_SHADER = /* glsl */ `
#include <clipping_planes_pars_fragment>

uniform float uTime;
uniform vec3 uFakeLightDir;
uniform float uMetallic;
uniform float uRoughness;
uniform float uFresnelSheen;
uniform float uOutlineWidth;
uniform vec3 uOutlineColor;

varying vec3 vColor;
varying vec3 vBarycentric;
varying vec3 vBoundaryEdges;
varying float vIsActiveRoi;
varying vec3 vNormal;
varying vec3 vViewPosition;

void main() {
  #include <clipping_planes_fragment>

  vec3 N = normalize(vNormal);
  if (length(N) < 0.001) N = vec3(0.0, 0.0, 1.0);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(vViewPosition);
  vec3 L = normalize(uFakeLightDir);
  vec3 H = normalize(L + V);

  // 1. Diffuse Lambertian base with soft ambient clay bias
  float NdotL = max(dot(N, L), 0.0);
  float diffuse = 0.38 + 0.62 * NdotL;
  vec3 baseColor = vColor;

  // 2. Metallic specular highlight (Blinn-Phong via fast multiply chain, zero pow())
  float NdotH = max(dot(N, H), 0.0);
  float s2 = NdotH * NdotH;
  float s4 = s2 * s2;
  float s8 = s4 * s4;
  float s16 = s8 * s8;
  float s32 = s16 * s16;
  float s64 = s32 * s32;
  float smoothness = 1.0 - uRoughness;
  float specular = mix(s16, s64, smoothness) * smoothness;
  vec3 specColor = mix(vec3(1.0), baseColor, uMetallic) * specular * (0.3 + 0.7 * uMetallic);

  // 3. Fresnel grazing rim sheen (exact cubic multiply chain, zero pow())
  float NdotV = max(dot(N, V), 0.0);
  float invNdotV = 1.0 - NdotV;
  float fresnel = invNdotV * invNdotV * invNdotV * uFresnelSheen;
  vec3 sheenColor = baseColor * fresnel;

  // 4. Composite lit surface color
  vec3 litColor = baseColor * diffuse + specColor + sheenColor;

  // 5. Active ROI pulsing emissive accent
  if (vIsActiveRoi > 0.5) {
    float pulse = 0.5 + 0.5 * sin(uTime * 7.854);
    litColor += baseColor * (0.15 + 0.35 * pulse);
    litColor += specColor * pulse * 0.5;
  }

  // 6. Crisp screen-space outer silhouette outline (anti-aliased via fwidth)
  vec3 widthVec = fwidth(vBarycentric) + vec3(1e-5);
  vec3 clampedWidth = min(uOutlineWidth * widthVec, vec3(0.45));
  vec3 edgeVal = smoothstep(vec3(0.0), clampedWidth, vBarycentric);

  float boundaryMask = 1.0;
  if (vBoundaryEdges.x > 0.5) boundaryMask = min(boundaryMask, edgeVal.z);
  if (vBoundaryEdges.y > 0.5) boundaryMask = min(boundaryMask, edgeVal.x);
  if (vBoundaryEdges.z > 0.5) boundaryMask = min(boundaryMask, edgeVal.y);

  vec3 finalOutlineColor = (vIsActiveRoi > 0.5)
    ? uOutlineColor
    : mix(uOutlineColor, baseColor * 0.25, 0.4);

  vec3 finalRgb = mix(finalOutlineColor, litColor, boundaryMask);

  gl_FragColor = vec4(finalRgb, 1.0);
}
`;

export function createRoiMetallicMaterial(clippingPlanes: THREE.Plane[] = []): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: ROI_METALLIC_VERTEX_SHADER,
    fragmentShader: ROI_METALLIC_FRAGMENT_SHADER,
    uniforms: {
      uTime: { value: 0 },
      uFakeLightDir: { value: new THREE.Vector3(0.35, 0.58, 0.74).normalize() },
      uMetallic: { value: 0.35 },
      uRoughness: { value: 0.42 },
      uFresnelSheen: { value: 0.45 },
      uOutlineWidth: { value: 1.5 },
      uOutlineColor: { value: new THREE.Vector3(0.04, 0.04, 0.06) },
    },
    side: THREE.FrontSide,
    transparent: false,
    depthTest: true,
    depthWrite: false,
    clipping: true,
    clippingPlanes,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
}

export function setOverlayMaterialTime(material: THREE.Material | THREE.Material[] | undefined, timeSeconds: number): void {
  if (!material || Array.isArray(material)) return;
  const shaderMat = material as THREE.ShaderMaterial;
  if (shaderMat.uniforms?.uTime) {
    shaderMat.uniforms.uTime.value = timeSeconds;
  }
}

export function setOverlayMaterialSide(material: THREE.Material | THREE.Material[] | undefined, side: THREE.Side): void {
  if (!material || Array.isArray(material)) return;
  if (material.side !== side) material.side = side;
}
