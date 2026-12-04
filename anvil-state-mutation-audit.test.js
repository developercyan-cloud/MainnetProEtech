import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditedAnvilMutation } from "./anvil-state-mutation-audit.js";

test("writes and fsyncs intent before applying a direct Anvil mutation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-mutation-audit-"));
  try {
    const filePath = path.join(dir, "mutations.jsonl");
    let called = false;
    const result = await auditedAnvilMutation({
      filePath,
      method: "anvil_setBalance",
      params: ["0xabc", "0x01"],
      context: { reason: "test" },
      rpc: async () => {
        const records = fs.readFileSync(filePath, "utf8").trim().split("\n").map(JSON.parse);
        assert.equal(records.length, 1);
        assert.equal(records[0].phase, "intent");
        called = true;
        return true;
      }
    });
    assert.equal(called, true);
    assert.equal(result, true);
    const records = fs.readFileSync(filePath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(records.map(x => x.phase), ["intent", "result"]);
    assert.equal(records[0].id, records[1].id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("does not mutate Anvil when the intent cannot be written", async () => {
  let called = false;
  await assert.rejects(() => auditedAnvilMutation({
    filePath: "/missing-parent/mutations.jsonl",
    method: "anvil_setBalance",
    params: ["0xabc", "0x01"],
    rpc: async () => { called = true; return true; }
  }));
  assert.equal(called, false);
});

test("records RPC errors and rethrows them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-mutation-audit-"));
  try {
    const filePath = path.join(dir, "mutations.jsonl");
    await assert.rejects(() => auditedAnvilMutation({
      filePath,
      method: "anvil_setStorageAt",
      params: ["0xabc", "0x01", "0x02"],
      rpc: async () => { throw new Error("rpc failed"); }
    }), /rpc failed/);
    const records = fs.readFileSync(filePath, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(records.map(x => x.phase), ["intent", "rpc_error"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects unapproved direct mutation methods", async () => {
  let called = false;
  await assert.rejects(() => auditedAnvilMutation({
    filePath: "/tmp/unused",
    method: "anvil_setCode",
    params: [],
    rpc: async () => { called = true; }
  }), /ANVIL_MUTATION_METHOD_NOT_ALLOWED/);
  assert.equal(called, false);
});
