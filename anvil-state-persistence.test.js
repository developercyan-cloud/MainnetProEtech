import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistAnvilRpcState, restoreAnvilRpcState } from "./anvil-state-persistence.js";

test("persists a versioned snapshot envelope with exact block metadata", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "anvil-rpc-state.hex");
    const state = "0x1234abcd";
    await persistAnvilRpcState(target, state, {
      blockNumber: 16, blockHash: "0x" + "a".repeat(64), chainId: 1, forkBaseline: 10
    });
    const envelope = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.equal(envelope.version, 2);
    assert.equal(envelope.state, state);
    assert.equal(envelope.blockNumber, "0x10");
    assert.equal(envelope.blockHash, "0x" + "a".repeat(64));
    assert.equal(envelope.chainId, 1);
    assert.equal(envelope.forkBaseline, 10);
    assert.equal(fs.existsSync(target + ".tmp"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("does not overwrite a good snapshot with an invalid dump", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "anvil-rpc-state.hex");
    fs.writeFileSync(target, "0x1234");
    await assert.rejects(() => persistAnvilRpcState(target, { invalid: true }), /ANVIL_RPC_STATE_INVALID/);
    assert.equal(fs.readFileSync(target, "utf8").trim(), "0x1234");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restores legacy manual snapshot and verifies exact archived block hash", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const legacy = path.join(dir, "manual-anvil-dump.json");
    fs.writeFileSync(legacy, JSON.stringify({ state: "0xaabbcc", savedAt: new Date().toISOString() }));
    const calls = [];
    const archive = { lastArchivedNumber: 99, lastArchivedHash: "0x" + "a".repeat(64) };
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash: archive.lastArchivedHash };
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({
      filePath: path.join(dir, "missing.hex"),
      legacyFilePath: legacy,
      rpc,
      archive
    });
    assert.equal(result.restored, true);
    assert.equal(result.source, legacy);
    assert.equal(calls[0][0], "anvil_loadState");
    assert.equal(calls[0][1][0], "0xaabbcc");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("selects a legacy snapshot proven to match the archive over an unversioned RPC dump", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const rpcFile = path.join(dir, "state.hex");
    const legacyFile = path.join(dir, "manual.json");
    const archivedHash = "0x" + "a".repeat(64);
    fs.writeFileSync(rpcFile, "0x1111");
    fs.writeFileSync(legacyFile, JSON.stringify({
      state: "0x2222",
      blockNumber: "0x63",
      blockHash: archivedHash
    }));
    const calls = [];
    const archive = { lastArchivedNumber: 99, lastArchivedHash: archivedHash };
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash: archivedHash };
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({
      filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive
    });
    assert.equal(result.source, legacyFile);
    assert.equal(calls[0][1][0], "0x2222");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fails closed and reports parent relationship when snapshot is behind archive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0x1234");
    const activeHash = "0x" + "b".repeat(64);
    const archivedHash = "0x" + "a".repeat(64);
    const archive = {
      lastArchivedNumber: 100,
      lastArchivedHash: archivedHash,
      recordsByNumber: new Map([[100, { block: { parentHash: activeHash } }]])
    };
    const rpc = async method => {
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash: activeHash };
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: target, rpc, archive }),
      /active_is_archived_parent/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fails closed when restored state diverges from the archive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0x1234");
    const archive = { lastArchivedNumber: 99, lastArchivedHash: "0x" + "a".repeat(64) };
    const rpc = async method => {
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash: "0x" + "b".repeat(64) };
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(() => restoreAnvilRpcState({ filePath: target, rpc, archive }), /ANVIL_RESTORE_DIVERGENCE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("probes an unversioned manual snapshot and accepts it only when its restored hash matches archive tip", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const rpcFile = path.join(dir, "state.hex");
    const legacyFile = path.join(dir, "manual.json");
    const archivedHash = "0x" + "a".repeat(64);
    const parentHash = "0x" + "b".repeat(64);
    fs.writeFileSync(rpcFile, "0x1111");
    fs.writeFileSync(legacyFile, JSON.stringify({ state: "0x2222", savedAt: "legacy" }));
    let loadedState = null;
    const calls = [];
    const archive = {
      lastArchivedNumber: 26546148,
      lastArchivedHash: archivedHash,
      recordsByNumber: new Map([[26546148, { block: { parentHash } }]])
    };
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "anvil_loadState") { loadedState = params[0]; return true; }
      if (method === "eth_blockNumber") return loadedState === "0x2222" ? "0x1950fe4" : "0x1950fe3";
      if (method === "eth_getBlockByNumber") {
        if (loadedState === "0x2222") return { hash: archivedHash };
        return { hash: parentHash };
      }
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({ filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive });
    assert.equal(result.restored, true);
    assert.equal(result.source, legacyFile);
    assert.equal(result.archivedHash, archivedHash);
    assert.equal(calls[0][1][0], "0x2222");
    assert.equal(calls.some(([method, params]) => method === "anvil_loadState" && params[0] === "0x1111"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("falls back to RPC snapshot when unversioned manual snapshot does not match archive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const rpcFile = path.join(dir, "state.hex");
    const legacyFile = path.join(dir, "manual.json");
    const archivedHash = "0x" + "a".repeat(64);
    const parentHash = "0x" + "b".repeat(64);
    fs.writeFileSync(rpcFile, "0x1111");
    fs.writeFileSync(legacyFile, JSON.stringify({ state: "0x2222", savedAt: "legacy" }));
    let loadedState = null;
    const archive = {
      lastArchivedNumber: 26546148,
      lastArchivedHash: archivedHash,
      recordsByNumber: new Map([[26546148, { block: { parentHash } }]])
    };
    const rpc = async (method, params) => {
      if (method === "anvil_loadState") { loadedState = params[0]; return true; }
      if (method === "eth_blockNumber") return "0x1950fe3";
      if (method === "eth_getBlockByNumber") return { hash: parentHash };
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive }),
      /ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT.*active_is_archived_parent/
    );
    assert.equal(loadedState, "0x1111");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("rejects a checkpoint from a different fork baseline before loading it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    await persistAnvilRpcState(target, "0x1234", {
      blockNumber: 99, blockHash: "0x" + "a".repeat(64), chainId: 1, forkBaseline: 10
    });
    let loads = 0;
    const rpc = async method => {
      if (method === "anvil_loadState") { loads++; return true; }
      throw new Error("Snapshot should have been rejected before RPC");
    };
    const archive = { baselineNumber: 11, lastArchivedNumber: 99, lastArchivedHash: "0x" + "a".repeat(64) };
    await assert.rejects(
      restoreAnvilRpcState({ filePath: target, rpc, archive }),
      /ANVIL_SNAPSHOT_BASELINE_MISMATCH/
    );
    assert.equal(loads, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restores a versioned checkpoint only when block hash and chain ID match", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    const hash = "0x" + "a".repeat(64);
    await persistAnvilRpcState(target, "0x1234", {
      blockNumber: 99, blockHash: hash, chainId: 1, forkBaseline: 10
    });
    const archive = { baselineNumber: 10, lastArchivedNumber: 99, lastArchivedHash: hash };
    const rpc = async method => {
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash };
      if (method === "eth_chainId") return "0x1";
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({ filePath: target, rpc, archive });
    assert.equal(result.restored, true);
    assert.equal(result.activeNumber, 99);
    assert.equal(result.activeHash, hash);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
