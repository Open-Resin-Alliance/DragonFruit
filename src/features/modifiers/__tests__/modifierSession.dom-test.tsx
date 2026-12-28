import assert from 'node:assert/strict';
import test from 'node:test';
import { useState } from 'react';
import { useSceneCollectionManager } from '@/features/scene/useSceneCollectionManager';
import { useTransformManager } from '@/features/transform/useTransformManager';
import { useModifierSession } from '@/features/modifiers/useModifierSession';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

type Session = ReturnType<typeof useModifierSession>;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Mounts the session the way Home does. The whole point of #1140 is that this
 * takes a handful of real values rather than a ref of 17 stubs.
 */
function Probe({ onRender }: { onRender: (session: Session) => void }) {
  const scene = useSceneCollectionManager();
  const transformMgr = useTransformManager({ geom: scene.geom, activeModel: scene.activeModel ?? null });
  const [interiorView, setInteriorView] = useState(false);
  const [, setShowDamagedModelDialog] = useState(false);

  const session = useModifierSession({
    scene,
    transformMgr,
    interiorView,
    setInteriorView,
    sleep,
    persistActiveModelModifiers: (next, options) => {
      if (scene.activeModelId) scene.setModelMeshModifiers(scene.activeModelId, next, options);
    },
    showOperationError: (message) => assert.fail(message),
    setShowDamagedModelDialog,
  });

  onRender(session);
  return null;
}

async function mountSession() {
  let session: Session | null = null;
  const tree = await renderWithProviders(<Probe onRender={(next) => { session = next; }} />);
  await settle(50);
  return {
    tree,
    current: () => {
      assert.ok(session, 'the session mounted');
      return session;
    },
  };
}

test('the session exposes both managers and the shared apply overlay', async () => {
  const { tree, current } = await mountSession();
  try {
    const session = current();
    // Hollowing's surface.
    assert.equal(typeof session.handleApplyHollowing, 'function');
    assert.equal(typeof session.handleResetHollowing, 'function');
    assert.ok(session.hollowingState, 'hollowing state is present');
    // The punch side, which used to reach hollowing through the stub ref.
    assert.equal(typeof session.handleApplyHolePunch, 'function');
    assert.equal(typeof session.computeAutoHolePunchDepthMmForGeometry, 'function');
    assert.ok(Array.isArray(session.holePunchPlacements), 'placements are present');
    // The overlay the session now owns, which both sides drive.
    assert.equal(typeof session.beginFinalizing, 'function');
    assert.equal(typeof session.nextPaint, 'function');
    assert.equal(session.isFinalizing, false, 'nothing is finalizing on mount');
  } finally {
    await tree.unmount();
  }
});

test('the punch depth defaults follow the hollowing shell the session owns', async () => {
  const { tree, current } = await mountSession();
  try {
    const shell = current().hollowingState.shellThicknessMm;
    // The rule is shell + 1 mm, clamped and rounded to one decimal.
    const expected = Number(Math.min(120, Math.max(1, shell + 1)).toFixed(1));
    assert.equal(
      current().recommendedHolePunchDepthMm,
      expected,
      'the recommendation is derived from the live shell',
    );
    assert.equal(
      current().defaultHolePunchState.depthMm,
      Number(Math.min(120, Math.max(1, current().defaultHollowingState.shellThicknessMm + 1)).toFixed(1)),
      'the default comes from the default shell',
    );
  } finally {
    await tree.unmount();
  }
});

test('a hollowing settings change reaches the punch side without a stub ref', async () => {
  const { tree, current } = await mountSession();
  try {
    const before = current().recommendedHolePunchDepthMm;
    const nextShell = current().hollowingState.shellThicknessMm + 2;

    await settle(10);
    current().setHollowingState({ ...current().hollowingState, shellThicknessMm: nextShell });
    await settle(40);

    assert.equal(
      current().hollowingState.shellThicknessMm,
      nextShell,
      'the shell changed',
    );
    assert.notEqual(
      current().recommendedHolePunchDepthMm,
      before,
      'the punch recommendation followed it',
    );
    assert.equal(
      current().recommendedHolePunchDepthMm,
      Number(Math.min(120, Math.max(1, nextShell + 1)).toFixed(1)),
      'and matches the rule',
    );
  } finally {
    await tree.unmount();
  }
});

test('the shared reset state round-trips through the session', async () => {
  const { tree, current } = await mountSession();
  try {
    assert.equal(current().pendingModifierResetAction, null, 'nothing pending on mount');

    current().setPendingModifierResetAction('hollowing');
    await settle(30);
    assert.equal(current().pendingModifierResetAction, 'hollowing', 'the session holds it');

    current().setPendingModifierResetAction(null);
    await settle(30);
    assert.equal(current().pendingModifierResetAction, null, 'and clears it');
  } finally {
    await tree.unmount();
  }
});

test('the punch selection state lives on the session', async () => {
  const { tree, current } = await mountSession();
  try {
    assert.deepEqual(current().selectedHolePunchPlacementIds, [], 'empty on mount');

    current().setSelectedHolePunchPlacementIds(['placement-1']);
    await settle(30);
    assert.deepEqual(
      current().selectedHolePunchPlacementIds,
      ['placement-1'],
      'the session holds the selection',
    );

    current().setHoveredHolePunchPlacementId('placement-1');
    await settle(30);
    assert.equal(current().hoveredHolePunchPlacementId, 'placement-1');
  } finally {
    await tree.unmount();
  }
});
