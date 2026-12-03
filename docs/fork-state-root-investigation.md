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


## Mining-path confirmation (Foundry v1.10.1)

The normal Ethereum block-mining path in `crates/anvil/src/eth/backend/mem/mod.rs` commits the executed state changes and then obtains the header root with:

```rust
 db.commit(&block_state);
 let state_root = db.maybe_state_root().unwrap_or_default();
```

The resulting root is assigned to the Ethereum header before `hash_slow()` computes the block hash. Therefore, the zero is not introduced by the JSON-RPC gateway: it is selected by the Anvil mining path when the fork database cannot provide a root.

The same source file contains a separate explicit comment for synthetic fork blocks used in bundle/call simulation: “Fork databases are partial, so their synthetic blocks use a zero state root.” That comment concerns the synthetic simulation path; the live mined-block behavior is explained by the `maybe_state_root().unwrap_or_default()` path above.

## Implementation constraint

Foundry's existing `StateRootCache` is not a drop-in fix for `ForkedDatabase`. It initializes its trie from the supplied account map and its incremental updates assume that trie represents the complete parent state. A fork cache only contains accounts and storage fetched so far. Feeding that partial map into `StateRootCache` would calculate a root for a different state, not the fork state.

A correct proof-backed implementation must preserve opaque untouched trie subtrees from the parent root, verify account/storage proof paths, apply only the locally changed leaves, and produce the exact updated root. It also needs tests for account creation/deletion, storage writes/deletes, multiple transactions in one block, reverted transactions, and persistence/restart. Until that implementation and its independent proof vectors exist, no runtime patch is safe to deploy.
