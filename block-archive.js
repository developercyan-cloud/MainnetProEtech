import fs from "node:fs";
import path from "node:path";

/**
 * Append-only archive of locally mined Anvil blocks.
 * This is a recovery/audit copy; it does not replace Blockscout's PostgreSQL
 * database or Anvil's live chain state.
 */
export class BlockArchive {
  constructor({ dataDir, rpc, pollMs = 1000 }) {
    this.file = path.join(dataDir, "anvil-block-archive.jsonl");
    this.rpc = rpc;
    this.pollMs = pollMs;
    this.recordsByNumber = new Map();
    this.recordsByHash = new Map();
    this.transactions = new Map();
    this.receipts = new Map();
    this.lastArchivedNumber = null;
    this.lastArchivedHash = null;
    this.baselineNumber = null;
    this.lastError = null;
    this.running = false;
    this.timer = null;
    fs.mkdirSync(dataDir, { recursive: true });
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    const raw = fs.readFileSync(this.file, "utf8");
    const lines = raw.split("\n");
    // Ignore a torn final line; never discard earlier complete records.
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        this.indexRecord(record);
      } catch (err) {
        if (i === lines.length - 1) {
          console.warn("BLOCK_ARCHIVE_INCOMPLETE_TAIL_IGNORED");
          break;
        }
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
    if (previous && block.parentHash?.toLowerCase() !== previous.block.hash.toLowerCase()) {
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
    const latestHex = await this.rpc("eth_blockNumber");
    const latest = Number(BigInt(latestHex));
    if (this.baselineNumber === null && this.lastArchivedNumber === null) {
      // Start at the current fork head. The archive tracks blocks mined by this
      // Anvil instance, not the upstream Ethereum history already supplied by the fork.
      this.baselineNumber = latest;
      console.log(`BLOCK_ARCHIVE_BASELINE block=${latest}`);
      return;
    }
    const cursor = this.lastArchivedNumber ?? this.baselineNumber;
    if (cursor === null) return;
    if (this.lastArchivedNumber !== null && latest >= cursor) {
      const activeTip = await this.rpc("eth_getBlockByNumber", ["0x" + cursor.toString(16), false]);
      if (!activeTip || activeTip.hash?.toLowerCase() !== this.lastArchivedHash?.toLowerCase()) {
        throw new Error(`CHAIN_DIVERGENCE at archived block ${cursor}; refusing to append a different history`);
      }
    }
    if (latest < cursor) {
      throw new Error(`ACTIVE_CHAIN_BEHIND_ARCHIVE active=${latest} archived=${cursor}; refusing to overwrite archived history`);
    }
    if (latest <= cursor) return;
    for (let number = cursor + 1; number <= latest; number++) {
      await this.saveBlock(number);
      console.log(`BLOCK_ARCHIVED number=${number} hash=${this.recordsByNumber.get(number).block.hash}`);
    }
    this.lastError = null;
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
  }

  getStatus() {
    return {
      file: this.file,
      archivedBlocks: this.recordsByNumber.size,
      archivedTransactions: this.transactions.size,
      lastArchivedNumber: this.lastArchivedNumber,
      lastArchivedHash: this.lastArchivedHash,
      baselineNumber: this.baselineNumber,
      lastError: this.lastError
    };
  }
}
