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


## Alloy v0.9 API review (Foundry v1.10.1 dependency)

The Foundry v1.10.1 workspace pins the `alloy-trie` dependency to the `0.9` series. The matching Alloy Trie v0.9.0 source provides:

- `verify_proof(root, key, expected_value, proof)`, which verifies a trie path against a supplied root.
- `HashBuilder::add_leaf(key, value)`, for inserting a known leaf.
- `HashBuilder::add_branch(key, hash, stored_in_database)`, for inserting an opaque subtree hash at a nibble path.
- `HashBuilder::with_updates(true)` and `split()`, which expose updated branch-node data.

This is a meaningful building block: a future updater may be able to combine locally changed leaves with authenticated, untouched subtree hashes instead of loading the entire Ethereum state. However, `verify_proof` is a verifier, not a proof updater. `HashBuilder` is an ordered trie constructor, not a complete sparse-trie mutation API. The missing engineering step is to merge multiple account/storage proofs into a canonical, non-overlapping frontier of authenticated subtree hashes and changed leaves, including exclusion proofs and structural changes where branches/extensions collapse or split.

**Current feasibility status: promising, not yet proven.** The API review does not establish that a correct updater can be implemented by simply feeding EIP-1186 proof nodes to `HashBuilder`. Before runtime changes, a standalone test must prove that the reconstructed parent root equals the canonical parent root for a multi-account fixture, then apply a changed account leaf and independently match the expected post-state root. The same must be done for storage tries before handling real Anvil execution.

Source references:
- [Foundry v1.10.1 dependency declaration](https://github.com/foundry-rs/foundry/blob/v1.10.1/Cargo.toml)
- [Alloy Trie v0.9.0 proof verifier](https://github.com/alloy-rs/trie/blob/v0.9.0/src/proof/verify.rs)
- [Alloy Trie v0.9.0 HashBuilder](https://github.com/alloy-rs/trie/blob/v0.9.0/src/hash_builder/mod.rs)
- [Alloy Trie v0.9.0 proof module](https://github.com/alloy-rs/trie/blob/v0.9.0/src/proof/mod.rs)


## Concrete sparse-frontier path found in Alloy Trie v0.9.0

A closer review of the exact Alloy version used by Foundry confirms a useful primitive that was not established in the earlier pass:

- `DecodedProofNodes` decodes and merges proof nodes by nibble path, and can return nodes in sorted path order.
- `HashBuilder::add_branch(path, hash, stored_in_database)` can insert an opaque subtree hash at a nibble path.
- `HashBuilder::add_leaf(path, value)` inserts a changed or unchanged terminal leaf.
- `HashBuilder` requires strictly increasing nibble-path order (except its special empty-root case).

This suggests a concrete implementation shape: verify every remote account proof against the pinned parent root; merge the decoded proof nodes; derive a minimal, non-overlapping frontier of sibling subtree hashes around the set of changed account keys; then feed the sorted frontier and changed account RLP leaves into a HashBuilder. A parallel process is required inside each changed account's storage trie, using the account's authenticated storage root.

Important unresolved correctness conditions:
1. The frontier extraction must not include both an ancestor and descendant subtree.
2. Embedded RLP nodes and hashed child references must be distinguished correctly.
3. Exclusion proofs must support account creation; deletion must collapse extension/branch paths correctly.
4. Account RLP must use post-execution nonce, balance, storage root, and code hash.
5. Storage updates must be applied before encoding the changed account leaf.
6. All changed keys in a block must be handled together, including multiple writes to the same account/slot and reverted transactions.
7. The resulting root must be compared against an independent full-trie rebuild for deterministic fixtures.

This is now a specific, testable sparse-frontier algorithm hypothesis, not a claim that Alloy already implements the updater. No production or Anvil runtime code is changed by this note.
