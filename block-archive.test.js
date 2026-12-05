import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlockArchive } from "./block-archive.js";

const hash = n => "0x" + n.toString(16).padStart(64, "0");
const hex = n => "0x" + n.toString(16);

function fixtureRpc() {
  const blocks = new Map();
  const receipts = new Map();
  let latest = 16;
  const baseline = { number: hex(16), hash: hash(16), parentHash: hash(15), transactions: [] };
  const tx = { hash: hash(100), from: "0x" + "1".repeat(40), to: "0x" + "2".repeat(40), blockHash: hash(17), blockNumber: hex(17) };
  const block = { number: hex(17), hash: hash(17), parentHash: hash(16), transactions: [tx] };
  const log = { address: "0x" + "3".repeat(40), topics: ["0x" + "4".repeat(64)], data: "0x01", blockNumber: block.number, blockHash: block.hash, transactionHash: tx.hash, transactionIndex: "0x0", logIndex: "0x0", removed: false };
  const receipt = { transactionHash: tx.hash, blockHash: block.hash, blockNumber: block.number, status: "0x1", logs: [log] };
  const emptyBlock = { number: hex(18), hash: hash(18), parentHash: hash(17), transactions: [] };
  blocks.set(16, baseline);
  blocks.set(17, block);
  blocks.set(18, emptyBlock);
  receipts.set(tx.hash, receipt);
  return {
    setLatest(n) { latest = n; },
    async rpc(method, params = []) {
      if (method === "eth_blockNumber") return hex(latest);
      if (method === "eth_getBlockByNumber") return blocks.get(Number(BigInt(params[0]))) || null;
      if (method === "eth_getTransactionReceipt") return receipts.get(params[0].toLowerCase()) || null;
      throw new Error("Unexpected RPC method: " + method);
    },
    tx, block, receipt
  };
}

test("persists the fork-head baseline across restart and archives later transactions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const first = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await first.pollOnce(); // baseline must survive even if no transaction was archived yet
    const restarted = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    f.setLatest(17);
    await restarted.pollOnce();
    const status = restarted.getStatus();
    assert.equal(status.archivedBlocks, 2);
    assert.equal(status.archivedTransactions, 1);
    const reloaded = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    assert.equal(reloaded.getStatus().archivedBlocks, 2);
    assert.equal(reloaded.getStatus().archivedTransactions, 1);
    assert.equal(reloaded.recordsByNumber.get(17).receipts[0].transactionHash, f.tx.hash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rebuilds baseline metadata if shutdown interrupts the metadata write", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const first = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await first.pollOnce();
    fs.rmSync(path.join(dir, "anvil-block-archive.meta.json"), { force: true });

    const restarted = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    assert.equal(restarted.getStatus().baselineNumber, 16);
    assert.equal(restarted.getStatus().archivedBlocks, 1);
    f.setLatest(17);
    await restarted.pollOnce();
    assert.equal(restarted.getStatus().archivedBlocks, 2);
    assert.equal(restarted.getStatus().archivedTransactions, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("serves the persisted fork-head baseline after Anvil loses its historical block", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const first = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await first.pollOnce();
    const baseline = first.getArchivedRpcResult("eth_getBlockByNumber", ["0x10", false]);
    assert.equal(baseline.handled, true);
    assert.equal(baseline.result.hash, hash(16));

    // Simulate a restart where Anvil can no longer serve the baseline block.
    const originalRpc = f.rpc;
    const restartedRpc = async (method, params = []) => {
      if (method === "eth_getBlockByNumber" && Number(BigInt(params[0])) === 16) return null;
      return originalRpc(method, params);
    };
    const restarted = new BlockArchive({ dataDir: dir, rpc: restartedRpc });
    f.setLatest(17);
    await restarted.pollOnce();
    const recovered = restarted.getArchivedRpcResult("eth_getBlockByNumber", ["0x10", false]);
    assert.equal(recovered.handled, true);
    assert.equal(recovered.result.hash, hash(16));
    assert.equal(restarted.getStatus().archivedBlocks, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("truncates an incomplete final JSONL record before appending new records", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const archive = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await archive.pollOnce();
    fs.appendFileSync(path.join(dir, "anvil-block-archive.jsonl"), '{"partial":');
    const restarted = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    f.setLatest(17);
    await restarted.pollOnce();
    const again = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    assert.equal(again.getStatus().archivedBlocks, 2);
    assert.equal(again.getStatus().archivedTransactions, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to continue if the active chain is behind archived history", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const archive = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await archive.pollOnce();
    f.setLatest(17);
    await archive.pollOnce();
    f.setLatest(16);
    await assert.rejects(() => archive.pollOnce(), /ACTIVE_CHAIN_BEHIND_ARCHIVE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to archive a block with a missing receipt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const brokenRpc = async (method, params) => {
      if (method === "eth_getTransactionReceipt") return null;
      return f.rpc(method, params);
    };
    const archive = new BlockArchive({ dataDir: dir, rpc: brokenRpc });
    await archive.pollOnce();
    f.setLatest(17);
    await assert.rejects(() => archive.pollOnce(), /Receipt missing or mismatched/);
    assert.equal(archive.getStatus().archivedBlocks, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("serves archived blocks, transactions, receipts and logs through RPC fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const archive = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await archive.pollOnce();
    f.setLatest(17);
    await archive.pollOnce();

    const block = archive.getArchivedRpcResult("eth_getBlockByNumber", ["0x11", false]);
    assert.equal(block.handled, true);
    assert.deepEqual(block.result.transactions, [f.tx.hash]);

    const fullBlock = archive.getArchivedRpcResult("eth_getBlockByHash", [f.block.hash, true]);
    assert.equal(fullBlock.result.transactions[0].hash, f.tx.hash);

    const tx = archive.getArchivedRpcResult("eth_getTransactionByHash", [f.tx.hash]);
    assert.equal(tx.result.hash, f.tx.hash);

    const receipt = archive.getArchivedRpcResult("eth_getTransactionReceipt", [f.tx.hash]);
    assert.equal(receipt.result.blockHash, f.block.hash);

    const logs = archive.getArchivedRpcResult("eth_getLogs", [{
      fromBlock: "0x11", toBlock: "latest", topics: ["0x" + "4".repeat(64)]
    }]);
    assert.equal(logs.result.length, 1);
    assert.equal(logs.result[0].transactionHash, f.tx.hash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("treats latest and pending tags correctly in archived log queries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-"));
  try {
    const f = fixtureRpc();
    const archive = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await archive.pollOnce();
    f.setLatest(17);
    await archive.pollOnce();
    f.setLatest(18);
    await archive.pollOnce();

    const latest = archive.getArchivedRpcResult("eth_getLogs", [{
      fromBlock: "latest", toBlock: "latest"
    }]);
    assert.deepEqual(latest.result, []);

    const pending = archive.getArchivedRpcResult("eth_getLogs", [{
      fromBlock: "pending", toBlock: "latest"
    }]);
    assert.deepEqual(pending.result, []);

    const fullRange = archive.getArchivedRpcResult("eth_getLogs", [{
      fromBlock: "0x11", toBlock: "latest"
    }]);
    assert.equal(fullRange.result.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps checkpoint pending after failure and retries the exact archived head", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-checkpoint-"));
  try {
    const f = fixtureRpc();
    let failNext = false;
    const checkpoints = [];
    const archive = new BlockArchive({
      dataDir: dir,
      rpc: f.rpc,
      onCheckpoint: async ({ number, hash }) => {
        checkpoints.push({ number, hash });
        if (failNext) {
          failNext = false;
          throw new Error("simulated snapshot write failure");
        }
      }
    });
    await archive.pollOnce();
    assert.equal(archive.getStatus().lastCheckpointNumber, 16);
    f.setLatest(17);
    failNext = true;
    await assert.rejects(() => archive.pollOnce(), /simulated snapshot write failure/);
    assert.equal(archive.getStatus().checkpointPending, true);
    assert.equal(archive.getStatus().lastCheckpointNumber, 16);
    await archive.pollOnce();
    const status = archive.getStatus();
    assert.equal(status.checkpointPending, false);
    assert.equal(status.lastCheckpointNumber, 17);
    assert.equal(status.lastCheckpointHash, f.block.hash);
    assert.deepEqual(checkpoints.map(item => item.number), [16, 17, 17]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicitly checkpoints state-only mutations at the exact archived head", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-explicit-checkpoint-"));
  try {
    const f = fixtureRpc();
    const seen = [];
    const archive = new BlockArchive({
      dataDir: dir,
      rpc: f.rpc,
      onCheckpoint: async ({ number, hash }) => { seen.push({ number, hash }); }
    });
    await archive.pollOnce();
    const result = await archive.checkpointCurrentHead();
    assert.deepEqual(result, { number: 16, hash: hash(16) });
    assert.equal(archive.getStatus().lastCheckpointNumber, 16);
    assert.equal(archive.getStatus().checkpointPending, false);
    assert.equal(seen.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("registers an exact restored archive head as the verified checkpoint", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-restored-checkpoint-"));
  try {
    const f = fixtureRpc();
    const archive = new BlockArchive({ dataDir: dir, rpc: f.rpc });
    await archive.pollOnce();
    archive.markCheckpointVerified({ number: 16, hash: hash(16) });
    const status = archive.getStatus();
    assert.equal(status.lastCheckpointNumber, 16);
    assert.equal(status.lastCheckpointHash, hash(16));
    assert.equal(status.checkpointPending, false);
    assert.throws(
      () => archive.markCheckpointVerified({ number: 15, hash: hash(15) }),
      /CHECKPOINT_VERIFICATION_ARCHIVE_MISMATCH/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
