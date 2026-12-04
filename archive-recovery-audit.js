/**
 * Read-only structural audit of the append-only block archive.
 * This archive does not capture direct Anvil state mutations, so structural
 * consistency can never authorize transaction replay or EVM-state replacement.
 */
export function auditArchiveForRecovery({ archive, expectedChainId = 1, configuredChainId = expectedChainId }) {
  const baseline = archive?.baselineNumber;
  const tip = archive?.lastArchivedNumber;
  const records = archive?.recordsByNumber;
  const issues = [];
  const blocks = [];
  const transactions = [];
  const nonceBySender = new Map();

  if (configuredChainId !== expectedChainId) {
    issues.push(`CONFIGURED_CHAIN_ID_MISMATCH:${configuredChainId}`);
  }
  if (!Number.isSafeInteger(baseline) || !Number.isSafeInteger(tip) ||
      baseline < 0 || tip < baseline || !(records instanceof Map)) {
    issues.push("ARCHIVE_METADATA_INCOMPLETE");
    return report({ baseline, tip, expectedChainId, issues, blocks, transactions });
  }

  const expectedCount = tip - baseline + 1;
  const entries = [...records.entries()].sort((a, b) => a[0] - b[0]);
  if (!Number.isSafeInteger(expectedCount) || entries.length !== expectedCount) {
    issues.push("ARCHIVE_RECORD_COUNT_MISMATCH");
  }
  if (entries.some(([number], index) => number !== baseline + index)) {
    issues.push("ARCHIVE_BLOCK_SEQUENCE_GAP_OR_OUT_OF_RANGE");
  }

  const baselineRecord = records.get(baseline);
  const tipRecord = records.get(tip);
  const baselineHash = String(archive?.baselineHash || "").toLowerCase();
  const tipHash = String(archive?.lastArchivedHash || "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/i.test(baselineHash) ||
      baselineRecord?.block?.hash?.toLowerCase() !== baselineHash) {
    issues.push("ARCHIVE_BASELINE_HASH_MISMATCH");
  }
  if (!/^0x[0-9a-f]{64}$/i.test(tipHash) ||
      tipRecord?.block?.hash?.toLowerCase() !== tipHash) {
    issues.push("ARCHIVE_TIP_HASH_MISMATCH");
  }

  let previousHash = null;
  for (const [number, record] of entries) {
    if (!Number.isSafeInteger(number) || number < baseline || number > tip) continue;
    const block = record?.block;
    if (!block) {
      issues.push(`ARCHIVE_BLOCK_MISSING:${number}`);
      previousHash = null;
      continue;
    }

    let blockNumber = null;
    try {
      if (typeof block.number === "string" && /^0x[0-9a-f]+$/i.test(block.number)) {
        blockNumber = Number(BigInt(block.number));
      }
    } catch {}
    if (blockNumber !== number) issues.push(`ARCHIVE_BLOCK_NUMBER_MISMATCH:${number}`);

    const blockHash = String(block.hash || "").toLowerCase();
    const parentHash = String(block.parentHash || "").toLowerCase();
    if (!/^0x[0-9a-f]{64}$/i.test(blockHash)) issues.push(`ARCHIVE_BLOCK_HASH_INVALID:${number}`);
    if (!/^0x[0-9a-f]{64}$/i.test(parentHash)) issues.push(`ARCHIVE_PARENT_HASH_INVALID:${number}`);
    if (previousHash && parentHash !== previousHash) {
      issues.push(`ARCHIVE_PARENT_HASH_MISMATCH:${number}`);
    }
    previousHash = blockHash;
    blocks.push({ number, hash: block.hash ?? null, parentHash: block.parentHash ?? null });

    const receipts = Array.isArray(record.receipts) ? record.receipts : [];
    const blockTransactions = Array.isArray(block.transactions) ? block.transactions : [];
    if (receipts.length !== blockTransactions.length) {
      issues.push(`ARCHIVE_RECEIPT_COUNT_MISMATCH:${number}`);
    }
    const receiptsByHash = new Map();
    for (const receipt of receipts) {
      const receiptHash = String(receipt?.transactionHash || "").toLowerCase();
      if (receiptsByHash.has(receiptHash)) issues.push(`ARCHIVE_DUPLICATE_RECEIPT:${number}`);
      receiptsByHash.set(receiptHash, receipt);
    }

    for (const tx of blockTransactions) {
      if (!tx || typeof tx !== "object" || !tx.hash) {
        issues.push(`ARCHIVE_TRANSACTION_NOT_FULL_OBJECT:${number}`);
        continue;
      }
      const hash = String(tx.hash).toLowerCase();
      const receipt = receiptsByHash.get(hash);
      const sender = String(tx.from || "").toLowerCase();
      const parseQuantity = value => {
        if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
        try {
          const parsed = Number(BigInt(value));
          return Number.isSafeInteger(parsed) ? parsed : null;
        } catch { return null; }
      };
      const nonce = parseQuantity(tx.nonce);
      const txBlockNumber = parseQuantity(tx.blockNumber);
      const txBlockHash = String(tx.blockHash || "").toLowerCase();
      if (!/^0x[0-9a-f]{64}$/i.test(hash)) issues.push(`TRANSACTION_HASH_INVALID:${number}`);
      if (!/^0x[0-9a-f]{40}$/i.test(sender)) issues.push(`TRANSACTION_SENDER_MISSING:${hash}`);
      if (nonce === null) issues.push(`TRANSACTION_NONCE_MISSING:${hash}`);
      if (txBlockNumber !== number || txBlockHash !== blockHash) {
        issues.push(`TRANSACTION_BLOCK_REFERENCE_MISMATCH:${hash}`);
      }

      const txChainId = parseQuantity(tx.chainId);
      if (txChainId !== expectedChainId) issues.push(`TRANSACTION_CHAIN_ID_MISMATCH:${hash}`);
      const signaturePresent = Boolean(tx.r && tx.s && (tx.v !== undefined || tx.yParity !== undefined));
      const feePresent = tx.gasPrice !== undefined ||
        (tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined);
      if (!signaturePresent || tx.gas === undefined || tx.value === undefined ||
          (tx.input === undefined && tx.data === undefined) || !feePresent) {
        issues.push(`TRANSACTION_SIGNED_FIELDS_INCOMPLETE:${hash}`);
      }

      const receiptBlockNumber = parseQuantity(receipt?.blockNumber);
      if (!receipt || String(receipt.blockHash || "").toLowerCase() !== blockHash ||
          receiptBlockNumber !== number ||
          String(receipt.transactionHash || "").toLowerCase() !== hash ||
          !Array.isArray(receipt.logs)) {
        issues.push(`TRANSACTION_RECEIPT_MISSING_OR_MISMATCHED:${hash}`);
      }

      if (sender && nonce !== null) {
        const previousNonce = nonceBySender.get(sender);
        if (previousNonce !== undefined && nonce !== previousNonce + 1) {
          issues.push(`SENDER_NONCE_GAP:${sender}:${previousNonce}->${nonce}`);
        }
        nonceBySender.set(sender, nonce);
      }
      transactions.push({ hash, from: sender || null, nonce, blockNumber: number, receiptStatus: receipt?.status ?? null });
    }
  }

  const uniqueHashes = new Set(transactions.map(tx => tx.hash));
  if (uniqueHashes.size !== transactions.length) issues.push("DUPLICATE_TRANSACTION_HASH");
  const structuralOk = issues.length === 0 && blocks.length === expectedCount;
  return report({ baseline, tip, expectedChainId, issues, blocks, transactions, structuralOk });
}

function report({ baseline, tip, expectedChainId, issues, blocks, transactions, structuralOk = false }) {
  return {
    ok: structuralOk,
    chainId: expectedChainId,
    baseline: baseline ?? null,
    tip: tip ?? null,
    blocksChecked: blocks.length,
    transactionsChecked: transactions.length,
    blocks,
    transactions,
    issues,
    archiveStructurallyConsistent: structuralOk,
    transactionReplayCandidate: false,
    safeToReplaceEvmState: false,
    stateMutationCoverage: "not_recorded",
    warning: "This read-only report checks archive structure and signature-field presence, not cryptographic signature validity or complete EVM state. Direct Anvil state mutations are not recorded. It never authorizes transaction replay or EVM-state replacement."
  };
}
