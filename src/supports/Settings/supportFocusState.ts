import type { SupportMode } from '@/supports/types';

type FocusableModel = {
  id: string;
  visible: boolean;
};

const INITIAL_FOCUS = true;
let singleObjectFocus = INITIAL_FOCUS;
const listeners = new Set<() => void>();

export function getSupportSingleObjectFocus(): boolean {
  return singleObjectFocus;
}

export function getSupportSingleObjectFocusServerSnapshot(): boolean {
  return INITIAL_FOCUS;
}

export function subscribeSupportSingleObjectFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setSupportSingleObjectFocus(enabled: boolean): void {
  if (singleObjectFocus === enabled) return;
  singleObjectFocus = enabled;
  for (const listener of listeners) listener();
}

export function toggleSupportSingleObjectFocus(): boolean {
  setSupportSingleObjectFocus(!singleObjectFocus);
  return singleObjectFocus;
}

export function resetSupportSingleObjectFocusForTest(): void {
  setSupportSingleObjectFocus(INITIAL_FOCUS);
}

export function resolveSupportEntryFocus(
  selectedModelIds: readonly string[],
  validModelIds: ReadonlySet<string>,
): boolean {
  const validSelected = new Set<string>();
  for (const id of selectedModelIds) {
    if (validModelIds.has(id)) validSelected.add(id);
  }
  return validSelected.size <= 1;
}

export function resolveSupportFocusedModelId(
  models: readonly FocusableModel[],
  selectedModelIds: readonly string[],
  activeModelId: string | null,
): string | null {
  const byId = new Map(models.map((model) => [model.id, model] as const));

  if (activeModelId) {
    const active = byId.get(activeModelId);
    if (active && (selectedModelIds.length === 0 || selectedModelIds.includes(activeModelId))) {
      return activeModelId;
    }
  }

  for (const id of selectedModelIds) {
    const model = byId.get(id);
    if (model?.visible) return id;
  }

  for (const id of selectedModelIds) {
    if (byId.has(id)) return id;
  }

  const firstVisible = models.find((model) => model.visible);
  if (firstVisible) return firstVisible.id;

  return models[0]?.id ?? null;
}

export function resolveSupportBatchTargetModelIds(
  models: readonly FocusableModel[],
  selectedModelIds: readonly string[],
  activeModelId: string | null,
  singleObjectFocus: boolean,
): string[] {
  const byId = new Map(models.map((model) => [model.id, model] as const));
  if (singleObjectFocus) {
    const active = activeModelId ? byId.get(activeModelId) : undefined;
    if (active?.visible) return [active.id];
    for (const id of selectedModelIds) {
      if (byId.get(id)?.visible) return [id];
    }
    const firstVisible = models.find((model) => model.visible);
    return firstVisible ? [firstVisible.id] : [];
  }
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const id of selectedModelIds) {
    if (seen.has(id)) continue;
    const model = byId.get(id);
    if (model?.visible) {
      seen.add(id);
      targets.push(id);
    }
  }
  if (targets.length === 0 && activeModelId) {
    const active = byId.get(activeModelId);
    if (active?.visible) targets.push(activeModelId);
  }
  return targets;
}

export function shouldAutoDisableSupportFocusForSelection(
  mode: SupportMode,
  nextSelectedCount: number,
): boolean {
  return mode === 'support' && nextSelectedCount > 1;
}
