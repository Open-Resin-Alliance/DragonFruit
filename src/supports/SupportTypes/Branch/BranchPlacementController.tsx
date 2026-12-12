/**
 * BranchPlacementController
 * 
 * This component runs INSIDE the Canvas and handles:
 * 1. Snapping to shaft segments using SnappingManager
 * 2. Continuous preview updates via useFrame
 * 3. Click handling for branch creation
 * 
 * The preview shows the branch with:
 * - TIP fixed at the model click point
 * - KNOT following the mouse (or snapped to shaft when nearby)
 * 
 * It reads state from branchPlacementStore and updates preview data.
 */

import { useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { useHotkeyConfig } from '@/hotkeys/HotkeyContext';
import { useActionActive } from '@/hotkeys/hotkeyStore';
import { matchesConfiguredHotkeyUp } from '@/hotkeys/hotkeyConfig';
import { asOneSupportEdit, subscribe, getSnapshot, addKnot, addSupportEntityWithHistory } from '../../state';
import { buildContactBridge, cascadeExtras, parsePrefixedSegmentId, selectTypeForPlacement } from '../../supportTypeRegistry';
import type { SupportTypeId } from '../../supportTypeRegistry';
import { getClipBounds } from '@/components/scene/SceneCanvas/clipBoundsStore';
import { SnapTarget } from '../../interaction/SnappingManager';
import { Vec3, Knot, type LimitationCode, type Segment } from '../../types';
import { getSettings } from '../../Settings/state';
import { JOINT_DIAMETER_OFFSET_MM } from '../../constants';
import { buildBranchData } from './branchBuilder';
import { branchPlacementStore, useBranchPlacementState } from './branchPlacementState';
import { calculateSmoothedNormal, findClosestMeshToPoint } from '../../PlacementLogic/PlacementUtils';
import { modelCavityGeometryOf } from '../../autoSupport/meshStore';
import { supportDataForEntity, type SupportData } from '../../rendering/SupportBuilder';
import { v4 as uuidv4 } from 'uuid';
import { isContactDiskHudInteractionActive, shouldSuppressContactDiskHudPlacementCommit } from '../../SupportPrimitives/ContactDisk/contactDiskHudInteraction';
import { clearSupportSelection } from '../../interaction/shared/selection/selectionController';
import { useImmediateModelHoverId } from '../../interaction/useInteractionStatus';
import { isSupportTargetHoverCategory } from '../../interaction/shared/hover/supportHoverResolver';
import { usePlacementSnappingSession } from '../../interaction/shared/placement/snapping/usePlacementSnappingSession';
import { buildPrimarySnapTargetIndex, ALL_SNAP_TYPES, buildSupportPathSnapTargets } from '../../interaction/shared/placement/snapping/supportPathTargets';
import { projectPointToSnapTargetPath, projectRayToSnapTargetPath, selectNearestPathTarget } from '../../interaction/shared/placement/snapping/pathProjection';
import { isSupportEditInteractionActive } from '../../interaction/gizmoInteractionLock';
import { previewNormalKey, previewVecKey, quantizePreviewValue } from '../shared/previewSignature';
import { markPlacementSurface } from '../../PlacementLogic/placementSurface';
import { resolveExternalSupportPlacementGuidance } from '../../PlacementLogic/placementGuidanceProvider';
import { setPickRayFromCamera } from '@/components/scene/camera/pickRay';

function resolveBranchPainterContact(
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



// Scratch raycaster reused for clip-zone fallback raycasts (same pattern as StlMesh).
const _branchClipFallbackRaycaster = new THREE.Raycaster();

/**
 * When a raycast hit falls in the clipped (invisible) portion of the mesh,
 * re-raycast starting just past that surface to find the visible inner wall.
 */
function findClipAwareHitForBranch(
  ray: THREE.Ray,
  meshes: THREE.Object3D[],
  clipLower: number | null,
  clipUpper: number | null,
  primaryDistance: number,
): THREE.Intersection | null {
  const rc = _branchClipFallbackRaycaster;
  rc.ray.copy(ray);
  rc.near = primaryDistance + 0.05;
  rc.far = primaryDistance + 500;
  (rc as any).firstHitOnly = true;
  const hits = rc.intersectObjects(meshes, false);
  rc.near = 0;
  rc.far = Infinity;
  (rc as any).firstHitOnly = false;
  if (hits.length === 0) return null;
  const hit = hits[0];
  if (
    (clipUpper != null && hit.point.z > clipUpper) ||
    (clipLower != null && hit.point.z < clipLower)
  ) {
    return null;
  }
  return hit;
}

const _branchInteriorCavityRaycaster = new THREE.Raycaster();
const _branchInteriorCavityRaycastMesh = new THREE.Mesh();

function findInteriorCavityHitForBranch(
    ray: THREE.Ray,
    modelMesh: THREE.Object3D,
    cavityGeometry: THREE.BufferGeometry,
    modelId: string,
): THREE.Intersection | null {
    const rc = _branchInteriorCavityRaycaster;
    rc.ray.copy(ray);
    rc.near = 0;
    rc.far = 500;
    (rc as any).firstHitOnly = true;

    const mesh = _branchInteriorCavityRaycastMesh;
    mesh.geometry = cavityGeometry;
    mesh.matrixWorld.copy(modelMesh.matrixWorld);
    mesh.matrixAutoUpdate = false;
    mesh.userData = {
        modelId,
        supportPlacementSurface: 'interior',
        cavityGeometry,
    };

    const hits: THREE.Intersection[] = [];
    mesh.raycast(rc, hits);

    rc.near = 0;
    rc.far = Infinity;
    (rc as any).firstHitOnly = false;

    if (hits.length === 0) return null;
    const hit = hits[0];
    hit.object = mesh;
    return hit;
}

export function BranchPlacementController() {
    const { isActive, altActive, stage, tipPosition, tipNormal, tipFaceIndex, modelId, placementSurface } = useBranchPlacementState();
    const supportState = useSyncExternalStore(subscribe, getSnapshot);
    const immediateModelHoverId = useImmediateModelHoverId();
    const { getHotkey } = useHotkeyConfig();
    const forcePlaceActive = useActionActive('SUPPORTS', 'FORCE_PLACE_SUPPORT');
    const branchFamilyBinding = getHotkey('SUPPORTS', 'BRANCH_PLACEMENT');
    const rawHoveringSupportTarget = isSupportTargetHoverCategory(supportState.hoveredCategory);
    const isHoveringSupportTarget = rawHoveringSupportTarget && immediateModelHoverId === null;

    const meshHoverRef = useRef<{ pos: Vec3; normal: Vec3; modelId: string; faceIndex: number | null } | null>(null);
    const meshKindRef = useRef<SupportTypeId | null>(null);
    const hoveredShaftRef = useRef<ShaftHoverDetail | null>(null);
    const pointerFreshSinceIdleActivationRef = useRef(false);
    const supportEditSuppressedRef = useRef(false);
    const lastPreviewSignatureRef = useRef<string | null>(null);

    const modelMeshesRef = useRef<THREE.Object3D[]>([]);

    const { raycaster, camera, pointer, gl, scene } = useThree();

    useEffect(() => {
        if (!altActive) return;
        const el = gl.domElement;
        if (typeof el.focus === 'function') {
            el.focus();
        }
    }, [altActive, gl]);

    useEffect(() => {
        if (!altActive) {
            pointerFreshSinceIdleActivationRef.current = false;
            hoveredShaftRef.current = null;
            meshHoverRef.current = null;
            meshKindRef.current = null;
            return;
        }

        if (stage === 'idle') {
            pointerFreshSinceIdleActivationRef.current = false;
            hoveredShaftRef.current = null;
            meshHoverRef.current = null;
            meshKindRef.current = null;
        }
    }, [altActive, stage]);

    useEffect(() => {
        const el = gl.domElement;

        const markFreshPointer = () => {
            if (!altActive || stage !== 'idle') return;
            pointerFreshSinceIdleActivationRef.current = true;
        };

        el.addEventListener('pointermove', markFreshPointer, true);
        el.addEventListener('pointerdown', markFreshPointer, true);

        return () => {
            el.removeEventListener('pointermove', markFreshPointer, true);
            el.removeEventListener('pointerdown', markFreshPointer, true);
        };
    }, [gl, altActive, stage]);

    useEffect(() => {
        if (!altActive && stage === 'idle') {
            modelMeshesRef.current = [];
            return;
        }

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
    }, [scene, modelId, altActive, stage]);

    // Pre-calculate all snap targets from trunk and branch segments
    const allTargets = useMemo(() => {
        if (stage !== 'awaitingBase') return [];

        return buildSupportPathSnapTargets(supportState, {
            snapTypes: ALL_SNAP_TYPES,
            placementSurface,
        });
    }, [stage, placementSurface, supportState]);

    const targetById = useMemo(() => {
        return buildPrimarySnapTargetIndex(allTargets);
    }, [allTargets]);

    const getTarget = useCallback((id: string): SnapTarget | null => {
        return targetById.get(id) ?? null;
    }, [targetById]);

    const getPotentialTargets = useCallback(() => allTargets, [allTargets]);

    const { updateAndGetResolvedSnap, resetSnapping } = usePlacementSnappingSession(getTarget, getPotentialTargets);

    const resolveTipMesh = useCallback(() => {
        if (!tipPosition) return undefined;
        return findClosestMeshToPoint(tipPosition, modelMeshesRef.current);
    }, [tipPosition]);

    const publishPreview = useCallback((signature: string, previewData: SupportData | null) => {
        if (lastPreviewSignatureRef.current === signature) return;
        lastPreviewSignatureRef.current = signature;
        branchPlacementStore.setPreviewData(previewData);
    }, []);

    useEffect(() => {
        if (!isActive || stage === 'idle') {
            lastPreviewSignatureRef.current = null;
        }
    }, [isActive, stage]);

    // Consolidated keyup listener using centralized app-hotkey-keyup custom event
    useEffect(() => {
        const handleKeyUp = (e: CustomEvent) => {
            const { key } = e.detail;
            const releasedKey = (key ?? '').trim().toLowerCase();
            const normalizedBindingKey = (branchFamilyBinding.key ?? '').trim().toLowerCase();
            
            const isAlt = releasedKey === 'alt' || releasedKey === 'control' || releasedKey === 'shift' || releasedKey === 'meta';
            const primaryReleased = normalizedBindingKey === 'alt'
                ? releasedKey === 'alt'
                : releasedKey === normalizedBindingKey;

            if (primaryReleased || (isAlt && releasedKey === normalizedBindingKey)) {
                const snapshot = branchPlacementStore.getSnapshot();
                if (snapshot.altActive || snapshot.stage === 'awaitingBase') {
                    branchPlacementStore.setAltActive(false);
                    branchPlacementStore.setPreviewData(null);
                    branchPlacementStore.setSnapTarget(null);
                    branchPlacementStore.setHoverPosition(null);
                    branchPlacementStore.reset();
                    resetSnapping();
                }
            }
        };

        window.addEventListener('app-hotkey-keyup', handleKeyUp as EventListener);
        return () => window.removeEventListener('app-hotkey-keyup', handleKeyUp as EventListener);
    }, [branchFamilyBinding, resetSnapping]);

    useEffect(() => {
        const handleShaftHover = (event: Event) => {
            const detail = (event as CustomEvent<ShaftHoverDetail>).detail;
            if (!detail?.segmentId || !detail.point) return;
            hoveredShaftRef.current = {
                segmentId: detail.segmentId,
                point: detail.point,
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

    // Continuous update loop - show preview when mouse is over something valid
    useFrame(() => {
        if (isContactDiskHudInteractionActive() || shouldSuppressContactDiskHudPlacementCommit()) {
            branchPlacementStore.setHoverPosition(null);
            publishPreview('blocked:contact-disk', null);
            branchPlacementStore.setSnapTarget(null);
            meshHoverRef.current = null;
            meshKindRef.current = null;
            return;
        }

        if (isSupportEditInteractionActive()) {
            if (!supportEditSuppressedRef.current) {
                supportEditSuppressedRef.current = true;
                branchPlacementStore.setHoverPosition(null);
                publishPreview('blocked:support-edit', null);
                branchPlacementStore.setSnapTarget(null);
                meshHoverRef.current = null;
                meshKindRef.current = null;
                resetSnapping();
            }
            return;
        }

        supportEditSuppressedRef.current = false;

        if (altActive && stage === 'idle') {
            if (!pointerFreshSinceIdleActivationRef.current) {
                branchPlacementStore.setHoverPosition(null);
                publishPreview('idle:waiting-pointer', null);
                return;
            }

            if (isHoveringSupportTarget) {
                branchPlacementStore.setHoverPosition(null);
                publishPreview('idle:hovering-support-target', null);
                return;
            }

            // Hover dot is updated immediately by useBranchPlacement.onModelHover via
            // support interaction routing. Avoid a redundant per-frame full mesh raycast
            // here to keep cursor-follow latency low in dense scenes.
            publishPreview('idle:hover-dot', null);
            return;
        }

        if (!isActive || stage !== 'awaitingBase' || !tipPosition || !tipNormal) {
            publishPreview(`inactive:${stage}:${altActive ? 'alt' : 'none'}`, null);
            return;
        }

        // Update raycaster for mouse position
        setPickRayFromCamera(raycaster, pointer, camera);

        // Fast path: when shaft-hover already provides a concrete segment+point,
        // skip the heavier global snapping pass for this frame.
        const hasHoveredShaftFastPath = !!(hoveredShaftRef.current?.segmentId && hoveredShaftRef.current?.point);
        const resolvedSnap = hasHoveredShaftFastPath
            ? { state: 'none' as const, targetId: null, snappedPos: null, t: null, metadata: null }
            : updateAndGetResolvedSnap();

        const settings = getSettings();
        const fallbackHostDiameterMm = settings.shaft.diameterMm;

        let knotPos: Vec3 | null = null;
        let segmentId = 'free';
        let hostDiameterMm: number | undefined = undefined;
        let t: number | undefined = undefined;

        if (resolvedSnap.state === 'locked' && resolvedSnap.targetId && resolvedSnap.snappedPos && resolvedSnap.t !== null) {
            meshHoverRef.current = null;
            meshKindRef.current = null;
            knotPos = resolvedSnap.snappedPos;
            t = resolvedSnap.t;

            segmentId = resolvedSnap.targetId;

            const target = getTarget(resolvedSnap.targetId);
            if (target?.pathSegment?.radius !== undefined) {
                hostDiameterMm = target.pathSegment.radius * 2;
            }

            // If snapped to a brace, compute local tapered host diameter.
            const snapSpan = parsePrefixedSegmentId(resolvedSnap.targetId);
            if (snapSpan) {
                const braceId = snapSpan.entityId;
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

            branchPlacementStore.setSnapTarget({
                targetId: resolvedSnap.targetId,
                snappedPos: resolvedSnap.snappedPos,
                t: resolvedSnap.t,
                hostDiameterMm,
                hostSegmentId: segmentId,
            });

            const previewSignature = [
                'branch:snap',
                modelId,
                segmentId,
                previewVecKey(knotPos),
                quantizePreviewValue(t),
                quantizePreviewValue(hostDiameterMm ?? fallbackHostDiameterMm),
                previewVecKey(tipPosition),
                previewNormalKey(tipNormal),
                tipFaceIndex ?? 'none',
                forcePlaceActive ? 'force' : 'normal',
            ].join('|');

            if (lastPreviewSignatureRef.current !== previewSignature) {
                lastPreviewSignatureRef.current = previewSignature;

                const parentKnot: Knot = {
                    id: 'preview-knot',
                    parentShaftId: segmentId,
                    t,
                    pos: knotPos,
                    diameter: (hostDiameterMm ?? fallbackHostDiameterMm) + 0.1,
                };

                const tipMesh = resolveTipMesh();
                const tipContact = resolveBranchPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
                const slot0Blocked = tipContact.blocked && !forcePlaceActive;

                const buildResult = buildBranchData({
                    tipPos: tipPosition,
                    tipNormal: tipNormal,
                    modelId: modelId,
                    parentKnot,
                    mesh: tipMesh,
                });

                branchPlacementStore.setPreviewData({
                    ...buildResult.supportData,
                    startPos: parentKnot.pos,
                    error: forcePlaceActive
                        ? undefined
                        : (slot0Blocked ? 'COLLISION_WITH_MODEL' : buildResult.supportData.error),
                });
            }
            return;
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
                    meshHoverRef.current = null;
                    meshKindRef.current = null;

                    segmentId = hoveredShaft.segmentId;
                    knotPos = projected.pos;
                    t = projected.t;
                    hostDiameterMm = hoveredTarget.pathSegment.radius * 2;

                    const hoverSpan = parsePrefixedSegmentId(segmentId);
                    if (hoverSpan) {
                        const braceId = hoverSpan.entityId;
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

                    branchPlacementStore.setSnapTarget({
                        targetId: segmentId,
                        snappedPos: knotPos,
                        t,
                        hostDiameterMm,
                        hostSegmentId: segmentId,
                    });

                    const previewSignature = [
                        'branch:hovered-snap',
                        modelId,
                        segmentId,
                        previewVecKey(knotPos),
                        quantizePreviewValue(t),
                        quantizePreviewValue(hostDiameterMm ?? fallbackHostDiameterMm),
                        previewVecKey(tipPosition),
                        previewNormalKey(tipNormal),
                        tipFaceIndex ?? 'none',
                        forcePlaceActive ? 'force' : 'normal',
                    ].join('|');

                    if (lastPreviewSignatureRef.current !== previewSignature) {
                        lastPreviewSignatureRef.current = previewSignature;

                        const parentKnot: Knot = {
                            id: 'preview-knot',
                            parentShaftId: segmentId,
                            t,
                            pos: knotPos,
                            diameter: (hostDiameterMm ?? fallbackHostDiameterMm) + 0.1,
                        };

                        const tipMesh = resolveTipMesh();
                        const tipContact = resolveBranchPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
                        const slot0Blocked = tipContact.blocked && !forcePlaceActive;

                        const buildResult = buildBranchData({
                            tipPos: tipPosition,
                            tipNormal: tipNormal,
                            modelId: modelId,
                            parentKnot,
                            mesh: tipMesh,
                        });

                        branchPlacementStore.setPreviewData({
                            ...buildResult.supportData,
                            startPos: parentKnot.pos,
                            error: forcePlaceActive
                                ? undefined
                                : (slot0Blocked ? 'COLLISION_WITH_MODEL' : buildResult.supportData.error),
                        });
                    }

                    return;
                }
            }

            if (!hoveredSnapResolved) {
                branchPlacementStore.setSnapTarget(null);

                // Raycast the model mesh under the cursor so the second action can be mesh-to-mesh.
                const modelMeshes = modelMeshesRef.current;

                let meshHit: THREE.Intersection | null = null;
                if (modelMeshes.length > 0) {
                    const intersects = raycaster.intersectObjects(modelMeshes, false);
                    if (intersects.length > 0) {
                        meshHit = intersects[0];

                        if (placementSurface === 'interior') {
                            const cavityGeometry = modelCavityGeometryOf(meshHit.object);
                            const hitModelId = meshHit.object.userData?.modelId as string | undefined;
                            if (cavityGeometry && hitModelId) {
                                const interiorHit = findInteriorCavityHitForBranch(
                                    raycaster.ray,
                                    meshHit.object,
                                    cavityGeometry,
                                    hitModelId,
                                );
                                if (interiorHit) {
                                    meshHit = interiorHit;
                                }
                            }
                        }

                        // If the hit falls within the clipped (invisible) region,
                        // re-raycast past the clipped surface to find the visible inner wall.
                        const { clipLower, clipUpper } = getClipBounds();
                        const clipped =
                          (clipUpper != null && meshHit.point.z > clipUpper) ||
                          (clipLower != null && meshHit.point.z < clipLower);
                        if (clipped) {
                            meshHit = findClipAwareHitForBranch(
                              raycaster.ray,
                              modelMeshes,
                              clipLower,
                              clipUpper,
                              meshHit.distance,
                            );
                        }
                    }
                }

                if (meshHit && !isHoveringSupportTarget) {
                    const bPos: Vec3 = { x: meshHit.point.x, y: meshHit.point.y, z: meshHit.point.z };
                    const bNormal = calculateSmoothedNormal(meshHit);
                    const bModelId = meshHit.object.userData?.modelId || 'unknown';

                    // Disallow cross-model mesh-to-mesh links.
                    if (bModelId === modelId) {
                        const bFaceIndex = meshHit.faceIndex ?? null;
                        meshHoverRef.current = { pos: bPos, normal: bNormal, modelId: bModelId, faceIndex: bFaceIndex };

                        const dx = tipPosition.x - bPos.x;
                        const dy = tipPosition.y - bPos.y;
                        const dz = tipPosition.z - bPos.z;
                        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
                        // Which bridge type a span calls for is the registry's
                        // answer. An unknown span asks the same question at the
                        // boundary -- zero -- which names no type here.
                        const kind = selectTypeForPlacement('contactSpan', dist)
                            ?? selectTypeForPlacement('contactSpan', 0);
                        if (!kind) return;
                        meshKindRef.current = kind;

                        const meshLinkSignature = [
                            `branch:${kind}`,
                            modelId,
                            bModelId,
                            previewVecKey(tipPosition),
                            previewNormalKey(tipNormal),
                            previewVecKey(bPos),
                            previewNormalKey(bNormal),
                            tipFaceIndex ?? 'none',
                            bFaceIndex ?? 'none',
                            forcePlaceActive ? 'force' : 'normal',
                        ].join('|');

                        if (lastPreviewSignatureRef.current !== meshLinkSignature) {
                            lastPreviewSignatureRef.current = meshLinkSignature;

                            const tipMesh = resolveTipMesh();
                            const bMesh = meshHit.object instanceof THREE.Mesh ? meshHit.object : tipMesh;
                            const tipContact = resolveBranchPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
                            const bContact = resolveBranchPainterContact(bModelId, bPos, bMesh, bFaceIndex);
                            const slot0Blocked = (tipContact.blocked || bContact.blocked) && !forcePlaceActive;

                             // The registry chose the type and knows how to
                             // build it; the preview only relabels the result.
                             // Manual: the cant caps are the auto pass's, not
                             // the user's, who is aiming these two contacts.
                             const built = buildContactBridge(kind, {
                                 modelId, aPos: tipPosition, aNormal: tipNormal, bPos, bNormal,
                                 mesh: tipMesh,
                                 manual: true,
                             });
                             if (built) {
                                 const entity = built.entity as { id: string; segments: Segment[] };
                                 branchPlacementStore.setPreviewData({
                                     ...supportDataForEntity(kind, entity),
                                     id: 'preview-meshlink',
                                     startPos: entity.segments[0]?.bottomJoint?.pos ?? tipPosition,
                                     error: forcePlaceActive
                                         ? undefined
                                         : (slot0Blocked ? 'COLLISION_WITH_MODEL' : built.error as LimitationCode | undefined),
                                 });
                             }
                        }
                        return;
                    }
                }

                meshHoverRef.current = null;
                meshKindRef.current = null;
                publishPreview('branch:clear-meshlink', null);
                return;
            }
        }

        if (!knotPos) {
            publishPreview('branch:clear-no-knot', null);
            return;
        }

        const resolvedHostDiameter = hostDiameterMm ?? fallbackHostDiameterMm;

        const previewSignature = [
            'branch:free',
            modelId,
            segmentId,
            previewVecKey(knotPos),
            quantizePreviewValue(resolvedHostDiameter),
            previewVecKey(tipPosition),
            previewNormalKey(tipNormal),
            tipFaceIndex ?? 'none',
            forcePlaceActive ? 'force' : 'normal',
        ].join('|');

        if (lastPreviewSignatureRef.current !== previewSignature) {
            lastPreviewSignatureRef.current = previewSignature;

            const parentKnot: Knot = {
                id: 'preview-knot',
                parentShaftId: segmentId,
                t,
                pos: knotPos,
                diameter: resolvedHostDiameter + 0.1,
            };

            const tipMesh = resolveTipMesh();
            const tipContact = resolveBranchPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
            const slot0Blocked = tipContact.blocked && !forcePlaceActive;

            const buildResult = buildBranchData({
                tipPos: tipPosition,
                tipNormal: tipNormal,
                modelId: modelId,
                parentKnot,
                mesh: tipMesh,
            });

            branchPlacementStore.setPreviewData({
                ...buildResult.supportData,
                startPos: parentKnot.pos,
                error: forcePlaceActive
                    ? undefined
                    : (slot0Blocked ? 'COLLISION_WITH_MODEL' : buildResult.supportData.error),
            });
        }
    });

    // Handle clicks for branch creation
    useEffect(() => {
        if (!isActive || stage !== 'awaitingBase') return;

        const handleClick = (e: MouseEvent) => {
            if (e.target !== gl.domElement) return;
            if (shouldSuppressContactDiskHudPlacementCommit()) {
                e.stopPropagation();
                e.preventDefault();
                return;
            }
            const snapTarget = branchPlacementStore.getSnapTarget();
            if (!tipPosition || !tipNormal) return;

            // Always swallow clicks while awaiting the second action so the tip can't be reset.
            e.stopPropagation();
            e.preventDefault();

            if (!snapTarget) {
                const meshHover = meshHoverRef.current;
                const kind = meshKindRef.current;
                if (!meshHover || !kind) return;
                if (meshHover.modelId !== modelId) return;

                const tipMesh = resolveTipMesh();
                const bMesh = (findClosestMeshToPoint(meshHover.pos, modelMeshesRef.current) as THREE.Mesh | undefined) ?? tipMesh;
                const tipContact = resolveBranchPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
                const bContact = resolveBranchPainterContact(meshHover.modelId, meshHover.pos, bMesh, meshHover.faceIndex);
                if ((tipContact.blocked || bContact.blocked) && !forcePlaceActive) return;

                const built = buildContactBridge(kind, {
                    modelId,
                    aPos: tipPosition,
                    aNormal: tipNormal,
                    bPos: meshHover.pos,
                    bNormal: meshHover.normal,
                    mesh: tipMesh,
                    manual: true,
                });
                if (!built || (built.error && !forcePlaceActive)) return;
                const markedEntity = markPlacementSurface(kind, built.entity, placementSurface);
                const roiId = tipContact.roiId ?? bContact.roiId;
                addSupportEntityWithHistory(
                    kind,
                    (roiId ? { ...markedEntity, roiId } : markedEntity) as typeof markedEntity,
                );

                branchPlacementStore.finalize();
                meshHoverRef.current = null;
                meshKindRef.current = null;
                resetSnapping();
                clearSupportSelection();
                return;
            }

            const tipMesh = resolveTipMesh();
            const tipContact = resolveBranchPainterContact(modelId, tipPosition, tipMesh, tipFaceIndex);
            if (tipContact.blocked && !forcePlaceActive) return;

            const settings = getSettings();
            const fallbackHostDiameterMm = settings.shaft.diameterMm;
            const hostDiameterMm = snapTarget.hostDiameterMm ?? fallbackHostDiameterMm;
            if (snapTarget.t === undefined) return;

            const knotId = uuidv4();
            const segmentId = snapTarget.targetId;

            const parentKnot: Knot = {
                id: knotId,
                parentShaftId: segmentId,
                t: snapTarget.t,
                pos: snapTarget.snappedPos,
                diameter: hostDiameterMm + 0.1,
            };

            const { branch } = buildBranchData({
                tipPos: tipPosition,
                tipNormal: tipNormal,
                modelId: modelId,
                parentKnot,
                mesh: tipMesh,
            });

            console.log('[BranchPlacement] Creating branch via snap click', branch);
            const markedBranch = markPlacementSurface('branch', branch, placementSurface);
            const stampedBranch = tipContact.roiId ? { ...markedBranch, roiId: tipContact.roiId } : markedBranch;

            // One write, and one payload the registry shapes: a hand-written
            // `knot` missed the `knots` field a branch's cascade declares, so a
            // redone branch came back without the knot it hangs from.
            asOneSupportEdit(() => {
                addKnot(parentKnot);
                addSupportEntityWithHistory('branch', stampedBranch, cascadeExtras('branch', 'knots', [parentKnot]));
            });

            // finalize() resets to idle + sets justFinalized to block stale useFrame
            // from re-setting previewData before React re-renders
            branchPlacementStore.finalize();
            resetSnapping();
            clearSupportSelection();
        };

        window.addEventListener('click', handleClick, true);
        return () => window.removeEventListener('click', handleClick, true);
    }, [isActive, stage, tipPosition, tipNormal, tipFaceIndex, modelId, placementSurface, resetSnapping, resolveTipMesh, gl, forcePlaceActive]);

    // Reset snapping when deactivated
    useEffect(() => {
        if (!isActive) {
            resetSnapping();
        }
    }, [isActive, resetSnapping]);

    // Alt release should immediately cancel placement and clear preview/snap state
    useEffect(() => {
        if (!altActive && stage !== 'idle') {
            branchPlacementStore.setPreviewData(null);
            branchPlacementStore.setSnapTarget(null);
            branchPlacementStore.reset();
            resetSnapping();
        }
    }, [altActive, stage, resetSnapping]);

    return null; // This is a logic-only component
}
