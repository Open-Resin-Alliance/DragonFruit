import type { MaterialProfile, PrinterProfile } from '@/features/profiles/profileStore';
import type { LoadedModel } from '@/features/scene/useSceneCollectionManager';
import type { BufferGeometry } from 'three';
import { Box3, Vector3 } from 'three';
import { computeApproxModelWorldBounds, computePreciseModelWorldBounds, isBoundsDisjointFromVolume } from '@/utils/modelBounds';
import { dfspSink, multiTankMaterials, sliceMeshParts, walkSupportPrimitives } from './rasterLayerZipExport';
import { attachJobMetadataPayloads, getJobMetadataPayloadDeclarations } from './jobMetadataPayloads';
import { prepareResidentModelsForOutput, type PreparedResidentModelsForOutput } from '@/features/mesh-modifiers/prepareModelGeometry';
import { resolveOutputFileExtension, resolveSlicingFormatDefinition } from './formats/registry';
import { asciiFileBaseName } from './plateSliceNaming';
import { getSavedSlicingPerformanceSettings } from '@/components/settings/performancePreferences';
import {
    isNativeSlicerAvailable,
    sliceSolidAndEncodeWithNativeSlicerToTempPath,
    type AntiAliasingLevel,
    type NativeSliceMeshInput,
    type NativeSlicerPerfMetrics,
    type NativeSlicerRuntimeMetrics,
} from './tauri/nativeSlicerBridge';
import { loadTauriCore, type TauriCoreModule } from '@/utils/tauriMeshBridge';
import { dfimByteLength } from '@/utils/dfim';
import {
    dropNativeMeshes,
    nativeMeshStoreStats,
    NativeMeshStoreError,
    openNativeMeshClient,
    putNativeBuffer,
    putNativeIndexedMesh,
    type NativeMeshStoreStats,
} from '@/utils/nativeMeshStore';
import { withResidentMeshes } from '@/utils/residentMesh';
import {
    assembleSliceJob,
    buildNativeSliceJob,
    describeSliceJobModel,
    resolveSliceLayerCount,
    resolveSliceRasterSettings,
} from './sliceJobAssembly';
import { isExperimentEnabled } from '@/features/experiments/experimentsRegistry';
import type { SupportHaloProfile, SupportHaloScope } from './supportHalo';
import { hasWindow } from '@/utils/dom';
import { resolveSliceJobAntiAliasing, type SliceJobAntiAliasingRequest } from './sliceAntiAliasing';

const DEBUG_PREFIX = '[SlicingDebug]';

function logDebug(...args: unknown[]): void {
    if (typeof console === 'undefined' || typeof console.debug !== 'function') return;
    console.debug(DEBUG_PREFIX, ...args);
}

export type SliceExportOrchestratorOptions = {
    models: LoadedModel[];
    excludedModelIds?: readonly string[];
    /**
     * The build volume of the plate being sliced, in world coordinates. Given
     * one, the in-bounds filter judges models against their own plate instead of
     * a volume centred on the origin, which is what a cascade needs.
     */
    plateVolumeBoundsMm?: { minX: number; minY: number; maxX: number; maxY: number };
    /** Where that plate sits in the cascade, so its geometry can be shifted to the origin. */
    plateOffsetMm?: { dxMm: number; dyMm: number };
    printerProfile: PrinterProfile;
    materialProfile: MaterialProfile;
    filenameBase: string;
    outputPath?: string | null;
    /** The user's anti-aliasing choice; without one the job slices with anti-aliasing off. */
    antiAliasing?: SliceJobAntiAliasingRequest;
    ditherEnabled?: boolean;
    ditherBitDepth?: number;
    ditherDeviceGamma?: number;
    outputMode?: 'download' | 'return';
    exportThumbnailPng?: Uint8Array | null;
    abortSignal?: AbortSignal;
    onProgress?: (done: number, total: number, phase: string) => void;
};

function encodeBytesToBase64(bytes: Uint8Array): string {
    // Chunk to avoid stack/memory pressure on large arrays.
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
}

function createAbortError(message = 'Slicing canceled by user.'): Error {
    if (typeof DOMException !== 'undefined') {
        return new DOMException(message, 'AbortError');
    }

    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw createAbortError();
    }
}

export type SliceExportArtifact = {
    blob: Blob | null;
    outputName: string;
    mimeType: string;
    byteSize: number;
    nativeTempPath: string | null;
    /** Output format identifier, e.g. ".nanodlp" or ".ctb". Used to route layer preview decoding to the correct plugin decoder. */
    outputFormat: string;
};

export type SliceExportResult = {
    backend: 'native-rust-tauri';
    outputFormat: string;
    nativeAvailable: boolean;
    nativeError: string | null;
    artifact: SliceExportArtifact | null;
    benchmark: {
        totalElapsedMs: number;
        meshPrepMs: number | null;
        coreSlicingMs: number | null;
        totalLayers: number | null;
        layersPerSecond: number | null;
        jobConfig: {
            outputFormat: string;
            formatVersion?: string;
            settingsMode?: string;
            outputDisplayName: string;
            sourceWidthPx: number;
            sourceHeightPx: number;
            widthPx: number;
            heightPx: number;
            xPackingMode: 'none' | 'rgb8_div3' | 'gray3_div2';
            pngCompressionStrategy: 'fastest' | 'balanced' | 'smallest' | 'optimal';
            containerCompressionLevel: number;
            antiAliasingLevel: AntiAliasingLevel;
            antiAliasingMode: 'Blur' | '3DAA' | 'Vertical2' | 'Coverage';
            blurBrushRadiusPx: number;
            blurBrushKernel: 'box' | 'gaussian';
            blurBrushSigmaX: number;
            blurBrushSigmaY: number;
            zBlurRadiusLayers: number;
            zBlurKernel: 'box' | 'gaussian';
            zBlurSigma: number;
            aaOnSupports: boolean;
            minimumAaAlphaPercent: number;
            zaaKernel?: 'perturb';
            zaaPattern?: 'uniform' | 'halton' | 'base2';
            zaaDuplicateZ?: boolean;
            modelTriangleCount: number;
            supportHaloEnabled: boolean;
            supportHaloRadiusMm: number;
            supportHaloInverseScalePercent: number;
            supportHaloMaxIntensityPercent: number;
            supportHaloProfile: SupportHaloProfile;
            supportHaloScope: SupportHaloScope;
            supportHaloMaxTipDiameterMm: number;
            triangleCount: number;
            buildWidthMm: number;
            buildDepthMm: number;
            layerHeightMm: number;
            totalLayers: number;
            metadataJsonBytes: number;
            exportThumbnailProvided: boolean;
            exportThumbnailBytes: number;
            /** What this slice uploaded: the support primitives and the raft. */
            meshBytes: number;
        };
        nativePerf: {
            perf: NativeSlicerPerfMetrics | null;
            runtime: NativeSlicerRuntimeMetrics | null;
            bridgePayloadBuildMs: number | null;
            bridgeInvokeRoundTripMs: number | null;
            bridgeTotalMs: number | null;
            bridgePayloadChars: number | null;
            stageMeshMs: number | null;
            stageMeshBytes: number | null;
            stageMeshChunkCount: number | null;
            stageMeshAvgChunkBytes: number | null;
            stageMeshThroughputMiBPerSec: number | null;
            /** The native mesh store before the slice's uploads and after the slice read them. */
            meshStore: {
                before: NativeMeshStoreStats | null;
                after: NativeMeshStoreStats | null;
                input: NativeSliceMeshInput | null;
            };
            transportOverheadMs: number | null;
            renderWallMs: number | null;
            renderCpuMs: number | null;
            indexBuildMs: number | null;
            pngEncodeCpuMs: number | null;
            archiveEncodeMs: number | null;
            totalMs: number | null;
            renderWallMsPerLayer: number | null;
            renderCpuMsPerLayer: number | null;
            pngCpuMsPerLayer: number | null;
            totalMsPerLayer: number | null;
        };
    };
};

/** The native mesh store entries one slice holds, for the run to let go of. */
type SliceRun = {
    core: TauriCoreModule | null;
    leaseId: string;
    prepared: PreparedResidentModelsForOutput | null;
    /** The support primitive and raft ids; the slice drops them once read. */
    uploads: string[];
};

/**
 * Orchestrates export via DragonFruit Desktop native slicer.
 *
 * The slice reads the models' resident meshes, leased for the run so the store's budget
 * cannot evict them, and the support primitives and raft uploaded for it. Every run releases
 * its lease and drops what it uploaded, whether the slice read it or not.
 */
export async function runSliceExportOrchestrator(options: SliceExportOrchestratorOptions): Promise<SliceExportResult> {
    const run: SliceRun = { core: null, leaseId: crypto.randomUUID(), prepared: null, uploads: [] };
    try {
        return await sliceAndExport(options, run);
    } finally {
        const { core } = run;
        if (core) {
            await dropNativeMeshes(core, run.uploads).catch(() => undefined);
            await core.invoke('mesh_store_release_lease', { leaseId: run.leaseId }).catch(() => undefined);
            run.prepared?.dispose();
        }
    }
}

async function sliceAndExport(
    options: SliceExportOrchestratorOptions,
    run: SliceRun,
): Promise<SliceExportResult> {
    throwIfAborted(options.abortSignal);
    const orchestratorStartMs = performance.now();
    const emitDiagnosticProgress = (phase: string, done: number, total: number, extra?: Record<string, unknown>) => {
        if (typeof window === 'undefined') return;
        window.dispatchEvent(new CustomEvent('dragonfruit:slicing-progress', {
            detail: {
                phase,
                done,
                total,
                ...extra,
            },
        }));
    };

    const excludedModelIdSet = new Set(options.excludedModelIds ?? []);
    const halfWidth = Math.max(1, Number(options.printerProfile.buildVolumeMm.width) || 1) * 0.5;
    const halfDepth = Math.max(1, Number(options.printerProfile.buildVolumeMm.depth) || 1) * 0.5;
    const buildHeight = Math.max(1, Number(options.printerProfile.buildVolumeMm.height) || 1);
    const plateBounds = options.plateVolumeBoundsMm;
    const buildVolume = plateBounds
        ? new Box3(
            new Vector3(plateBounds.minX, plateBounds.minY, 0),
            new Vector3(plateBounds.maxX, plateBounds.maxY, buildHeight),
        )
        : new Box3(new Vector3(-halfWidth, -halfDepth, 0), new Vector3(halfWidth, halfDepth, buildHeight));
    const visibleModels = options.models.filter((model) => {
        if (!model.visible || excludedModelIdSet.has(model.id)) return false;
        const approximate = computeApproxModelWorldBounds(model.geometry, model.transform);
        if (buildVolume.containsBox(approximate)) return true;
        // An enclosing box that misses the volume cannot contribute any pixels.
        // For rotated boxes that overlap, use the actual transformed vertices.
        if (isBoundsDisjointFromVolume(approximate, buildVolume, 0.01)) return false;
        return !isBoundsDisjointFromVolume(
            computePreciseModelWorldBounds(model.geometry, model.transform),
            buildVolume,
            0.01,
        );
    });
    if (visibleModels.length === 0) {
        throw new Error('No in-bounds visible models available for slicing.');
    }

    const format = resolveSlicingFormatDefinition({
        printerProfile: options.printerProfile,
        materialProfile: options.materialProfile,
    });
    // The profile's format is only as real as the plugin that declares it. Saying so
    // is the whole point: the alternative - substituting another format's definition -
    // writes bytes whose encoder does not match the file's name.
    if (!format) {
        throw new Error(
            `No encoder is installed for "${options.printerProfile.display.outputFormat}". `
            + 'Install the plugin that provides that output format, or pick another one for this printer profile.',
        );
    }

    logDebug('Export orchestrator start', {
        format: format.outputFormat,
        displayName: format.displayName,
        printer: options.printerProfile.name,
        material: options.materialProfile.name,
        modelCount: options.models.length,
        excludedModelCount: excludedModelIdSet.size,
    });

    throwIfAborted(options.abortSignal);
    const nativeAvailable = await isNativeSlicerAvailable();
    const core = nativeAvailable ? await loadTauriCore() : null;
    if (!core) {
        throw new Error('Native slicer requires DragonFruit Desktop (Tauri). JS/WebGPU slicing has been removed.');
    }
    run.core = core;

    options.onProgress?.(0, 1, 'Preparing');
    emitDiagnosticProgress('Preparing mesh', 0, 1, {
        format: format.outputFormat,
        modelCount: visibleModels.length,
    });

    const meshStoreBefore = await nativeMeshStoreStats(core).catch(() => null);

    const modifierBakeStartMs = performance.now();
    options.onProgress?.(0, 1, 'Baking Modifiers');
    const prepared = await prepareResidentModelsForOutput(core, visibleModels, run.leaseId);
    run.prepared = prepared;
    const modifierBakeMs = performance.now() - modifierBakeStartMs;

    const survivingCombinedModels = prepared.parts.filter(({ model, triangleCount }) => {
        const modelTriangleCount = model.geometry.meshDefects?.nativeRepairReport?.model_triangle_count;
        if (!modelTriangleCount || modelTriangleCount <= 0) return false;
        return modelTriangleCount < triangleCount;
    });
    if (survivingCombinedModels.length > 0) {
        throw new Error(
            `Classified support geometry was not separated before slicing: ${survivingCombinedModels
                .map((part) => part.model.name)
                .join(', ')}`,
        );
    }

    logDebug('Prepared models for slice/export handoff', {
        visibleModelCount: visibleModels.length,
        preparedModelCount: prepared.parts.length,
        modifiedModelCount: prepared.modifiedModelCount,
        modifierBakeMs,
    });
    // Support tips shrink while the supports are walked, before the job is
    // assembled, so the anti-aliasing is resolved here first; assembleSliceJob
    // resolves the same request again below.
    const rasterSettings = resolveSliceRasterSettings({
        printerProfile: options.printerProfile,
        materialProfile: options.materialProfile,
    });
    const { supportTipShrinkPercent } = resolveSliceJobAntiAliasing({
        printerProfile: options.printerProfile,
        materialProfile: options.materialProfile,
        layerHeightMm: rasterSettings.layerHeightMm,
        request: options.antiAliasing,
    });
    const meshPrepStartMs = performance.now();
    const supportSink = dfspSink();
    walkSupportPrimitives(
        new Set(visibleModels.map((model) => model.id)),
        supportTipShrinkPercent,
        visibleModels,
        supportSink,
    );
    const supports = supportSink.finish();
    // Model sections first (the native side takes them as the prefix), then support.
    const sliceParts = sliceMeshParts(prepared.parts, options.printerProfile);
    const bodies: BufferGeometry[] = sliceParts.flatMap((part) => (part.body === undefined ? [] : [part.geometry]));
    const meshPrepMs = performance.now() - meshPrepStartMs;

    throwIfAborted(options.abortSignal);
    const uploadStartMs = performance.now();
    const supportPrimitivesId = await putNativeBuffer(core, supports.dfsp);
    run.uploads.push(supportPrimitivesId);
    const raftMeshId = supports.raft ? await putNativeIndexedMesh(core, supports.raft) : null;
    if (raftMeshId) run.uploads.push(raftMeshId);
    const { missing } = await core.invoke<{ missing: string[] }>('mesh_store_lease', {
        leaseId: run.leaseId,
        meshIds: run.uploads,
        clientId: await openNativeMeshClient(core),
    });
    if (missing.length > 0) {
        throw new NativeMeshStoreError('missing', `mesh-store/missing: ${missing.join(',')}`);
    }
    const uploadMs = performance.now() - uploadStartMs;
    const uploadBytes = supports.dfsp.byteLength
        + (supports.raft ? dfimByteLength(supports.raft.positions.length / 3, supports.raft.index.length / 3) : 0);

    const tankMaterials = multiTankMaterials(options.printerProfile);
    const perfSettings = getSavedSlicingPerformanceSettings();

    let progressTotal = 1;
    let progressDone = 0;
    const slicerProgressCallback = (done: number, total: number, phase: string) => {
        progressTotal = Math.max(1, total);
        progressDone = Math.max(0, Math.min(done, progressTotal));
        options.onProgress?.(
            progressDone,
            progressTotal,
            phase,
        );
    };

    const { encodedArtifact, nativeJob, totalLayers, coreSlicingMs } = await withResidentMeshes(core, bodies, async (bodyIds) => {
        let body = 0;
        const assemblyJson = JSON.stringify({
            plateOffsetMm: [options.plateOffsetMm?.dxMm ?? 0, options.plateOffsetMm?.dyMm ?? 0],
            parts: sliceParts.map((part) => ({
                meshId: part.body === undefined ? prepared.parts[part.item].meshId : bodyIds[body++],
                center: part.center.toArray(),
                matrix: part.matrix.elements,
                ranges: part.ranges,
            })),
            supportPrimitivesId,
            raftMeshId,
        });
        // The layer count comes from the assembled mesh's height, which only the native slicer builds.
        const maxZ = await core.invoke<number | null>('mesh_slice_assembly_max_z', { assemblyJson });
        if (maxZ === null) {
            throw new Error('Unable to prepare world-space triangles from visible models.');
        }
        const layers = resolveSliceLayerCount({
            maxZMm: maxZ,
            printerProfile: options.printerProfile,
            layerHeightMm: rasterSettings.layerHeightMm,
        });

        logDebug('Slice assembly prepared for native backend', {
            source: `${rasterSettings.sourceResolutionX}x${rasterSettings.sourceResolutionY}`,
            output: `${rasterSettings.widthPx}x${rasterSettings.heightPx}`,
            packingMode: rasterSettings.xPackingMode,
            totalLayers: layers.totalLayers,
            meshPrepMs,
            parts: sliceParts.length,
            uploadBytes,
            uploadMs,
            modifiedModelCount: prepared.modifiedModelCount,
        });
        emitDiagnosticProgress('Preparing mesh complete', 1, 1, {
            meshPrepMs,
            totalLayers: layers.totalLayers,
        });

        options.onProgress?.(0, layers.totalLayers, 'Staging');

        const rawAssembled = assembleSliceJob({
            printerProfile: options.printerProfile,
            materialProfile: options.materialProfile,
            scene: {
                ...layers,
                models: prepared.parts.map((part) => describeSliceJobModel(part.model)),
            },
            dither: options,
            antiAliasing: options.antiAliasing,
        });
        const assembled = hasWindow() && !isExperimentEnabled('support-halo')
            ? {
                ...rawAssembled,
                antiAliasing: {
                    ...rawAssembled.antiAliasing,
                    supportHaloEnabled: false,
                },
            }
            : rawAssembled;

        const job = {
            ...buildNativeSliceJob(assembled, {
                pngCompressionMode: perfSettings.pngCompressionStrategy,
                aaOnSupportsFallback: perfSettings.aaOnSupportsExperimental === true,
            }),
            exportThumbnailPngBase64: options.exportThumbnailPng && options.exportThumbnailPng.length > 0
                ? encodeBytesToBase64(options.exportThumbnailPng)
                : null,
            tankCount: tankMaterials.length > 0 ? tankMaterials.length : 1,
            outputPath: options.outputPath?.trim() || null,
            metadataJson: await attachJobMetadataPayloads(
                assembled.metadataJson,
                { models: visibleModels },
                getJobMetadataPayloadDeclarations(),
            ),
        };

        const coreStartMs = performance.now();
        logDebug('Native slicing starting…');
        logDebug('Native slicing AA settings', {
            antiAliasingLevel: job.antiAliasingLevel,
            antiAliasingMode: job.antiAliasingMode,
            blurBrushRadiusPx: job.blurBrushRadiusPx,
            zBlurRadiusLayers: job.zBlurRadiusLayers,
            zaaKernel: job.zaaKernel,
            zaaPattern: job.zaaPattern,
            zaaDuplicateZ: job.zaaDuplicateZ,
            supportHaloEnabled: job.supportHaloEnabled,
            supportHaloRadiusMm: job.supportHaloRadiusMm,
            supportHaloInverseScalePercent: job.supportHaloInverseScalePercent,
            supportHaloMaxIntensityPercent: job.supportHaloMaxIntensityPercent,
            supportHaloProfile: job.supportHaloProfile,
            supportHaloScope: job.supportHaloScope,
            supportHaloMaxTipDiameterMm: job.supportHaloMaxTipDiameterMm,
        });

        progressTotal = layers.totalLayers;
        options.onProgress?.(0, layers.totalLayers, 'Slicing');
        const artifact = await sliceSolidAndEncodeWithNativeSlicerToTempPath(
            job,
            assemblyJson,
            options.abortSignal,
            slicerProgressCallback,
        );
        return {
            encodedArtifact: artifact,
            nativeJob: job,
            totalLayers: layers.totalLayers,
            coreSlicingMs: performance.now() - coreStartMs,
        };
    });
    const meshStoreAfter = await nativeMeshStoreStats(core).catch(() => null);
    logDebug('Native slicing completed', { coreSlicingMs });

    throwIfAborted(options.abortSignal);
    options.onProgress?.(Math.max(progressDone, progressTotal), progressTotal, 'Finalizing');

    const printerExt = resolveOutputFileExtension(
        options.printerProfile.display.outputFormat,
        options.printerProfile.display.formatVersion,
    ) || format.outputFormat.replace(/^\./, '') || 'slice';
    const outputName = `${asciiFileBaseName(options.filenameBase)}.${printerExt}`;

    const totalElapsedMs = performance.now() - orchestratorStartMs;
    options.onProgress?.(progressTotal, progressTotal, 'Handoff');
    const layersPerSecond = totalElapsedMs > 0
        ? (totalLayers * 1000) / totalElapsedMs
        : null;
    const uploadCount = run.uploads.length;
    const stageMeshThroughputMiBPerSec = uploadMs > 0
        ? ((uploadBytes / (1024 * 1024)) / (uploadMs / 1000))
        : null;

    return {
        backend: 'native-rust-tauri',
        outputFormat: format.outputFormat,
        nativeAvailable,
        nativeError: null,
        artifact: {
            blob: null,
            outputName,
            mimeType: 'application/octet-stream',
            byteSize: encodedArtifact.byteLen,
            nativeTempPath: encodedArtifact.tempPath,
            outputFormat: format.outputFormat,
        },
        benchmark: {
            totalElapsedMs,
            meshPrepMs,
            coreSlicingMs,
            totalLayers,
            layersPerSecond,
            jobConfig: {
                outputFormat: format.outputFormat,
                formatVersion: nativeJob.formatVersion,
                settingsMode: nativeJob.settingsMode,
                outputDisplayName: format.displayName,
                sourceWidthPx: nativeJob.sourceWidthPx,
                sourceHeightPx: nativeJob.sourceHeightPx,
                widthPx: nativeJob.widthPx,
                heightPx: nativeJob.heightPx,
                xPackingMode: nativeJob.xPackingMode,
                pngCompressionStrategy: nativeJob.pngCompressionStrategy,
                containerCompressionLevel: nativeJob.containerCompressionLevel,
                antiAliasingLevel: nativeJob.antiAliasingLevel,
                antiAliasingMode: nativeJob.antiAliasingMode,
                blurBrushRadiusPx: nativeJob.blurBrushRadiusPx,
                blurBrushKernel: nativeJob.blurBrushKernel,
                blurBrushSigmaX: nativeJob.blurBrushSigmaX,
                blurBrushSigmaY: nativeJob.blurBrushSigmaY,
                zBlurRadiusLayers: nativeJob.zBlurRadiusLayers,
                zBlurKernel: nativeJob.zBlurKernel,
                zBlurSigma: nativeJob.zBlurSigma,
                aaOnSupports: nativeJob.aaOnSupports,
                minimumAaAlphaPercent: nativeJob.minimumAaAlphaPercent,
                zaaKernel: nativeJob.zaaKernel,
                zaaPattern: nativeJob.zaaPattern,
                zaaDuplicateZ: nativeJob.zaaDuplicateZ,
                modelTriangleCount: encodedArtifact.meshInput?.modelTriangleCount ?? 0,
                triangleCount: encodedArtifact.meshInput?.triangleCount ?? 0,
                supportHaloEnabled: nativeJob.supportHaloEnabled,
                supportHaloRadiusMm: nativeJob.supportHaloRadiusMm,
                supportHaloInverseScalePercent: nativeJob.supportHaloInverseScalePercent,
                supportHaloMaxIntensityPercent: nativeJob.supportHaloMaxIntensityPercent,
                supportHaloProfile: nativeJob.supportHaloProfile,
                supportHaloScope: nativeJob.supportHaloScope,
                supportHaloMaxTipDiameterMm: nativeJob.supportHaloMaxTipDiameterMm,
                buildWidthMm: nativeJob.buildWidthMm,
                buildDepthMm: nativeJob.buildDepthMm,
                layerHeightMm: nativeJob.layerHeightMm,
                totalLayers: nativeJob.totalLayers,
                metadataJsonBytes: nativeJob.metadataJson.length,
                exportThumbnailProvided: Boolean(options.exportThumbnailPng && options.exportThumbnailPng.length > 0),
                exportThumbnailBytes: options.exportThumbnailPng?.length ?? 0,
                meshBytes: uploadBytes,
            },
            nativePerf: {
                perf: encodedArtifact.perf,
                runtime: encodedArtifact.runtime,
                bridgePayloadBuildMs: encodedArtifact.bridge?.payloadBuildMs ?? null,
                bridgeInvokeRoundTripMs: encodedArtifact.bridge?.invokeRoundTripMs ?? null,
                bridgeTotalMs: encodedArtifact.bridge?.bridgeTotalMs ?? null,
                bridgePayloadChars: encodedArtifact.bridge?.payloadChars ?? null,
                stageMeshMs: uploadMs,
                stageMeshBytes: uploadBytes,
                stageMeshChunkCount: uploadCount,
                stageMeshAvgChunkBytes: uploadBytes / uploadCount,
                stageMeshThroughputMiBPerSec,
                meshStore: {
                    before: meshStoreBefore,
                    after: meshStoreAfter,
                    input: encodedArtifact.meshInput,
                },
                transportOverheadMs: encodedArtifact.perf
                    ? Math.max(0, coreSlicingMs - (encodedArtifact.perf.totalNs / 1_000_000))
                    : null,
                renderWallMs: encodedArtifact.perf ? (encodedArtifact.perf.renderWallNs / 1_000_000) : null,
                renderCpuMs: encodedArtifact.perf ? (encodedArtifact.perf.renderNs / 1_000_000) : null,
                indexBuildMs: encodedArtifact.perf ? (encodedArtifact.perf.indexBuildNs / 1_000_000) : null,
                pngEncodeCpuMs: encodedArtifact.perf ? (encodedArtifact.perf.pngEncodeNs / 1_000_000) : null,
                archiveEncodeMs: encodedArtifact.perf ? (encodedArtifact.perf.archiveEncodeNs / 1_000_000) : null,
                totalMs: encodedArtifact.perf ? (encodedArtifact.perf.totalNs / 1_000_000) : null,
                renderWallMsPerLayer: encodedArtifact.perf && encodedArtifact.perf.layers > 0
                    ? (encodedArtifact.perf.renderWallNs / 1_000_000) / encodedArtifact.perf.layers
                    : null,
                renderCpuMsPerLayer: encodedArtifact.perf && encodedArtifact.perf.layers > 0
                    ? (encodedArtifact.perf.renderNs / 1_000_000) / encodedArtifact.perf.layers
                    : null,
                pngCpuMsPerLayer: encodedArtifact.perf && encodedArtifact.perf.layers > 0
                    ? (encodedArtifact.perf.pngEncodeNs / 1_000_000) / encodedArtifact.perf.layers
                    : null,
                totalMsPerLayer: encodedArtifact.perf && encodedArtifact.perf.layers > 0
                    ? (encodedArtifact.perf.totalNs / 1_000_000) / encodedArtifact.perf.layers
                    : null,
            },
        },
    };
}
