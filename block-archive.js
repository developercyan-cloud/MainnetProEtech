import fs from "node:fs";
import path from "node:path";

/**
 * Append-only archive of locally mined Anvil blocks.
 * This is a recovery/audit copy; it does not replace Blockscout's PostgreSQL
 * database or Anvil's live chain state.
 */
export class BlockArchive {
  constructor({ dataDir, rpc, pollMs = 1000, onCheckpoint = null }) {
    this.file = path.join(dataDir, "anvil-block-archive.jsonl");
    this.metaFile = path.join(dataDir, "anvil-block-archive.meta.json");
    this.rpc = rpc;
    this.pollMs = pollMs;
    this.onCheckpoint = typeof onCheckpoint === "function" ? onCheckpoint : null;
    this.checkpointPending = false;
    this.lastCheckpointNumber = null;
    this.lastCheckpointHash = null;
    this.recordsByNumber = new Map();
    this.recordsByHash = new Map();
    this.transactions = new Map();
    this.receipts = new Map();
    this.lastArchivedNumber = null;
    this.lastArchivedHash = null;
    this.baselineNumber = null;
    this.baselineHash = null;
    this.lastError = null;
    this.running = false;
    this.timer = null;
    this.pollInFlight = null;
    fs.mkdirSync(dataDir, { recursive: true });
    this.loadMetadata();
    this.load();
    // Recover metadata if the process stopped after the baseline JSONL record
    // was fsynced but before the metadata rename completed.
    if (this.baselineNumber === null && this.recordsByNumber.size > 0) {
      const firstArchivedNumber = this.recordsByNumber.keys().next().value;
      const firstRecord = this.recordsByNumber.get(firstArchivedNumber);
      this.baselineNumber = firstArchivedNumber;
      this.baselineHash = firstRecord.block.hash;
      this.saveMetadata();
      console.warn(`BLOCK_ARCHIVE_BASELINE_METADATA_RECOVERED block=${firstArchivedNumber}`);
    }
  }

  loadMetadata() {
    if (!fs.existsSync(this.metaFile)) return;
    try {
      const meta = JSON.parse(fs.readFileSync(this.metaFile, "utf8"));
      if (meta?.version === 1 && Number.isSafeInteger(meta.baselineNumber) &&
          /^0x[0-9a-f]{64}$/i.test(meta.baselineHash || "")) {
        this.baselineNumber = meta.baselineNumber;
        this.baselineHash = meta.baselineHash;
      } else {
        throw new Error("Invalid archive metadata");
      }
    } catch (err) {
      throw new Error(`Block archive metadata is corrupt: ${err.message}`);
    }
  }

  saveMetadata() {
    const tmp = `${this.metaFile}.tmp`;
    const meta = {
      version: 1,
      baselineNumber: this.baselineNumber,
      baselineHash: this.baselineHash,
      savedAt: new Date().toISOString()
    };
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(meta) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.metaFile);
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    const raw = fs.readFileSync(this.file, "utf8");
    // Remove an incomplete final write before accepting future appends. Merely
    // ignoring it would turn it into a corrupt middle line on the next append.
    if (raw.length && !raw.endsWith("\n")) {
      const lastNewline = raw.lastIndexOf("\n");
      const validLength = lastNewline < 0 ? 0 : lastNewline + 1;
      fs.truncateSync(this.file, Buffer.byteLength(raw.slice(0, validLength), "utf8"));
      console.warn("BLOCK_ARCHIVE_INCOMPLETE_TAIL_TRUNCATED");
    }
    const cleanRaw = fs.readFileSync(this.file, "utf8");
    const lines = cleanRaw.split("\n");
    // Ignore a torn final line; never discard earlier complete records.
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        this.indexRecord(record);
      } catch (err) {
        throw new Error(`Block archive is corrupt at line ${i + 1}: ${err.message}`);
      }
    }
  }

  indexRecord(record) {
    const block = record?.block;
    if (!block || !/^0x[0-9a-f]+$/i.test(block.number || "") ||
        !/^0x[0-9a-f]{64}$/i.test(block.hash || "") ||
        !Array.isArray(block.transactions) || !Array.isArray(record.receipts)) {
      throw new Error("Invalid block archive record");
    }
    const number = Number(BigInt(block.number));
    const normalized = { block, receipts: record.receipts };
    this.recordsByNumber.set(number, normalized);
    this.recordsByHash.set(block.hash.toLowerCase(), normalized);
    for (const tx of block.transactions) {
      if (tx && typeof tx === "object" && tx.hash) this.transactions.set(tx.hash.toLowerCase(), tx);
    }
    for (const receipt of record.receipts) {
      if (receipt?.transactionHash) this.receipts.set(receipt.transactionHash.toLowerCase(), receipt);
    }
    if (this.lastArchivedNumber === null || number > this.lastArchivedNumber) {
      this.lastArchivedNumber = number;
      this.lastArchivedHash = block.hash;
    }
  }

  async saveBlock(number) {
    const block = await this.rpc("eth_getBlockByNumber", ["0x" + number.toString(16), true]);
    if (!block || !Array.isArray(block.transactions)) throw new Error(`Block ${number} unavailable or incomplete`);
    const previous = this.recordsByNumber.get(number - 1);
    const expectedParentHash = previous?.block.hash ||
      (number === this.baselineNumber + 1 ? this.baselineHash : null);
    if (expectedParentHash && block.parentHash?.toLowerCase() !== expectedParentHash.toLowerCase()) {
      throw new Error(`BLOCK_PARENT_MISMATCH at block ${number}; refusing to archive a discontinuous chain`);
    }
    const receipts = [];
    for (const tx of block.transactions) {
      const hash = typeof tx === "string" ? tx : tx?.hash;
      if (!hash) throw new Error(`Block ${number} contains a transaction without a hash`);
      const receipt = await this.rpc("eth_getTransactionReceipt", [hash]);
      if (!receipt || receipt.blockHash?.toLowerCase() !== block.hash.toLowerCase() ||
          receipt.blockNumber?.toLowerCase() !== block.number.toLowerCase() ||
          receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()) {
        throw new Error(`Receipt missing or mismatched for transaction ${hash}`);
      }
      receipts.push(receipt);
    }
    if (receipts.length !== block.transactions.length) throw new Error(`Receipt count mismatch at block ${number}`);
    const record = { version: 1, archivedAt: new Date().toISOString(), block, receipts };
    const line = JSON.stringify(record) + "\n";
    const fd = fs.openSync(this.file, "a", 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.indexRecord(record);
  }

  async pollOnce() {
    if (this.pollInFlight) return this.pollInFlight;
    this.pollInFlight = this.pollOnceInternal();
    try { return await this.pollInFlight; }
    finally { this.pollInFlight = null; }
  }

  async pollOnceInternal() {
    const latestHex = await this.rpc("eth_blockNumber");
    const latest = Number(BigInt(latestHex));
    if (this.baselineNumber === null && this.lastArchivedNumber === null) {
      // Persist the fork-head block itself (including its transactions and receipts),
      // not only its hash. This makes the archive independently able to answer
      // lookups for the baseline if Anvil no longer serves that historical block
      // after a restart. Earlier upstream fork history remains provided by the fork RPC.
      const baselineBlock = await this.rpc("eth_getBlockByNumber", [latestHex, false]);
      if (!baselineBlock?.hash) throw new Error(`Cannot read baseline block hash at ${latest}`);
      this.baselineNumber = latest;
      this.baselineHash = baselineBlock.hash;
      await this.saveBlock(latest);
      this.saveMetadata();
      console.log(`BLOCK_ARCHIVE_BASELINE block=${latest} hash=${baselineBlock.hash} persisted=true`);
      if (this.onCheckpoint) {
        this.checkpointPending = true;
        await this.onCheckpoint({ number: latest, hash: baselineBlock.hash });
        this.lastCheckpointNumber = latest;
        this.lastCheckpointHash = baselineBlock.hash;
        this.checkpointPending = false;
      }
      return;
    }
    const cursor = this.lastArchivedNumber ?? this.baselineNumber;
    if (cursor === null) return;
    if (latest >= cursor) {
      const expectedHash = this.lastArchivedNumber !== null ? this.lastArchivedHash : this.baselineHash;
      const activeTip = await this.rpc("eth_getBlockByNumber", ["0x" + cursor.toString(16), false]);
      if (activeTip && activeTip.hash?.toLowerCase() !== expectedHash?.toLowerCase()) {
        throw new Error(`CHAIN_DIVERGENCE at baseline/archive block ${cursor}; refusing to append a different history`);
      }
      // Some Anvil state snapshots preserve EVM state but not every historical
      // block response. The next archived block is still required to link to
      // this exact hash by saveBlock() before it is accepted.
    }
    if (latest < cursor) {
      throw new Error(`ACTIVE_CHAIN_BEHIND_ARCHIVE active=${latest} archived=${cursor}; refusing to overwrite archived history`);
    }
    if (latest > cursor) {
      for (let number = cursor + 1; number <= latest; number++) {
        await this.saveBlock(number);
        console.log(`BLOCK_ARCHIVED number=${number} hash=${this.recordsByNumber.get(number).block.hash}`);
      }
      this.checkpointPending = Boolean(this.onCheckpoint);
    }
    this.lastError = null;
    if (this.onCheckpoint && this.checkpointPending && this.lastArchivedNumber !== null) {
      await this.onCheckpoint({ number: this.lastArchivedNumber, hash: this.lastArchivedHash });
      this.lastCheckpointNumber = this.lastArchivedNumber;
      this.lastCheckpointHash = this.lastArchivedHash;
      this.checkpointPending = false;
    }
  }

  async checkpointCurrentHead() {
    if (!this.onCheckpoint) throw new Error("CHECKPOINT_CALLBACK_UNAVAILABLE");
    const latestHex = await this.rpc("eth_blockNumber");
    const latestNumber = Number(BigInt(latestHex));
    const latestBlock = await this.rpc("eth_getBlockByNumber", [latestHex, false]);
    if (!latestBlock?.hash || latestNumber !== this.lastArchivedNumber ||
        latestBlock.hash.toLowerCase() !== String(this.lastArchivedHash || "").toLowerCase()) {
      throw new Error("CHECKPOINT_ARCHIVE_HEAD_MISMATCH: refusing to snapshot an unarchived or divergent state");
    }
    this.checkpointPending = true;
    await this.onCheckpoint({ number: latestNumber, hash: latestBlock.hash });
    this.lastCheckpointNumber = latestNumber;
    this.lastCheckpointHash = latestBlock.hash;
    this.checkpointPending = false;
    return { number: latestNumber, hash: latestBlock.hash };
  }

  start() {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      try { await this.pollOnce(); }
      catch (err) {
        this.lastError = String(err.message || err);
        console.error("BLOCK_ARCHIVE_ERROR:", this.lastError);
      } finally {
        if (this.running) this.timer = setTimeout(tick, this.pollMs);
      }
    };
    tick();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    return this.pollInFlight || Promise.resolve();
  }

  blockNumberFromTag(tag, fallback) {
    if (tag === undefined || tag === null || tag === "latest" || tag === "pending") return fallback;
    if (tag === "earliest") return 0;
    try { return Number(BigInt(tag)); } catch { return fallback; }
  }

  getArchivedBlockByNumber(tag, fullTransactions = false) {
    const number = this.blockNumberFromTag(tag, null);
    if (number === null) return null;
    const record = this.recordsByNumber.get(number);
    if (!record) return null;
    const block = record.block;
    return {
      ...block,
      transactions: fullTransactions
        ? block.transactions
        : block.transactions.map(tx => typeof tx === "string" ? tx : tx.hash)
    };
  }

  getArchivedBlockByHash(hash, fullTransactions = false) {
    const record = this.recordsByHash.get(String(hash || "").toLowerCase());
    if (!record) return null;
    return {
      ...record.block,
      transactions: fullTransactions
        ? record.block.transactions
        : record.block.transactions.map(tx => typeof tx === "string" ? tx : tx.hash)
    };
  }

  getArchivedLogs(filter = {}) {
    const matches = [];
    const addresses = filter.address === undefined
      ? null
      : (Array.isArray(filter.address) ? filter.address : [filter.address]).map(x => String(x).toLowerCase());
    const topics = Array.isArray(filter.topics) ? filter.topics : [];

    let from;
    let to;
    if (filter.blockHash) {
      const record = this.recordsByHash.get(String(filter.blockHash).toLowerCase());
      if (!record) return matches;
      from = to = Number(BigInt(record.block.number));
    } else {
      const archiveEnd = this.lastArchivedNumber ?? -1;
      const fromFallback = filter.fromBlock === "latest" ? archiveEnd : archiveEnd + 1;
      from = filter.fromBlock === undefined ? 0 : this.blockNumberFromTag(filter.fromBlock, fromFallback);
      to = filter.toBlock === undefined ? archiveEnd : this.blockNumberFromTag(filter.toBlock, archiveEnd);
    }
    if (from === null || to === null || to < from) return matches;

    for (const [number, record] of this.recordsByNumber) {
      if (number < from || number > to) continue;
      for (const receipt of record.receipts) {
        for (const log of receipt.logs || []) {
          if (addresses && !addresses.includes(String(log.address || "").toLowerCase())) continue;
          let topicMatch = true;
          for (let i = 0; i < topics.length; i++) {
            const expected = topics[i];
            if (expected === null || expected === undefined) continue;
            const actual = String(log.topics?.[i] || "").toLowerCase();
            const allowed = (Array.isArray(expected) ? expected : [expected]).map(x => String(x).toLowerCase());
            if (!allowed.includes(actual)) { topicMatch = false; break; }
          }
          if (topicMatch) matches.push(log);
        }
      }
    }
    matches.sort((a, b) =>
      Number(BigInt(a.blockNumber)) - Number(BigInt(b.blockNumber)) ||
      Number(BigInt(a.transactionIndex)) - Number(BigInt(b.transactionIndex)) ||
      Number(BigInt(a.logIndex)) - Number(BigInt(b.logIndex))
    );
    return matches;
  }

  getArchivedRpcResult(method, params = []) {
    const p = params || [];
    switch (method) {
      case "eth_getBlockByNumber": {
        const block = this.getArchivedBlockByNumber(p[0], Boolean(p[1]));
        return block ? { handled: true, result: block } : { handled: false };
      }
      case "eth_getBlockByHash": {
        const block = this.getArchivedBlockByHash(p[0], Boolean(p[1]));
        return block ? { handled: true, result: block } : { handled: false };
      }
      case "eth_getTransactionByHash": {
        const tx = this.transactions.get(String(p[0] || "").toLowerCase());
        return tx ? { handled: true, result: tx } : { handled: false };
      }
      case "eth_getTransactionReceipt": {
        const receipt = this.receipts.get(String(p[0] || "").toLowerCase());
        return receipt ? { handled: true, result: receipt } : { handled: false };
      }
      case "eth_getBlockTransactionCountByNumber": {
        const block = this.getArchivedBlockByNumber(p[0], true);
        return block ? { handled: true, result: "0x" + block.transactions.length.toString(16) } : { handled: false };
      }
      case "eth_getBlockTransactionCountByHash": {
        const block = this.getArchivedBlockByHash(p[0], true);
        return block ? { handled: true, result: "0x" + block.transactions.length.toString(16) } : { handled: false };
      }
      case "eth_getTransactionByBlockNumberAndIndex": {
        const block = this.getArchivedBlockByNumber(p[0], true);
        const index = Number(BigInt(p[1] || "0x0"));
        return block ? { handled: true, result: block.transactions[index] || null } : { handled: false };
      }
      case "eth_getTransactionByBlockHashAndIndex": {
        const block = this.getArchivedBlockByHash(p[0], true);
        const index = Number(BigInt(p[1] || "0x0"));
        return block ? { handled: true, result: block.transactions[index] || null } : { handled: false };
      }
      case "eth_getLogs":
        return { handled: true, result: this.getArchivedLogs(p[0] || {}) };
      default:
        return { handled: false };
    }
  }

  markCheckpointVerified({ number, hash }) {
    if (!Number.isSafeInteger(number) || !/^0x[0-9a-f]{64}$/i.test(hash || "")) {
      throw new Error("CHECKPOINT_VERIFICATION_METADATA_INVALID");
    }
    if (this.lastArchivedNumber !== number ||
        String(this.lastArchivedHash || "").toLowerCase() !== hash.toLowerCase()) {
      throw new Error("CHECKPOINT_VERIFICATION_ARCHIVE_MISMATCH");
    }
    this.lastCheckpointNumber = number;
    this.lastCheckpointHash = hash.toLowerCase();
    this.checkpointPending = false;
  }

  getStatus() {
    return {
      file: this.file,
      archivedBlocks: this.recordsByNumber.size,
      archivedTransactions: this.transactions.size,
      lastArchivedNumber: this.lastArchivedNumber,
      lastArchivedHash: this.lastArchivedHash,
      baselineNumber: this.baselineNumber,
      lastError: this.lastError,
      checkpointPending: this.checkpointPending,
      lastCheckpointNumber: this.lastCheckpointNumber,
      lastCheckpointHash: this.lastCheckpointHash
    };
  }
}
