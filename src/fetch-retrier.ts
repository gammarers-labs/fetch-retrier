import { fullJitter } from './core/backoff/jitter';
import { resolveRetryDelayMs } from './core/backoff/retry-after';
import {
  FetchRetrierAbortError,
  FetchRetrierAlreadyAbortedError,
  FetchRetrierBodyNotReusableError,
  FetchRetrierHttpError,
  FetchRetrierNetworkError,
  FetchRetrierUnreachableError,
} from './core/errors';
import { isReusableBody } from './core/http/reusable-body';
import { timedFetch } from './core/http/timed-fetch';
import { NonIdempotentRetry, type RequestOptions } from './core/options';
import { defaultShouldRetry } from './core/policy/default-should-retry';
import { allowsMethodRetry } from './core/policy/idempotent-method';
import { validateRequestOptions } from './core/policy/validate-options';
import { isLastAttempt } from './core/retry-predicates';
import { wait } from './core/time/wait';

export { NonIdempotentRetry, type FetchInitOptions, type RequestOptions } from './core/options';

/**
 * Wraps `fetch` with retries, per-attempt timeout, Retry-After support, full-jitter backoff, and
 * optional cancellation.
 *
 * Each attempt calls {@link timedFetch} with `timeoutMs`. Non-OK responses are retried when
 * `shouldRetry` returns `true` (default: {@link defaultShouldRetry}). Between HTTP retries, a
 * valid `Retry-After` header (delta-seconds or HTTP-date) is preferred over full jitter; abort
 * and network retries always use full jitter. Those waits end immediately when
 * {@link RequestOptions.signal} aborts. Optional {@link RequestOptions.maxBackoffMs} clips the
 * jitter result, not a valid `Retry-After`. Optional {@link RequestOptions.maxRetryAfterMs} clips
 * a finite `Retry-After` delay and does not change jitter. The same {@link FetchInitOptions}
 * (including `body`) is reused when another attempt is sent. A body that cannot be read again
 * throws {@link FetchRetrierBodyNotReusableError} instead of retrying. Idempotent methods are
 * retried by default. Other methods are retried only when {@link RequestOptions.nonIdempotentRetry}
 * is {@link NonIdempotentRetry.ALLOW}; otherwise the first retriable failure throws the terminal
 * error for that failure.
 *
 * @param url - Request URL passed to `fetch`
 * @param options - {@link RequestOptions} controlling retries, timeout, request init, and cancellation
 * @returns The first {@link Response} for which `ok` is `true`
 * @throws {FetchRetrierError} Failures created by this function are subclasses of this class.
 *   An exception that is neither an `AbortError` nor a network `TypeError` is rethrown as-is
 * @throws {FetchRetrierInvalidOptionsError} If `retries` is not a finite integer `>= 1`, `timeoutMs`
 *   is not a finite integer `> 0`, `baseBackoffMs` is not a finite integer `>= 0`, or `maxBackoffMs`
 *   or `maxRetryAfterMs` is set and is not a finite integer `>= 0`
 * @throws {FetchRetrierAlreadyAbortedError} If `options.signal` is already aborted before an attempt,
 *   including after an in-flight external abort while retries remain, or when it aborts during
 *   backoff before the next attempt
 * @throws {FetchRetrierHttpError} On a non-OK response that is not retried or after the last attempt
 *   (includes `status` and `body`). A retriable status on a non-idempotent method throws this on the
 *   first attempt unless {@link RequestOptions.nonIdempotentRetry} is {@link NonIdempotentRetry.ALLOW}
 * @throws {FetchRetrierNetworkError} On a network `TypeError` after the last attempt, or on the first
 *   attempt when the method is non-idempotent and retry is not allowed
 * @throws {FetchRetrierAbortError} On per-attempt timeout after the last attempt, or external abort
 *   on the last attempt. A per-attempt timeout on a non-idempotent method throws this on the first
 *   attempt unless non-idempotent retry is allowed
 * @throws {FetchRetrierBodyNotReusableError} When another attempt would be sent but `init.body`
 *   cannot be read again, such as a `ReadableStream`. The body is not buffered
 * @throws {FetchRetrierUnreachableError} If the retry loop exits without returning (internal bug)
 */
export const fetchRetrier = async (url: string, options: RequestOptions): Promise<Response> => {
  const {
    headers,
    init,
    retries,
    timeoutMs,
    baseBackoffMs,
    maxBackoffMs,
    maxRetryAfterMs,
    signal: externalSignal,
    shouldRetry = defaultShouldRetry,
    nonIdempotentRetry = NonIdempotentRetry.DENY,
  } = options;

  validateRequestOptions({ retries, timeoutMs, baseBackoffMs, maxBackoffMs, maxRetryAfterMs });

  // Non-idempotent methods are not sent again unless the caller opts in.
  const methodBlocksRetry = !allowsMethodRetry(init?.method, nonIdempotentRetry);

  // A stream or other single-use body fails on the second fetch, so retry stops before the wait.
  const ensureReusableBody = (): void => {
    if (isReusableBody(init?.body)) {
      return;
    }
    throw new FetchRetrierBodyNotReusableError();
  };

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (externalSignal?.aborted) {
      throw new FetchRetrierAlreadyAbortedError();
    }

    try {
      const res = await timedFetch(url, {
        timeoutMs,
        init,
        headers,
        signal: externalSignal,
      });

      if (res.ok) {
        return res;
      }

      const text = await res.text();
      const isContinue = shouldRetry(res, text);

      if (!isContinue) {
        throw new FetchRetrierHttpError(`Non-retriable HTTP error: ${res.status}`, res.status, text);
      }

      if (isLastAttempt(attempt, retries) || methodBlocksRetry) {
        throw new FetchRetrierHttpError(`HTTP ${res.status}`, res.status, text);
      }

      ensureReusableBody();

      await wait(
        resolveRetryDelayMs(res, baseBackoffMs, attempt, maxBackoffMs, maxRetryAfterMs),
        externalSignal,
      );
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        // Per-attempt timeout is an AbortError while the external signal is still open.
        // An aborted external signal stays aborted, so the next attempt is not sent.
        const timedOut = externalSignal?.aborted !== true;
        if (isLastAttempt(attempt, retries) || (timedOut && methodBlocksRetry)) {
          throw err instanceof FetchRetrierAbortError ? err : new FetchRetrierAbortError();
        }
        if (timedOut) {
          ensureReusableBody();
        }
        await wait(fullJitter(baseBackoffMs, attempt, maxBackoffMs), externalSignal);
        continue;
      }

      if (err instanceof TypeError) {
        if (isLastAttempt(attempt, retries) || methodBlocksRetry) {
          throw new FetchRetrierNetworkError('Network error', err);
        }
        ensureReusableBody();
        await wait(fullJitter(baseBackoffMs, attempt, maxBackoffMs), externalSignal);
        continue;
      }

      throw err;
    }
  }

  throw new FetchRetrierUnreachableError();
};
