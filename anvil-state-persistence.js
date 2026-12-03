import fs from "node:fs";
import path from "node:path";

/**
 * Atomically writes the exact SerializableState payload returned by
 * anvil_dumpState. Anvil's --state option loads this format directly.
 */
export async function persistAnvilStateFile(filePath, state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("ANVIL_STATE_INVALID: anvil_dumpState did not return a state object");
  }

  const serialized = JSON.stringify(state);
  if (!serialized || serialized === "{}") {
    throw new Error("ANVIL_STATE_INVALID: refusing to replace the state file with an empty snapshot");
  }

  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = `${filePath}.tmp`;
  const fd = fs.openSync(tempPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, serialized + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // Rename is atomic on the same mounted filesystem. The previous good file
  // remains untouched if serialization or the write fails.
  fs.renameSync(tempPath, filePath);
  try {
    const dirFd = fs.openSync(directory, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    // Some filesystems do not support fsync on directories; the file itself
    // has already been fsynced and atomically renamed.
  }
}
