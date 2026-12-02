export type ProviderErrorKind =
  /** Missing, wrong or expired API key. */
  | "auth"
  /** Too many requests or quota exceeded. */
  | "rate_limit"
  /** The provider rejected the request (bad parameters, bad schema). */
  | "invalid_request"
  /** Unknown model or endpoint. */
  | "not_found"
  /** The conversation is too long for the model. */
  | "context_length"
  /** The request never got a response (DNS, refused connection, offline). */
  | "network"
  | "timeout"
  /** The provider failed (5xx, overloaded). */
  | "server"
  /** The model can't take this request, for example tools or images it doesn't support. */
  | "unsupported"
  /** The response couldn't be understood. */
  | "bad_response"
  | "unknown";

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set([
  "rate_limit",
  "network",
  "timeout",
  "server",
]);

export interface ProviderErrorOptions {
  provider: string;
  status?: number;
  /** Milliseconds to wait before retrying, from a Retry-After header. */
  retryAfterMs?: number;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly provider: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
  /** Whether trying again later might work. */
  readonly retryable: boolean;
  override readonly cause?: unknown;

  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    options: ProviderErrorOptions,
  ) {
    super(message);
    this.name = "ProviderError";
    this.provider = options.provider;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.cause = options.cause;
    this.retryable = RETRYABLE.has(kind);
  }
}

const CONTEXT_LENGTH =
  /context(?:[_ ]length|[_ ]window)|maximum context|too many tokens|prompt is too long/i;

/** Map an HTTP error status (and response body text) to an error kind. */
export function errorKindForStatus(status: number, body = ""): ProviderErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 413) return "context_length";
  if (status === 429) return "rate_limit";
  if (status === 400 || status === 422)
    return CONTEXT_LENGTH.test(body) ? "context_length" : "invalid_request";
  if (status === 529 || status >= 500) return "server";
  return "unknown";
}

/** Parse a Retry-After header (seconds or an HTTP date) into milliseconds. */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Build a ProviderError from an HTTP error response. Never includes request headers (keys). */
export function errorFromResponse(
  provider: string,
  status: number,
  body: string,
  retryAfter?: string | null,
): ProviderError {
  const kind = errorKindForStatus(status, body);
  const detail = extractMessage(body);
  return new ProviderError(kind, `${provider} returned ${status}${detail ? `: ${detail}` : ""}`, {
    provider,
    status,
    retryAfterMs: parseRetryAfter(retryAfter),
  });
}

/** Pull a human-readable message out of a JSON error body, falling back to a short excerpt. */
function extractMessage(body: string): string {
  try {
    const json = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof json.error === "string") return json.error;
    if (json.error && typeof json.error.message === "string") return json.error.message;
    if (typeof json.message === "string") return json.message;
  } catch {
    // not JSON
  }
  return body.trim().slice(0, 200);
}
