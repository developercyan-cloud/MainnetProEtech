import test from "node:test";
import assert from "node:assert/strict";
import { createDurableMutationQueue } from "./durable-mutation-queue.js";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test("serializes wallet and administrative state mutations in FIFO order", async () => {
  const queue = createDurableMutationQueue();
  const order = [];
  const first = queue.run(async () => {
    order.push("wallet:start");
    await delay(20);
    order.push("wallet:checkpoint");
  });
  const second = queue.run(async () => {
    order.push("admin-fund:start");
    await delay(1);
    order.push("admin-fund:checkpoint");
  });
  const third = queue.run(async () => {
    order.push("admin-transfer:start");
    order.push("admin-transfer:checkpoint");
  });
  await Promise.all([first, second, third]);
  assert.deepEqual(order, [
    "wallet:start", "wallet:checkpoint",
    "admin-fund:start", "admin-fund:checkpoint",
    "admin-transfer:start", "admin-transfer:checkpoint"
  ]);
  assert.equal(queue.pending, 0);
});

test("releases the queue after a failed mutation and allows the next one", async () => {
  const queue = createDurableMutationQueue();
  await assert.rejects(queue.run(async () => { throw new Error("checkpoint failed"); }), /checkpoint failed/);
  const result = await queue.run(async () => "next mutation completed");
  assert.equal(result, "next mutation completed");
  assert.equal(queue.pending, 0);
});

test("supports explicit lock ownership for multi-step admin mutations", async () => {
  const queue = createDurableMutationQueue();
  const release = await queue.acquire();
  let nextStarted = false;
  const next = queue.run(async () => { nextStarted = true; });
  await delay(10);
  assert.equal(nextStarted, false);
  release();
  await next;
  assert.equal(nextStarted, true);
});
