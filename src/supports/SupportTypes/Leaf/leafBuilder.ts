import * as THREE from 'three';
import type { Leaf, Knot, Vec3 } from '../../types';
import type { ContactCone, LeafCapAnchor, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
// Direct, not through the barrel: the barrel re-exports renderers and their
// React hooks, which a server route cannot import.
import { recomputeContactConeForMovedDisk } from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import type { SupportData } from '../../rendering/SupportBuilder';
import { getSettings } from '../../Settings/state';
import type { SupportSettings } from '../../Settings/types';
import { applySizingOverridesToSettings } from '../../autoSupport/parameterSizing';
import { encodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import { v4 as uuidv4 } from 'uuid';
import { buildNativeLeaf } from '../../autoSupport/nativePlacementSession';
import { orbitLeafCapAnchorTowardKnot } from '../../PlacementLogic/PlacementNormalSynthesis';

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
    /** Orbit the supplied cap anchor's normal toward the parent knot before building. */
    orbitCapAnchorTowardParentKnot?: boolean;
    /** Optional caller-supplied settings snapshot / pre-encoded hex to avoid
     *  re-encoding identical band settings on every leaf candidate. */
    settings?: SupportSettings;
    settingsCodeHex?: string;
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


export function buildLeafData(input: LeafBuildInput): LeafBuildResult {
    const { tipPos, surfaceNormal, modelId, parentKnot, hostDiameterMm, mesh } = input;
    const settings = input.settings ?? getSettings();
    const orbitRequested = Boolean(input.orbitCapAnchorTowardParentKnot && input.capAnchor);
    const resolvedSurfaceNormal = orbitRequested && input.capAnchor
        ? orbitLeafCapAnchorTowardKnot(tipPos, parentKnot.pos, input.capAnchor)
        : surfaceNormal;
    // Auto-support tier override — absent for manual placement (global band).
    const rawContactDiameterMm = input.tipContactDiameterMm ?? settings.tip.contactDiameterMm;
    const tipContactDiameterMm = hostDiameterMm > 0
        ? Math.min(rawContactDiameterMm, hostDiameterMm)
        : rawContactDiameterMm;
    const settingsCodeHex = input.settingsCodeHex
        ?? encodeSupportSettingsHex(applySizingOverridesToSettings(settings, {
            tipContactDiameterMm: input.tipContactDiameterMm !== undefined ? tipContactDiameterMm : undefined,
            tipBodyDiameterMm: input.hostDiameterMm,
            tipLengthMm: input.tipLengthMm,
            tipPenetrationMm: input.tipPenetrationMm,
        }));

    if (mesh) {
        const nativeLeaf = buildNativeLeaf(mesh, {
            modelId,
            tipPos,
            surfaceNormal,
            parentKnot: { id: parentKnot.id, pos: parentKnot.pos },
            hostDiameterMm,
            settingsTipContactDiameterMm: settings.tip.contactDiameterMm,
            settingsTipLengthMm: settings.tip.lengthMm,
            settingsTipPenetrationMm: settings.tip.penetrationMm,
            ...(input.tipContactDiameterMm !== undefined
                ? { tipContactDiameterMm: input.tipContactDiameterMm }
                : {}),
            ...(input.tipLengthMm !== undefined ? { tipLengthMm: input.tipLengthMm } : {}),
            ...(input.tipPenetrationMm !== undefined
                ? { tipPenetrationMm: input.tipPenetrationMm }
                : {}),
            ...(input.capAnchor ? { capAnchor: input.capAnchor } : {}),
            ...(orbitRequested ? { orbitCapAnchorTowardParentKnot: true } : {}),
        });
        if (nativeLeaf) {
            const leafRecord = { ...nativeLeaf, settingsCodeHex } as Record<string, unknown>;
            delete leafRecord.generatedBy;
            const leaf = leafRecord as unknown as Leaf;
            const supportData: SupportData = {
                id: leaf.id,
                segments: [],
                knot: parentKnot,
                contactCone: leaf.contactCone,
            };
            return { leaf, supportData };
        }
    }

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
    const contactCone: ContactCone = {
        ...recomputeContactConeForMovedDisk(
            {
                id: 'leaf-cone',
                pos: tipPos,
                normal: resolvedSurfaceNormal,
                surfaceNormal: resolvedSurfaceNormal,
                profile: baseProfile,
                ...(input.capAnchor ? { capAnchor: input.capAnchor } : {}),
            },
            tipPos,
            resolvedSurfaceNormal,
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
