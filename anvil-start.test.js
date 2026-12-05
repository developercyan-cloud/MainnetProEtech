import test from "node:test";
import assert from "node:assert/strict";
import { buildAnvilArgs } from "./anvil-start.js";

test("first startup follows the provider head without a pinned fork block", () => {
  const args = buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json"
  });
  assert.equal(args.includes("--fork-block-number"), false);
  assert.equal(args[args.indexOf("--chain-id") + 1], "1");
  assert.equal(args[args.indexOf("--hardfork") + 1], "prague");
  assert.equal(args.includes("--state"), false);
  assert.equal(args.includes("--no-request-size-limit"), true);
});

test("restart pins Anvil to the archived original fork block", () => {
  const args = buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json",
    forkBlockNumber: 26546145
  });
  const index = args.indexOf("--fork-block-number");
  assert.notEqual(index, -1);
  assert.equal(args[index + 1], "26546145");
  assert.equal(args[args.indexOf("--hardfork") + 1], "prague");
});

test("allows an explicit supported hardfork override", () => {
  const args = buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json",
    hardfork: "cancun"
  });
  assert.equal(args[args.indexOf("--hardfork") + 1], "cancun");
});

test("rejects invalid hardfork names", () => {
  assert.throws(() => buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json",
    hardfork: "--unsafe"
  }), /ANVIL_HARDFORK_INVALID/);
});

test("rejects invalid persisted fork block numbers", () => {
  assert.throws(() => buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json",
    forkBlockNumber: -1
  }), /ANVIL_FORK_BLOCK_INVALID/);
});

test("includes bounded upstream RPC throttling while preserving pinned fork settings", () => {
  const args = buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json",
    forkBlockNumber: 26546145,
    forkCups: 50,
    forkRetries: 10,
    forkRetryBackoffMs: 2000
  });
  assert.equal(args[args.indexOf("--compute-units-per-second") + 1], "50");
  assert.equal(args[args.indexOf("--retries") + 1], "10");
  assert.equal(args[args.indexOf("--fork-retry-backoff") + 1], "2000");
  assert.equal(args[args.indexOf("--fork-block-number") + 1], "26546145");
  assert.equal(args[args.indexOf("--chain-id") + 1], "1");
});

test("rejects invalid RPC throttle settings", () => {
  assert.throws(() => buildAnvilArgs({
    forkUrl: "https://rpc.example",
    chainId: 1,
    host: "127.0.0.1",
    port: 8545,
    stateFile: "/data/anvil-state.json",
    forkCups: 0
  }), /ANVIL_FORK_THROTTLE_INVALID/);
});
