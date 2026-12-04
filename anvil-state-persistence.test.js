import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistAnvilRpcState, restoreAnvilRpcState } from "./anvil-state-persistence.js";

test("persists the exact hex string returned by anvil_dumpState", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "anvil-rpc-state.hex");
    const state = "0x1234abcd";
    await persistAnvilRpcState(target, state);
    assert.equal(fs.readFileSync(target, "utf8").trim(), state);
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
      if (method === "evm_snapshot") return "0x1";
      if (method === "evm_revert") return true;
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
    const firstLoad = calls.find(([method]) => method === "anvil_loadState");
    assert.equal(firstLoad[1][0], "0xaabbcc");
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
      if (method === "evm_snapshot") return "0x1";
      if (method === "evm_revert") return true;
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash: archivedHash };
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({
      filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive
    });
    assert.equal(result.source, legacyFile);
    const firstLoad = calls.find(([method]) => method === "anvil_loadState");
    assert.equal(firstLoad[1][0], "0x2222");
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
      if (method === "evm_snapshot") return "0x1";
      if (method === "evm_revert") return true;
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
      if (method === "evm_snapshot") return "0x1";
      if (method === "evm_revert") return true;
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
    let loadedState = "baseline";
    const calls = [];
    const archive = {
      lastArchivedNumber: 26546148,
      lastArchivedHash: archivedHash,
      recordsByNumber: new Map([[26546148, { block: { parentHash } }]])
    };
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "evm_snapshot") return "0x1";
      if (method === "evm_revert") return true;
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
    const firstLoad = calls.find(([method]) => method === "anvil_loadState");
    assert.equal(firstLoad[1][0], "0x2222");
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
    const calls = [];
    const archive = {
      lastArchivedNumber: 26546148,
      lastArchivedHash: archivedHash,
      recordsByNumber: new Map([[26546148, { block: { parentHash } }]])
    };
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "evm_snapshot") { loadedState = loadedState; return "0x1"; }
      if (method === "evm_revert") { loadedState = "baseline"; return true; }
      if (method === "anvil_loadState") { loadedState = params[0]; return true; }
      if (method === "eth_blockNumber") return "0x1950fe3";
      if (method === "eth_getBlockByNumber") return { hash: parentHash };
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive }),
      /ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT.*active_is_archived_parent/
    );
    assert.equal(loadedState, "baseline");
    assert.ok(calls.some(([method, params]) => method === "evm_revert" && params[0] === "0x1"));
    assert.equal(calls.some(([method, params]) => method === "anvil_loadState" && params[0] === "0xfeed"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("does not load candidate snapshots when the pre-probe safety snapshot cannot be captured", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0x1234");
    const calls = [];
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "evm_snapshot") throw new Error("snapshot unavailable");
      if (method === "anvil_loadState") return true;
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: target, rpc, archive: null }),
      /ANVIL_RECOVERY_BASELINE_CAPTURE_FAILED/
    );
    assert.equal(calls.some(([method]) => method === "anvil_loadState"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("evm_revert removes candidate-only state after a failed snapshot probe", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0xcafe");
    const baseline = { existingAccount: "original" };
    let liveState = { ...baseline };
    let savedState = null;
    const archive = { lastArchivedNumber: 1, lastArchivedHash: "0x" + "a".repeat(64) };
    const rpc = async (method, params) => {
      if (method === "evm_snapshot") {
        savedState = { ...liveState };
        return "0x2";
      }
      if (method === "anvil_loadState") {
        liveState.candidateOnlyAccount = "introduced-by-candidate";
        return true;
      }
      if (method === "eth_blockNumber") return "0x1";
      if (method === "eth_getBlockByNumber") return { hash: "0x" + "b".repeat(64) };
      if (method === "evm_revert") {
        liveState = { ...savedState };
        return true;
      }
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: target, rpc, archive }),
      /ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT/
    );
    assert.deepEqual(liveState, baseline);
    assert.equal(Object.hasOwn(liveState, "candidateOnlyAccount"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("reverts each failed candidate before probing the next candidate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const rpcFile = path.join(dir, "state.hex");
    const legacyFile = path.join(dir, "manual.json");
    const archivedHash = "0x" + "a".repeat(64);
    fs.writeFileSync(rpcFile, "0xbeef");
    fs.writeFileSync(legacyFile, JSON.stringify({ state: "0xcafe", savedAt: "legacy" }));
    let liveState = { baseline: true };
    const snapshots = new Map();
    let nextSnapshot = 0;
    const archive = { lastArchivedNumber: 5, lastArchivedHash: archivedHash };
    const rpc = async (method, params) => {
      if (method === "evm_snapshot") {
        const id = "0x" + (++nextSnapshot).toString(16);
        snapshots.set(id, structuredClone(liveState));
        return id;
      }
      if (method === "evm_revert") {
        const state = snapshots.get(params[0]);
        if (!state) return false;
        liveState = structuredClone(state);
        snapshots.delete(params[0]);
        return true;
      }
      if (method === "anvil_loadState") {
        if (params[0] === "0xcafe") liveState.failedCandidateOnly = true;
        if (params[0] === "0xbeef") {
          assert.equal(Object.hasOwn(liveState, "failedCandidateOnly"), false);
          liveState.validCandidate = true;
        }
        return true;
      }
      if (method === "eth_blockNumber") return liveState.validCandidate ? "0x5" : "0x4";
      if (method === "eth_getBlockByNumber") return { hash: archivedHash };
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({
      filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive
    });
    assert.equal(result.restored, true);
    assert.equal(result.source, rpcFile);
    assert.equal(liveState.baseline, true);
    assert.equal(liveState.failedCandidateOnly, undefined);
    assert.equal(liveState.validCandidate, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
