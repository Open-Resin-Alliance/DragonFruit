import { type ScanLayerResult, type GridRef, VOXEL_OFFSET_X, VOXEL_OFFSET_Y, VOXEL_OFFSET_Z } from './ScanOrchestrator';
import { type RleMask, candidateVoxelPairs, packCandidateLayerRuns, rleEncode } from './rle';
import { rasterizeSegmentsScanline as rasterizeSegmentsToMask, rasterizeSegmentsToExistingGridScanline as rasterizeSegmentsToExistingGrid } from './scanline';
import { type Connectivity, type RasterScanOptions, type Mask } from './types';
import { scanLayer } from './island';
import { BucketedSlicer } from '@/components/analysis/Slice2D';
import type { IndexedMeshArrays } from '@/utils/dfim';

let slicer: BucketedSlicer | null = null;

export interface InitMessage {
    type: 'init';
    mesh: IndexedMeshArrays;
}

export interface StartMessage {
    type: 'start';
    current: { data: Uint8Array; width: number; height: number };
    prev: { data: Uint8Array; width: number; height: number } | null;
    opts: RasterScanOptions;
}

export interface LayerMessage {
    type: 'layer';
    z: number;
    layerHeightMm: number;
    gridRef?: { originX: number; originZ: number; width: number; height: number; px_mm: number };
    opts: RasterScanOptions;
    candidatesOnly?: boolean;
}

export type ScanlineWorkerMessage = InitMessage | StartMessage | LayerMessage;

function toMaskFromGridRef(ref: { originX: number; originZ: number; width: number; height: number; px_mm: number }): Mask {
    return { data: new Uint8Array(0), width: ref.width, height: ref.height, originX: ref.originX, originZ: ref.originZ, px_mm: ref.px_mm } as Mask;
}

export function dispatchScanlineWorkerMessage(
    msg: ScanlineWorkerMessage | null | undefined,
    post: (payload: { type: 'done'; result: Record<string, unknown> }, transfer?: Transferable[]) => void,
): void {
    if (!msg) return;

    if (msg.type === 'init') {
        // Initialize bucketed slicer with 5mm buckets (tunable)
        slicer = new BucketedSlicer(msg.mesh, 5.0);
        return;
    }

    if (msg.type === 'start') {
        // Legacy start message - not used in main flow anymore but kept for safety
        // Needs update if used, but skipping for now as we use 'layer' messages
        return;
    }

    if (msg.type === 'layer') {
        if (!slicer) {
            // Reply with an error so the caller rejects instead of waiting.
            self.postMessage({ type: 'error', message: 'layer request before init' });
            return;
        }

        const t0 = performance.now();

        // Slice geometry locally using optimized slicer
        const zTop = msg.z;
        const zBot = msg.z - msg.layerHeightMm;

        const segsNow = slicer.sliceSegments(zTop);
        const segsPrev = slicer.sliceSegments(zBot);

        const t1 = performance.now();

        let currentMask: Mask;
        if (msg.gridRef) {
            currentMask = rasterizeSegmentsToExistingGrid(segsNow, toMaskFromGridRef(msg.gridRef));
        } else {
            currentMask = rasterizeSegmentsToMask(segsNow, msg.opts.px_mm, 0);
        }

        // Ensure prevMask matches currentMask dimensions
        const prevMask: Mask | null = segsPrev.length > 0
            ? rasterizeSegmentsToExistingGrid(segsPrev, { ...currentMask, data: new Uint8Array(currentMask.width * currentMask.height) })
            : null;

        const t2 = performance.now();

        // Convert to RLE for processing
        const currentRle = rleEncode(currentMask.data, currentMask.width, currentMask.height);
        const prevRle = prevMask ? rleEncode(prevMask.data, prevMask.width, prevMask.height) : null;

        const t3 = performance.now();

        // Run Island Detection on RLE data
        const res = scanLayer(currentRle, prevRle, msg.opts);

        const t4 = performance.now();

        if (Math.random() < 0.01) { // Log 1% of layers
            console.log(`Layer ${msg.z.toFixed(2)}: Slice ${(t1 - t0).toFixed(2)}ms, Raster ${(t2 - t1).toFixed(2)}ms, RLE Encode ${(t3 - t2).toFixed(2)}ms, Island ${(t4 - t3).toFixed(2)}ms`);
        }

        if (msg.candidatesOnly) {
            // Only the candidate voxels/runs go back. The RLE, the solid mask, the
            // components and the grid all describe this layer to a caller that only
            // wants these, and cloning them per layer on the receiving thread was
            // most of a scan's wall clock. See `candidateVoxelPairs` & `packCandidateLayerRuns`.
            const candidatePairs = candidateVoxelPairs(res.labels);
            const { candidateRuns, componentDetached } = packCandidateLayerRuns(res.labels, res.components);
            post(
                {
                    type: 'done',
                    result: { candidatePairs, candidateRuns, componentDetached },
                },
                [candidatePairs.buffer, candidateRuns.buffer, componentDetached.buffer],
            );
        } else {
            post({
                type: 'done',
                result: {
                    solidMaskRle: res.solidMask,
                    islandLabelsRle: res.labels,
                    islandCount: res.components.length,
                    components: res.components,
                },
            });
        }
        return;
    }
}

if (typeof self !== 'undefined') {
    self.onmessage = (e: MessageEvent<ScanlineWorkerMessage>) => {
        dispatchScanlineWorkerMessage(e.data, (payload, transfer) => {
            if (transfer && transfer.length > 0) {
                self.postMessage(payload, { transfer });
            } else {
                self.postMessage(payload);
            }
        });
    };
}


