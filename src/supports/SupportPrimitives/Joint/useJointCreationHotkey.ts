import { useEffect } from 'react';
import { jointCreationStore } from './jointCreationState';
import { useActionActive } from '@/hotkeys/hotkeyStore';

export function useJointCreationHotkey(mode: string, options?: { disabled?: boolean }) {
    const disabled = options?.disabled ?? false;
    const jointCreationActive = useActionActive('SUPPORTS', 'JOINT_CREATION');
    useEffect(() => {
        if (disabled || mode !== 'support') {
            jointCreationStore.setIsActive(false);
            return;
        }
        jointCreationStore.setIsActive(jointCreationActive);
        return () => {
            jointCreationStore.setIsActive(false);
        };
    }, [disabled, mode, jointCreationActive]);
}
