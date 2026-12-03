#!/usr/bin/env node
/**
 * Read-only feasibility probe for a canonical state-root update on an Anvil fork.
 *
 * Required:
 *   ETHEREUM_RPC_URL   upstream archive-capable Ethereum RPC
 *   ANVIL_RPC_URL      private/local Anvil RPC URL
 *   FORK_BLOCK_NUMBER  pinned upstream fork block (decimal or 0x hex)
 *
 * Optional:
 *   PROBE_ADDRESSES    comma-separated addresses (defaults to canonical USDT)
 *
 * This script never sends transactions and never changes Anvil state.
 * It checks whether both RPCs expose EIP-1186 account proofs and records the
 * upstream anchor root. It does NOT claim to reconstruct a post-transaction
 * state root; that requires applying every account/storage trie change.
 */
import process from "node:process";

const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const upstreamUrl = process.env.ETHEREUM_RPC_URL;
const anvilUrl = process.env.ANVIL_RPC_URL;
const forkBlockInput = process.env.FORK_BLOCK_NUMBER;

if (!upstreamUrl || !anvilUrl || !forkBlockInput) {
  console.error("Missing ETHEREUM_RPC_URL, ANVIL_RPC_URL, or FORK_BLOCK_NUMBER.");
  process.exit(2);
}

function quantity(value) {
  if (/^0x[0-9a-f]+$/i.test(value)) return BigInt(value);
  if (/^\d+$/.test(value)) return BigInt(value);
  throw new Error("FORK_BLOCK_NUMBER must be decimal or 0x-prefixed hex.");
}
const forkBlock = quantity(forkBlockInput);
const forkTag = "0x" + forkBlock.toString(16);
const addresses = (process.env.PROBE_ADDRESSES || USDT)
  .split(",").map(value => value.trim()).filter(Boolean);

function safeEndpoint(value) {
  try {
    const url = new URL(value);
    return url.host;
  } catch {
    return "configured endpoint";
  }
}

async function request(endpoint, method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(`${method}: RPC ${body.error.code} ${body.error.message}`);
  return body.result;
}

function summarizeProof(proof) {
  return {
    address: proof.address,
    accountProofNodes: Array.isArray(proof.accountProof) ? proof.accountProof.length : null,
    nonce: proof.nonce ?? null,
    balance: proof.balance ?? null,
    codeHash: proof.codeHash ?? null,
    storageHash: proof.storageHash ?? null,
    storageProofEntries: Array.isArray(proof.storageProof) ? proof.storageProof.length : null
  };
}

async function probe(label, endpoint, blockTag) {
  const block = await request(endpoint, "eth_getBlockByNumber", [blockTag, false]);
  if (!block) throw new Error(`${label}: block ${blockTag} not found`);
  const proofs = [];
  for (const address of addresses) {
    const proof = await request(endpoint, "eth_getProof", [address, [], blockTag]);
    proofs.push(summarizeProof(proof));
  }
  return {
    endpoint: safeEndpoint(endpoint),
    blockNumber: block.number,
    blockHash: block.hash,
    stateRoot: block.stateRoot,
    stateRootIsZero: /^0x0{64}$/i.test(block.stateRoot || ""),
    proofs
  };
}

try {
  const [upstream, local] = await Promise.all([
    probe("upstream", upstreamUrl, forkTag),
    probe("anvil", anvilUrl, "latest")
  ]);
  const report = {
    diagnostic: "EIP-1186 fork state-root feasibility",
    readOnly: true,
    forkBlock: forkTag,
    upstream,
    localAnvil: local,
    conclusions: {
      upstreamAnchorAvailable: !upstream.stateRootIsZero,
      upstreamProofRpcAvailable: upstream.proofs.every(p => p.accountProofNodes > 0),
      localProofRpcAvailable: local.proofs.every(p => p.accountProofNodes > 0),
      localStateRootAvailable: !local.stateRootIsZero,
      fullRootReconstructionImplemented: false
    },
    limitation: "Successful eth_getProof responses are only prerequisites. A correct local post-transaction root still requires applying all changed account and storage trie paths to the canonical fork state root and verifying the resulting header hash."
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.conclusions.upstreamAnchorAvailable ||
      !report.conclusions.upstreamProofRpcAvailable ||
      !report.conclusions.localProofRpcAvailable) process.exitCode = 1;
} catch (error) {
  console.error("STATE_ROOT_DIAGNOSTIC_FAILED:", error.message);
  process.exitCode = 1;
}
