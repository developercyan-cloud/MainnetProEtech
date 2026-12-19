/**
 * Keep ordinary Anvil RPC calls bounded while allowing large persisted-state
 * dumps and loads to complete on Railway's persistent volume.
 */
export function getAnvilRpcTimeoutMs(method, env = process.env) {
  const configured = (name, fallback) => {
    const value = Number(env[name] ?? fallback);
    return Number.isFinite(value) ? Math.max(60000, value) : fallback;
  };

  if (method === "anvil_loadState") {
    return configured("ANVIL_LOAD_STATE_TIMEOUT_MS", 600000);
  }
  if (method === "anvil_dumpState") {
    return configured("ANVIL_DUMP_STATE_TIMEOUT_MS", 600000);
  }
  return 15000;
}
