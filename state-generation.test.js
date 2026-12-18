import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveStateGeneration } from "./state-generation.js";

test("legacy mode keeps the existing data directory unchanged", () => {
  const result = resolveStateGeneration({ dataRoot: "/data" });
  assert.deepEqual(result, {
    generation: null,
    dataDir: "/data",
    forkBlockNumber: null
  });
});

test("isolated generation uses a dedicated subdirectory and explicit fork baseline", () => {
  const result = resolveStateGeneration({
    dataRoot: "/data",
    generation: "staging-gen-01",
    forkBlockNumber: "26560473"
  });
  assert.equal(result.generation, "staging-gen-01");
  assert.equal(result.dataDir, path.join("/data", "generations", "staging-gen-01"));
  assert.equal(result.forkBlockNumber, 26560473);
});

test("rejects traversal and unsafe generation names", () => {
  for (const generation of ["../legacy", "/tmp", "A_B", "ab", "a".repeat(49)]) {
    assert.throws(
      () => resolveStateGeneration({ dataRoot: "/data", generation, forkBlockNumber: 100 }),
      /STATE_GENERATION_INVALID/
    );
  }
});

test("requires an explicit pinned fork block for isolated generations", () => {
  for (const forkBlockNumber of [null, "", "latest", "0", "-1", "1.5", "NaN"]) {
    assert.throws(
      () => resolveStateGeneration({ dataRoot: "/data", generation: "staging-gen-01", forkBlockNumber }),
      /ANVIL_FORK_BLOCK_NUMBER_REQUIRED/
    );
  }
});

test("does not accept unsafe or imprecise fork block numbers", () => {
  assert.throws(
    () => resolveStateGeneration({
      dataRoot: "/data",
      generation: "staging-gen-01",
      forkBlockNumber: Number.MAX_SAFE_INTEGER + 1
    }),
    /ANVIL_FORK_BLOCK_NUMBER_REQUIRED/
  );
});
