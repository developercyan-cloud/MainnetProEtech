/**
 * Build deterministic Anvil startup arguments.
 * When an archive already exists, its baseline is the original upstream fork
 * point. Pinning that block prevents a restart from silently forking at a
 * newer Mainnet head and placing archived local blocks behind the new fork.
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
  stateFile,
  forkBlockNumber = null,
  hardfork = "prague"
}) {
  if (typeof hardfork !== "string" || !/^[a-z][a-z0-9_-]*$/i.test(hardfork)) {
    throw new Error("ANVIL_HARDFORK_INVALID: expected a named Foundry hardfork");
  }

  const args = [
    "--fork-url", forkUrl,
    "--chain-id", String(chainId),
    "--hardfork", hardfork,
    "--host", host,
    "--port", String(port),
    "--state", stateFile,
    "--state-interval", "1",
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
