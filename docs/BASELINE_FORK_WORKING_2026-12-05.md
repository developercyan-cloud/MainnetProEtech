# MainnetProEtech — working fork baseline

Captured: 2026-12-05 (local project session; Railway log timestamps may be UTC 2026-12-06)

## Purpose

This branch preserves the repository code baseline associated with the currently working Staging fork. It is a rollback/reference point for future code changes. It is not a backup of Railway's live volume or runtime state.

## Git baseline

- Repository: `developercyan-cloud/MainnetProEtech`
- Source branch at capture: `fix/anvil-snapshot-v185-compat`
- Source commit: `c4a1e80cb9de39843fbc246d5e29ecb13d6429b8`
- Commit message: `Match Anvil runtime to the snapshot-producing v1.10.1 release`
- Anvil / Foundry runtime pinned by this commit: `v1.10.1`
- Chain ID: `1`
- This baseline branch was created from the source commit without changing application code.

## Staging RPC

- Service: `MainnetProEtech-Staging`
- RPC: `https://mainnetproetech-staging-production.up.railway.app/rpc`
- Health: `https://mainnetproetech-staging-production.up.railway.app/health`
- Public gateway listens on port `8080`; Anvil listens privately on `127.0.0.1:8545`.

## Last fully recorded recovery/health snapshot

Railway startup diagnostics previously reported:

- Fork baseline block: `26560473`
- Restored active block: `26560479`
- Active/archive tip hash: `0x774f42dffda3534efe404aae2e6771b7c5b4f0365db1838f4cdbdba10cdf22fd`
- Snapshot source: `/data/manual-anvil-dump.json`
- Snapshot restore: `ok`
- Snapshot payload size: `28070028` hex bytes/characters as logged
- Clock synchronization: `ok`
- Archive at that health check: 7 blocks, 306 transactions, last archived block `26560479`, no archive error
- Persistent state path: `/data/anvil-state.json`
- RPC snapshot path: `/data/anvil-rpc-state.hex`
- Manual snapshot path: `/data/manual-anvil-dump.json`
- Block archive path: `/data/anvil-block-archive.jsonl`

These are the last exact health counters captured in the project notes; they are not asserted to be the live counters at the moment this branch was created.

## Wallet transaction validation observed in the session

A USDT transfer on the fork was independently verified through:

- `eth_getTransactionByHash`
- `eth_getTransactionReceipt` with `status = 0x1`
- `eth_getBlockByNumber` with the full transaction included

Verified transaction:
- Hash: `0x423413aa33bc39e8432cac72957c54789d04b8c2739e1efcd6fa34785271129b`
- Block: `26560482`
- Block hash: `0x254b878b1043f6b49912a037f316a456d7e7c172a59979adce0ae0a60c3e2c7b`
- Sender: `0x7acd1d05da2b5286d6d79be7b413cf0eb0ec2575`
- Recipient: `0x525aca5027a8a38d070c639a86eebf7c7997c0cb`
- Token: canonical USDT contract `0xdac17f958d2ee523a2206206994597c13d831ec7`
- Amount: 50 USDT
- Receipt status: `0x1`

After that, the user reported two additional USDT transfers using MetaMask's default gas settings. Both displayed as successful in MetaMask and the recipient balance increased. Their hashes and block numbers were not supplied, so they are not recorded here.

## Known fee observation

An earlier transaction was rejected with `-32003 max fee per gas less than block base fee` because its `maxFeePerGas` was about 2.20 Gwei while the then-current block base fee was about 8.00 Gwei. A later manually adjusted transaction succeeded, and two subsequent transfers succeeded using MetaMask's default gas settings without code changes.

Conclusion: normal MetaMask default-gas transfers were working at the time of the latest user validation. Do not change fee-estimation code solely based on the initial rejection without reproducing it.

## Important caveat: this branch is not a runtime backup

A Git branch preserves repository files and commits only. It does NOT capture or freeze:

- Railway environment variables or service configuration
- The contents of the persistent Railway `/data` volume
- Current Anvil memory/txpool state
- The latest live block/archive counters after the two additional transfers
- Blockscout database/indexing state

Do not delete, reset, overwrite, or reinitialize `/data` during rollback work. Do not deploy this branch to production. Use it as the known-good code reference for Staging regression work.

## Regression acceptance checks

Before treating a rollback or later change as safe, verify on Staging:

1. `eth_chainId` returns `0x1`.
2. `eth_blockNumber` advances normally.
3. MetaMask can send USDT with default gas settings.
4. `eth_getTransactionByHash`, `eth_getTransactionReceipt`, and `eth_getBlockByNumber` return consistent transaction/block data.
5. The recipient balance reflects the transfer.
6. The block archive and persisted Anvil snapshots advance consistently.
7. A controlled Staging redeploy restores state without resetting `/data`.
8. Blockscout indexes the new blocks, transactions, and USDT Transfer logs.

