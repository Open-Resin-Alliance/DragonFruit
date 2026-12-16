/**
 * Run `task` over `items` with at most `limit` in flight, and resolve when every
 * item has been handled.
 *
 * Results are discarded: the task records whatever it produced. That is the shape
 * this is for — overlapping the native round trips an import makes, where the
 * phases inside one item are partly serial (parse, classify) and partly
 * not (a GPU bake), so two in flight let one item's serial phase run during
 * another's.
 *
 * Rejections are the caller's problem: wrap the task body if an item may fail
 * without failing the batch.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        await task(items[index]);
      }
    }),
  );
}

const MIB = 1024 * 1024;

/**
 * How many items of one import batch to hand to native at once. The mesh pool runs
 * one per thread and queues the rest, so every item goes at once; only files large
 * enough that parsing several together strains memory go one or two at a time, and
 * each of those spreads over the pool on its own.
 */
export function computeImportBatchConcurrency(itemCount: number, byteSizes?: readonly number[]): number {
  let cap = itemCount;
  if (byteSizes) {
    let largest = 0;
    let total = 0;
    for (const size of byteSizes) {
      largest = Math.max(largest, size);
      total += size;
    }
    if (largest > 250 * MIB) cap = 1;
    else if (largest > 100 * MIB || total > 250 * MIB) cap = 2;
  }
  return Math.max(1, Math.min(itemCount, cap));
}
