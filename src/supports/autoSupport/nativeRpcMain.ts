/**
 * Main-thread endpoint for a worker's synchronous native RPC request.
 *
 * The worker sends a raw request plus a SharedArrayBuffer and waits with
 * Atomics.wait. This handler forwards the request to Tauri and copies the
 * response into the shared buffer (header: [status, length]), then wakes the
 * worker. The main thread stays responsive while Tauri computes.
 */
import { loadTauriCore } from '@/utils/tauriMeshBridge';

export interface WorkerNativeRpcRequest {
    type: 'native-rpc';
    command: string;
    request: Uint8Array | ArrayBuffer;
    responseBuffer: SharedArrayBuffer;
}

const CONTROL_BYTES = 8;
const MAX_NATIVE_RESPONSE_BYTES = 64 * 1024 * 1024;

export async function handleWorkerNativeRpcRequest(message: WorkerNativeRpcRequest): Promise<void> {
    const control = new Int32Array(message.responseBuffer, 0, 2);
    try {
        const core = await loadTauriCore();
        if (!core) throw new Error('Tauri runtime is unavailable');
        const requestBytes = message.request instanceof Uint8Array
            ? message.request
            : new Uint8Array(message.request);
        const response = await core.invoke<ArrayBuffer | Uint8Array | number[]>(
            message.command,
            requestBytes,
            { headers: { 'Content-Type': 'application/octet-stream' } },
        );
        const bytes = response instanceof ArrayBuffer
            ? new Uint8Array(response)
            : response instanceof Uint8Array
                ? response
                : new Uint8Array(response);
        const capacity = message.responseBuffer.byteLength - CONTROL_BYTES;
        if (bytes.byteLength > capacity || bytes.byteLength > MAX_NATIVE_RESPONSE_BYTES) {
            throw new Error(`native RPC response ${bytes.byteLength} exceeds shared buffer ${capacity}`);
        }
        new Uint8Array(message.responseBuffer, CONTROL_BYTES, bytes.byteLength).set(bytes);
        Atomics.store(control, 1, bytes.byteLength);
        Atomics.store(control, 0, 1);
        Atomics.notify(control, 0);
    } catch (error) {
        console.warn('[AutoSupport] Native RPC failed; worker falls back to JS:', error);
        Atomics.store(control, 1, 0);
        Atomics.store(control, 0, 2);
        Atomics.notify(control, 0);
    }
}
