import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createPreset,
    deletePreset,
    isPresetDirtyForSettings,
    savePreset,
    setActivePreset,
} from '../presets';
import { getSettings, setSettings, updateTipProfile } from '../state';
import { createDefaultSettings } from '../types';

function installMemoryLocalStorage(): Map<string, string> {
    const store = new Map<string, string>();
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

function removeMemoryLocalStorage(): void {
    delete (globalThis as { localStorage?: unknown }).localStorage;
}

test('B2-Fix5b: user-created preset round-trips tip.coneAngle*, joint, and meshToMesh symmetrically', () => {
    const prev = getSettings();
    const store = installMemoryLocalStorage();
    let customId: string | null = null;
    try {
        const base = createDefaultSettings();
        setSettings({
            ...base,
            tip: {
                ...base.tip,
                coneAngleMode: 'locked',
                coneAngleDeg: 54,
                adaptiveConeAngleOffsetDeg: 42,
            },
            joint: {
                ...base.joint,
                ballDiameterMm: 0.95,
            },
            meshToMesh: {
                ...base.meshToMesh,
                stickVsTwigCutoffMm: 14.5,
            },
        });

        const custom = createPreset('B2-Fix5b Custom Rig');
        customId = custom.id;
        assert.equal(custom.isBuiltIn, false);
        assert.equal(isPresetDirtyForSettings(custom.id, getSettings()), false);

        // Mutate cone angle and mesh-to-mesh cutoff -> user-created preset must report dirty
        updateTipProfile({ coneAngleMode: 'adaptive', coneAngleDeg: 35, adaptiveConeAngleOffsetDeg: 60 });
        setSettings({
            ...getSettings(),
            meshToMesh: { stickVsTwigCutoffMm: 8.0 },
        });
        assert.equal(
            isPresetDirtyForSettings(custom.id, getSettings()),
            true,
            'mutating coneAngle* / meshToMesh marks user-created preset dirty',
        );

        // Switch away to built-in structure tier, then back to user-created preset
        setActivePreset('structure');
        setActivePreset(custom.id);
        const restored = getSettings();
        assert.equal(restored.tip.coneAngleMode, 'locked');
        assert.equal(restored.tip.coneAngleDeg, 54);
        assert.equal(restored.tip.adaptiveConeAngleOffsetDeg, 42);
        assert.equal(restored.joint.ballDiameterMm, 0.95);
        assert.equal(restored.meshToMesh.stickVsTwigCutoffMm, 14.5);
        assert.equal(isPresetDirtyForSettings(custom.id, restored), false);
        assert.ok(store.has('support-settings'));
    } finally {
        if (customId) deletePreset(customId);
        setActivePreset('structure');
        setSettings(prev);
        removeMemoryLocalStorage();
    }
});

test('B2-Fix5b: savePreset on active user-created preset persists coneAngle* & meshToMesh to support-settings', () => {
    const prev = getSettings();
    const store = installMemoryLocalStorage();
    let customId: string | null = null;
    try {
        setSettings(createDefaultSettings());
        const custom = createPreset('B2-Fix5b Save Flush');
        customId = custom.id;

        store.clear();
        setSettings({
            ...getSettings(),
            tip: {
                ...getSettings().tip,
                coneAngleMode: 'locked',
                coneAngleDeg: 48,
            },
            meshToMesh: { stickVsTwigCutoffMm: 16.0 },
        });
        assert.equal(isPresetDirtyForSettings(custom.id, getSettings()), true);

        savePreset(custom.id);
        assert.equal(isPresetDirtyForSettings(custom.id, getSettings()), false);

        const raw = store.get('support-settings');
        assert.ok(raw, 'savePreset on active preset flushes support-settings');
        const parsed = JSON.parse(raw) as { tip: { coneAngleDeg: number }; meshToMesh: { stickVsTwigCutoffMm: number } };
        assert.equal(parsed.tip.coneAngleDeg, 48);
        assert.equal(parsed.meshToMesh.stickVsTwigCutoffMm, 16.0);
    } finally {
        if (customId) deletePreset(customId);
        setActivePreset('structure');
        setSettings(prev);
        removeMemoryLocalStorage();
    }
});

test('B2-Fix5b: built-in factory tiers still preserve 4R-1 coneAngleMode independence', () => {
    const prev = getSettings();
    installMemoryLocalStorage();
    try {
        setSettings(createDefaultSettings());
        updateTipProfile({ coneAngleMode: 'locked', coneAngleDeg: 52, adaptiveConeAngleOffsetDeg: 45 });

        setActivePreset('anchor');
        assert.equal(getSettings().tip.coneAngleMode, 'locked');
        assert.equal(getSettings().tip.coneAngleDeg, 52);
        assert.equal(getSettings().tip.adaptiveConeAngleOffsetDeg, 45);
        setActivePreset('structure');
        assert.equal(isPresetDirtyForSettings('structure', getSettings()), false);
    } finally {
        setActivePreset('structure');
        setSettings(prev);
        removeMemoryLocalStorage();
    }
});
