#!/usr/bin/env node
/**
 * Read-only diagnostic for post-Merge fork block header fields.
 *
 * Usage:
 *   RPC_URL="https://.../rpc" BLOCK_HASH="0x..." node scripts/diagnose-post-merge-difficulty.mjs
 *
 * This script never submits transactions or changes node state.
 * A zero stateRoot is reported, not treated as a canonical Ethereum state root:
 * Anvil's fork database is partial and cannot calculate the full canonical trie root.
 */

const rpcUrl = process.env.RPC_URL;
const blockHash = process.env.BLOCK_HASH;

if (!rpcUrl || !blockHash || !/^0x[0-9a-fA-F]{64}$/.test(blockHash)) {
  console.error("Usage: RPC_URL=<rpc-url> BLOCK_HASH=<32-byte-hash> node scripts/diagnose-post-merge-difficulty.mjs");
  process.exit(2);
}

let nextId = 1;
async function rpc(method, params = []) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(`${method}: ${payload.error.message}`);
  return payload.result;
}

function asBigInt(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error(`Invalid hex quantity: ${String(value)}`);
  }
  return BigInt(value);
}

function isZeroHash(value) {
  return typeof value === "string" && /^0x0{64}$/i.test(value);
}

try {
  const [clientVersion, chainId, block, latest] = await Promise.all([
    rpc("web3_clientVersion"),
    rpc("eth_chainId"),
    rpc("eth_getBlockByHash", [blockHash, false]),
    rpc("eth_getBlockByNumber", ["latest", false])
  ]);

  if (!block) throw new Error("Target block was not found by hash.");
  if (!latest) throw new Error("Latest block was not returned.");
  const parent = await rpc("eth_getBlockByHash", [block.parentHash, false]);
  const latestParent = await rpc("eth_getBlockByHash", [latest.parentHash, false]);
  if (!parent) throw new Error("Target parent block was not found by hash.");
  if (!latestParent) throw new Error("Latest parent block was not found.");

  const difficulty = asBigInt(block.difficulty);
  const latestDifficulty = asBigInt(latest.difficulty);
  const report = {
    clientVersion,
    chainId: Number(asBigInt(chainId)),
    block: {
      number: Number(asBigInt(block.number)),
      hash: block.hash,
      parentHash: block.parentHash,
      difficulty: block.difficulty,
      difficultyHexLength: block.difficulty.length - 2,
      stateRoot: block.stateRoot,
      stateRootIsZero: isZeroHash(block.stateRoot),
      transactionsRoot: block.transactionsRoot,
      receiptsRoot: block.receiptsRoot,
      mixHash: block.mixHash,
      totalDifficulty: block.totalDifficulty
    },
    parent: {
      number: Number(asBigInt(parent.number)),
      hash: parent.hash,
      difficulty: parent.difficulty,
      stateRoot: parent.stateRoot,
      stateRootIsZero: isZeroHash(parent.stateRoot),
      mixHash: parent.mixHash
    },
    latest: {
      number: Number(asBigInt(latest.number)),
      hash: latest.hash,
      parentHash: latest.parentHash,
      difficulty: latest.difficulty,
      stateRoot: latest.stateRoot,
      stateRootIsZero: isZeroHash(latest.stateRoot),
      parentDifficulty: latestParent.difficulty,
      parentStateRoot: latestParent.stateRoot,
      parentStateRootIsZero: isZeroHash(latestParent.stateRoot),
      mixHash: latest.mixHash,
      parentMixHash: latestParent.mixHash
    },
    checks: {
      returnedHashMatchesRequested: block.hash.toLowerCase() === blockHash.toLowerCase(),
      postMergeDifficultyIsZero: difficulty === 0n,
      difficultyEqualsParentMixHash: block.difficulty.toLowerCase() === (parent.mixHash || "").toLowerCase(),
      latestPostMergeDifficultyIsZero: latestDifficulty === 0n,
      latestDifficultyEqualsParentMixHash: latest.difficulty.toLowerCase() === (latestParent.mixHash || "").toLowerCase(),
      targetStateRootIsZero: isZeroHash(block.stateRoot),
      latestStateRootIsZero: isZeroHash(latest.stateRoot)
    },
    interpretation: "Anvil fork databases are partial. Anvil documents that locally computed state roots are not canonical while forking; a zero stateRoot must not be replaced at the RPC gateway because doing so would invalidate the block hash."
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.checks.returnedHashMatchesRequested || !report.checks.postMergeDifficultyIsZero) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error("DIAGNOSTIC_ERROR:", error.message);
  process.exitCode = 1;
}
