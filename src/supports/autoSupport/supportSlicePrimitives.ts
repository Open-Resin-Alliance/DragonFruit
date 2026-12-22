/**
 * Compact support-primitive encoding for slice verification.
 *
 * The native island verifier reads supports either as a full triangle soup or
 * as compact `CylinderGeometry` / `SphereGeometry` primitives expanded inside
 * Rust. The export builders only produce those two geometry types, so extracting
 * them avoids flattening and uploading the tessellated support soup while still
 * giving the rasterizer exactly the same triangles Three.js writes.
 */

import * as THREE from 'three';
import { extractScopedSupportPayload } from '@/features/export/logic/supportExportReconstruction';
import { buildSupportExportGroup } from '@/supports/exportGeometry/seam';
import { SupportGeometryGenerator } from '@/supports/exportGeometry/SupportGeometryGenerator';
import { getModelIdForSupportEntityId } from '@/supports/state';
import { SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import { openNativeMeshClient } from '@/utils/nativeMeshStore';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';
import type { SupportState } from '../types';

/** Bytes per primitive record; mirrors `SUPPORT_PRIMITIVE_RECORD_BYTES` in Rust. */
export const SUPPORT_PRIMITIVE_RECORD_BYTES = 168;
const PRIMITIVE_KIND_CYLINDER = 1;
const PRIMITIVE_KIND_SPHERE = 2;
const MAX_SEGMENTS = 256;
const TWO_PI = Math.PI * 2;

interface SlicePrimitive {
    kind: number;
    segA: number;
    segB: number;
    p0: number;
    p1: number;
    p2: number;
    matrix: ArrayLike<number>;
}

export interface SupportPrimitiveChunk {
    entity: object;
    signature: string | null;
    primitives: Uint8Array;
    count: number;
}

export type SupportPrimitiveSessionCache = Map<object, {
    signature: string;
    primitives: Uint8Array;
    count: number;
}>;

export type SupportPrimitiveBaseline = Map<object, string | null>;

function primitiveForMesh(mesh: THREE.Mesh): SlicePrimitive | null {
    const geometry = mesh.geometry as THREE.BufferGeometry & {
        parameters?: Record<string, unknown>;
    };
    const parameters = geometry?.parameters;
    if (!parameters) return null;
    const matrix = mesh.matrixWorld?.elements;
    if (!matrix || matrix.length !== 16) return null;
    for (let i = 0; i < 16; i += 1) {
        if (!Number.isFinite(matrix[i])) return null;
    }

    if (geometry.type === 'CylinderGeometry') {
        const radiusTop = parameters.radiusTop;
        const radiusBottom = parameters.radiusBottom;
        const height = parameters.height;
        const radialSegments = parameters.radialSegments;
        const heightSegments = parameters.heightSegments;
        if (
            typeof radiusTop !== 'number'
            || typeof radiusBottom !== 'number'
            || typeof height !== 'number'
            || typeof radialSegments !== 'number'
            || typeof heightSegments !== 'number'
        ) {
            return null;
        }
        if (
            !Number.isFinite(radiusTop)
            || !Number.isFinite(radiusBottom)
            || !Number.isFinite(height)
            || radiusTop < 0
            || radiusBottom < 0
            || height < 0
        ) {
            return null;
        }
        if (heightSegments !== 1) return null;
        if (parameters.openEnded !== false) return null;
        if (parameters.thetaStart !== 0 || parameters.thetaLength !== TWO_PI) return null;
        if (
            !Number.isInteger(radialSegments)
            || radialSegments < 1
            || radialSegments > MAX_SEGMENTS
        ) {
            return null;
        }
        return {
            kind: PRIMITIVE_KIND_CYLINDER,
            segA: radialSegments,
            segB: 1,
            p0: radiusTop,
            p1: radiusBottom,
            p2: height,
            matrix,
        };
    }

    if (geometry.type === 'SphereGeometry') {
        const radius = parameters.radius;
        const widthSegments = parameters.widthSegments;
        const heightSegments = parameters.heightSegments;
        if (
            typeof radius !== 'number'
            || typeof widthSegments !== 'number'
            || typeof heightSegments !== 'number'
        ) {
            return null;
        }
        if (!Number.isFinite(radius) || radius < 0) return null;
        if (
            parameters.phiStart !== 0
            || parameters.phiLength !== TWO_PI
            || parameters.thetaStart !== 0
            || parameters.thetaLength !== Math.PI
        ) {
            return null;
        }
        if (
            !Number.isInteger(widthSegments)
            || widthSegments < 3
            || widthSegments > MAX_SEGMENTS
            || !Number.isInteger(heightSegments)
            || heightSegments < 2
            || heightSegments > MAX_SEGMENTS
        ) {
            return null;
        }
        return {
            kind: PRIMITIVE_KIND_SPHERE,
            segA: widthSegments,
            segB: heightSegments,
            p0: radius,
            p1: 0,
            p2: 0,
            matrix,
        };
    }

    return null;
}

/**
 * Encode a support export group as compact primitive records. Returns `null`
 * when any mesh uses a shape the native primitive expander does not model
 * exactly, so the caller can fall back to the triangle-soup path.
 */
export function extractSupportPrimitivesFromGroup(group: THREE.Group): Uint8Array | null {
    group.updateMatrixWorld(true);
    const primitives: SlicePrimitive[] = [];
    const geometries = new Set<THREE.BufferGeometry>();
    let supported = true;
    group.traverse((obj) => {
        if (!supported) return;
        if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
        const geometry = obj.geometry as THREE.BufferGeometry;
        geometries.add(geometry);
        const primitive = primitiveForMesh(obj);
        if (!primitive) {
            supported = false;
            return;
        }
        primitives.push(primitive);
    });
    for (const geometry of geometries) geometry.dispose();
    if (!supported) return null;

    const bytes = new Uint8Array(primitives.length * SUPPORT_PRIMITIVE_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (const primitive of primitives) {
        view.setUint32(offset, primitive.kind, true);
        view.setUint32(offset + 4, primitive.segA, true);
        view.setUint32(offset + 8, primitive.segB, true);
        view.setUint32(offset + 12, 0, true);
        view.setFloat64(offset + 16, primitive.p0, true);
        view.setFloat64(offset + 24, primitive.p1, true);
        view.setFloat64(offset + 32, primitive.p2, true);
        for (let i = 0; i < 16; i += 1) {
            view.setFloat64(offset + 40 + i * 8, primitive.matrix[i], true);
        }
        offset += SUPPORT_PRIMITIVE_RECORD_BYTES;
    }
    return bytes;
}

export function entityExportDependencies(state: SupportState, typeId: string, entity: unknown): unknown[] {
    const record = entity as {
        rootId?: string;
        parentKnotId?: string;
        startKnotId?: string;
        endKnotId?: string;
        hostKnotId?: string;
    };
    switch (typeId) {
        case 'trunk':
            return [state.roots[record.rootId ?? ''] ?? null];
        case 'branch':
            return [state.knots[record.parentKnotId ?? ''] ?? null];
        case 'brace':
            return [
                state.knots[record.startKnotId ?? ''] ?? null,
                state.knots[record.endKnotId ?? ''] ?? null,
            ];
        case 'kickstand':
            return [
                state.roots[record.rootId ?? ''] ?? null,
                state.knots[record.hostKnotId ?? ''] ?? null,
            ];
        default:
            return [];
    }
}

export function entitySoupSignature(entity: unknown, deps: readonly unknown[]): string | null {
    try {
        return JSON.stringify([entity, deps]);
    } catch {
        return null;
    }
}

export function collectSupportPrimitiveChunks(
    state: SupportState,
    modelId: string,
    sessionCache: SupportPrimitiveSessionCache,
): SupportPrimitiveChunk[] | null {
    const payload = extractScopedSupportPayload(state, [modelId]) as unknown as Record<string, readonly { id: string }[]>;
    const context = {
        supportState: state,
        modelIdOf: getModelIdForSupportEntityId,
    };
    const chunks: SupportPrimitiveChunk[] = [];
    for (const descriptor of SUPPORT_TYPES) {
        const rows = payload[descriptor.location.key] ?? [];
        for (const entity of rows) {
            const deps = entityExportDependencies(state, descriptor.id, entity);
            const signature = entitySoupSignature(entity, deps);
            const cached = sessionCache.get(entity);
            if (cached && signature !== null && cached.signature === signature) {
                chunks.push({
                    entity: entity as object,
                    signature,
                    primitives: cached.primitives,
                    count: cached.count,
                });
                continue;
            }
            let primitives: Uint8Array = new Uint8Array(0);
            let count = 0;
            const built = SupportGeometryGenerator.withDescriptorOnlyMode(
                () => buildSupportExportGroup(descriptor.id, entity as never, context),
            );
            if (built) {
                const encoded = extractSupportPrimitivesFromGroup(built);
                if (!encoded) return null;
                primitives = encoded;
                count = encoded.byteLength / SUPPORT_PRIMITIVE_RECORD_BYTES;
            }
            if (signature !== null) {
                sessionCache.set(entity, { signature, primitives, count });
            }
            chunks.push({ entity: entity as object, signature, primitives, count });
        }
    }
    return chunks;
}

function concatenateBytes(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
    const usable = chunks.filter((chunk) => chunk.byteLength > 0);
    if (usable.length === 0) return new Uint8Array(0);
    if (usable.length === 1) return usable[0];
    let total = 0;
    for (const chunk of usable) total += chunk.byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of usable) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

export interface SupportPrimitiveDelta {
    /** Full support payload when no usable baseline exists or entity membership changed. */
    full: Uint8Array | null;
    /** Changed-entity payload relative to the baseline. */
    delta: Uint8Array | null;
    signatures: SupportPrimitiveBaseline;
}

export function buildSupportPrimitiveDelta(
    chunks: ReadonlyArray<SupportPrimitiveChunk>,
    baseline: SupportPrimitiveBaseline | null,
): SupportPrimitiveDelta {
    const signatures: SupportPrimitiveBaseline = new Map();
    for (const chunk of chunks) signatures.set(chunk.entity, chunk.signature);
    if (!baseline) {
        return {
            full: concatenateBytes(chunks.map((chunk) => chunk.primitives)),
            delta: null,
            signatures,
        };
    }
    const current = new Set(chunks.map((chunk) => chunk.entity));
    for (const entity of baseline.keys()) {
        if (!current.has(entity)) {
            return {
                full: concatenateBytes(chunks.map((chunk) => chunk.primitives)),
                delta: null,
                signatures,
            };
        }
    }
    const deltaChunks: Uint8Array[] = [];
    for (const chunk of chunks) {
        const previous = baseline.get(chunk.entity);
        if (previous === undefined) {
            // New entities only add geometry; the native verifier unions patches
            // onto its cached base mask, so an addition is a safe delta.
            if (chunk.primitives.byteLength > 0) deltaChunks.push(chunk.primitives);
        } else if (previous !== chunk.signature) {
            // An existing entity's geometry changed. The native patch path can
            // only union geometry, never replace/remove it, so send the full
            // payload instead of leaving stale primitive geometry in the mask.
            return {
                full: concatenateBytes(chunks.map((item) => item.primitives)),
                delta: null,
                signatures,
            };
        }
    }
    return {
        full: null,
        delta: concatenateBytes(deltaChunks),
        signatures,
    };
}

/** Stores a compact support-primitive buffer in the native mesh store and returns its id. */
export async function putNativePrimitiveBuffer(
    core: TauriCoreModule,
    bytes: Uint8Array,
): Promise<string> {
    const client = await openNativeMeshClient(core);
    return core.invoke<string>('mesh_store_put_buffer', bytes, {
        headers: {
            'Content-Type': 'application/octet-stream',
            'x-mesh-client-id': client,
        },
    });
}
