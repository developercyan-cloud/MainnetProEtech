# Isolated Anvil state generation

## Purpose

An isolated generation creates a fresh Anvil fork state without modifying the legacy files at the root of the Railway volume. It is the safe path when an older snapshot cannot be proven complete relative to its block archive.

This does **not** recover old local balances, impersonation state, or test transactions. The previous generation remains on disk for forensic reference and is not replayed.

## Required staging environment

Keep `DATA_DIR=/data` and `CHAIN_ID=1`. For a new generation, configure:

- `STATE_GENERATION=staging-gen-01`
- `ANVIL_FORK_BLOCK_NUMBER=26560473`

Use the exact intended fork baseline approved for the staging test. The example value above is the previously recorded baseline for this environment; confirm that it is still the desired baseline before deployment.

The service writes all Anvil snapshots, block archive metadata, transfer audit, and impersonation audit under:

`/data/generations/<STATE_GENERATION>/`

When `STATE_GENERATION` is absent, legacy behavior is retained and the existing `DATA_DIR` root is used. An isolated generation requires a valid generation name and an explicit positive fork block. Invalid configuration fails startup rather than silently forking at the latest block.

## Rollout sequence

1. Do not delete, rename, move, or overwrite any existing files under `/data`.
2. Deploy this branch to the staging service only, with the generation variables above.
3. Confirm startup diagnostics report the intended generation directory, chain ID 1, and the pinned fork baseline.
4. Confirm a new archive is created inside the generation directory and the old root archive/snapshots remain unchanged.
5. Confirm recovery reports a fresh fork and clears the write block before testing writes.
6. Submit a small test transaction, verify its block/receipt in the new archive and Blockscout, then request a controlled redeploy.
7. After redeploy, verify the same transaction, receipt, account balances, and archive head persist.

## Blockscout isolation requirement

Anvil storage isolation alone does not isolate an explorer database. Do not point the new generation at a Blockscout instance/database that still contains the old generation's indexed history. Use a separate staging Blockscout deployment with its own PostgreSQL database/indexing state, or a separately provisioned database/schema supported by that Blockscout deployment. Do not clear the existing Blockscout database as part of this migration.

## Safety boundaries

- This feature does not reset or modify the legacy generation.
- It does not replay archived transactions.
- It does not change Chain ID.
- It does not configure Railway or deploy anything automatically.
- Do not enable writes until the new generation reports a fresh fork, the archive baseline is established, and the health/recovery diagnostics are clean.
