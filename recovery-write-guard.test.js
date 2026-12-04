import test from "node:test";
import assert from "node:assert/strict";
import { createRecoveryWriteGuard } from "./recovery-write-guard.js";

function responseMock() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test("allows administrative writes only when recovery is clear", () => {
  const guard = createRecoveryWriteGuard(() => ({ blocked: false }));
  const res = responseMock();
  let continued = false;
  guard({}, res, () => { continued = true; });
  assert.equal(continued, true);
  assert.equal(res.statusCode, null);
  assert.equal(res.body, null);
});

test("blocks administrative writes with 503 while recovery is blocked", () => {
  const guard = createRecoveryWriteGuard(() => ({
    blocked: true,
    error: "ANVIL_RESTORE_BEHIND_ARCHIVE"
  }));
  const res = responseMock();
  let continued = false;
  guard({}, res, () => { continued = true; });
  assert.equal(continued, false);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error.code, "RECOVERY_BLOCKED");
  assert.match(res.body.error.detail, /ANVIL_RESTORE_BEHIND_ARCHIVE/);
});

test("does not expose state details when no recovery error is available", () => {
  const guard = createRecoveryWriteGuard(() => ({ blocked: true }));
  const res = responseMock();
  guard({}, res, () => assert.fail("next must not run"));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error.detail, null);
});
