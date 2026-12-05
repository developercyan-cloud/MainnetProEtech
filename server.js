import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { AbiCoder, keccak256, isAddress, toBeHex, zeroPadValue } from "ethers";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { BlockArchive } from "./block-archive.js";
import { processRpcBatch, MAX_RPC_BATCH_ITEMS } from "./rpc-batch.js";
import { persistAnvilRpcState, restoreAnvilRpcState } from "./anvil-state-persistence.js";
import { buildAnvilArgs } from "./anvil-start.js";
import { createRecoveryWriteGuard } from "./recovery-write-guard.js";
import { auditArchiveForRecovery } from "./archive-recovery-audit.js";
import { createDurableMutationQueue } from "./durable-mutation-queue.js";

const PORT = Number(process.env.PORT || 3000);
const ANVIL_HOST = process.env.ANVIL_HOST || "127.0.0.1";
const ANVIL_PORT = Number(process.env.ANVIL_PORT || 8545);
const CHAIN_ID = Number(process.env.CHAIN_ID || 1);
const DATA_DIR = process.env.DATA_DIR || "/data";
const STATE_FILE = path.join(DATA_DIR, "anvil-state.json");
const MANUAL_SNAPSHOT_FILE = path.join(DATA_DIR, "manual-anvil-dump.json");
const RPC_STATE_FILE = path.join(DATA_DIR, "anvil-rpc-state.hex");
const TRANSFER_LOG_FILE = path.join(DATA_DIR, "usdt-transfer-audit.jsonl");
const FORK_URL = process.env.ETHEREUM_RPC_URL;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDT_DECIMALS = 6;
const RPC_URL = `http://${ANVIL_HOST}:${ANVIL_PORT}`;

if (!FORK_URL) {
  console.error("FATAL: ETHEREUM_RPC_URL is required (use an Ethereum Mainnet RPC provider URL).");
  process.exit(1);
}
if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 32) {
  console.error("FATAL: ADMIN_TOKEN must be a random secret of at least 32 characters.");
  process.exit(1);
}
fs.mkdirSync(DATA_DIR, { recursive: true });
// Ensure the persistent audit file exists on every startup without truncating it.
// Keep existing records intact; use restrictive permissions for transfer metadata.
const auditFd = fs.openSync(TRANSFER_LOG_FILE, "a", 0o600);
fs.closeSync(auditFd);
try { fs.chmodSync(TRANSFER_LOG_FILE, 0o600); }
catch (err) { console.error("TRANSFER_AUDIT_PERMISSION_WARNING:", err.message); }
const transferRecords = new Map();

function loadTransferAudit() {
  if (!fs.existsSync(TRANSFER_LOG_FILE)) return;
  const lines = fs.readFileSync(TRANSFER_LOG_FILE, "utf8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record.idempotencyHash === "string") {
        transferRecords.set(record.idempotencyHash, record);
      }
    } catch (err) {
      console.error("TRANSFER_AUDIT_CORRUPT_LINE: ignored an unreadable audit entry:", err.message);
    }
  }
}
function appendTransferAudit(record) {
  const savedRecord = { ...record, updatedAt: new Date().toISOString() };
  const line = JSON.stringify(savedRecord) + "\n";
  fs.appendFileSync(TRANSFER_LOG_FILE, line, { mode: 0o600 });
  transferRecords.set(savedRecord.idempotencyHash, savedRecord);
}
function hashIdempotencyKey(key) {
  return createHash("sha256").update(key).digest("hex");
}
function httpError(status, code, message, details = {}) {
  const error = new Error(message);
  error.httpStatus = status;
  error.code = code;
  error.details = details;
  return error;
}
loadTransferAudit();

let anvil;
let blockArchive;
let recoveryBlocked = false;
let recoveryError = null;
let shuttingDown = false;
let transferInProgress = false;
const durableMutationQueue = createDurableMutationQueue();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const requireRecoveryReady = createRecoveryWriteGuard(() => ({ blocked: recoveryBlocked, error: recoveryError }));

function startAnvil(forkBlockNumber = null) {
  const args = buildAnvilArgs({
    forkUrl: FORK_URL,
    chainId: CHAIN_ID,
    host: ANVIL_HOST,
    port: ANVIL_PORT,
    stateFile: STATE_FILE,
    forkBlockNumber
  });
  console.log(`Anvil fork throttle: ${process.env.ANVIL_FORK_CUPS || 50} compute units/sec, ${process.env.ANVIL_FORK_RETRIES || 10} retries, ${process.env.ANVIL_FORK_RETRY_BACKOFF_MS || 2000}ms initial backoff; chain ID ${CHAIN_ID}`);
  if (forkBlockNumber !== null && forkBlockNumber !== undefined) {
    console.log(`ANVIL_FORK_BLOCK_PINNED block=${forkBlockNumber}`);
  } else {
    console.log("ANVIL_FORK_BLOCK_PINNED none (first initialization)");
  }
  anvil = spawn("anvil", args, { stdio: ["ignore", "inherit", "inherit"] });
  anvil.on("exit", (code, signal) => {
    console.error(`Anvil exited (code=${code}, signal=${signal})`);
    if (!shuttingDown) process.exit(1);
  });
}

async function rpc(method, params = []) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`Anvil RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || `RPC error ${data.error.code}`);
  return data.result;
}

async function waitForAnvil() {
  for (let i = 0; i < 90; i++) {
    try {
      const id = await rpc("eth_chainId");
      if (Number.parseInt(id, 16) === CHAIN_ID) {
        // Do not automatically load MANUAL_SNAPSHOT_FILE here. A manual snapshot
        // may be older than STATE_FILE and would rewind the chain on every restart.
        return;
      }
    } catch {}
    await sleep(1000);
  }
  throw new Error("Anvil did not become ready within 90 seconds.");
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "256kb", strict: true }));
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,Idempotency-Key");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const publicLimiter = rateLimit({
  windowMs: 60_000,
  limit: Number(process.env.RPC_RATE_LIMIT_PER_MINUTE || 300),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "RPC rate limit reached; retry shortly." }
});
const adminLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false
});

const PUBLIC_METHODS = new Set([
  "web3_clientVersion", "web3_sha3",
  "net_version",
  "eth_chainId", "eth_blockNumber", "eth_gasPrice", "eth_maxPriorityFeePerGas",
  "eth_feeHistory", "eth_getBalance", "eth_getStorageAt", "eth_getCode",
  "eth_getBlockByHash", "eth_getBlockByNumber",
  "eth_getTransactionCount", "eth_getBlockTransactionCountByHash",
  "eth_getBlockTransactionCountByNumber", "eth_call", "eth_estimateGas",
  "eth_createAccessList", "eth_sendRawTransaction", "eth_getTransactionByHash",
  "eth_getTransactionByBlockHashAndIndex", "eth_getTransactionByBlockNumberAndIndex",
  "eth_getTransactionReceipt", "eth_getLogs"
]);

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function validRpcPayload(body) {
  return body && typeof body === "object" &&
    !Array.isArray(body) &&
    body.jsonrpc === "2.0" &&
    typeof body.method === "string" &&
    Array.isArray(body.params || []);
}

app.get("/", (_req, res) => res.json({
  service: "ProEshop Anvil Virtual Ethereum",
  chainId: CHAIN_ID,
  network: "isolated-ethereum-mainnet-fork",
  usdt: USDT,
  warning: "TEST NETWORK ONLY. Fork balances are not real or transferable USDT.",
  endpoints: { rpc: "/rpc", health: "/health", admin: "/admin/fund-usdt", transfer: "/admin/transfer-usdt", transferStatus: "/admin/transfer-status" }
}));

app.get("/health", async (_req, res) => {
  if (recoveryBlocked) {
    return res.status(503).json({ ok: false, status: "recovery_blocked", error: recoveryError });
  }
  try {
    const [chainId, blockNumber] = await Promise.all([
      rpc("eth_chainId"), rpc("eth_blockNumber")
    ]);
    res.json({
      ok: true,
      chainId: Number.parseInt(chainId, 16),
      blockNumber: Number.parseInt(blockNumber, 16),
      stateFileConfigured: STATE_FILE,
      forkConfigured: Boolean(FORK_URL),
      blockArchive: blockArchive?.getStatus() || { ready: false }
    });
  } catch {
    res.status(503).json({ ok: false, error: "Anvil RPC unavailable" });
  }
});

app.post("/rpc", publicLimiter, async (req, res) => {
  // During blocked recovery, expose only read-only RPC backed by the durable archive
  // and current Anvil state. Never accept transaction submissions until recovery clears.
  const payload = req.body;
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return res.status(400).json(rpcError(null, -32600, "An empty JSON-RPC batch is invalid"));
    }
    if (payload.length > MAX_RPC_BATCH_ITEMS) {
      return res.status(400).json(rpcError(null, -32600,
        `Batch too large; maximum is ${MAX_RPC_BATCH_ITEMS} requests`));
    }
    try {
      const results = await processRpcBatch(payload, handlePublicRpcItem);
      if (results.length === 0) return res.status(204).end();
      return res.json(results);
    } catch (err) {
      console.error("RPC_BATCH_PROCESSING_ERROR:", err.message);
      return res.status(500).json(rpcError(null, -32603, "Batch processing failed"));
    }
  }
  const result = await handlePublicRpcItem(payload);
  res.json(result);
});

async function submitRawTransactionDurably(rawTransaction) {
  return durableMutationQueue.run(async () => {
  const submitAndCheckpoint = async () => {
    const txHash = await rpc("eth_sendRawTransaction", [rawTransaction]);
    // Anvil auto-mines before returning the transaction hash. Do not acknowledge
    // success to the wallet until the block, receipts and matching EVM checkpoint
    // have all been durably written.
    await blockArchive.pollOnce();
    const latestHex = await rpc("eth_blockNumber");
    const latestNumber = Number(BigInt(latestHex));
    const latestBlock = await rpc("eth_getBlockByNumber", [latestHex, false]);
    const archiveStatus = blockArchive.getStatus();
    if (!latestBlock?.hash ||
        archiveStatus.lastArchivedNumber !== latestNumber ||
        archiveStatus.lastArchivedHash?.toLowerCase() !== latestBlock.hash.toLowerCase() ||
        archiveStatus.lastCheckpointNumber !== latestNumber ||
        archiveStatus.lastCheckpointHash?.toLowerCase() !== latestBlock.hash.toLowerCase() ||
        archiveStatus.checkpointPending) {
      throw new Error("TX_SUBMISSION_NOT_DURABLE: transaction may be mined but its matching archive/checkpoint is not yet confirmed; txHash=" + String(txHash));
    }
    return txHash;
  };

  // Serialize submissions so each acknowledged transaction is checkpointed
  // before another transaction is allowed to advance Anvil.
  return submitAndCheckpoint();
  });
}

async function handlePublicRpcItem(item) {
  if (!validRpcPayload(item)) return rpcError(item?.id, -32600, "Invalid JSON-RPC request");
  if (!PUBLIC_METHODS.has(item.method)) {
    return item.id === undefined ? null :
      rpcError(item.id, -32601, "Method is not available through the public RPC gateway");
  }
  if (recoveryBlocked && item.method === "eth_sendRawTransaction") {
    return item.id === undefined ? null :
      rpcError(item.id, -32000, "Fork recovery is blocked; transaction submission is disabled until state and archive are reconciled");
  }
  try {
    let result;
    const feeQuoteMethod = ["eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory"].includes(item.method);
    if (feeQuoteMethod) {
      console.info("RPC_FEE_QUOTE_REQUEST:", JSON.stringify({
        method: item.method,
        params: item.method === "eth_feeHistory" ? item.params : undefined,
        timestamp: new Date().toISOString()
      }));
    }
    if (item.method === "eth_getLogs" && blockArchive) {
      const filter = { ...(item.params?.[0] || {}) };
      const archived = blockArchive.getArchivedRpcResult(item.method, [filter]);
      const archiveEnd = blockArchive.lastArchivedNumber;
      const baseline = blockArchive.baselineNumber;
      const toNumber = value => {
        if (value === undefined || value === null || value === "latest" || value === "pending") return null;
        if (value === "earliest") return 0;
        try { return Number(BigInt(value)); } catch { return null; }
      };
      const liveResults = [];
      const runLiveRange = async (from, to) => {
        if (from !== null && to !== null && to < from) return;
        const range = { ...filter };
        delete range.blockHash;
        if (from !== null) range.fromBlock = "0x" + from.toString(16);
        if (to !== null) range.toBlock = "0x" + to.toString(16);
        const logs = await rpc(item.method, [range]);
        if (Array.isArray(logs)) liveResults.push(...logs);
      };

      if (filter.blockHash) {
        if (!blockArchive.recordsByHash.has(String(filter.blockHash).toLowerCase())) {
          const logs = await rpc(item.method, [filter]);
          if (Array.isArray(logs)) liveResults.push(...logs);
        }
      } else if (archiveEnd !== null && baseline !== null) {
        const requestedFrom = filter.fromBlock === undefined
          ? 0
          : (toNumber(filter.fromBlock) ?? (filter.fromBlock === "latest" ? archiveEnd : archiveEnd + 1));
        const requestedTo = toNumber(filter.toBlock);
        // The archive starts AFTER the baseline. Preserve upstream fork logs
        // before the baseline, use the durable archive for locally mined blocks,
        // and query Anvil only for the unarchived live tail.
        if (requestedFrom <= baseline) {
          await runLiveRange(requestedFrom, Math.min(requestedTo ?? baseline, baseline));
        }
        const archiveFrom = Math.max(requestedFrom, baseline + 1);
        const archiveTo = Math.min(requestedTo ?? archiveEnd, archiveEnd);
        const archivedRange = archiveFrom <= archiveTo
          ? blockArchive.getArchivedRpcResult(item.method, [{
              ...filter,
              fromBlock: "0x" + archiveFrom.toString(16),
              toBlock: "0x" + archiveTo.toString(16)
            }]).result || []
          : [];
        if (!recoveryBlocked && (requestedTo === null || requestedTo > archiveEnd)) {
          await runLiveRange(Math.max(requestedFrom, archiveEnd + 1), requestedTo);
        }
        archived.result = archivedRange;
      } else {
        await runLiveRange(null, null);
      }
      const merged = new Map();
      for (const log of [...(archived.result || []), ...liveResults]) {
        const key = `${String(log.blockHash || "").toLowerCase()}:${String(log.logIndex || "").toLowerCase()}`;
        merged.set(key, log);
      }
      result = [...merged.values()].sort((a, b) =>
        Number(BigInt(a.blockNumber)) - Number(BigInt(b.blockNumber)) ||
        Number(BigInt(a.transactionIndex)) - Number(BigInt(b.transactionIndex)) ||
        Number(BigInt(a.logIndex)) - Number(BigInt(b.logIndex))
      );
    } else {
      const params = [...(item.params || [])];
      if (recoveryBlocked && item.method === "eth_blockNumber") {
        result = blockArchive?.lastArchivedNumber === null || blockArchive?.lastArchivedNumber === undefined
          ? await rpc(item.method, params)
          : "0x" + blockArchive.lastArchivedNumber.toString(16);
      } else {
        // In recovery mode, latest/pending refer to the durable archive head,
        // not the one-block-behind Anvil process. Normal mode keeps live RPC semantics.
        if (recoveryBlocked && item.method === "eth_getBlockByNumber" &&
            (params[0] === "latest" || params[0] === "pending") &&
            blockArchive?.lastArchivedNumber !== null && blockArchive?.lastArchivedNumber !== undefined) {
          params[0] = "0x" + blockArchive.lastArchivedNumber.toString(16);
        }
        if (item.method === "eth_sendRawTransaction") {
          result = await submitRawTransactionDurably(params[0]);
        } else {
          const archived = blockArchive?.getArchivedRpcResult(item.method, params);
          result = archived?.handled ? archived.result : await rpc(item.method, params);
        }
      }
    }
    if (feeQuoteMethod) {
      console.info("RPC_FEE_QUOTE_RESULT:", JSON.stringify({
        method: item.method,
        result: item.method === "eth_feeHistory" ? {
          oldestBlock: result?.oldestBlock,
          baseFeePerGas: result?.baseFeePerGas,
          gasUsedRatio: result?.gasUsedRatio,
          reward: result?.reward
        } : result,
        timestamp: new Date().toISOString()
      }));
    }
    return item.id === undefined ? null : { jsonrpc: "2.0", id: item.id, result };
  } catch (err) {
    return item.id === undefined ? null : rpcError(item.id, -32000, String(err.message || "RPC request failed").slice(0, 300));
  }
}

function requireAdmin(req, res, next) {
  const auth = req.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || token.length !== ADMIN_TOKEN.length ||
      !Buffer.from(token).equals(Buffer.from(ADMIN_TOKEN))) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function inspectSnapshotFile(filePath, format) {
  const result = { file: path.basename(filePath), exists: fs.existsSync(filePath) };
  if (!result.exists) return result;
  try {
    const stat = fs.statSync(filePath);
    const raw = fs.readFileSync(filePath, "utf8");
    result.sizeBytes = stat.size;
    result.modifiedAt = stat.mtime.toISOString();
    result.sha256 = createHash("sha256").update(raw).digest("hex");
    if (format === "rpc-envelope") {
      // Support both the legacy raw-hex dump and the newer versioned JSON envelope.
      // The RPC recovery reader accepts both formats; diagnostics must report them consistently.
      if (/^0x[0-9a-f]+$/i.test(raw.trim())) {
        const state = raw.trim();
        result.formatValid = true;
        result.stateBytes = Math.floor((state.length - 2) / 2);
        result.metadataAvailable = false;
        result.format = "legacy-raw-hex";
      } else {
      const parsed = JSON.parse(raw);
      const state = parsed?.state;
      result.formatValid = typeof state === "string" && /^0x[0-9a-f]+$/i.test(state);
      result.stateBytes = result.formatValid ? Math.floor((state.length - 2) / 2) : null;
      result.savedAt = typeof parsed?.savedAt === "string" ? parsed.savedAt : null;
      result.version = Number.isSafeInteger(parsed?.version) ? parsed.version : null;
      result.blockNumber = typeof parsed?.blockNumber === "string" && /^0x[0-9a-f]+$/i.test(parsed.blockNumber)
        ? Number(BigInt(parsed.blockNumber))
        : Number.isSafeInteger(parsed?.blockNumber) ? parsed.blockNumber : null;
      result.blockHash = typeof parsed?.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(parsed.blockHash)
        ? parsed.blockHash.toLowerCase() : null;
      result.chainId = Number.isSafeInteger(parsed?.chainId) ? parsed.chainId : null;
      result.forkBaseline = Number.isSafeInteger(parsed?.forkBaseline) ? parsed.forkBaseline : null;
      result.metadataAvailable = result.blockNumber !== null && result.blockHash !== null &&
        result.chainId !== null && result.forkBaseline !== null;
      result.format = "versioned-json-envelope";
      }
    } else if (format === "legacy-json") {
      const parsed = JSON.parse(raw);
      const state = parsed?.state;
      result.formatValid = typeof state === "string" && /^0x[0-9a-f]+$/i.test(state);
      result.stateBytes = result.formatValid ? Math.floor((state.length - 2) / 2) : null;
      result.savedAt = typeof parsed?.savedAt === "string" ? parsed.savedAt : null;
      result.blockNumber = typeof parsed?.blockNumber === "string" && /^0x[0-9a-f]+$/i.test(parsed.blockNumber)
        ? Number(BigInt(parsed.blockNumber)) : null;
      result.blockHash = typeof parsed?.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(parsed.blockHash)
        ? parsed.blockHash.toLowerCase() : null;
      result.metadataAvailable = result.blockNumber !== null && result.blockHash !== null;
    } else {
      result.formatValid = null;
      result.metadataAvailable = false;
      result.note = "Opaque Anvil state file; contents intentionally not parsed or returned";
    }
  } catch (err) {
    result.formatValid = false;
    result.readError = String(err.message || "Unreadable snapshot").slice(0, 200);
  }
  return result;
}

app.get("/admin/snapshot-audit", adminLimiter, requireAdmin, async (_req, res) => {
  try {
    const activeHex = await rpc("eth_blockNumber");
    const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
    const archiveStatus = blockArchive?.getStatus?.() || {};
    const snapshots = [
      inspectSnapshotFile(RPC_STATE_FILE, "rpc-envelope"),
      inspectSnapshotFile(MANUAL_SNAPSHOT_FILE, "legacy-json"),
      inspectSnapshotFile(STATE_FILE, "opaque")
    ];
    return res.json({
      ok: true,
      readOnly: true,
      stateFilesModified: false,
      chainId: Number.parseInt(await rpc("eth_chainId"), 16),
      forkBaseline: blockArchive?.baselineNumber ?? null,
      archiveFile: blockArchive?.file ? path.basename(blockArchive.file) : null,
      archiveTip: blockArchive?.lastArchivedNumber ?? null,
      archiveTipHash: blockArchive?.lastArchivedHash ?? null,
      activeBlock: Number(BigInt(activeHex)),
      activeBlockHash: activeBlock?.hash || null,
      recoveryBlocked,
      recoveryError,
      snapshots
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      readOnly: true,
      stateFilesModified: false,
      error: String(err.message || "Snapshot audit failed").slice(0, 500)
    });
  }
});

app.get("/admin/recovery-block-audit", adminLimiter, requireAdmin, async (req, res) => {
  // Read-only inspection of one archived block. This endpoint deliberately
  // does not replay transactions, mutate snapshots, or authorize state replacement.
  try {
    if (!blockArchive) throw new Error("BLOCK_ARCHIVE_UNAVAILABLE");
    const requested = req.query.blockNumber === undefined
      ? blockArchive.lastArchivedNumber
      : Number(req.query.blockNumber);
    if (!Number.isSafeInteger(requested) || requested < 0) {
      return res.status(400).json({ ok: false, readOnly: true, error: "INVALID_BLOCK_NUMBER" });
    }
    const record = blockArchive.recordsByNumber.get(requested);
    if (!record?.block) {
      return res.status(404).json({
        ok: false, readOnly: true, blockNumber: requested,
        error: "ARCHIVED_BLOCK_NOT_FOUND",
        archiveBaseline: blockArchive.baselineNumber,
        archiveTip: blockArchive.lastArchivedNumber
      });
    }

    const block = record.block;
    const receipts = Array.isArray(record.receipts) ? record.receipts : [];
    const receiptByHash = new Map(receipts.map(receipt =>
      [String(receipt?.transactionHash || "").toLowerCase(), receipt]));
    const quantity = value => {
      if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
      try { return Number(BigInt(value)); } catch { return null; }
    };
    const transactionFields = [
      "hash", "type", "chainId", "nonce", "from", "to", "value", "gas",
      "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "input", "data",
      "v", "r", "s", "yParity", "accessList", "blobVersionedHashes",
      "maxFeePerBlobGas", "authorizationList", "blockHash", "blockNumber",
      "transactionIndex"
    ];
    const transactions = (Array.isArray(block.transactions) ? block.transactions : []).map(tx => {
      if (!tx || typeof tx !== "object") return { transactionObjectAvailable: false };
      const projected = {};
      for (const field of transactionFields) {
        if (tx[field] !== undefined) projected[field] = tx[field];
      }
      const signatureFieldsPresent = Boolean(tx.r && tx.s &&
        (tx.v !== undefined || tx.yParity !== undefined));
      const feeFieldsPresent = tx.gasPrice !== undefined ||
        (tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined);
      const hasExecutionFields = tx.gas !== undefined && tx.value !== undefined &&
        (tx.input !== undefined || tx.data !== undefined) && feeFieldsPresent;
      const receipt = receiptByHash.get(String(tx.hash || "").toLowerCase()) || null;
      return {
        ...projected,
        transactionObjectAvailable: true,
        signatureFieldsPresent,
        feeFieldsPresent,
        executionFieldsPresent: hasExecutionFields,
        receiptAvailable: Boolean(receipt),
        receipt: receipt ? {
          transactionHash: receipt.transactionHash || null,
          transactionIndex: receipt.transactionIndex || null,
          blockHash: receipt.blockHash || null,
          blockNumber: receipt.blockNumber || null,
          status: receipt.status || null,
          cumulativeGasUsed: receipt.cumulativeGasUsed || null,
          gasUsed: receipt.gasUsed || null,
          contractAddress: receipt.contractAddress || null,
          logsBloom: receipt.logsBloom || null,
          logs: Array.isArray(receipt.logs) ? receipt.logs : []
        } : null
      };
    });

    const requiredHeaderFields = [
      "number", "hash", "parentHash", "timestamp", "gasLimit", "gasUsed",
      "miner", "transactionsRoot", "receiptsRoot", "stateRoot", "logsBloom",
      "extraData", "mixHash", "nonce"
    ];
    const forkDependentHeaderFields = [
      "baseFeePerGas", "withdrawalsRoot", "blobGasUsed", "excessBlobGas",
      "parentBeaconBlockRoot", "requestsHash"
    ];
    const missingHeaderFields = requiredHeaderFields.filter(field => block[field] === undefined || block[field] === null);
    const activeHex = await rpc("eth_blockNumber");
    const activeNumber = Number(BigInt(activeHex));
    const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
    const activeIsParent = activeNumber === requested - 1 &&
      String(activeBlock?.hash || "").toLowerCase() === String(block.parentHash || "").toLowerCase();

    return res.json({
      ok: true,
      readOnly: true,
      stateFilesModified: false,
      chainId: CHAIN_ID,
      forkBaseline: blockArchive.baselineNumber,
      archiveTip: blockArchive.lastArchivedNumber,
      archiveTipHash: blockArchive.lastArchivedHash,
      blockNumber: requested,
      blockHash: block.hash || null,
      parentHash: block.parentHash || null,
      blockHeader: block,
      headerCompleteness: {
        requiredFields: requiredHeaderFields,
        missingRequiredFields: missingHeaderFields,
        forkDependentFields: Object.fromEntries(forkDependentHeaderFields.map(field =>
          [field, block[field] === undefined ? null : block[field]])),
        requiredFieldsComplete: missingHeaderFields.length === 0
      },
      transactionCount: transactions.length,
      receiptCount: receipts.length,
      transactions,
      receiptCountMatchesTransactionCount: receipts.length === transactions.length,
      activeBlock: activeNumber,
      activeBlockHash: activeBlock?.hash || null,
      activeIsArchivedBlockParent: activeIsParent,
      signatureValidation: "fields_present_only_not_cryptographically_verified",
      replayAuthorized: false,
      stateReplacementAuthorized: false,
      stateMutationCoverage: "not_recorded",
      warning: "Read-only structural inspection only. Complete-looking transaction fields and receipts do not prove signature validity, deterministic block reproduction, or complete EVM state. Never replay or replace state based on this report alone."
    });
  } catch (err) {
    return res.status(500).json({
      ok: false, readOnly: true, stateFilesModified: false,
      error: String(err.message || "Recovery block audit failed").slice(0, 500)
    });
  }
});

app.get("/admin/recovery-audit", adminLimiter, requireAdmin, async (_req, res) => {
  try {
    const report = auditArchiveForRecovery({ archive: blockArchive, expectedChainId: 1, configuredChainId: CHAIN_ID });
    const activeHex = await rpc("eth_blockNumber");
    const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
    return res.json({
      ...report,
      recoveryBlocked,
      recoveryError,
      activeBlock: Number(BigInt(activeHex)),
      activeBlockHash: activeBlock?.hash || null,
      readOnly: true,
      stateFilesModified: false
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      readOnly: true,
      error: String(err.message || "Recovery audit failed").slice(0, 500)
    });
  }
});

function parseUsdtAmount(value) {
  if (typeof value !== "string" && typeof value !== "number") throw new Error("amount must be a decimal USDT string");
  const s = String(value);
  if (!/^(0|[1-9]\d{0,14})(\.\d{1,6})?$/.test(s)) throw new Error("amount must be non-negative USDT with at most 6 decimals");
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole) * 10n ** 6n + BigInt((frac + "000000").slice(0, 6));
}
const coder = AbiCoder.defaultAbiCoder();
function mappingSlot(address, slotIndex) {
  const encoded = coder.encode(["address", "uint256"], [address, BigInt(slotIndex)]);
  return keccak256(encoded);
}
function hexWord(n) {
  return zeroPadValue(toBeHex(n), 32);
}
async function tokenBalanceRaw(address) {
  const data = "0x70a08231" + address.slice(2).toLowerCase().padStart(64, "0");
  return BigInt(await rpc("eth_call", [{ to: USDT, data }, "latest"]));
}

app.post("/admin/transfer-usdt", adminLimiter, requireAdmin, requireRecoveryReady, async (req, res) => {
  let releaseMutation = null;
  let impersonating = false;
  let from = "";
  let to = "";
  let amountRaw = 0n;
  let txHash = null;
  let idempotencyHash = null;
  let fingerprint = null;
  let submissionStarted = false;
  let auditRecord = null;
  let transferLockHeld = false;

  try {
    releaseMutation = await durableMutationQueue.acquire();
    const { fromAddress, toAddress, amount, chainId, requestId } = req.body || {};
    const idempotencyKey = String(req.get("Idempotency-Key") || requestId || "").trim();
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
      throw httpError(400, "IDEMPOTENCY_KEY_REQUIRED",
        "Provide an Idempotency-Key header or requestId (8–128 characters). Reuse the same key only when retrying the same operation.");
    }
    if (CHAIN_ID !== 1 || Number(chainId) !== 1) {
      throw httpError(409, "CHAIN_ID_MISMATCH",
        "This endpoint only permits test transfers on a fork configured with Chain ID 1. No transaction was submitted.",
        { configuredChainId: CHAIN_ID, requestedChainId: chainId ?? null });
    }
    if (!isAddress(fromAddress)) {
      throw httpError(400, "INVALID_SENDER_ADDRESS", "fromAddress is not a valid Ethereum address.");
    }
    if (!isAddress(toAddress)) {
      throw httpError(400, "INVALID_RECIPIENT_ADDRESS", "toAddress is not a valid Ethereum address.");
    }
    from = fromAddress.toLowerCase();
    to = toAddress.toLowerCase();
    if (from === to) {
      throw httpError(400, "SENDER_EQUALS_RECIPIENT", "Sender and recipient must be different addresses.");
    }
    try { amountRaw = amountRawGuard(amount); }
    catch (err) { throw httpError(400, "INVALID_AMOUNT", err.message); }
    if (amountRaw <= 0n) {
      throw httpError(400, "INVALID_AMOUNT", "Transfer amount must be greater than zero.");
    }

    fingerprint = createHash("sha256").update(JSON.stringify({
      chainId: 1, from, to, amountRaw: amountRaw.toString(), token: USDT.toLowerCase()
    })).digest("hex");
    idempotencyHash = hashIdempotencyKey(idempotencyKey);
    const previous = transferRecords.get(idempotencyHash);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw httpError(409, "IDEMPOTENCY_KEY_REUSED",
          "This idempotency key is already associated with a different transfer. Use a new key for a new operation.");
      }
      if (previous.status === "confirmed" && previous.response) {
        return res.status(200).json({ ...previous.response, replayed: true });
      }
      throw httpError(409, "TRANSFER_ALREADY_PROCESSED_OR_UNCERTAIN",
        "This request key has already been processed or has an uncertain outcome. No second transfer was submitted. Check the saved txHash/audit record before taking action.",
        { operationStatus: previous.status, txHash: previous.txHash || null, updatedAt: previous.updatedAt || null });
    }
    if (transferInProgress) {
      throw httpError(409, "TRANSFER_BUSY", "Another USDT transfer is currently being processed. Wait for its result before starting another operation.");
    }
    transferInProgress = true;
    transferLockHeld = true;

    let balanceBefore;
    try { balanceBefore = await tokenBalanceRaw(from); }
    catch (err) { throw httpError(503, "TOKEN_BALANCE_CHECK_FAILED", "Could not read the sender's virtual USDT balance from Anvil.", { cause: err.message }); }
    if (balanceBefore < amountRaw) {
      throw httpError(400, "INSUFFICIENT_VIRTUAL_USDT",
        "The sender does not have enough virtual USDT on this Anvil fork.",
        { availableRaw: balanceBefore.toString(), requiredRaw: amountRaw.toString(), decimals: USDT_DECIMALS });
    }

    let recipientBalanceBefore;
    try { recipientBalanceBefore = await tokenBalanceRaw(to); }
    catch (err) { throw httpError(503, "RECIPIENT_BALANCE_CHECK_FAILED", "Could not read the recipient's virtual USDT balance from Anvil.", { cause: err.message }); }

    const nativeBefore = BigInt(await rpc("eth_getBalance", [from, "latest"]));
    if (nativeBefore < 10n ** 16n) {
      await rpc("anvil_setBalance", [from, hexWord(5n * 10n ** 18n)]);
    }

    // Persist intent before any transaction submission. This also prevents a retry
    // after a process crash from blindly submitting the same operation twice.
    auditRecord = {
      idempotencyHash, fingerprint, status: "prepared", from, to,
      token: USDT, amountRaw: amountRaw.toString(), chainId: 1,
      balanceBeforeRaw: balanceBefore.toString(), recipientBalanceBeforeRaw: recipientBalanceBefore.toString(),
      txHash: null, response: null
    };
    appendTransferAudit(auditRecord);

    const data = "0xa9059cbb" + to.slice(2).padStart(64, "0") + amountRaw.toString(16).padStart(64, "0");
    await rpc("anvil_impersonateAccount", [from]);
    impersonating = true;
    const gasPrice = await rpc("eth_gasPrice", []);
    auditRecord = { ...auditRecord, status: "submitting" };
    appendTransferAudit(auditRecord);
    submissionStarted = true;

    try {
      txHash = await rpc("eth_sendTransaction", [{
        from, to: USDT, data, value: "0x0", gas: "0x186a0", gasPrice
      }]);
    } catch (err) {
      auditRecord = { ...auditRecord, status: "outcome_unknown", errorCode: "SEND_RESULT_UNKNOWN", error: err.message };
      appendTransferAudit(auditRecord);
      throw httpError(503, "SEND_RESULT_UNKNOWN",
        "Anvil did not return a definite response to transaction submission. The outcome is unknown; do not retry with a new key until you inspect the audit log and chain state.",
        { cause: err.message });
    }
    if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      auditRecord = { ...auditRecord, status: "outcome_unknown", errorCode: "INVALID_TX_HASH" };
      appendTransferAudit(auditRecord);
      throw httpError(502, "INVALID_TX_HASH", "Anvil returned an invalid transaction hash; submission outcome requires manual review.");
    }
    auditRecord = { ...auditRecord, status: "submitted", txHash };
    appendTransferAudit(auditRecord);

    let receipt = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      receipt = await rpc("eth_getTransactionReceipt", [txHash]);
      if (receipt) break;
      await sleep(500);
    }
    if (!receipt) {
      // Mine once as a recovery measure, then poll again. This is not considered
      // proof of success; the receipt and Transfer event still must be verified.
      try { await rpc("anvil_mine", ["0x1"]); }
      catch (err) { console.warn("TRANSFER_RECOVERY_MINE_FAILED:", err.message); }
      for (let attempt = 0; attempt < 20; attempt++) {
        receipt = await rpc("eth_getTransactionReceipt", [txHash]);
        if (receipt) break;
        await sleep(500);
      }
    }
    if (!receipt) {
      auditRecord = { ...auditRecord, status: "receipt_pending", txHash, errorCode: "RECEIPT_UNAVAILABLE" };
      appendTransferAudit(auditRecord);
      throw httpError(504, "RECEIPT_UNAVAILABLE",
        "Transaction hash was created, but Anvil did not return a receipt after polling and one mining attempt. The transfer is unconfirmed; do not submit it again.",
        { txHash });
    }
    if (String(receipt.status).toLowerCase() !== "0x1") {
      auditRecord = { ...auditRecord, status: "reverted", txHash, blockNumber: receipt.blockNumber || null, receiptStatus: receipt.status || null };
      appendTransferAudit(auditRecord);
      throw httpError(422, "TRANSACTION_REVERTED", "The transaction was mined but reverted. No successful USDT transfer was verified.",
        { txHash, blockNumber: receipt.blockNumber || null, receiptStatus: receipt.status || null });
    }

    const tx = await rpc("eth_getTransactionByHash", [txHash]);
    if (!tx) {
      auditRecord = { ...auditRecord, status: "receipt_inconsistent", txHash, blockNumber: receipt.blockNumber || null };
      appendTransferAudit(auditRecord);
      throw httpError(502, "TRANSACTION_LOOKUP_INCONSISTENT", "A successful receipt was returned, but the transaction lookup returned null. Result requires review.", { txHash });
    }
    if (String(tx.from || "").toLowerCase() !== from || String(tx.to || "").toLowerCase() !== USDT.toLowerCase() ||
        String(receipt.transactionHash || "").toLowerCase() !== txHash.toLowerCase()) {
      auditRecord = { ...auditRecord, status: "receipt_mismatch", txHash, blockNumber: receipt.blockNumber || null };
      appendTransferAudit(auditRecord);
      throw httpError(502, "RECEIPT_TRANSACTION_MISMATCH", "Receipt transaction details do not match the requested sender and USDT contract.", { txHash });
    }
    const block = await rpc("eth_getBlockByHash", [receipt.blockHash, false]);
    const blockContainsTransaction = Array.isArray(block?.transactions) && block.transactions.some(item =>
      String(typeof item === "string" ? item : item?.hash || "").toLowerCase() === txHash.toLowerCase());
    if (!block || String(block.hash || "").toLowerCase() !== String(receipt.blockHash || "").toLowerCase() ||
        String(tx.blockHash || "").toLowerCase() !== String(receipt.blockHash || "").toLowerCase() ||
        String(tx.blockNumber || "").toLowerCase() !== String(receipt.blockNumber || "").toLowerCase() ||
        !blockContainsTransaction) {
      auditRecord = { ...auditRecord, status: "block_verification_failed", txHash, blockNumber: receipt.blockNumber || null };
      appendTransferAudit(auditRecord);
      throw httpError(502, "BLOCK_VERIFICATION_FAILED", "The receipt's block could not be independently verified.", { txHash, blockNumber: receipt.blockNumber || null });
    }

    // The custom admin transfer route must obey the same durability barrier
    // as wallet eth_sendRawTransaction before reporting a confirmed transfer.
    await blockArchive.pollOnce();
    const durableHeadHex = await rpc("eth_blockNumber");
    const durableHeadNumber = Number(BigInt(durableHeadHex));
    const durableHead = await rpc("eth_getBlockByNumber", [durableHeadHex, false]);
    const durableArchive = blockArchive.getStatus();
    if (!durableHead?.hash ||
        durableArchive.lastArchivedNumber !== durableHeadNumber ||
        durableArchive.lastArchivedHash?.toLowerCase() !== durableHead.hash.toLowerCase() ||
        durableArchive.lastCheckpointNumber !== durableHeadNumber ||
        durableArchive.lastCheckpointHash?.toLowerCase() !== durableHead.hash.toLowerCase() ||
        durableArchive.checkpointPending) {
      auditRecord = { ...auditRecord, status: "checkpoint_pending", txHash, blockNumber: receipt.blockNumber || null };
      appendTransferAudit(auditRecord);
      throw httpError(503, "TRANSFER_NOT_DURABLE",
        "The transfer was mined and verified, but its matching archive/checkpoint is not yet durable. Do not submit a second transfer; inspect this transaction hash.",
        { txHash });
    }

    const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
    const expectedFromTopic = "0x" + from.slice(2).padStart(64, "0");
    const expectedToTopic = "0x" + to.slice(2).padStart(64, "0");
    const validLog = (receipt.logs || []).some(log =>
      String(log.address || "").toLowerCase() === USDT.toLowerCase() &&
      String(log.topics?.[0] || "").toLowerCase() === transferTopic &&
      String(log.topics?.[1] || "").toLowerCase() === expectedFromTopic &&
      String(log.topics?.[2] || "").toLowerCase() === expectedToTopic &&
      BigInt(log.data || "0x0") === amountRaw
    );
    if (!validLog) {
      auditRecord = { ...auditRecord, status: "transfer_event_missing", txHash, blockNumber: receipt.blockNumber || null };
      appendTransferAudit(auditRecord);
      throw httpError(422, "USDT_TRANSFER_EVENT_MISSING", "Receipt did not contain the exact USDT Transfer event for the requested sender, recipient and amount.", { txHash, blockNumber: receipt.blockNumber || null });
    }

    const [balanceAfter, recipientBalanceAfter] = await Promise.all([tokenBalanceRaw(from), tokenBalanceRaw(to)]);
    if (balanceAfter !== balanceBefore - amountRaw || recipientBalanceAfter !== recipientBalanceBefore + amountRaw) {
      auditRecord = { ...auditRecord, status: "balance_verification_failed", txHash, blockNumber: receipt.blockNumber || null,
        balanceAfterRaw: balanceAfter.toString(), recipientBalanceAfterRaw: recipientBalanceAfter.toString() };
      appendTransferAudit(auditRecord);
      throw httpError(502, "POST_TRANSFER_BALANCE_MISMATCH", "The Transfer event was found, but the final token balances do not match the expected exact debit and credit. Manual review is required.", { txHash });
    }

    const responseBody = {
      ok: true,
      status: "confirmed",
      network: "ProEshop MainNet Lab Anvil fork only",
      chainId: CHAIN_ID,
      fromAddress: from,
      toAddress: to,
      token: USDT,
      decimals: USDT_DECIMALS,
      amount: `${(amountRaw / 1000000n).toString()}.${(amountRaw % 1000000n).toString().padStart(6, "0")}`,
      txHash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed || null,
      auditLog: path.basename(TRANSFER_LOG_FILE),
      warning: "Test-only transfer on an isolated fork. No real USDT was sent on Ethereum Mainnet."
    };
    auditRecord = { ...auditRecord, status: "confirmed", txHash, blockNumber: receipt.blockNumber,
      receiptStatus: receipt.status, gasUsed: receipt.gasUsed || null, response: responseBody,
      balanceAfterRaw: balanceAfter.toString(), recipientBalanceAfterRaw: recipientBalanceAfter.toString() };
    try {
      appendTransferAudit(auditRecord);
    } catch (err) {
      console.error("TRANSFER_CONFIRMED_AUDIT_WRITE_FAILED:", { txHash, message: err.message });
      return res.status(500).json({ error: { code: "TRANSFER_CONFIRMED_AUDIT_WRITE_FAILED", message: "The transfer was verified on the Anvil fork, but the final audit record could not be written. Do not retry this transfer.", txHash } });
    }
    return res.status(200).json(responseBody);
  } catch (err) {
    const status = Number.isInteger(err.httpStatus) ? err.httpStatus : (submissionStarted ? 503 : 500);
    const code = err.code || (submissionStarted ? "TRANSFER_OUTCOME_REQUIRES_REVIEW" : "TRANSFER_INTERNAL_ERROR");
    if (auditRecord && idempotencyHash && !["confirmed", "reverted", "receipt_pending", "outcome_unknown", "receipt_inconsistent", "receipt_mismatch", "block_verification_failed", "transfer_event_missing", "balance_verification_failed"].includes(auditRecord.status)) {
      try {
        appendTransferAudit({ ...auditRecord, status: submissionStarted ? "outcome_unknown" : "failed_before_submission",
          errorCode: code, error: String(err.message || "Transfer failed").slice(0, 300), txHash: txHash || auditRecord.txHash || null });
      } catch (auditErr) {
        console.error("TRANSFER_AUDIT_WRITE_FAILED:", auditErr.message);
      }
    }
    console.error("USDT_TRANSFER_ERROR:", { code, status, txHash, message: String(err.message || "Transfer failed") });
    return res.status(status).json({ error: { code, message: String(err.message || "Transfer failed").slice(0, 500), ...(err.details || {}), ...(txHash ? { txHash } : {}) } });
  } finally {
    if (transferLockHeld) transferInProgress = false;
    if (impersonating && from) {
      try { await rpc("anvil_stopImpersonatingAccount", [from]); }
      catch (err) { console.error("IMPERSONATION_CLEANUP_FAILED:", { address: from, message: err.message }); }
    }
    releaseMutation?.();
  }
});

app.get("/admin/transfer-status", adminLimiter, requireAdmin, (req, res) => {
  const idempotencyKey = String(req.get("Idempotency-Key") || req.query.requestId || "").trim();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
    return res.status(400).json({ error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: "Provide the original Idempotency-Key header or requestId query parameter (8–128 characters)." } });
  }
  const record = transferRecords.get(hashIdempotencyKey(idempotencyKey));
  if (!record) return res.status(404).json({ error: { code: "TRANSFER_NOT_FOUND", message: "No transfer audit record exists for this request key." } });
  return res.json({
    ok: true,
    status: record.status,
    txHash: record.txHash || null,
    blockNumber: record.blockNumber || null,
    fromAddress: record.from || null,
    toAddress: record.to || null,
    token: record.token || USDT,
    amountRaw: record.amountRaw || null,
    chainId: record.chainId || CHAIN_ID,
    errorCode: record.errorCode || null,
    updatedAt: record.updatedAt || null,
    response: record.status === "confirmed" ? record.response : undefined,
    warning: "This endpoint reports the saved Anvil-fork audit record; it does not represent Ethereum Mainnet settlement."
  });
});

app.post("/admin/fund-usdt", adminLimiter, requireAdmin, requireRecoveryReady, async (req, res) => {
  let releaseMutation = null;
  try {
    releaseMutation = await durableMutationQueue.acquire();
    const { address, amount, gasEth = "5" } = req.body || {};
    if (!isAddress(address)) return res.status(400).json({ error: "Invalid Ethereum address" });
    const target = amountRawGuard(amount);
    const gas = Number(gasEth);
    if (!Number.isFinite(gas) || gas < 0 || gas > 10000) {
      return res.status(400).json({ error: "gasEth must be between 0 and 10000" });
    }

    const before = await tokenBalanceRaw(address);
    if (before !== target) {
      let funded = false;
      // Probe likely mapping slots. Each failed candidate is restored immediately.
      // This allows the exact, verified USDT contract on the fork to be tested
      // without deploying a substitute token. It never writes to Ethereum Mainnet.
      for (let slotIndex = 0; slotIndex <= 40; slotIndex++) {
        const slot = mappingSlot(address, slotIndex);
        const previous = await rpc("eth_getStorageAt", [USDT, slot, "latest"]);
        await rpc("anvil_setStorageAt", [USDT, slot, hexWord(target)]);
        const observed = await tokenBalanceRaw(address);
        if (observed === target) {
          funded = true;
          break;
        }
        await rpc("anvil_setStorageAt", [USDT, slot, previous]);
      }
      if (!funded) {
        return res.status(500).json({
          error: "Could not locate USDT balance mapping in storage slots 0-40; no unverified balance change was retained.",
          hint: "Check the fork block and verified USDT contract storage layout."
        });
      }
    }

    const gasWei = BigInt(Math.floor(gas * 1e6)) * 10n ** 12n;
    await rpc("anvil_setBalance", [address, hexWord(gasWei)]);
    const after = await tokenBalanceRaw(address);
    if (after !== target) return res.status(500).json({ error: "Post-funding balance verification failed" });

    // anvil_setStorageAt and anvil_setBalance mutate EVM state without mining
    // a block. Persist that state explicitly before reporting funding success.
    const checkpoint = await blockArchive.checkpointCurrentHead();

    res.json({
      ok: true,
      network: "ProEshop Anvil fork only",
      chainId: CHAIN_ID,
      address,
      token: USDT,
      decimals: USDT_DECIMALS,
      balanceRaw: after.toString(),
      balanceUSDT: (Number(after) / 1e6).toFixed(6),
      gasETH: gas,
      checkpoint,
      warning: "This is a local fork balance, not real USDT and cannot be transferred on Ethereum Mainnet."
    });
  } catch (err) {
    res.status(400).json({ error: String(err.message || "Funding failed").slice(0, 500) });
  } finally {
    releaseMutation?.();
  }
});

function amountRawGuard(value) {
  try { return parseUsdtAmount(value); }
  catch (e) { throw new Error(e.message); }
}

app.post("/admin/snapshot", adminLimiter, requireAdmin, requireRecoveryReady, async (_req, res) => {
  let releaseMutation = null;
  try {
    releaseMutation = await durableMutationQueue.acquire();
    const latestHex = await rpc("eth_blockNumber");
    const latestNumber = Number(BigInt(latestHex));
    const latestBlock = await rpc("eth_getBlockByNumber", [latestHex, false]);
    const archiveStatus = blockArchive?.getStatus?.() || {};
    if (!latestBlock?.hash || archiveStatus.lastArchivedNumber !== latestNumber ||
        archiveStatus.lastArchivedHash?.toLowerCase() !== latestBlock.hash.toLowerCase()) {
      throw new Error("SNAPSHOT_ARCHIVE_MISMATCH: wait until the archive catches up with the active Anvil head");
    }
    const state = await rpc("anvil_dumpState", [true]);
    const verifyHex = await rpc("eth_blockNumber");
    const verifyBlock = await rpc("eth_getBlockByNumber", [verifyHex, false]);
    if (Number(BigInt(verifyHex)) !== latestNumber ||
        verifyBlock?.hash?.toLowerCase() !== latestBlock.hash.toLowerCase()) {
      throw new Error("SNAPSHOT_HEAD_CHANGED: Anvil advanced during snapshot capture; retry after archive catch-up");
    }
    const metadata = { blockNumber: latestNumber, blockHash: latestBlock.hash, chainId: CHAIN_ID, forkBaseline: blockArchive.baselineNumber };
    await persistAnvilRpcState(RPC_STATE_FILE, state, metadata);
    await persistAnvilRpcState(MANUAL_SNAPSHOT_FILE, state, metadata);
    res.json({ ok: true, snapshots: [path.basename(RPC_STATE_FILE), path.basename(MANUAL_SNAPSHOT_FILE)], ...metadata });
  } catch (err) {
    res.status(409).json({ error: String(err.message || err) });
  } finally {
    releaseMutation?.();
  }
});

let server;
async function main() {
  // The service must stay reachable for diagnostics even when persisted state
  // is inconsistent. Do not truncate, rewrite, replay, or reset the archive.
  // First start Anvil at the archive's original upstream baseline, then expose
  // the RPC gateway so operators can inspect recovery data without data loss.
  blockArchive = new BlockArchive({
    dataDir: DATA_DIR,
    rpc,
    pollMs: Number(process.env.BLOCK_ARCHIVE_POLL_MS || 1000),
    onCheckpoint: async ({ number, hash }) => {
      const latestHex = await rpc("eth_blockNumber");
      const latestNumber = Number(BigInt(latestHex));
      const latestBlock = await rpc("eth_getBlockByNumber", [latestHex, false]);
      if (latestNumber !== number || latestBlock?.hash?.toLowerCase() !== String(hash).toLowerCase()) {
        throw new Error("CHECKPOINT_HEAD_MISMATCH: active Anvil head differs from archived tip");
      }
      const state = await rpc("anvil_dumpState", [true]);
      const verifyHex = await rpc("eth_blockNumber");
      const verifyBlock = await rpc("eth_getBlockByNumber", [verifyHex, false]);
      if (Number(BigInt(verifyHex)) !== number || verifyBlock?.hash?.toLowerCase() !== String(hash).toLowerCase()) {
        throw new Error("CHECKPOINT_HEAD_CHANGED: Anvil advanced during state capture; checkpoint not written");
      }
      const metadata = { blockNumber: number, blockHash: hash, chainId: CHAIN_ID, forkBaseline: blockArchive.baselineNumber };
      await persistAnvilRpcState(RPC_STATE_FILE, state, metadata);
      await persistAnvilRpcState(MANUAL_SNAPSHOT_FILE, state, metadata);
      console.log("ANVIL_CHECKPOINT_PERSISTED block=" + number + " hash=" + hash);
    }
  });
  startAnvil(blockArchive.baselineNumber);
  await waitForAnvil();

  const diagnostics = {
    chainId: Number.parseInt(await rpc("eth_chainId"), 16),
    forkBaseline: blockArchive.baselineNumber,
    archiveTip: blockArchive.lastArchivedNumber,
    archiveTipHash: blockArchive.lastArchivedHash,
    stateFileExists: fs.existsSync(STATE_FILE),
    rpcSnapshotExists: fs.existsSync(RPC_STATE_FILE),
    manualSnapshotExists: fs.existsSync(MANUAL_SNAPSHOT_FILE)
  };
  try {
    const state = fs.existsSync(MANUAL_SNAPSHOT_FILE)
      ? JSON.parse(fs.readFileSync(MANUAL_SNAPSHOT_FILE, "utf8"))
      : null;
    diagnostics.manualSnapshotBlock = state?.blockNumber || null;
    diagnostics.manualSnapshotHash = state?.blockHash || null;
  } catch {
    diagnostics.manualSnapshotMetadata = "unreadable";
  }

  try {
    const restored = await restoreAnvilRpcState({
      filePath: RPC_STATE_FILE,
      legacyFilePath: MANUAL_SNAPSHOT_FILE,
      rpc,
      archive: blockArchive
    });
    diagnostics.restore = restored.restored ? "ok" : "clean_initialization";
    diagnostics.restoreSource = restored.source;

    if (restored.restored) {
      // A verified restored snapshot is itself the durable checkpoint for the
      // exact archived head. Re-register it in memory so the first wallet
      // submission after restart does not wait for a new block to checkpoint.
      blockArchive.markCheckpointVerified({
        number: restored.activeNumber,
        hash: restored.activeHash
      });
    } else {
      // No archive and no snapshot is the only valid first-boot condition.
      // Create and fsync the baseline archive record and matching full EVM
      // checkpoint BEFORE exposing the RPC gateway to wallets or explorers.
      if (blockArchive.lastArchivedNumber !== null || blockArchive.baselineNumber !== null) {
        throw new Error("ANVIL_CLEAN_INIT_REFUSED: clean initialization requires an empty archive");
      }
      await blockArchive.pollOnce();
      const status = blockArchive.getStatus();
      if (status.lastArchivedNumber === null ||
          status.lastCheckpointNumber !== status.lastArchivedNumber ||
          status.lastCheckpointHash?.toLowerCase() !== status.lastArchivedHash?.toLowerCase() ||
          status.checkpointPending) {
        throw new Error("ANVIL_CLEAN_INIT_CHECKPOINT_FAILED: baseline archive and EVM snapshot are not durably aligned");
      }
      diagnostics.cleanBaseline = status.baselineNumber;
      diagnostics.cleanBaselineHash = status.lastArchivedHash;
    }
  } catch (err) {
    recoveryBlocked = true;
    recoveryError = String(err.message || err).slice(0, 500);
    diagnostics.restore = "blocked";
    diagnostics.restoreError = recoveryError;
    console.error("ANVIL_RECOVERY_BLOCKED:", recoveryError);
  }

  const activeHex = await rpc("eth_blockNumber");
  const activeNumber = Number(BigInt(activeHex));
  const activeBlock = await rpc("eth_getBlockByNumber", [activeHex, false]);
  diagnostics.activeBlock = activeNumber;
  diagnostics.activeBlockHash = activeBlock?.hash || null;
  console.error("ANVIL_RECOVERY_DIAGNOSTICS:", JSON.stringify(diagnostics));

  // Do not expose the gateway unless either a verified restore or a clean
  // baseline+checkpoint has completed. Recovery-blocked mode remains read-only.
  if (!recoveryBlocked) blockArchive.start();
  server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`RPC gateway listening on ${PORT}; Anvil is private on ${ANVIL_HOST}:${ANVIL_PORT}`);
    console.log(`Chain ID ${CHAIN_ID}; state file ${STATE_FILE}`);
  });
}
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; draining RPC, archiving the final head, and persisting Anvil state...`);

  if (server) {
    await new Promise(resolve => server.close(resolve));
    server = null;
  }
  if (blockArchive) {
    await blockArchive.stop();
    if (!recoveryBlocked) {
      try { await blockArchive.pollOnce(); }
      catch (e) {
        console.error("BLOCK_ARCHIVE_FINAL_FLUSH_FAILED:", e.message);
        process.exitCode = 1;
      }
    }
  }
  try {
    if (recoveryBlocked) throw new Error("RECOVERY_BLOCKED: refusing to archive or persist an unreconciled Anvil state");
    const [state, latestHex] = await Promise.all([rpc("anvil_dumpState", [true]), rpc("eth_blockNumber")]);
    const latestBlock = await rpc("eth_getBlockByNumber", [latestHex, false]);
    if (!latestBlock?.hash) throw new Error("Cannot verify Anvil head before state persistence");
    if (blockArchive) {
      const archiveStatus = blockArchive.getStatus();
      if (archiveStatus.lastArchivedNumber !== Number(BigInt(latestHex)) ||
          archiveStatus.lastArchivedHash?.toLowerCase() !== latestBlock.hash.toLowerCase()) {
        throw new Error("ARCHIVE_HEAD_MISMATCH: refusing to persist a state that does not match the durable archive");
      }
    }
    const metadata = {
      blockNumber: Number(BigInt(latestHex)),
      blockHash: latestBlock.hash,
      chainId: CHAIN_ID,
      forkBaseline: blockArchive?.baselineNumber ?? Number(BigInt(latestHex))
    };
    await persistAnvilRpcState(RPC_STATE_FILE, state, metadata);
    await persistAnvilRpcState(MANUAL_SNAPSHOT_FILE, state, metadata);
    console.log(`ANVIL_STATE_PERSISTED block=${Number(BigInt(latestHex))} hash=${latestBlock.hash} file=${RPC_STATE_FILE}`);
  } catch (e) {
    console.error("ANVIL_STATE_PERSIST_FAILED:", e.message);
    process.exitCode = 1;
  }
  if (anvil && !anvil.killed) {
    await new Promise(resolve => {
      const timeout = setTimeout(() => {
        console.error("ANVIL_SHUTDOWN_TIMEOUT: child did not exit within 15 seconds");
        resolve();
      }, 15000);
      anvil.once("exit", () => { clearTimeout(timeout); resolve(); });
      anvil.kill("SIGTERM");
    });
  }
  process.exit(process.exitCode || 0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

main().catch(err => {
  console.error("Startup failed:", err);
  process.exit(1);
});
