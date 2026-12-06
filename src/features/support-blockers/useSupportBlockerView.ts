import React from 'react';
import { getSupportBlockerView, subscribeSupportBlockers, type SupportBlockerView } from '@/supports/autoSupport/supportBlockers';

/** The blocker store as React draws it; a new object on every change. */
export function useSupportBlockerView(): SupportBlockerView {
  return React.useSyncExternalStore(subscribeSupportBlockers, getSupportBlockerView, getSupportBlockerView);
}
