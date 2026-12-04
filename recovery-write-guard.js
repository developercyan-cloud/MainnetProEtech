/**
 * Fail closed on every state-mutating administrative route while the Anvil
 * snapshot and append-only block archive have not been reconciled.
 */
export function createRecoveryWriteGuard(getRecoveryState) {
  if (typeof getRecoveryState !== "function") {
    throw new TypeError("getRecoveryState must be a function");
  }
  return (_req, res, next) => {
    const state = getRecoveryState() || {};
    if (!state.blocked) return next();
    return res.status(503).json({
      error: {
        code: "RECOVERY_BLOCKED",
        message: "State-changing operations are disabled until Anvil state and the block archive are reconciled.",
        detail: typeof state.error === "string" ? state.error : null
      }
    });
  };
}
