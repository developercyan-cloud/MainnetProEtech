import fs from "node:fs";
import { randomUUID } from "node:crypto";

const ALLOWED_MUTATIONS = new Set([
  "anvil_setBalance",
  "anvil_setStorageAt"
]);

function appendDurably(filePath, record) {
  const line = JSON.stringify(record) + "\n";
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    fs.writeSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Record an intent before changing Anvil state, then record the RPC outcome.
 * If the intent cannot be durably written, the mutation is not attempted.
 */
export async function auditedAnvilMutation({
  filePath,
  rpc,
  method,
  params,
  context = {}
}) {
  if (!ALLOWED_MUTATIONS.has(method)) {
    throw new Error(`ANVIL_MUTATION_METHOD_NOT_ALLOWED: ${method}`);
  }
  if (!filePath || typeof rpc !== "function" || !Array.isArray(params)) {
    throw new Error("ANVIL_MUTATION_AUDIT_INVALID_ARGUMENTS");
  }

  const id = randomUUID();
  const base = {
    version: 1,
    id,
    timestamp: new Date().toISOString(),
    method,
    params,
    context
  };

  appendDurably(filePath, { ...base, phase: "intent" });
  let result;
  try {
    result = await rpc(method, params);
  } catch (error) {
    appendDurably(filePath, {
      ...base,
      phase: "rpc_error",
      error: String(error?.message || error).slice(0, 500)
    });
    throw error;
  }

  try {
    appendDurably(filePath, { ...base, phase: "result", result });
  } catch (error) {
    const wrapped = new Error(
      `ANVIL_MUTATION_AUDIT_RESULT_WRITE_FAILED: ${method} may have been applied; inspect audit intent ${id} before retrying`
    );
    wrapped.cause = error;
    wrapped.mutationId = id;
    throw wrapped;
  }
  return result;
}
