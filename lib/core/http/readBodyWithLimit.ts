/**
 * Bounded read of an incoming Request body.
 *
 * Content-Length is a fast reject only: a missing or lying header still hits
 * the stream counter. The read aborts as soon as the running total exceeds
 * `maxBytes`, so a large upload cannot fill memory before the 413.
 */

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Payload exceeds ${maxBytes} bytes.`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export function isPayloadTooLargeError(err: unknown): err is PayloadTooLargeError {
  return err instanceof PayloadTooLargeError;
}

function declaredContentLength(request: Request): number | null {
  const raw = request.headers.get("content-length");
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readRequestBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<Uint8Array> {
  const declared = declaredContentLength(request);
  if (declared !== null && declared > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already cancelled or detached.
    }
  }

  return concatChunks(chunks, total);
}

/** Rebuild a Request so `formData()` / `json()` can run on the bounded bytes. */
export function requestFromLimitedBody(request: Request, body: Uint8Array): Request {
  const headers = new Headers(request.headers);
  headers.set("content-length", String(body.byteLength));
  // Buffer is a Node BodyInit; a bare Uint8Array is not assignable under
  // the DOM lib's BufferSource generic (ArrayBuffer vs ArrayBufferLike).
  return new Request(request.url, {
    method: request.method,
    headers,
    body: body.byteLength === 0 ? undefined : Buffer.from(body),
  });
}
