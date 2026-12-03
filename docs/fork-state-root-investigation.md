# Fork state-root investigation (read-only)

## Confirmed behavior

The Staging test on Anvil v1.10.1 produced a successful USDT transfer and receipt, but the locally mined block exposed an all-zero `stateRoot`. Its `difficulty` was zero after selecting the Prague hardfork.

The Foundry v1.10.1 source explains the distinction:

- The non-fork in-memory database is wrapped by `StateRootDb`, whose `maybe_state_root()` calls the incremental `StateRootCache`.
- Fork mode constructs `ForkedDatabase`.
- The base `Db::maybe_state_root()` implementation returns `None`; `ForkedDatabase` does not override it.
- Consequently, the normal local state-root cache is not used for fork-mode blocks.

Source references:
- [Fork setup in Anvil config](https://github.com/foundry-rs/foundry/blob/v1.10.1/crates/anvil/src/config.rs)
- [Database trait default](https://github.com/foundry-rs/foundry/blob/v1.10.1/crates/anvil/src/eth/backend/db.rs)
- [StateRootDb implementation](https://github.com/foundry-rs/foundry/blob/v1.10.1/crates/anvil/src/eth/backend/mem/in_memory_db.rs)
- [ForkedDatabase implementation](https://github.com/foundry-rs/foundry/blob/v1.10.1/crates/anvil/src/eth/backend/mem/fork_db.rs)

## Why a gateway-only patch is unsafe

Replacing zero with the upstream fork block's state root would be wrong after any local state change. Replacing it with a trie built only from Anvil's cached accounts would also be wrong: the fork database is lazy and does not contain every account in the canonical state trie.

The block hash commits to the header fields. Editing `stateRoot` in the gateway without rebuilding the header hash and all dependent references would create an internally inconsistent block.

## Feasibility probe added in this branch

`scripts/diagnose-fork-state-root.mjs` is a read-only probe. It checks:

1. The pinned upstream fork block and its nonzero canonical state root.
2. Whether the upstream RPC supports `eth_getProof` for the USDT contract (or configured probe addresses).
3. Whether local Anvil exposes `eth_getProof` for the same addresses.
4. Whether the current local head still reports a zero state root.

Run it locally or in an isolated diagnostic environment:

```bash
ETHEREUM_RPC_URL="..." \
ANVIL_RPC_URL="http://127.0.0.1:8545" \
FORK_BLOCK_NUMBER="26546145" \
node scripts/diagnose-fork-state-root.mjs
```

The script does not print endpoint credentials, submit transactions, mutate Anvil, or touch Railway storage.

## What this probe does not solve

An EIP-1186 proof is not by itself a post-transaction state root. A real implementation must collect every account and storage slot changed by execution, verify the relevant proofs against the canonical parent root, apply all trie updates, calculate the new root, and then construct the block header/hash consistently. Any proposed implementation must be tested against independently verified state proofs and block-header hashing before deployment.

## Decision gate

Do not merge or deploy this branch. First run the probe against the existing Staging fork endpoint and an archive-capable upstream RPC. If either proof endpoint is unavailable, stop and select a different evidence-backed approach. If both are available, the next work item is a proof-backed Merkle Patricia trie updater (or a narrowly scoped upstream Foundry change), not a JSON-RPC response rewrite.
