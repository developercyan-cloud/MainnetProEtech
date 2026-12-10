import test from "node:test";
import assert from "node:assert/strict";
import { verifyLoadedSnapshot } from "../anvil-state-persistence.js";

const hash = n => "0x" + BigInt(n).toString(16).padStart(64, "0");
const block = (number, parentHash) => ({
  block: { number: "0x" + number.toString(16), hash: hash(number), parentHash },
  receipts: []
});

function makeArchive() {
  const recordsByNumber = new Map([
    [100, block(100, hash(99))],
    [101, block(101, hash(100))],
    [102, block(102, hash(101))]
  ]);
  return {
    recordsByNumber,
    lastArchivedNumber: 102,
    lastArchivedHash: hash(102)
  };
}

function rpcFor(number) {
  return async (method, params) => {
    if (method === "eth_blockNumber") return "0x" + number.toString(16);
    if (method === "eth_getBlockByNumber") {
      const requested = Number(BigInt(params[0]));
      return { number: params[0], hash: hash(requested) };
    }
    throw new Error("Unexpected RPC method: " + method);
  };
}

test("accepts an exact archive-tip snapshot only with matching shutdown metadata", async () => {
  const archive = makeArchive();
  const result = await verifyLoadedSnapshot({
    rpc: rpcFor(102), archive, source: "manual",
    snapshot: { blockNumber: 102, blockHash: hash(102) }
  });
  assert.equal(result.recoverySafe, true);
  assert.equal(result.stateCompleteness, "verified_shutdown_snapshot");
});

test("does not authorize an exact-tip snapshot without shutdown metadata", async () => {
  const archive = makeArchive();
  const result = await verifyLoadedSnapshot({
    rpc: rpcFor(102), archive, source: "rpc-state",
    snapshot: { blockNumber: null, blockHash: null }
  });
  assert.equal(result.recoverySafe, false);
  assert.equal(result.stateCompleteness, "unknown");
});

test("recognizes a multi-block ancestor but keeps recovery writes blocked", async () => {
  const archive = makeArchive();
  const result = await verifyLoadedSnapshot({
    rpc: rpcFor(100), archive, source: "manual",
    snapshot: { blockNumber: 100, blockHash: hash(100) }
  });
  assert.equal(result.chainAncestry, "verified");
  assert.equal(result.stateCompleteness, "unknown");
  assert.equal(result.recoverySafe, false);
});

test("rejects an ancestor whose archived descendants do not link", async () => {
  const archive = makeArchive();
  archive.recordsByNumber.set(101, block(101, hash(999)));
  await assert.rejects(
    verifyLoadedSnapshot({
      rpc: rpcFor(100), archive, source: "manual",
      snapshot: { blockNumber: 100, blockHash: hash(100) }
    }),
    /ANVIL_RESTORE_ANCESTRY_UNVERIFIED/
  );
});
