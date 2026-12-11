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

export async function verifyLoadedSnapshot({ rpc, archive, source, snapshot, allowArchiveTipCandidate = false }) {
  const activeHex = await rpc("eth_blockNumber");
  const activeNumber = Number(BigInt(activeHex));
  const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
  const activeHash = activeBlock?.hash?.toLowerCase() || null;

  if (archive?.lastArchivedNumber === null || archive?.lastArchivedNumber === undefined) {
    return { activeNumber, activeHash };
  }

  const archivedNumber = archive.lastArchivedNumber;
  if (activeNumber < archivedNumber) {
    const activeRecord = archive.recordsByNumber?.get(activeNumber);
    const activeArchiveHash = activeRecord?.block?.hash?.toLowerCase() || null;
    let ancestryVerified = Boolean(activeHash && activeArchiveHash && activeHash === activeArchiveHash);
    let previousHash = activeArchiveHash;
    if (ancestryVerified) {
      for (let number = activeNumber + 1; number <= archivedNumber; number++) {
        const record = archive.recordsByNumber?.get(number);
        const block = record?.block;
        const blockHash = String(block?.hash || "").toLowerCase();
        const parentHash = String(block?.parentHash || "").toLowerCase();
        if (!/^0x[0-9a-f]{64}$/.test(blockHash) ||
            !/^0x[0-9a-f]{64}$/.test(parentHash) ||
            parentHash !== previousHash) {
          ancestryVerified = false;
          break;
        }
        previousHash = blockHash;
      }
    }
    if (!ancestryVerified || previousHash !== String(archive.lastArchivedHash || "").toLowerCase()) {
      throw new Error(
        `ANVIL_RESTORE_ANCESTRY_UNVERIFIED: active=${activeNumber} archived=${archivedNumber} ` +
        `activeHash=${activeHash || "unavailable"} archiveHashAtActive=${activeArchiveHash || "missing"} ` +
        `archivedHash=${String(archive.lastArchivedHash || "unavailable").toLowerCase()} source=${source}`
      );
    }
    return {
      activeNumber, activeHash, archivedNumber,
      archivedHash: previousHash,
      chainAncestry: "verified",
      stateCompleteness: "unknown",
      recoverySafe: false,
      recoveryReason: "SNAPSHOT_BEHIND_ARCHIVE_STATE_MUTATION_COVERAGE_UNKNOWN"
    };
  }

  const archivedBlock = await rpc("eth_getBlockByNumber", ["0x" + archivedNumber.toString(16), false]);
  if (!archivedBlock?.hash ||
      archivedBlock.hash.toLowerCase() !== String(archive.lastArchivedHash).toLowerCase()) {
    throw new Error(
      `ANVIL_RESTORE_DIVERGENCE: source=${source} active=${activeNumber} ` +
      `restored block does not match archived block ${archivedNumber}`
    );
  }
  const exactArchiveTip = activeNumber === archivedNumber &&
    activeHash === String(archive.lastArchivedHash || "").toLowerCase();
  // An explicitly selected full Anvil dump may lack the wrapper metadata
  // written by the normal checkpoint path (for example, an interrupted
  // atomic rename left a complete .tmp file). It is accepted only when the
  // restored EVM head exactly matches the append-only archive tip.
  const snapshotMetadataMatches = (snapshot?.blockNumber === activeNumber &&
    snapshot?.blockHash === activeHash) ||
    (allowArchiveTipCandidate === true &&
      snapshot?.blockNumber === null && snapshot?.blockHash === null &&
      exactArchiveTip);
  const recoverySafe = exactArchiveTip && snapshotMetadataMatches;
  return {
    activeNumber, activeHash, archivedNumber, archivedHash: archivedBlock.hash.toLowerCase(),
    chainAncestry: activeNumber === archivedNumber ? "tip_match" : "verified",
    stateCompleteness: recoverySafe
      ? (snapshot?.blockNumber === null ? "verified_full_dump_at_archive_tip" : "verified_shutdown_snapshot")
      : "unknown",
    recoverySafe,
    recoveryReason: recoverySafe ? null :
      "SNAPSHOT_NOT_PROVEN_AT_ARCHIVE_TIP_WITH_SHUTDOWN_METADATA"
  };
}

/**
 * Snapshot files without block metadata are treated as untrusted candidates,
 * not discarded. Probe each candidate in memory and accept it only if Anvil
 * can prove that its archived-tip block hash matches the append-only archive.
 * A failed candidate is followed by the next snapshot; the RPC snapshot is
 * restored last on total failure so startup never leaves an unverified manual
 * snapshot active.
 */
export async function restoreAnvilRpcState({
  filePath, legacyFilePath, candidateFilePath, allowArchiveTipCandidate = false, rpc, archive
}) {
  const rpcSnapshot = readSnapshot(filePath, false);
  const legacySnapshot = readSnapshot(legacyFilePath, true);
  // Candidate files are never loaded unless the operator explicitly enables
  // this recovery path. The file is read-only; no existing snapshot is changed.
  const candidateSnapshot = allowArchiveTipCandidate === true
    ? readSnapshot(candidateFilePath, false)
    : null;
  const hasArchive = archive?.lastArchivedNumber !== null &&
    archive?.lastArchivedNumber !== undefined;

  const legacyMatchesArchive = hasArchive &&
    legacySnapshot?.blockNumber === archive.lastArchivedNumber &&
    legacySnapshot?.blockHash === String(archive.lastArchivedHash || "").toLowerCase();

  const candidates = [];
  const add = (snapshot, source, allowTipCandidate = false) => {
    if (snapshot && !candidates.some(candidate => candidate.source === source)) {
      candidates.push({ snapshot, source, allowArchiveTipCandidate: allowTipCandidate });
    }
  };

  if (hasArchive) {
    if (candidateSnapshot) add(candidateSnapshot, candidateFilePath, true);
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

  const failures = [];
  for (const candidate of candidates) {
    try {
      const snapshotRequestBytes = Buffer.byteLength(candidate.snapshot.state, "utf8");
      console.log("ANVIL_SNAPSHOT_LOAD_ATTEMPT:", JSON.stringify({
        source: candidate.source,
        snapshotHexBytes: snapshotRequestBytes,
        requestMethod: "anvil_loadState"
      }));
      const loaded = await rpc("anvil_loadState", [candidate.snapshot.state]);
      if (loaded !== true) {
        throw new Error(
          `ANVIL_LOAD_STATE_NOT_CONFIRMED: source=${candidate.source} result=${JSON.stringify(loaded)}`
        );
      }
      const verified = await verifyLoadedSnapshot({
        rpc, archive: hasArchive ? archive : null, source: candidate.source,
        snapshot: candidate.snapshot,
        allowArchiveTipCandidate: candidate.allowArchiveTipCandidate
      });
      if (verified.recoverySafe === true || !hasArchive) {
        return { restored: true, source: candidate.source, ...verified };
      }
      failures.push(
        `ANVIL_SNAPSHOT_NOT_WRITE_SAFE: source=${candidate.source} ` +
        `active=${verified.activeNumber} archiveTip=${verified.archivedNumber} ` +
        `chainAncestry=${verified.chainAncestry || "unverified"} ` +
        `stateCompleteness=${verified.stateCompleteness || "unknown"} ` +
        `reason=${verified.recoveryReason || "not_proven"} ` +
        `snapshotHexBytes=${snapshotRequestBytes}`
      );
    } catch (err) {
      const details = [];
      details.push(String(err?.message || err));
      if (Number.isInteger(err?.rpcCode)) details.push(`rpcCode=${err.rpcCode}`);
      if (err?.rpcData !== undefined) {
        let rpcData;
        try { rpcData = JSON.stringify(err.rpcData); }
        catch { rpcData = String(err.rpcData); }
        details.push(`rpcData=${String(rpcData).slice(0, 400)}`);
      }
      details.push(`snapshotHexBytes=${Buffer.byteLength(candidate.snapshot.state, "utf8")}`);
      failures.push(details.join(" | "));
    }
  }

  // Leave the known RPC snapshot active after failed probes. Do not write or
  // mutate any persistent file while testing candidate snapshots.
  if (rpcSnapshot && candidates[candidates.length - 1]?.source !== filePath) {
    try { await rpc("anvil_loadState", [rpcSnapshot.state]); }
    catch (err) {
      failures.push(`ANVIL_RPC_STATE_ROLLBACK_FAILED: ${err.message}`);
    }
  }

  throw new Error(`ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT: ${failures.join(" || ")}`);
}
