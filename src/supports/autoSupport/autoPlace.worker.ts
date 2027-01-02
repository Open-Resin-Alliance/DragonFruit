/**
 * Auto-support worker shell. The bodies are shared with the client's tests:
 * `runAutoPlaceRequest` plans, `runSupportAnalysisRequest` evaluates the
 * existing forest. Both run on this thread so the panel never solves a large
 * model on the main thread.
 */

import {
    runAutoPlaceRequest,
    runAutoPlaceWarmRequest,
    runReinforcePostClosureRequest,
    runSupportAnalysisRequest,
    type AutoPlaceWorkerRequest,
    type AutoPlaceWorkerResponse,
} from './autoPlace.worker.shared';
import type { AutoPlaceProgress } from './autoPlaceProgress';
import { setNativeRpcTransport } from './nativeRpcClient';

const hasSab = typeof SharedArrayBuffer !== 'undefined'
    && typeof Atomics !== 'undefined'
    && typeof Atomics.wait === 'function';
const hasXhr = typeof XMLHttpRequest !== 'undefined';
const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
const DF_RPC_BASE = isWindows ? 'http://df-rpc.localhost/' : 'df-rpc://localhost/';

let nativeRpcSeq = 0;
let xhrDisabled = !hasXhr;
let sharedResponseBuffer: SharedArrayBuffer | null = null;

const callViaXhr = (command: string, request: Uint8Array, responseBytes: number): Uint8Array | null => {
    if (xhrDisabled) return null;
    try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${DF_RPC_BASE}${command}`, false);
        xhr.responseType = 'arraybuffer';
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.send(request as unknown as XMLHttpRequestBodyInit);
        if (xhr.status !== 200 || !(xhr.response instanceof ArrayBuffer)) {
            xhrDisabled = true;
            return null;
        }
        if (xhr.response.byteLength <= 0 || xhr.response.byteLength > responseBytes) return null;
        return new Uint8Array(xhr.response);
    } catch {
        xhrDisabled = true;
        return null;
    }
};

const callViaSab = (command: string, request: Uint8Array, responseBytes: number): Uint8Array | null => {
    if (!hasSab) return null;
    try {
        const requiredBytes = 8 + Math.max(0, responseBytes);
        let responseBuffer = sharedResponseBuffer;
        if (!responseBuffer || responseBuffer.byteLength < requiredBytes) {
            responseBuffer = new SharedArrayBuffer(requiredBytes);
            sharedResponseBuffer = responseBuffer;
        }
        const header = new Int32Array(responseBuffer, 0, 2);
        Atomics.store(header, 0, 0);
        Atomics.store(header, 1, 0);
        self.postMessage({
            type: 'native-rpc',
            id: ++nativeRpcSeq,
            command,
            request,
            responseBuffer,
        });
        const waited = Atomics.wait(header, 0, 0, 15_000);
        if (waited === 'timed-out') {
            sharedResponseBuffer = null;
            return null;
        }
        if (Atomics.load(header, 0) !== 1) return null;
        const length = Atomics.load(header, 1);
        if (length <= 0 || length > responseBytes) return null;
        return new Uint8Array(responseBuffer, 8, length).slice();
    } catch {
        sharedResponseBuffer = null;
        return null;
    }
};

try {
    if (hasXhr || hasSab) {
        // Prefer direct Worker -> Rust sync XHR via the `df-rpc` custom
        // protocol (no COOP/COEP headers or main-thread bounce required), and
        // fall back to SharedArrayBuffer + Atomics if XHR is unavailable.
        // Single-item native RPCs stay disabled so per-candidate checks run in
        // JS while whole-phase/batch ops cross the bridge once.
        setNativeRpcTransport((command, request, responseBytes) => {
            const xhrResult = callViaXhr(command, request, responseBytes);
            if (xhrResult !== null) return xhrResult;
            return callViaSab(command, request, responseBytes);
        }, { singleItemOps: false });
    }
} catch {
    // Neither transport is available in this realm; the JS solver stays active.
}

self.onmessage = (event: MessageEvent<AutoPlaceWorkerRequest>) => {
    const msg = event.data;
    if (!msg || (msg.type !== 'run' && msg.type !== 'analyze' && msg.type !== 'warm' && msg.type !== 'reinforce-post-closure')) return;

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
    try {
        if (msg.type === 'warm') {
            runAutoPlaceWarmRequest(msg.payload);
            out = { type: 'warm-done', requestId: msg.requestId };
        } else if (msg.type === 'reinforce-post-closure') {
            out = {
                type: 'reinforce-post-closure-done',
                requestId: msg.requestId,
                plan: runReinforcePostClosureRequest(msg.payload),
            };
        } else {
            out = msg.type === 'run'
                ? {
                    type: 'result',
                    requestId: msg.requestId,
                    // The main thread already holds the pre-run snapshot; it
                    // reattaches it so no second state copy crosses the wire.
                    plan: (() => {
                        const plan = runAutoPlaceRequest(msg.payload, reportProgress);
                        return plan ? { ...plan, before: undefined as never } : null;
                    })(),
                }
                : {
                    type: 'analysis',
                    requestId: msg.requestId,
                    result: runSupportAnalysisRequest(msg.payload, reportProgress),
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
    self.postMessage(out);
};
