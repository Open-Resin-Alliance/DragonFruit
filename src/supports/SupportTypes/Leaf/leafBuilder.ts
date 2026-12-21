import * as THREE from 'three';
import type { Leaf, Knot, Vec3 } from '../../types';
import type { ContactCone, LeafCapAnchor, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
// Direct, not through the barrel: the barrel re-exports renderers and their
// React hooks, which a server route cannot import.
import { recomputeContactConeForMovedDisk } from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import type { SupportData } from '../../rendering/SupportBuilder';
import { getSettings } from '../../Settings/state';
import { applySizingOverridesToSettings } from '../../autoSupport/parameterSizing';
import { encodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import { v4 as uuidv4 } from 'uuid';

export interface LeafBuildInput {
    tipPos: Vec3;
    surfaceNormal: Vec3;
    modelId: string;
    parentKnot: Knot;
    hostDiameterMm: number;
    /** Auto-support tier tip contact — absent for manual placement. */
    tipContactDiameterMm?: number;
    /** Auto-support band tip profile; absent for manual placement. */
    tipLengthMm?: number;
    tipPenetrationMm?: number;
    mesh?: THREE.Mesh;
    capAnchor?: LeafCapAnchor;
}

export interface LeafBuildResult {
    leaf: Leaf;
    supportData: SupportData;
}

// Pooled scratch vectors — reused across calls to avoid per-frame GC pressure.
const _tip = new THREE.Vector3();
const _sn = new THREE.Vector3();
const _knot = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _start = new THREE.Vector3();
const _coneVec = new THREE.Vector3();

function computeLeafConeAxisAndLength(
    tipPos: Vec3,
    surfaceNormal: Vec3,
    knotPos: Vec3,
    baseProfile: SupportTipProfile,
    mesh?: THREE.Mesh,
    edgeSafeguards = false,
): { axis: Vec3; lengthMm: number; diskThicknessMm: number } {
    const cone = recomputeContactConeForMovedDisk(
        {
            id: 'preview-leaf-cone',
            pos: tipPos,
            normal: surfaceNormal,
            surfaceNormal,
            profile: baseProfile,
        },
        tipPos,
        surfaceNormal,
        knotPos,
        mesh,
        { edgeSafeguards },
    );

    return {
        axis: cone.normal,
        lengthMm: cone.profile.lengthMm,
        diskThicknessMm: cone.diskLengthOverride ?? 0,
    };
}

export function buildLeafData(input: LeafBuildInput): LeafBuildResult {
    const { tipPos, surfaceNormal, modelId, parentKnot, hostDiameterMm, mesh } = input;
    const settings = getSettings();
    // Auto-support tier override — absent for manual placement (global band).
    const rawContactDiameterMm = input.tipContactDiameterMm ?? settings.tip.contactDiameterMm;
    const tipContactDiameterMm = hostDiameterMm > 0
        ? Math.min(rawContactDiameterMm, hostDiameterMm)
        : rawContactDiameterMm;
    const settingsCodeHex = encodeSupportSettingsHex(applySizingOverridesToSettings(settings, {
        tipContactDiameterMm: input.tipContactDiameterMm !== undefined ? tipContactDiameterMm : undefined,
        tipBodyDiameterMm: input.hostDiameterMm,
        tipLengthMm: input.tipLengthMm,
        tipPenetrationMm: input.tipPenetrationMm,
    }));

    const baseProfile: SupportTipProfile = {
        type: 'disk',
        contactDiameterMm: tipContactDiameterMm,
        bodyDiameterMm: hostDiameterMm,
        lengthMm: input.tipLengthMm ?? settings.tip.lengthMm,
        penetrationMm: input.tipPenetrationMm ?? settings.tip.penetrationMm,
        diskThicknessMm: 0.1,
        maxStandoffMm: 1.5,
        standoffAngleThreshold: Math.PI / 4,
    };

    // Manual placement (no auto tier contact) gets the Pen-A1 safeguards;
    // auto placement applies its own per-run edgeSafeguards setting.
    const edgeSafeguards = Boolean(mesh && input.tipContactDiameterMm === undefined);
    const { axis, lengthMm } = computeLeafConeAxisAndLength(
        tipPos,
        surfaceNormal,
        parentKnot.pos,
        baseProfile,
        mesh,
        edgeSafeguards,
    );

    const profile: SupportTipProfile = {
        ...baseProfile,
        lengthMm,
        bodyDiameterMm: hostDiameterMm,
    };

    const contactCone: ContactCone = {
        ...recomputeContactConeForMovedDisk(
            {
                id: 'leaf-cone',
                pos: tipPos,
                normal: axis,
                surfaceNormal,
                profile,
                ...(input.capAnchor ? { capAnchor: input.capAnchor } : {}),
            },
            tipPos,
            surfaceNormal,
            parentKnot.pos,
            mesh,
            { edgeSafeguards },
        ),
        id: uuidv4(),
        ...(input.capAnchor ? { capAnchor: input.capAnchor } : {}),
    };

    const leafId = uuidv4();
    const leaf: Leaf = {
        id: leafId,
        typeId: 'leaf',
        modelId,
        settingsCodeHex,
        parentKnotId: parentKnot.id,
        contactCone,
    };

    const supportData: SupportData = {
        id: leafId,
        segments: [],
        knot: parentKnot,
        contactCone,
    };

    return { leaf, supportData };
}
