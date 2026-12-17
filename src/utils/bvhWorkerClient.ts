/**
 * Main-thread client for `bvh.worker.ts`. An import's BVH builds off this thread, and a batch
 * builds several at once, on at most one worker per hardware thread.
 */

import type * as THREE from 'three';

import { accelerateGeometry } from './bvh';
import { adoptBvh, bvhBuildRequest, type BvhBuildRequest, type BvhBuildResponse } from './bvhWorkerBuild';

interface Job {
  request: BvhBuildRequest;
  resolve: (response: BvhBuildResponse | null) => void;
}

const idle: Worker[] = [];
const queue: Job[] = [];
let workerCount = 0;
/** Set once a worker fails to start or dies; every build after that runs on the main thread. */
let workersBroken = false;

function poolSize(): number {
  const threads = globalThis.navigator?.hardwareConcurrency;
  return typeof threads === 'number' && threads > 0 ? threads : 4;
}

function spawn(): Worker | null {
  try {
    const worker = new Worker(new URL('./bvh.worker.ts', import.meta.url), { type: 'module' });
    workerCount += 1;
    return worker;
  } catch (error) {
    console.warn('[bvhWorker] could not start a worker; building on the main thread', error);
    workersBroken = true;
    return null;
  }
}

function run(worker: Worker, job: Job): void {
  worker.onmessage = (event: MessageEvent<BvhBuildResponse>) => {
    job.resolve(event.data);
    const next = queue.shift();
    if (next) {
      run(worker, next);
      return;
    }
    idle.push(worker);
    // The batch is done: one worker stays warm, the rest let their memory go.
    if (idle.length === workerCount) {
      while (idle.length > 1) {
        idle.pop()?.terminate();
        workerCount -= 1;
      }
    }
  };
  worker.onerror = (event) => {
    console.warn('[bvhWorker] worker failed; building on the main thread', event.message);
    workersBroken = true;
    worker.terminate();
    workerCount -= 1;
    job.resolve(null);
    for (const waiting of queue.splice(0)) waiting.resolve(null);
  };
  const { position, index } = job.request;
  worker.postMessage(job.request, [position.buffer, index.buffer]);
}

function dispatch(job: Job): void {
  const worker = idle.pop() ?? (workerCount < poolSize() ? spawn() : null);
  if (worker) run(worker, job);
  else if (workerCount > 0) queue.push(job);
  else job.resolve(null);
}

/**
 * Builds `geometry`'s BVH in a worker, from copies of its arrays, so the geometry keeps its
 * own: its resident record and an occlusion bake in flight read them. Builds on this thread
 * when there is no worker (a test, the server, a worker that failed) or the build failed.
 * Resolves with where the tree was built.
 */
export async function accelerateGeometryOffThread(
  geometry: THREE.BufferGeometry,
): Promise<'worker' | 'main thread'> {
  const request = workersBroken || typeof Worker === 'undefined' ? null : bvhBuildRequest(geometry);
  const response = request
    ? await new Promise<BvhBuildResponse | null>((resolve) => dispatch({ request, resolve }))
    : null;
  if (response && 'built' in response) {
    adoptBvh(geometry, response.built);
    return 'worker';
  }
  if (response) console.warn('[bvhWorker] build failed; building on the main thread', response.error);
  accelerateGeometry(geometry);
  return 'main thread';
}
