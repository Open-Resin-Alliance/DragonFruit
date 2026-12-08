/**
 * Auto-support worker shell. The bodies are shared with the client's tests:
 * `runAutoPlaceRequest` plans, `runSupportAnalysisRequest` evaluates the
 * existing forest. Both run on this thread so the panel never solves a large
 * model on the main thread.
 */

import {
    runAutoPlaceRequest,
    runBuildSupportSoupRequest,
    runCloseResidualsRequest,
    runSupportAnalysisRequest,
    type AutoPlaceWorkerRequest,
    type AutoPlaceWorkerResponse,
} from './autoPlace.worker.shared';
import type { AutoPlaceProgress } from './autoPlaceProgress';

self.onmessage = (event: MessageEvent<AutoPlaceWorkerRequest>) => {
    const msg = event.data;
    if (
        !msg
        || (
            msg.type !== 'run'
            && msg.type !== 'analyze'
            && msg.type !== 'build-support-soup'
            && msg.type !== 'close-residuals'
        )
    ) {
        return;
    }

    // Ack before either body. Module evaluation happens before this handler
    // exists, so a worker whose import graph threw while loading never acks —
    // and that silence is the only signal the client has that no answer is
    // coming.
    self.postMessage({ type: 'started', requestId: msg.requestId } satisfies AutoPlaceWorkerResponse);

    const reportProgress = (progress: AutoPlaceProgress) => {
        self.postMessage({
            type: 'progress',
            requestId: msg.requestId,
            progress,
        } satisfies AutoPlaceWorkerResponse);
    };

    let out: AutoPlaceWorkerResponse;
    let transfer: Transferable[] | undefined;
    try {
        if (msg.type === 'run') {
            out = {
                type: 'result',
                requestId: msg.requestId,
                plan: runAutoPlaceRequest(msg.payload, reportProgress),
            };
        } else if (msg.type === 'analyze') {
            out = {
                type: 'analysis',
                requestId: msg.requestId,
                result: runSupportAnalysisRequest(msg.payload, reportProgress),
            };
        } else if (msg.type === 'build-support-soup') {
            const soup = runBuildSupportSoupRequest(msg.modelId, msg.support);
            out = {
                type: 'support-soup',
                requestId: msg.requestId,
                soup,
            };
            transfer = [soup.buffer];
        } else {
            const closed = runCloseResidualsRequest(
                msg.modelId,
                msg.plan,
                msg.residuals,
                msg.settingsOverride,
                reportProgress,
            );
            out = {
                type: 'closed-residuals',
                requestId: msg.requestId,
                plan: closed.plan,
                placed: closed.placed,
                unresolved: closed.unresolved,
            };
        }
    } catch (error) {
        // The stack matters more than the message here: the failure is usually
        // a module reaching for something the realm does not have, and only the
        // stack names the module.
        out = {
            type: 'error',
            requestId: msg.requestId,
            error: error instanceof Error ? error.message : 'Unknown worker error',
            stack: error instanceof Error ? error.stack : undefined,
        };
    }
    if (transfer && transfer.length > 0) {
        (self as unknown as { postMessage: (message: unknown, transfer: Transferable[]) => void }).postMessage(out, transfer);
    } else {
        self.postMessage(out);
    }
};
