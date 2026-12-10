import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlockArchive } from "../block-archive.js";

const hash = n => "0x" + BigInt(n).toString(16).padStart(64, "0");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test("pause stops scheduled polling but permits an explicit checkpoint flush", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-test-"));
  let blockNumberCalls = 0;
  const rpc = async (method, params = []) => {
    if (method === "eth_blockNumber") {
      blockNumberCalls += 1;
      return "0x64";
    }
    if (method === "eth_getBlockByNumber") {
      const number = Number(BigInt(params[0]));
      return {
        number: params[0],
        hash: hash(number),
        parentHash: hash(number - 1),
        transactions: []
      };
    }
    throw new Error("Unexpected RPC method: " + method);
  };

  const archive = new BlockArchive({ dataDir, rpc, pollMs: 5 });
  try {
    archive.start();
    await archive.pause();
    const callsWhenPaused = blockNumberCalls;
    await delay(25);
    assert.equal(blockNumberCalls, callsWhenPaused, "scheduled polling must remain stopped while paused");

    await archive.pollOnce();
    assert.equal(blockNumberCalls, callsWhenPaused + 1, "explicit flush must remain available during pause");
    assert.equal(archive.lastArchivedNumber, 100);
    archive.resume();
    await archive.stop();
  } finally {
    await archive.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
