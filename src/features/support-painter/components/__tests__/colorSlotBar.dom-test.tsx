import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import {
  DEFAULT_COLOR_SLOTS,
  createDefaultSlotConfigs,
  type ColorSlot,
  type ColorSlotIndex,
} from '../../core/types';
import { ColorSlotBar } from '../ColorSlotBar';

test('ColorSlotBar renders Slots 0-4 by default, reveals Slot 6 via overflow +, and triggers Edit Stack / visibility / lock', async () => {
  const selectedCalls: ColorSlotIndex[] = [];
  const visibleCalls: ColorSlotIndex[] = [];
  const lockCalls: ColorSlotIndex[] = [];
  const editCalls: ColorSlotIndex[] = [];
  const configs = createDefaultSlotConfigs();

  const tree = await renderWithProviders(
    <ColorSlotBar
      slots={DEFAULT_COLOR_SLOTS}
      activeSlotId={1}
      slotConfigs={configs}
      slotStats={{
        0: { faceCount: 14 },
        1: { faceCount: 1250 },
      }}
      onSelectSlot={(id) => selectedCalls.push(id)}
      onToggleVisible={(id) => visibleCalls.push(id)}
      onToggleLocked={(id) => lockCalls.push(id)}
      onEditStack={(id) => editCalls.push(id)}
    />,
  );

  try {
    for (let i = 0; i <= 4; i++) {
      assert.ok(tree.container.querySelector(`[data-testid="color-slot-${i}"]`), `slot ${i} should render by default`);
      assert.equal(tree.container.querySelector(`[data-testid="slot-hotkey-${i}"]`)?.textContent, `[${i}]`);
    }
    for (let i = 5; i <= 9; i++) {
      assert.equal(tree.container.querySelector(`[data-testid="color-slot-${i}"]`), null, `slot ${i} should be hidden initially`);
    }

    assert.equal(tree.container.querySelector('[data-testid="color-slot-1"]')?.getAttribute('aria-selected'), 'true');
    assert.equal(tree.container.querySelector('[data-testid="slot-face-count-1"]')?.textContent, '1.3k');

    // Click overflow + and reveal/select Slot 6
    const overflowBtn = tree.container.querySelector('[data-testid="color-slot-overflow-btn"]') as HTMLButtonElement;
    assert.ok(overflowBtn, 'overflow + button should render when slots 5-9 are hidden');
    await act(async () => { overflowBtn.click(); });
    const item6 = tree.container.querySelector('[data-testid="color-slot-overflow-item-6"]') as HTMLButtonElement;
    assert.ok(item6, 'overflow menu should list Slot 6');
    await act(async () => { item6.click(); });
    assert.ok(tree.container.querySelector('[data-testid="color-slot-6"]'), 'Slot 6 must render after reveal');
    assert.deepEqual(selectedCalls, [6]);

    // Active slot summary row: visibility, lock, and Edit Stack... CTA
    await act(async () => {
      (tree.container.querySelector('[data-testid="slot-visible-1"]') as HTMLButtonElement).click();
      (tree.container.querySelector('[data-testid="slot-lock-1"]') as HTMLButtonElement).click();
      (tree.container.querySelector('[data-testid="edit-slot-stack-btn"]') as HTMLButtonElement).click();
    });
    assert.deepEqual(visibleCalls, [1]);
    assert.deepEqual(lockCalls, [1]);
    assert.deepEqual(editCalls, [1]);

    // Double-click slot chip opens Edit Stack for that slot
    await act(async () => {
      tree.container.querySelector('[data-testid="color-slot-3"]')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    assert.deepEqual(editCalls, [1, 3]);
  } finally {
    await tree.unmount();
  }
});

test('ColorSlotBar auto-reveals populated or customized Slot 7 without clicking overflow +', async () => {
  const configs = createDefaultSlotConfigs();
  const customSlots: ColorSlot[] = DEFAULT_COLOR_SLOTS.map((slot) =>
    slot.id === 8 ? { ...slot, name: 'Custom Renamed 8' } : slot,
  );

  const tree = await renderWithProviders(
    <ColorSlotBar
      slots={customSlots}
      activeSlotId={1}
      slotConfigs={configs}
      slotStats={{ 7: { faceCount: 42 } }}
      onSelectSlot={() => {}}
    />,
  );

  try {
    assert.ok(tree.container.querySelector('[data-testid="color-slot-7"]'), 'populated Slot 7 should auto-reveal');
    assert.ok(tree.container.querySelector('[data-testid="color-slot-8"]'), 'customized Slot 8 should auto-reveal');
    assert.equal(tree.container.querySelector('[data-testid="color-slot-5"]'), null, 'default empty Slot 5 remains hidden');
  } finally {
    await tree.unmount();
  }
});

test('ColorSlotBar reflects custom Slot 0 blockerBufferMm standoff badge', async () => {
  const customSlots: ColorSlot[] = DEFAULT_COLOR_SLOTS.map((slot) =>
    slot.id === 0 ? { ...slot, blockerBufferMm: 0.5 } : slot,
  );

  const tree = await renderWithProviders(
    <ColorSlotBar
      slots={customSlots}
      activeSlotId={0}
      onSelectSlot={() => {}}
    />,
  );

  try {
    const standoff = tree.container.querySelector('[data-testid="blocker-standoff-badge"]');
    assert.match(standoff?.textContent ?? '', /0[.,]5\s*mm/);
    const slot0 = tree.container.querySelector('[data-testid="color-slot-0"]');
    assert.equal(slot0?.getAttribute('aria-selected'), 'true');
  } finally {
    await tree.unmount();
  }
});
