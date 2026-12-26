import type { MessageDescriptor } from '@lingui/core';
import { SUPPORT_EDIT_REPLACE } from './actionTypes';
import { pushSupportDelta } from './supportDelta';
import { getSnapshot, type SupportState } from '../state';

export interface SupportEditHistorySnapshot {
  support: SupportState;
}

export function captureSupportEditSnapshot(): SupportEditHistorySnapshot {
  return { support: getSnapshot() };
}

/**
 * Records a whole-state support edit as the entities it changed. An edit that
 * changed nothing is dropped.
 */
export function pushSupportEditHistory(
  description: MessageDescriptor,
  before: SupportEditHistorySnapshot,
  after: SupportEditHistorySnapshot,
) {
  pushSupportDelta(SUPPORT_EDIT_REPLACE, before.support, after.support, description);
}
