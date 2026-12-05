/**
 * Build deterministic Anvil startup arguments.
 * When an archive already exists, its baseline is the original upstream fork
 * point. Pinning that block prevents a restart from silently forking at a
 * newer Mainnet head and placing archived local blocks behind the new fork.
 *
 * IMPORTANT: Do not pass Foundry's --state option here. The persistent
 * anvil-state.json file may be absent, empty, or left truncated by an
 * interrupted shutdown. Anvil's --state parser runs before the HTTP RPC server
 * is available, so using it prevents the gateway's verified recovery flow from
 * running. The gateway instead starts Anvil at the pinned fork baseline and
 * restores a validated anvil-rpc-state.hex / manual snapshot with
 * anvil_loadState after Anvil is ready.
 *
 * Mainnet is post-Merge. Explicitly selecting Prague prevents locally mined
 * fork blocks from being built with pre-Merge PoW difficulty semantics.
 * Prague is also consistent with the fork headers in this deployment
 * (withdrawals, blob-gas fields and requestsHash).
 */
export function buildAnvilArgs({
  forkUrl,
  chainId,
  host,
  port,
  forkBlockNumber = null,
  hardfork = "prague",
  forkCups = Number(process.env.ANVIL_FORK_CUPS || 50),
  forkRetries = Number(process.env.ANVIL_FORK_RETRIES || 10),
  forkRetryBackoffMs = Number(process.env.ANVIL_FORK_RETRY_BACKOFF_MS || 2000)
}) {
  if (typeof hardfork !== "string" || !/^[a-z][a-z0-9_-]*$/i.test(hardfork)) {
    throw new Error("ANVIL_HARDFORK_INVALID: expected a named Foundry hardfork");
  }

  if (!Number.isFinite(forkCups) || forkCups <= 0 ||
      !Number.isInteger(forkRetries) || forkRetries < 0 ||
      !Number.isFinite(forkRetryBackoffMs) || forkRetryBackoffMs < 0) {
    throw new Error("ANVIL_FORK_THROTTLE_INVALID: check ANVIL_FORK_CUPS, ANVIL_FORK_RETRIES and ANVIL_FORK_RETRY_BACKOFF_MS");
  }

  const args = [
    "--fork-url", forkUrl,
    "--chain-id", String(chainId),
    "--hardfork", hardfork,
    "--host", host,
    "--port", String(port),
    "--compute-units-per-second", String(forkCups),
    "--retries", String(forkRetries),
    "--fork-retry-backoff", String(forkRetryBackoffMs),
    // anvil_loadState sends the complete serialized fork state in one JSON-RPC
    // request. The default Anvil HTTP body limit is too small for real fork
    // snapshots and causes "Invalid request" during verified restart recovery.
    "--no-request-size-limit",
    "--preserve-historical-states",
    "--silent"
  ];

  if (forkBlockNumber !== null && forkBlockNumber !== undefined) {
    if (!Number.isSafeInteger(forkBlockNumber) || forkBlockNumber < 0) {
      throw new Error("ANVIL_FORK_BLOCK_INVALID: expected a non-negative safe integer");
    }
    args.push("--fork-block-number", String(forkBlockNumber));
  }

  return args;
}
