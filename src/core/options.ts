/**
 * Public option types for {@link fetchRetrier}.
 */

/**
 * Whether a non-idempotent method may be sent again after a retriable failure.
 *
 * {@link NonIdempotentRetry.DENY} is the default. {@link NonIdempotentRetry.ALLOW} also resends
 * POST, PATCH, and any other non-idempotent method.
 */
export const NonIdempotentRetry = Object.freeze({
  DENY: 'deny',
  ALLOW: 'allow',
} as const);

/**
 * One of {@link NonIdempotentRetry}.
 */
export type NonIdempotentRetry = (typeof NonIdempotentRetry)[keyof typeof NonIdempotentRetry];

/**
 * `fetch` options forwarded to every attempt, excluding `signal`.
 *
 * Use for `method`, `body`, `credentials`, `redirect`, `mode`, `cache`, and other
 * {@link https://developer.mozilla.org/en-US/docs/Web/API/RequestInit | RequestInit} fields.
 * Per-attempt abort and timeout are handled internally via `signal` and must not be set here.
 */
export type FetchInitOptions = Omit<RequestInit, 'signal'>;

/**
 * Options for {@link fetchRetrier}: retry policy, timeout, backoff (including `Retry-After`),
 * request payload, and cancellation.
 *
 * Request shape is built as `{ ...init, headers?, signal }` on each attempt. Top-level `headers`
 * override `init.headers` when both are provided.
 *
 * Numeric fields are validated when {@link fetchRetrier} is called; invalid values throw
 * {@link FetchRetrierInvalidOptionsError}.
 */
export interface RequestOptions {
  /**
   * HTTP headers sent on every attempt.
   * When `init.headers` is also set, these values take precedence for duplicate keys.
   */
  headers?: Record<string, string>;
  /**
   * Additional {@link FetchInitOptions} merged into each `fetch` call (e.g. POST `method` and JSON `body`).
   * The same `init` is reused when another attempt is sent.
   */
  init?: FetchInitOptions;
  /**
   * Maximum number of attempts, including the first.
   * Must be a finite integer `>= 1`.
   */
  retries: number;
  /**
   * Per-attempt timeout in milliseconds; uses an internal {@link AbortController} when exceeded.
   * Must be a finite integer `> 0`.
   */
  timeoutMs: number;
  /**
   * Base backoff in milliseconds for full jitter when `Retry-After` is absent or invalid.
   * The exponential span for attempt `n` is `baseBackoffMs * 2^n`, then the result is clipped
   * by {@link RequestOptions.maxBackoffMs} when that option is set.
   * Must be a finite integer `>= 0` (`0` skips backoff delay between attempts when falling back to jitter).
   */
  baseBackoffMs: number;
  /**
   * Optional ceiling in milliseconds applied to the full-jitter delay.
   * When set, `Math.min(jitter, maxBackoffMs)` is used. Does not clip a valid `Retry-After`.
   * Must be a finite integer `>= 0` when provided (`0` skips jitter wait). Omitted means no extra clip.
   */
  maxBackoffMs?: number;
  /**
   * Optional ceiling in milliseconds applied to a finite `Retry-After` delay.
   * When set, `Math.min(delay, maxRetryAfterMs)` is used. Does not change full jitter.
   * Must be a finite integer `>= 0` when provided (`0` skips the `Retry-After` wait).
   * Omitted means a finite `Retry-After` delay is not clipped.
   */
  maxRetryAfterMs?: number;
  /**
   * Optional external {@link AbortSignal}. When aborted during an attempt, the in-flight request
   * is aborted. On the last attempt this surfaces as {@link FetchRetrierAbortError}. If retries
   * remain, backoff is skipped and the next attempt throws
   * {@link FetchRetrierAlreadyAbortedError}. Aborting during a full-jitter or `Retry-After` wait
   * ends that wait immediately and throws {@link FetchRetrierAlreadyAbortedError}. Distinct from
   * per-attempt timeout, which retries remaining attempts and only then throws
   * {@link FetchRetrierAbortError}.
   */
  signal?: AbortSignal;
  /**
   * Invoked after `response.text()` when `response.ok` is false.
   * Return `true` to schedule another attempt (until `retries` is exhausted).
   * Default: {@link defaultShouldRetry} (see {@link DEFAULT_RETRYABLE_HTTP_STATUSES}).
   *
   * @param response - Non-OK response from the current attempt
   * @param body - Response body text from `response.text()`
   * @returns `true` to schedule another attempt (until `retries` is exhausted)
   */
  shouldRetry?: (response: Response, body: string) => boolean;
  /**
   * Whether to resend a non-idempotent method after a retriable HTTP status, a per-attempt timeout,
   * or a network error.
   * Default: {@link NonIdempotentRetry.DENY}. Idempotent methods (GET, HEAD, OPTIONS, PUT, DELETE,
   * TRACE; an omitted method is GET) retry either way. DENY throws the terminal error for that
   * failure on the first attempt and does not wait. ALLOW keeps those retries.
   */
  nonIdempotentRetry?: NonIdempotentRetry;
}
