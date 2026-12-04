import test from "node:test";
import assert from "node:assert/strict";
import { auditArchiveForRecovery } from "./archive-recovery-audit.js";

const hash = n => "0x" + n.toString(16).padStart(64, "0");
const signedTx = (blockNumber, blockHash, nonce, txHash, from = "0x" + "1".repeat(40)) => ({
  hash: txHash, from, to: "0x" + "2".repeat(40), nonce: "0x" + nonce.toString(16),
  chainId: "0x1", type: "0x2", blockNumber: "0x" + blockNumber.toString(16),
  blockHash, gas: "0x5208", value: "0x0", input: "0x",
  maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x2",
  r: "0x" + "3".repeat(64), s: "0x" + "4".repeat(64), yParity: "0x0"
});
const blockRecord = (number, parentHash, txs = []) => {
  const blockHash = hash(number);
  const transactions = txs.map(tx => signedTx(number, blockHash, tx.nonce, tx.hash));
  const receipts = transactions.map(tx => ({
    transactionHash: tx.hash, blockHash, blockNumber: "0x" + number.toString(16),
    status: "0x1", logs: []
  }));
  return { block: { number: "0x" + number.toString(16), hash: blockHash, parentHash, transactions }, receipts };
};
const makeArchive = records => {
  // The archive index key is independent of the block payload so malformed
  // payload fields can be tested without the fixture itself throwing.
  const baselineNumber = Number(records[0].index ?? Number(BigInt(records[0].block.number)));
  const lastArchivedNumber = Number(records[records.length - 1].index ?? Number(BigInt(records[records.length - 1].block.number)));
  const indexed = records.map(record => [Number(record.index ?? Number(BigInt(record.block.number))), record]);
  return {
    baselineNumber, lastArchivedNumber,
    baselineHash: records[0].block.hash, lastArchivedHash: records[records.length - 1].block.hash,
    recordsByNumber: new Map(indexed)
  };
};

test("audits contiguous archive, signed transaction fields and matching receipts", () => {
  const baseline = blockRecord(10, hash(9));
  const next = blockRecord(11, hash(10), [{ nonce: 7, hash: hash(100) }]);
  const result = auditArchiveForRecovery({ archive: makeArchive([baseline, next]), expectedChainId: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.blocksChecked, 2);
  assert.equal(result.transactionsChecked, 1);
  assert.equal(result.archiveStructurallyConsistent, true);
  assert.equal(result.transactionReplayCandidate, false);
  assert.equal(result.safeToReplaceEvmState, false);
  assert.equal(result.stateMutationCoverage, "not_recorded");
});

test("rejects parent-hash gaps and incomplete transaction receipts", () => {
  const baseline = blockRecord(10, hash(9));
  const next = blockRecord(11, hash(999), [{ nonce: 7, hash: hash(100) }]);
  next.receipts = [];
  const result = auditArchiveForRecovery({ archive: makeArchive([baseline, next]) });
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes("ARCHIVE_PARENT_HASH_MISMATCH:11"));
  assert.ok(result.issues.some(issue => issue.startsWith("TRANSACTION_RECEIPT_MISSING_OR_MISMATCHED:")));
});

test("rejects nonce gaps for a sender", () => {
  const baseline = blockRecord(10, hash(9));
  const first = blockRecord(11, hash(10), [{ nonce: 2, hash: hash(101) }]);
  const second = blockRecord(12, hash(11), [{ nonce: 4, hash: hash(102) }]);
  const result = auditArchiveForRecovery({ archive: makeArchive([baseline, first, second]) });
  assert.ok(result.issues.some(issue => issue.startsWith("SENDER_NONCE_GAP:")));
  assert.equal(result.transactionReplayCandidate, false);
});

test("rejects a configured chain ID other than Ethereum Mainnet fork chain ID 1", () => {
  const baseline = blockRecord(10, hash(9));
  const result = auditArchiveForRecovery({
    archive: makeArchive([baseline]), expectedChainId: 1, configuredChainId: 31337
  });
  assert.equal(result.archiveStructurallyConsistent, false);
  assert.ok(result.issues.includes("CONFIGURED_CHAIN_ID_MISMATCH:31337"));
  assert.equal(result.safeToReplaceEvmState, false);
});

test("rejects extra receipts that do not correspond to archived transactions", () => {
  const baseline = blockRecord(10, hash(9));
  baseline.receipts = [{
    transactionHash: hash(777), blockHash: hash(10),
    blockNumber: "0xa", status: "0x1", logs: []
  }];
  const result = auditArchiveForRecovery({ archive: makeArchive([baseline]) });
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes("ARCHIVE_RECEIPT_COUNT_MISMATCH:10"));
});

test("rejects archive metadata hashes that disagree with the persisted records", () => {
  const baseline = blockRecord(10, hash(9));
  const archive = makeArchive([baseline]);
  archive.lastArchivedHash = hash(999);
  const result = auditArchiveForRecovery({ archive });
  assert.ok(result.issues.includes("ARCHIVE_TIP_HASH_MISMATCH"));
  assert.equal(result.safeToReplaceEvmState, false);
});

test("returns a failed audit instead of throwing on malformed block and transaction quantities", () => {
  const baseline = blockRecord(10, hash(9), [{ nonce: 1, hash: hash(101) }]);
  baseline.block.number = "not-hex";
  baseline.block.transactions[0].nonce = "not-hex";
  const archive = {
    baselineNumber: 10, lastArchivedNumber: 10,
    baselineHash: baseline.block.hash, lastArchivedHash: baseline.block.hash,
    recordsByNumber: new Map([[10, baseline]])
  };
  const result = auditArchiveForRecovery({ archive });
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes("ARCHIVE_BLOCK_NUMBER_MISMATCH:10"));
  assert.ok(result.issues.some(issue => issue.startsWith("TRANSACTION_NONCE_MISSING:")));
});
