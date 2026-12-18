import path from "node:path";

const GENERATION_PATTERN = /^[a-z0-9][a-z0-9-]{2,47}$/;

export function resolveStateGeneration({
  dataRoot = "/data",
  generation = "",
  forkBlockNumber = null
} = {}) {
  const normalizedGeneration = String(generation || "").trim();
  if (!normalizedGeneration) {
    return {
      generation: null,
      dataDir: dataRoot,
      forkBlockNumber: null
    };
  }

  if (!GENERATION_PATTERN.test(normalizedGeneration)) {
    throw new Error("STATE_GENERATION_INVALID: use 3-48 lowercase letters, numbers, or hyphens; start with a letter or number");
  }

  const block = Number(forkBlockNumber);
  if (!Number.isSafeInteger(block) || block < 1) {
    throw new Error("ANVIL_FORK_BLOCK_NUMBER_REQUIRED: an isolated state generation must use an explicit positive pinned fork block");
  }

  return {
    generation: normalizedGeneration,
    dataDir: path.join(dataRoot, "generations", normalizedGeneration),
    forkBlockNumber: block
  };
}
