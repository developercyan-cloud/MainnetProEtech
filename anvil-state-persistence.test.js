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
    const archivedHash = "0x" + "a".repeat(64);
    fs.writeFileSync(legacy, JSON.stringify({
      state: "0xaabbcc", savedAt: new Date().toISOString(),
      blockNumber: "0x63", blockHash: archivedHash
    }));
    const calls = [];
    const archive = {
      lastArchivedNumber: 99, lastArchivedHash: archivedHash,
      recordsByNumber: new Map([[99, { block: { hash: archivedHash } }]])
    };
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

test("recognizes the archived parent relationship but keeps writes blocked when snapshot is behind archive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0x1234");
    const activeHash = "0x" + "b".repeat(64);
    const archivedHash = "0x" + "a".repeat(64);
    const archive = {
      lastArchivedNumber: 100,
      lastArchivedHash: archivedHash,
      recordsByNumber: new Map([
        [99, { block: { hash: activeHash } }],
        [100, { block: { hash: archivedHash, parentHash: activeHash } }]
      ])
    };
    const rpc = async method => {
      if (method === "anvil_loadState") return true;
      if (method === "eth_blockNumber") return "0x63";
      if (method === "eth_getBlockByNumber") return { hash: activeHash };
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: target, rpc, archive }),
      /ANVIL_SNAPSHOT_NOT_WRITE_SAFE.*SNAPSHOT_BEHIND_ARCHIVE_STATE_MUTATION_COVERAGE_UNKNOWN/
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


test("does not authorize an unversioned manual snapshot even when its restored hash matches archive tip", async () => {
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
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: rpcFile, legacyFilePath: legacyFile, rpc, archive }),
      /ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT.*SNAPSHOT_NOT_PROVEN_AT_ARCHIVE_TIP_WITH_SHUTDOWN_METADATA/
    );
    assert.equal(calls[0][1][0], "0x2222");
    assert.equal(calls.some(([method, params]) => method === "anvil_loadState" && params[0] === "0x1111"), true);
    assert.equal(loadedState, "0x1111");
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
      /ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT.*ANVIL_RESTORE_ANCESTRY_UNVERIFIED/
    );
    assert.equal(loadedState, "0x1111");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("does not accept anvil_loadState false as a restored snapshot", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0x1234");
    const rpc = async method => {
      if (method === "anvil_loadState") return false;
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: target, rpc, archive: null }),
      /ANVIL_LOAD_STATE_NOT_CONFIRMED/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preserves Anvil JSON-RPC error code and data in snapshot recovery diagnostics", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const target = path.join(dir, "state.hex");
    fs.writeFileSync(target, "0x1234");
    const rpc = async method => {
      if (method === "anvil_loadState") {
        const error = new Error("Invalid request");
        error.rpcCode = -32600;
        error.rpcData = { reason: "incompatible snapshot" };
        throw error;
      }
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({ filePath: target, rpc, archive: null }),
      /Invalid request.*rpcCode=-32600.*rpcData=.*incompatible snapshot/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("restores an explicitly enabled full-dump candidate only when it matches the exact archive tip", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const candidate = path.join(dir, "anvil-rpc-state.hex.tmp");
    const archivedHash = "0x" + "c".repeat(64);
    fs.writeFileSync(candidate, "0xfeedbeef");
    let loaded = null;
    const archive = {
      lastArchivedNumber: 26560516,
      lastArchivedHash: archivedHash
    };
    const rpc = async (method, params) => {
      if (method === "anvil_loadState") { loaded = params[0]; return true; }
      if (method === "eth_blockNumber") return "0x1954804";
      if (method === "eth_getBlockByNumber") return { hash: archivedHash };
      throw new Error("Unexpected RPC method " + method);
    };
    const result = await restoreAnvilRpcState({
      filePath: path.join(dir, "missing.hex"),
      candidateFilePath: candidate,
      allowArchiveTipCandidate: true,
      rpc,
      archive
    });
    assert.equal(loaded, "0xfeedbeef");
    assert.equal(result.restored, true);
    assert.equal(result.recoverySafe, true);
    assert.equal(result.stateCompleteness, "verified_full_dump_at_archive_tip");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("does not load a recovery candidate unless the operator explicitly enables it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const candidate = path.join(dir, "anvil-rpc-state.hex.tmp");
    fs.writeFileSync(candidate, "0xfeedbeef");
    let loadCalled = false;
    const rpc = async method => {
      if (method === "anvil_loadState") { loadCalled = true; return true; }
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({
        filePath: path.join(dir, "missing.hex"),
        candidateFilePath: candidate,
        allowArchiveTipCandidate: false,
        rpc,
        archive: { lastArchivedNumber: 26560516, lastArchivedHash: "0x" + "c".repeat(64) }
      }),
      /ANVIL_RPC_STATE_MISSING/
    );
    assert.equal(loadCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps writes unsafe when an enabled full-dump candidate does not match archive tip", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-rpc-state-"));
  try {
    const candidate = path.join(dir, "candidate.hex");
    fs.writeFileSync(candidate, "0xfeedbeef");
    const parentHash = "0x" + "b".repeat(64);
    let loaded = null;
    const rpc = async (method, params) => {
      if (method === "anvil_loadState") { loaded = params[0]; return true; }
      if (method === "eth_blockNumber") return "0x1954803";
      if (method === "eth_getBlockByNumber") return { hash: parentHash };
      throw new Error("Unexpected RPC method " + method);
    };
    await assert.rejects(
      () => restoreAnvilRpcState({
        filePath: path.join(dir, "missing.hex"),
        candidateFilePath: candidate,
        allowArchiveTipCandidate: true,
        rpc,
        archive: {
          lastArchivedNumber: 26560516,
          lastArchivedHash: "0x" + "c".repeat(64),
          recordsByNumber: new Map([
            [26560515, { block: { hash: parentHash } }],
            [26560516, { block: { hash: "0x" + "c".repeat(64), parentHash } }]
          ])
        }
      }),
      /ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT.*SNAPSHOT_BEHIND_ARCHIVE_STATE_MUTATION_COVERAGE_UNKNOWN/
    );
    assert.equal(loaded, "0xfeedbeef");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
