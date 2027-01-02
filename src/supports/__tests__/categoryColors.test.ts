import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '@lingui/react';
import { i18n } from '../../i18n';
import {
    AUTO_SUPPORT_CATEGORY_COLORS,
    DIMMED_AUTO_SUPPORT_CATEGORY_COLORS,
    countSupportsByCategory,
    getCategoryTipColorsEnabled,
    resolveTipCategoryColor,
    setCategoryTipColorsEnabled,
    subscribeCategoryTipColors,
    tipCategoryForOrigin,
    type CategorizableSupportCollections,
} from '../autoSupport/categoryColors';
import { AUTO_SUPPORT_SIZING_CATEGORIES } from '../autoSupport/settings';
import { SupportTipCategoryLegend } from '@/components/controls/autoSupport/SupportStressPanel';

function collections(over: Partial<CategorizableSupportCollections> = {}): CategorizableSupportCollections {
    return {
        roots: {},
        trunks: {},
        branches: {},
        leaves: {},
        stumps: {},
        sticks: {},
        twigs: {},
        ...over,
    };
}

test('category palettes give every category its own hex colour', () => {
    for (const palette of [AUTO_SUPPORT_CATEGORY_COLORS, DIMMED_AUTO_SUPPORT_CATEGORY_COLORS]) {
        const colors = AUTO_SUPPORT_SIZING_CATEGORIES.map((category) => palette[category]);
        assert.equal(new Set(colors).size, AUTO_SUPPORT_SIZING_CATEGORIES.length);
        for (const color of colors) assert.match(color, /^#[0-9a-f]{6}$/);
    }
});

test('tipCategoryForOrigin maps each origin to a category', () => {
    assert.equal(tipCategoryForOrigin(undefined), null);
    assert.equal(tipCategoryForOrigin('island'), 'island');
    assert.equal(tipCategoryForOrigin('stump'), 'island');
    assert.equal(tipCategoryForOrigin('spike'), 'island');
    assert.equal(tipCategoryForOrigin('reinforcement'), 'reinforcement');
    assert.equal(tipCategoryForOrigin('overhang'), 'overhang');
    assert.equal(tipCategoryForOrigin('standalone'), 'overhang');
    assert.equal(tipCategoryForOrigin('stabilizer'), 'stabilization');
});

test('resolveTipCategoryColor honours the dimmed palette and ignores manual supports', () => {
    assert.equal(resolveTipCategoryColor(undefined), null);
    for (const category of AUTO_SUPPORT_SIZING_CATEGORIES) {
        const origin = category === 'stabilization' ? 'stabilizer' : category;
        assert.equal(resolveTipCategoryColor(origin), AUTO_SUPPORT_CATEGORY_COLORS[category]);
        assert.equal(resolveTipCategoryColor(origin, true), DIMMED_AUTO_SUPPORT_CATEGORY_COLORS[category]);
    }
});

test('countSupportsByCategory counts each entity under the model it belongs to', () => {
    const state = collections({
        roots: {
            'root-1': { id: 'root-1', modelId: 'm' },
        },
        trunks: {
            'trunk-1': { id: 'trunk-1', modelId: 'm', rootId: 'root-1', origin: 'island' },
            // No own modelId: it inherits the root's.
            'trunk-2': { id: 'trunk-2', modelId: undefined, rootId: 'root-1', origin: 'stabilizer' },
        },
        branches: {
            'branch-1': { id: 'branch-1', modelId: 'm', origin: 'reinforcement' },
        },
        leaves: {
            'leaf-1': { id: 'leaf-1', modelId: 'm', origin: 'island' },
        },
        stumps: {
            'stump-1': { id: 'stump-1', modelId: 'm', origin: 'overhang' },
        },
        sticks: {
            // Hand-placed: no origin, so it belongs to no category.
            'stick-1': { id: 'stick-1', modelId: 'm' },
        },
        twigs: {
            'twig-1': { id: 'twig-1', modelId: 'm', origin: 'spike' },
            'twig-2': { id: 'twig-2', modelId: 'other', origin: 'island' },
        },
    } as unknown as CategorizableSupportCollections);

    assert.deepEqual(countSupportsByCategory(state, 'm'), {
        island: 3,
        reinforcement: 1,
        overhang: 1,
        stabilization: 1,
    });
});

test('countSupportsByCategory returns zeros without a model id', () => {
    const state = collections({
        leaves: { 'leaf-1': { id: 'leaf-1', modelId: 'm', origin: 'island' } },
    } as unknown as CategorizableSupportCollections);
    const zeros = { island: 0, reinforcement: 0, overhang: 0, stabilization: 0 };
    assert.deepEqual(countSupportsByCategory(state, null), zeros);
    assert.deepEqual(countSupportsByCategory(state, undefined), zeros);
});

test('the tip colour toggle notifies its subscribers', () => {
    const previous = getCategoryTipColorsEnabled();
    let notified = 0;
    const unsubscribe = subscribeCategoryTipColors(() => {
        notified += 1;
    });
    try {
        setCategoryTipColorsEnabled(!previous);
        assert.equal(getCategoryTipColorsEnabled(), !previous);
        setCategoryTipColorsEnabled(!previous);
        assert.equal(notified, 1, 'a no-op write does not notify');
        unsubscribe();
        setCategoryTipColorsEnabled(previous);
        assert.equal(notified, 1, 'an unsubscribed listener is not called');
    } finally {
        unsubscribe();
        setCategoryTipColorsEnabled(true);
    }
});

function renderLegend(counts: Record<string, number>, tipColorsEnabled: boolean): string {
    return renderToStaticMarkup(
        React.createElement(
            I18nProvider,
            { i18n },
            React.createElement(SupportTipCategoryLegend, {
                counts: counts as never,
                tipColorsEnabled,
                onToggleTipColors: () => {},
            }),
        ),
    );
}

const ALL_CATEGORIES = { island: 2, reinforcement: 0, overhang: 1, stabilization: 3 };

test('the legend names every tip category with its swatch colour', () => {
    const html = renderLegend(ALL_CATEGORIES, true);
    assert.match(html, /Tip categories/);
    for (const label of ['Islands', 'Reinforcements', 'Overhangs', 'Stabilization']) {
        assert.match(html, new RegExp(label));
    }
    for (const color of ['#0a84ff', '#a855f7', '#ff9f0a', '#34c759']) {
        assert.ok(html.includes(color), `${color} swatch is rendered`);
    }
});

test('the legend shows counts only when something is categorized', () => {
    const withCounts = renderLegend(ALL_CATEGORIES, true);
    assert.match(withCounts, /tabular-nums/);

    const noCounts = renderLegend({ island: 0, reinforcement: 0, overhang: 0, stabilization: 0 }, true);
    assert.doesNotMatch(noCounts, /tabular-nums/);
});

test('the legend reflects the tip colour toggle state', () => {
    const on = renderLegend(ALL_CATEGORIES, true);
    assert.match(on, /Colors on/);
    assert.match(on, /aria-pressed="true"/);

    const off = renderLegend(ALL_CATEGORIES, false);
    assert.match(off, /Colors off/);
    assert.match(off, /aria-pressed="false"/);
});
