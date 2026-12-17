/**
 * Worker shell for `buildBvh`: an import's BVH is a synchronous build measured in hundreds of
 * milliseconds a model, and the main thread has the rest of the import to do meanwhile.
 */

import type { BvhBuildRequest, BvhBuildResponse } from './bvhWorkerBuild';
import { buildBvh } from './bvhWorkerBuild';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<BvhBuildRequest>) => void) | null;
  postMessage: (message: BvhBuildResponse, transfer?: Transferable[]) => void;
};

scope.onmessage = (event) => {
  try {
    const built = buildBvh(event.data);
    const transfer: Transferable[] = [...built.roots];
    if (built.indirectBuffer) transfer.push(built.indirectBuffer.buffer);
    scope.postMessage({ built }, transfer);
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
