import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DEFAULT_SUPPORT_STUDIO_MODE,
    loadSupportStudioMode,
    saveSupportStudioMode,
} from '../Settings/supportStudioMode';

function installMemoryLocalStorage(seed: Record<string, string> = {}): Map<string, string> {
    const store = new Map<string, string>(Object.entries(seed));
    const stub: Storage = {
        get length() {
            return store.size;
        },
        key: (index: number) => [...store.keys()][index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
            store.set(key, String(value));
        },
        removeItem: (key: string) => {
            store.delete(key);
        },
        clear: () => {
            store.clear();
        },
    };
    Object.defineProperty(globalThis, 'localStorage', { value: stub, configurable: true, writable: true });
    return store;
}

test('Support Studio opens on Automatic until the user picks a half', () => {
    const store = installMemoryLocalStorage();
    try {
        assert.equal(DEFAULT_SUPPORT_STUDIO_MODE, 'automatic', 'the factory default is Automatic');
        assert.equal(loadSupportStudioMode(), 'automatic', 'no stored value -> the default');

        saveSupportStudioMode('manual');
        assert.equal(store.get('dragonfruit:support-studio-mode:v1'), 'manual');
        assert.equal(loadSupportStudioMode(), 'manual', 'the last choice survives');

        saveSupportStudioMode('automatic');
        assert.equal(loadSupportStudioMode(), 'automatic', 'and switching back is remembered too');
    } finally {
        Reflect.deleteProperty(globalThis, 'localStorage');
    }
});

test('a stored value that is not a mode falls back to Automatic', () => {
    installMemoryLocalStorage({ 'dragonfruit:support-studio-mode:v1': 'sideways' });
    try {
        assert.equal(loadSupportStudioMode(), 'automatic');
    } finally {
        Reflect.deleteProperty(globalThis, 'localStorage');
    }
});
