import { useShaftSegments } from '../useShaftSegments';
import { updateSupportEntity } from '../../supportTypeRegistry';
import { useContactDiskDragSession } from '../useContactDiskDragSession';
import React, { useMemo } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { ContactDisk, Twig, type Segment } from '../../types';
import { registerSupportDetailRenderer } from '../../detailRenderer/seam';
import { JointRenderer } from '../../SupportPrimitives/Joint/JointRenderer';
import { ShaftRenderer } from '../../SupportPrimitives/Shaft/ShaftRenderer';
import { InstancedShaftGroup, type InstancedShaft } from '../../SupportPrimitives/Shaft/InstancedShaftGroup';
import { BezierRenderer } from '../../Renderers/BezierRenderer';
import { ContactDiskRenderer } from '../../SupportPrimitives/ContactDisk/ContactDiskRenderer';
import { isPrimaryPointerPress, type ContactDiskDragHit } from '../../SupportPrimitives/ContactDisk/contactDiskDragController';
import { handleSupportClick } from '../../interaction/clickHandlers';
import { selectPrimitiveById } from '../../interaction/shared/selection/selectionController';
import { useHighlight } from '../../interaction/useHighlight';
import { usePartDragUpdate } from '../../interaction/partDragPreview';
import { getSnapshot, updateKnot } from '../../state';
import { getSettings } from '../../Settings/state';
import { computeThinWallMaxSafePenetrationMm } from '../../PlacementLogic/PlacementNormalSynthesis';
import { twigDiskJointStandoff } from './twigJointStandoff';
import { clearTwigDragPreview, computeTwigDragAttachmentUpdates, emitTwigDragPreview } from './twigDragPreview';

export function recomputeTwigForMovedDisk(
  sourceTwig: Twig,
  diskKey: 'contactDiskA' | 'contactDiskB',
  point: { x: number; y: number; z: number },
  surfaceNormal: { x: number; y: number; z: number },
  mesh?: THREE.Mesh,
  edgeSafeguards?: boolean,
): Twig {
  // Rule: the dragged disk's face stays glued to the model surface. Its
  // joint moves WITH the disk along the new surface normal. The other
  // disk/joint stay put. The shaft naturally re-angles between the two
  // joints. The disks' coneAxis points along the shaft.

  const normal = new THREE.Vector3(surfaceNormal.x, surfaceNormal.y, surfaceNormal.z);
  if (normal.lengthSq() < 0.000001) {
    // Fallback to existing normal if the drag hit didn't supply one.
    const fallback = diskKey === 'contactDiskA'
      ? sourceTwig.contactDiskA.surfaceNormal
      : sourceTwig.contactDiskB.surfaceNormal;
    normal.set(fallback.x, fallback.y, fallback.z);
  }
  if (normal.lengthSq() < 0.000001) normal.set(0, 0, 1);
  normal.normalize();

  const movedDisk = diskKey === 'contactDiskA' ? sourceTwig.contactDiskA : sourceTwig.contactDiskB;
  const effectiveEdgeSafeguards = edgeSafeguards ?? (getSettings().smoothContactNormals !== false);
  const cap = (mesh && effectiveEdgeSafeguards)
    ? computeThinWallMaxSafePenetrationMm(mesh, point, { x: normal.x, y: normal.y, z: normal.z })
    : undefined;
  let nextMovedProfile = movedDisk.profile;
  if (typeof cap === 'number') {
    nextMovedProfile = { ...movedDisk.profile, maxSafePenetrationMm: cap };
  } else if ((mesh || edgeSafeguards === false) && ('maxSafePenetrationMm' in movedDisk.profile)) {
    const restProfile = { ...movedDisk.profile };
    delete restProfile.maxSafePenetrationMm;
    nextMovedProfile = restProfile;
  }

  // Stand-off scales with joint diameter so a large disk-end joint stays
  // off the model. coneAxis temporarily approximated by the normal; we'll
  // set the real coneAxis below once both joint positions are known.
  const firstSegInput = sourceTwig.segments[0];
  const lastSegInput = sourceTwig.segments[sourceTwig.segments.length - 1];
  const movedJointDiameter = (diskKey === 'contactDiskA'
    ? firstSegInput?.bottomJoint?.diameter
    : lastSegInput?.topJoint?.diameter
  ) ?? movedDisk.contactDiameterMm;
  const thickness = twigDiskJointStandoff({
    surfaceNormal: { x: normal.x, y: normal.y, z: normal.z },
    coneAxis: { x: normal.x, y: normal.y, z: normal.z },
    profile: nextMovedProfile,
    jointDiameterMm: movedJointDiameter,
  });

  const newJointPos = {
    x: point.x + normal.x * thickness,
    y: point.y + normal.y * thickness,
    z: point.z + normal.z * thickness,
  };

  // Build updated segments: move the disk-end joint to newJointPos; leave
  // mid-shaft joints and the other disk's joint untouched.
  const firstSegmentIndex = 0;
  const lastSegmentIndex = sourceTwig.segments.length - 1;
  const nextSegments = sourceTwig.segments.map((seg, idx) => {
    if (diskKey === 'contactDiskA' && idx === firstSegmentIndex && seg.bottomJoint) {
      return { ...seg, bottomJoint: { ...seg.bottomJoint, pos: newJointPos } };
    }
    if (diskKey === 'contactDiskB' && idx === lastSegmentIndex && seg.topJoint) {
      return { ...seg, topJoint: { ...seg.topJoint, pos: newJointPos } };
    }
    return seg;
  });

  // Resolve the two end-joint positions after the move so we can set
  // coneAxis on both disks (shaft direction).
  const firstSeg = nextSegments[firstSegmentIndex];
  const lastSeg = nextSegments[lastSegmentIndex];
  const jointAPos = firstSeg?.bottomJoint?.pos ?? newJointPos;
  const jointBPos = lastSeg?.topJoint?.pos ?? newJointPos;

  const shaftAxis = new THREE.Vector3(
    jointBPos.x - jointAPos.x,
    jointBPos.y - jointAPos.y,
    jointBPos.z - jointAPos.z,
  );
  if (shaftAxis.lengthSq() < 0.000001) shaftAxis.copy(normal);
  shaftAxis.normalize();

  const nextDiskA: ContactDisk = diskKey === 'contactDiskA'
    ? {
        ...sourceTwig.contactDiskA,
        pos: { x: point.x, y: point.y, z: point.z },
        surfaceNormal: { x: normal.x, y: normal.y, z: normal.z },
        coneAxis: { x: shaftAxis.x, y: shaftAxis.y, z: shaftAxis.z },
        profile: nextMovedProfile,
        diskLengthOverride: thickness,
      }
    : {
        ...sourceTwig.contactDiskA,
        coneAxis: { x: shaftAxis.x, y: shaftAxis.y, z: shaftAxis.z },
      };

  const nextDiskB: ContactDisk = diskKey === 'contactDiskB'
    ? {
        ...sourceTwig.contactDiskB,
        pos: { x: point.x, y: point.y, z: point.z },
        surfaceNormal: { x: normal.x, y: normal.y, z: normal.z },
        coneAxis: { x: -shaftAxis.x, y: -shaftAxis.y, z: -shaftAxis.z },
        profile: nextMovedProfile,
        diskLengthOverride: thickness,
      }
    : {
        ...sourceTwig.contactDiskB,
        coneAxis: { x: -shaftAxis.x, y: -shaftAxis.y, z: -shaftAxis.z },
      };

  return {
    ...sourceTwig,
    contactDiskA: nextDiskA,
    contactDiskB: nextDiskB,
    segments: nextSegments,
  };
}

interface TwigRendererProps {
  twig: Twig;
  isSelected?: boolean;
  selectedId?: string | null;
  dimNonSelected?: boolean;
  isHovered?: boolean;
  suppressHover?: boolean;
  isInteractable?: boolean;
  deferStraightShaftsToSceneBatch?: boolean;
  deferInteractionToSceneBatch?: boolean;
  /**
   * Whether the scene's batched shaft pass draws this twig's unselected shafts.
   * With it, a tapered segment's pick shell must not mount: the batch's own pick
   * index answers for the rod, and a second shell would make one click fire twice.
   */
  isBatchable?: boolean;
  baseColor?: string;
  hoverColor?: string;
  selectedColor?: string;
}

export const TwigRenderer = React.memo(function TwigRenderer({
  twig: baseTwig,
  isSelected,
  selectedId,
  dimNonSelected,
  isHovered: propHovered,
  suppressHover,
  isInteractable = true,
  deferStraightShaftsToSceneBatch = false,
  deferInteractionToSceneBatch = false,
  isBatchable = false,
  baseColor = '#ff8800',
  hoverColor,
  selectedColor = '#80fffd',
}: TwigRendererProps) {
  const { camera, scene, gl } = useThree();
  const highDetailPrimitiveSegments = 24;
  const lowDetailPrimitiveSegments = 8;
  const useLowDetailPrimitives = !isSelected && !propHovered;

  // The entity names its own type; the store stamps it on every write.
  const typeId = baseTwig.typeId ?? 'twig';
  const previewTwig = usePartDragUpdate<Twig>(typeId, baseTwig.id);
  const twig = previewTwig ?? baseTwig;


  const { pickRef, visuals, isPickingHovered } = useHighlight({
    id: twig.id,
    category: 'support',
    enabled: !!isInteractable && !suppressHover && !deferInteractionToSceneBatch && !isSelected,
    isSelected,
    suppressHover,
    externalHover: propHovered,
    baseColor: dimNonSelected && !isSelected ? '#666666' : baseColor,
    selectedColor,
    hoverColor,
  });

  const handleClick = (e: unknown) => {
    if (!isPickingHovered) return;
    handleSupportClick(e, twig.id, !!isInteractable);
  };

  const activeDiskRef = React.useRef<'contactDiskA' | 'contactDiskB' | null>(null);

  /** Attached knots and the leaves on them, for a twig's new geometry. */
  const attachmentUpdatesFor = React.useCallback((nextTwig: Twig) => {
    const snap = getSnapshot();
    const segmentIdSet = new Set<string>(nextTwig.segments.map((seg: Segment) => seg.id));
    const attachedKnots = Object.values(snap.knots).filter((k) => segmentIdSet.has(k.parentShaftId));
    const leavesByParentKnotId = new Map<string, typeof snap.leaves[string][]>();
    for (const leaf of Object.values(snap.leaves)) {
      const list = leavesByParentKnotId.get(leaf.parentKnotId);
      if (list) list.push(leaf);
      else leavesByParentKnotId.set(leaf.parentKnotId, [leaf]);
    }
    return computeTwigDragAttachmentUpdates(nextTwig, attachedKnots, leavesByParentKnotId);
  }, []);

  const tipDrag = useContactDiskDragSession<Twig>(typeId, {
    onHit: ({ point, surfaceNormal, mesh }: ContactDiskDragHit) => {
      const diskKey = activeDiskRef.current;
      const latestTwig = diskKey ? getSnapshot().twigs[twig.id] : null;
      if (!diskKey || !latestTwig) return null;

      const nextTwig = recomputeTwigForMovedDisk(latestTwig, diskKey, point, surfaceNormal, mesh);
      const { knotsById, leavesById } = attachmentUpdatesFor(nextTwig);
      // Broadcast so SupportRenderer moves the attached knots and leaves too.
      emitTwigDragPreview({ twigId: nextTwig.id, twig: nextTwig, knotsById, leavesById });
      return nextTwig;
    },
    onCommit: (nextTwig) => {
      updateSupportEntity('twig', nextTwig);
      const { knotsById, leavesById } = attachmentUpdatesFor(nextTwig);
      for (const knot of Object.values(knotsById)) updateKnot(knot);
      for (const leaf of Object.values(leavesById)) updateSupportEntity(leaf);
    },
    onSettled: () => clearTwigDragPreview(),
  });
  const { start: startTipDrag, stop: stopTipDrag } = tipDrag;

  const startDiskDrag = React.useCallback((diskKey: 'contactDiskA' | 'contactDiskB', initialEvent?: any) => {
    if (!isSelected) return;

    const disk = diskKey === 'contactDiskA' ? twig.contactDiskA : twig.contactDiskB;
    activeDiskRef.current = diskKey;
    startTipDrag({
      event: initialEvent, camera, domElement: gl.domElement, scene,
      modelId: twig.modelId,
      placementSurface: disk.placementSurface,
      contactRadiusMm: (disk.profile.contactDiameterMm ?? disk.contactDiameterMm) * 0.5,
    });
  }, [camera, gl.domElement, isSelected, scene, startTipDrag, twig.contactDiskA, twig.contactDiskB, twig.id, twig.modelId]);

  const handleContactDiskHudPointerDownA = React.useCallback((e: any) => {
    if (!isSelected) return;
    if (!isPrimaryPointerPress(e)) return;
    startDiskDrag('contactDiskA', e);
  }, [isSelected, startDiskDrag]);

  const handleContactDiskHudPointerDownB = React.useCallback((e: any) => {
    if (!isSelected) return;
    if (!isPrimaryPointerPress(e)) return;
    startDiskDrag('contactDiskB', e);
  }, [isSelected, startDiskDrag]);

  const handleContactDiskHudPointerUp = React.useCallback(() => {
    stopTipDrag();
  }, [stopTipDrag]);

  const effectiveTwig = tipDrag.preview ?? twig;

  const shafts: React.ReactNode[] = [];
  const batchedStraightShafts: InstancedShaft[] = [];
  // Invisible pick-only cylinders for tapered shafts when the twig is not
  // selected. Inside pickRef so clicks register as twig hits; not visible.
  const taperedPickShafts: Array<{
    id: string;
    start: THREE.Vector3;
    end: THREE.Vector3;
    radiusStart: number;
    radiusEnd: number;
  }> = [];
  // Invisible pick-only tube shells for bezier segments when the twig is
  // not selected. BezierRenderer's own pick mesh is gated on isParentSelected
  // / Alt held, so without these the bezier segments are unpickable in the
  // normal "click to select" / "hover to highlight" flow. Inside pickRef.
  const bezierPickShafts: Array<{
    id: string;
    start: { x: number; y: number; z: number };
    end: { x: number; y: number; z: number };
    control1: { x: number; y: number; z: number };
    control2: { x: number; y: number; z: number };
    resolution: number;
    radiusStart: number;
    radiusEnd: number;
  }> = [];

  const joints = useMemo(() => {
    const map = new Map<string, { id: string; pos: { x: number; y: number; z: number }; diameter: number }>();
    for (const seg of effectiveTwig.segments) {
      if (seg.bottomJoint) map.set(seg.bottomJoint.id, seg.bottomJoint);
      if (seg.topJoint) map.set(seg.topJoint.id, seg.topJoint);
    }
    return Array.from(map.values());
  }, [effectiveTwig.segments]);

  const isDiskASelected = selectedId === effectiveTwig.contactDiskA.id;
  const isDiskBSelected = selectedId === effectiveTwig.contactDiskB.id;

  const twigShaftSegments = useShaftSegments(effectiveTwig, {});

  twigShaftSegments.forEach(({ segment: seg, start: startPosVec, end: endPosVec, startVec: startPoint, endVec: endPoint, ...taper }) => {
    // Twig declares a taper on every segment, so these are always present.
    const diameterStart = taper.diameterStart ?? effectiveTwig.contactDiskA.contactDiameterMm;
    const diameterEnd = taper.diameterEnd ?? effectiveTwig.contactDiskB.contactDiameterMm;

    const isSegSelected = selectedId === seg.id;

    const canBatchShaft = !isSelected && !deferStraightShaftsToSceneBatch && seg.type !== 'bezier' && Math.abs(diameterStart - diameterEnd) < 1e-6;

    // Tapered + unselected: ShaftRenderer omits its pick mesh, so add an
    // invisible pick-only cylinder inside pickRef matching the visible rod --
    // unless the scene's shaft batch owns the rod, which picks it from its own
    // index at the same diameter.
    if (
      !canBatchShaft
      && !isBatchable
      && !isSelected
      && seg.type !== 'bezier'
      && Math.abs(diameterStart - diameterEnd) >= 1e-6
    ) {
      taperedPickShafts.push({
        id: seg.id,
        start: startPoint.clone(),
        end: endPoint.clone(),
        radiusStart: diameterStart / 2,
        radiusEnd: diameterEnd / 2,
      });
    }

    // Bezier + unselected: BezierRenderer's pick mesh is gated on the parent
    // being selected (or Alt held during brace placement). Without an always-
    // on pick shell, an unselected bezier twig can't be hovered, selected,
    // or used as a brace placement target. Mirror the tapered straight path.
    if (seg.type === 'bezier' && !isSelected) {
      bezierPickShafts.push({
        id: seg.id,
        start: startPosVec,
        end: endPosVec,
        control1: seg.controlPoint1,
        control2: seg.controlPoint2,
        resolution: seg.resolution,
        radiusStart: diameterStart / 2,
        radiusEnd: diameterEnd / 2,
      });
    }

    if (canBatchShaft) {
      batchedStraightShafts.push({
        id: seg.id,
        start: startPosVec,
        end: endPosVec,
        diameter: seg.diameter,
      });
    } else if (seg.type === 'bezier') {
      const bezierColor = isSelected ? '#ff00ff' : visuals.color;
      shafts.push(
        <BezierRenderer
          key={`shaft-${seg.id}`}
          id={seg.id}
          start={startPosVec}
          end={endPosVec}
          control1={seg.controlPoint1}
          control2={seg.controlPoint2}
          diameter={Math.max(diameterStart, diameterEnd)}
          diameterStart={diameterStart}
          diameterEnd={diameterEnd}
          resolution={seg.resolution}
          color={bezierColor}
          emissive={visuals.emissive}
          emissiveIntensity={visuals.emissiveIntensity}
          selectedColor={visuals.selectedColor}
          isParentSelected={isSelected}
          isInteractable={isInteractable}
          isSelected={isSegSelected}
          onClick={() => selectPrimitiveById(seg.id)}
        />
      );
    } else if (!deferStraightShaftsToSceneBatch || isSelected) {
      shafts.push(
        <ShaftRenderer
          key={`shaft-${seg.id}`}
          id={seg.id}
          start={startPosVec}
          end={endPosVec}
          diameter={seg.diameter}
          diameterStart={diameterStart}
          diameterEnd={diameterEnd}
          color={visuals.color}
          emissive={visuals.emissive}
          emissiveIntensity={visuals.emissiveIntensity}
          selectedColor={visuals.selectedColor}
          parentSupportId={twig.id}
          isParentSelected={isSelected}
          isInteractable={isInteractable}
          isSelected={isSegSelected}
          onClick={() => selectPrimitiveById(seg.id)}
        />
      );
    }
  });

  const diskA = (
    <ContactDiskRenderer
      id={twig.contactDiskA.id}
      pos={effectiveTwig.contactDiskA.pos}
      normal={effectiveTwig.contactDiskA.surfaceNormal}
      coneAxis={effectiveTwig.contactDiskA.coneAxis}
      profile={effectiveTwig.contactDiskA.profile}
      contactDiameterMm={effectiveTwig.contactDiskA.contactDiameterMm}
      overrideThickness={effectiveTwig.contactDiskA.diskLengthOverride}
      radialSegments={useLowDetailPrimitives ? lowDetailPrimitiveSegments : highDetailPrimitiveSegments}
      sphereSegments={useLowDetailPrimitives ? lowDetailPrimitiveSegments : highDetailPrimitiveSegments}
      color={visuals.color}
      isInteractable={isInteractable}
      isParentSelected={!!isSelected}
      isContactDiskSelected={isDiskASelected}
      onHudPointerDown={handleContactDiskHudPointerDownA}
      onHudPointerUp={handleContactDiskHudPointerUp}
    />
  );

  const diskB = (
    <ContactDiskRenderer
      id={effectiveTwig.contactDiskB.id}
      pos={effectiveTwig.contactDiskB.pos}
      normal={effectiveTwig.contactDiskB.surfaceNormal}
      coneAxis={effectiveTwig.contactDiskB.coneAxis}
      profile={effectiveTwig.contactDiskB.profile}
      contactDiameterMm={effectiveTwig.contactDiskB.contactDiameterMm}
      overrideThickness={effectiveTwig.contactDiskB.diskLengthOverride}
      radialSegments={useLowDetailPrimitives ? lowDetailPrimitiveSegments : highDetailPrimitiveSegments}
      sphereSegments={useLowDetailPrimitives ? lowDetailPrimitiveSegments : highDetailPrimitiveSegments}
      color={visuals.color}
      isInteractable={isInteractable}
      isParentSelected={!!isSelected}
      isContactDiskSelected={isDiskBSelected}
      onHudPointerDown={handleContactDiskHudPointerDownB}
      onHudPointerUp={handleContactDiskHudPointerUp}
    />
  );

  return (
    <group
      onClick={handleClick}
    >
      <group ref={pickRef as React.Ref<THREE.Group>}>
        <InstancedShaftGroup
          shafts={batchedStraightShafts}
          color={visuals.color}
          emissive={visuals.emissive}
          emissiveIntensity={visuals.emissiveIntensity}
        />
        {shafts}
        {taperedPickShafts.map((pick) => {
          const startVec = pick.start;
          const endVec = pick.end;
          const length = startVec.distanceTo(endVec);
          if (length < 0.001) return null;
          const midpoint = new THREE.Vector3()
            .addVectors(startVec, endVec)
            .multiplyScalar(0.5);
          const direction = new THREE.Vector3()
            .subVectors(endVec, startVec)
            .normalize();
          const up = new THREE.Vector3(0, 1, 0);
          const quaternion = new THREE.Quaternion().setFromUnitVectors(up, direction);
          return (
            <mesh
              key={`taper-pick-${pick.id}`}
              position={[midpoint.x, midpoint.y, midpoint.z]}
              quaternion={quaternion}
              userData={{ supportPrimitiveType: 'shaft', segmentId: pick.id }}
            >
              <cylinderGeometry args={[pick.radiusEnd, pick.radiusStart, length, 16]} />
              <meshBasicMaterial transparent opacity={0} depthWrite={false} />
            </mesh>
          );
        })}
        {bezierPickShafts.map((pick) => (
          <BezierTwigPickShell key={`bezier-pick-${pick.id}`} pick={pick} />
        ))}
        {diskA}
        {diskB}
      </group>

      {isSelected && joints.map((joint) => {
        // Disk-end joints are visually part of their disk: clicks/drags
        // route to the disk, and the joint highlights with the disk.
        const firstSeg = effectiveTwig.segments[0];
        const lastSeg = effectiveTwig.segments[effectiveTwig.segments.length - 1];
        const isDiskAEndJoint = firstSeg?.bottomJoint?.id === joint.id;
        const isDiskBEndJoint = lastSeg?.topJoint?.id === joint.id;
        const attachedToDiskId = isDiskAEndJoint
          ? effectiveTwig.contactDiskA.id
          : isDiskBEndJoint
            ? effectiveTwig.contactDiskB.id
            : undefined;

        return (
          <JointRenderer
            key={`joint-${joint.id}`}
            joint={joint}
            color={visuals.color}
            emissive={visuals.emissive}
            emissiveIntensity={visuals.emissiveIntensity}
            selectedColor={visuals.selectedColor}
            isInteractable={isInteractable}
            isParentSelected={isSelected}
            attachedToDiskId={attachedToDiskId}
          />
        );
      })}
    </group>
  );
});

TwigRenderer.displayName = 'TwigRenderer';

registerSupportDetailRenderer('twig', () => ({
    component: TwigRenderer as never,
    noClipping: ({ isSelected }) => isSelected,
    extraProps: ({ isSelected, isBatchable }) => ({
        isBatchable,
        deferStraightShaftsToSceneBatch: !isSelected && isBatchable,
        deferInteractionToSceneBatch: !isSelected && isBatchable,
    }),
}));

// Invisible pick-only tube hugging a bezier twig segment. Lives inside the
// twig's pickRef so the GPU picker registers hits on it as twig hits (for
// hover, select) and shaft hits with segmentId in userData (for brace
// placement when Alt is held). BezierRenderer's own pick mesh is parent-
// selected-only, so without this an unselected bezier twig is unpickable.
function BezierTwigPickShell({ pick }: {
  pick: {
    id: string;
    start: { x: number; y: number; z: number };
    end: { x: number; y: number; z: number };
    control1: { x: number; y: number; z: number };
    control2: { x: number; y: number; z: number };
    resolution: number;
    radiusStart: number;
    radiusEnd: number;
  };
}) {
  const geometry = React.useMemo(() => {
    const curve = new THREE.CubicBezierCurve3(
      new THREE.Vector3(pick.start.x, pick.start.y, pick.start.z),
      new THREE.Vector3(pick.control1.x, pick.control1.y, pick.control1.z),
      new THREE.Vector3(pick.control2.x, pick.control2.y, pick.control2.z),
      new THREE.Vector3(pick.end.x, pick.end.y, pick.end.z),
    );
    const tubularSegments = Math.max(8, Math.min(48, pick.resolution ?? 16));
    const radialSegments = 10;
    // Match BraceRenderer / BezierRenderer's pick generosity so glancing
    // clicks on a thin curved twig still hit.
    const PICK_RADIUS_MULTIPLIER = 1.9;
    const MIN_PICK_RADIUS_MM = 0.45;
    const maxR = Math.max(pick.radiusStart, pick.radiusEnd);
    const pickRadius = Math.max(maxR * PICK_RADIUS_MULTIPLIER, MIN_PICK_RADIUS_MM);
    const g = new THREE.TubeGeometry(curve, tubularSegments, 1, radialSegments, false);

    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const ringSize = radialSegments + 1;
    const ringCount = tubularSegments + 1;
    for (let i = 0; i < ringCount; i++) {
      const u = i / tubularSegments;
      const center = curve.getPointAt(u);
      const localR = THREE.MathUtils.lerp(pick.radiusStart, pick.radiusEnd, u);
      const r = Math.max(localR * PICK_RADIUS_MULTIPLIER, pickRadius);
      for (let j = 0; j < ringSize; j++) {
        const idx = i * ringSize + j;
        const x = pos.getX(idx);
        const y = pos.getY(idx);
        const z = pos.getZ(idx);
        const v = new THREE.Vector3(x, y, z);
        const dir = v.sub(center);
        const len = dir.length();
        if (len > 0) dir.multiplyScalar(1 / len);
        const nv = center.clone().add(dir.multiplyScalar(r));
        pos.setXYZ(idx, nv.x, nv.y, nv.z);
      }
    }
    pos.needsUpdate = true;
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }, [
    pick.start.x, pick.start.y, pick.start.z,
    pick.end.x, pick.end.y, pick.end.z,
    pick.control1.x, pick.control1.y, pick.control1.z,
    pick.control2.x, pick.control2.y, pick.control2.z,
    pick.radiusStart, pick.radiusEnd, pick.resolution,
  ]);

  React.useEffect(() => {
    return () => { geometry.dispose(); };
  }, [geometry]);

  // Dispatch the same shaft-hover / shaft-click / shaft-leave window events
  // BezierRenderer fires from its own pick mesh, so brace + leaf placement
  // (which listen for these events to capture {segmentId, point}) still get
  // the data they need when the raycast lands on this shell instead of on
  // BezierRenderer's own pick mesh.
  const dispatchShaftEvent = (eventName: 'shaft-hover' | 'shaft-click' | 'shaft-leave', e: any) => {
    const detail: Record<string, unknown> = { segmentId: pick.id };
    if (eventName !== 'shaft-leave') {
      detail.point = e?.point ? { x: e.point.x, y: e.point.y, z: e.point.z } : null;
      detail.intersection = e;
    }
    window.dispatchEvent(new CustomEvent(eventName, { detail }));
  };

  return (
    <mesh
      userData={{ supportPrimitiveType: 'shaft', segmentId: pick.id }}
      onPointerMove={(e) => { dispatchShaftEvent('shaft-hover', e); }}
      onPointerOut={(e) => { dispatchShaftEvent('shaft-leave', e); }}
      onClick={(e) => { dispatchShaftEvent('shaft-click', e); }}
    >
      <primitive object={geometry} attach="geometry" />
      <meshBasicMaterial transparent opacity={0} depthWrite={false} />
    </mesh>
  );
}
