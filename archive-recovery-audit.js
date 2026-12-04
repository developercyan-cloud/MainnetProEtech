/**
 * Read-only audit of archived blocks before any state reconstruction.
 *
 * The archive stores mined blocks, transactions and receipts. It does not
 * record direct Anvil state mutations (for example anvil_setStorageAt or
 * anvil_setBalance), so a complete transaction archive alone is not proof
 * that replaying transactions can reproduce the full EVM state.
 */
export function auditArchiveForRecovery({ archive, expectedChainId = 1, configuredChainId = expectedChainId }) {
  const baseline = archive?.baselineNumber;
  const tip = archive?.lastArchivedNumber;
  const records = archive?.recordsByNumber;

  const issues = [];
  if (configuredChainId !== expectedChainId) issues.push(`CONFIGURED_CHAIN_ID_MISMATCH:${configuredChainId}`);
  const blocks = [];
  const transactions = [];
  const nonceBySender = new Map();

  if (!Number.isSafeInteger(baseline) || !Number.isSafeInteger(tip) || !(records instanceof Map)) {
    return {
      ok: false,
      chainId: expectedChainId,
      baseline: baseline ?? null,
      tip: tip ?? null,
      blocksChecked: 0,
      transactionsChecked: 0,
      issues: [...issues, "ARCHIVE_METADATA_INCOMPLETE"],
      archiveStructurallyConsistent: false,
      safeToReplaceEvmState: false,
      stateMutationCoverage: "not_recorded",
      warning: "This audit is read-only. The block archive does not capture direct Anvil state mutations."
    };
  }

  let previousHash = null;
  for (let number = baseline; number <= tip; number++) {
    const record = records.get(number);
    const block = record?.block;
    if (!block) {
      issues.push(`ARCHIVE_BLOCK_MISSING:${number}`);
      previousHash = null;
      continue;
    }

    const blockNumber = Number(BigInt(block.number));
    if (blockNumber !== number) issues.push(`ARCHIVE_BLOCK_NUMBER_MISMATCH:${number}`);
    if (previousHash && String(block.parentHash || "").toLowerCase() !== previousHash) {
      issues.push(`ARCHIVE_PARENT_HASH_MISMATCH:${number}`);
    }
    previousHash = String(block.hash || "").toLowerCase();
    blocks.push({ number, hash: block.hash, parentHash: block.parentHash });

    const receipts = Array.isArray(record.receipts) ? record.receipts : [];
    const blockTransactions = Array.isArray(block.transactions) ? block.transactions : [];
    if (receipts.length !== blockTransactions.length) issues.push(`ARCHIVE_RECEIPT_COUNT_MISMATCH:${number}`);
    const receiptsByHash = new Map(receipts.map(receipt =>
      [String(receipt?.transactionHash || "").toLowerCase(), receipt]
    ));

    for (const tx of blockTransactions) {
      if (!tx || typeof tx !== "object" || !tx.hash) {
        issues.push(`ARCHIVE_TRANSACTION_NOT_FULL_OBJECT:${number}`);
        continue;
      }
      const hash = String(tx.hash).toLowerCase();
      const receipt = receiptsByHash.get(hash);
      const sender = String(tx.from || "").toLowerCase();
      const nonce = tx.nonce === undefined ? null : Number(BigInt(tx.nonce));
      const txBlockNumber = tx.blockNumber === undefined ? null : Number(BigInt(tx.blockNumber));
      const txBlockHash = String(tx.blockHash || "").toLowerCase();

      if (!/^0x[0-9a-f]{64}$/i.test(hash)) issues.push(`TRANSACTION_HASH_INVALID:${number}`);
      if (!sender || !/^0x[0-9a-f]{40}$/i.test(sender)) issues.push(`TRANSACTION_SENDER_MISSING:${hash}`);
      if (!Number.isSafeInteger(nonce)) issues.push(`TRANSACTION_NONCE_MISSING:${hash}`);
      if (txBlockNumber !== number || txBlockHash !== String(block.hash).toLowerCase()) {
        issues.push(`TRANSACTION_BLOCK_REFERENCE_MISMATCH:${hash}`);
      }

      const txChainId = tx.chainId === undefined ? null : Number(BigInt(tx.chainId));
      if (txChainId !== expectedChainId) issues.push(`TRANSACTION_CHAIN_ID_MISMATCH:${hash}`);
      const signaturePresent = Boolean(tx.r && tx.s && (tx.v !== undefined || tx.yParity !== undefined));
      const feePresent = tx.gasPrice !== undefined ||
        (tx.maxFeePerGas !== undefined && tx.maxPriorityFeePerGas !== undefined);
      if (!signaturePresent || tx.gas === undefined || tx.value === undefined ||
          (tx.input === undefined && tx.data === undefined) || !feePresent) {
        issues.push(`TRANSACTION_SIGNED_FIELDS_INCOMPLETE:${hash}`);
      }

      if (!receipt || String(receipt.blockHash || "").toLowerCase() !== String(block.hash).toLowerCase() ||
          Number(BigInt(receipt.blockNumber || "0x0")) !== number ||
          String(receipt.transactionHash || "").toLowerCase() !== hash ||
          !Array.isArray(receipt.logs)) {
        issues.push(`TRANSACTION_RECEIPT_MISSING_OR_MISMATCHED:${hash}`);
      }

      if (sender && Number.isSafeInteger(nonce)) {
        const previousNonce = nonceBySender.get(sender);
        if (previousNonce !== undefined && nonce !== previousNonce + 1) {
          issues.push(`SENDER_NONCE_GAP:${sender}:${previousNonce}->${nonce}`);
        }
        nonceBySender.set(sender, nonce);
      }

      transactions.push({
        hash,
        from: sender || null,
        nonce,
        blockNumber: number,
        receiptStatus: receipt?.status ?? null
      });
    }
  }

  const uniqueHashes = new Set(transactions.map(tx => tx.hash));
  if (uniqueHashes.size !== transactions.length) issues.push("DUPLICATE_TRANSACTION_HASH");

  const structuralOk = issues.length === 0 && blocks.length === tip - baseline + 1;
  return {
    ok: structuralOk,
    chainId: expectedChainId,
    baseline,
    tip,
    blocksChecked: blocks.length,
    transactionsChecked: transactions.length,
    blocks,
    transactions,
    issues,
    archiveStructurallyConsistent: structuralOk,
    transactionReplayCandidate: false,
    safeToReplaceEvmState: false,
    stateMutationCoverage: "not_recorded",
    warning: "This report checks archive structure and signature-field presence, not cryptographic signature validity or complete EVM state. Direct Anvil state mutations are not represented in block/receipt records. Transaction replay is not authorized by this report."
  };
}
