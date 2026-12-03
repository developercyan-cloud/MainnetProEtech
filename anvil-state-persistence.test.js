import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistAnvilStateFile } from "./anvil-state-persistence.js";

test("writes the raw Anvil SerializableState payload atomically", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-state-"));
  try {
    const target = path.join(dir, "anvil-state.json");
    const state = { blockNumber: "0x10", blockHash: "0x" + "1".repeat(64), accounts: {} };
    await persistAnvilStateFile(target, state);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), state);
    assert.equal(fs.existsSync(target + ".tmp"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("does not overwrite the last good state with an invalid dump", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-state-"));
  try {
    const target = path.join(dir, "anvil-state.json");
    const previous = { blockNumber: "0x10", accounts: {} };
    fs.writeFileSync(target, JSON.stringify(previous));
    await assert.rejects(() => persistAnvilStateFile(target, null), /ANVIL_STATE_INVALID/);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), previous);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
