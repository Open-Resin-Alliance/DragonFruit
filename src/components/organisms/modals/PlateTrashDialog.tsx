import React from 'react';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import { plateTrashAction, type PlateFrame, type PlateMember, type PlateTrashAction } from '@/features/scene/plates/plateLayout';

export type PlateTrashDialogHandle = {
  /** The bin beside the build plate. Acts at once when nothing would be lost. */
  requestTrash: (plateId: string) => void;
};

export type PlateTrashDialogProps<M extends PlateMember & { id: string }> = {
  plates: readonly { id: string }[];
  models: readonly M[];
  frames: readonly PlateFrame[];
  removePlate: (plateId: string) => void;
  deleteModels: (modelIds: string[]) => void;
};

/**
 * The bin's confirmation. It holds the decision `plateTrashAction` returned, so
 * the plate it asks about is the plate it acts on even if the active plate
 * changes while it is open.
 */
function PlateTrashDialogInner<M extends PlateMember & { id: string }>(
  { plates, models, frames, removePlate, deleteModels }: PlateTrashDialogProps<M>,
  ref: React.Ref<PlateTrashDialogHandle>,
) {
  const { _ } = useLingui();
  const [pending, setPending] = React.useState<PlateTrashAction | null>(null);

  const apply = React.useCallback((action: PlateTrashAction) => {
    if (action.intent === 'delete') {
      // The bed goes with what is on it; `removePlate` carries the models away
      // rather than leaving them behind on a plate that is gone.
      removePlate(action.plateId);
      return;
    }
    // Straight to `deleteModels`, deliberately not through
    // `dispatchDeleteModelAction`: that resolves *the selection*, or one
    // fallback model, and never "the plate" — so routing a clear through it
    // deleted whatever happened to be selected (or nothing, with no active
    // model) while looking like it worked.
    deleteModels(action.modelIds);
  }, [removePlate, deleteModels]);

  React.useImperativeHandle(ref, () => ({
    requestTrash: (plateId: string) => {
      const action = plateTrashAction({ plates, plateId, models, frames });
      if (!action) return;
      if (!action.confirm) {
        apply(action);
        return;
      }
      setPending(action);
    },
  }), [plates, models, frames, apply]);

  const isDelete = pending?.intent === 'delete';

  return (
    <StructuredDialogModal
      open={pending !== null}
      ariaLabel={isDelete
        ? _(msg`Confirm deleting the plate`)
        : _(msg`Confirm clearing the build plate`)}
      title={isDelete ? _(msg`Delete this plate?`) : _(msg`Clear Build Plate?`)}
      // Undo does bring them back, unlike the app's other destructive confirmation,
      // so it says that instead of "this can't be undone".
      subtitle={_(msg`Undo brings the models back`)}
      icon={<Trash2 className="h-4 w-4" />}
      iconTone={isDelete ? 'danger' : 'warning'}
      closeAriaLabel={_(msg`Close clear-plate confirmation`)}
      onClose={() => setPending(null)}
      actions={(
        <>
          <Button variant="secondary" onClick={() => setPending(null)}>
            {_(msg`Cancel`)}
          </Button>
          <Button
            variant="tinted-danger"
            className="inline-flex items-center justify-center gap-1.5"
            onClick={() => {
              const action = pending;
              setPending(null);
              if (action) apply(action);
            }}
          >
            <Trash2 className="w-3.5 h-3.5" />
            {isDelete ? _(msg`Delete plate`) : _(msg`Clear Plate`)}
          </Button>
        </>
      )}
    >
      <div className="space-y-2">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {isDelete
            ? _(msg`The models on this plate are deleted with it.`)
            : _(msg`Are you sure you want to remove every model from the plate?`)}
        </p>
      </div>
    </StructuredDialogModal>
  );
}

export const PlateTrashDialog = React.forwardRef(PlateTrashDialogInner) as <
  M extends PlateMember & { id: string },
>(
  props: PlateTrashDialogProps<M> & { ref?: React.Ref<PlateTrashDialogHandle> },
) => React.ReactElement;
