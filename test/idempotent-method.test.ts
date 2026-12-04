import { NonIdempotentRetry } from '../src';
import { allowsMethodRetry, isIdempotentMethod } from '../src/core/policy/idempotent-method';

describe('isIdempotentMethod', () => {
  it.each([
    ['omitted', undefined, true],
    ['GET', 'GET', true],
    ['get', 'get', true],
    ['HEAD', 'HEAD', true],
    ['OPTIONS', 'OPTIONS', true],
    ['PUT', 'PUT', true],
    ['put', 'put', true],
    ['DELETE', 'DELETE', true],
    ['TRACE', 'TRACE', true],
    ['POST', 'POST', false],
    ['post', 'post', false],
    ['PATCH', 'PATCH', false],
    ['CONNECT', 'CONNECT', false],
    ['SEARCH', 'SEARCH', false],
    ['empty', '', false],
  ] as const)('%s', (_label, method, expected) => {
    expect(isIdempotentMethod(method)).toBe(expected);
  });
});

describe('allowsMethodRetry', () => {
  it('accepts the exported union in a type position', () => {
    const policy: NonIdempotentRetry = NonIdempotentRetry.DENY;
    expect(allowsMethodRetry('POST', policy)).toBe(false);
  });

  it.each([
    ['GET deny', 'GET', NonIdempotentRetry.DENY, true],
    ['omitted deny', undefined, NonIdempotentRetry.DENY, true],
    ['POST deny', 'POST', NonIdempotentRetry.DENY, false],
    ['post deny', 'post', NonIdempotentRetry.DENY, false],
    ['PATCH deny', 'PATCH', NonIdempotentRetry.DENY, false],
    ['POST allow', 'POST', NonIdempotentRetry.ALLOW, true],
    ['PATCH allow', 'PATCH', NonIdempotentRetry.ALLOW, true],
    ['SEARCH allow', 'SEARCH', NonIdempotentRetry.ALLOW, true],
  ] as const)('%s', (_label, method, policy, expected) => {
    expect(allowsMethodRetry(method, policy)).toBe(expected);
  });
});
