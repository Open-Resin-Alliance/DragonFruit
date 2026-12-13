import type { Stump, Joint, Vec3 } from '../../types';
import type { ContactCone, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
import type { SupportData } from '../../rendering/SupportBuilder';
import type * as THREE from 'three';
// Direct, not through the barrel: the barrel re-exports renderers and their
// React hooks, which a server route cannot import.
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import { recomputeContactConeForMovedDisk } from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { getSettings } from '../../Settings/state';
import type { SupportSettings } from '../../Settings/types';
import { inlineRootId } from '../../supportTypeRegistry';
import { clampConeAxisDeviationFromSurfaceNormal, resolveConeAxisPolicy } from '../../PlacementLogic/ConeAxisPolicy';
import { encodeSupportSettingsHex } from '../../Settings/supportSettingsCodec';
import { applySizingOverridesToSettings, type SizeOverrides } from '../../autoSupport/parameterSizing';
import { v4 as uuidv4 } from 'uuid';
import { getRaftSettingsForModel } from '../../Rafts/Crenelated/RaftState';

const STUMP_ROOT_BASE_DIAMETER_MM = 2.0;
const STUMP_ROOT_TOP_DIAMETER_MM = 1.5;
const STUMP_ROOT_HEIGHT_MM = 1.0;
const STUMP_JOINT_DIAMETER_MM = 1.5;

export interface StumpBuildInput {
    tipPos: Vec3;
    tipNormal: Vec3;
    modelId: string;
    mesh?: THREE.Mesh;
    overrides?: SizeOverrides;
    coneAxisOverride?: Vec3;
    targetSocketXY?: { x: number; y: number };
    /** Optional per-call settings snapshot (defaults to global `getSettings()`). */
    settings?: SupportSettings;
}

export interface StumpBuildResult {
    stump: Stump;
    supportData: SupportData;
}

export function buildStumpData(input: StumpBuildInput): StumpBuildResult {
    const { tipPos, tipNormal, modelId, mesh, overrides, coneAxisOverride, targetSocketXY } = input;

    const baseSettings = input.settings ?? getSettings();
    const effectiveSettings = overrides
        ? applySizingOverridesToSettings(baseSettings, overrides)
        : baseSettings;
    const settingsCodeHex = encodeSupportSettingsHex(effectiveSettings);
    const coneAngleMode = effectiveSettings.tip.coneAngleMode ?? 'normal';
    const adaptiveConeAngleOffsetDeg = effectiveSettings.tip.adaptiveConeAngleOffsetDeg ?? 30;

    const raft = getRaftSettingsForModel(modelId);
    const raftThickness = raft.thickness ?? 0;
    const ANCHOR_DISK_HEIGHT_MM = 0.1;

    // Tiered sizing when auto-support overrides are provided; explicit preset sizing when
    // full `input.settings` is provided without overrides; preserve legacy manual defaults otherwise.
    let jointDiameter = STUMP_JOINT_DIAMETER_MM;
    let coneBodyDiameter = STUMP_JOINT_DIAMETER_MM - 0.1;
    let rootTopDiameter = STUMP_ROOT_TOP_DIAMETER_MM;
    let rootBaseDiameter = STUMP_ROOT_BASE_DIAMETER_MM;
    let effectiveDiskHeight = ANCHOR_DISK_HEIGHT_MM;
    let effectiveRootHeight = raft.bottomMode !== 'off' && raftThickness > 0
        ? Math.max(STUMP_ROOT_HEIGHT_MM, raftThickness + 0.5)
        : STUMP_ROOT_HEIGHT_MM;

    if (input.settings !== undefined && overrides === undefined) {
        const dContact = input.settings.tip.contactDiameterMm;
        const dBody = input.settings.tip.bodyDiameterMm;
        const dShaft = input.settings.shaft.diameterMm;
        jointDiameter = dShaft + 0.1;
        coneBodyDiameter = Math.max(dContact, dBody);
        rootTopDiameter = jointDiameter;
        rootBaseDiameter = input.settings.roots.diameterMm;
        effectiveDiskHeight = input.settings.roots.diskHeightMm;
        const baseConeHeight = input.settings.roots.coneHeightMm;
        effectiveRootHeight = raft.bottomMode !== 'off' && raftThickness > 0
            ? Math.max(baseConeHeight, raftThickness + 0.5)
            : baseConeHeight;
    } else if (overrides !== undefined) {
        const dShaft = overrides.shaftDiameterMm ?? effectiveSettings.shaft.diameterMm;
        const dContact = overrides.tipContactDiameterMm ?? effectiveSettings.tip.contactDiameterMm;
        const dRoots = overrides.rootsDiameterMm ?? effectiveSettings.roots.diameterMm;
        jointDiameter = Math.min(1.5, Math.max(0.9, dShaft + 0.1));
        coneBodyDiameter = Math.min(1.4, Math.max(dContact, jointDiameter - 0.1));
        rootTopDiameter = jointDiameter;
        rootBaseDiameter = Math.min(2.0, Math.max(1.4, Math.max(rootTopDiameter + 0.3, 0.85 * dRoots)));
    }
    const verticalOffset = 0;

    // Sphere center Z = verticalOffset + effectiveDiskHeight + coneHeight
    // (sphere center is at top of cone, not offset by radius)
    const targetSocketZ = verticalOffset + effectiveDiskHeight + effectiveRootHeight;

    const { coneAxis } = resolveConeAxisPolicy({
        surfaceNormal: tipNormal,
        coneAngleMode,
        adaptiveConeAngleOffsetDeg,
    });

    let effectiveConeAxis = coneAxis ?? tipNormal;
    if (targetSocketXY && tipPos.z > targetSocketZ + 1e-4) {
        const dx = targetSocketXY.x - tipPos.x;
        const dy = targetSocketXY.y - tipPos.y;
        const dz = targetSocketZ - tipPos.z;
        const len = Math.hypot(dx, dy, dz);
        if (len > 1e-6) {
            effectiveConeAxis = clampConeAxisDeviationFromSurfaceNormal(
                tipNormal,
                { x: dx / len, y: dy / len, z: dz / len },
                30,
            );
        }
    } else if (coneAxisOverride) {
        effectiveConeAxis = clampConeAxisDeviationFromSurfaceNormal(tipNormal, coneAxisOverride, 30);
    }

    const tipProfile: SupportTipProfile = {
        type: 'disk',
        contactDiameterMm: effectiveSettings.tip.contactDiameterMm,
        bodyDiameterMm: coneBodyDiameter,
        lengthMm: effectiveSettings.tip.lengthMm,
        penetrationMm: effectiveSettings.tip.penetrationMm,
        diskThicknessMm: 0.1,
        maxStandoffMm: 1.5,
        standoffAngleThreshold: Math.PI / 4,
    };

    const dzPerUnit = effectiveConeAxis.z;
    const coneLength = Math.abs(dzPerUnit) > 1e-6
        ? (targetSocketZ - tipPos.z) / dzPerUnit
        : tipProfile.lengthMm; // fallback if cone axis is nearly horizontal

    // Use the stretched length (but never shorter than the default) — and never
    // so long that the socket overshoots BELOW the root joint: on a downward
    // cone axis extra length sinks the socket, leaving the joint ball stranded
    // above the cone (or the shaft plunging below the root).
    let effectiveConeLength = Math.max(coneLength, tipProfile.lengthMm);
    if (dzPerUnit < -1e-6) {
        const maxConeLength = (tipPos.z - targetSocketZ) / -dzPerUnit;
        if (maxConeLength > 0) {
            effectiveConeLength = Math.min(effectiveConeLength, maxConeLength);
        }
    }

    const guessedSocketPos: Vec3 = {
        x: tipPos.x + effectiveConeAxis.x * effectiveConeLength,
        y: tipPos.y + effectiveConeAxis.y * effectiveConeLength,
        z: tipPos.z + effectiveConeAxis.z * effectiveConeLength,
    };
    const authoredCone = recomputeContactConeForMovedDisk(
        {
            id: 'preview-stump-cone',
            pos: tipPos,
            normal: effectiveConeAxis,
            surfaceNormal: tipNormal,
            profile: {
                ...tipProfile,
                lengthMm: effectiveConeLength,
                bodyDiameterMm: coneBodyDiameter,
            },
        },
        tipPos,
        tipNormal,
        guessedSocketPos,
        mesh,
        // Manual placement (no auto tier overrides) gets the Pen-A1 safeguards.
        { edgeSafeguards: Boolean(mesh && !overrides) },
    );
    const socketPos = getFinalSocketPosition(authoredCone);

    // Root and joint are positioned at the computed cone socket (clamped above root top)
    const rootPos: Vec3 = { x: socketPos.x, y: socketPos.y, z: 0 };
    const jointPos: Vec3 = { x: socketPos.x, y: socketPos.y, z: Math.max(targetSocketZ, socketPos.z) };
    const joint: Joint = {
        id: uuidv4(),
        pos: jointPos,
        diameter: jointDiameter,
    };

    const contactCone: ContactCone = {
        ...authoredCone,
        id: uuidv4(),
        socketJointId: joint.id,
    };

    const stumpId = uuidv4();
    const stump: Stump = {
        id: stumpId,
        modelId,
        settingsCodeHex,
        rootPos,
        rootBaseDiameter,
        rootTopDiameter,
        rootHeight: effectiveRootHeight,
        joint,
        segments: [],
        contactCone,
    };

    const supportData: SupportData = {
        id: stumpId,
        // Synthetic Roots entity so the generic SupportBuilder preview renders
        // the root cone exactly like StumpRenderer does for placed stumps.
        roots: {
            id: inlineRootId(stumpId),
            modelId,
            transform: { pos: rootPos, rot: { x: 0, y: 0, z: 0, w: 1 } },
            diameter: rootBaseDiameter,
            diskHeight: effectiveDiskHeight,
            coneHeight: effectiveRootHeight,
        },
        segments: [],
        contactCone,
    };

    return { stump, supportData };
}
