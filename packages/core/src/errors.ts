/** 稳定错误码：对外接口、MCP 工具都原样返回，永不改名。 */
export type KernelErrorCode =
  | "CONCURRENCY_CONFLICT"
  | "IDEMPOTENCY_MISMATCH"
  | "INVALID_EVENT"
  | "UNKNOWN_EVENT_TYPE"
  | "ALREADY_CAPTURED"
  | "NOT_CAPTURED"
  | "ALREADY_DELIVERED"
  | "REFUND_EXCEEDS_CAPTURE"
  | "INSUFFICIENT_BALANCE"
  | "ACCOUNT_LOCKED"
  | "PENDING_NOT_FOUND"
  | "PENDING_ALREADY_RESOLVED"
  | "LEDGER_INVALID";

export class KernelError extends Error {
  constructor(
    readonly code: KernelErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "KernelError";
  }
}
