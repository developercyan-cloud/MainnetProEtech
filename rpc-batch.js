/**
 * Process JSON-RPC batches in bounded, sequential work.
 * The gateway intentionally executes one request at a time so Blockscout can
 * submit batches larger than the old hard limit of 20 without creating an
 * upstream request burst against the fork provider.
 */
export const MAX_RPC_BATCH_ITEMS = 500;

export async function processRpcBatch(items, handler) {
  if (!Array.isArray(items)) throw new TypeError("JSON-RPC batch must be an array");
  if (items.length > MAX_RPC_BATCH_ITEMS) {
    throw new RangeError(`Batch exceeds maximum of ${MAX_RPC_BATCH_ITEMS} requests`);
  }
  const results = [];
  for (const item of items) {
    const response = await handler(item);
    if (response !== null && response !== undefined) results.push(response);
  }
  return results;
}
