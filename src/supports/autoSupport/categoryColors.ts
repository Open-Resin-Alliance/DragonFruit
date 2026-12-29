import type { SupportOrigin, SupportState } from '../types';
import type { AutoSupportSizingCategory } from './settings';

export const AUTO_SUPPORT_CATEGORY_COLORS: Record<AutoSupportSizingCategory, string> = {
    island: '#0a84ff',
    reinforcement: '#a855f7',
    overhang: '#ff9f0a',
    stabilization: '#34c759',
};

export const DIMMED_AUTO_SUPPORT_CATEGORY_COLORS: Record<AutoSupportSizingCategory, string> = {
    island: '#2b6cb0',
    reinforcement: '#7248a8',
    overhang: '#a86f1e',
    stabilization: '#2f7d44',
};

export const MANUAL_SUPPORT_PRESET_COLORS: Record<string, string> = {
    detail: '#38bdf8',
    structure: '#f59e0b',
    anchor: '#fb7185',
};

export const AUTO_SUPPORT_TIER_COLORS: Record<string, string> = {
    light: '#38bdf8',
    medium: '#f59e0b',
    heavy: '#fb7185',
};

export function colorForManualSupportPresetId(id: string): string {
    if (!id) return 'var(--text-muted)';
    return MANUAL_SUPPORT_PRESET_COLORS[id] ?? 'var(--accent)';
}

export function colorForAutoSupportPresetId(id: string, isBuiltIn?: boolean): string {
    if (!id) return 'var(--text-muted)';
    return AUTO_SUPPORT_TIER_COLORS[id] ?? (isBuiltIn ? 'var(--text-muted)' : 'var(--accent)');
}

export function tipCategoryForOrigin(origin?: SupportOrigin): AutoSupportSizingCategory | null {
    if (!origin) return null;
    if (origin === 'overhang' || origin === 'standalone') return 'overhang';
    if (origin === 'reinforcement') return 'reinforcement';
    if (origin === 'stabilizer') return 'stabilization';
    return 'island';
}

export function resolveTipCategoryColor(origin: SupportOrigin | undefined, dimmed = false): string | null {
    const category = tipCategoryForOrigin(origin);
    if (!category) return null;
    return dimmed
        ? DIMMED_AUTO_SUPPORT_CATEGORY_COLORS[category]
        : AUTO_SUPPORT_CATEGORY_COLORS[category];
}

export type CategorizableSupportCollections = Pick<
    SupportState,
    'roots' | 'trunks' | 'branches' | 'leaves' | 'stumps' | 'sticks' | 'twigs'
>;

export function countSupportsByCategory(
    state: CategorizableSupportCollections,
    modelId?: string | null,
): Record<AutoSupportSizingCategory, number> {
    const counts: Record<AutoSupportSizingCategory, number> = {
        island: 0,
        reinforcement: 0,
        overhang: 0,
        stabilization: 0,
    };
    if (!modelId) return counts;

    const bump = (entity: { modelId: string; origin?: SupportOrigin }) => {
        if (entity.modelId !== modelId) return;
        const category = tipCategoryForOrigin(entity.origin);
        if (category) counts[category] += 1;
    };

    for (const trunk of Object.values(state.trunks)) {
        const effectiveModelId = trunk.modelId ?? state.roots[trunk.rootId]?.modelId;
        if (effectiveModelId !== modelId) continue;
        const category = tipCategoryForOrigin(trunk.origin);
        if (category) counts[category] += 1;
    }
    for (const branch of Object.values(state.branches)) bump(branch);
    for (const leaf of Object.values(state.leaves)) bump(leaf);
    for (const stump of Object.values(state.stumps)) bump(stump);
    for (const stick of Object.values(state.sticks)) bump(stick);
    for (const twig of Object.values(state.twigs)) bump(twig);

    return counts;
}

let categoryTipColorsEnabled = true;
const listeners = new Set<() => void>();

export function getCategoryTipColorsEnabled(): boolean {
    return categoryTipColorsEnabled;
}

export function getCategoryTipColorsServerSnapshot(): boolean {
    return true;
}

export function setCategoryTipColorsEnabled(enabled: boolean): void {
    if (categoryTipColorsEnabled === enabled) return;
    categoryTipColorsEnabled = enabled;
    for (const listener of listeners) listener();
}

export function subscribeCategoryTipColors(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
