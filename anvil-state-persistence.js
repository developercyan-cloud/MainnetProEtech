import fs from "node:fs";
import path from "node:path";

function readSnapshot(filePath, legacy = false) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return null;
  let parsed = null;
  let value = raw;
  if (legacy || raw.startsWith("{")) {
    parsed = JSON.parse(raw);
    value = parsed?.state;
  }
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error("ANVIL_RPC_STATE_INVALID: expected anvil_dumpState hex or a versioned snapshot envelope");
  }
  const blockNumber = typeof parsed?.blockNumber === "string" && /^0x[0-9a-f]+$/i.test(parsed.blockNumber)
    ? Number(BigInt(parsed.blockNumber))
    : Number.isSafeInteger(parsed?.blockNumber) ? parsed.blockNumber : null;
  const blockHash = typeof parsed?.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(parsed.blockHash)
    ? parsed.blockHash.toLowerCase()
    : null;
  return {
    state: value, blockNumber, blockHash,
    chainId: Number.isSafeInteger(parsed?.chainId) ? parsed.chainId : null,
    forkBaseline: Number.isSafeInteger(parsed?.forkBaseline) ? parsed.forkBaseline : null
  };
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

/** Persist a versioned Anvil state envelope tied to one exact archived block. */
export async function persistAnvilRpcState(filePath, state, metadata = {}) {
  if (typeof state !== "string" || !/^0x[0-9a-f]+$/i.test(state)) {
    throw new Error("ANVIL_RPC_STATE_INVALID: refusing to overwrite the last good snapshot");
  }
  if (!Number.isSafeInteger(metadata.blockNumber) || metadata.blockNumber < 0 ||
      !/^0x[0-9a-f]{64}$/i.test(metadata.blockHash || "") ||
      !Number.isSafeInteger(metadata.chainId) || !Number.isSafeInteger(metadata.forkBaseline)) {
    throw new Error("ANVIL_SNAPSHOT_METADATA_INVALID: block number, hash, chain ID and fork baseline are required");
  }
  const envelope = {
    version: 2,
    state,
    savedAt: new Date().toISOString(),
    blockNumber: "0x" + metadata.blockNumber.toString(16),
    blockHash: metadata.blockHash.toLowerCase(),
    chainId: metadata.chainId,
    forkBaseline: metadata.forkBaseline
  };
  await atomicWrite(filePath, JSON.stringify(envelope));
}

async function verifyLoadedSnapshot({ rpc, archive, source, snapshot }) {
  const activeHex = await rpc("eth_blockNumber");
  const activeNumber = Number(BigInt(activeHex));
  const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
  const activeHash = activeBlock?.hash?.toLowerCase() || null;

  if (snapshot?.blockNumber !== null && snapshot?.blockNumber !== undefined &&
      (snapshot.blockNumber !== activeNumber || snapshot.blockHash !== activeHash)) {
    throw new Error(`ANVIL_SNAPSHOT_METADATA_MISMATCH: source=${source} metadataBlock=${snapshot.blockNumber} active=${activeNumber}`);
  }
  if (snapshot?.chainId !== null && snapshot?.chainId !== undefined) {
    const chainId = Number(BigInt(await rpc("eth_chainId")));
    if (snapshot.chainId !== chainId) throw new Error(`ANVIL_SNAPSHOT_CHAIN_ID_MISMATCH: source=${source}`);
  }

  if (archive?.lastArchivedNumber === null || archive?.lastArchivedNumber === undefined) {
    return { activeNumber, activeHash };
  }
  const archivedNumber = archive.lastArchivedNumber;
  if (activeNumber < archivedNumber) {
    const archivedRecord = archive.recordsByNumber?.get(archivedNumber);
    const archivedParentHash = archivedRecord?.block?.parentHash?.toLowerCase() || null;
    const relationship = activeHash && archivedParentHash && activeHash === archivedParentHash
      ? "active_is_archived_parent" : "active_not_archived_parent";
    throw new Error(
      `ANVIL_RESTORE_BEHIND_ARCHIVE: active=${activeNumber} archived=${archivedNumber} ` +
      `activeHash=${activeHash || "unavailable"} archivedHash=${String(archive.lastArchivedHash || "unavailable").toLowerCase()} ` +
      `archivedParentHash=${archivedParentHash || "unavailable"} relationship=${relationship} source=${source}`
    );
  }
  const archivedBlock = await rpc("eth_getBlockByNumber", ["0x" + archivedNumber.toString(16), false]);
  if (!archivedBlock?.hash || archivedBlock.hash.toLowerCase() !== String(archive.lastArchivedHash).toLowerCase()) {
    throw new Error(`ANVIL_RESTORE_DIVERGENCE: source=${source} active=${activeNumber} restored block does not match archived block ${archivedNumber}`);
  }
  return { activeNumber, activeHash, archivedNumber, archivedHash: archivedBlock.hash.toLowerCase() };
}

/** Accept a candidate only after its restored state proves exact archive continuity. */
export async function restoreAnvilRpcState({ filePath, legacyFilePath, rpc, archive }) {
  const rpcSnapshot = readSnapshot(filePath, false);
  const legacySnapshot = readSnapshot(legacyFilePath, true);
  const hasArchive = archive?.lastArchivedNumber !== null && archive?.lastArchivedNumber !== undefined;
  const candidates = [];
  const metadataFailures = [];
  const add = (snapshot, source) => {
    if (!snapshot || candidates.some(candidate => candidate.source === source)) return;
    if (hasArchive && snapshot.forkBaseline !== null && snapshot.forkBaseline !== undefined &&
        snapshot.forkBaseline !== archive.baselineNumber) {
      metadataFailures.push("ANVIL_SNAPSHOT_BASELINE_MISMATCH: source=" + source);
      return;
    }
    candidates.push({ snapshot, source });
  };
  if (hasArchive) {
    // Prefer a legacy snapshot with exact archive metadata. If it has no
    // block metadata, probe it first and verify the restored archive-tip hash
    // before falling back to the RPC snapshot. Never trust savedAt alone.
    const legacyMatchesArchive = legacySnapshot &&
      legacySnapshot.blockNumber === archive.lastArchivedNumber &&
      legacySnapshot.blockHash === String(archive.lastArchivedHash || "").toLowerCase();
    const legacyHasNoBlockMetadata = legacySnapshot &&
      legacySnapshot.blockNumber === null && legacySnapshot.blockHash === null;
    if (legacyMatchesArchive || legacyHasNoBlockMetadata) add(legacySnapshot, legacyFilePath);
    add(rpcSnapshot, filePath);
    if (legacySnapshot) add(legacySnapshot, legacyFilePath);
  } else {
    add(rpcSnapshot, filePath);
    add(legacySnapshot, legacyFilePath);
  }
  if (!candidates.length) {
    if (metadataFailures.length) throw new Error("ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT: " + metadataFailures.join(" || "));
    if (hasArchive) throw new Error("ANVIL_RPC_STATE_MISSING: archive exists but no restorable Anvil snapshot was found");
    return { restored: false, source: null };
  }
  const failures = [...metadataFailures];
  for (const candidate of candidates) {
    try {
      await rpc("anvil_loadState", [candidate.snapshot.state]);
      const verified = await verifyLoadedSnapshot({
        rpc, archive: hasArchive ? archive : null, source: candidate.source, snapshot: candidate.snapshot
      });
      return { restored: true, source: candidate.source, ...verified };
    } catch (err) {
      failures.push(String(err?.message || err));
    }
  }
  if (rpcSnapshot && candidates[candidates.length - 1]?.source !== filePath) {
    try { await rpc("anvil_loadState", [rpcSnapshot.state]); }
    catch (err) { failures.push(`ANVIL_RPC_STATE_ROLLBACK_FAILED: ${err.message}`); }
  }
  throw new Error(`ANVIL_RECOVERY_NO_VERIFIED_SNAPSHOT: ${failures.join(" || ")}`);
}
