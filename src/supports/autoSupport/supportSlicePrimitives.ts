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
import { globalPenetrationMm } from '@/supports/exportGeometry/helpers';
import { SupportGeometryGenerator } from '@/supports/exportGeometry/SupportGeometryGenerator';
import { getConeQuaternion, getFinalSocketPosition } from '@/supports/SupportPrimitives/ContactCone/contactConeUtils';
import { clampContactPenetration, type ContactCone } from '@/supports/SupportPrimitives/ContactCone/types';
import { calculateDiskThickness, getDiskCenter, getDiskRotation } from '@/supports/SupportPrimitives/ContactDisk/contactDiskUtils';
import { braceSpanDiameters } from '@/supports/SupportTypes/Brace/braceSpanDiameters';
import { getModelIdForSupportEntityId } from '@/supports/state';
import { SUPPORT_TYPES } from '@/supports/supportTypeRegistry';
import { openNativeMeshClient } from '@/utils/nativeMeshStore';
import type { TauriCoreModule } from '@/utils/tauriMeshBridge';
import type { Brace, Branch, Knot, Leaf, Roots, Segment, SupportState, Trunk } from '../types';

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
    deps?: readonly unknown[];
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
            const v = primitive.matrix[i];
            view.setFloat64(offset + 40 + i * 8, v === 0 ? 0 : v, true);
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

const _braceStart = new THREE.Vector3();
const _braceEnd = new THREE.Vector3();
const _braceMid = new THREE.Vector3();
const _braceDir = new THREE.Vector3();
const _braceUp = new THREE.Vector3(0, 1, 0);
const _braceQuat = new THREE.Quaternion();
const _braceScale = new THREE.Vector3(1, 1, 1);
const _braceMat = new THREE.Matrix4();
const _leafPos = new THREE.Vector3();
const _leafLocalPos = new THREE.Vector3();
const _leafParentMat = new THREE.Matrix4();
const _leafLocalMat = new THREE.Matrix4();
const _leafIdentityQuat = new THREE.Quaternion();
const _rootAxisX = new THREE.Vector3(1, 0, 0);
const _rootQuat = new THREE.Quaternion().setFromAxisAngle(_rootAxisX, Math.PI / 2);
const _EMPTY_BYTES = new Uint8Array(0);

function writePrimitiveRecord(
    view: DataView,
    offset: number,
    kind: number,
    segA: number,
    segB: number,
    p0: number,
    p1: number,
    p2: number,
    elements: ArrayLike<number>,
): boolean {
    if (!Number.isFinite(p0) || !Number.isFinite(p1) || !Number.isFinite(p2) || p0 < 0 || p1 < 0 || p2 < 0) {
        return false;
    }
    for (let i = 0; i < 16; i += 1) {
        if (!Number.isFinite(elements[i])) return false;
    }
    view.setUint32(offset, kind, true);
    view.setUint32(offset + 4, segA, true);
    view.setUint32(offset + 8, segB, true);
    view.setUint32(offset + 12, 0, true);
    view.setFloat64(offset + 16, p0, true);
    view.setFloat64(offset + 24, p1, true);
    view.setFloat64(offset + 32, p2, true);
    for (let i = 0; i < 16; i += 1) {
        const v = elements[i];
        view.setFloat64(offset + 40 + i * 8, v === 0 ? 0 : v, true);
    }
    return true;
}

function contactConeRecordCount(coneData: ContactCone | undefined): number {
    if (!coneData) return 0;
    return coneData.profile?.type === 'disk' ? 4 : 2;
}

function writeContactConePrimitives(
    view: DataView,
    offset: number,
    coneData: ContactCone,
    pen: number,
): number | null {
    const profile = coneData.profile ?? {
        type: 'cone' as const,
        contactDiameterMm: 0.6,
        bodyDiameterMm: 1.5,
        lengthMm: 3.0,
        penetrationMm: 0,
    };
    const isDisk = profile.type === 'disk';
    const contactRadius = profile.contactDiameterMm / 2;
    const bodyRadius = profile.bodyDiameterMm / 2;
    const length = profile.lengthMm;
    const effectiveSurfaceNormal = coneData.surfaceNormal ?? coneData.normal;
    const primitiveThickness = isDisk
        ? (coneData.diskLengthOverride ?? calculateDiskThickness(effectiveSurfaceNormal, coneData.normal, profile))
        : 0;
    const coneStartX = coneData.pos.x + effectiveSurfaceNormal.x * primitiveThickness - effectiveSurfaceNormal.x * pen;
    const coneStartY = coneData.pos.y + effectiveSurfaceNormal.y * primitiveThickness - effectiveSurfaceNormal.y * pen;
    const coneStartZ = coneData.pos.z + effectiveSurfaceNormal.z * primitiveThickness - effectiveSurfaceNormal.z * pen;
    const centerX = coneStartX + coneData.normal.x * (length / 2);
    const centerY = coneStartY + coneData.normal.y * (length / 2);
    const centerZ = coneStartZ + coneData.normal.z * (length / 2);
    const coneQuat = getConeQuaternion(coneData.normal);

    _leafPos.set(centerX, centerY, centerZ);
    _braceMat.compose(_leafPos, coneQuat, _braceScale);
    if (!writePrimitiveRecord(
        view, offset, PRIMITIVE_KIND_CYLINDER, 16, 1, contactRadius, bodyRadius, length, _braceMat.elements,
    )) {
        return null;
    }
    let nextOffset = offset + SUPPORT_PRIMITIVE_RECORD_BYTES;

    _leafPos.set(coneStartX, coneStartY, coneStartZ);
    _braceMat.compose(_leafPos, _leafIdentityQuat, _braceScale);
    if (!writePrimitiveRecord(
        view, nextOffset, PRIMITIVE_KIND_SPHERE, 16, 12, contactRadius, 0, 0, _braceMat.elements,
    )) {
        return null;
    }
    nextOffset += SUPPORT_PRIMITIVE_RECORD_BYTES;

    if (isDisk) {
        const contactDiameterMm = (coneData as ContactCone & { contactDiameterMm?: number }).contactDiameterMm
            ?? profile.contactDiameterMm;
        const thickness = coneData.diskLengthOverride !== undefined
            ? coneData.diskLengthOverride
            : calculateDiskThickness(effectiveSurfaceNormal, coneData.normal, profile);
        const diskCenter = getDiskCenter(coneData.pos, effectiveSurfaceNormal, thickness);
        const diskRot = getDiskRotation(effectiveSurfaceNormal);
        const diskRadius = contactDiameterMm / 2;

        _leafPos.set(diskCenter.x, diskCenter.y, diskCenter.z);
        _leafParentMat.compose(_leafPos, diskRot, _braceScale);

        if (pen !== 0) {
            _leafLocalPos.set(0, -pen / 2, 0);
            _leafLocalMat.compose(_leafLocalPos, _leafIdentityQuat, _braceScale);
            _braceMat.multiplyMatrices(_leafParentMat, _leafLocalMat);
        }
        const shaftElements = pen !== 0 ? _braceMat.elements : _leafParentMat.elements;
        if (!writePrimitiveRecord(
            view,
            nextOffset,
            PRIMITIVE_KIND_CYLINDER,
            16,
            1,
            diskRadius,
            diskRadius,
            thickness + pen,
            shaftElements,
        )) {
            return null;
        }
        nextOffset += SUPPORT_PRIMITIVE_RECORD_BYTES;

        _leafLocalPos.set(0, thickness / 2, 0);
        _leafLocalMat.compose(_leafLocalPos, _leafIdentityQuat, _braceScale);
        _braceMat.multiplyMatrices(_leafParentMat, _leafLocalMat);
        if (!writePrimitiveRecord(
            view,
            nextOffset,
            PRIMITIVE_KIND_SPHERE,
            16,
            16,
            diskRadius,
            0,
            0,
            _braceMat.elements,
        )) {
            return null;
        }
        nextOffset += SUPPORT_PRIMITIVE_RECORD_BYTES;
    }

    return nextOffset;
}

/** Direct primitive encoding for a ContactCone + optional ContactDisk (mirrors SupportGeometryGenerator). */
function encodeLeafPrimitives(leaf: Leaf, basePenetrationMm: number): Uint8Array | null {
    const coneData: ContactCone | undefined = leaf.contactCone;
    if (!coneData) return _EMPTY_BYTES;
    const pen = clampContactPenetration(basePenetrationMm, coneData.profile?.maxSafePenetrationMm);
    const bytes = new Uint8Array(contactConeRecordCount(coneData) * SUPPORT_PRIMITIVE_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    return writeContactConePrimitives(view, 0, coneData, pen) === null ? null : bytes;
}

function writeSegmentsAndJoints(
    view: DataView,
    offset: number,
    segments: readonly Segment[],
    startX: number,
    startY: number,
    startZ: number,
    contactCone: ContactCone | undefined,
): number | null {
    let curX = startX;
    let curY = startY;
    let curZ = startZ;
    let nextOffset = offset;
    const seenJointIds = new Set<string>();

    for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        const sx = seg.bottomJoint ? seg.bottomJoint.pos.x : curX;
        const sy = seg.bottomJoint ? seg.bottomJoint.pos.y : curY;
        const sz = seg.bottomJoint ? seg.bottomJoint.pos.z : curZ;
        let ex: number;
        let ey: number;
        let ez: number;
        if (seg.topJoint) {
            ex = seg.topJoint.pos.x;
            ey = seg.topJoint.pos.y;
            ez = seg.topJoint.pos.z;
        } else if (contactCone) {
            const socketPos = getFinalSocketPosition(contactCone);
            ex = socketPos.x;
            ey = socketPos.y;
            ez = socketPos.z;
        } else {
            ex = curX;
            ey = curY;
            ez = curZ + 10;
        }

        _braceStart.set(sx, sy, sz);
        _braceEnd.set(ex, ey, ez);
        const length = _braceStart.distanceTo(_braceEnd);
        if (length >= 0.001) {
            const radius = seg.diameter / 2;
            const radiusEnd = Math.max(0.0005, radius);
            _braceMid.addVectors(_braceStart, _braceEnd).multiplyScalar(0.5);
            _braceDir.subVectors(_braceEnd, _braceStart).normalize();
            _braceQuat.setFromUnitVectors(_braceUp, _braceDir);
            _braceMat.compose(_braceMid, _braceQuat, _braceScale);
            if (!writePrimitiveRecord(
                view, nextOffset, PRIMITIVE_KIND_CYLINDER, 8, 1, radiusEnd, radius, length, _braceMat.elements,
            )) {
                return null;
            }
            nextOffset += SUPPORT_PRIMITIVE_RECORD_BYTES;
        }

        const bj = seg.bottomJoint;
        if (bj && !seenJointIds.has(bj.id)) {
            seenJointIds.add(bj.id);
            const r = SupportGeometryGenerator.getExportJointDiameter(bj.diameter) / 2;
            _leafPos.set(bj.pos.x, bj.pos.y, bj.pos.z);
            _braceMat.compose(_leafPos, _leafIdentityQuat, _braceScale);
            if (!writePrimitiveRecord(
                view, nextOffset, PRIMITIVE_KIND_SPHERE, 16, 16, r, 0, 0, _braceMat.elements,
            )) {
                return null;
            }
            nextOffset += SUPPORT_PRIMITIVE_RECORD_BYTES;
        }

        const tj = seg.topJoint;
        if (tj && !seenJointIds.has(tj.id)) {
            seenJointIds.add(tj.id);
            const r = SupportGeometryGenerator.getExportJointDiameter(tj.diameter) / 2;
            _leafPos.set(tj.pos.x, tj.pos.y, tj.pos.z);
            _braceMat.compose(_leafPos, _leafIdentityQuat, _braceScale);
            if (!writePrimitiveRecord(
                view, nextOffset, PRIMITIVE_KIND_SPHERE, 16, 16, r, 0, 0, _braceMat.elements,
            )) {
                return null;
            }
            nextOffset += SUPPORT_PRIMITIVE_RECORD_BYTES;
        }

        curX = ex;
        curY = ey;
        curZ = ez;
    }

    return nextOffset;
}

function encodeTrunkPrimitives(trunk: Trunk, root: Roots | undefined): Uint8Array | null {
    if (!root) return _EMPTY_BYTES;
    const segments = trunk.segments;
    for (let i = 0; i < segments.length; i += 1) {
        if (segments[i].type === 'bezier') return null;
    }
    const maxRecords = 3 + segments.length * 3 + contactConeRecordCount(trunk.contactCone);
    const bytes = new Uint8Array(maxRecords * SUPPORT_PRIMITIVE_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    let offset = 0;

    const firstSegment = segments[0];
    const shaftDiameter = firstSegment ? firstSegment.diameter : 1.0;
    const rx = root.transform.pos.x;
    const ry = root.transform.pos.y;
    const rz = root.transform.pos.z;
    const diskHeight = root.diskHeight;
    const coneHeight = root.coneHeight;
    const rootRadius = root.diameter / 2;
    const topRadius = shaftDiameter / 2;

    _leafPos.set(rx, ry, rz);
    _leafParentMat.compose(_leafPos, _leafIdentityQuat, _braceScale);

    _leafLocalPos.set(0, 0, diskHeight / 2);
    _leafLocalMat.compose(_leafLocalPos, _rootQuat, _braceScale);
    _braceMat.multiplyMatrices(_leafParentMat, _leafLocalMat);
    if (!writePrimitiveRecord(
        view, offset, PRIMITIVE_KIND_CYLINDER, 32, 1, rootRadius, rootRadius, diskHeight, _braceMat.elements,
    )) {
        return null;
    }
    offset += SUPPORT_PRIMITIVE_RECORD_BYTES;

    _leafLocalPos.set(0, 0, diskHeight + coneHeight / 2);
    _leafLocalMat.compose(_leafLocalPos, _rootQuat, _braceScale);
    _braceMat.multiplyMatrices(_leafParentMat, _leafLocalMat);
    if (!writePrimitiveRecord(
        view, offset, PRIMITIVE_KIND_CYLINDER, 32, 1, topRadius, rootRadius, coneHeight, _braceMat.elements,
    )) {
        return null;
    }
    offset += SUPPORT_PRIMITIVE_RECORD_BYTES;

    _leafLocalPos.set(0, 0, diskHeight + coneHeight);
    _leafLocalMat.compose(_leafLocalPos, _leafIdentityQuat, _braceScale);
    _braceMat.multiplyMatrices(_leafParentMat, _leafLocalMat);
    if (!writePrimitiveRecord(
        view, offset, PRIMITIVE_KIND_SPHERE, 16, 12, topRadius, 0, 0, _braceMat.elements,
    )) {
        return null;
    }
    offset += SUPPORT_PRIMITIVE_RECORD_BYTES;

    const afterSegs = writeSegmentsAndJoints(
        view,
        offset,
        segments,
        rx,
        ry,
        rz + diskHeight + coneHeight,
        trunk.contactCone,
    );
    if (afterSegs === null) return null;
    offset = afterSegs;

    if (trunk.contactCone) {
        const afterCone = writeContactConePrimitives(view, offset, trunk.contactCone, 0);
        if (afterCone === null) return null;
        offset = afterCone;
    }

    return offset === bytes.byteLength ? bytes : bytes.subarray(0, offset);
}

function encodeBranchPrimitives(branch: Branch, parentKnot: Knot | undefined): Uint8Array | null {
    if (!parentKnot) return _EMPTY_BYTES;
    const segments = branch.segments;
    for (let i = 0; i < segments.length; i += 1) {
        if (segments[i].type === 'bezier') return null;
    }
    const maxRecords = segments.length * 3 + contactConeRecordCount(branch.contactCone);
    const bytes = new Uint8Array(maxRecords * SUPPORT_PRIMITIVE_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    let offset = 0;

    const afterSegs = writeSegmentsAndJoints(
        view,
        offset,
        segments,
        parentKnot.pos.x,
        parentKnot.pos.y,
        parentKnot.pos.z,
        branch.contactCone,
    );
    if (afterSegs === null) return null;
    offset = afterSegs;

    if (branch.contactCone) {
        const afterCone = writeContactConePrimitives(view, offset, branch.contactCone, 0);
        if (afterCone === null) return null;
        offset = afterCone;
    }

    return offset === bytes.byteLength ? bytes : bytes.subarray(0, offset);
}

function sameDepsShallow(a: readonly unknown[] | undefined, b: readonly unknown[]): boolean {
    if (!a || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function encodeStraightBracePrimitive(
    brace: Brace,
    startKnot: Knot | undefined,
    endKnot: Knot | undefined,
): Uint8Array {
    if (!startKnot || !endKnot) return _EMPTY_BYTES;
    _braceStart.set(startKnot.pos.x, startKnot.pos.y, startKnot.pos.z);
    _braceEnd.set(endKnot.pos.x, endKnot.pos.y, endKnot.pos.z);
    const length = _braceStart.distanceTo(_braceEnd);
    if (length < 0.001 || !Number.isFinite(length)) return _EMPTY_BYTES;

    const { startDiameterMm, endDiameterMm } = braceSpanDiameters(brace, startKnot, endKnot);
    const radiusBottom = startDiameterMm / 2;
    const radiusTop = Math.max(0.0005, endDiameterMm / 2);
    if (!Number.isFinite(radiusBottom) || !Number.isFinite(radiusTop) || radiusBottom < 0 || radiusTop < 0) {
        return _EMPTY_BYTES;
    }

    _braceMid.addVectors(_braceStart, _braceEnd).multiplyScalar(0.5);
    _braceDir.subVectors(_braceEnd, _braceStart).normalize();
    _braceQuat.setFromUnitVectors(_braceUp, _braceDir);
    _braceMat.compose(_braceMid, _braceQuat, _braceScale);
    const elements = _braceMat.elements;
    for (let i = 0; i < 16; i += 1) {
        if (!Number.isFinite(elements[i])) return _EMPTY_BYTES;
    }

    const bytes = new Uint8Array(SUPPORT_PRIMITIVE_RECORD_BYTES);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, PRIMITIVE_KIND_CYLINDER, true);
    view.setUint32(4, 8, true);
    view.setUint32(8, 1, true);
    view.setUint32(12, 0, true);
    view.setFloat64(16, radiusTop, true);
    view.setFloat64(24, radiusBottom, true);
    view.setFloat64(32, length, true);
    for (let i = 0; i < 16; i += 1) {
        view.setFloat64(40 + i * 8, elements[i], true);
    }
    return bytes;
}

function hashPrimitiveBytes(bytes: Uint8Array): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const len = bytes.byteLength;
    for (let i = 0; i < len; i += 1) {
        const b = bytes[i];
        h1 = Math.imul(h1 ^ b, 0x01000193);
        h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
    }
    return `p:${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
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
    const basePenetrationMm = globalPenetrationMm();
    const chunks: SupportPrimitiveChunk[] = [];
    for (const descriptor of SUPPORT_TYPES) {
        const rows = payload[descriptor.location.key] ?? [];
        const isBraceType = descriptor.id === 'brace';
        const isLeafType = descriptor.id === 'leaf';
        const isTrunkType = descriptor.id === 'trunk';
        const isBranchType = descriptor.id === 'branch';
        for (const entity of rows) {
            const deps = entityExportDependencies(state, descriptor.id, entity);
            const cached = sessionCache.get(entity);
            if (cached && sameDepsShallow(cached.deps, deps)) {
                chunks.push({
                    entity: entity as object,
                    signature: cached.signature,
                    primitives: cached.primitives,
                    count: cached.count,
                });
                continue;
            }
            if (isBraceType) {
                const brace = entity as unknown as Brace;
                if (brace.curve?.type !== 'bezier') {
                    const sk = deps[0] as Knot | undefined;
                    const ek = deps[1] as Knot | undefined;
                    const primitives = encodeStraightBracePrimitive(brace, sk, ek);
                    const count = primitives.byteLength / SUPPORT_PRIMITIVE_RECORD_BYTES;
                    const signature = hashPrimitiveBytes(primitives);
                    sessionCache.set(entity, { signature, deps, primitives, count });
                    chunks.push({ entity: entity as object, signature, primitives, count });
                    continue;
                }
            }
            if (isLeafType) {
                const encodedLeaf = encodeLeafPrimitives(entity as unknown as Leaf, basePenetrationMm);
                if (encodedLeaf !== null) {
                    const count = encodedLeaf.byteLength / SUPPORT_PRIMITIVE_RECORD_BYTES;
                    const signature = hashPrimitiveBytes(encodedLeaf);
                    sessionCache.set(entity, { signature, deps, primitives: encodedLeaf, count });
                    chunks.push({ entity: entity as object, signature, primitives: encodedLeaf, count });
                    continue;
                }
            }
            if (isTrunkType) {
                const encodedTrunk = encodeTrunkPrimitives(entity as unknown as Trunk, deps[0] as Roots | undefined);
                if (encodedTrunk !== null) {
                    const count = encodedTrunk.byteLength / SUPPORT_PRIMITIVE_RECORD_BYTES;
                    const signature = hashPrimitiveBytes(encodedTrunk);
                    sessionCache.set(entity, { signature, deps, primitives: encodedTrunk, count });
                    chunks.push({ entity: entity as object, signature, primitives: encodedTrunk, count });
                    continue;
                }
            }
            if (isBranchType) {
                const encodedBranch = encodeBranchPrimitives(entity as unknown as Branch, deps[0] as Knot | undefined);
                if (encodedBranch !== null) {
                    const count = encodedBranch.byteLength / SUPPORT_PRIMITIVE_RECORD_BYTES;
                    const signature = hashPrimitiveBytes(encodedBranch);
                    sessionCache.set(entity, { signature, deps, primitives: encodedBranch, count });
                    chunks.push({ entity: entity as object, signature, primitives: encodedBranch, count });
                    continue;
                }
            }
            let primitives: Uint8Array = _EMPTY_BYTES;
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
            const signature = hashPrimitiveBytes(primitives);
            sessionCache.set(entity, { signature, deps, primitives, count });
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
