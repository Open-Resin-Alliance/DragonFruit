import { getSettings } from './Settings/state';
import { decodeSupportSettingsHex, encodeSupportSettingsHex } from './Settings/supportSettingsCodec';
import { calculateKnotPositionOnSegmentFromT } from './SupportPrimitives/Knot/knotUtils';
import { resolveSegmentEndpoints, type ShaftEntity } from './SupportPrimitives/Knot/segmentEndpoints';
import { payloadCascadeRecords } from './PlacementLogic/SupportModelLinker';
import { getSupportTypeDescriptor, SUPPORT_TYPES, type SupportTypeId } from './supportTypeRegistry';
import type { DragonfruitImportFormat, Knot, Leaf, Vec3 } from './types';

/**
 * Lookups and edits over a file's support payload, for callers that author
 * supports without the store (the TS CLI). The type builders make the entities;
 * this finds what they hang on and edits what they wrote.
 */

type PayloadEntity = ShaftEntity & { modelId: string } & Record<string, unknown>;

/** A segment in the payload, with the entity that owns it and that entity's type. */
export interface PayloadSegmentHost {
    typeId: SupportTypeId;
    entity: PayloadEntity;
    segmentIndex: number;
}

export function findPayloadKnot(params: { payload: DragonfruitImportFormat; knotId: string }): Knot | null {
    return payloadCascadeRecords(params.payload).knots[params.knotId] ?? null;
}

export function findPayloadSegmentHost(params: {
    payload: DragonfruitImportFormat;
    segmentId: string;
}): PayloadSegmentHost | null {
    const records = payloadCascadeRecords(params.payload);
    for (const descriptor of SUPPORT_TYPES) {
        if (!descriptor.hasSegments) continue;
        const entities = Object.values(records[descriptor.location.key]) as unknown as PayloadEntity[];
        for (const entity of entities) {
            const segmentIndex = (entity.segments ?? []).findIndex((segment) => segment.id === params.segmentId);
            if (segmentIndex !== -1) return { typeId: descriptor.id, entity, segmentIndex };
        }
    }
    return null;
}

/**
 * Where a point at `t` along a host segment sits, and the shaft's diameter
 * there. The root or knot the shaft starts from is read through the type's
 * declared edges, so a root-anchored trunk and a knot-hosted branch both resolve.
 */
export function payloadHostAtT(params: {
    payload: DragonfruitImportFormat;
    host: PayloadSegmentHost;
    t: number;
}): { pos: Vec3; diameterMm: number } | null {
    const { payload, host, t } = params;
    const descriptor = getSupportTypeDescriptor(host.typeId);
    const edgeField = (to: 'roots' | 'knots', ownership: 'owns' | 'hostedBy') =>
        descriptor.edges.find((edge) => edge.to === to && edge.ownership === ownership)?.field;
    const rootId = host.entity[edgeField('roots', 'owns') ?? ''];
    const knotId = host.entity[edgeField('knots', 'hostedBy') ?? ''];
    const records = payloadCascadeRecords(payload);

    const segment = host.entity.segments[host.segmentIndex];
    const endpoints = resolveSegmentEndpoints({ ...host.entity, typeId: host.typeId }, segment, host.segmentIndex, {
        root: typeof rootId === 'string' ? records.roots[rootId] : undefined,
        hostKnot: typeof knotId === 'string' ? records.knots[knotId] : undefined,
    });
    if (!endpoints) return null;

    return {
        pos: calculateKnotPositionOnSegmentFromT(endpoints.start, endpoints.end, segment, t),
        diameterMm: segment.diameter,
    };
}

/**
 * The host diameter a leaf on `knot` is built against: the knot's own, as a
 * sprouted leaf takes it, else the shaft's at the knot, else the shaft setting.
 */
export function leafHostDiameterMm(params: { payload: DragonfruitImportFormat; knot: Knot }): number {
    const { payload, knot } = params;
    if (knot.diameter) return knot.diameter;
    const host = findPayloadSegmentHost({ payload, segmentId: knot.parentShaftId });
    const atKnot = host ? payloadHostAtT({ payload, host, t: knot.t ?? 0.5 }) : null;
    return atKnot?.diameterMm ?? getSettings().shaft.diameterMm;
}

/** `leaf` with a new tip contact diameter, its settings code following. */
export function withLeafTipContactDiameter(params: { leaf: Leaf; contactDiameterMm: number }): Leaf {
    const { leaf, contactDiameterMm } = params;
    const decoded = leaf.settingsCodeHex ? decodeSupportSettingsHex(leaf.settingsCodeHex) : null;
    return {
        ...leaf,
        ...(decoded
            ? { settingsCodeHex: encodeSupportSettingsHex({ ...decoded, tip: { ...decoded.tip, contactDiameterMm } }) }
            : {}),
        contactCone: {
            ...leaf.contactCone,
            profile: { ...leaf.contactCone.profile, contactDiameterMm },
        },
    };
}
