import test from "node:test";
import assert from "node:assert/strict";
import { createWriteGate } from "../write-gate.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

test("exclusive lease waits for active writers and blocks new writers", async () => {
  const gate = createWriteGate();
  const releaseFirst = await gate.acquireWrite();
  let exclusiveAcquired = false;
  const exclusivePromise = gate.acquireExclusive().then(release => {
    exclusiveAcquired = true;
    return release;
  });
  await tick();
  assert.equal(exclusiveAcquired, false);
  assert.equal(gate.getStatus().exclusivePending, true);

  let secondAcquired = false;
  const secondPromise = gate.acquireWrite().then(release => {
    secondAcquired = true;
    return release;
  });
  await tick();
  assert.equal(secondAcquired, false);

  releaseFirst();
  const releaseExclusive = await exclusivePromise;
  assert.equal(exclusiveAcquired, true);
  assert.equal(secondAcquired, false);
  releaseExclusive();

  const releaseSecond = await secondPromise;
  assert.equal(secondAcquired, true);
  releaseSecond();
  assert.deepEqual(gate.getStatus(), { activeWriters: 0, exclusive: false, exclusivePending: false });
});

test("writer leases are idempotently released", async () => {
  const gate = createWriteGate();
  const release = await gate.acquireWrite();
  release();
  release();
  assert.equal(gate.getStatus().activeWriters, 0);
});

test("exclusive leases are idempotently released", async () => {
  const gate = createWriteGate();
  const release = await gate.acquireExclusive();
  release();
  release();
  assert.equal(gate.getStatus().exclusive, false);
});
