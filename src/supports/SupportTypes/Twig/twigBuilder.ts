import * as THREE from 'three';
import { ContactDisk, Joint, Segment, SupportOrigin, Twig, Vec3, LimitationCode } from '../../types';
import type { ContactDiskProfile } from '../../SupportPrimitives/ContactCone/types';
import { getSettings } from '../../Settings/state';
import type { SupportSettings } from '../../Settings/types';
import { twigDiskJointStandoff } from './twigJointStandoff';
import { twigJointDiameterForLocalDiameter } from './twigTaper';
import { checkShortBridgeCollision } from '../../PlacementLogic/CollisionUtils';
import { clampConeAxisDeviationFromSurfaceNormal } from '../../PlacementLogic/ConeAxisPolicy';
import { computeThinWallMaxSafePenetrationMm } from '../../PlacementLogic/PlacementNormalSynthesis';
import { v4 as uuidv4 } from 'uuid';

// Twig-local sizing: a joint at a disk-end is 10% larger than that disk's
// contact diameter. SSOT for the 10% rule lives in ./twigTaper.ts.
function twigJointDiameterForDisk(diskContactDiameter: number): number {
    return twigJointDiameterForLocalDiameter(diskContactDiameter);
}

export interface TwigBuildInput {
    modelId: string;
    aPos: Vec3;
    aNormal: Vec3;
    bPos: Vec3;
    bNormal: Vec3;
    mesh?: THREE.Mesh;
    /** Auto-support tier tip contact — absent for manual placement. */
    tipContactDiameterMm?: number;
    /** Enable Pen-A1 thin-wall penetration clamping on disk profiles. */
    edgeSafeguards?: boolean;
    /** Auto-support origin stamped onto the built Twig entity when present. */
    origin?: SupportOrigin;
    /** Optional per-call settings snapshot (defaults to global `getSettings()`). */
    settings?: SupportSettings;
}

export interface TwigBuildResult {
    twig: Twig;
    error?: LimitationCode;
}

// Pooled scratch vectors — reused across calls to avoid per-frame GC pressure.
const _aVec = new THREE.Vector3();
const _bVec = new THREE.Vector3();
const _axisA = new THREE.Vector3();
const _axisB = new THREE.Vector3();

export function buildTwig(input: TwigBuildInput): TwigBuildResult {
    const { modelId, aPos, aNormal, bPos, bNormal, mesh } = input;

    const settings = input.settings ?? getSettings();

    const diskProfile: ContactDiskProfile = {
        type: 'disk',
        diskThicknessMm: settings.tip.diskThicknessMm ?? 0.1,
        maxStandoffMm: settings.tip.maxStandoffMm ?? 1.5,
        standoffAngleThreshold: settings.tip.standoffAngleThreshold ?? Math.PI / 4,
    };

    // Twig sizing rule: both disk ends share one diameter — twigs are
    // CYLINDRICAL. Slightly smaller than the global tip contact (twigs are
    // short, low-span supports). An earlier change scaled the free (B) end
    // down with span, which accidentally rendered every twig as a cone;
    // equal ends is the intended geometry (the taper machinery in
    // twigTaper.ts still works — with equal ends it degenerates to a
    // cylinder).
    const diskAContactDiameter = (input.tipContactDiameterMm ?? settings.tip.contactDiameterMm) * 0.9;
    const diskBContactDiameter = diskAContactDiameter;

    const jointDiameterA = twigJointDiameterForDisk(diskAContactDiameter);
    const jointDiameterB = twigJointDiameterForDisk(diskBContactDiameter);

    // Legacy uniform value for slicer/proxy and any consumer that reads
    // segment.diameter. The actual visible taper is carried per-end by the
    // joints and applied by TwigRenderer.
    const shaftDiameter = diskAContactDiameter;

    _aVec.set(aPos.x, aPos.y, aPos.z);
    _bVec.set(bPos.x, bPos.y, bPos.z);

    _axisA.copy(_bVec).sub(_aVec);
    if (_axisA.lengthSq() < 0.000001) _axisA.set(0, 0, 1);
    _axisA.normalize();
    _axisB.copy(_axisA).multiplyScalar(-1);

    const clampedAxisA = clampConeAxisDeviationFromSurfaceNormal(
        aNormal,
        { x: _axisA.x, y: _axisA.y, z: _axisA.z },
    );
    _axisA.set(clampedAxisA.x, clampedAxisA.y, clampedAxisA.z);

    const clampedAxisB = clampConeAxisDeviationFromSurfaceNormal(
        bNormal,
        { x: _axisB.x, y: _axisB.y, z: _axisB.z },
    );
    _axisB.set(clampedAxisB.x, clampedAxisB.y, clampedAxisB.z);

    // Joint stand-off scales with joint diameter so a large disk-end joint
    // never punches through the model.
    const rawDiskThicknessA = twigDiskJointStandoff({
        surfaceNormal: aNormal,
        coneAxis: { x: _axisA.x, y: _axisA.y, z: _axisA.z },
        profile: diskProfile,
        jointDiameterMm: jointDiameterA,
    });
    const rawDiskThicknessB = twigDiskJointStandoff({
        surfaceNormal: bNormal,
        coneAxis: { x: _axisB.x, y: _axisB.y, z: _axisB.z },
        profile: diskProfile,
        jointDiameterMm: jointDiameterB,
    });
    const spanMm = _aVec.distanceTo(_bVec);
    const maxShortStandoff = spanMm > 1e-4 ? spanMm * 0.4 : Infinity;
    const diskThicknessA = Math.min(rawDiskThicknessA, maxShortStandoff);
    const diskThicknessB = Math.min(rawDiskThicknessB, maxShortStandoff);

    // Shaft connects to the center of the disk tip sphere at each end.
    const jointPosA: Vec3 = {
        x: aPos.x + aNormal.x * diskThicknessA,
        y: aPos.y + aNormal.y * diskThicknessA,
        z: aPos.z + aNormal.z * diskThicknessA,
    };

    const jointPosB: Vec3 = {
        x: bPos.x + bNormal.x * diskThicknessB,
        y: bPos.y + bNormal.y * diskThicknessB,
        z: bPos.z + bNormal.z * diskThicknessB,
    };

    const socketJointA: Joint = {
        id: uuidv4(),
        pos: jointPosA,
        diameter: jointDiameterA,
    };

    const socketJointB: Joint = {
        id: uuidv4(),
        pos: jointPosB,
        diameter: jointDiameterB,
    };

    const swap = aPos.z > bPos.z
        || (aPos.z === bPos.z && (aPos.y > bPos.y || (aPos.y === bPos.y && aPos.x > bPos.x)));

    const segment: Segment = {
        id: uuidv4(),
        diameter: shaftDiameter,
        bottomJoint: swap ? socketJointB : socketJointA,
        topJoint: swap ? socketJointA : socketJointB,
    };

    const runEdgeSafeguards = Boolean(mesh && (input.edgeSafeguards ?? true));
    const capA = runEdgeSafeguards
        ? computeThinWallMaxSafePenetrationMm(mesh!, aPos, aNormal)
        : undefined;
    const capB = runEdgeSafeguards
        ? computeThinWallMaxSafePenetrationMm(mesh!, bPos, bNormal)
        : undefined;

    const profileA: ContactDiskProfile = typeof capA === 'number'
        ? { ...diskProfile, maxSafePenetrationMm: capA }
        : { ...diskProfile };
    const profileB: ContactDiskProfile = typeof capB === 'number'
        ? { ...diskProfile, maxSafePenetrationMm: capB }
        : { ...diskProfile };

    const contactDiskA: ContactDisk = {
        id: uuidv4(),
        pos: aPos,
        surfaceNormal: aNormal,
        profile: profileA,
        contactDiameterMm: diskAContactDiameter,
        diskLengthOverride: diskThicknessA,
        coneAxis: { x: _axisA.x, y: _axisA.y, z: _axisA.z },
    };

    const contactDiskB: ContactDisk = {
        id: uuidv4(),
        pos: bPos,
        surfaceNormal: bNormal,
        profile: profileB,
        contactDiameterMm: diskBContactDiameter,
        diskLengthOverride: diskThicknessB,
        coneAxis: { x: _axisB.x, y: _axisB.y, z: _axisB.z },
    };

    const twigId = uuidv4();
    const twig: Twig = {
        id: twigId,
        modelId,
        ...(input.origin ? { origin: input.origin } : {}),
        segments: [segment],
        contactDiskA: swap ? contactDiskB : contactDiskA,
        contactDiskB: swap ? contactDiskA : contactDiskB,
    };

    let error: LimitationCode | undefined = undefined;
    if (mesh) {
        // Twigs test with RAYS, not the signed SDF.
        //
        // A twig exists to span a gap between two model surfaces, and the SDF
        // resolves the inside/outside sign from the nearest triangle: in a gap
        // between two facing faces the nearest one changes across the gap, so
        // the empty space reads as material (measured: the midpoint of a 1.5mm
        // gap between a header and the body reports -0.75mm, "inside"). Every
        // SDF-based gate therefore refused twigs by construction. Ray casts
        // need no sign — they find surfaces the body actually crosses — and a
        // twig's body is a cylinder whose shaft diameter already equals its
        // disk contact diameter, so one cast at that radius covers shaft and
        // disks alike. Sticks and trunks keep the SDF: they are long, and
        // their clearance question is genuinely three-dimensional.
        const twigRadius = Math.max(shaftDiameter, diskAContactDiameter) / 2;
        if (checkShortBridgeCollision(segment.bottomJoint!.pos, segment.topJoint!.pos, twigRadius, mesh).hit) {
            error = 'COLLISION_WITH_MODEL';
        }
    }

    return { twig, error };
}
