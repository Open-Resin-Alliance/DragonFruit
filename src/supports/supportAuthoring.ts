import { DEFAULT_SHAFT_MAX_ANGLE_DEG } from './Settings/defaults';
import { decodeSupportSettingsHex, encodeSupportSettingsHex } from './Settings/supportSettingsCodec';
import type { SupportSettings } from './Settings/types';
import { calculateKnotPositionOnSegmentFromT } from './SupportPrimitives/Knot/knotUtils';
import { resolveSegmentEndpoints } from './SupportPrimitives/Knot/segmentEndpoints';
import { payloadCascadeRecords } from './PlacementLogic/SupportModelLinker';
import { buildKickstandData } from './SupportTypes/Kickstand/kickstandBuilder';
import { clampKickstandHostT } from './SupportTypes/Kickstand/kickstandRules';
import type { KickstandBuildResult } from './SupportTypes/Kickstand/types';
import { buildLeafData } from './SupportTypes/Leaf/leafBuilder';
import { leafReachProblem, type LeafReachProblem } from './SupportTypes/Leaf/leafRules';
import { getSupportTypeDescriptor, isKickstandHostType, SUPPORT_TYPES, type SupportTypeId } from './supportTypeRegistry';
import type { DragonfruitImportFormat, Knot, Leaf, LimitationCode, Segment, SupportEntityAny, Vec3 } from './types';

/**
 * Support authoring over a file's support payload, for callers that work without
 * the store (the TS CLI). The type builders make the entities, as the app's
 * placement does; this finds what they hang on, applies the rules the app's
 * placement applies first, and edits what they wrote. Settings come in as
 * arguments: resolving them is the caller's business.
 */

/** A support entity that carries shaft segments. */
export type SegmentedSupportEntity = Extract<SupportEntityAny, { segments: Segment[] }>;

/** A segment in the payload, with the entity that owns it and that entity's type. */
export interface PayloadSegmentHost {
    typeId: SupportTypeId;
    entity: SegmentedSupportEntity;
    segmentIndex: number;
}

/** The string id `entity` holds under `field`, if it holds one. */
function idField(entity: object, field: string | undefined): string | undefined {
    if (!field) return undefined;
    const value: unknown = Object.getOwnPropertyDescriptor(entity, field)?.value;
    return typeof value === 'string' ? value : undefined;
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
        const entities: SupportEntityAny[] = Object.values(records[descriptor.location.key]);
        for (const entity of entities) {
            if (!('segments' in entity)) continue;
            const segmentIndex = entity.segments.findIndex((segment) => segment.id === params.segmentId);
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
    const rootId = idField(host.entity, edgeField('roots', 'owns'));
    const knotId = idField(host.entity, edgeField('knots', 'hostedBy'));
    const records = payloadCascadeRecords(payload);

    const segment = host.entity.segments[host.segmentIndex];
    const endpoints = resolveSegmentEndpoints({ ...host.entity, typeId: host.typeId }, segment, host.segmentIndex, {
        root: rootId ? records.roots[rootId] : undefined,
        hostKnot: knotId ? records.knots[knotId] : undefined,
    });
    if (!endpoints) return null;

    return {
        pos: calculateKnotPositionOnSegmentFromT(endpoints.start, endpoints.end, segment, t),
        diameterMm: segment.diameter,
    };
}

/**
 * The host diameter a leaf on `knot` is built against: the knot's own, as a
 * sprouted leaf takes it, else the shaft's at the knot, else `shaftDiameterMm`.
 */
export function leafHostDiameterMm(params: {
    payload: DragonfruitImportFormat;
    knot: Knot;
    shaftDiameterMm: number;
}): number {
    const { payload, knot, shaftDiameterMm } = params;
    if (knot.diameter) return knot.diameter;
    const host = findPayloadSegmentHost({ payload, segmentId: knot.parentShaftId });
    const atKnot = host ? payloadHostAtT({ payload, host, t: knot.t ?? 0.5 }) : null;
    return atKnot?.diameterMm ?? shaftDiameterMm;
}

/** The shaft settings the authoring rules read. */
type AuthoringSettings = { shaft: SupportSettings['shaft'] };

/** A leaf from the knot `parentKnotId` to `tipPos`, built as the app builds one, or why the app refuses it. */
export function authorLeaf(params: {
    payload: DragonfruitImportFormat;
    modelId: string;
    parentKnotId: string;
    tipPos: Vec3;
    surfaceNormal: Vec3;
    tipContactDiameterMm?: number;
    settings: AuthoringSettings;
}): { leaf: Leaf; error?: undefined } | { leaf?: undefined; error: 'KNOT_NOT_FOUND' | LeafReachProblem } {
    const { payload, settings } = params;
    const parentKnot = findPayloadKnot({ payload, knotId: params.parentKnotId });
    if (!parentKnot) return { error: 'KNOT_NOT_FOUND' };
    const reachProblem = leafReachProblem({
        knotPos: parentKnot.pos,
        tipPos: params.tipPos,
        maxAngleDeg: settings.shaft.maxAngleDeg ?? DEFAULT_SHAFT_MAX_ANGLE_DEG,
    });
    if (reachProblem) return { error: reachProblem };

    const { leaf } = buildLeafData({
        tipPos: params.tipPos,
        surfaceNormal: params.surfaceNormal,
        modelId: params.modelId,
        parentKnot,
        hostDiameterMm: leafHostDiameterMm({ payload, knot: parentKnot, shaftDiameterMm: settings.shaft.diameterMm }),
        tipContactDiameterMm: params.tipContactDiameterMm,
    });
    return { leaf };
}

export type KickstandAuthoringError =
    | 'SEGMENT_NOT_FOUND'
    | 'SEGMENT_UNRESOLVED'
    | 'HOST_KIND_NOT_ALLOWED'
    | 'HOST_T_OUT_OF_RANGE'
    | 'MODEL_MISMATCH'
    | LimitationCode;

/**
 * A kickstand from a root at `rootPos` to the point `t` along the segment
 * `segmentId`, on the host's model, or why the app refuses it. `t` must lie on
 * the segment, where the app's placement keeps it; `modelId`, when given, must
 * be the host's.
 */
export function authorKickstand(params: {
    payload: DragonfruitImportFormat;
    rootPos: Vec3;
    segmentId: string;
    t: number;
    modelId?: string;
    settings: AuthoringSettings;
}):
    | { build: Omit<KickstandBuildResult, 'error'>; error?: undefined }
    | { build?: undefined; error: KickstandAuthoringError; hostModelId?: string } {
    const { payload, segmentId, t, settings } = params;
    if (clampKickstandHostT(t) !== t) return { error: 'HOST_T_OUT_OF_RANGE' };
    const host = findPayloadSegmentHost({ payload, segmentId });
    if (!host) return { error: 'SEGMENT_NOT_FOUND' };
    const hostModelId = host.entity.modelId;
    if (params.modelId !== undefined && params.modelId !== hostModelId) return { error: 'MODEL_MISMATCH', hostModelId };
    if (!isKickstandHostType(host.typeId)) return { error: 'HOST_KIND_NOT_ALLOWED' };
    const atT = payloadHostAtT({ payload, host, t });
    if (!atT) return { error: 'SEGMENT_UNRESOLVED' };

    const { error, ...build } = buildKickstandData({
        modelId: hostModelId,
        rootPos: params.rootPos,
        host: { segmentId, supportKind: host.typeId, t, pos: atT.pos, diameterMm: atT.diameterMm },
        maxShaftAngleDeg: settings.shaft.maxAngleDeg,
    });
    return error ? { error } : { build };
}

/** Whether `cone` has the id and tip profile a contact cone the app reads carries. */
function isReadableContactCone(cone: Leaf['contactCone'] | undefined): boolean {
    const profile = cone?.profile;
    return typeof cone?.id === 'string'
        && !!profile
        && [profile.contactDiameterMm, profile.bodyDiameterMm, profile.lengthMm, profile.penetrationMm]
            .every((value) => typeof value === 'number' && Number.isFinite(value));
}

/**
 * `leaf` with a new tip contact diameter, its settings code following. A leaf
 * whose contact cone the app cannot read (no id or tip profile, as an older CLI
 * wrote them) is refused rather than half repaired.
 */
export function withLeafTipContactDiameter(params: {
    leaf: Leaf;
    contactDiameterMm: number;
}): { leaf: Leaf; error?: undefined } | { leaf?: undefined; error: 'MALFORMED_CONTACT_CONE' } {
    const { leaf, contactDiameterMm } = params;
    if (!isReadableContactCone(leaf.contactCone)) return { error: 'MALFORMED_CONTACT_CONE' };
    const decoded = leaf.settingsCodeHex ? decodeSupportSettingsHex(leaf.settingsCodeHex) : null;
    return {
        leaf: {
            ...leaf,
            ...(decoded
                ? { settingsCodeHex: encodeSupportSettingsHex({ ...decoded, tip: { ...decoded.tip, contactDiameterMm } }) }
                : {}),
            contactCone: {
                ...leaf.contactCone,
                profile: { ...leaf.contactCone.profile, contactDiameterMm },
            },
        },
    };
}
