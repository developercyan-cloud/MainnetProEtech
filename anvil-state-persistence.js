import fs from "node:fs";
import path from "node:path";

function readSnapshot(filePath, legacy = false) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return null;
  let value = raw;
  if (legacy) {
    const parsed = JSON.parse(raw);
    value = parsed?.state;
  }
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error("ANVIL_RPC_STATE_INVALID: expected the hex string returned by anvil_dumpState");
  }
  return value;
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
 * Restore the last RPC-level snapshot before BlockArchive checks the active
 * chain. The legacy manual snapshot is supported for one-time migration.
 */
export async function restoreAnvilRpcState({ filePath, legacyFilePath, rpc, archive }) {
  let state = readSnapshot(filePath, false);
  let source = filePath;
  if (!state && legacyFilePath) {
    state = readSnapshot(legacyFilePath, true);
    source = legacyFilePath;
  }

  if (!state) {
    if (archive?.lastArchivedNumber !== null && archive?.lastArchivedNumber !== undefined) {
      throw new Error("ANVIL_RPC_STATE_MISSING: archive exists but no restorable Anvil snapshot was found");
    }
    return { restored: false, source: null };
  }

  await rpc("anvil_loadState", [state]);

  if (archive?.lastArchivedNumber !== null && archive?.lastArchivedNumber !== undefined) {
    const archivedNumber = archive.lastArchivedNumber;
    const activeHex = await rpc("eth_blockNumber");
    const activeNumber = Number(BigInt(activeHex));
    if (activeNumber < archivedNumber) {
      throw new Error(`ANVIL_RESTORE_BEHIND_ARCHIVE: active=${activeNumber} archived=${archivedNumber}`);
    }
    const activeBlock = await rpc("eth_getBlockByNumber", ["0x" + archivedNumber.toString(16), false]);
    if (!activeBlock?.hash || activeBlock.hash.toLowerCase() !== archive.lastArchivedHash.toLowerCase()) {
      throw new Error(`ANVIL_RESTORE_DIVERGENCE: restored state does not match archived block ${archivedNumber}`);
    }
  }

  return { restored: true, source };
}
