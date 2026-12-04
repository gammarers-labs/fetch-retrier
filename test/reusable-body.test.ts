import { isReusableBody } from '../src/core/http/reusable-body';

describe('isReusableBody', () => {
  it.each([
    ['omitted', () => undefined, true],
    ['null', () => null, true],
    ['string', () => 'text', true],
    ['empty string', () => '', true],
    ['URLSearchParams', () => new URLSearchParams('a=1'), true],
    ['Blob', () => new Blob(['x']), true],
    ['File', () => new File(['x'], 'a.txt'), true],
    ['FormData', () => {
      const form = new FormData();
      form.append('a', 'b');
      return form;
    }, true],
    ['ArrayBuffer', () => new ArrayBuffer(8), true],
    ['Uint8Array', () => new Uint8Array([1, 2]), true],
    ['DataView', () => new DataView(new ArrayBuffer(4)), true],
    ['Buffer', () => Buffer.from('hi'), true],
    ['ReadableStream', () => new ReadableStream(), false],
    ['locked ReadableStream', () => {
      const stream = new ReadableStream();
      stream.getReader();
      return stream;
    }, false],
    // SharedArrayBuffer and a plain object are outside RequestInit['body']. The casts lock the fail-closed result.
    ['SharedArrayBuffer', () => new SharedArrayBuffer(8) as unknown as RequestInit['body'], false],
    ['plain object', () => ({}) as unknown as RequestInit['body'], false],
  ])('%s', (_label, createBody, expected) => {
    expect(isReusableBody(createBody())).toBe(expected);
  });
});
