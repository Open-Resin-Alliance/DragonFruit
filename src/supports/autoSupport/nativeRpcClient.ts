/**
 * Worker-side sync native RPC for hot auto-support kernels.
 *
 * The auto-support planner runs synchronously inside a Worker. On desktop the
 * worker posts a binary request plus a SharedArrayBuffer to the main thread,
 * waits on Atomics, and the main thread forwards the raw bytes to a Tauri
 * command and writes the reply back into that buffer. Outside Tauri (or if the
 * bridge fails) the caller keeps its JS implementation.
 */
import { setNativeSolverDiagnosticsEnabled } from './nativeDiagnostics';

export interface NativeFrameSystemInput {
    freeCount: number;
    elementCount: number;
    /** Inverse 6x6 diagonal stiffness blocks, row-major per free node. */
    invDiag: Float64Array;
    freeA: Int32Array;
    freeB: Int32Array;
    rot: Float64Array;
    stiff: Float64Array;
}

export interface NativeFrameCgResult {
    converged: boolean;
    u: Float64Array;
    /** Rust solve time reported in the response header (excludes worker IPC). */
    solveMs: number;
}

export type SyncNativeRpcTransport = (
    command: string,
    request: Uint8Array,
    responseBytes: number,
) => Uint8Array | null;

export interface SyncNativeRpcTransportOptions {
    /**
     * Allow synchronous single-item native RPCs. Disabled for the desktop
     * worker transport (and the Node benchmark, which mirrors it): every sync
     * call crosses WebView2/Tauri IPC, so per-candidate checks and builders
     * must fall back to JS while whole-phase/batched ops stay native.
     */
    singleItemOps?: boolean;
}

const FRAME_MAGIC = 0x31465341; // "ASF1"
const FRAME_RESPONSE_HEADER_BYTES = 16;
const FRAME_REQUEST_HEADER_BYTES = 24;

let transport: SyncNativeRpcTransport | null = null;
let singleItemOpsEnabled = true;
let nativeSolverEnabled = false;
let keyCounter = 0;
const uploadedFrameSystemKeys = new Set<string>();

export function setNativeRpcTransport(
    next: SyncNativeRpcTransport | null,
    options?: SyncNativeRpcTransportOptions,
): void {
    transport = next;
    singleItemOpsEnabled = next !== null && options?.singleItemOps !== false;
    uploadedFrameSystemKeys.clear();
}

export function isSingleItemNativeRpcEnabled(): boolean {
    return singleItemOpsEnabled;
}

export function setNativeSolverEnabled(enabled: boolean): void {
    nativeSolverEnabled = enabled;
    uploadedFrameSystemKeys.clear();
    setNativeSolverDiagnosticsEnabled(enabled);
}

export function canUseNativeFrameSolver(): boolean {
    return nativeSolverEnabled && transport !== null;
}

export function canUseNativeRpc(): boolean {
    return nativeSolverEnabled && transport !== null;
}

/** Send one raw binary request through the worker's sync native bridge. */
export function callNativeSyncRpc(
    command: string,
    request: Uint8Array,
    responseBytes: number,
): Uint8Array | null {
    if (!nativeSolverEnabled || !transport) return null;
    try {
        return transport(command, request, responseBytes);
    } catch {
        return null;
    }
}

export function createNativeFrameSystemKey(): string {
    keyCounter += 1;
    const random = typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    return `frame-${keyCounter}-${random}`;
}

function align8(value: number): number {
    return (value + 7) & ~7;
}

function writeTypedArrayLE(target: Uint8Array, offset: number, source: ArrayBufferView): void {
    target.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength), offset);
}

function encodeFrameRequest(
    key: string,
    includeSystem: boolean,
    system: NativeFrameSystemInput,
    rhs: Float64Array,
    maxIter: number,
): Uint8Array {
    const encoder = new TextEncoder();
    const keyBytes = encoder.encode(key);
    const dof = system.freeCount * 6;
    const keyEnd = FRAME_REQUEST_HEADER_BYTES + keyBytes.byteLength;
    let offset = align8(keyEnd);
    const rhsByteLength = dof * 8;
    const systemByteLength = includeSystem
        ? system.invDiag.byteLength + system.freeA.byteLength + system.freeB.byteLength
            + system.rot.byteLength + system.stiff.byteLength
        : 0;
    const bytes = new Uint8Array(offset + rhsByteLength + systemByteLength);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, FRAME_MAGIC, true);
    view.setUint32(4, includeSystem ? 1 : 0, true);
    view.setUint32(8, system.freeCount, true);
    view.setUint32(12, system.elementCount, true);
    view.setUint32(16, maxIter, true);
    view.setUint32(20, keyBytes.byteLength, true);
    bytes.set(keyBytes, FRAME_REQUEST_HEADER_BYTES);
    offset = align8(keyEnd);
    writeTypedArrayLE(bytes, offset, rhs);
    offset += rhsByteLength;
    if (includeSystem) {
        writeTypedArrayLE(bytes, offset, system.invDiag);
        offset += system.invDiag.byteLength;
        writeTypedArrayLE(bytes, offset, system.freeA);
        offset += system.freeA.byteLength;
        writeTypedArrayLE(bytes, offset, system.freeB);
        offset += system.freeB.byteLength;
        writeTypedArrayLE(bytes, offset, system.rot);
        offset += system.rot.byteLength;
        writeTypedArrayLE(bytes, offset, system.stiff);
    }
    return bytes;
}

function decodeFrameResponse(bytes: Uint8Array, dof: number): {
    status: number;
    result: NativeFrameCgResult | null;
} {
    if (bytes.byteLength < FRAME_RESPONSE_HEADER_BYTES) return { status: -1, result: null };
    const view = new DataView(bytes.buffer, bytes.byteOffset, FRAME_RESPONSE_HEADER_BYTES);
    const status = view.getUint32(0, true);
    const responseDof = view.getUint32(4, true);
    const solveMs = view.getFloat64(8, true);
    if (status === 2) return { status, result: null };
    if ((status !== 0 && status !== 1) || responseDof !== dof) {
        return { status, result: null };
    }
    const expectedLength = FRAME_RESPONSE_HEADER_BYTES + dof * 8;
    if (bytes.byteLength < expectedLength) return { status: -1, result: null };
    const raw = new Uint8Array(dof * 8);
    raw.set(bytes.subarray(FRAME_RESPONSE_HEADER_BYTES, expectedLength));
    return {
        status,
        result: {
            converged: status === 0,
            u: new Float64Array(raw.buffer),
            solveMs: Number.isFinite(solveMs) ? solveMs : 0,
        },
    };
}

/**
 * Solve one frame RHS through the sync native bridge. Returns null when the
 * native path is disabled or unavailable so the caller can run its JS loop.
 */
export function solveFrameCgNative(
    key: string,
    system: NativeFrameSystemInput,
    rhs: Float64Array,
    maxIter: number,
): NativeFrameCgResult | null {
    if (!nativeSolverEnabled || !transport) return null;
    if (system.freeCount <= 0 || system.invDiag.length !== system.freeCount * 36) return null;
    if (rhs.length !== system.freeCount * 6) return null;
    let includeSystem = !uploadedFrameSystemKeys.has(key);
    for (let attempt = 0; attempt < 2; attempt++) {
        const request = encodeFrameRequest(key, includeSystem, system, rhs, maxIter);
        const responseBytes = FRAME_RESPONSE_HEADER_BYTES + system.freeCount * 6 * 8;
        const response = callNativeSyncRpc(
            'auto_support_frame_solve_raw',
            request,
            responseBytes,
        );
        if (!response) return null;
        const decoded = decodeFrameResponse(response, system.freeCount * 6);
        if (decoded.status === 2 && !includeSystem) {
            includeSystem = true;
            uploadedFrameSystemKeys.delete(key);
            continue;
        }
        if (!decoded.result) return null;
        uploadedFrameSystemKeys.add(key);
        return decoded.result;
    }
    return null;
}
