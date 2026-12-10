import { bezierSegmentToBatchedShaft } from '../Curves/batchedBezierShaft';
import type { InstancedContactCone } from '../SupportPrimitives/ContactCone/InstancedContactConeGroup';
import type { InstancedJoint } from '../SupportPrimitives/Joint/InstancedJointGroup';
import { resolveSegmentEndpoints, type EndpointHosts } from '../SupportPrimitives/Knot/segmentEndpoints';
import type { InstancedShaft } from '../SupportPrimitives/Shaft/InstancedShaftGroup';
import {
    getSupportTypeDescriptor,
    type SupportTypeDescriptor,
    type SupportTypeId,
} from '../supportTypeRegistry';
import type { ContactDisk, Segment, Vec3 } from '../types';

/** The batched passes a type can contribute to. */
export type BatchedPass = 'shaft' | 'cone' | 'root';

/** Every pass, for the completeness check over the registry. */
export const BATCHED_PASSES: readonly BatchedPass[] = ['shaft', 'cone', 'root'];

export interface SupportShaftSet {
    supportId: string;
    modelId?: string;
    shafts: InstancedShaft[];
}

export interface SupportJointSet {
    supportId: string;
    modelId?: string;
    joints: InstancedJoint[];
}

/**
 * Whether the batched pass draws this type in the view being rendered.
 *
 * A simple view *is* the batches: every detail renderer is skipped in it, so a
 * type that reaches none of them shows nothing at all — the stump did, a frustum
 * root under a cone with no `Roots` row and nothing batched. A type's batching
 * flags answer for the full view, where its own renderer draws whatever it does
 * not batch; a simple view has no renderer left to draw it, so there the pass
 * takes whatever the type has.
 *
 * An inline root is the exception in the full view too: it has no `Roots` row,
 * so the root pass is the only renderer that can draw it once the detail
 * renderer is skipped for an unselected support. The stump is the one such
 * type, and batching its frustum is what keeps a forest of them off the
 * per-support mesh path.
 */
export function batchesInView(
    pass: BatchedPass,
    descriptor: SupportTypeDescriptor,
    simpleRender: boolean,
): boolean {
    switch (pass) {
        case 'shaft':
            return descriptor.hasSegments && (descriptor.batchesShaft || simpleRender);
        case 'cone':
            return descriptor.batchesContactCones
                || (simpleRender && (
                    descriptor.upper.kind === 'cone'
                    || descriptor.lower.kind === 'disk'
                    || descriptor.upper.kind === 'disk'
                ));
        case 'root':
            return descriptor.ownsRoot || descriptor.lower.kind === 'inlineRoot';
    }
}

/** Adapts a standalone contact disk into a zero-length disk-profiled batched contact instance for simple views. */
export function contactDiskToBatchedCone(
    disk: ContactDisk,
    supportId: string,
    modelId?: string,
): InstancedContactCone {
    return {
        id: disk.id,
        supportId,
        modelId,
        pos: disk.pos,
        normal: disk.coneAxis,
        surfaceNormal: disk.surfaceNormal,
        diskLengthOverride: disk.diskLengthOverride,
        profile: {
            type: 'disk',
            contactDiameterMm: disk.contactDiameterMm,
            bodyDiameterMm: disk.contactDiameterMm,
            lengthMm: 0,
            penetrationMm: 0,
            diskThicknessMm: disk.profile.diskThicknessMm,
            maxStandoffMm: disk.profile.maxStandoffMm,
            standoffAngleThreshold: disk.profile.standoffAngleThreshold,
            maxSafePenetrationMm: disk.profile.maxSafePenetrationMm,
        },
    };
}

/** Reads a dotted numeric path off an entity, for declared diameter sources. */
export function readEntityNumberPath(entity: unknown, path: string): number | null {
    let value: unknown = entity;
    for (const key of path.split('.')) {
        if (value == null || typeof value !== 'object') return null;
        value = (value as Record<string, unknown>)[key];
    }
    return typeof value === 'number' ? value : null;
}

/**
 * Batched shafts for a type whose segments use standard or declared-taper spans.
 */
export function buildPlainShaftSet<T extends { id: string; typeId?: SupportTypeId; modelId?: string; segments: Segment[] }>(
    typeId: SupportTypeId,
    list: readonly T[],
    hostsFor: (entity: T) => EndpointHosts,
    options?: {
        isModelVisible?: (modelId: string | undefined, supportId?: string) => boolean;
        shaftBatchActive?: boolean;
    },
): Map<string, SupportShaftSet> {
    const isModelVisible = options?.isModelVisible ?? (() => true);
    const shaftBatchActive = options?.shaftBatchActive ?? true;
    const result = new Map<string, SupportShaftSet>();
    const taper = getSupportTypeDescriptor(typeId).shaftTaper;

    for (const entity of list) {
        if (!isModelVisible(entity.modelId, entity.id)) continue;

        const hosts = hostsFor(entity);
        const shafts: InstancedShaft[] = [];
        const typedEntity = entity.typeId ? entity : { ...entity, typeId };
        let fullyBatchable = true;

        entity.segments.forEach((segment, index) => {
            const endpoints = resolveSegmentEndpoints(typedEntity, segment, index, hosts);
            if (!endpoints) return;

            let diameter = segment.diameter;
            let diameterEnd: number | undefined;
            const tapersHere = taper
                && (taper.segments === 'all' || index === entity.segments.length - 1);
            if (tapersHere) {
                const [a, b] = taper.from.map((path) => readEntityNumberPath(entity, path));
                if (a != null && b != null && Math.abs(a - b) >= 1e-6) {
                    if (!shaftBatchActive || segment.type === 'bezier') {
                        fullyBatchable = false;
                        return;
                    }
                    diameter = a;
                    diameterEnd = b;
                }
            }

            if (segment.type === 'bezier') {
                shafts.push(bezierSegmentToBatchedShaft(segment, endpoints.start, endpoints.end, entity.id, entity.modelId));
                return;
            }

            shafts.push({
                id: segment.id,
                start: { x: endpoints.start.x, y: endpoints.start.y, z: endpoints.start.z },
                end: { x: endpoints.end.x, y: endpoints.end.y, z: endpoints.end.z },
                diameter,
                ...(diameterEnd !== undefined ? { diameterEnd } : {}),
                supportId: entity.id,
                modelId: entity.modelId,
            });
        });

        if (fullyBatchable && shafts.length > 0) {
            result.set(entity.id, { supportId: entity.id, modelId: entity.modelId, shafts });
        }
    }

    return result;
}

/**
 * A type's shaft joints, keyed by support. `segmentsCarryBothJoints` decides
 * whether each segment's bottom joint counts, and `lower.kind === 'inlineRoot'`
 * includes the entity-level base joint when segments exist.
 */
export function collectShaftJoints<T extends { id: string; modelId?: string; segments: Segment[] }>(
    typeId: SupportTypeId,
    list: readonly T[],
    options?: {
        isModelVisible?: (modelId: string | undefined, supportId?: string) => boolean;
    },
): Map<string, SupportJointSet> {
    const isModelVisible = options?.isModelVisible ?? (() => true);
    const descriptor = getSupportTypeDescriptor(typeId);
    const includeBottom = descriptor.segmentsCarryBothJoints;
    const includeInlineBaseJoint = descriptor.lower.kind === 'inlineRoot';
    const result = new Map<string, SupportJointSet>();

    for (const entity of list) {
        if (!isModelVisible(entity.modelId, entity.id)) continue;

        const seen = new Set<string>();
        const joints: InstancedJoint[] = [];

        const take = (joint?: { id: string; pos: Vec3; diameter: number }) => {
            if (!joint || seen.has(joint.id)) return;
            seen.add(joint.id);
            joints.push({
                id: joint.id,
                pos: joint.pos,
                diameter: joint.diameter,
                supportId: entity.id,
                modelId: entity.modelId,
            });
        };

        if (includeInlineBaseJoint && entity.segments.length > 0) {
            take((entity as { joint?: { id: string; pos: Vec3; diameter: number } }).joint);
        }

        for (const segment of entity.segments) {
            if (includeBottom) take(segment.bottomJoint);
            take(segment.topJoint);
        }

        if (joints.length > 0) {
            result.set(entity.id, { supportId: entity.id, modelId: entity.modelId, joints });
        }
    }

    return result;
}

/**
 * Groups a type's unselected, visible, non-ghosted shafts by resolved colour for
 * instanced scene drawing.
 */
export function groupPlainShaftsForSceneBatch<T extends { id: string; modelId?: string }>(
    typeId: SupportTypeId,
    list: readonly T[],
    shaftsBySupport: ReadonlyMap<string, { modelId?: string; shafts: InstancedShaft[] }>,
    selectedIds: ReadonlySet<string>,
    options?: {
        isModelVisible?: (modelId: string | undefined, supportId?: string) => boolean;
        ghostedSupportIds?: ReadonlySet<string>;
        resolveColor?: (modelId: string | undefined, supportId: string, typeId: SupportTypeId) => string;
        mapShaft?: (shaft: InstancedShaft) => InstancedShaft;
        skip?: (entity: T) => boolean;
    },
): Array<{ color: string; shafts: InstancedShaft[] }> {
    const isModelVisible = options?.isModelVisible ?? (() => true);
    const ghostedSupportIds = options?.ghostedSupportIds;
    const resolveColor = options?.resolveColor ?? (() => '#ffffff');
    const mapShaft = options?.mapShaft;
    const skip = options?.skip;
    const grouped = new Map<string, { color: string; shafts: InstancedShaft[] }>();

    for (const entity of list) {
        if (!isModelVisible(entity.modelId, entity.id)) continue;
        if (selectedIds.has(entity.id)) continue;
        if (skip?.(entity)) continue;
        if (ghostedSupportIds?.has(entity.id)) continue;

        const shaftSet = shaftsBySupport.get(entity.id);
        if (!shaftSet) continue;

        const color = resolveColor(shaftSet.modelId, entity.id, typeId);
        const existing = grouped.get(color) ?? { color, shafts: [] };
        const mapped = mapShaft ? shaftSet.shafts.map(mapShaft) : shaftSet.shafts;
        existing.shafts.push(...mapped);
        if (existing.shafts.length > 0) grouped.set(color, existing);
    }

    return Array.from(grouped.values());
}

/**
 * Pushes a type's unselected, visible, non-ghosted shaft joints into the scene
 * joint batch accumulator.
 */
export function collectSceneBatchedTypeJoints<T extends { id: string; modelId?: string }>(
    typeId: SupportTypeId,
    list: readonly T[],
    jointsBySupport: ReadonlyMap<string, SupportJointSet>,
    selectedIds: ReadonlySet<string>,
    pushJoints: (color: string, joints: InstancedJoint[]) => void,
    options?: {
        isModelVisible?: (modelId: string | undefined, supportId?: string) => boolean;
        ghostedSupportIds?: ReadonlySet<string>;
        resolveColor?: (modelId: string | undefined, supportId: string, typeId: SupportTypeId) => string;
    },
): void {
    const isModelVisible = options?.isModelVisible ?? (() => true);
    const ghostedSupportIds = options?.ghostedSupportIds;
    const resolveColor = options?.resolveColor ?? (() => '#ffffff');

    for (const entity of list) {
        if (!isModelVisible(entity.modelId, entity.id)) continue;
        if (selectedIds.has(entity.id)) continue;
        if (ghostedSupportIds?.has(entity.id)) continue;

        const jointSet = jointsBySupport.get(entity.id);
        if (!jointSet) continue;

        const color = resolveColor(entity.modelId, entity.id, typeId);
        pushJoints(color, jointSet.joints);
    }
}
