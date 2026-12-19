import test from "node:test";
import assert from "node:assert/strict";
import { getAnvilRpcTimeoutMs } from "./anvil-rpc-timeouts.js";

test("gives full Anvil state dumps a ten-minute default timeout", () => {
  assert.equal(getAnvilRpcTimeoutMs("anvil_dumpState", {}), 600000);
});

test("allows an explicit dump timeout but enforces a one-minute minimum", () => {
  assert.equal(getAnvilRpcTimeoutMs("anvil_dumpState", { ANVIL_DUMP_STATE_TIMEOUT_MS: "900000" }), 900000);
  assert.equal(getAnvilRpcTimeoutMs("anvil_dumpState", { ANVIL_DUMP_STATE_TIMEOUT_MS: "1000" }), 60000);
});

test("keeps the recovery load timeout configurable", () => {
  assert.equal(getAnvilRpcTimeoutMs("anvil_loadState", {}), 600000);
  assert.equal(getAnvilRpcTimeoutMs("anvil_loadState", { ANVIL_LOAD_STATE_TIMEOUT_MS: "720000" }), 720000);
});

test("keeps ordinary RPC calls on the short timeout", () => {
  assert.equal(getAnvilRpcTimeoutMs("eth_blockNumber", {}), 15000);
});
