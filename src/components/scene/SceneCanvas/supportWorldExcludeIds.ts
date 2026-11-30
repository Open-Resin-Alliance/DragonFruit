/**
 * Model ids whose supports a world-space support layer must not draw.
 *
 * Hidden models belong on this list: their meshes unmount, so a world layer
 * that still includes them would leave their supports floating on the plate.
 */

export type SupportWorldExcludeInput = {
  models: readonly { id: string; visible: boolean }[];
  multiGizmoSupportPreviewIds?: readonly string[];
  arrangeSupportPreviewModelIds?: readonly string[];
  duplicateSourceSupportPreviewModelId?: string | null;
  renderDuplicateSourceSupportGhostPreview?: boolean;
  attachActiveModelSupports?: boolean;
  activeModelId?: string | null;
};

export function collectSupportWorldExcludeModelIds(
  input: SupportWorldExcludeInput,
): string[] {
  const ids: string[] = [...(input.multiGizmoSupportPreviewIds ?? [])];
  if (input.arrangeSupportPreviewModelIds && input.arrangeSupportPreviewModelIds.length > 0) {
    ids.push(...input.arrangeSupportPreviewModelIds);
  }
  if (
    input.renderDuplicateSourceSupportGhostPreview
    && input.duplicateSourceSupportPreviewModelId
  ) {
    ids.push(input.duplicateSourceSupportPreviewModelId);
  }
  if (input.attachActiveModelSupports && input.activeModelId) {
    ids.push(input.activeModelId);
  }
  for (const model of input.models) {
    if (!model.visible) ids.push(model.id);
  }
  return Array.from(new Set(ids));
}

export type SupportProxyExcludeInput = {
  hiddenModelIds: readonly string[];
  multiGizmoSupportPreviewIds?: readonly string[];
  activeModelId?: string | null;
};

/**
 * Model ids the world layer skips while the active model's supports are drawn
 * in their own attached layer: multi-gizmo previews, the active model, and
 * hidden models.
 */
export function collectSupportProxyExcludeModelIds(
  input: SupportProxyExcludeInput,
): string[] {
  const ids: string[] = [...(input.multiGizmoSupportPreviewIds ?? [])];
  if (input.activeModelId) ids.push(input.activeModelId);
  ids.push(...input.hiddenModelIds);
  return Array.from(new Set(ids));
}
