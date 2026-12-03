import test from "node:test";
import assert from "node:assert/strict";
import { MAX_RPC_BATCH_ITEMS, processRpcBatch } from "./rpc-batch.js";

test("processes batches larger than the former 20-request gateway limit", async () => {
  const items = Array.from({ length: 75 }, (_, id) => ({ id, method: "eth_chainId" }));
  const seen = [];
  const results = await processRpcBatch(items, async item => {
    seen.push(item.id);
    return { jsonrpc: "2.0", id: item.id, result: "0x1" };
  });
  assert.equal(results.length, 75);
  assert.deepEqual(seen, items.map(item => item.id));
  assert.deepEqual(results.map(item => item.id), items.map(item => item.id));
});

test("processes batch items sequentially to avoid upstream request bursts", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  await processRpcBatch([1, 2, 3, 4], async value => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 2));
    inFlight--;
    return value;
  });
  assert.equal(maxInFlight, 1);
});

test("rejects batches above the protective total request limit", async () => {
  const items = Array.from({ length: MAX_RPC_BATCH_ITEMS + 1 }, () => ({}));
  await assert.rejects(() => processRpcBatch(items, async item => item), /maximum/);
});


test("omits notification responses from a JSON-RPC batch", async () => {
  const results = await processRpcBatch([
    { jsonrpc: "2.0", method: "eth_chainId" },
    { jsonrpc: "2.0", id: 2, method: "eth_chainId" }
  ], async item => item.id === undefined ? null : ({ jsonrpc: "2.0", id: item.id, result: "0x1" }));
  assert.deepEqual(results, [{ jsonrpc: "2.0", id: 2, result: "0x1" }]);
});

test("returns an empty response list when every batch item is a notification", async () => {
  const results = await processRpcBatch([
    { jsonrpc: "2.0", method: "eth_chainId" },
    { jsonrpc: "2.0", method: "net_version" }
  ], async () => null);
  assert.deepEqual(results, []);
});
