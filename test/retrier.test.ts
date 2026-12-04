import {
  DEFAULT_RETRYABLE_HTTP_STATUSES,
  defaultShouldRetry,
  fetchRetrier,
  FetchRetrierAbortError,
  FetchRetrierAlreadyAbortedError,
  FetchRetrierBodyNotReusableError,
  FetchRetrierError,
  FetchRetrierHttpError,
  FetchRetrierInvalidOptionsError,
  FetchRetrierNetworkError,
  FetchRetrierUnreachableError,
  NonIdempotentRetry,
  parseRetryAfterMs,
  RequestOptions,
} from '../src';
import { isLastAttempt } from '../src/core/retry-predicates';

jest.mock('../src/core/retry-predicates', () => {
  const actual = jest.requireActual('../src/core/retry-predicates') as typeof import('../src/core/retry-predicates');
  return {
    ...actual,
    isLastAttempt: jest.fn((attempt: number, retries: number) => actual.isLastAttempt(attempt, retries)),
  };
});

const baseOptions: RequestOptions = {
  retries: 3,
  timeoutMs: 5000,
  baseBackoffMs: 10,
};

const headersWith = (entries: Record<string, string>): Headers => {
  return {
    get: (name: string): string | null => {
      const key = Object.keys(entries).find((k) => k.toLowerCase() === name.toLowerCase());
      return key === undefined ? null : entries[key];
    },
  } as Headers;
};

/**
 * Stays pending until the per-attempt `signal` aborts, then rejects with `AbortError`.
 * Used to exercise `onExternalAbort` while a request is in flight.
 */
const hangingFetchUntilAbort = (
  _url: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> => {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal == null) {
      reject(new Error('Missing abort signal'));
      return;
    }

    signal.addEventListener('abort', () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
};

const lastFetchSignal = (): AbortSignal | undefined => {
  const fetchMock = globalThis.fetch as jest.MockedFunction<typeof fetch>;
  const init = fetchMock.mock.calls[0]?.[1];
  const signal = init?.signal;
  if (signal == null) {
    return undefined;
  }
  return signal;
};

describe('fetchRetrier', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.mocked(isLastAttempt).mockImplementation((attempt: number, retries: number) => attempt === retries);
  });

  it('should return the response when res.ok is true', async () => {
    const mockRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve('ok'),
    } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    const res = await fetchRetrier('https://example.com', baseOptions);

    expect(res).toBe(mockRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledWith('https://example.com', {
      signal: expect.any(AbortSignal),
    });
  });

  it('should pass headers option to fetch', async () => {
    const mockRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    await fetchRetrier('https://example.com', {
      ...baseOptions,
      headers: { 'X-Custom': 'value', 'Authorization': 'Bearer token' },
    });

    expect(globalThis.fetch).toHaveBeenCalledWith('https://example.com', {
      headers: { 'X-Custom': 'value', 'Authorization': 'Bearer token' },
      signal: expect.any(AbortSignal),
    });
  });

  it('should succeed after retry when status is 429', async () => {
    const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const res = await fetchRetrier('https://example.com', baseOptions);

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE'])(
    'should retry idempotent method %s on 429',
    async (method) => {
      const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
      const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
      globalThis.fetch = jest
        .fn()
        .mockResolvedValueOnce(retryRes)
        .mockResolvedValueOnce(successRes);

      const res = await fetchRetrier('https://example.com', {
        ...baseOptions,
        init: { method },
      });

      expect(res).toBe(successRes);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['POST', 'post', 'PATCH', 'CONNECT', 'SEARCH'])(
    'should not retry non-idempotent method %s on 429',
    async (method) => {
      const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
      globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

      let caught: unknown;
      try {
        await fetchRetrier('https://example.com', {
          ...baseOptions,
          init: { method, body: '{"n":1}' },
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(FetchRetrierHttpError);
      expect((caught as FetchRetrierHttpError).status).toBe(429);
      expect((caught as FetchRetrierHttpError).body).toBe('rate limited');
      expect((caught as FetchRetrierHttpError).message).toBe('HTTP 429');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('should not wait before failing POST on 429', async () => {
    jest.useFakeTimers();
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 60000,
      init: { method: 'POST' },
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(FetchRetrierHttpError);
    await jest.advanceTimersByTimeAsync(0);
    await assertion;

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should retry POST on 429 when non-idempotent retry is allowed', async () => {
    const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const res = await fetchRetrier('https://example.com', {
      ...baseOptions,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: '{"n":1}' },
    });

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should not retry a readable stream body on 429', async () => {
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        nonIdempotentRetry: NonIdempotentRetry.ALLOW,
        init: { method: 'POST', body: new ReadableStream() },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect((caught as FetchRetrierBodyNotReusableError).message).toBe('Request body cannot be reused for retry');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should not wait before failing a readable stream body on 429', async () => {
    jest.useFakeTimers();
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 60000,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: new ReadableStream() },
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    await jest.advanceTimersByTimeAsync(0);
    await assertion;

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should not retry a readable stream body on an idempotent method', async () => {
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    await expect(fetchRetrier('https://example.com', {
      ...baseOptions,
      init: { body: new ReadableStream() },
    })).rejects.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should not retry a readable stream body on timeout', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    globalThis.fetch = jest.fn().mockRejectedValue(abortError);

    await expect(fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: new ReadableStream() },
    })).rejects.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should not retry a readable stream body on a network error', async () => {
    globalThis.fetch = jest.fn().mockRejectedValue(new TypeError('fetch failed'));

    await expect(fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: new ReadableStream() },
    })).rejects.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should throw the HTTP error on the last attempt when the body is a readable stream', async () => {
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        retries: 1,
        nonIdempotentRetry: NonIdempotentRetry.ALLOW,
        init: { method: 'POST', body: new ReadableStream() },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect(caught).not.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect((caught as FetchRetrierHttpError).message).toBe('HTTP 429');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should throw the HTTP error when the method blocks retry and the body is a readable stream', async () => {
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        init: { method: 'POST', body: new ReadableStream() },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect(caught).not.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect((caught as FetchRetrierHttpError).message).toBe('HTTP 429');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should throw a non-retriable HTTP error for a readable stream body on 400', async () => {
    const badRes = { ok: false, status: 400, text: () => Promise.resolve('bad request') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(badRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        nonIdempotentRetry: NonIdempotentRetry.ALLOW,
        init: { method: 'POST', body: new ReadableStream() },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect(caught).not.toBeInstanceOf(FetchRetrierBodyNotReusableError);
    expect((caught as FetchRetrierHttpError).message).toBe('Non-retriable HTTP error: 400');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should return the response when a readable stream body succeeds', async () => {
    const mockRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    const res = await fetchRetrier('https://example.com', {
      ...baseOptions,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: new ReadableStream() },
    });

    expect(res).toBe(mockRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should retry a Uint8Array body on 429 when non-idempotent retry is allowed', async () => {
    const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    const retryRes = { ok: false, status: 429, text: () => Promise.resolve('rate limited') } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const res = await fetchRetrier('https://example.com', {
      ...baseOptions,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: new Uint8Array([1, 2]) },
    });

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should throw FetchRetrierAlreadyAbortedError when a readable stream body is aborted in flight', async () => {
    globalThis.fetch = jest.fn(hangingFetchUntilAbort);
    const controller = new AbortController();

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      baseBackoffMs: 0,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST', body: new ReadableStream() },
      signal: controller.signal,
    });

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should throw a non-retriable HTTP error for POST 400', async () => {
    const badRes = { ok: false, status: 400, text: () => Promise.resolve('bad request') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(badRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        init: { method: 'POST' },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect((caught as FetchRetrierHttpError).message).toBe('Non-retriable HTTP error: 400');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should not retry POST on timeout', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    globalThis.fetch = jest.fn().mockRejectedValue(abortError);

    await expect(fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      init: { method: 'POST' },
    })).rejects.toThrow(FetchRetrierAbortError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should retry POST on timeout when non-idempotent retry is allowed', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    globalThis.fetch = jest.fn().mockRejectedValue(abortError);

    await expect(fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      nonIdempotentRetry: NonIdempotentRetry.ALLOW,
      init: { method: 'POST' },
    })).rejects.toThrow(FetchRetrierAbortError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should not retry POST on a network error', async () => {
    const cause = new TypeError('fetch failed');
    globalThis.fetch = jest.fn().mockRejectedValue(cause);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        retries: 2,
        init: { method: 'POST' },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierNetworkError);
    expect((caught as FetchRetrierNetworkError).cause).toBe(cause);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should retry POST on a network error when non-idempotent retry is allowed', async () => {
    const cause = new TypeError('fetch failed');
    globalThis.fetch = jest.fn().mockRejectedValue(cause);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        retries: 2,
        nonIdempotentRetry: NonIdempotentRetry.ALLOW,
        init: { method: 'POST' },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(FetchRetrierNetworkError);
    expect((caught as FetchRetrierNetworkError).cause).toBe(cause);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should throw FetchRetrierAlreadyAbortedError when POST is aborted in flight with retries remaining', async () => {
    globalThis.fetch = jest.fn(hangingFetchUntilAbort);
    const controller = new AbortController();

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      baseBackoffMs: 0,
      init: { method: 'POST' },
      signal: controller.signal,
    });
    const attemptSignal = lastFetchSignal();

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(attemptSignal?.aborted).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should retry on default retriable status codes', async () => {
    for (const status of DEFAULT_RETRYABLE_HTTP_STATUSES) {
      globalThis.fetch = originalFetch;
      const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
      const retryRes = { ok: false, status, text: () => Promise.resolve('error') } as unknown as Response;
      globalThis.fetch = jest
        .fn()
        .mockResolvedValueOnce(retryRes)
        .mockResolvedValueOnce(successRes);

      const res = await fetchRetrier('https://example.com', baseOptions);

      expect(res).toBe(successRes);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    }
  });

  it('should extend defaultShouldRetry with additional status codes', async () => {
    const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    const retryRes = { ok: false, status: 418, text: () => Promise.resolve('teapot') } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const res = await fetchRetrier('https://example.com', {
      ...baseOptions,
      shouldRetry: (response, body) => defaultShouldRetry(response, body) || response.status === 418,
    });

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should throw FetchRetrierHttpError after max retries on retriable status', async () => {
    const retryRes = { ok: false, status: 503, text: () => Promise.resolve('unavailable') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', { ...baseOptions, retries: 2 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect((caught as FetchRetrierHttpError).status).toBe(503);
    expect((caught as FetchRetrierHttpError).body).toBe('unavailable');
    expect((caught as FetchRetrierHttpError).message).toBe('HTTP 503');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should throw FetchRetrierHttpError immediately on non-retriable status (e.g. 4xx)', async () => {
    const badRes = { ok: false, status: 400, text: () => Promise.resolve('bad request') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(badRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', baseOptions);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect((caught as FetchRetrierHttpError).status).toBe(400);
    expect((caught as FetchRetrierHttpError).body).toBe('bad request');
    expect((caught as FetchRetrierHttpError).message).toBe('Non-retriable HTTP error: 400');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should use custom shouldRetry predicate', async () => {
    const retryRes = { ok: false, status: 418, text: () => Promise.resolve('teapot') } as unknown as Response;
    const successRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const shouldRetry = jest.fn((res: Response) => res.status === 418);

    const res = await fetchRetrier('https://example.com', {
      ...baseOptions,
      shouldRetry,
    });

    expect(res).toBe(successRes);
    expect(shouldRetry).toHaveBeenCalledWith(retryRes, 'teapot');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should throw without retry when custom shouldRetry returns false', async () => {
    const retryRes = { ok: false, status: 503, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', {
        ...baseOptions,
        shouldRetry: () => false,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FetchRetrierHttpError);
    expect((caught as FetchRetrierHttpError).status).toBe(503);
    expect((caught as FetchRetrierHttpError).body).toBe('');
    expect((caught as FetchRetrierHttpError).message).toBe('Non-retriable HTTP error: 503');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should retry on timeout (AbortError) and throw FetchRetrierAbortError after last attempt', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    globalThis.fetch = jest.fn().mockRejectedValue(abortError);

    await expect(fetchRetrier('https://example.com', { ...baseOptions, retries: 2 })).rejects.toThrow(
      FetchRetrierAbortError,
    );
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should retry on TypeError (network error) and throw FetchRetrierNetworkError after last attempt', async () => {
    const cause = new TypeError('fetch failed');
    globalThis.fetch = jest.fn().mockRejectedValue(cause);

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', { ...baseOptions, retries: 2 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FetchRetrierNetworkError);
    expect((caught as FetchRetrierNetworkError).cause).toBe(cause);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it('should throw FetchRetrierAlreadyAbortedError when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    globalThis.fetch = jest.fn();

    await expect(
      fetchRetrier('https://example.com', { ...baseOptions, signal: controller.signal }),
    ).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(0);
  });

  it('should abort the in-flight request and throw FetchRetrierAbortError on last-attempt external abort', async () => {
    globalThis.fetch = jest.fn(hangingFetchUntilAbort);
    const controller = new AbortController();

    // fetchRetrier awaits fetch before returning, so the listener is already attached.
    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 1,
      signal: controller.signal,
    });
    const attemptSignal = lastFetchSignal();

    controller.abort();

    let caught: unknown;
    try {
      await promise;
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FetchRetrierAbortError);
    expect(caught).not.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(attemptSignal?.aborted).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should throw FetchRetrierAlreadyAbortedError when aborted in flight with retries remaining', async () => {
    globalThis.fetch = jest.fn(hangingFetchUntilAbort);
    const controller = new AbortController();

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      baseBackoffMs: 0,
      signal: controller.signal,
    });
    const attemptSignal = lastFetchSignal();

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(attemptSignal?.aborted).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should skip backoff when aborted in flight with retries remaining', async () => {
    jest.useFakeTimers();
    globalThis.fetch = jest.fn(hangingFetchUntilAbort);
    const controller = new AbortController();

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      baseBackoffMs: 60000,
      signal: controller.signal,
    });
    const attemptSignal = lastFetchSignal();

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(attemptSignal?.aborted).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should end a Retry-After wait when the signal aborts', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': '3' }),
    } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      signal: controller.signal,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should end a full jitter wait after a network error when the signal aborts', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const controller = new AbortController();
    globalThis.fetch = jest.fn().mockRejectedValue(new TypeError('network'));

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 2,
      baseBackoffMs: 1000,
      signal: controller.signal,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(FetchRetrierAlreadyAbortedError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should pass init options (method, body, credentials) to fetch', async () => {
    const mockRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    const body = JSON.stringify({ name: 'test' });
    await fetchRetrier('https://example.com/items', {
      ...baseOptions,
      init: {
        method: 'POST',
        body,
        credentials: 'include',
        redirect: 'follow',
      },
    });

    expect(globalThis.fetch).toHaveBeenCalledWith('https://example.com/items', {
      method: 'POST',
      body,
      credentials: 'include',
      redirect: 'follow',
      signal: expect.any(AbortSignal),
    });
  });

  it('should let top-level headers override init.headers', async () => {
    const mockRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    await fetchRetrier('https://example.com', {
      ...baseOptions,
      init: {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain' },
      },
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': '1' },
    });

    expect(globalThis.fetch).toHaveBeenCalledWith('https://example.com', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': '1' },
      signal: expect.any(AbortSignal),
    });
  });

  it('should throw other errors immediately without retry', async () => {
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('Something else'));

    await expect(fetchRetrier('https://example.com', baseOptions)).rejects.toThrow('Something else');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should throw FetchRetrierUnreachableError when the attempt loop ends without a response', async () => {
    jest.useFakeTimers();
    jest.mocked(isLastAttempt).mockReturnValue(false);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(retryRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      retries: 1,
      baseBackoffMs: 0,
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(FetchRetrierUnreachableError);
    await jest.advanceTimersByTimeAsync(0);
    await assertion;

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['retries', { retries: 0 }, 'retries must be an integer >= 1'],
    ['retries (negative)', { retries: -1 }, 'retries must be an integer >= 1'],
    ['retries (NaN)', { retries: Number.NaN }, 'retries must be an integer >= 1'],
    ['retries (Infinity)', { retries: Number.POSITIVE_INFINITY }, 'retries must be an integer >= 1'],
    ['retries (decimal)', { retries: 1.5 }, 'retries must be an integer >= 1'],
    ['timeoutMs (zero)', { timeoutMs: 0 }, 'timeoutMs must be an integer > 0'],
    ['timeoutMs (negative)', { timeoutMs: -100 }, 'timeoutMs must be an integer > 0'],
    ['timeoutMs (NaN)', { timeoutMs: Number.NaN }, 'timeoutMs must be an integer > 0'],
    ['timeoutMs (Infinity)', { timeoutMs: Number.POSITIVE_INFINITY }, 'timeoutMs must be an integer > 0'],
    ['timeoutMs (decimal)', { timeoutMs: 1.5 }, 'timeoutMs must be an integer > 0'],
    ['baseBackoffMs (negative)', { baseBackoffMs: -1 }, 'baseBackoffMs must be an integer >= 0'],
    ['baseBackoffMs (NaN)', { baseBackoffMs: Number.NaN }, 'baseBackoffMs must be an integer >= 0'],
    ['baseBackoffMs (Infinity)', { baseBackoffMs: Number.POSITIVE_INFINITY }, 'baseBackoffMs must be an integer >= 0'],
    ['baseBackoffMs (decimal)', { baseBackoffMs: 1.5 }, 'baseBackoffMs must be an integer >= 0'],
    ['maxBackoffMs (negative)', { maxBackoffMs: -1 }, 'maxBackoffMs must be an integer >= 0'],
    ['maxBackoffMs (NaN)', { maxBackoffMs: Number.NaN }, 'maxBackoffMs must be an integer >= 0'],
    ['maxBackoffMs (Infinity)', { maxBackoffMs: Number.POSITIVE_INFINITY }, 'maxBackoffMs must be an integer >= 0'],
    ['maxBackoffMs (decimal)', { maxBackoffMs: 1.5 }, 'maxBackoffMs must be an integer >= 0'],
    ['maxRetryAfterMs (negative)', { maxRetryAfterMs: -1 }, 'maxRetryAfterMs must be an integer >= 0'],
    ['maxRetryAfterMs (NaN)', { maxRetryAfterMs: Number.NaN }, 'maxRetryAfterMs must be an integer >= 0'],
    ['maxRetryAfterMs (Infinity)', { maxRetryAfterMs: Number.POSITIVE_INFINITY }, 'maxRetryAfterMs must be an integer >= 0'],
    ['maxRetryAfterMs (decimal)', { maxRetryAfterMs: 1.5 }, 'maxRetryAfterMs must be an integer >= 0'],
  ])('should throw FetchRetrierInvalidOptionsError for invalid %s', async (_label, overrides, message) => {
    globalThis.fetch = jest.fn();

    let caught: unknown;
    try {
      await fetchRetrier('https://example.com', { ...baseOptions, ...overrides });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FetchRetrierInvalidOptionsError);
    expect(caught).toBeInstanceOf(FetchRetrierError);
    expect(caught).not.toBeInstanceOf(TypeError);
    expect((caught as FetchRetrierInvalidOptionsError).message).toBe(message);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('should allow baseBackoffMs of 0', async () => {
    const mockRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    await fetchRetrier('https://example.com', { ...baseOptions, baseBackoffMs: 0 });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should allow maxBackoffMs of 0', async () => {
    const mockRes = { ok: true, status: 200, text: () => Promise.resolve('') } as unknown as Response;
    globalThis.fetch = jest.fn().mockResolvedValue(mockRes);

    await fetchRetrier('https://example.com', { ...baseOptions, maxBackoffMs: 0 });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('should wait Retry-After delta-seconds before HTTP retry', async () => {
    jest.useFakeTimers();
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': '3' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', baseOptions);
    await jest.advanceTimersByTimeAsync(2999);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should wait Retry-After HTTP-date before HTTP retry', async () => {
    jest.useFakeTimers();
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');
    jest.setSystemTime(now);
    const retryRes = {
      ok: false,
      status: 503,
      text: () => Promise.resolve('unavailable'),
      headers: headersWith({ 'Retry-After': 'Wed, 21 Oct 2015 07:28:02 GMT' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', baseOptions);
    await jest.advanceTimersByTimeAsync(1999);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should fall back to full jitter when Retry-After is invalid', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': 'not-a-valid-value' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    // fullJitter(100, 1) with Math.random() === 0.5 → floor(0.5 * 200) = 100
    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 100,
    });
    await jest.advanceTimersByTimeAsync(100);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should clip full jitter delay to maxBackoffMs', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({}),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    // fullJitter(100, 1) with Math.random() === 0.5 → 100, clipped to 40
    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 100,
      maxBackoffMs: 40,
    });
    await jest.advanceTimersByTimeAsync(39);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should not clip full jitter delay below maxBackoffMs', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({}),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    // fullJitter(100, 1) with Math.random() === 0.5 → 100, maxBackoffMs 200 leaves 100
    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 100,
      maxBackoffMs: 200,
    });
    await jest.advanceTimersByTimeAsync(99);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should skip jitter wait when maxBackoffMs is 0', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({}),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 100,
      maxBackoffMs: 0,
    });
    await jest.advanceTimersByTimeAsync(0);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should not clip Retry-After delay with maxBackoffMs', async () => {
    jest.useFakeTimers();
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': '3' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      maxBackoffMs: 40,
    });
    await jest.advanceTimersByTimeAsync(2999);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should clip Retry-After delta-seconds to maxRetryAfterMs', async () => {
    jest.useFakeTimers();
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': '8640000' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      maxRetryAfterMs: 40,
    });
    await jest.advanceTimersByTimeAsync(39);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should clip a far Retry-After HTTP-date to maxRetryAfterMs', async () => {
    jest.useFakeTimers();
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');
    jest.setSystemTime(now);
    const retryRes = {
      ok: false,
      status: 503,
      text: () => Promise.resolve('unavailable'),
      headers: headersWith({ 'Retry-After': 'Fri, 31 Dec 9999 23:59:59 GMT' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      maxRetryAfterMs: 40,
    });
    await jest.advanceTimersByTimeAsync(39);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should not clip Retry-After delay below maxRetryAfterMs', async () => {
    jest.useFakeTimers();
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': '3' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      maxRetryAfterMs: 5000,
    });
    await jest.advanceTimersByTimeAsync(2999);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should skip Retry-After wait when maxRetryAfterMs is 0', async () => {
    jest.useFakeTimers();
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': '3' }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      maxRetryAfterMs: 0,
    });
    await jest.advanceTimersByTimeAsync(0);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should not clip full jitter delay with maxRetryAfterMs', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({}),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    // fullJitter(100, 1) with Math.random() === 0.5 → 100, maxRetryAfterMs 40 leaves 100
    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 100,
      maxRetryAfterMs: 40,
    });
    await jest.advanceTimersByTimeAsync(99);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('should fall back to full jitter when Retry-After delta-seconds overflows', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const retryRes = {
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limited'),
      headers: headersWith({ 'Retry-After': `1${'0'.repeat(309)}` }),
    } as unknown as Response;
    const successRes = {
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
      headers: headersWith({}),
    } as unknown as Response;
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(retryRes)
      .mockResolvedValueOnce(successRes);

    // fullJitter(100, 1) with Math.random() === 0.5 → floor(0.5 * 200) = 100
    const promise = fetchRetrier('https://example.com', {
      ...baseOptions,
      baseBackoffMs: 100,
      maxRetryAfterMs: 40,
    });
    await jest.advanceTimersByTimeAsync(99);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(res).toBe(successRes);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });
});

describe('parseRetryAfterMs', () => {
  it.each([
    ['delta-seconds', '5', 1_000_000, 5000],
    ['delta-seconds zero', '0', 1_000_000, 0],
    ['delta-seconds with surrounding whitespace', ' 2 ', 1_000_000, 2000],
    ['HTTP-date in the future', 'Wed, 21 Oct 2015 07:28:05 GMT', Date.parse('Wed, 21 Oct 2015 07:28:00 GMT'), 5000],
    ['HTTP-date in the past', 'Wed, 21 Oct 2015 07:27:00 GMT', Date.parse('Wed, 21 Oct 2015 07:28:00 GMT'), 0],
  ])('should parse %s', (_label, value, nowMs, expected) => {
    expect(parseRetryAfterMs(value, { nowMs })).toBe(expected);
  });

  it('should accept a positional nowMs', () => {
    expect(parseRetryAfterMs('5', 1_000_000)).toBe(5000);
  });

  it('should default nowMs when the clock is omitted', () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('Wed, 21 Oct 2015 07:28:00 GMT'));

    expect(parseRetryAfterMs('Wed, 21 Oct 2015 07:28:05 GMT')).toBe(5000);
    expect(parseRetryAfterMs('Wed, 21 Oct 2015 07:28:05 GMT', {})).toBe(5000);

    jest.useRealTimers();
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['non-integer delta', '1.5'],
    ['negative delta', '-1'],
    ['invalid date', 'not-a-date'],
    ['overflowing delta-seconds', `1${'0'.repeat(309)}`],
  ])('should return undefined for %s', (_label, value) => {
    expect(parseRetryAfterMs(value, { nowMs: 0 })).toBeUndefined();
  });
});

describe('FetchRetrierError', () => {
  it.each([
    ['FetchRetrierAbortError', new FetchRetrierAbortError()],
    ['FetchRetrierAlreadyAbortedError', new FetchRetrierAlreadyAbortedError()],
    ['FetchRetrierBodyNotReusableError', new FetchRetrierBodyNotReusableError()],
    ['FetchRetrierHttpError', new FetchRetrierHttpError('HTTP 500', 500, '')],
    ['FetchRetrierNetworkError', new FetchRetrierNetworkError()],
    ['FetchRetrierInvalidOptionsError', new FetchRetrierInvalidOptionsError('retries must be an integer >= 1')],
    ['FetchRetrierUnreachableError', new FetchRetrierUnreachableError()],
  ])('%s is a FetchRetrierError', (_label, err) => {
    expect(err).toBeInstanceOf(FetchRetrierError);
    expect(err).toBeInstanceOf(Error);
  });

  it('AlreadyAbortedError is an AbortError', () => {
    expect(new FetchRetrierAlreadyAbortedError()).toBeInstanceOf(FetchRetrierAbortError);
  });

  it('InvalidOptionsError is not a TypeError', () => {
    expect(new FetchRetrierInvalidOptionsError('retries must be an integer >= 1')).not.toBeInstanceOf(TypeError);
  });

  it('BodyNotReusableError is not a TypeError', () => {
    expect(new FetchRetrierBodyNotReusableError()).not.toBeInstanceOf(TypeError);
  });
});
