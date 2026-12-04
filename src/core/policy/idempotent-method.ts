import { NonIdempotentRetry } from '../options';

/**
 * Idempotent HTTP methods from RFC 9110.
 *
 * An omitted method is treated as GET, matching `fetch`.
 */
const IDEMPOTENT_METHOD = Object.freeze({
  GET: 'GET',
  HEAD: 'HEAD',
  OPTIONS: 'OPTIONS',
  PUT: 'PUT',
  DELETE: 'DELETE',
  TRACE: 'TRACE',
} as const);

const IDEMPOTENT_METHOD_NAME: ReadonlySet<string> = new Set(Object.values(IDEMPOTENT_METHOD));

/**
 * Whether `method` is idempotent under RFC 9110.
 *
 * An omitted method is GET. Comparison is case-insensitive.
 *
 * @param method - HTTP method from `RequestInit`, or `undefined` when omitted
 * @returns `true` for GET, HEAD, OPTIONS, PUT, DELETE, and TRACE
 */
export const isIdempotentMethod = (method: string | undefined): boolean => {
  const normalized = (method ?? IDEMPOTENT_METHOD.GET).toUpperCase();
  return IDEMPOTENT_METHOD_NAME.has(normalized);
};

/**
 * Whether a retriable failure may send this method again.
 *
 * {@link NonIdempotentRetry.ALLOW} permits every method. Otherwise only an idempotent method
 * may be sent again.
 *
 * @param method - HTTP method from `RequestInit`, or `undefined` when omitted
 * @param nonIdempotentRetry - Caller policy for non-idempotent methods
 * @returns `true` when another attempt may use this method
 */
export const allowsMethodRetry = (
  method: string | undefined,
  nonIdempotentRetry: NonIdempotentRetry,
): boolean => {
  if (nonIdempotentRetry === NonIdempotentRetry.ALLOW) {
    return true;
  }
  return isIdempotentMethod(method);
};
