import { useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useHotkeyConfig } from '@/hotkeys/HotkeyContext';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { addSupportEntityWithHistory, asOneSupportEdit, subscribe, getSnapshot, addKnot } from '../../state';
import type { SnapTarget } from '../../interaction/SnappingManager';
import type { Vec3, Knot, Joint, Segment } from '../../types';
import { leafPlacementStore, useLeafPlacementState } from './leafPlacementState';
import { LEAF_HOTKEY_REARM_EVENT } from './useLeafPlacement';
import { buildLeafData } from './leafBuilder';
import { getSettings } from '../../Settings/state';
import type { SupportData } from '../../rendering/SupportBuilder';
import { resolveTwigDiameterAtSegmentT, twigJointDiameterForLocalDiameter } from '../Twig/twigTaper';
import { JOINT_DIAMETER_OFFSET_MM } from '../../constants';
import { v4 as uuidv4 } from 'uuid';
import { isContactDiskHudInteractionActive, shouldSuppressContactDiskHudPlacementCommit } from '../../SupportPrimitives/ContactDisk/contactDiskHudInteraction';
import { clearSupportSelection } from '../../interaction/shared/selection/selectionController';
import { canResolveSupportPlacementBindingFromModifierState, getSupportPlacementModifierState, isSupportPlacementBindingSatisfiedByModifierState } from '../../interaction/shared/placement/hotkeys/supportPlacementHotkeyResolver';
import { usePlacementSnappingSession } from '../../interaction/shared/placement/snapping/usePlacementSnappingSession';
import { buildKickstandPathSnapTargets, buildPrimarySnapTargetIndex, ALL_SNAP_TYPES, buildSupportPathSnapTargets } from '../../interaction/shared/placement/snapping/supportPathTargets';
import { cascadeExtras, getSupportTypeDescriptor, LEAF_SPROUT_HOST_TYPES, parseSegmentSelectionId, resolveSupportTypeIdOf, type SupportCollectionKey } from '../../supportTypeRegistry';
import { LEAF_PLACEMENT_OWNER } from '../../interaction/shared/placement/hotkeys/supportPlacementRouting';
import { projectPointToSnapTargetPath, projectRayToSnapTargetPath, selectNearestPathTarget } from '../../interaction/shared/placement/snapping/pathProjection';
import { isSupportEditInteractionActive } from '../../interaction/gizmoInteractionLock';
import { previewVecKey, previewNormalKey, quantizePreviewValue } from '../shared/previewSignature';
import { getClipBounds } from '@/components/scene/SceneCanvas/clipBoundsStore';
import { findClosestMeshToPoint } from '../../PlacementLogic/PlacementUtils';
import { orbitLeafCapAnchorTowardKnot } from '../../PlacementLogic/PlacementNormalSynthesis';
import { hasWarmSDFCache } from '../../PlacementLogic/Pathfinding/SDFCachePool';
import { resolveLeafPlacementMeshHit, syncSproutTipFromRaycast } from './leafFanningRaycast';
import { markPlacementSurface } from '../../PlacementLogic/placementSurface';
import { resolveExternalSupportPlacementGuidance } from '../../PlacementLogic/placementGuidanceProvider';
import { setPickRayFromCamera } from '@/components/scene/camera/pickRay';

function resolveLeafPainterContact(
    modelId: string,
    worldPos: Vec3,
    mesh: THREE.Mesh | undefined,
    faceIndex: number | null | undefined,
): { blocked: boolean; roiId: string | undefined } {
    const worldVec = new THREE.Vector3(worldPos.x, worldPos.y, worldPos.z);
    const localPoint = mesh ? mesh.worldToLocal(worldVec.clone()) : undefined;
    const guidance = resolveExternalSupportPlacementGuidance(modelId, mesh?.geometry, faceIndex, localPoint, mesh);
    return {
        blocked: Boolean(guidance?.isBlocker),
        roiId: guidance?.roiId ?? undefined,
    };
}

interface ShaftHoverDetail {
    segmentId?: string | null;
    point?: Vec3 | null;
}


// Pooled scratch objects — reused each frame to avoid per-frame GC pressure.
const _buildPlate = new THREE.Plane();
const _upVec = new THREE.Vector3();
const _planeHit = new THREE.Vector3();

interface LeafPlacementControllerProps {
    activeModelId?: string | null;
}

export function LeafPlacementController({ activeModelId }: LeafPlacementControllerProps = {}) {
    const { isActive, stage, tipPosition, surfaceNormal, tipCapAnchor, tipFaceIndex, modelId, placementSurface, sproutParentingLockHeld } = useLeafPlacementState();
    const supportState = useSyncExternalStore(subscribe, getSnapshot);
    const { getHotkey } = useHotkeyConfig();
    const forcePlaceActive = useActionActive('SUPPORTS', 'FORCE_PLACE_SUPPORT');
    const leafBinding = getHotkey('SUPPORTS', 'LEAF_PLACEMENT');

    const { raycaster, camera, pointer, scene, gl } = useThree();
    const modelMeshesRef = useRef<THREE.Object3D[]>([]);
    const hoveredShaftRef = useRef<ShaftHoverDetail | null>(null);
    const rearmFrameRef = useRef<number | null>(null);
    const supportEditSuppressedRef = useRef(false);
    const lastPreviewSignatureRef = useRef<string | null>(null);

    useEffect(() => {
        const meshes: THREE.Object3D[] = [];
        scene.traverse((obj) => {
            const objModelId = obj.userData?.modelId;
            if (!objModelId) return;
            if (modelId !== 'unknown' && objModelId !== modelId) return;
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh || !mesh.geometry) return;
            meshes.push(mesh);
        });
        modelMeshesRef.current = meshes;
        return () => {
            modelMeshesRef.current = [];
        };
    }, [scene, modelId]);

    const allTargets = useMemo(() => {
        if (stage !== 'awaitingBase' && !(stage === 'idle' && sproutParentingLockHeld)) return [];

        return [
            ...buildSupportPathSnapTargets(supportState, {
                snapTypes: ALL_SNAP_TYPES,
                placementSurface,
            }),
            ...buildKickstandPathSnapTargets(supportState),
        ];
    }, [
        stage,
        sproutParentingLockHeld,
        placementSurface,
        supportState,
    ]);

    const targetById = useMemo(() => {
        return buildPrimarySnapTargetIndex(allTargets);
    }, [allTargets]);

    // Reverse lookup: twig segment id → owning twig. Used to resolve a Leaf's
    // base diameter against the twig's continuous taper as the knot slides.
    const twigBySegmentId = useMemo(() => {
        const map = new Map<string, typeof supportState.twigs[string]>();
        for (const twig of Object.values(supportState.twigs)) {
            for (const seg of twig.segments) {
                map.set(seg.id, twig);
            }
        }
        return map;
    }, [supportState.twigs]);

    const getTarget = useCallback((id: string): SnapTarget | null => {
        return targetById.get(id) ?? null;
    }, [targetById]);

    const getPotentialTargets = useCallback(() => allTargets, [allTargets]);

    const { updateAndGetResolvedSnap, resetSnapping } = usePlacementSnappingSession(getTarget, getPotentialTargets);

    const resolveTipMesh = useCallback((pos?: Vec3) => {
        const targetPos = pos ?? tipPosition;
        if (!targetPos) return undefined;
        return findClosestMeshToPoint(targetPos, modelMeshesRef.current);
    }, [tipPosition]);

    useEffect(() => {
        const handleShaftHover = (event: Event) => {
            const detail = (event as CustomEvent<ShaftHoverDetail>).detail;
            if (!detail?.segmentId) return;
            hoveredShaftRef.current = {
                segmentId: detail.segmentId,
                point: detail.point ?? null,
            };
        };

        const handleShaftLeave = (event: Event) => {
            const detail = (event as CustomEvent<{ segmentId?: string | null }>).detail;
            if (!detail?.segmentId) {
                hoveredShaftRef.current = null;
                return;
            }

            if (hoveredShaftRef.current?.segmentId === detail.segmentId) {
                hoveredShaftRef.current = null;
            }
        };

        window.addEventListener('shaft-hover', handleShaftHover as EventListener);
        window.addEventListener('shaft-leave', handleShaftLeave as EventListener);

        return () => {
            window.removeEventListener('shaft-hover', handleShaftHover as EventListener);
            window.removeEventListener('shaft-leave', handleShaftLeave as EventListener);
            hoveredShaftRef.current = null;
        };
    }, []);

    useEffect(() => {
        return () => {
            if (rearmFrameRef.current !== null) {
                cancelAnimationFrame(rearmFrameRef.current);
                rearmFrameRef.current = null;
            }
        };
    }, []);

    useFrame(() => {
        if (isContactDiskHudInteractionActive() || shouldSuppressContactDiskHudPlacementCommit()) {
            leafPlacementStore.setHoverPosition(null);
            leafPlacementStore.setPreviewData(null);
            leafPlacementStore.setSnapTarget(null);
            return;
        }

        if (isSupportEditInteractionActive()) {
            if (!supportEditSuppressedRef.current) {
                supportEditSuppressedRef.current = true;
                leafPlacementStore.setHoverPosition(null);
                leafPlacementStore.setPreviewData(null);
                leafPlacementStore.setSnapTarget(null);
                resetSnapping();
            }
            return;
        }

        supportEditSuppressedRef.current = false;

        // Read directly from the store to avoid stale closure during rearm.
        const snap = leafPlacementStore.getSnapshot();
        const liveActive = snap.hotkeyActive || snap.stage === 'awaitingBase' || snap.stage === 'awaitingSproutTip' || snap.sproutParentingLockHeld;
        const liveStage = snap.stage;

        if (liveActive && liveStage === 'idle' && !snap.sproutParentingLockHeld) {
            // Hover dot is updated immediately by useLeafPlacement.onModelHover.
            // Skip redundant per-frame mesh raycasts to reduce cursor trailing.
            return;
        }

        if (!liveActive || (liveStage !== 'awaitingBase' && liveStage !== 'awaitingSproutTip' && !(liveStage === 'idle' && snap.sproutParentingLockHeld))) {
            lastPreviewSignatureRef.current = null;
            return;
        }

        setPickRayFromCamera(raycaster, pointer, camera);

        let finalTipPos = snap.tipPosition;
        let finalNormal = snap.surfaceNormal;
        let finalCapAnchor = snap.tipCapAnchor;

        if (liveStage === 'awaitingSproutTip') {
            const { clipLower, clipUpper } = getClipBounds();
            const synced = syncSproutTipFromRaycast(raycaster, modelMeshesRef.current, {
                placementSurface: snap.placementSurface,
                clipLower,
                clipUpper,
            });
            finalTipPos = synced.tipPosition;
            finalNormal = synced.surfaceNormal;
            finalCapAnchor = synced.capAnchor ?? null;
        }

        let knotPos: Vec3 | null = null;
        let segmentId = 'free';
        let hostDiameterMm: number | undefined = undefined;
        let t: number | undefined = undefined;

        if (liveStage === 'awaitingSproutTip') {
            if (snap.junctionHubId) {
                const hubKnot = supportState.knots[snap.junctionHubId];
                if (hubKnot) {
                    knotPos = hubKnot.pos;
                    segmentId = hubKnot.parentShaftId;
                    t = hubKnot.t;
                    hostDiameterMm = hubKnot.diameter;
                }
            }
        } else {
            // Fast path: when shaft-hover already provides segment+point, skip
            // the heavier global snapping pass for this frame.
            const hasHoveredShaftFastPath = !!(hoveredShaftRef.current?.segmentId && hoveredShaftRef.current?.point);
            const resolvedSnap = hasHoveredShaftFastPath
                ? { state: 'none' as const, targetId: null, snappedPos: null, t: null, metadata: null }
                : updateAndGetResolvedSnap();

            if (resolvedSnap.state === 'locked' && resolvedSnap.targetId && resolvedSnap.snappedPos && resolvedSnap.t !== null) {
                knotPos = resolvedSnap.snappedPos;
                t = resolvedSnap.t;

                segmentId = resolvedSnap.targetId;

                const target = getTarget(resolvedSnap.targetId);
                if (target?.pathSegment?.radius !== undefined) {
                    hostDiameterMm = target.pathSegment.radius * 2;
                }

                // If snapped to a brace, compute local tapered host diameter.
                const spanTarget = parseSegmentSelectionId(resolvedSnap.targetId);
                if (spanTarget) {
                    const braceId = spanTarget.entityId;
                    const brace = supportState.braces[braceId];
                    const startKnot = brace ? supportState.knots[brace.startKnotId] : undefined;
                    const endKnot = brace ? supportState.knots[brace.endKnotId] : undefined;

                    if (brace && startKnot && endKnot) {
                        const startDia = Math.max(
                            0.001,
                            (startKnot.diameter ?? brace.profile.diameter) - JOINT_DIAMETER_OFFSET_MM
                        );
                        const endDia = Math.max(
                            0.001,
                            (endKnot.diameter ?? brace.profile.diameter) - JOINT_DIAMETER_OFFSET_MM
                        );
                        hostDiameterMm = THREE.MathUtils.lerp(startDia, endDia, resolvedSnap.t);
                    }
                }

                // If snapped to a twig segment, resolve the twig's continuous
                // disk-A→disk-B taper at this exact slide position.
                const snappedTwig = twigBySegmentId.get(resolvedSnap.targetId);
                if (snappedTwig) {
                    const twigDia = resolveTwigDiameterAtSegmentT(snappedTwig, resolvedSnap.targetId, resolvedSnap.t);
                    if (twigDia !== null) hostDiameterMm = twigDia;
                }

                leafPlacementStore.setSnapTarget({
                    targetId: resolvedSnap.targetId,
                    snappedPos: resolvedSnap.snappedPos,
                    t,
                    hostDiameterMm,
                    hostSegmentId: segmentId,
                });
            } else {
                let hoveredSnapResolved = false;
                const hoveredShaft = hoveredShaftRef.current;

                if (hoveredShaft?.segmentId) {
                    const pathCandidates = allTargets.filter((target) => target.id === hoveredShaft.segmentId && !!target.pathSegment);
                    const hoveredTarget = (hoveredShaft.point && pathCandidates.length > 1)
                        ? selectNearestPathTarget(hoveredShaft.point, pathCandidates) ?? pathCandidates[0]
                        : pathCandidates[0] ?? getTarget(hoveredShaft.segmentId);

                    const projected = hoveredTarget
                        ? (hoveredShaft.point
                            ? projectPointToSnapTargetPath(hoveredTarget, hoveredShaft.point)
                            : projectRayToSnapTargetPath(raycaster.ray, hoveredTarget))
                        : null;

                    if (hoveredTarget?.pathSegment && projected) {
                        hoveredSnapResolved = true;
                        segmentId = hoveredShaft.segmentId;
                        knotPos = projected.pos;
                        t = projected.t;
                        hostDiameterMm = hoveredTarget.pathSegment.radius * 2;

                        const spanSegment = parseSegmentSelectionId(segmentId);
                        if (spanSegment) {
                            const braceId = spanSegment.entityId;
                            const brace = supportState.braces[braceId];
                            const startKnot = brace ? supportState.knots[brace.startKnotId] : undefined;
                            const endKnot = brace ? supportState.knots[brace.endKnotId] : undefined;

                            if (brace && startKnot && endKnot) {
                                const startDia = Math.max(
                                    0.001,
                                    (startKnot.diameter ?? brace.profile.diameter) - JOINT_DIAMETER_OFFSET_MM
                                );
                                const endDia = Math.max(
                                    0.001,
                                    (endKnot.diameter ?? brace.profile.diameter) - JOINT_DIAMETER_OFFSET_MM
                                );
                                hostDiameterMm = THREE.MathUtils.lerp(startDia, endDia, projected.t);
                            }
                        }

                        const hoveredTwig = twigBySegmentId.get(segmentId);
                        if (hoveredTwig) {
                            const twigDia = resolveTwigDiameterAtSegmentT(hoveredTwig, segmentId, projected.t);
                            if (twigDia !== null) hostDiameterMm = twigDia;
                        }

                        leafPlacementStore.setSnapTarget({
                            targetId: segmentId,
                            snappedPos: knotPos,
                            t,
                            hostDiameterMm,
                            hostSegmentId: segmentId,
                        });
                    }
                }

                if (!hoveredSnapResolved) {
                    const { clipLower, clipUpper } = getClipBounds();
                    const hit = resolveLeafPlacementMeshHit(raycaster, modelMeshesRef.current, {
                        placementSurface: snap.placementSurface,
                        clipLower,
                        clipUpper,
                    });
                    if (hit) {
                        knotPos = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
                    }

                    if (!knotPos && finalTipPos) {
                        _buildPlate.set(_upVec.set(0, 0, 1), 0);
                        if (raycaster.ray.intersectPlane(_buildPlate, _planeHit)) {
                            const dx = _planeHit.x - finalTipPos.x;
                            const dy = _planeHit.y - finalTipPos.y;
                            const dist = Math.sqrt(dx * dx + dy * dy);
                            if (dist < 100) {
                                knotPos = { x: _planeHit.x, y: _planeHit.y, z: 0 };
                            }
                        }
                    }

                    leafPlacementStore.setSnapTarget(null);
                }
            }
        }

        if (!finalTipPos || !finalNormal) {
            if (lastPreviewSignatureRef.current !== 'leaf:clear') {
                lastPreviewSignatureRef.current = 'leaf:clear';
                leafPlacementStore.setPreviewData(null);
            }
            return;
        }

        if (knotPos) {
            const settings = getSettings();
            const fallbackHostDiameterMm = settings.shaft.diameterMm;
            const resolvedHostDiameter = hostDiameterMm ?? fallbackHostDiameterMm;
            const orbitedNormal = finalCapAnchor
                ? orbitLeafCapAnchorTowardKnot(finalTipPos, knotPos, finalCapAnchor)
                : finalNormal;
            const activeFaceIndex = liveStage === 'awaitingSproutTip' ? null : snap.tipFaceIndex;
            const activeModelIdForPainter = liveStage === 'awaitingSproutTip'
                ? (snap.modelId !== 'unknown' ? snap.modelId : modelId)
                : modelId;

            const previewSignature = [
                'leaf',
                activeModelIdForPainter,
                segmentId,
                previewVecKey(knotPos),
                quantizePreviewValue(t ?? 0),
                quantizePreviewValue(resolvedHostDiameter),
                previewVecKey(finalTipPos),
                previewNormalKey(orbitedNormal),
                activeFaceIndex ?? 'none',
                forcePlaceActive ? 'force' : 'normal',
            ].join('|');

            if (lastPreviewSignatureRef.current !== previewSignature) {
                lastPreviewSignatureRef.current = previewSignature;

                // On a twig, the parent knot is 10% larger than the local
                // tapered diameter (matching the disk-end joint rule). On
                // other hosts, the legacy +0.1mm offset is used. For the
                // placement preview specifically, take whichever yields the
                // larger ball so the visual feedback is consistently visible
                // even on thin twig ends where 10% adds barely a fraction.
                const previewKnotIsOnTwig = !!twigBySegmentId.get(segmentId);
                const previewKnotDiameter = previewKnotIsOnTwig
                    ? Math.max(
                        twigJointDiameterForLocalDiameter(resolvedHostDiameter),
                        resolvedHostDiameter + 0.1,
                    )
                    : resolvedHostDiameter + 0.1;

                const parentKnot: Knot = {
                    id: 'preview-knot',
                    parentShaftId: segmentId,
                    t,
                    pos: knotPos,
                    diameter: previewKnotDiameter,
                };

                const rawPreviewMesh = resolveTipMesh(finalTipPos) as THREE.Mesh | undefined;
                const previewMesh = rawPreviewMesh && hasWarmSDFCache(rawPreviewMesh) ? rawPreviewMesh : undefined;
                const tipContact = resolveLeafPainterContact(
                    activeModelIdForPainter,
                    finalTipPos,
                    rawPreviewMesh,
                    activeFaceIndex,
                );
                const slot0Blocked = tipContact.blocked && !forcePlaceActive;

                const buildResult = buildLeafData({
                    tipPos: finalTipPos,
                    surfaceNormal: orbitedNormal,
                    modelId: activeModelIdForPainter,
                    parentKnot,
                    hostDiameterMm: resolvedHostDiameter,
                    mesh: previewMesh,
                    capAnchor: finalCapAnchor ?? undefined,
                });

                const maxAngleDeg = settings.shaft.maxAngleDeg ?? 80;
                const vx = finalTipPos.x - knotPos.x;
                const vy = finalTipPos.y - knotPos.y;
                const vz = finalTipPos.z - knotPos.z;
                const lenSq = vx * vx + vy * vy + vz * vz;
                const angleFromUpDeg = lenSq < 0.000001
                    ? 0
                    : THREE.MathUtils.radToDeg(Math.acos(Math.min(1, Math.max(-1, vz / Math.sqrt(lenSq)))));

                const epsilonZ = 0.0001;
                const knotAboveTip = knotPos.z > finalTipPos.z + epsilonZ;
                const tooFlat = angleFromUpDeg > maxAngleDeg;

                // Don't pass `angle` here: it triggers the orange→yellow→green
                // surface-steepness gradient (calibrated for trunks). For leaves,
                // the angle is already validated via tooFlat→warning, so the
                // preview should fall through to the standard green / yellow /
                // red error states like other knot placements.
                leafPlacementStore.setPreviewData({
                    ...buildResult.supportData,
                    error: knotAboveTip
                        ? 'KNOT_ABOVE_TIP'
                        : (slot0Blocked ? 'COLLISION_WITH_MODEL' : undefined),
                    warning: !knotAboveTip && !slot0Blocked && tooFlat ? 'SHAFT_ANGLE_TOO_FLAT' : undefined,
                });
            }
        } else {
            if (lastPreviewSignatureRef.current !== 'leaf:clear') {
                lastPreviewSignatureRef.current = 'leaf:clear';
                leafPlacementStore.setPreviewData(null);
            }
        }
    });

    useEffect(() => {
        if (!isActive) return;

        const handleClick = (e: MouseEvent) => {
            if (e.target !== gl.domElement) return;
            if (shouldSuppressContactDiskHudPlacementCommit()) {
                e.stopPropagation();
                e.preventDefault();
                return;
            }
            const snap = leafPlacementStore.getSnapshot();

            // Click 1 (Anchor Lock)
            if (stage === 'idle' && snap.sproutParentingLockHeld) {
                const snapTarget = leafPlacementStore.getSnapTarget();
                if (!snapTarget) return;

                leafPlacementStore.updateFanningTip(null, null, activeModelId ?? undefined);

                const clickPos = snapTarget.snappedPos;

                const getDistance = (a: Vec3, b: Vec3) => {
                    const dx = a.x - b.x;
                    const dy = a.y - b.y;
                    const dz = a.z - b.z;
                    return Math.sqrt(dx * dx + dy * dy + dz * dz);
                };

                // Search knots
                let closestKnot: Knot | null = null;
                let minKnotDist = Infinity;
                for (const knot of Object.values(supportState.knots)) {
                    const dist = getDistance(clickPos, knot.pos);
                    if (dist < minKnotDist) {
                        minKnotDist = dist;
                        closestKnot = knot;
                    }
                }

                if (closestKnot && minKnotDist < 3.0) {
                    leafPlacementStore.setJunctionHub(closestKnot.id, false);
                    leafPlacementStore.setStage('awaitingSproutTip');
                } else {
                    // Search joints
                    let closestJoint: Joint | null = null;
                    let closestJointSeg: Segment | null = null;
                    let minJointDist = Infinity;
                    let isBottom = false;

                    /**
                     * The types whose real segments may host a sprout knot.
                     *
                     * A brace hosts a kickstand on its selectable span, but it
                     * carries no segments for this walk, so the registry keeps
                     * it out of the leaf set.
                     */
                    const leafSproutHosts = LEAF_SPROUT_HOST_TYPES;

                    for (const typeId of leafSproutHosts) {
                        const key = getSupportTypeDescriptor(typeId).location.key as SupportCollectionKey;
                        const collection = supportState[key] as unknown as Record<string, { segments?: Segment[] }>;

                        for (const entity of Object.values(collection ?? {})) {
                            for (const seg of entity.segments ?? []) {
                                for (const [joint, bottom] of [[seg.bottomJoint, true], [seg.topJoint, false]] as const) {
                                    if (!joint) continue;
                                    const dist = getDistance(clickPos, joint.pos);
                                    if (dist >= minJointDist) continue;
                                    minJointDist = dist;
                                    closestJoint = joint;
                                    closestJointSeg = seg;
                                    isBottom = bottom;
                                }
                            }
                        }
                    }

                    if (closestJoint && minJointDist < 3.0) {
                        const newKnotId = uuidv4();
                        const newKnot: Knot = {
                            id: newKnotId,
                            parentShaftId: closestJointSeg!.id,
                            t: isBottom ? 0.0 : 1.0,
                            pos: closestJoint.pos,
                            diameter: closestJoint.diameter,
                        };
                        addKnot(newKnot);
                        leafPlacementStore.setJunctionHub(newKnotId, true);
                        leafPlacementStore.setStage('awaitingSproutTip');
                    } else {
                        // Create knot on the segment at snappedPos
                        const newKnotId = uuidv4();
                        const segmentId = snapTarget.targetId;
                        const committedKnotIsOnTwig = !!twigBySegmentId.get(segmentId);
                        const hostDiameterMm = snapTarget.hostDiameterMm ?? getSettings().shaft.diameterMm;
                        const committedKnotDiameter = committedKnotIsOnTwig
                            ? twigJointDiameterForLocalDiameter(hostDiameterMm)
                            // +0.125 renders at the trunk-joint diameter (the
                            // KnotRenderer subtracts the full joint offset); the
                            // legacy +0.1 rendered at the shaft — invisible.
                            : hostDiameterMm + 0.125;

                        const newKnot: Knot = {
                            id: newKnotId,
                            parentShaftId: segmentId,
                            t: snapTarget.t,
                            pos: snapTarget.snappedPos,
                            diameter: committedKnotDiameter,
                        };
                        addKnot(newKnot);
                        leafPlacementStore.setJunctionHub(newKnotId, true);
                        leafPlacementStore.setStage('awaitingSproutTip');
                    }
                }

                e.stopPropagation();
                e.preventDefault();
                return;
            }

            // Click 2+ (Sprout Leaf)
            if (stage === 'awaitingSproutTip') {
                const liveTipPos = snap.tipPosition;
                const liveNormal = snap.surfaceNormal;
                const liveCapAnchor = snap.tipCapAnchor;
                if (!snap.junctionHubId || !liveTipPos || !liveNormal) return;
                const parentKnot = getSnapshot().knots[snap.junctionHubId];
                if (!parentKnot) return;
                const hostDiameterMm = parentKnot.diameter;
                if (!hostDiameterMm) return;

                const settings = getSettings();
                const maxAngleDeg = settings.shaft.maxAngleDeg ?? 80;
                const v = new THREE.Vector3(
                    liveTipPos.x - parentKnot.pos.x,
                    liveTipPos.y - parentKnot.pos.y,
                    liveTipPos.z - parentKnot.pos.z
                );
                const angleFromUpDeg = v.lengthSq() < 0.000001 ? 0 : THREE.MathUtils.radToDeg(v.angleTo(new THREE.Vector3(0, 0, 1)));

                const epsilonZ = 0.0001;
                if (parentKnot.pos.z > liveTipPos.z + epsilonZ) return;
                if (angleFromUpDeg > maxAngleDeg) return;

                const tipMesh = resolveTipMesh(liveTipPos) as THREE.Mesh | undefined;
                const tipContact = resolveLeafPainterContact(snap.modelId, liveTipPos, tipMesh, snap.tipFaceIndex);
                if (tipContact.blocked && !forcePlaceActive) return;

                const orbitedNormal = liveCapAnchor
                    ? orbitLeafCapAnchorTowardKnot(liveTipPos, parentKnot.pos, liveCapAnchor)
                    : liveNormal;

                const { leaf } = buildLeafData({
                    tipPos: liveTipPos,
                    surfaceNormal: orbitedNormal,
                    modelId: snap.modelId,
                    parentKnot,
                    hostDiameterMm,
                    mesh: tipMesh,
                    capAnchor: liveCapAnchor ?? undefined,
                });
                // The built leaf stamps its own `typeId`, so the controller reads
                // it back rather than restating the name: the surface mark and the
                // history action below both name the type the leaf declares.
                const leafTypeId = resolveSupportTypeIdOf(leaf) ?? LEAF_PLACEMENT_OWNER;
                const markedLeaf = markPlacementSurface(leafTypeId, leaf, snap.placementSurface);
                const stampedLeaf = tipContact.roiId ? { ...markedLeaf, roiId: tipContact.roiId } : markedLeaf;

                // Reload pattern: create new knot at the same position and lock junctionHubId to it
                const newParentKnotId = uuidv4();
                const newParentKnot: Knot = {
                    ...parentKnot,
                    id: newParentKnotId,
                };
                // The knot recorded is the one the leaf hangs from, not the
                // reload knot added here, and only when this click made it.
                asOneSupportEdit(() => {
                    addKnot(newParentKnot);
                    addSupportEntityWithHistory(
                        leafTypeId,
                        stampedLeaf,
                        snap.junctionHubIsNew ? cascadeExtras(leafTypeId, 'knots', [parentKnot]) : undefined,
                    );
                });
                leafPlacementStore.setJunctionHub(newParentKnotId, true);

                clearSupportSelection();
                e.stopPropagation();
                e.preventDefault();
                return;
            }

            // Standard placement (Click 2 of normal mode)
            if (stage === 'awaitingBase') {
                const snapTarget = leafPlacementStore.getSnapTarget();
                if (!snapTarget || !tipPosition || !surfaceNormal) return;
                if (snapTarget.t === undefined) return;

                const hostDiameterMm = snapTarget.hostDiameterMm;
                if (!hostDiameterMm) return;

                const segmentId = snapTarget.targetId;
                const committedKnotIsOnTwig = !!twigBySegmentId.get(segmentId);
                const committedKnotDiameter = committedKnotIsOnTwig
                    ? twigJointDiameterForLocalDiameter(hostDiameterMm)
                    : hostDiameterMm + 0.1;

                const parentKnot: Knot = {
                    id: uuidv4(),
                    parentShaftId: segmentId,
                    t: snapTarget.t,
                    pos: snapTarget.snappedPos,
                    diameter: committedKnotDiameter,
                };

                const settings = getSettings();
                const maxAngleDeg = settings.shaft.maxAngleDeg ?? 80;
                const v = new THREE.Vector3(
                    tipPosition.x - parentKnot.pos.x,
                    tipPosition.y - parentKnot.pos.y,
                    tipPosition.z - parentKnot.pos.z
                );
                const angleFromUpDeg = v.lengthSq() < 0.000001 ? 0 : THREE.MathUtils.radToDeg(v.angleTo(new THREE.Vector3(0, 0, 1)));

                const epsilonZ = 0.0001;
                if (parentKnot.pos.z > tipPosition.z + epsilonZ) return;
                if (angleFromUpDeg > maxAngleDeg) return;

                const tipMesh = resolveTipMesh(tipPosition) as THREE.Mesh | undefined;
                const tipContact = resolveLeafPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
                if (tipContact.blocked && !forcePlaceActive) return;

                const orbitedNormal = tipCapAnchor
                    ? orbitLeafCapAnchorTowardKnot(tipPosition, parentKnot.pos, tipCapAnchor)
                    : surfaceNormal;

                const { leaf } = buildLeafData({
                    tipPos: tipPosition,
                    surfaceNormal: orbitedNormal,
                    modelId,
                    parentKnot,
                    hostDiameterMm,
                    mesh: tipMesh,
                    capAnchor: tipCapAnchor ?? undefined,
                });
                // Same derivation as the sprout path above: the type the leaf
                // declares, read back off the entity it just stamped.
                const leafTypeId = resolveSupportTypeIdOf(leaf) ?? LEAF_PLACEMENT_OWNER;
                const markedLeaf = markPlacementSurface(leafTypeId, leaf, placementSurface);
                const stampedLeaf = tipContact.roiId ? { ...markedLeaf, roiId: tipContact.roiId } : markedLeaf;

                asOneSupportEdit(() => {
                    addKnot(parentKnot);
                    addSupportEntityWithHistory(leafTypeId, stampedLeaf, cascadeExtras(leafTypeId, 'knots', [parentKnot]));
                });

                if (snap.sproutParentingLockHeld) {
                    const reloadKnotId = uuidv4();
                    const reloadKnot: Knot = {
                        ...parentKnot,
                        id: reloadKnotId,
                    };
                    addKnot(reloadKnot);
                    leafPlacementStore.setJunctionHub(reloadKnotId, true);
                    leafPlacementStore.setStage('awaitingSproutTip');
                    leafPlacementStore.updateFanningTip(null, null);
                    leafPlacementStore.finalize();
                } else {
                    leafPlacementStore.finalize();
                    leafPlacementStore.reset();
                }

                if (
                    canResolveSupportPlacementBindingFromModifierState(leafBinding)
                    && isSupportPlacementBindingSatisfiedByModifierState(leafBinding, getSupportPlacementModifierState(e))
                ) {
                    leafPlacementStore.setHotkeyActive(false);
                    if (rearmFrameRef.current !== null) {
                        cancelAnimationFrame(rearmFrameRef.current);
                    }
                    rearmFrameRef.current = requestAnimationFrame(() => {
                        rearmFrameRef.current = null;
                        window.dispatchEvent(new Event(LEAF_HOTKEY_REARM_EVENT));
                    });
                }
                clearSupportSelection();

                e.stopPropagation();
                e.preventDefault();
            }
        };

        window.addEventListener('click', handleClick, true);
        return () => window.removeEventListener('click', handleClick, true);
    }, [
        isActive,
        stage,
        tipPosition,
        surfaceNormal,
        tipCapAnchor,
        tipFaceIndex,
        modelId,
        placementSurface,
        leafBinding,
        forcePlaceActive,
        resolveTipMesh,
        supportState.knots,
        supportState.trunks,
        supportState.branches,
        twigBySegmentId,
        sproutParentingLockHeld,
        activeModelId,
        gl,
    ]);

    useEffect(() => {
        if (!isActive) {
            hoveredShaftRef.current = null;
            leafPlacementStore.setHoverPosition(null);
            leafPlacementStore.setPreviewData(null);
            leafPlacementStore.setSnapTarget(null);
            resetSnapping();
        }
    }, [isActive, resetSnapping]);

    return null;
}
