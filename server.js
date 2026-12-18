import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { AbiCoder, Transaction, keccak256, isAddress, toBeHex, zeroPadValue } from "ethers";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { BlockArchive } from "./block-archive.js";
import { processRpcBatch, MAX_RPC_BATCH_ITEMS } from "./rpc-batch.js";
import { persistAnvilRpcState, restoreAnvilRpcState } from "./anvil-state-persistence.js";
import { buildAnvilArgs } from "./anvil-start.js";
import { createRecoveryWriteGuard } from "./recovery-write-guard.js";
import { createWriteGate } from "./write-gate.js";
import { auditArchiveForRecovery } from "./archive-recovery-audit.js";
import { resolveStateGeneration } from "./state-generation.js";

const PORT = Number(process.env.PORT || 3000);
const ANVIL_HOST = process.env.ANVIL_HOST || "127.0.0.1";
const ANVIL_PORT = Number(process.env.ANVIL_PORT || 8545);
const CHAIN_ID = Number(process.env.CHAIN_ID || 1);
const DATA_ROOT = process.env.DATA_DIR || "/data";
const stateGeneration = resolveStateGeneration({
  dataRoot: DATA_ROOT,
  generation: process.env.STATE_GENERATION || "",
  forkBlockNumber: process.env.ANVIL_FORK_BLOCK_NUMBER ?? null
});
const DATA_DIR = stateGeneration.dataDir;
const FORK_BASELINE_BLOCK = stateGeneration.forkBlockNumber;
const STATE_FILE = path.join(DATA_DIR, "anvil-state.json");
const MANUAL_SNAPSHOT_FILE = path.join(DATA_DIR, "manual-anvil-dump.json");
const RPC_STATE_FILE = path.join(DATA_DIR, "anvil-rpc-state.hex");
const RECOVERY_CANDIDATE_FILE = process.env.ANVIL_RECOVERY_CANDIDATE_FILE || null;
const ALLOW_ARCHIVE_TIP_CANDIDATE = process.env.ANVIL_RECOVERY_ALLOW_TIP_CANDIDATE === "true";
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
console.log("ANVIL_STATE_GENERATION:", JSON.stringify({
  generation: stateGeneration.generation || "legacy",
  dataDir: DATA_DIR,
  configuredForkBaseline: FORK_BASELINE_BLOCK,
  chainId: CHAIN_ID
}));
// Ensure the persistent audit file exists on every startup without truncating it.
// Keep existing records intact; use restrictive permissions for transfer metadata.
const auditFd = fs.openSync(TRANSFER_LOG_FILE, "a", 0o600);
fs.closeSync(auditFd);
try { fs.chmodSync(TRANSFER_LOG_FILE, 0o600); }
catch (err) { console.error("TRANSFER_AUDIT_PERMISSION_WARNING:", err.message); }
const transferRecords = new Map();
const IMPERSONATION_AUDIT_FILE = path.join(DATA_DIR, "impersonation-audit.jsonl");
const IMPERSONATION_MAX_TTL_SECONDS = 900;
const IMPERSONATION_MAX_ACTIVE = 10;
const impersonationSessions = new Map();
const impersonationAuditFd = fs.openSync(IMPERSONATION_AUDIT_FILE, "a", 0o600);
fs.closeSync(impersonationAuditFd);
try { fs.chmodSync(IMPERSONATION_AUDIT_FILE, 0o600); }
catch (err) { console.error("IMPERSONATION_AUDIT_PERMISSION_WARNING:", err.message); }

function appendImpersonationAudit(record) {
  const saved = { ...record, timestamp: new Date().toISOString() };
  fs.appendFileSync(IMPERSONATION_AUDIT_FILE, JSON.stringify(saved) + "\n", { mode: 0o600 });
}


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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const requireRecoveryReady = createRecoveryWriteGuard(() => ({ blocked: recoveryBlocked, error: recoveryError }));
const writeGate = createWriteGate();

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
    // Full Anvil state dumps can be hundreds of MiB. Give the explicitly
    // requested recovery load enough time; keep ordinary RPC calls bounded.
    signal: AbortSignal.timeout(
      method === "anvil_loadState"
        ? Math.max(60000, Number(process.env.ANVIL_LOAD_STATE_TIMEOUT_MS || 600000))
        : 15000
    )
  });
  if (!res.ok) throw new Error(`Anvil RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) {
    const error = new Error(data.error.message || `RPC error ${data.error.code}`);
    error.rpcCode = data.error.code;
    if (Object.prototype.hasOwnProperty.call(data.error, "data")) error.rpcData = data.error.data;
    throw error;
  }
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
  stateGeneration: stateGeneration.generation || "legacy",
  stateDirectory: DATA_DIR,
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
      stateGeneration: stateGeneration.generation || "legacy",
      stateDirectory: DATA_DIR,
      forkBaselineConfigured: FORK_BASELINE_BLOCK,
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
  const isRawTransaction = item.method === "eth_sendRawTransaction";
  let rawTransactionDiagnostic = null;
  let releaseWrite = null;
  try {
    if (isRawTransaction) releaseWrite = await writeGate.acquireWrite();
    let result;
    if (isRawTransaction) {
      rawTransactionDiagnostic = {
        candidateHash: null,
        txType: null,
        chainId: null,
        nonce: null,
        gasLimit: null,
        gasPrice: null,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        from: null,
        to: null,
        inputSelector: null,
        inputBytes: null
      };
      const raw = item.params?.[0];
      if (typeof raw === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(raw)) {
        try {
          rawTransactionDiagnostic.candidateHash = keccak256(raw);
          const parsed = Transaction.from(raw);
          rawTransactionDiagnostic.txType = parsed.type;
          rawTransactionDiagnostic.chainId = parsed.chainId?.toString() || null;
          rawTransactionDiagnostic.nonce = parsed.nonce;
          rawTransactionDiagnostic.gasLimit = parsed.gasLimit?.toString() || null;
          rawTransactionDiagnostic.gasPrice = parsed.gasPrice?.toString() || null;
          rawTransactionDiagnostic.maxFeePerGas = parsed.maxFeePerGas?.toString() || null;
          rawTransactionDiagnostic.maxPriorityFeePerGas = parsed.maxPriorityFeePerGas?.toString() || null;
          rawTransactionDiagnostic.from = parsed.from || null;
          rawTransactionDiagnostic.to = parsed.to || null;
          rawTransactionDiagnostic.inputSelector = parsed.data && parsed.data.length >= 10 ? parsed.data.slice(0, 10) : null;
          rawTransactionDiagnostic.inputBytes = parsed.data ? Math.max(0, (parsed.data.length - 2) / 2) : 0;
        } catch (diagnosticError) {
          rawTransactionDiagnostic.parseError = String(diagnosticError?.message || diagnosticError).slice(0, 200);
        }
      } else {
        rawTransactionDiagnostic.validationError = "raw transaction must be even-length 0x-prefixed hex";
      }
      console.info("RPC_TX_SUBMISSION_RECEIVED:", JSON.stringify({
        requestId: item.id ?? null,
        ...rawTransactionDiagnostic,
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
        const archived = blockArchive?.getArchivedRpcResult(item.method, params);
        result = archived?.handled ? archived.result : await rpc(item.method, params);
      }
    }
    if (isRawTransaction) {
      const validReturnedHash = typeof result === "string" && /^0x[0-9a-f]{64}$/i.test(result);
      console.info("RPC_TX_SUBMISSION_RESULT:", JSON.stringify({
        requestId: item.id ?? null,
        candidateHash: rawTransactionDiagnostic?.candidateHash || null,
        returnedHash: validReturnedHash ? result : null,
        validReturnedHash,
        hashMatchesSignedPayload: validReturnedHash && rawTransactionDiagnostic?.candidateHash
          ? result.toLowerCase() === rawTransactionDiagnostic.candidateHash.toLowerCase()
          : null,
        timestamp: new Date().toISOString()
      }));
    }
    return item.id === undefined ? null : { jsonrpc: "2.0", id: item.id, result };
  } catch (err) {
    if (isRawTransaction) {
      console.error("RPC_TX_SUBMISSION_REJECTED:", JSON.stringify({
        requestId: item.id ?? null,
        candidateHash: rawTransactionDiagnostic?.candidateHash || null,
        upstreamErrorCode: Number.isInteger(err.rpcCode) ? err.rpcCode : null,
        upstreamErrorData: err.rpcData ?? null,
        message: String(err.message || "RPC request failed").slice(0, 500),
        timestamp: new Date().toISOString()
      }));
    }
    if (item.id === undefined) return null;
    const code = Number.isInteger(err.rpcCode) ? err.rpcCode : -32000;
    const response = rpcError(item.id, code, String(err.message || "RPC request failed").slice(0, 300));
    if (err.rpcData !== undefined) response.error.data = err.rpcData;
    return response;
  } finally {
    if (releaseWrite) releaseWrite();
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

function normalizeImpersonationAddress(value) {
  if (!isAddress(value)) throw httpError(400, "INVALID_ADDRESS", "address must be a valid Ethereum address.");
  return value.toLowerCase();
}

async function stopImpersonation(address, reason = "manual") {
  const key = address.toLowerCase();
  const session = impersonationSessions.get(key);
  if (!session) return { stopped: false, reason: "not_active" };
  if (session.timer) clearTimeout(session.timer);
  await rpc("anvil_stopImpersonatingAccount", [session.address]);
  impersonationSessions.delete(key);
  appendImpersonationAudit({
    action: "stopped", address: session.address, startedAt: session.startedAt,
    expiresAt: session.expiresAt, reason
  });
  return { stopped: true, address: session.address, reason };
}

async function expireImpersonation(address) {
  let releaseWrite;
  try {
    releaseWrite = await writeGate.acquireWrite();
    await stopImpersonation(address, "ttl_expired");
  } catch (err) {
    const session = impersonationSessions.get(address.toLowerCase());
    if (session) {
      session.timer = null;
      session.cleanupError = String(err.message || err).slice(0, 300);
    }
    console.error("IMPERSONATION_AUTO_STOP_FAILED:", { address, message: err.message });
    try {
      appendImpersonationAudit({
        action: "auto_stop_failed", address, error: String(err.message || err).slice(0, 300)
      });
    } catch (auditErr) {
      console.error("IMPERSONATION_AUDIT_WRITE_FAILED:", auditErr.message);
    }
  } finally {
    if (releaseWrite) releaseWrite();
  }
}

app.post("/admin/impersonate/start", adminLimiter, requireAdmin, requireRecoveryReady, writeGate.middleware(), async (req, res) => {
  let address;
  let activated = false;
  try {
    address = normalizeImpersonationAddress(req.body?.address);
    const ttlSeconds = req.body?.ttlSeconds === undefined ? 300 : Number(req.body.ttlSeconds);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > IMPERSONATION_MAX_TTL_SECONDS) {
      return res.status(400).json({
        error: { code: "INVALID_TTL", message: "ttlSeconds must be an integer between 30 and 900." }
      });
    }
    const key = address.toLowerCase();
    const existing = impersonationSessions.get(key);
    if (existing) {
      return res.status(409).json({
        error: { code: "ALREADY_IMPERSONATING", message: "This account already has an active impersonation session." },
        address, expiresAt: existing.expiresAt
      });
    }
    if (impersonationSessions.size >= IMPERSONATION_MAX_ACTIVE) {
      return res.status(429).json({
        error: { code: "IMPERSONATION_LIMIT", message: "Maximum number of active impersonation sessions reached." }
      });
    }

    const result = await rpc("anvil_impersonateAccount", [address]);
    activated = result === true;
    if (!activated) {
      return res.status(502).json({
        error: { code: "IMPERSONATION_NOT_CONFIRMED", message: "Anvil did not confirm account impersonation." }
      });
    }
    const startedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const timer = setTimeout(() => { void expireImpersonation(address); }, ttlSeconds * 1000);
    timer.unref?.();
    impersonationSessions.set(key, { address, startedAt, expiresAt, timer, cleanupError: null });
    try {
      appendImpersonationAudit({ action: "started", address, startedAt, expiresAt, ttlSeconds });
    } catch (auditErr) {
      await stopImpersonation(address, "audit_write_failed");
      throw auditErr;
    }
    return res.status(200).json({
      ok: true, active: true, address, chainId: CHAIN_ID, startedAt, expiresAt, ttlSeconds,
      warning: "Impersonation is restricted to this isolated Anvil fork. It does not reveal or create a private key."
    });
  } catch (err) {
    if (activated && address && !impersonationSessions.has(address)) {
      try { await rpc("anvil_stopImpersonatingAccount", [address]); }
      catch (cleanupErr) { console.error("IMPERSONATION_START_CLEANUP_FAILED:", cleanupErr.message); }
    }
    const status = Number.isInteger(err.httpStatus) ? err.httpStatus : 500;
    return res.status(status).json({
      error: { code: err.code || "IMPERSONATION_START_FAILED", message: String(err.message || "Could not start impersonation").slice(0, 300) }
    });
  }
});

app.post("/admin/impersonate/stop", adminLimiter, requireAdmin, requireRecoveryReady, writeGate.middleware(), async (req, res) => {
  try {
    const address = normalizeImpersonationAddress(req.body?.address);
    const result = await stopImpersonation(address, "manual");
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(502).json({
      error: { code: "IMPERSONATION_STOP_FAILED", message: String(err.message || "Could not stop impersonation").slice(0, 300) }
    });
  }
});

app.get("/admin/impersonate/status", adminLimiter, requireAdmin, (_req, res) => {
  const active = [...impersonationSessions.values()].map(session => ({
    address: session.address, startedAt: session.startedAt,
    expiresAt: session.expiresAt, cleanupError: session.cleanupError
  }));
  return res.json({
    ok: true, chainId: CHAIN_ID, activeCount: active.length,
    maxActive: IMPERSONATION_MAX_ACTIVE, maxTtlSeconds: IMPERSONATION_MAX_TTL_SECONDS,
    active
  });
});

app.post("/admin/impersonate/send-transaction", adminLimiter, requireAdmin, requireRecoveryReady, writeGate.middleware(), async (req, res) => {
  try {
    const from = normalizeImpersonationAddress(req.body?.from);
    const to = normalizeImpersonationAddress(req.body?.to);
    const session = impersonationSessions.get(from);
    if (!session || Date.now() >= Date.parse(session.expiresAt)) {
      return res.status(409).json({
        error: { code: "ACCOUNT_NOT_IMPERSONATED", message: "Start or renew an active impersonation session for from before sending a transaction." }
      });
    }
    const valueInput = req.body?.value === undefined ? "0" : String(req.body.value);
    if (!/^(0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)|0|[1-9][0-9]*)$/.test(valueInput)) {
      return res.status(400).json({
        error: { code: "INVALID_VALUE", message: "value must be a non-negative decimal wei string or hex quantity." }
      });
    }
    const value = BigInt(valueInput);
    const data = req.body?.data === undefined ? "0x" : String(req.body.data);
    if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) {
      return res.status(400).json({
        error: { code: "INVALID_DATA", message: "data must be 0x-prefixed even-length hex." }
      });
    }
    const tx = { from, to, value: toBeHex(value), data };
    if (req.body?.gas !== undefined) {
      const gasInput = String(req.body.gas);
      if (!/^(0x[0-9a-fA-F]+|[1-9][0-9]*)$/.test(gasInput)) {
        return res.status(400).json({ error: { code: "INVALID_GAS", message: "gas must be a positive decimal or hex quantity." } });
      }
      const gas = BigInt(gasInput);
      if (gas <= 0n || gas > 30000000n) {
        return res.status(400).json({ error: { code: "INVALID_GAS", message: "gas must be between 1 and 30000000." } });
      }
      tx.gas = toBeHex(gas);
    }

    const txHash = await rpc("eth_sendTransaction", [tx]);
    if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return res.status(502).json({
        error: { code: "INVALID_TX_HASH", message: "Anvil did not return a valid transaction hash; transaction outcome requires review." }
      });
    }
    let receipt = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      receipt = await rpc("eth_getTransactionReceipt", [txHash]);
      if (receipt) break;
      await sleep(250);
    }
    const receiptStatus = receipt?.status ? String(receipt.status).toLowerCase() : null;
    if (receipt && receiptStatus !== "0x1" && receiptStatus !== "0x0") {
      appendImpersonationAudit({
        action: "transaction_receipt_unrecognized", from, to, valueWei: value.toString(), txHash,
        receiptStatus, blockNumber: receipt.blockNumber || null
      });
      return res.status(502).json({
        error: { code: "UNRECOGNIZED_RECEIPT_STATUS", message: "Anvil returned a receipt with an unrecognized status; inspect the transaction in the explorer.", txHash }
      });
    }
    try {
      appendImpersonationAudit({
        action: "transaction_submitted", from, to, valueWei: value.toString(),
        txHash, blockNumber: receipt?.blockNumber || null, receiptStatus
      });
    } catch (auditErr) {
      console.error("IMPERSONATION_TX_AUDIT_WRITE_FAILED:", { txHash, message: auditErr.message });
      return res.status(500).json({
        error: { code: "TRANSACTION_CONFIRMED_AUDIT_WRITE_FAILED", message: "Transaction was submitted, but its audit record could not be saved. Do not resubmit blindly.", txHash }
      });
    }
    const success = Boolean(receipt && receiptStatus === "0x1");
    return res.status(receipt ? (success ? 200 : 422) : 202).json({
      ok: success,
      status: receipt ? (success ? "confirmed" : "reverted") : "pending",
      chainId: CHAIN_ID, from, to, valueWei: value.toString(), txHash,
      blockNumber: receipt?.blockNumber || null, receiptStatus,
      warning: "Transaction executed only on the isolated Anvil fork. It was not signed with the account's private key and is not an Ethereum Mainnet transaction."
    });
  } catch (err) {
    return res.status(500).json({
      error: { code: "IMPERSONATED_TRANSACTION_FAILED", message: String(err.message || "Transaction failed").slice(0, 300) }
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

app.post("/admin/transfer-usdt", adminLimiter, requireAdmin, requireRecoveryReady, writeGate.middleware(), async (req, res) => {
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

app.post("/admin/fund-usdt", adminLimiter, requireAdmin, requireRecoveryReady, writeGate.middleware(), async (req, res) => {
  try {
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
      warning: "This is a local fork balance, not real USDT and cannot be transferred on Ethereum Mainnet."
    });
  } catch (err) {
    res.status(400).json({ error: String(err.message || "Funding failed").slice(0, 500) });
  }
});

function amountRawGuard(value) {
  try { return parseUsdtAmount(value); }
  catch (e) { throw new Error(e.message); }
}

app.post("/admin/snapshot", adminLimiter, requireAdmin, requireRecoveryReady, writeGate.exclusiveMiddleware(), async (_req, res) => {
  let archivePaused = false;
  try {
    console.info("ANVIL_CHECKPOINT_STARTED:", JSON.stringify({ reason: "admin_request", gate: writeGate.getStatus() }));
    // Freeze the archive poller as well as EVM writers. Otherwise its timer can
    // overlap the head verification and produce a misleading checkpoint boundary.
    await blockArchive.pause();
    archivePaused = true;
    await blockArchive.pollOnce();
    const beforeHex = await rpc("eth_blockNumber");
    const beforeBlock = await rpc("eth_getBlockByNumber", [beforeHex, false]);
    if (!beforeBlock?.hash) throw new Error("CHECKPOINT_HEAD_UNVERIFIABLE");
    const archiveStatus = blockArchive.getStatus();
    if (archiveStatus.lastArchivedNumber !== Number(BigInt(beforeHex)) ||
        archiveStatus.lastArchivedHash?.toLowerCase() !== beforeBlock.hash.toLowerCase()) {
      throw new Error("CHECKPOINT_ARCHIVE_HEAD_MISMATCH");
    }
    const state = await rpc("anvil_dumpState", [true]);
    const afterHex = await rpc("eth_blockNumber");
    const afterBlock = await rpc("eth_getBlockByNumber", [afterHex, false]);
    if (afterHex !== beforeHex || String(afterBlock?.hash || "").toLowerCase() !== beforeBlock.hash.toLowerCase()) {
      throw new Error("CHECKPOINT_HEAD_CHANGED_DURING_DUMP");
    }
    const finalArchiveStatus = blockArchive.getStatus();
    if (finalArchiveStatus.lastArchivedNumber !== Number(BigInt(afterHex)) ||
        finalArchiveStatus.lastArchivedHash?.toLowerCase() !== afterBlock.hash.toLowerCase()) {
      throw new Error("CHECKPOINT_ARCHIVE_CHANGED_DURING_DUMP");
    }
    // Write both snapshots only after the EVM head and durable archive are
    // proven identical under the exclusive writer lease and paused poller.
    const tmp = `${MANUAL_SNAPSHOT_FILE}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({
        state, savedAt: new Date().toISOString(), blockNumber: beforeHex, blockHash: beforeBlock.hash
      }, null, 2) + "\n");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, MANUAL_SNAPSHOT_FILE);
    await persistAnvilRpcState(RPC_STATE_FILE, state);
    console.info("ANVIL_CHECKPOINT_COMPLETED:", JSON.stringify({
      blockNumber: Number(BigInt(beforeHex)), blockHash: beforeBlock.hash,
      snapshotHexBytes: Buffer.byteLength(state, "utf8"), archive: blockArchive.getStatus()
    }));
    res.json({ ok: true, snapshot: path.basename(MANUAL_SNAPSHOT_FILE),
      blockNumber: Number(BigInt(beforeHex)), blockHash: beforeBlock.hash });
  } catch (err) {
    console.error("ANVIL_CHECKPOINT_FAILED:", String(err.message || err));
    res.status(500).json({ error: String(err.message || "Snapshot failed") });
  } finally {
    if (archivePaused) blockArchive.resume();
  }
});

/**
 * Re-anchor Anvil's time manager only after the existing persisted state has
 * been restored successfully. This affects timestamps of future mined blocks;
 * it does not rewrite the current canonical head or persisted snapshots.
 */
async function synchronizeAnvilClock() {
  const chainId = Number.parseInt(await rpc("eth_chainId"), 16);
  if (chainId !== 1) throw new Error(`ANVIL_CLOCK_CHAIN_ID_MISMATCH: expected 1, got ${chainId}`);

  const beforeHex = await rpc("eth_blockNumber");
  const before = await rpc("eth_getBlockByNumber", [beforeHex, false]);
  if (!before?.hash || !before?.timestamp) {
    throw new Error("ANVIL_CLOCK_HEAD_UNVERIFIABLE: refusing to adjust time without a canonical head");
  }

  const now = Math.floor(Date.now() / 1000);
  const headTimestamp = Number(BigInt(before.timestamp));
  const driftSeconds = now - headTimestamp;
  const configuredThreshold = Number(process.env.ANVIL_CLOCK_DRIFT_THRESHOLD_SECONDS || 60);
  const threshold = Number.isFinite(configuredThreshold) ? Math.max(60, configuredThreshold) : 60;

  if (driftSeconds <= threshold) {
    console.log("ANVIL_CLOCK_SYNC_SKIPPED:", JSON.stringify({
      reason: driftSeconds < -threshold ? "node_clock_ahead_no_backward_adjustment" : "within_threshold",
      systemTimestamp: now, headTimestamp, driftSeconds
    }));
    return { adjusted: false, driftSeconds };
  }

  const result = await rpc("anvil_setTime", [now]);
  const afterHex = await rpc("eth_blockNumber");
  const after = await rpc("eth_getBlockByNumber", [afterHex, false]);
  if (afterHex !== beforeHex || String(after?.hash || "").toLowerCase() !== before.hash.toLowerCase()) {
    throw new Error("ANVIL_CLOCK_SYNC_CHANGED_CANONICAL_HEAD: existing head changed; writes must remain blocked");
  }

  console.log("ANVIL_CLOCK_SYNC_APPLIED:", JSON.stringify({
    systemTimestamp: now, previousHeadTimestamp: headTimestamp,
    driftSeconds, anvilSetTimeResult: result, canonicalHeadUnchanged: true
  }));
  return { adjusted: true, driftSeconds };
}

let server;
async function main() {
  // The service must stay reachable for diagnostics even when persisted state
  // is inconsistent. Do not truncate, rewrite, replay, or reset the archive.
  // First start Anvil at the archive's original upstream baseline, then expose
  // the RPC gateway so operators can inspect recovery data without data loss.
  blockArchive = new BlockArchive({ dataDir: DATA_DIR, rpc, pollMs: Number(process.env.BLOCK_ARCHIVE_POLL_MS || 1000) });
  // A new isolated generation has no prior archive; pin its first fork to the
  // configured baseline. Existing generations always retain their archived baseline.
  startAnvil(blockArchive.baselineNumber ?? FORK_BASELINE_BLOCK);
  await waitForAnvil();

  const diagnostics = {
    anvilClientVersion: await rpc("web3_clientVersion"),
    chainId: Number.parseInt(await rpc("eth_chainId"), 16),
    stateGeneration: stateGeneration.generation || "legacy",
    stateDirectory: DATA_DIR,
    configuredForkBaseline: FORK_BASELINE_BLOCK,
    forkBaseline: blockArchive.baselineNumber,
    archiveTip: blockArchive.lastArchivedNumber,
    archiveTipHash: blockArchive.lastArchivedHash,
    stateFileExists: fs.existsSync(STATE_FILE),
    rpcSnapshotExists: fs.existsSync(RPC_STATE_FILE),
    manualSnapshotExists: fs.existsSync(MANUAL_SNAPSHOT_FILE),
    recoveryCandidateConfigured: Boolean(RECOVERY_CANDIDATE_FILE),
    recoveryCandidateExists: Boolean(RECOVERY_CANDIDATE_FILE && fs.existsSync(RECOVERY_CANDIDATE_FILE)),
    recoveryCandidateEnabled: ALLOW_ARCHIVE_TIP_CANDIDATE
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
      candidateFilePath: RECOVERY_CANDIDATE_FILE,
      allowArchiveTipCandidate: ALLOW_ARCHIVE_TIP_CANDIDATE,
      rpc,
      archive: blockArchive
    });
    const freshForkWithoutArchive = restored.restored === false &&
      blockArchive.lastArchivedNumber === null;
    const recoverySafe = restored.recoverySafe === true || freshForkWithoutArchive;
    diagnostics.restore = "ok";
    diagnostics.restoreSource = restored.source;
    diagnostics.chainAncestry = restored.chainAncestry || (freshForkWithoutArchive ? "new_fork" : "tip_match");
    diagnostics.stateCompleteness = restored.stateCompleteness ||
      (freshForkWithoutArchive ? "fresh_fork" : "not_proven");
    diagnostics.recoverySafe = recoverySafe;
    if (!recoverySafe) {
      recoveryBlocked = true;
      recoveryError = restored.recoveryReason ||
        "ANVIL_RECOVERY_STATE_COMPLETENESS_UNPROVEN: snapshot/archive alignment does not prove complete EVM state";
      diagnostics.restore = "blocked";
      diagnostics.restoreError = recoveryError;
      console.error("ANVIL_RECOVERY_BLOCKED:", recoveryError);
    } else {
      await synchronizeAnvilClock();
      diagnostics.clockSync = "ok";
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

  // Start the HTTP process regardless of a recoverable archive mismatch.
  // RPC responses remain backed by the existing archive and/or current Anvil
  // state. This lets the explorer and health endpoint operate while recovery
  // is investigated, without claiming the two histories are reconciled.
  if (!recoveryBlocked) blockArchive.start();
  server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`RPC gateway listening on ${PORT}; Anvil is private on ${ANVIL_HOST}:${ANVIL_PORT}`);
    console.log(`Chain ID ${CHAIN_ID}; generation ${stateGeneration.generation || "legacy"}; state directory ${DATA_DIR}; state file ${STATE_FILE}`);
  });
}
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const shutdownStartedAt = Date.now();
  const phase = (name, details = {}) => console.log("ANVIL_SHUTDOWN_PHASE:", JSON.stringify({
    phase: name, elapsedMs: Date.now() - shutdownStartedAt, ...details
  }));
  console.log(`Received ${signal}; draining RPC, archiving the final head, and persisting Anvil state...`);

  if (server) {
    phase("http_drain_started");
    const httpServer = server;
    const closed = new Promise(resolve => httpServer.close(() => resolve()));
    // Node may otherwise wait on idle keep-alive sockets before invoking close's callback.
    // Closing idle sockets is safe; active requests are still allowed to finish.
    httpServer.closeIdleConnections?.();
    await closed;
    server = null;
    phase("http_drain_completed");
  }
  if (blockArchive) {
    phase("archive_stop_started", blockArchive.getStatus());
    await blockArchive.stop();
    phase("archive_stop_completed", blockArchive.getStatus());
    if (!recoveryBlocked) {
      try {
        await blockArchive.pollOnce();
        phase("archive_final_flush_completed", blockArchive.getStatus());
      } catch (e) {
        console.error("BLOCK_ARCHIVE_FINAL_FLUSH_FAILED:", e.message);
        process.exitCode = 1;
      }
    }
  }
  try {
    if (recoveryBlocked) throw new Error("RECOVERY_BLOCKED: refusing to archive or persist an unreconciled Anvil state");
    phase("snapshot_dump_started");
    const state = await rpc("anvil_dumpState", [true]);
    phase("snapshot_dump_completed", { snapshotHexBytes: Buffer.byteLength(state || "", "utf8") });
    const latestHex = await rpc("eth_blockNumber");
    const latestBlock = await rpc("eth_getBlockByNumber", [latestHex, false]);
    if (!latestBlock?.hash) throw new Error("Cannot verify Anvil head before state persistence");
    if (blockArchive) {
      const archiveStatus = blockArchive.getStatus();
      if (archiveStatus.lastArchivedNumber !== Number(BigInt(latestHex)) ||
          archiveStatus.lastArchivedHash?.toLowerCase() !== latestBlock.hash.toLowerCase()) {
        throw new Error("ARCHIVE_HEAD_MISMATCH: refusing to persist a state that does not match the durable archive");
      }
    }
    phase("rpc_snapshot_write_started", { blockNumber: Number(BigInt(latestHex)) });
    await persistAnvilRpcState(RPC_STATE_FILE, state);
    phase("rpc_snapshot_write_completed");
    const manualTmp = `${MANUAL_SNAPSHOT_FILE}.tmp`;
    const manualFd = fs.openSync(manualTmp, "w", 0o600);
    try {
      fs.writeFileSync(manualFd, JSON.stringify({
        state, savedAt: new Date().toISOString(),
        blockNumber: latestHex, blockHash: latestBlock.hash
      }, null, 2) + "\n");
      fs.fsyncSync(manualFd);
    } finally { fs.closeSync(manualFd); }
    fs.renameSync(manualTmp, MANUAL_SNAPSHOT_FILE);
    phase("manual_snapshot_write_completed", { blockNumber: Number(BigInt(latestHex)) });
    console.log(`ANVIL_STATE_PERSISTED block=${Number(BigInt(latestHex))} hash=${latestBlock.hash} file=${RPC_STATE_FILE}`);
  } catch (e) {
    console.error("ANVIL_STATE_PERSIST_FAILED:", e.message);
    phase("persistence_failed", { error: String(e.message || e).slice(0, 300) });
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
