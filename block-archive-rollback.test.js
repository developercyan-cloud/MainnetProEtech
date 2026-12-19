import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlockArchive } from "./block-archive.js";

function record(number, hash, parentHash) {
  return {
    version: 1,
    block: {
      number: "0x" + number.toString(16),
      hash,
      parentHash,
      transactions: []
    },
    receipts: []
  };
}

test("one-time archive rollback backs up the tail and preserves later blocks on restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-rollback-"));
  try {
    const hashes = [1, 2, 3].map(n => "0x" + n.toString(16).padStart(64, "0"));
    const archiveFile = path.join(dir, "anvil-block-archive.jsonl");
    fs.writeFileSync(path.join(dir, "anvil-block-archive.meta.json"), JSON.stringify({
      version: 1, baselineNumber: 10, baselineHash: hashes[0]
    }) + "\n");
    fs.writeFileSync(archiveFile, [
      record(10, hashes[0], "0x" + "0".repeat(64)),
      record(11, hashes[1], hashes[0]),
      record(12, hashes[2], hashes[1])
    ].map(JSON.stringify).join("\n") + "\n");

    const archive = new BlockArchive({ dataDir: dir, rpc: async () => null });
    const result = archive.rollbackTipOnce({ targetNumber: 11, expectedHash: hashes[1] });
    assert.equal(result.applied, true);
    assert.equal(archive.lastArchivedNumber, 11);
    assert.equal(archive.lastArchivedHash, hashes[1]);
    assert.equal(fs.existsSync(path.join(dir, "anvil-block-archive.jsonl.pre-rollback-11.bak")), true);
    assert.equal(fs.readFileSync(archiveFile, "utf8").trim().split("\n").length, 2);

    fs.appendFileSync(archiveFile, JSON.stringify(record(12, hashes[2], hashes[1])) + "\n");
    const restarted = new BlockArchive({ dataDir: dir, rpc: async () => null });
    const repeated = restarted.rollbackTipOnce({ targetNumber: 11, expectedHash: hashes[1] });
    assert.equal(repeated.alreadyApplied, true);
    assert.equal(restarted.lastArchivedNumber, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("archive rollback refuses a target hash mismatch without changing the archive", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-archive-rollback-"));
  try {
    const hash = "0x" + "1".repeat(64);
    const archiveFile = path.join(dir, "anvil-block-archive.jsonl");
    fs.writeFileSync(path.join(dir, "anvil-block-archive.meta.json"), JSON.stringify({
      version: 1, baselineNumber: 10, baselineHash: hash
    }) + "\n");
    fs.writeFileSync(archiveFile, JSON.stringify(record(10, hash, "0x" + "0".repeat(64))) + "\n");
    const before = fs.readFileSync(archiveFile, "utf8");
    const archive = new BlockArchive({ dataDir: dir, rpc: async () => null });
    assert.throws(() => archive.rollbackTipOnce({
      targetNumber: 10, expectedHash: "0x" + "2".repeat(64)
    }), /ARCHIVE_ROLLBACK_TARGET_HASH_MISMATCH/);
    assert.equal(fs.readFileSync(archiveFile, "utf8"), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
