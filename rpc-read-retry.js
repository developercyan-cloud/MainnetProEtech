const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry transient native ETH balance reads so a short-lived local RPC failure
 * is less likely to be surfaced to wallet clients as a missing balance.
 * Other RPC methods retain their existing single-attempt behavior.
 */
export async function withRpcReadRetry(
  method,
  operation,
  { attempts = 3, delayMs = 200, onRetry = () => {} } = {},
) {
  if (method !== "eth_getBalance") {
    return operation();
  }

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) {
        throw lastError;
      }
      onRetry({ attempt, error });
      await sleep(delayMs * attempt);
    }
  }
  throw lastError;
}
