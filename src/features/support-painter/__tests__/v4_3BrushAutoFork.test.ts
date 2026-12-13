import assert from 'node:assert/strict';
import test from 'node:test';
import { useSupportPainterStore } from '../state/store';
import { FORK_BRUSH_GEOMETRY_KEYS } from '../state/brushAutoFork';

test('V4.3-C2 brush auto-fork: editing brush geometry on built-in enforcer slot forks to Custom Slot 10 cloning stack (D1) and syncs custom slot brush on further edits', () => {
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId('autofork-m1');

  // Start on built-in Slot 7 (Medium Foundation, mixed-footing = 3 stages)
  assert.equal(useSupportPainterStore.getState().activeSlotId, 7);
  const srcOps = useSupportPainterStore.getState().slotConfigs[7].operations;
  assert.equal(srcOps.length, 3);

  // Change brush geometry (shape -> circle, radius -> 1.4) -> auto-forks to Custom Slot 10
  useSupportPainterStore.getState().updateBrush({ shape: 'circle', radiusMm: 1.4 });
  const afterFork = useSupportPainterStore.getState();
  assert.equal(afterFork.activeSlotId, 10, 'must fork to Custom Slot 1 (id 10)');
  assert.equal(afterFork.activePresetBrushId, null);
  assert.equal(afterFork.activeBrushName, null);
  assert.equal(afterFork.brush.shape, 'circle');
  assert.equal(afterFork.brush.radiusMm, 1.4);

  const slot10 = afterFork.slots.find((s) => s.id === 10)!;
  assert.equal(slot10.presetId, 'mixed-footing');
  assert.equal(slot10.stackConfigured, false, 'forked custom slot stays stackConfigured=false until configured');
  assert.equal(slot10.associatedBrush?.shape, 'circle');
  assert.equal(slot10.associatedBrush?.radiusMm, 1.4);

  // D1: Cloned stack stages from Slot 7
  const cfg10 = afterFork.slotConfigs[10];
  assert.equal(cfg10.operations.length, srcOps.length);
  assert.equal(cfg10.supportPresetId, afterFork.slotConfigs[7].supportPresetId);
  assert.equal(cfg10.autoBrace, afterFork.slotConfigs[7].autoBrace);
  assert.notEqual(cfg10.operations[0], srcOps[0], 'cloned stage must not share object ref');

  // Further geometry edit while on Custom Slot 10 updates Slot 10 in-place without forking to 11
  useSupportPainterStore.getState().updateBrush({ radiusMm: 2.2 });
  const afterSecondEdit = useSupportPainterStore.getState();
  assert.equal(afterSecondEdit.activeSlotId, 10, 'must NOT re-fork when already on custom slot');
  assert.equal(afterSecondEdit.slots.find((s) => s.id === 10)?.associatedBrush?.radiusMm, 2.2);

  // Switching to Slot 2 and back to Slot 10 restores Slot 10 brush (circle, 2.2mm)
  useSupportPainterStore.getState().selectPresetBrush('structure');
  assert.equal(useSupportPainterStore.getState().activeSlotId, 2);
  assert.equal(useSupportPainterStore.getState().brush.shape, 'smartFill');
  useSupportPainterStore.getState().setActiveSlotId(10);
  assert.equal(useSupportPainterStore.getState().brush.shape, 'circle');
  assert.equal(useSupportPainterStore.getState().brush.radiusMm, 2.2);

  // Switching to built-in Slot 4 (Path Follow) and changing radius forks to next unused Custom Slot 11
  useSupportPainterStore.getState().selectPresetBrush('path-follow');
  assert.equal(useSupportPainterStore.getState().activeSlotId, 4);
  useSupportPainterStore.getState().updateBrush({ radiusMm: 1.8 });
  assert.equal(useSupportPainterStore.getState().activeSlotId, 11);
  assert.equal(useSupportPainterStore.getState().slots.find((s) => s.id === 11)?.presetId, 'path-follow');

  useSupportPainterStore.getState().resetAllPainterState();
});

test('V4.3-C2 brush auto-fork (D3): global toggles & Support Blocker (Slot 0) never auto-fork, and no-op geometry patches do not fork', () => {
  const store = useSupportPainterStore.getState();
  store.resetAllPainterState();
  store.setCurrentModelId('autofork-m2');

  useSupportPainterStore.getState().selectPresetBrush('heavy-anchor');
  assert.equal(useSupportPainterStore.getState().activeSlotId, 1);

  // Global stroke toggles do NOT fork
  useSupportPainterStore.getState().updateBrush({ overhangOnly: true, overhangAngleDeg: 55 });
  useSupportPainterStore.getState().updateBrush({ infillSlivers: false, infillHoles: false });
  useSupportPainterStore.getState().updateBrush({ useMacroNormals: true, smartSurface: false });
  useSupportPainterStore.getState().updateBrush({ toolMode: 'erase' });
  useSupportPainterStore.getState().updateBrush({ blockerBufferMm: 0.4 });
  assert.equal(useSupportPainterStore.getState().activeSlotId, 1, 'global toggles must never fork');

  // No-op patch with identical shape does NOT fork
  useSupportPainterStore.getState().updateBrush({ shape: 'smartFill' });
  assert.equal(useSupportPainterStore.getState().activeSlotId, 1, 'no-op geometry patch must not fork');

  // Support Blocker (Slot 0) geometry edits update in-place without forking
  useSupportPainterStore.getState().selectPresetBrush('support-blocker');
  assert.equal(useSupportPainterStore.getState().activeSlotId, 0);
  useSupportPainterStore.getState().updateBrush({ shape: 'sphere', radiusMm: 2.5 });
  assert.equal(useSupportPainterStore.getState().activeSlotId, 0, 'Support Blocker must never auto-fork');
  assert.equal(useSupportPainterStore.getState().brush.shape, 'sphere');
  assert.equal(useSupportPainterStore.getState().brush.radiusMm, 2.5);

  // Verify FORK_BRUSH_GEOMETRY_KEYS contains expected 13 geometry keys
  assert.equal(FORK_BRUSH_GEOMETRY_KEYS.length, 13);
  assert.equal(FORK_BRUSH_GEOMETRY_KEYS.includes('overhangOnly'), false);
  assert.equal(FORK_BRUSH_GEOMETRY_KEYS.includes('infillSlivers'), false);

  useSupportPainterStore.getState().resetAllPainterState();
});
