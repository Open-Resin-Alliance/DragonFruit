import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { renderWithProviders } from '@/utils/__tests__/helpers/renderDom';
import { DEFAULT_COLOR_SLOTS, type ColorSlot, type ColorSlotIndex } from '../../core/types';
import { ColorSlotBar } from '../ColorSlotBar';

test('ColorSlotBar renders all 10 slots, face badges, selection, visibility and lock toggles', async () => {
  const selectedCalls: ColorSlotIndex[] = [];
  const visibleCalls: ColorSlotIndex[] = [];
  const lockCalls: ColorSlotIndex[] = [];

  const tree = await renderWithProviders(
    <ColorSlotBar
      slots={DEFAULT_COLOR_SLOTS}
      activeSlotId={1}
      slotStats={{
        0: { faceCount: 14 },
        1: { faceCount: 1250 },
      }}
      onSelectSlot={(id) => selectedCalls.push(id)}
      onToggleVisible={(id) => visibleCalls.push(id)}
      onToggleLocked={(id) => lockCalls.push(id)}
    />,
  );

  try {
    for (let i = 0; i < 10; i++) {
      const btn = tree.container.querySelector(`[data-testid="color-slot-${i}"]`);
      assert.ok(btn, `slot ${i} should render`);
      const hotkey = tree.container.querySelector(`[data-testid="slot-hotkey-${i}"]`);
      assert.equal(hotkey?.textContent, `[${i}]`);
    }

    const slot1 = tree.container.querySelector('[data-testid="color-slot-1"]');
    assert.equal(slot1?.getAttribute('aria-selected'), 'true');

    const count1 = tree.container.querySelector('[data-testid="slot-face-count-1"]');
    assert.equal(count1?.textContent, '1.3k');

    await act(async () => {
      (tree.container.querySelector('[data-testid="color-slot-3"]') as HTMLButtonElement).click();
      (tree.container.querySelector('[data-testid="color-slot-0"]') as HTMLButtonElement).click();
    });
    assert.deepEqual(selectedCalls, [3, 0]);

    await act(async () => {
      (tree.container.querySelector('[data-testid="slot-visible-2"]') as HTMLButtonElement).click();
      (tree.container.querySelector('[data-testid="slot-lock-2"]') as HTMLButtonElement).click();
    });
    assert.deepEqual(visibleCalls, [2]);
    assert.deepEqual(lockCalls, [2]);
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
