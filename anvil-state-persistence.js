import fs from "node:fs";
import path from "node:path";

function readSnapshot(filePath, legacy = false) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return null;
  let parsed = null;
  let value = raw;
  if (legacy) {
    parsed = JSON.parse(raw);
    value = parsed?.state;
  }
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error("ANVIL_RPC_STATE_INVALID: expected the hex string returned by anvil_dumpState");
  }
  const blockNumber = typeof parsed?.blockNumber === "string" && /^0x[0-9a-f]+$/i.test(parsed.blockNumber)
    ? Number(BigInt(parsed.blockNumber))
    : null;
  const blockHash = typeof parsed?.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(parsed.blockHash)
    ? parsed.blockHash.toLowerCase()
    : null;
  return { state: value, blockNumber, blockHash };
}

async function atomicWrite(filePath, contents) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = `${filePath}.tmp`;
  const fd = fs.openSync(tempPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, contents + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, filePath);
  try {
    const dirFd = fs.openSync(directory, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    // Directory fsync is unsupported by some filesystems.
  }
}

/** Persist the exact hex payload accepted by anvil_loadState. */
export async function persistAnvilRpcState(filePath, state) {
  if (typeof state !== "string" || !/^0x[0-9a-f]+$/i.test(state)) {
    throw new Error("ANVIL_RPC_STATE_INVALID: refusing to overwrite the last good snapshot");
  }
  await atomicWrite(filePath, state);
}

async function verifyLoadedSnapshot({ rpc, archive, source }) {
  const activeHex = await rpc("eth_blockNumber");
  const activeNumber = Number(BigInt(activeHex));
  const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
  const activeHash = activeBlock?.hash?.toLowerCase() || null;

  if (archive?.lastArchivedNumber === null || archive?.lastArchivedNumber === undefined) {
    return { activeNumber, activeHash };
  }

  const archivedNumber = archive.lastArchivedNumber;
  if (activeNumber < archivedNumber) {
    const archivedRecord = archive.recordsByNumber?.get(archivedNumber);
    const archivedParentHash = archivedRecord?.block?.parentHash?.toLowerCase() || null;
    const relationship = activeHash && archivedParentHash && activeHash === archivedParentHash
      ? "active_is_archived_parent"
      : "active_not_archived_parent";
    throw new Error(
      `ANVIL_RESTORE_BEHIND_ARCHIVE: active=${activeNumber} archived=${archivedNumber} ` +
      `activeHash=${activeHash || "unavailable"} archivedHash=${String(archive.lastArchivedHash || "unavailable").toLowerCase()} ` +
      `archivedParentHash=${archivedParentHash || "unavailable"} relationship=${relationship} source=${source}`
    );
  }

  const archivedBlock = await rpc("eth_getBlockByNumber", ["0x" + archivedNumber.toString(16), false]);
  if (!archivedBlock?.hash ||
      archivedBlock.hash.toLowerCase() !== String(archive.lastArchivedHash).toLowerCase()) {
    throw new Error(
      `ANVIL_RESTORE_DIVERGENCE: source=${source} active=${activeNumber} ` +
      `restored block does not match archived block ${archivedNumber}`
    );
  }
  return { activeNumber, activeHash, archivedNumber, archivedHash: archivedBlock.hash.toLowerCase() };
}

/**
 * Snapshot files without block metadata are treated as untrusted candidates,
 * not discarded. Probe each candidate in memory and accept it only if Anvil
 * can prove that its archived-tip block hash matches the append-only archive.
 * A failed candidate is followed by the next snapshot; the RPC snapshot is
 * restored last on total failure so startup never leaves an unverified manual
 * snapshot active.
 */
export async function restoreAnvilRpcState({ filePath, legacyFilePath, rpc, archive }) {
  const rpcSnapshot = readSnapshot(filePath, false);
  const legacySnapshot = readSnapshot(legacyFilePath, true);
  const hasArchive = archive?.lastArchivedNumber !== null &&
    archive?.lastArchivedNumber !== undefined;

  const legacyMatchesArchive = hasArchive &&
    legacySnapshot?.blockNumber === archive.lastArchivedNumber &&
    legacySnapshot?.blockHash === String(archive.lastArchivedHash || "").toLowerCase();

  const candidates = [];
  const add = (snapshot, source) => {
    if (snapshot && !candidates.some(candidate => candidate.source === source)) {
      candidates.push({ snapshot, source });
    }
  };

  if (hasArchive) {
    if (legacyMatchesArchive) add(legacySnapshot, legacyFilePath);
    // Legacy dumps predate metadata. Test their actual restored block hash
    // instead of assuming they are stale or trusting their savedAt timestamp.
    if (legacySnapshot && !legacyMatchesArchive) add(legacySnapshot, legacyFilePath);
    add(rpcSnapshot, filePath);
  } else {
    add(rpcSnapshot, filePath);
    add(legacySnapshot, legacyFilePath);
  }

  if (!candidates.length) {
    if (hasArchive) {
      throw new Error("ANVIL_RPC_STATE_MISSING: archive exists but no restorable Anvil snapshot was found");
    }
    return { restored: false, source: null };
  }

  // Use an EVM snapshot/revert pair for rollback. anvil_loadState merges
  // state and cannot remove accounts/storage introduced by a failed candidate.
  // evm_revert restores the complete pre-probe state atomically.
  let preProbeSnapshotId;
  try {
    preProbeSnapshotId = await rpc("evm_snapshot");
    if (typeof preProbeSnapshotId !== "string" || !/^0x[0-9a-f]+$/i.test(preProbeSnapshotId)) {
      throw new Error("evm_snapshot returned an invalid snapshot id");
    }
  } catch (err) {
    throw new Error(`ANVIL_RECOVERY_BASELINE_CAPTURE_FAILED: ${String(err?.message || err)}`);
  }

  const failures = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      await rpc("anvil_loadState", [candidate.snapshot.state]);
      const verified = await verifyLoadedSnapshot({
        rpc, archive: hasArchive ? archive : null, source: candidate.source
      });
      return { restored: true, source: candidate.source, ...verified };
    } catch (err) {
      failures.push(String(err?.message || err));
    }

    // evm_revert consumes its snapshot. Revert after EVERY failed candidate
    // before probing the next one, otherwise candidate state can contaminate
    // the next candidate and make its verification meaningless.
    try {
      const reverted = await rpc("evm_revert", [preProbeSnapshotId]);
      if (reverted !== true) throw new Error("evm_revert returned false");
    } catch (err) {
      throw new Error(
        `ANVIL_RECOVERY_BASELINE_ROLLBACK_FAILED: ${String(err?.message || err)}; ${failures.join(" || ")}`
      );
    }

    if (index < candidates.length - 1) {
      try {
        preProbeSnapshotId = await rpc("evm_snapshot");
        if (typeof preProbeSnapshotId !== "string" || !/^0x[0-9a-f]+$/i.test(preProbeSnapshotId)) {
          throw new Error("evm_snapshot returned an invalid snapshot id after rollback");
        }
      } catch (err) {
        throw new Error(
          `ANVIL_RECOVERY_BASELINE_CAPTURE_FAILED: ${String(err?.message || err)}; ${failures.join(" || ")}`
        );
      }
    }
  }

  throw new Error(`ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT: ${failures.join(" || ")}`);
}
