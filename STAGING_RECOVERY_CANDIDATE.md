# Staging recovery: verified full-dump candidate

This procedure is for the existing staging volume only. It does not create a Railway service, change Chain ID, touch Blockscout, or delete/overwrite any existing snapshot.

## Candidate identified in the exported `/data` volume

- Candidate file: `/data/anvil-rpc-state.hex.tmp`
- Restored head expected: block `26560516`
- Expected block hash: `0xd0bd40d1d3afef6ae7fe679ec1cee3fa235540d85e344c233461cff7f03bdd29`
- The file is a complete hex-encoded Anvil dump. It is not the wrapper JSON used by `manual-anvil-dump.json`.

The recovery code never considers this file unless both environment variables below are explicitly set. It reads the candidate without changing it, loads it into Anvil, and enables writes only if the restored block number and hash exactly match the append-only archive tip. If the candidate does not match, recovery remains blocked.

## Staging-only environment variables

Set on the existing `MainnetProEtech-Staging` service:

```text
ANVIL_RECOVERY_CANDIDATE_FILE=/data/anvil-rpc-state.hex.tmp
ANVIL_RECOVERY_ALLOW_TIP_CANDIDATE=true
ANVIL_LOAD_STATE_TIMEOUT_MS=600000
CHAIN_ID=1
DATA_DIR=/data
```

Do not change `ETHEREUM_RPC_URL`, `ANVIL_FORK_BLOCK_NUMBER`, Blockscout settings, or the volume mount for this recovery.

## Expected startup verification

Startup diagnostics must show:

- `recoveryCandidateConfigured: true`
- `recoveryCandidateExists: true`
- `recoveryCandidateEnabled: true`
- `restore: "ok"`
- `recoverySafe: true`
- `stateCompleteness: "verified_full_dump_at_archive_tip"`
- `activeBlock: 26560516`
- `activeBlockHash: 0xd0bd40d1d3afef6ae7fe679ec1cee3fa235540d85e344c233461cff7f03bdd29`

If any of these do not match, do not enable writes manually and do not delete or rename any files. The gateway must remain fail-closed.

After successful recovery, verify the known account state (ETH, USDT and nonce) through the public RPC. The known values from the exported candidate are 2.997893429 ETH, 68,495 USDT and nonce 8. Once the restored state is healthy, a normal clean shutdown/checkpoint will write the standard metadata-bearing snapshots at the archive tip.
