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
 * one: a single film has nowhere to put the other tanks' materials.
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
  const [raised, setRaised] = React.useState<{ previousId: string; printerId: string; raiseId: number } | null>(null);
  // Per raise, not per printer, so leaving Multi-Tank again asks again.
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

    // Only *leaving* Multi-Tank raises it, so loading a saved scene under a
    // single-material profile does not flash the dialog.
    if (previous !== null && previous.materialMode === 'multiTank') {
      raiseIdRef.current += 1;
      setRaised({ previousId: previous.id, printerId: printer.id, raiseId: raiseIdRef.current });
    }
  }, [activePrinterProfile, isIncompatible]);

  // Derived, not reset by an effect: both mean nothing once compatible again.
  const raisedNow = isIncompatible && raised?.printerId === activePrinterProfile?.id ? raised : null;
  const conflict = raisedNow !== null && acknowledgedRaiseId !== raisedNow.raiseId ? raisedNow : null;

  /** Back to the previous printer, or back to Multi-Tank if it was the same one. */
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
              // The assignments stay on the models; only this raise is dismissed.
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
