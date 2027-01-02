import React from 'react';
import * as THREE from 'three';
import type { ModelTransform } from '@/hooks/useModelTransform';
import type { MirrorAxis } from '@/features/mirror/types';
import { bakeWithFlips } from '@/features/mirror/logic/bakeWithFlips';
import {
  buildMirrorSupportTransforms,
  reflectTransformAcrossWorldAxis,
} from '@/features/mirror/logic/buildMirrorSupportTransforms';
import { getSnapshot as getSupportSnapshot, transformSupportsForModel } from '@/supports/state';
import { diffSupportStates } from '@/supports/history/supportDelta';
import type { SupportState } from '@/supports/types';
import { computePreciseModelWorldBounds } from '@/utils/modelBounds';
import { quaternionFromGlobalEuler } from '@/utils/rotation';
import { withCleanup } from '@/utils/compilerControlFlow';
import { loadTauriCore } from '@/utils/tauriMeshBridge';
import { isTauriRuntime } from '@/utils/tauriRuntime';
import { suppressHistoryPushes } from '@/history/historyStore';
import type { GeometryWithBounds } from '@/hooks/useStlGeometry';
import { cloneTransform, emptySceneDelta, type SceneDelta } from '@/features/scene/sceneHistoryDelta';
import type { LoadedModel, useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import type { useTransformManager } from '@/features/transform/useTransformManager';
import { mirrorGeometryResident } from '@/features/mirror/logic/mirrorGeometryResident';
import {
  mirrorModelLabel,
} from '@/features/scene/sceneHistoryLabels';

export type MirrorSession = {
  modelId: string;
  flips: { x: boolean; y: boolean; z: boolean };
  initialTransform: ModelTransform;
  previewTransform: ModelTransform;
  initialGeometry: GeometryWithBounds;
  /** Supports before the first flip: X/Y flips move them during the preview. */
  initialSupportState: SupportState;
  /** Source linkage before the first flip: baking clears it, and undo puts it back. */
  initialSourcePath?: string | null;
  initialOriginalRef?: LoadedModel['originalRef'];
};

/**
 * The display mesh reflected with the model, AO included: a reflection keeps every edge and
 * every occluder, and waiting for a fresh refine and bake drew the model white for a moment
 * after every flip. Undefined when there is none, or when reflecting fails and the display
 * mesh is derived afresh.
 *
 * Outside the hook because the React Compiler skips a hook with a conditional inside a
 * try/catch.
 */
function reflectDisplayGeometry(session: MirrorSession): THREE.BufferGeometry | undefined {
  const sourceDisplay = session.initialGeometry.displayGeometry;
  if (!sourceDisplay) return undefined;
  try {
    return bakeWithFlips(sourceDisplay, session.flips) ?? undefined;
  } catch (error) {
    console.warn('[Mirror] reflecting the display mesh failed, deriving it afresh:', error);
    return undefined;
  }
}

const MIRROR_AXES: readonly MirrorAxis[] = ['x', 'y', 'z'];

/** The session's mirror as a history step: the transform and supports, and the axes to rebake. */
function mirrorSessionDelta(session: MirrorSession, finalizedTransform: ModelTransform): SceneDelta {
  const delta: SceneDelta = {
    ...emptySceneDelta(),
    changed: [{
      id: session.modelId,
      before: {
        transform: cloneTransform(session.initialTransform),
        sourcePath: session.initialSourcePath ?? null,
        originalRef: session.initialOriginalRef,
      },
      after: {
        transform: cloneTransform(finalizedTransform),
        sourcePath: null,
        originalRef: undefined,
      },
    }],
    mirror: { modelId: session.modelId, axes: MIRROR_AXES.filter((axis) => session.flips[axis]) },
  };
  if (!session.flips.z) {
    const support = diffSupportStates(session.initialSupportState, getSupportSnapshot());
    if (support.length > 0) delta.support = support;
  }
  return delta;
}

/** The session's mesh and display mesh reflected in the native mesh store. */
async function bakeMirrorResident(session: MirrorSession): Promise<{
  geometry: THREE.BufferGeometry;
  displayGeometry: THREE.BufferGeometry | undefined;
}> {
  const core = await loadTauriCore();
  if (!core) throw new Error('the native mesh store is not available');
  const axes = MIRROR_AXES.filter((axis) => session.flips[axis]);
  const sourceDisplay = session.initialGeometry.displayGeometry;
  const [geometry, displayGeometry] = await Promise.all([
    mirrorGeometryResident(core, session.initialGeometry.geometry, axes),
    sourceDisplay
      ? mirrorGeometryResident(core, sourceDisplay, axes).catch((error: unknown) => {
        console.warn('[Mirror] reflecting the display mesh failed, deriving it afresh:', error);
        return undefined;
      })
      : undefined,
  ]);
  return { geometry, displayGeometry };
}

export type UseMirrorManagerOptions = {
  scene: ReturnType<typeof useSceneCollectionManager>;
  transformMgr: ReturnType<typeof useTransformManager>;
  /** scene.mode === 'prepare' && transformMgr.transformMode === 'mirror' */
  mirrorToolActive: boolean;
  /**
   * The live mirror session; `.current` is non-null while one is open. Owned by
   * the caller, which reads it in effects declared before this hook is called.
   */
  mirrorSessionRef: React.RefObject<MirrorSession | null>;
  suppressTransformPersistenceCycles: (cycles?: number) => void;
  requestDestructiveTransformSupportDeletionWithContinuation: (
    operationLabel: string,
    onContinue: () => void,
  ) => boolean;
};

export type UseMirrorManagerResult = {
  handleMirror: (axis: MirrorAxis) => void;
  /** Cancels any pending deferred bake and commits it synchronously now. */
  flushPendingBake: () => void;
};

/** Owns the world-space mirror tool: live preview reflection, deferred
 *  off-thread geometry baking, and session finalization. */
export function useMirrorManager({
  scene,
  transformMgr,
  mirrorToolActive,
  mirrorSessionRef,
  suppressTransformPersistenceCycles,
  requestDestructiveTransformSupportDeletionWithContinuation,
}: UseMirrorManagerOptions): UseMirrorManagerResult {
  // `mirrorSessionRef` is owned by the caller (see UseMirrorManagerOptions); the
  // two refs below keep the bake callbacks off a stale `scene`.
  const latestModelsRef = React.useRef(scene.models);
  const activeModelIdRef = React.useRef(scene.activeModelId);
  React.useLayoutEffect(() => {
    latestModelsRef.current = scene.models;
    activeModelIdRef.current = scene.activeModelId;
  }, [scene.models, scene.activeModelId]);
  const mirrorPrevToolActiveRef = React.useRef(false);
  const mirrorLocalOriginRef = React.useRef(new THREE.Vector3(0, 0, 0));
  // Tracks a pending deferred bake so we can cancel/flush it on mode switch.
  const pendingBakeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // Tracks an in-flight bake worker so it can be terminated on flush.
  const pendingBakeWorkerRef = React.useRef<Worker | null>(null);
  // Bumped to discard a native bake in flight.
  const residentBakeGenerationRef = React.useRef(0);

  const syncTransformManagerToTransform = React.useCallback((nextTransform: ModelTransform) => {
    // Keep transform-manager state aligned with raw mirror updates so the
    // persistence bridge cannot write a stale transform back into the model.
    suppressTransformPersistenceCycles(8);
    transformMgr.transformHook.setPosition(
      nextTransform.position.x,
      nextTransform.position.y,
      nextTransform.position.z,
    );
    transformMgr.transformHook.setRotation(
      nextTransform.rotation.x,
      nextTransform.rotation.y,
      nextTransform.rotation.z,
    );
    transformMgr.transformHook.setScale(
      nextTransform.scale.x,
      nextTransform.scale.y,
      nextTransform.scale.z,
    );
  }, [suppressTransformPersistenceCycles, transformMgr.transformHook]);

  // One step for the whole session: the baked geometry and its transform land together,
  // and undo returns to the model as it was before the first flip, not to the preview. The
  // step records the axes rather than the meshes; undo mirrors the model again.
  const commitMirror = React.useCallback((
    session: MirrorSession,
    baked: THREE.BufferGeometry,
    displayGeometry: THREE.BufferGeometry | undefined,
    finalizedTransform: ModelTransform,
    axisLabel: string,
  ) => {
    const release = suppressHistoryPushes();
    const replaced = withCleanup(() => scene.replaceModelGeometry(session.modelId, baked, mirrorModelLabel(axisLabel), {
      // Z deletes the supports up front, behind its own confirmation.
      includeSupportState: !session.flips.z,
      transformAfter: finalizedTransform,
      historyBefore: { transform: session.initialTransform, supportState: session.initialSupportState },
      displayGeometry,
    }), release);
    if (!replaced) {
      baked.dispose();
      displayGeometry?.dispose();
      return;
    }
    scene.pushSceneDelta(mirrorSessionDelta(session, finalizedTransform), mirrorModelLabel(axisLabel), session.modelId);
    if (activeModelIdRef.current === session.modelId) {
      syncTransformManagerToTransform(finalizedTransform);
    }
  }, [scene, syncTransformManagerToTransform]);

  const finalizeMirrorSession = React.useCallback(() => {
    const session = mirrorSessionRef.current;
    mirrorSessionRef.current = null;
    if (!session) return;

    const { flips, previewTransform, initialGeometry } = session;
    const anyFlip = flips.x || flips.y || flips.z;

    if (!anyFlip) {
      // Net-zero session (e.g. user clicked X twice). Nothing to commit.
      return;
    }

    let baked: THREE.BufferGeometry | null = null;
    try {
      baked = bakeWithFlips(initialGeometry.geometry, flips);
    } catch (error) {
      console.error('[Mirror] bakeWithFlips threw during finalize, preserving live mirrored state:', error);
      return;
    }
    if (!baked) {
      return;
    }

    // Preserve mirrored orientation while converting from reflected preview
    // transform to baked geometry: finalTransform * bakedGeometry == previewTransform * sourceGeometry.
    const bakeLocalMatrix = new THREE.Matrix4().identity();
    const bakeLocalElements = bakeLocalMatrix.elements;
    bakeLocalElements[0] = flips.x ? -1 : 1;
    bakeLocalElements[5] = flips.y ? -1 : 1;
    bakeLocalElements[10] = flips.z ? -1 : 1;

    const previewMatrix = new THREE.Matrix4().compose(
      previewTransform.position.clone(),
      quaternionFromGlobalEuler(previewTransform.rotation),
      previewTransform.scale.clone(),
    );
    const finalizedMatrix = previewMatrix.clone().multiply(bakeLocalMatrix);
    const finalizedPosition = new THREE.Vector3();
    const finalizedQuaternion = new THREE.Quaternion();
    const finalizedScale = new THREE.Vector3();
    finalizedMatrix.decompose(finalizedPosition, finalizedQuaternion, finalizedScale);
    const finalizedTransform: ModelTransform = {
      position: finalizedPosition,
      rotation: new THREE.Euler().setFromQuaternion(finalizedQuaternion, 'ZYX'),
      scale: finalizedScale,
    };

    const axes = [flips.x && 'X', flips.y && 'Y', flips.z && 'Z'].filter(Boolean).join(', ');
    commitMirror(session, baked, reflectDisplayGeometry(session), finalizedTransform, axes);
  }, [commitMirror, mirrorSessionRef]);

  // Schedules baking off the main thread via a Web Worker so the visual mirror
  // renders instantly. Cancels any in-flight worker/timer so rapid successive
  // clicks only trigger one bake pass. The session stays alive until the worker
  // completes (or flushPendingBake terminates it) so flushPendingBake can still
  // call finalizeMirrorSession as a synchronous fallback.
  const scheduleBake = React.useCallback(() => {
    // Cancel any previously scheduled bake.
    if (pendingBakeTimerRef.current !== null) {
      clearTimeout(pendingBakeTimerRef.current);
      pendingBakeTimerRef.current = null;
    }
    if (pendingBakeWorkerRef.current) {
      pendingBakeWorkerRef.current.terminate();
      pendingBakeWorkerRef.current = null;
    }

    const session = mirrorSessionRef.current;
    if (!session) return;

    const { flips, previewTransform, initialGeometry } = session;
    const anyFlip = flips.x || flips.y || flips.z;
    if (!anyFlip) {
      // Net-zero session: clear without baking.
      mirrorSessionRef.current = null;
      return;
    }

    // Compute the finalised transform on the main thread (pure matrix math, fast).
    const bakeLocalMatrix = new THREE.Matrix4().identity();
    const ble = bakeLocalMatrix.elements;
    ble[0] = flips.x ? -1 : 1;
    ble[5] = flips.y ? -1 : 1;
    ble[10] = flips.z ? -1 : 1;
    const previewMatrix = new THREE.Matrix4().compose(
      previewTransform.position.clone(),
      quaternionFromGlobalEuler(previewTransform.rotation),
      previewTransform.scale.clone(),
    );
    const finalizedMatrix = previewMatrix.clone().multiply(bakeLocalMatrix);
    const fPos = new THREE.Vector3();
    const fQuat = new THREE.Quaternion();
    const fScale = new THREE.Vector3();
    finalizedMatrix.decompose(fPos, fQuat, fScale);
    const finalizedTransform: ModelTransform = {
      position: fPos,
      rotation: new THREE.Euler().setFromQuaternion(fQuat, 'ZYX'),
      scale: fScale,
    };

    const axisLabel = [flips.x && 'X', flips.y && 'Y', flips.z && 'Z'].filter(Boolean).join(', ');

    if (isTauriRuntime()) {
      residentBakeGenerationRef.current += 1;
      const generation = residentBakeGenerationRef.current;
      const current = () => residentBakeGenerationRef.current === generation && mirrorSessionRef.current === session;
      void bakeMirrorResident(session).then(({ geometry, displayGeometry }) => {
        if (!current()) return;
        mirrorSessionRef.current = null;
        commitMirror(session, geometry, displayGeometry, finalizedTransform, axisLabel);
      }).catch((error: unknown) => {
        if (!current()) return;
        console.error('[Mirror] native bake failed – falling back to synchronous bake', error);
        finalizeMirrorSession();
      });
      return;
    }

    // Snapshot the geometry arrays needed by the worker.
    const source = initialGeometry.geometry;
    const posAttr = source.getAttribute('position') as THREE.BufferAttribute | undefined;
    const idxAttr = source.getIndex();
    if (!posAttr || !idxAttr) {
      // Nothing the worker can bake – fall back to synchronous bake.
      finalizeMirrorSession();
      return;
    }

    // Slice (memcpy) the arrays we need to modify; the originals stay on the
    // main thread so the session geometry remains intact for flush fallback.
    const positions = (posAttr.array as Float32Array).slice();
    const indices = (idxAttr.array as Uint16Array | Uint32Array).slice();
    const posItemSize = posAttr.itemSize;
    const axes: number[] = [];
    if (flips.x) axes.push(0);
    if (flips.y) axes.push(1);
    if (flips.z) axes.push(2);

    const worker = new Worker(
      new URL('@/features/mirror/workers/bakeMirrorWorker', import.meta.url),
      { type: 'module' },
    );
    pendingBakeWorkerRef.current = worker;

    worker.postMessage({ positions, indices, posItemSize, axes }, [positions.buffer, indices.buffer]);

    worker.onmessage = (e: MessageEvent) => {
      // Discard result if a newer bake/flush already took over.
      if (pendingBakeWorkerRef.current !== worker) {
        worker.terminate();
        return;
      }
      pendingBakeWorkerRef.current = null;
      worker.terminate();

      // Clear the session now that the worker has committed the bake.
      mirrorSessionRef.current = null;

      const { positions: bp, indices: bi } = e.data as {
        positions: Float32Array;
        indices: Uint16Array | Uint32Array;
      };

      // Reconstruct a Three.js geometry from the worker-returned arrays.
      // We avoid a full geometry.clone() – only the modified arrays were
      // copied; all other per-vertex attributes (baked AO, etc.) are shared
      // by reference from the source (safe since they are never modified).
      const baked = new THREE.BufferGeometry();
      baked.setAttribute('position', new THREE.BufferAttribute(bp, posItemSize));
      baked.setIndex(new THREE.BufferAttribute(bi, 1));
      for (const g of source.groups) {
        baked.addGroup(g.start, g.count, g.materialIndex);
      }
      const srcAttrs = source.attributes;
      for (const name of Object.keys(srcAttrs)) {
        if (name === 'position') continue;
        baked.setAttribute(name, srcAttrs[name] as THREE.BufferAttribute);
      }
      baked.computeBoundingBox();
      baked.computeBoundingSphere();

      commitMirror(session, baked, reflectDisplayGeometry(session), finalizedTransform, axisLabel);
    };

    worker.onerror = () => {
      if (pendingBakeWorkerRef.current !== worker) return;
      pendingBakeWorkerRef.current = null;
      worker.terminate();
      console.error('[Mirror] bake worker failed – falling back to synchronous bake');
      finalizeMirrorSession();
    };
  }, [commitMirror, finalizeMirrorSession, mirrorSessionRef]);

  // Cancels any pending deferred bake (timer or worker) and runs it
  // synchronously now. Used when exiting mirror mode so geometry is committed
  // before the tool switch fires.
  const flushPendingBake = React.useCallback(() => {
    residentBakeGenerationRef.current += 1;
    if (pendingBakeTimerRef.current !== null) {
      clearTimeout(pendingBakeTimerRef.current);
      pendingBakeTimerRef.current = null;
    }
    if (pendingBakeWorkerRef.current) {
      pendingBakeWorkerRef.current.terminate();
      pendingBakeWorkerRef.current = null;
    }
    finalizeMirrorSession();
  }, [finalizeMirrorSession]);

  React.useEffect(() => {
    const wasActive = mirrorPrevToolActiveRef.current;
    mirrorPrevToolActiveRef.current = mirrorToolActive;
    if (wasActive && !mirrorToolActive) {
      flushPendingBake();
    }
  }, [mirrorToolActive, flushPendingBake]);

  React.useEffect(() => () => {
    if (pendingBakeTimerRef.current !== null) {
      clearTimeout(pendingBakeTimerRef.current);
      pendingBakeTimerRef.current = null;
    }
    if (pendingBakeWorkerRef.current) {
      pendingBakeWorkerRef.current.terminate();
      pendingBakeWorkerRef.current = null;
    }
  }, []);

  const handleMirror = React.useCallback((axis: MirrorAxis) => {
    const modelId = scene.activeModelId;
    if (!modelId) return;
    if (!latestModelsRef.current.some((m) => m.id === modelId)) return;

    // Finalize any prior session that was for a different model first.
    if (mirrorSessionRef.current && mirrorSessionRef.current.modelId !== modelId) {
      flushPendingBake();
    }

    const performMirror = () => {
      const liveModel = latestModelsRef.current.find((m) => m.id === modelId);
      if (!liveModel) return;

      const hadActiveSession = mirrorSessionRef.current !== null && mirrorSessionRef.current.modelId === modelId;
      if (!hadActiveSession) {
        if (mirrorSessionRef.current) flushPendingBake();
        mirrorSessionRef.current = {
          modelId,
          flips: { x: false, y: false, z: false },
          initialTransform: {
            position: liveModel.transform.position.clone(),
            rotation: liveModel.transform.rotation.clone(),
            scale: liveModel.transform.scale.clone(),
          },
          previewTransform: {
            position: liveModel.transform.position.clone(),
            rotation: liveModel.transform.rotation.clone(),
            scale: liveModel.transform.scale.clone(),
          },
          initialGeometry: liveModel.geometry,
          initialSupportState: getSupportSnapshot(),
          initialSourcePath: liveModel.sourcePath ?? null,
          initialOriginalRef: liveModel.originalRef,
        };
      }

      const session = mirrorSessionRef.current;
      if (!session) return;

      const baseTransform = hadActiveSession ? session.previewTransform : liveModel.transform;

      session.flips[axis] = !session.flips[axis];

      // Reflect the model's transform across the world-space axis through the
      // model's tight vertex-level world bbox center. This produces a true
      // world-space mirror regardless of the model's existing rotation/asymmetry.
      const worldPivot = computePreciseModelWorldBounds(
        liveModel.geometry,
        baseTransform,
      ).getCenter(new THREE.Vector3());

      const nextTransform = reflectTransformAcrossWorldAxis(
        baseTransform,
        mirrorLocalOriginRef.current,
        axis,
        worldPivot,
      );
      session.previewTransform = {
        position: nextTransform.position.clone(),
        rotation: nextTransform.rotation.clone(),
        scale: nextTransform.scale.clone(),
      };

      // For X/Y also push supports through the same reflection. Z deletes
      // supports up-front via the destructive modal.
      if (axis !== 'z') {
        const supportTransforms = buildMirrorSupportTransforms({
          current: baseTransform,
          modelLocalBboxCenter: mirrorLocalOriginRef.current.clone(),
          axis,
          worldPivotOverride: worldPivot,
        });
        if (supportTransforms) {
          transformSupportsForModel(modelId, supportTransforms.before, supportTransforms.after);
        }
      }

      scene.setModelTransformRaw(modelId, nextTransform);
      syncTransformManagerToTransform(nextTransform);

      // Schedule baking in the next task so the visual mirror renders
      // immediately. The session stays alive until the bake completes.
      // On mode switch, flushPendingBake() will cancel and run synchronously.
      scheduleBake();
    };

    if (axis === 'z') {
      const proceedNow = requestDestructiveTransformSupportDeletionWithContinuation('Mirror Z', performMirror);
      if (proceedNow) performMirror();
    } else {
      performMirror();
    }
  }, [scene, requestDestructiveTransformSupportDeletionWithContinuation, flushPendingBake, scheduleBake, syncTransformManagerToTransform, mirrorSessionRef]);

  return { handleMirror, flushPendingBake };
}
