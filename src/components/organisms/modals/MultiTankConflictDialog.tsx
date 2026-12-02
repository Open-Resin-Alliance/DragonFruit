import React from 'react';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Trans } from '@lingui/react/macro';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/atoms';
import { StructuredDialogModal } from '@/components/ui/StructuredDialogModal';
import {
  getActivePrinterProfile,
  getProfileStoreServerSnapshot,
  getProfileStoreSnapshot,
  setActivePrinterProfile,
  subscribeToProfileStore,
  updatePrinterProfile,
} from '@/features/profiles/profileStore';
import { sceneUsesMultiTankMaterials } from '@/features/profiles/tankMaterials';

export type MultiTankConflictDialogProps = {
  models: readonly {
    materialProfileId?: string | null;
    bodyMaterialProfileIds?: ReadonlyArray<string | null | undefined>;
  }[];
};

/**
 * A scene authored for a Multi-Tank printer cannot print on a single-material
 * one: its bodies carry tank assignments that a single film has nowhere to put.
 * Switching printers raises this instead of letting the mismatch reach slicing.
 */
export function MultiTankConflictDialog({ models }: MultiTankConflictDialogProps) {
  const { _ } = useLingui();
  const profileState = React.useSyncExternalStore(
    subscribeToProfileStore,
    getProfileStoreSnapshot,
    getProfileStoreServerSnapshot,
  );
  const activePrinterProfile = React.useMemo(() => getActivePrinterProfile(profileState), [profileState]);
  const sceneUsesMultiTank = React.useMemo(() => sceneUsesMultiTankMaterials(models), [models]);

  const previousPrinterRef = React.useRef<{ id: string; materialMode?: string } | null>(null);
  // The printer to go back to, and the one the warning was raised for.
  const [raised, setRaised] = React.useState<{ previousId: string; printerId: string; raiseId: number } | null>(null);
  // The raise this was accepted for, not just the printer: returning to a
  // compatible printer and leaving Multi-Tank again is a new raise, so it asks
  // again rather than staying silent for the rest of the session.
  const [acknowledgedRaiseId, setAcknowledgedRaiseId] = React.useState(0);
  const raiseIdRef = React.useRef(0);

  const isIncompatible = Boolean(
    activePrinterProfile
    && activePrinterProfile.materialMode !== 'multiTank'
    && sceneUsesMultiTank,
  );

  React.useEffect(() => {
    const printer = activePrinterProfile;
    const previous = previousPrinterRef.current;
    previousPrinterRef.current = printer
      ? { id: printer.id, materialMode: printer.materialMode }
      : null;
    if (!printer || !isIncompatible) return;

    // Only *leaving* Multi-Tank raises the warning — by switching printers or by
    // editing this profile's material mode. Loading a saved scene under a
    // single-material profile must not flash the dialog before the scene puts its
    // own printer back.
    if (previous !== null && previous.materialMode === 'multiTank') {
      raiseIdRef.current += 1;
      setRaised({ previousId: previous.id, printerId: printer.id, raiseId: raiseIdRef.current });
    }
  }, [activePrinterProfile, isIncompatible]);

  // Both values mean nothing once the printer is compatible again, so the dialog
  // derives its state instead of an effect clearing them on that transition.
  const raisedNow = isIncompatible && raised?.printerId === activePrinterProfile?.id ? raised : null;
  const conflict = raisedNow !== null && acknowledgedRaiseId !== raisedNow.raiseId ? raisedNow : null;

  /**
   * Undo the incompatible choice: go back to the printer that was active, or —
   * when the same profile's material mode was the change — switch that profile
   * back to Multi-Tank.
   */
  const keepMultiTankPrinter = React.useCallback(() => {
    setRaised(null);
    const previousId = conflict?.previousId;
    if (!previousId) return;
    if (previousId !== activePrinterProfile?.id) {
      setActivePrinterProfile(previousId);
      return;
    }
    updatePrinterProfile(previousId, { materialMode: 'multiTank' });
  }, [activePrinterProfile?.id, conflict?.previousId]);

  return (
    <StructuredDialogModal
      open={conflict !== null}
      ariaLabel={_(msg`Multi-Material scene on a single-material printer`)}
      title={_(msg`This scene is made for a multi-material printer`)}
      subtitle={_(msg`Its materials stay hidden until you switch back`)}
      icon={<AlertTriangle className="h-4 w-4" />}
      iconTone="warning"
      closeAriaLabel={_(msg`Keep the Multi-Tank printer`)}
      onClose={keepMultiTankPrinter}
      actions={(
        <>
          <Button
            variant="secondary"
            onClick={keepMultiTankPrinter}
          >
            <Trans>Cancel</Trans>
          </Button>
          <Button
            variant="tinted-accent"
            onClick={() => {
              // Non-destructive: the assignments stay on the models and come back
              // when a Multi-Tank printer is selected again. Only this raise is
              // acknowledged, so the dialog does not re-open for the same choice.
              if (conflict) setAcknowledgedRaiseId(conflict.raiseId);
            }}
          >
            <Trans>Continue</Trans>
          </Button>
        </>
      )}
    >
      <div className="space-y-2">
        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          <Trans>
            Its materials are split across several tanks, which the printer selected
            now cannot print. The assignments stay with the scene and its models are
            shown in their normal colour while this printer is selected.
          </Trans>
        </p>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          <Trans>
            Switch to a multi-material printer later and the assignments come back.
          </Trans>
        </p>
      </div>
    </StructuredDialogModal>
  );
}
