import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import React, { act, useState } from 'react';

import { AutoSupportSettingsBody } from '@/components/controls/autoSupport/AutoSupportSettingsBody';
import { createDefaultAutoSupportSettings, type AutoSupportSettings } from '@/supports/autoSupport/settings';
import { DEFAULT_SIDEBAR_PANEL, setActiveSidebarPanel } from '@/supports/Settings/sidebarPanels';
import {
    getSettings,
    setSettings,
    updateDevToolsEnabled,
} from '@/supports/Settings/state';
import { SupportSidebar } from '@/supports/Settings/SupportSidebar';
import { createDefaultSettings } from '@/supports/Settings/types';
import { renderWithProviders, settle } from '@/utils/__tests__/helpers/renderDom';

function AutoSupportHarness({
    initial,
    presetLocked = false,
    initialTab = 'stability',
    onDraftChange,
}: {
    initial?: AutoSupportSettings;
    presetLocked?: boolean;
    /** A tab is named explicitly so these tests do not depend on the default. */
    initialTab?: 'structure' | 'detection' | 'stability' | 'advanced';
    onDraftChange: (draft: AutoSupportSettings) => void;
}) {
    const [draft, setDraft] = useState<AutoSupportSettings>(() => initial ?? createDefaultAutoSupportSettings());

    const handleSetDraft: React.Dispatch<React.SetStateAction<AutoSupportSettings>> = (updater) => {
        setDraft((prev) => {
            const next = typeof updater === 'function' ? updater(prev) : updater;
            onDraftChange(next);
            return next;
        });
    };

    return (
        <AutoSupportSettingsBody
            draft={draft}
            setDraft={handleSetDraft}
            debugSimpleRender={false}
            onToggleDebugSimpleRender={() => {}}
            diagnostics={{ debugSupportOriginColors: false, debugSkipAutoBracing: false, debugConsolidatedIslandTint: false, debugSlenderProtrusionOverlay: false }}
            onToggleDiagnostic={() => {}}
            debugMode={false}
            onToggleDebugMode={() => {}}
            presetLocked={presetLocked}
            initialTab={initialTab}
        />
    );
}

function findLeafCapOrbitSwitch(container: HTMLElement): HTMLButtonElement {
    const buttons = [...container.querySelectorAll('button[role="switch"]')] as HTMLButtonElement[];
    const match = buttons.find((btn) => btn.closest('label')?.textContent?.includes('Leaf Cap Orbiting'));
    assert.ok(match, 'Leaf Cap Orbiting switch must render');
    return match;
}

function findFieldHelpLabel(switchBtn: HTMLButtonElement): string {
    const helpEl = switchBtn.closest('label')?.querySelector('[aria-label]') as HTMLElement | null;
    assert.ok(helpEl, 'help tooltip icon must render inside field label');
    return helpEl.getAttribute('aria-label') ?? '';
}

/** The switch and the preset dropdown were removed; neither may come back. */
function assertNoNormalSynthesisControls(container: HTMLElement): void {
    assert.equal(
        container.innerHTML.includes('Smooth Contact Normals'),
        false,
        'contact normals are always synthesized; there is no switch for it',
    );
    assert.equal(
        container.querySelector('[aria-label="Normal Preset"]'),
        null,
        'the mode is fixed to bisector; there is no preset dropdown',
    );
    assert.equal(
        container.querySelector('[aria-label="Normal Synthesis Preset"]'),
        null,
        'the sidebar preset dropdown must be gone too',
    );
}

function findLabelNumberInput(container: HTMLElement, labelText: string): HTMLInputElement | null {
    const labels = [...container.querySelectorAll('label, div')];
    for (const el of labels) {
        const directLabel = el.querySelector(':scope > span, :scope > div');
        if (directLabel?.textContent?.trim() === labelText) {
            const input = el.querySelector('input');
            if (input instanceof HTMLInputElement) return input;
        }
    }
    return null;
}

beforeEach(() => {
    localStorage.clear();
    setSettings(createDefaultSettings());
    setActiveSidebarPanel(DEFAULT_SIDEBAR_PANEL);
});

afterEach(() => {
    localStorage.clear();
    setSettings(createDefaultSettings());
    setActiveSidebarPanel(DEFAULT_SIDEBAR_PANEL);
});

test('AutoSupportSettingsBody toggles Leaf Cap Orbiting and renders no normal-synthesis switch or preset', async () => {
    let latestDraft = createDefaultAutoSupportSettings();
    const tree = await renderWithProviders(
        <AutoSupportHarness
            initialTab="stability"
            onDraftChange={(next) => {
                latestDraft = next;
            }}
        />,
    );

    try {
        const orbitToggle = findLeafCapOrbitSwitch(tree.container);
        assert.equal(orbitToggle.getAttribute('aria-checked'), 'true');
        assert.equal(orbitToggle.disabled, false);
        assert.ok(findFieldHelpLabel(orbitToggle).includes('Orbit leaf contact disks'));
        assertNoNormalSynthesisControls(tree.container);

        await act(async () => {
            orbitToggle.click();
        });
        assert.equal(latestDraft.knotWeightedLeafNormals, false);
        assert.equal(orbitToggle.getAttribute('aria-checked'), 'false');

        await act(async () => {
            orbitToggle.click();
        });
        assert.equal(latestDraft.knotWeightedLeafNormals, true);
        assert.equal(orbitToggle.getAttribute('aria-checked'), 'true');
    } finally {
        await tree.unmount();
    }
});

test('AutoSupportSettingsBody locks Leaf Cap Orbiting when presetLocked is true', async () => {
    const tree = await renderWithProviders(
        <AutoSupportHarness
            initialTab="stability"
            presetLocked
            onDraftChange={() => {}}
        />,
    );

    try {
        const orbitToggle = findLeafCapOrbitSwitch(tree.container);
        assert.equal(orbitToggle.disabled, true);
        assert.ok(findFieldHelpLabel(orbitToggle).includes('Duplicate it and edit the copy'));
    } finally {
        await tree.unmount();
    }
});

test('SupportSidebar renders no normal-synthesis switch or preset and gates the DevTools fields', async () => {
    const tree = await renderWithProviders(<SupportSidebar />);

    try {
        assertNoNormalSynthesisControls(tree.container);
        assert.equal(findLabelNumberInput(tree.container, 'Radius Scale'), null, 'DevTools fields hidden by default');

        // DevTools synthesis fields render when devToolsEnabled is true
        await act(async () => {
            updateDevToolsEnabled(true);
        });
        const radiusInput = findLabelNumberInput(tree.container, 'Radius Scale');
        const flatInput = findLabelNumberInput(tree.container, 'Flat Deg');
        const creaseInput = findLabelNumberInput(tree.container, 'Crease Deg');
        const deadbandInput = findLabelNumberInput(tree.container, 'Deadband');
        const slackInput = findLabelNumberInput(tree.container, 'Rim Slack');
        assert.ok(radiusInput && flatInput && creaseInput && deadbandInput && slackInput, 'all 5 DevTools synthesis fields render when enabled');

        const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        await act(async () => {
            setInputValue.call(radiusInput, '1.5');
            radiusInput.dispatchEvent(new Event('input', { bubbles: true }));
            radiusInput.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        });
        assert.equal(getSettings().devTools.normalSampleRadiusScale, 1.5);

        await act(async () => {
            updateDevToolsEnabled(false);
        });
        assert.equal(findLabelNumberInput(tree.container, 'Radius Scale'), null);
    } finally {
        await tree.unmount();
    }
});

test('SupportSidebar Compact Trunk layout mounts and keeps the DevTools gating', async () => {
    const tree = await renderWithProviders(<SupportSidebar />);

    try {
        const scrollViewport = tree.container.querySelector('div.flex-1.min-h-0.overflow-y-auto') as HTMLDivElement | null;
        assert.ok(scrollViewport, 'scroll viewport must exist');
        const scrollContent = scrollViewport.firstElementChild as HTMLDivElement | null;
        assert.ok(scrollContent, 'scroll content must exist');

        Object.defineProperty(scrollViewport, 'clientHeight', { value: 180, configurable: true });
        scrollContent.getBoundingClientRect = () => ({
            width: 260,
            height: 620,
            top: 0,
            left: 0,
            right: 260,
            bottom: 620,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        }) as DOMRect;

        await act(async () => {
            window.dispatchEvent(new Event('resize'));
        });
        await settle(50);

        // Verify compact trunk layout became active (two-column paired geometry grid)
        assert.ok(
            tree.container.querySelector('.grid.grid-cols-2.gap-1\\.5.items-start'),
            'Compact Trunk layout must mount when viewport overflows',
        );
        assertNoNormalSynthesisControls(tree.container);
        assert.equal(findLabelNumberInput(tree.container, 'Radius Scale'), null, 'DevTools fields hidden by default');

        await act(async () => {
            updateDevToolsEnabled(true);
        });
        assert.ok(findLabelNumberInput(tree.container, 'Radius Scale'), 'DevTools fields render in the compact layout too');
    } finally {
        await tree.unmount();
    }
});
