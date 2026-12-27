/**
 * Off-thread geometry baking worker for mirror operations.
 *
 * Receives typed-array views of position / index data together with the list
 * of world axes to flip (0=X, 1=Y, 2=Z). Each axis is applied in order,
 * matching the sequential behaviour of bakeMirrorIntoGeometry:
 *   • Negate the relevant component in every position vector.
 *   • Swap the winding order of every triangle (to preserve front-face).
 *
 * All incoming arrays were transferred (zero-copy) from the main thread.
 * The modified arrays are transferred back the same way.
 */

type BakeRequest = {
  positions: Float32Array;
  indices: Uint16Array | Uint32Array;
  posItemSize: number;
  /** Axis indices to bake in order, e.g. [0] for X, [0,1] for X then Y. */
  axes: number[];
};

type BakeResponse = {
  positions: Float32Array;
  indices: Uint16Array | Uint32Array;
};

self.onmessage = (e: MessageEvent<BakeRequest>) => {
  const { positions, indices, posItemSize, axes } = e.data;

  for (const axisIndex of axes) {
    for (let i = axisIndex; i < positions.length; i += posItemSize) {
      positions[i] = -positions[i];
    }
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const tmp = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = tmp;
    }
  }

  const response: BakeResponse = { positions, indices };
  (self as unknown as Worker).postMessage(response, [positions.buffer, indices.buffer]);
};

export {};
