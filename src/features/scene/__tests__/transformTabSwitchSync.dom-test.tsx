import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import test from 'node:test';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';

import Home from '@/app/page';
import { addPrinterProfile, getProfileStoreSnapshot, removePrinterProfile } from '@/features/profiles/profileStore';
import { hasMeaningfulTransformDiff } from '@/features/scene/selectionTransform';
import { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { useTransformManager } from '@/features/transform/useTransformManager';
import { clearHistory, getUndoCount, peekUndo, pushHistory, registerHistoryHandler } from '@/history/historyStore';
import { addRoot, getSnapshot, resetStore } from '@/supports/state';
import type { Roots } from '@/supports/types';
import { withProviders } from '@/utils/__tests__/helpers/renderDom';
import { eulerFromGlobalEuler, quaternionFromGlobalEuler } from '@/utils/rotation';

const reactGlobals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ORIGIN_PROBE = 'test:transform-tab-origin-probe';

const CUBE_STL = `solid cube
${[
  [[0, 0, 0], [10, 0, 0], [10, 10, 0]], [[0, 0, 0], [10, 10, 0], [0, 10, 0]],
  [[0, 0, 10], [10, 10, 10], [10, 0, 10]], [[0, 0, 10], [0, 10, 10], [10, 10, 10]],
  [[0, 0, 0], [10, 0, 10], [10, 0, 0]], [[0, 0, 0], [0, 0, 10], [10, 0, 10]],
  [[0, 10, 0], [10, 10, 0], [10, 10, 10]], [[0, 10, 0], [10, 10, 10], [0, 10, 10]],
  [[0, 0, 0], [0, 10, 0], [0, 10, 10]], [[0, 0, 0], [0, 10, 10], [0, 0, 10]],
  [[10, 0, 0], [10, 10, 10], [10, 10, 0]], [[10, 0, 0], [10, 0, 10], [10, 10, 10]],
].map((tri) => `facet normal 0 0 0
outer loop
${tri.map((v) => `vertex ${v.join(' ')}`).join('\n')}
endloop
endfacet`).join('\n')}
endsolid cube
`;

const domFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const blob = url.startsWith('blob:') ? resolveObjectURL(url) : undefined;
  return blob ? new Response(await blob.arrayBuffer()) : domFetch(input, init);
}) as typeof fetch;

function makeSupportRoot(id: string, modelId: string, x: number, y: number, z = 0): Roots {
  return {
    id,
    modelId,
    transform: {
      pos: { x, y, z },
      rot: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    },
    diameter: 3,
    diskHeight: 1,
    coneHeight: 2,
  };
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${label}`);
    await wait(25);
  }
}

async function dropCube(container: HTMLElement) {
  const target = Array.from(container.querySelectorAll('div')).find((element) => {
    const propsKey = Object.keys(element).find((key) => key.startsWith('__reactProps$'));
    return propsKey && typeof (element as unknown as Record<string, { onDrop?: unknown }>)[propsKey].onDrop === 'function';
  });
  assert.ok(target, 'drop target mounted');
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', {
    value: {
      files: [new File([CUBE_STL], 'cube.stl', { type: 'model/stl' })],
      types: ['Files'],
    },
  });
  target.dispatchEvent(drop);
}

function readActiveModelId(): string | null {
  pushHistory({ type: ORIGIN_PROBE, payload: null, description: { id: ORIGIN_PROBE } });
  const activeId = peekUndo()?.origin?.selection?.activeModelId ?? null;
  clearHistory();
  return activeId;
}

// i18n-ignore-start: DOM selectors against English UI labels
function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find(
    (btn) => (btn.textContent ?? '').replace(/\s+/g, ' ').trim() === text,
  );
}

function findButtonByTitle(root: ParentNode, title: string): HTMLButtonElement | undefined {
  return root.querySelector(`button[title="${title}"]`) as HTMLButtonElement | null ?? undefined;
}

function getTransformSectionInputs(container: HTMLElement, sectionTitle: 'Move' | 'Rotate'): HTMLInputElement[] {
  const header = Array.from(container.querySelectorAll('div')).find(
    (el) => el.children.length === 0 && (el.textContent ?? '').trim() === sectionTitle,
  );
  assert.ok(header, `${sectionTitle} section header mounted`);
  const card = header.parentElement?.parentElement;
  assert.ok(card, `${sectionTitle} card container mounted`);
  const inputs = Array.from(card.querySelectorAll('input'));
  assert.equal(inputs.length, 3, `${sectionTitle} card has X, Y, Z inputs`);
  return inputs;
}
// i18n-ignore-end

function setInputValue(input: HTMLInputElement, nextValue: string, options?: { blur?: boolean }) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  input.focus();
  input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  setter?.call(input, nextValue);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (options?.blur !== false) {
    input.blur();
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  }
}

test('multi-axis ZYX Euler (X=30°, Y=15°, Z=45°) round-trips through eulerFromGlobalEuler / quaternionFromGlobalEuler without XYZ drift', () => {
  const deg2rad = Math.PI / 180;
  const target = {
    x: 30 * deg2rad,
    y: 15 * deg2rad,
    z: 45 * deg2rad,
  };

  const zyxEuler = eulerFromGlobalEuler(target);
  assert.equal(zyxEuler.order, 'ZYX');

  const qGlobal = quaternionFromGlobalEuler(target);
  const qFromZyxEuler = new THREE.Quaternion().setFromEuler(zyxEuler);
  assert.ok(
    qGlobal.angleTo(qFromZyxEuler) < 1e-12,
    'eulerFromGlobalEuler and quaternionFromGlobalEuler represent identical orientation',
  );

  // Raw default THREE.Euler(x, y, z) uses 'XYZ', which drifts by > 13 degrees on (30°, 15°, 45°).
  const qWrongXyz = new THREE.Quaternion().setFromEuler(new THREE.Euler(target.x, target.y, target.z));
  assert.ok(qGlobal.angleTo(qWrongXyz) > 0.2, 'multi-axis ZYX differs meaningfully from XYZ');

  const roundTripped = new THREE.Euler().setFromQuaternion(qGlobal, 'ZYX');
  assert.ok(Math.abs(roundTripped.x - target.x) < 1e-12);
  assert.ok(Math.abs(roundTripped.y - target.y) < 1e-12);
  assert.ok(Math.abs(roundTripped.z - target.z) < 1e-12);
});

test('hasMeaningfulTransformDiff creates zero spurious flushes when clean and flags dirty transforms', async () => {
  type Scene = ReturnType<typeof useSceneCollectionManager>;
  type TransformMgr = ReturnType<typeof useTransformManager>;
  const ref: { current: { scene: Scene; transformMgr: TransformMgr } | null } = { current: null };
  const actEnvironment = reactGlobals.IS_REACT_ACT_ENVIRONMENT;
  reactGlobals.IS_REACT_ACT_ENVIRONMENT = false;

  function Probe() {
    const scene = useSceneCollectionManager();
    const transformMgr = useTransformManager({ geom: scene.geom, activeModel: scene.activeModel ?? null });
    useEffect(() => {
      ref.current = { scene, transformMgr };
    });
    return null;
  }

  const probeContainer = document.createElement('div');
  document.body.appendChild(probeContainer);
  const probeRoot = createRoot(probeContainer);
  probeRoot.render(withProviders(<Probe />));
  try {
    await waitFor(() => ref.current !== null, 'probe mounted');
    await ref.current!.scene.loadFiles([new File([CUBE_STL], 'probe-cube.stl', { type: 'model/stl' })]);
    await waitFor(() => (ref.current?.scene.models.length ?? 0) === 1, 'probe cube to load');
    await wait(60);

    const activeModel = ref.current!.scene.activeModel!;
    // Align transformHook to the loaded model's initial position.
    ref.current!.transformMgr.transformHook.setPosition(
      activeModel.transform.position.x,
      activeModel.transform.position.y,
      activeModel.transform.position.z,
    );
    ref.current!.transformMgr.transformHook.setRotation(
      activeModel.transform.rotation.x,
      activeModel.transform.rotation.y,
      activeModel.transform.rotation.z,
    );
    ref.current!.transformMgr.transformHook.setScale(
      activeModel.transform.scale.x,
      activeModel.transform.scale.y,
      activeModel.transform.scale.z,
    );
    await wait(30);

    // Even when a freshly loaded model carries THREE.Euler(..., 'XYZ') at (0, 0, 0) while
    // transformHook carries 'ZYX', clean state reports zero meaningful diff.
    assert.equal(
      hasMeaningfulTransformDiff(
        ref.current!.scene.activeModel!.transform,
        ref.current!.transformMgr.transform,
      ),
      false,
    );

    // Dirtying transformHook flags a meaningful diff immediately before persistence drains.
    ref.current!.transformMgr.transformHook.setPosition(33, -9, activeModel.transform.position.z);
    await wait(20);
    assert.equal(
      hasMeaningfulTransformDiff(
        ref.current!.scene.activeModel!.transform,
        ref.current!.transformMgr.transform,
      ),
      true,
    );
  } finally {
    probeRoot.unmount();
    probeContainer.remove();
    resetStore();
    clearHistory();
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

test('Home + PreparePanelStack single-model rotation, Reset Rotation continuation, and Prepare <-> Support tab sync', async (t) => {
  const actEnvironment = reactGlobals.IS_REACT_ACT_ENVIRONMENT;
  reactGlobals.IS_REACT_ACT_ENVIRONMENT = false;
  const unregister = registerHistoryHandler(ORIGIN_PROBE, () => true);

  const hadPrinter = getProfileStoreSnapshot().printerProfiles.length > 0;
  const seededPrinterId = hadPrinter ? null : addPrinterProfile();

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    resetStore();
    clearHistory();
    root.render(withProviders(<Home />));
    await wait(500);

    await dropCube(container);
    // i18n-ignore-start: selectors against English UI
    await waitFor(
      () => Boolean(findButtonByTitle(container, 'Build and tune supports') && !findButtonByTitle(container, 'Build and tune supports')?.disabled),
      'dropped cube to unlock Support tab',
    );
    await wait(300);

    const activeModelId = readActiveModelId();
    assert.ok(activeModelId, 'active model id exists');

    const selectTransformTool = async () => {
      const transformToolBtn = (container.querySelector('button[aria-label="Transform"]') as HTMLButtonElement | null)
        ?? findButtonByText(container, 'Transform');
      assert.ok(transformToolBtn, 'Transform tool button exists');
      transformToolBtn.click();
      await waitFor(() => Boolean(findButtonByText(container, 'Reset Rotation')), 'TransformControls to mount');
    };

    await selectTransformTool();

    await t.test('multi-axis rotation persists across Prepare -> Support -> Prepare with zero pose jump and zero support re-fire', async () => {
      const [rotX, rotY, rotZ] = getTransformSectionInputs(container, 'Rotate');
      setInputValue(rotX, '30');
      await wait(40);
      setInputValue(rotY, '15');
      await wait(40);
      setInputValue(rotZ, '45');
      await wait(80);

      assert.equal(rotX.value, '30');
      assert.equal(rotY.value, '15');
      assert.equal(rotZ.value, '45');

      const supportTabBtn = findButtonByTitle(container, 'Build and tune supports')!;
      supportTabBtn.click();
      await wait(120);

      // Place a support in Support mode at an off-axis world point.
      addRoot(makeSupportRoot('tab-sync-root', activeModelId, 14, -6, 0));
      const undoBeforeReturn = getUndoCount();

      const prepareTabBtn = findButtonByTitle(container, 'Arrange model and transforms')!;
      prepareTabBtn.click();
      await waitFor(() => Boolean(findButtonByText(container, 'Reset Rotation')), 'return to Prepare TransformControls');
      await wait(100);

      const [afterRotX, afterRotY, afterRotZ] = getTransformSectionInputs(container, 'Rotate');
      assert.equal(afterRotX.value, '30', 'X rotation had zero pose jump');
      assert.equal(afterRotY.value, '15', 'Y rotation had zero pose jump');
      assert.equal(afterRotZ.value, '45', 'Z rotation had zero pose jump');

      const rootPos = getSnapshot().roots['tab-sync-root']?.transform.pos;
      assert.ok(rootPos, 'support root remains attached');
      assert.ok(Math.abs(rootPos.x - 14) < 1e-9, 'zero transformSupportsForModel re-fire on X');
      assert.ok(Math.abs(rootPos.y - (-6)) < 1e-9, 'zero transformSupportsForModel re-fire on Y');
      assert.ok(Math.abs(rootPos.z) < 1e-9, 'zero transformSupportsForModel re-fire on Z');
      assert.equal(getUndoCount(), undoBeforeReturn, 'returning to Prepare records no spurious history');
    });

    await t.test('single-model Reset Rotation prompts destructive support confirmation, continues on confirm, and commits synchronously before immediate tab switch', async () => {
      const resetRotBtn = findButtonByText(container, 'Reset Rotation');
      assert.ok(resetRotBtn, 'Reset Rotation button mounted');
      resetRotBtn.click();
      await wait(80);

      const modal = document.querySelector('[aria-label="Destructive Transform"]');
      assert.ok(modal, 'single-model Reset Rotation with non-zero X/Y opens Destructive Transform dialog');

      // Before confirmation, rotation and support remain untouched.
      const [pendingX, pendingY, pendingZ] = getTransformSectionInputs(container, 'Rotate');
      assert.equal(pendingX.value, '30');
      assert.equal(pendingY.value, '15');
      assert.equal(pendingZ.value, '45');
      assert.ok(getSnapshot().roots['tab-sync-root'], 'support still present before confirmation');

      const confirmBtn = findButtonByText(modal, 'Delete & Continue');
      assert.ok(confirmBtn, 'Delete & Continue button mounted');
      confirmBtn.click();
      await wait(80);

      assert.equal(document.querySelector('[aria-label="Destructive Transform"]'), null);
      assert.equal(getSnapshot().roots['tab-sync-root'], undefined, 'support deleted on confirm');
      const [resetX, resetY, resetZ] = getTransformSectionInputs(container, 'Rotate');
      assert.equal(resetX.value, '0');
      assert.equal(resetY.value, '0');
      assert.equal(resetZ.value, '0');

      // Now rotate without supports, then click Reset Rotation + Support tab synchronously in the same tick.
      setInputValue(resetX, '30');
      await wait(40);
      setInputValue(resetZ, '45');
      await wait(60);

      const resetBtnImmediate = findButtonByText(container, 'Reset Rotation')!;
      const supportTabBtn = findButtonByTitle(container, 'Build and tune supports')!;
      resetBtnImmediate.click();
      supportTabBtn.click();
      await wait(120);

      const prepareTabBtn = findButtonByTitle(container, 'Arrange model and transforms')!;
      prepareTabBtn.click();
      await waitFor(() => Boolean(findButtonByText(container, 'Reset Rotation')), 'TransformControls remounted');
      await wait(80);

      const [afterImmediateX, afterImmediateY, afterImmediateZ] = getTransformSectionInputs(container, 'Rotate');
      assert.equal(afterImmediateX.value, '0', 'Reset Rotation persisted synchronously across immediate tab switch');
      assert.equal(afterImmediateY.value, '0');
      assert.equal(afterImmediateZ.value, '0');
    });

    await t.test('switching Prepare -> Support flushes dirty transformMgr position instead of swallowing it with suppressTransformPersistenceCycles', async () => {
      const [moveX] = getTransformSectionInputs(container, 'Move');
      const supportTabBtn = findButtonByTitle(container, 'Build and tune supports')!;

      // Edit Move X (single-model setPosition updates transformMgr.transform) without waiting for passive persistence,
      // then switch immediately to Support.
      setInputValue(moveX, '42', { blur: false });
      supportTabBtn.click();
      await wait(120);

      // Attach a support at X = 42 while in Support mode: if the model store was flushed to X = 42,
      // returning to Prepare keeps Move X = 42 and moving to X = 52 shifts the support by +10 (to 52),
      // whereas a swallowed X = 0 store state would snap back to 0 or shift the support by +52 (to 94).
      addRoot(makeSupportRoot('dirty-flush-root', activeModelId, 42, 0, 0));

      const prepareTabBtn = findButtonByTitle(container, 'Arrange model and transforms')!;
      prepareTabBtn.click();
      await waitFor(() => Boolean(findButtonByText(container, 'Reset Rotation')), 'TransformControls remounted after dirty flush');
      await wait(80);

      const [moveXAfterReturn] = getTransformSectionInputs(container, 'Move');
      assert.equal(moveXAfterReturn.value, '42', 'dirty Move X flushed on Prepare -> Support and re-synced on return');

      setInputValue(moveXAfterReturn, '52');
      await wait(100);

      const shiftedRootX = getSnapshot().roots['dirty-flush-root']?.transform.pos.x ?? NaN;
      assert.ok(
        Math.abs(shiftedRootX - 52) < 1e-4,
        `expected support root to move by +10 to 52, got ${shiftedRootX}`,
      );
    });
    // i18n-ignore-end
  } finally {
    root.unmount();
    container.remove();
    unregister();
    resetStore();
    clearHistory();
    if (seededPrinterId) {
      removePrinterProfile(seededPrinterId);
    }
    reactGlobals.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});
