// Pure retry policy for AI provider calls. No runtime imports so it can be unit-tested.

export const TRANSIENT_HTTP_STATUSES = [408, 429, 500, 502, 503, 504] as const;

/** Thrown by provider calls for non-2xx responses so retry logic can read the status. */
export class AiProviderHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;

  constructor(provider: string, status: number, body: string, retryAfterMs: number | null = null) {
    super(`${provider} API ${status}: ${body}`);
    this.name = 'AiProviderHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * RETRY_SAME: wait and call the same route again (overload, rate limit, timeout, network, malformed output).
 * NEXT_ROUTE: stop using this route for this agent and move to the next fallback (auth, bad model, unknown error).
 */
export type AiErrorAction = 'RETRY_SAME' | 'NEXT_ROUTE';

export function classifyAiError(err: any): AiErrorAction {
  const status = typeof err?.status === 'number' ? err.status : null;
  if (status !== null) {
    return (TRANSIENT_HTTP_STATUSES as readonly number[]).includes(status) ? 'RETRY_SAME' : 'NEXT_ROUTE';
  }
  const name = String(err?.name || '');
  const message = String(err?.message || '');
  if (name === 'AbortError' || /aborted|timed out/i.test(message)) return 'RETRY_SAME';
  if (/fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|ENOTFOUND|EAI_AGAIN/i.test(message)) return 'RETRY_SAME';
  if (name === 'SyntaxError' || name === 'ZodError') return 'RETRY_SAME';
  return 'NEXT_ROUTE';
}

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
const MAX_RETRY_AFTER_MS = 30000;

/** Exponential backoff with jitter. A server-provided Retry-After wins when it is larger. */
export function computeBackoffMs(attempt: number, retryAfterMs?: number | null, random: () => number = Math.random): number {
  const exponential = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(random() * 500);
  const base = retryAfterMs && retryAfterMs > 0 ? Math.max(exponential, Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)) : exponential;
  return base + jitter;
}

/** Parses a Retry-After header: either delta-seconds or an HTTP date. */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return Math.max(0, dateMs - now);
}
