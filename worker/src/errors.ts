export type ErrorCode =
  | "E_INVALID_URL" | "E_BLOCKED_URL" | "E_UNSUPPORTED_SOURCE" | "E_ENGINE_PENDING" | "E_ENGINE_FAILED" | "E_NOT_DOWNLOADABLE" | "E_HLS_UNSUPPORTED"
  | "E_SOURCE_UNREACHABLE" | "E_SOURCE_HTTP_ERROR" | "E_LINK_EXPIRED" | "E_TOO_LARGE" | "E_TOO_LARGE_FOR_FREE_PLAN"
  | "E_TIMEOUT" | "E_FILE_MISMATCH" | "E_FILE_EMPTY" | "E_TELEGRAM_REJECTED"
  | "E_TELEGRAM_UNAVAILABLE" | "E_PROCESSOR_WAKING" | "E_PROCESSING_FAILED" | "E_CANCELLED" | "E_INTERNAL"
  | "E_SEPARATION_UNAVAILABLE" | "E_SEPARATION_FAILED" | "E_SEPARATION_NO_RAM";

export class LqtaError extends Error {
  constructor(public code: ErrorCode, message = "", public transient = false, public extra: Record<string, unknown> = {}) {
    super(message || code);
  }
}

export class TelegramError extends Error {
  constructor(public method: string, public httpStatus: number, public description: string, public retryAfter?: number) {
    super(`${method}: ${description}`);
  }
}

/** Strip anything that looks like a bot token before text reaches logs or users. */
export function redact(s: string): string {
  return s.replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, "***");
}
