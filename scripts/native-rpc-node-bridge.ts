import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import type * as THREE from 'three';
import { setNativeRpcTransport, setNativeSolverEnabled } from '../src/supports/autoSupport/nativeRpcClient';
import { COLUMN_MAP_CELL_MM, supportColumnMapClearances } from '../src/supports/PlacementLogicV3/SmartPlacementV3';
import type { NativeAutoSupportPrecompute, NativeColumnMapPrecompute, NativeSdfGridSnapshot } from '../src/supports/autoSupport/nativePrecomputeTypes';

const BRIDGE_BIN_NAME = process.platform === 'win32'
    ? 'auto_support_rpc_bridge.exe'
    : 'auto_support_rpc_bridge';

const WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');

const child = spawn(workerData.binPath, [], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const queue = [];

function flushQueue() {
  if (queue.length === 0) return;
  const item = queue[0];
  if (item.sent) return;
  item.sent = true;
  const cmdBuf = Buffer.from(item.command, 'utf8');
  const header = Buffer.allocUnsafe(8 + cmdBuf.length);
  header.writeUInt32LE(cmdBuf.length, 0);
  cmdBuf.copy(header, 4);
  header.writeUInt32LE(item.request.byteLength, 4 + cmdBuf.length);
  child.stdin.write(header);
  if (item.request.byteLength > 0) {
    child.stdin.write(Buffer.from(item.request));
  }
}

child.stdout.on('data', (chunk) => {
  buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
  while (buf.length >= 4 && queue.length > 0) {
    const respLen = buf.readUInt32LE(0);
    if (buf.length < 4 + respLen) break;
    const resp = buf.subarray(4, 4 + respLen);
    buf = buf.subarray(4 + respLen);
    const item = queue.shift();
    const control = new Int32Array(item.responseBuffer, 0, 2);
    const capacity = item.responseBuffer.byteLength - 8;
    if (resp.length > capacity) {
      Atomics.store(control, 1, 0);
      Atomics.store(control, 0, 2);
      Atomics.notify(control, 0);
    } else {
      new Uint8Array(item.responseBuffer, 8, resp.length).set(resp);
      Atomics.store(control, 1, resp.length);
      Atomics.store(control, 0, 1);
      Atomics.notify(control, 0);
    }
    flushQueue();
  }
});

child.on('exit', () => {
  while (queue.length > 0) {
    const item = queue.shift();
    const control = new Int32Array(item.responseBuffer, 0, 2);
    Atomics.store(control, 1, 0);
    Atomics.store(control, 0, 2);
    Atomics.notify(control, 0);
  }
});

parentPort.on('message', (msg) => {
  if (msg.type === 'close') {
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
    parentPort.postMessage({ type: 'closed' });
    return;
  }
  queue.push({ command: msg.command, request: msg.request, responseBuffer: msg.responseBuffer, sent: false });
  flushQueue();
});
`;

function extractWorldTriangleSoup(mesh: THREE.Mesh): Float32Array {
    mesh.updateMatrixWorld(true);
    const geom = mesh.geometry;
    const pos = geom.getAttribute('position');
    const idx = geom.getIndex();
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    const out = new Float32Array(triCount * 9);
    const m = mesh.matrixWorld.elements;
    for (let t = 0; t < triCount; t++) {
        for (let k = 0; k < 3; k++) {
            const vi = idx ? idx.getX(t * 3 + k) : t * 3 + k;
            const x = pos.getX(vi);
            const y = pos.getY(vi);
            const z = pos.getZ(vi);
            const o = t * 9 + k * 3;
            out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
            out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
            out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        }
    }
    return out;
}

export interface NativeNodeBridge {
    precomputeMesh(mesh: THREE.Mesh, modelId: string, cacheKey: string): NativeAutoSupportPrecompute;
    dispose(): Promise<void>;
}

export function createNativeNodeBridge(): NativeNodeBridge {
    const binPath = resolve(join(
        process.cwd(),
        'rust',
        'dragonfruit-auto-support',
        'target',
        'release',
        BRIDGE_BIN_NAME,
    ));
    if (!existsSync(binPath)) {
        throw new Error(`Missing native RPC bridge binary at ${binPath}. Run: cargo build --release --manifest-path rust/dragonfruit-auto-support/Cargo.toml --bin auto_support_rpc_bridge`);
    }

    const worker = new Worker(WORKER_SCRIPT, { eval: true, workerData: { binPath } });
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    let sharedResponseBuffer: SharedArrayBuffer | null = null;
    const syncCall = (command: string, request: Uint8Array, responseBytes: number): Uint8Array | null => {
        const requiredBytes = 8 + Math.max(0, responseBytes);
        let responseBuffer = sharedResponseBuffer;
        if (!responseBuffer || responseBuffer.byteLength < requiredBytes) {
            responseBuffer = new SharedArrayBuffer(requiredBytes);
            sharedResponseBuffer = responseBuffer;
        }
        const header = new Int32Array(responseBuffer, 0, 2);
        Atomics.store(header, 0, 0);
        Atomics.store(header, 1, 0);
        worker.postMessage({ type: 'rpc', command, request, responseBuffer });
        const waited = Atomics.wait(header, 0, 0, 30_000);
        if (waited === 'timed-out') {
            sharedResponseBuffer = null;
            return null;
        }
        if (Atomics.load(header, 0) !== 1) return null;
        const length = Atomics.load(header, 1);
        if (length <= 0 || length > responseBytes) return null;
        return new Uint8Array(responseBuffer, 8, length).slice();
    };

    // Mirror the desktop worker: sync per-item RPCs are disabled by default
    // because each one pays a full cross-process round trip. Set the env flag
    // to exercise the native single-item wrappers while debugging.
    setNativeRpcTransport(syncCall, {
        singleItemOps: process.env.DRAGONFRUIT_NATIVE_SINGLE_ITEM_RPC === '1',
    });
    setNativeSolverEnabled(true);

    const precomputeMesh = (mesh: THREE.Mesh, modelId: string, cacheKey: string): NativeAutoSupportPrecompute => {
        const soup = extractWorldTriangleSoup(mesh);
        const triCount = Math.floor(soup.length / 9);
        const idBytes = encoder.encode(modelId);
        const regPayload = new Uint8Array(8 + idBytes.byteLength + soup.byteLength);
        const dv = new DataView(regPayload.buffer);
        dv.setUint32(0, idBytes.byteLength, true);
        regPayload.set(idBytes, 4);
        dv.setUint32(4 + idBytes.byteLength, triCount, true);
        regPayload.set(new Uint8Array(soup.buffer, soup.byteOffset, soup.byteLength), 8 + idBytes.byteLength);
        const regResp = syncCall('register_mesh', regPayload, 4096);
        if (!regResp || decoder.decode(regResp) !== 'OK') {
            throw new Error(`register_mesh failed: ${regResp ? decoder.decode(regResp) : 'no response'}`);
        }

        const determinantSign = mesh.matrixWorld.determinant() < 0 ? -1 : 1;
        const clearances = supportColumnMapClearances().map((clearanceMm) => ({
            clearanceMm,
            cellMm: COLUMN_MAP_CELL_MM,
        }));
        const preReq = encoder.encode(JSON.stringify({
            cacheKey,
            meshId: modelId,
            cellSizeMm: 0.5,
            marginCells: 2,
            maxSdfCells: 12_000_000,
            determinantSign,
            clearances,
        }));
        const preResp = syncCall('auto_support_precompute', preReq, 1024 * 1024);
        if (!preResp) throw new Error('auto_support_precompute returned no response');
        const preText = decoder.decode(preResp);
        if (preText.startsWith('ERR:')) throw new Error(preText);
        const metadata = JSON.parse(preText) as {
            cacheKey: string;
            buildMs: number;
            sdfGrid: {
                cellSizeMm: number;
                minQx: number;
                minQy: number;
                minQz: number;
                nx: number;
                ny: number;
                nz: number;
                bufferId: string;
            } | null;
            columnMaps: Array<{
                clearanceMm: number;
                cellMm: number;
                originX: number;
                originY: number;
                width: number;
                height: number;
                radiusMm: number;
                vertexCount: number;
                buildMs: number;
                bufferId: string;
            }>;
        };

        const readF32 = (bufferId: string, expectedFloats: number): Float32Array => {
            const req = encoder.encode(JSON.stringify({ cacheKey, bufferId }));
            const maxBytes = Math.max(4096, expectedFloats * 4 + 1024);
            const raw = syncCall('auto_support_precompute_read', req, maxBytes);
            if (!raw) throw new Error(`auto_support_precompute_read(${bufferId}) returned no response`);
            return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
        };

        let sdfGrid: NativeSdfGridSnapshot | undefined;
        if (metadata.sdfGrid) {
            const g = metadata.sdfGrid;
            const values = readF32(g.bufferId, g.nx * g.ny * g.nz);
            sdfGrid = {
                cellSizeMm: g.cellSizeMm,
                minQx: g.minQx,
                minQy: g.minQy,
                minQz: g.minQz,
                nx: g.nx,
                ny: g.ny,
                nz: g.nz,
                values,
            };
        }

        const columnMaps: NativeColumnMapPrecompute[] = metadata.columnMaps.map((m) => ({
            clearanceMm: m.clearanceMm,
            snapshot: {
                cellMm: m.cellMm,
                originX: m.originX,
                originY: m.originY,
                width: m.width,
                height: m.height,
                lowestZ: readF32(m.bufferId, m.width * m.height),
                radiusMm: m.radiusMm,
                vertexCount: m.vertexCount,
                buildMs: m.buildMs,
            },
        }));

        return {
            cacheKey,
            ...(sdfGrid ? { sdfGrid } : {}),
            columnMaps,
            diagnostics: {
                cacheHit: false,
                nativeBuildMs: metadata.buildMs,
                sdfGrid: Boolean(sdfGrid),
                columnMapCount: columnMaps.length,
            },
        };
    };

    const dispose = async (): Promise<void> => {
        setNativeSolverEnabled(false);
        setNativeRpcTransport(null);
        worker.postMessage({ type: 'close' });
        await worker.terminate();
    };

    return { precomputeMesh, dispose };
}
