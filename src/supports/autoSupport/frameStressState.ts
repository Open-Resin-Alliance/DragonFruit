import type * as THREE from 'three';
import type { SupportFrameStressReport } from './supportGraphStress';
import type { PrintabilityReport } from './printability';
import type { ToppleRiskReport } from './toppleRisk';
import { extractRepresentativeLayers, type RepresentativeLayerProfile } from './tractionOptimization';

export interface SliceVerificationSnapshot {
    collections: Readonly<Record<string, unknown>>;
    verified: boolean;
    unresolvedCount: number;
}

export interface FrameStressStoreSnapshot {
    byModelId: Record<string, SupportFrameStressReport>;
    /** Live printability verdicts, keyed the same way as the frame reports. */
    printabilityByModelId: Record<string, PrintabilityReport>;
    /** Solved-demand topple margin from the last placement run, per model. */
    toppleRiskByModelId: Record<string, ToppleRiskReport>;
    /** Native slice verification result bound to the exact support collection refs it verified. */
    sliceVerificationByModelId: Record<string, SliceVerificationSnapshot>;
    overlayEnabled: boolean;
}

let currentSnapshot: FrameStressStoreSnapshot = {
    byModelId: {},
    printabilityByModelId: {},
    toppleRiskByModelId: {},
    sliceVerificationByModelId: {},
    overlayEnabled: false,
};

const listeners = new Set<() => void>();

function emit(): void {
    for (const fn of listeners) fn();
}

export function getFrameStressSnapshot(): FrameStressStoreSnapshot {
    return currentSnapshot;
}

export function subscribeFrameStress(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function setModelFrameStress(modelId: string, report: SupportFrameStressReport): void {
    currentSnapshot = {
        ...currentSnapshot,
        byModelId: {
            ...currentSnapshot.byModelId,
            [modelId]: report,
        },
    };
    emit();
}

export function clearModelFrameStress(modelId?: string): void {
    if (!modelId) {
        if (Object.keys(currentSnapshot.byModelId).length === 0) return;
        currentSnapshot = { ...currentSnapshot, byModelId: {} };
        emit();
        return;
    }
    if (!currentSnapshot.byModelId[modelId]) return;
    const nextByModel = { ...currentSnapshot.byModelId };
    delete nextByModel[modelId];
    currentSnapshot = { ...currentSnapshot, byModelId: nextByModel };
    emit();
}

/** Drop a stale printability verdict; the next evaluate call replaces it. */
export function clearModelPrintability(modelId?: string): void {
    if (!modelId) {
        if (Object.keys(currentSnapshot.printabilityByModelId).length === 0) return;
        currentSnapshot = { ...currentSnapshot, printabilityByModelId: {} };
        emit();
        return;
    }
    if (!currentSnapshot.printabilityByModelId[modelId]) return;
    const nextPrintability = { ...currentSnapshot.printabilityByModelId };
    delete nextPrintability[modelId];
    currentSnapshot = { ...currentSnapshot, printabilityByModelId: nextPrintability };
    emit();
}

/** Store the topple risk the last placement run measured for one model. */
export function setModelToppleRisk(modelId: string, report: ToppleRiskReport): void {
    currentSnapshot = {
        ...currentSnapshot,
        toppleRiskByModelId: {
            ...currentSnapshot.toppleRiskByModelId,
            [modelId]: report,
        },
    };
    emit();
}

/** Drop a stale topple risk (a run that could not measure the pose). */
export function clearModelToppleRisk(modelId?: string): void {
    if (!modelId) {
        if (Object.keys(currentSnapshot.toppleRiskByModelId).length === 0) return;
        currentSnapshot = { ...currentSnapshot, toppleRiskByModelId: {} };
        emit();
        return;
    }
    if (!currentSnapshot.toppleRiskByModelId[modelId]) return;
    const next = { ...currentSnapshot.toppleRiskByModelId };
    delete next[modelId];
    currentSnapshot = { ...currentSnapshot, toppleRiskByModelId: next };
    emit();
}

export function isSliceVerifiedClosedForCollections(
    record: SliceVerificationSnapshot | undefined,
    collections: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
    if (!record || !record.verified || record.unresolvedCount !== 0 || !collections) return false;
    const keys = Object.keys(record.collections);
    if (keys.length === 0) return false;
    return keys.every((key) => record.collections[key] === collections[key]);
}

export function setModelSliceVerification(modelId: string, record: SliceVerificationSnapshot): void {
    currentSnapshot = {
        ...currentSnapshot,
        sliceVerificationByModelId: {
            ...currentSnapshot.sliceVerificationByModelId,
            [modelId]: record,
        },
    };
    emit();
}

export function clearModelSliceVerification(modelId?: string): void {
    if (!modelId) {
        if (Object.keys(currentSnapshot.sliceVerificationByModelId).length === 0) return;
        currentSnapshot = { ...currentSnapshot, sliceVerificationByModelId: {} };
        emit();
        return;
    }
    if (!currentSnapshot.sliceVerificationByModelId[modelId]) return;
    const next = { ...currentSnapshot.sliceVerificationByModelId };
    delete next[modelId];
    currentSnapshot = { ...currentSnapshot, sliceVerificationByModelId: next };
    emit();
}

const pairedFrameReports = new WeakSet<SupportFrameStressReport>();

/** True when `report` was committed together with a matching PrintabilityReport. */
export function hasPairedPrintability(report: SupportFrameStressReport): boolean {
    return pairedFrameReports.has(report);
}

/** Commit frame stress, printability, and optional topple risk in one emit. */
export function setModelAnalysisReports(
    modelId: string,
    reports: {
        frame: SupportFrameStressReport;
        printability: PrintabilityReport;
        topple?: ToppleRiskReport | null;
    },
): void {
    pairedFrameReports.add(reports.frame);
    const nextTopple = { ...currentSnapshot.toppleRiskByModelId };
    if (reports.topple) nextTopple[modelId] = reports.topple;
    else delete nextTopple[modelId];
    currentSnapshot = {
        ...currentSnapshot,
        byModelId: {
            ...currentSnapshot.byModelId,
            [modelId]: reports.frame,
        },
        printabilityByModelId: {
            ...currentSnapshot.printabilityByModelId,
            [modelId]: reports.printability,
        },
        toppleRiskByModelId: nextTopple,
    };
    emit();
}

/** Store the live printability verdict for one model. */
export function setModelPrintability(modelId: string, report: PrintabilityReport): void {
    currentSnapshot = {
        ...currentSnapshot,
        printabilityByModelId: {
            ...currentSnapshot.printabilityByModelId,
            [modelId]: report,
        },
    };
    emit();
}

export function getStressOverlayEnabled(): boolean {
    return currentSnapshot.overlayEnabled;
}

export function setStressOverlayEnabled(enabled: boolean): void {
    if (currentSnapshot.overlayEnabled === enabled) return;
    currentSnapshot = { ...currentSnapshot, overlayEnabled: enabled };
    emit();
}

let hoveredLayerZMm: number | null = null;
const hoveredLayerListeners = new Set<() => void>();

export function getHoveredStressLayerZ(): number | null {
    return hoveredLayerZMm;
}

export function setHoveredStressLayerZ(zMm: number | null): void {
    const normalized = typeof zMm === 'number' && Number.isFinite(zMm) ? zMm : null;
    if (hoveredLayerZMm === normalized) return;
    hoveredLayerZMm = normalized;
    for (const fn of hoveredLayerListeners) fn();
}

export function subscribeHoveredStressLayerZ(listener: () => void): () => void {
    hoveredLayerListeners.add(listener);
    return () => {
        hoveredLayerListeners.delete(listener);
    };
}

const geometryViewIds = new WeakMap<object, number>();
let nextGeometryViewId = 1;
const geometryViewId = (view: ArrayBufferView): number => {
    const existing = geometryViewIds.get(view);
    if (existing !== undefined) return existing;
    const id = nextGeometryViewId++;
    geometryViewIds.set(view, id);
    return id;
};

const geometryAttributeKey = (attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined): string => {
    if (!attribute) return '';
    const version = 'version' in attribute ? attribute.version : -1;
    const view = attribute.array;
    return `${geometryViewId(view)}:${version}:${attribute.count}:${view.byteLength}`;
};

/** Geometry UUID alone is not identity: an in-place edit keeps the UUID. */
const geometryContentKey = (mesh: THREE.Mesh): string => {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const position = geometry.getAttribute('position') as
        | THREE.BufferAttribute
        | THREE.InterleavedBufferAttribute
        | undefined;
    const index = geometry.getIndex();
    return `${geometry.uuid}|${geometryAttributeKey(position)}|${geometryAttributeKey(index ?? undefined)}`;
};

const layerProfileCache = new WeakMap<
    THREE.Mesh,
    {
        geometryKey: string;
        linearAndZSig: string;
        baseTx: number;
        baseTy: number;
        cavityKey: string;
        cavityLinearAndZSig: string;
        layerHeightMm: number | undefined;
        hasGrowth: boolean;
        profile: RepresentativeLayerProfile;
    }
>();

function linearAndZSignature(mesh: THREE.Mesh): { sig: string; tx: number; ty: number } {
    mesh.updateMatrixWorld();
    const e = mesh.matrixWorld.elements;
    let sig = '';
    for (let i = 0; i < 16; i++) {
        if (i === 12 || i === 13) continue;
        sig += (sig.length > 0 ? ',' : '') + Math.round(e[i] * 1e4);
    }
    return { sig, tx: e[12], ty: e[13] };
}

function shiftProfileXY(profile: RepresentativeLayerProfile, dx: number, dy: number): RepresentativeLayerProfile {
    return {
        ...profile,
        layers: profile.layers.map((layer) => (
            layer.stefanField
                ? {
                    ...layer,
                    stefanField: {
                        ...layer.stefanField,
                        minX: layer.stefanField.minX + dx,
                        minY: layer.stefanField.minY + dy,
                    },
                }
                : layer
        )),
        ...(profile.growthGrid
            ? {
                growthGrid: {
                    ...profile.growthGrid,
                    minX: profile.growthGrid.minX + dx,
                    minY: profile.growthGrid.minY + dy,
                },
            }
            : {}),
    };
}

/**
 * The representative-layer profile for a mesh, sliced at `layerHeightMm` (the
 * print profile's layer height) when given, so the peel curve has one point per
 * printed layer rather than one per cluster. The cache key includes the height
 * and optional cavity mesh: switching profile or hollowing re-slices, moving
 * supports does not. Pure XY translations reuse the cached pressure fields.
 */
export function getCachedRepresentativeLayers(
    mesh: THREE.Mesh,
    layerHeightMm?: number,
    cavityMesh?: THREE.Mesh,
    options?: { includeGrowth?: boolean },
): RepresentativeLayerProfile {
    const includeGrowth = options?.includeGrowth ?? true;
    const pose = linearAndZSignature(mesh);
    const geometryKey = geometryContentKey(mesh);
    const cavityKey = cavityMesh ? geometryContentKey(cavityMesh) : '';
    const cavityLinearAndZSig = cavityMesh ? linearAndZSignature(cavityMesh).sig : '';
    const cached = layerProfileCache.get(mesh);
    if (
        cached
        && cached.geometryKey === geometryKey
        && cached.linearAndZSig === pose.sig
        && cached.cavityKey === cavityKey
        && cached.cavityLinearAndZSig === cavityLinearAndZSig
        && cached.layerHeightMm === layerHeightMm
        && (!includeGrowth || cached.hasGrowth)
    ) {
        const dx = pose.tx - cached.baseTx;
        const dy = pose.ty - cached.baseTy;
        if (Math.abs(dx) <= 1e-6 && Math.abs(dy) <= 1e-6) {
            return cached.profile;
        }
        return shiftProfileXY(cached.profile, dx, dy);
    }
    const profile = extractRepresentativeLayers(mesh, undefined, { layerHeightMm, cavityMesh, includeGrowth });
    layerProfileCache.set(mesh, {
        geometryKey,
        linearAndZSig: pose.sig,
        baseTx: pose.tx,
        baseTy: pose.ty,
        cavityKey,
        cavityLinearAndZSig,
        layerHeightMm,
        hasGrowth: includeGrowth,
        profile,
    });
    return profile;
}
