import test from "node:test";
import assert from "node:assert/strict";
import { withRpcReadRetry } from "./rpc-read-retry.js";

test("retries transient eth_getBalance failures and returns the successful balance", async () => {
  let calls = 0;
  const retries = [];
  const result = await withRpcReadRetry(
    "eth_getBalance",
    async () => {
      calls += 1;
      if (calls < 3) throw new Error("temporary RPC timeout");
      return "0x4563918244f40000";
    },
    { delayMs: 0, onRetry: (event) => retries.push(event) },
  );
  assert.equal(result, "0x4563918244f40000");
  assert.equal(calls, 3);
  assert.equal(retries.length, 2);
});

test("does not retry methods other than eth_getBalance", async () => {
  let calls = 0;
  await assert.rejects(
    withRpcReadRetry("eth_chainId", async () => {
      calls += 1;
      throw new Error("failure");
    }, { delayMs: 0 }),
    /failure/,
  );
  assert.equal(calls, 1);
});

test("returns the original error after exhausting native balance retries", async () => {
  let calls = 0;
  await assert.rejects(
    withRpcReadRetry("eth_getBalance", async () => {
      calls += 1;
      throw new Error("persistent RPC failure");
    }, { attempts: 3, delayMs: 0 }),
    /persistent RPC failure/,
  );
  assert.equal(calls, 3);
});
