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

/**
 * Prefer a legacy/manual snapshot only when its persisted block metadata proves
 * it is exactly the archive tip. This avoids loading a stale RPC dump over a
 * newer snapshot already present on disk. Unknown-age snapshots are never
 * assumed to be newer; the active chain is still checked against the archive.
 */
export async function restoreAnvilRpcState({ filePath, legacyFilePath, rpc, archive }) {
  const rpcSnapshot = readSnapshot(filePath, false);
  const legacySnapshot = readSnapshot(legacyFilePath, true);
  const hasArchive = archive?.lastArchivedNumber !== null &&
    archive?.lastArchivedNumber !== undefined;

  const legacyMatchesArchive = hasArchive &&
    legacySnapshot?.blockNumber === archive.lastArchivedNumber &&
    legacySnapshot?.blockHash === String(archive.lastArchivedHash || "").toLowerCase();

  let selected = null;
  let source = null;
  if (legacyMatchesArchive) {
    selected = legacySnapshot;
    source = legacyFilePath;
  } else if (rpcSnapshot) {
    selected = rpcSnapshot;
    source = filePath;
  } else if (legacySnapshot) {
    selected = legacySnapshot;
    source = legacyFilePath;
  }

  if (!selected) {
    if (hasArchive) {
      throw new Error("ANVIL_RPC_STATE_MISSING: archive exists but no restorable Anvil snapshot was found");
    }
    return { restored: false, source: null };
  }

  await rpc("anvil_loadState", [selected.state]);

  if (hasArchive) {
    const archivedNumber = archive.lastArchivedNumber;
    const activeHex = await rpc("eth_blockNumber");
    const activeNumber = Number(BigInt(activeHex));
    const activeBlock = await rpc("eth_getBlockByNumber", ["0x" + activeNumber.toString(16), false]);
    const activeHash = activeBlock?.hash?.toLowerCase() || null;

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
      throw new Error(`ANVIL_RESTORE_DIVERGENCE: restored state does not match archived block ${archivedNumber}`);
    }
  }

  return { restored: true, source };
}
