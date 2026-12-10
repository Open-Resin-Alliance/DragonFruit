import type { Stump, Joint, Segment, Vec3 } from '../../types';
import type { ContactCone, SupportTipProfile } from '../../SupportPrimitives/ContactCone/types';
import type { SupportData } from '../../rendering/SupportBuilder';
import type * as THREE from 'three';
// Direct, not through the barrel: the barrel re-exports renderers and their
// React hooks, which a server route cannot import.
import { getFinalSocketPosition } from '../../SupportPrimitives/ContactCone/contactConeUtils';
import { recomputeContactConeForMovedDisk } from '../../SupportPrimitives/ContactDisk/ContactDiskInteraction';
import { getSettings } from '../../Settings/state';
import { JOINT_DIAMETER_OFFSET_MM } from '../../constants';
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
}

export interface StumpBuildResult {
    stump: Stump;
    supportData: SupportData;
}

export function buildStumpData(input: StumpBuildInput): StumpBuildResult {
    const { tipPos, tipNormal, modelId, mesh, overrides, coneAxisOverride, targetSocketXY } = input;

    const baseSettings = getSettings();
    const effectiveSettings = overrides
        ? applySizingOverridesToSettings(baseSettings, overrides)
        : baseSettings;
    const settingsCodeHex = encodeSupportSettingsHex(effectiveSettings);
    const coneAngleMode = effectiveSettings.tip.coneAngleMode ?? 'normal';
    const adaptiveConeAngleOffsetDeg = effectiveSettings.tip.adaptiveConeAngleOffsetDeg ?? 30;

    //Tiered sizing when auto-support overrides are provided; preserve legacy manual defaults otherwise.
    let jointDiameter = STUMP_JOINT_DIAMETER_MM;
    let shaftDiameter = STUMP_ROOT_TOP_DIAMETER_MM;
    let coneBodyDiameter = STUMP_JOINT_DIAMETER_MM - 0.1;
    let rootTopDiameter = STUMP_ROOT_TOP_DIAMETER_MM;
    let rootBaseDiameter = STUMP_ROOT_BASE_DIAMETER_MM;
    if (overrides !== undefined) {
        const dShaft = overrides.shaftDiameterMm ?? effectiveSettings.shaft.diameterMm;
        const dContact = overrides.tipContactDiameterMm ?? effectiveSettings.tip.contactDiameterMm;
        const dRoots = overrides.rootsDiameterMm ?? effectiveSettings.roots.diameterMm;
        shaftDiameter = Math.min(1.4, Math.max(0.75, dShaft));
        jointDiameter = Math.min(1.5, Math.max(0.9, shaftDiameter + JOINT_DIAMETER_OFFSET_MM));
        coneBodyDiameter = Math.max(
            dContact,
            Math.min(1.4, shaftDiameter, jointDiameter - JOINT_DIAMETER_OFFSET_MM),
        );
        if (coneBodyDiameter > shaftDiameter) {
            shaftDiameter = coneBodyDiameter;
        }
        if (jointDiameter < shaftDiameter + JOINT_DIAMETER_OFFSET_MM) {
            jointDiameter = shaftDiameter + JOINT_DIAMETER_OFFSET_MM;
        }
        rootTopDiameter = jointDiameter;
        rootBaseDiameter = Math.max(
            rootTopDiameter,
            Math.min(2.0, Math.max(1.4, Math.max(rootTopDiameter + 0.3, 0.85 * dRoots))),
        );
    }

    const raft = getRaftSettingsForModel(modelId);
    const raftThickness = raft.thickness ?? 0;
    const ANCHOR_DISK_HEIGHT_MM = 0.1;
    const effectiveDiskHeight = ANCHOR_DISK_HEIGHT_MM;
    const nominalRootHeight = raft.bottomMode !== 'off' && raftThickness > 0
        ? Math.max(STUMP_ROOT_HEIGHT_MM, raftThickness + 0.5)
        : STUMP_ROOT_HEIGHT_MM;
    let effectiveRootHeight = nominalRootHeight;
    if (overrides !== undefined && tipPos.z > 0.15) {
        const minHeadroom = Math.max(0.30, jointDiameter * 0.5 + 0.10);
        if (
            (raft.bottomMode !== 'off' && raftThickness > 0 && tipPos.z < effectiveDiskHeight + nominalRootHeight + 0.35)
            || tipPos.z <= 1.45
        ) {
            effectiveRootHeight = Math.max(
                0.20,
                Math.min(nominalRootHeight, tipPos.z - effectiveDiskHeight - minHeadroom),
            );
        }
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

    const headroomAboveRootMm = tipPos.z - targetSocketZ;
    const useShortVerticalTrunk = overrides !== undefined && headroomAboveRootMm >= 1.15;

    if (useShortVerticalTrunk) {
        const compressedConeLen = Math.min(
            tipProfile.lengthMm,
            Math.max(0.65, Math.min(1.15, headroomAboveRootMm * 0.38)),
        );
        let shortConeAxis = effectiveConeAxis;
        let shortConeLen = compressedConeLen;
        if (targetSocketXY) {
            const estTopZ = Math.max(targetSocketZ + 0.25, tipPos.z - compressedConeLen);
            const dx = targetSocketXY.x - tipPos.x;
            const dy = targetSocketXY.y - tipPos.y;
            const dz = estTopZ - tipPos.z;
            const len = Math.hypot(dx, dy, dz);
            if (len > 1e-6) {
                shortConeAxis = clampConeAxisDeviationFromSurfaceNormal(
                    tipNormal,
                    { x: dx / len, y: dy / len, z: dz / len },
                    30,
                );
                shortConeLen = len;
            }
        } else if (coneAxisOverride) {
            shortConeAxis = clampConeAxisDeviationFromSurfaceNormal(tipNormal, coneAxisOverride, 30);
        } else {
            let downAxis = clampConeAxisDeviationFromSurfaceNormal(
                tipNormal,
                { x: 0, y: 0, z: -1 },
                30,
            );
            if (tipNormal.z <= -0.75) {
                const capRad = (15 * Math.PI) / 180;
                const capNz = -Math.cos(capRad);
                if (downAxis.z > capNz) {
                    const hLen = Math.hypot(downAxis.x, downAxis.y);
                    const hScale = hLen > 1e-6 ? Math.sin(capRad) / hLen : 0;
                    downAxis = { x: downAxis.x * hScale, y: downAxis.y * hScale, z: capNz };
                }
            }
            shortConeAxis = downAxis;
        }
        if (shortConeAxis.z < -1e-6) {
            const maxShortConeLen = (tipPos.z - (targetSocketZ + 0.20)) / -shortConeAxis.z;
            if (maxShortConeLen > 0) {
                shortConeLen = Math.min(shortConeLen, maxShortConeLen);
            }
        }

        const guessedShortSocket: Vec3 = {
            x: tipPos.x + shortConeAxis.x * shortConeLen,
            y: tipPos.y + shortConeAxis.y * shortConeLen,
            z: tipPos.z + shortConeAxis.z * shortConeLen,
        };
        const authoredShortCone = recomputeContactConeForMovedDisk(
            {
                id: 'preview-stump-cone',
                pos: tipPos,
                normal: shortConeAxis,
                surfaceNormal: tipNormal,
                profile: {
                    ...tipProfile,
                    lengthMm: shortConeLen,
                    bodyDiameterMm: coneBodyDiameter,
                },
            },
            tipPos,
            tipNormal,
            guessedShortSocket,
            mesh,
            { edgeSafeguards: false },
        );
        const shortSocketPos = getFinalSocketPosition(authoredShortCone);
        if (shortSocketPos.z >= targetSocketZ + 0.15) {
            const topJointPos: Vec3 = { x: shortSocketPos.x, y: shortSocketPos.y, z: shortSocketPos.z };
            const rootPos: Vec3 = { x: topJointPos.x, y: topJointPos.y, z: 0 };
            const joint: Joint = {
                id: uuidv4(),
                pos: { x: topJointPos.x, y: topJointPos.y, z: targetSocketZ },
                diameter: jointDiameter,
            };
            const topJoint: Joint = {
                id: uuidv4(),
                pos: topJointPos,
                diameter: jointDiameter,
            };
            const segment: Segment = {
                id: uuidv4(),
                diameter: shaftDiameter,
                topJoint,
            };
            const contactCone: ContactCone = {
                ...authoredShortCone,
                id: uuidv4(),
                socketJointId: topJoint.id,
            };
            const shortSettingsHex = encodeSupportSettingsHex(
                applySizingOverridesToSettings(baseSettings, {
                    ...overrides,
                    tipLengthMm: contactCone.profile.lengthMm,
                }),
            );
            const stumpId = uuidv4();
            const stump: Stump = {
                id: stumpId,
                modelId,
                settingsCodeHex: shortSettingsHex,
                rootPos,
                rootBaseDiameter,
                rootTopDiameter: shaftDiameter,
                rootHeight: effectiveRootHeight,
                joint,
                segments: [segment],
                contactCone,
            };
            const supportData: SupportData = {
                id: stumpId,
                roots: {
                    id: inlineRootId(stumpId),
                    modelId,
                    transform: { pos: rootPos, rot: { x: 0, y: 0, z: 0, w: 1 } },
                    diameter: rootBaseDiameter,
                    diskHeight: ANCHOR_DISK_HEIGHT_MM,
                    coneHeight: effectiveRootHeight,
                },
                segments: [segment],
                contactCone,
            };
            return { stump, supportData };
        }
    }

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

    // Root and joint are positioned at the computed cone socket (clamped above root top).
    // When socketPos.z sits above targetSocketZ (e.g. manual canted/short-cone low-Z tip),
    // emit a vertical bridging segment so there is no mid-air gap between root top and socket.
    const rootPos: Vec3 = { x: socketPos.x, y: socketPos.y, z: 0 };
    const needsBridgingSegment = socketPos.z > targetSocketZ + 1e-3;
    const jointPos: Vec3 = {
        x: socketPos.x,
        y: socketPos.y,
        z: needsBridgingSegment ? targetSocketZ : Math.max(targetSocketZ, socketPos.z),
    };
    const joint: Joint = {
        id: uuidv4(),
        pos: jointPos,
        diameter: jointDiameter,
    };

    let segments: Segment[] = [];
    let socketJointId = joint.id;
    if (needsBridgingSegment) {
        const topJoint: Joint = {
            id: uuidv4(),
            pos: { x: socketPos.x, y: socketPos.y, z: socketPos.z },
            diameter: jointDiameter,
        };
        segments = [{
            id: uuidv4(),
            diameter: shaftDiameter,
            topJoint,
        }];
        socketJointId = topJoint.id;
    }

    const contactCone: ContactCone = {
        ...authoredCone,
        id: uuidv4(),
        socketJointId,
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
        segments,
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
            diskHeight: ANCHOR_DISK_HEIGHT_MM,
            coneHeight: effectiveRootHeight,
        },
        rootTopDiameter,
        segments,
        contactCone,
    };

    return { stump, supportData };
}
