/**
 * Whether `body` can be sent on more than one `fetch` call.
 *
 * A string, blob, form data, URL search params, array buffer, or binary view can be read again.
 * An omitted or null body can be sent again. A readable stream is consumed by the first request,
 * and any other value is treated as single-use. The body is not buffered.
 *
 * @param body - `RequestInit.body`, or `undefined` when omitted
 * @returns `true` when another attempt can send the same value
 */
export const isReusableBody = (body: RequestInit['body']): boolean => {
  if (body == null) {
    return true;
  }
  if (typeof body === 'string') {
    return true;
  }
  if (body instanceof URLSearchParams) {
    return true;
  }
  if (body instanceof Blob) {
    return true;
  }
  if (body instanceof FormData) {
    return true;
  }
  if (body instanceof ArrayBuffer) {
    return true;
  }
  if (ArrayBuffer.isView(body)) {
    return true;
  }
  return false;
};
