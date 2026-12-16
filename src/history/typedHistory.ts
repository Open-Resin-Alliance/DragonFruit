import type { MessageDescriptor } from '@lingui/core';
import { pushHistory, registerHistoryDiscard, registerHistoryHandler } from './historyStore';
import type { HistoryDirection } from './types';

/** The undo/redo toast's name for each of a domain's action types. */
export type HistoryLabels<M> = { [K in keyof M & string]: MessageDescriptor };

export interface TypedHistory<M> {
  /**
   * Push an entry whose payload must match its action type. The toast names it by
   * `description` when given, else by the domain's label for its type.
   */
  push<K extends keyof M & string>(
    action: { type: K; payload: M[K]; description?: MessageDescriptor },
    options?: { payloadOwned?: boolean; bytes?: number },
  ): void;
  /** Register a handler that receives its action's payload already narrowed. */
  register<K extends keyof M & string>(
    type: K,
    handler: (payload: M[K], direction: HistoryDirection) => boolean | void,
  ): () => void;
}

export interface TypedHistoryOptions<M> {
  /** Called with each entry of this domain the store drops for good; see `registerHistoryDiscard`. */
  onDiscard?: (type: keyof M & string, payload: M[keyof M & string]) => void;
}

/**
 * A typed façade over the untyped history store for one domain's action→payload
 * map `M`. It binds each action type to its payload — so a push can't drift from
 * the handler that inverts it — and confines the store-boundary cast the untyped
 * store forces to this one place, instead of once per handler.
 *
 * `labels` names every action type, so an entry pushed without a description
 * still reaches the toast in the user's language, and a new type cannot be
 * declared without one.
 */
export function createTypedHistory<M>(labels: HistoryLabels<M>, options?: TypedHistoryOptions<M>): TypedHistory<M> {
  const onDiscard = options?.onDiscard;
  if (onDiscard) {
    for (const type of Object.keys(labels) as (keyof M & string)[]) {
      registerHistoryDiscard(type, (action) => onDiscard(type, action.payload as M[keyof M & string]));
    }
  }
  return {
    push(action, pushOptions) {
      pushHistory({
        ...action,
        description: action.description ?? labels[action.type],
        ...(pushOptions?.payloadOwned ? { payloadOwned: true } : {}),
        ...(pushOptions?.bytes !== undefined ? { bytes: pushOptions.bytes } : {}),
      });
    },
    register(type, handler) {
      return registerHistoryHandler(type, (action, direction) =>
        handler(action.payload as M[typeof type], direction),
      );
    },
  };
}
