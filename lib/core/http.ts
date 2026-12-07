// HTTP plumbing: hard deadlines for every outbound HTTP call, and a bounded
// read of inbound request bodies (see "Inbound request bodies" below).
//
// Outbound: hard deadlines.
//
// Node's global fetch has NO default timeout. A half-open socket (load-balancer
// silently dropping a connection, an LLM provider stalling mid-stream) hangs the
// awaiting promise forever, which in the BullMQ worker means the job never
// settles, its lock is renewed indefinitely, and one of the N concurrency slots
// is gone until the process restarts. Every fetch in this codebase must go
// through one of the helpers below.

import { parsePositiveInt } from "@/lib/core/env";

const DEFAULT_HTTP_TIMEOUT_MS = parsePositiveInt(process.env.HTTP_DEFAULT_TIMEOUT_MS, 15_000);

/** Thrown when *our* deadline fired. Retryable: the peer was just too slow. */
export class HttpTimeoutError extends Error {
  readonly target: string;
  readonly timeoutMs: number;

  constructor(target: string, timeoutMs: number) {
    super(`HTTP request to ${target} timed out after ${timeoutMs}ms.`);
    this.name = "HttpTimeoutError";
    this.target = target;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Thrown when the *caller's* signal aborted (job deadline, worker shutdown).
 * NOT retryable in-process — the surrounding unit of work is already cancelled,
 * so retrying here would just race the shutdown.
 */
export class HttpAbortedError extends Error {
  readonly target: string;

  constructor(target: string) {
    super(`HTTP request to ${target} was aborted by the caller.`);
    this.name = "HttpAbortedError";
    this.target = target;
  }
}

export function isHttpTimeoutError(err: unknown): err is HttpTimeoutError {
  return err instanceof HttpTimeoutError;
}

export function isHttpAbortedError(err: unknown): err is HttpAbortedError {
  return err instanceof HttpAbortedError;
}

/**
 * True for any abort-shaped failure, including a bare `AbortError` from
 * undici that escaped our own classification (e.g. a signal we did not create).
 */
export function isAbortError(err: unknown): boolean {
  if (isHttpTimeoutError(err) || isHttpAbortedError(err)) return true;
  return err instanceof Error && err.name === "AbortError";
}

/**
 * Strips the query string before a URL is put in an error message or log line.
 *
 * This is not cosmetic: the Gemini endpoints carry the API key as `?key=...`,
 * so echoing a raw request URL into an exception would leak a live credential
 * into logs, Langfuse traces, and any error reporter downstream.
 */
function redactUrl(url: string): string {
  const cut = url.indexOf("?");
  return cut === -1 ? url : `${url.slice(0, cut)}?<redacted>`;
}

export interface FetchWithTimeoutOptions extends Omit<RequestInit, "signal"> {
  /** Wall-clock budget for headers **and** body. Defaults to 15s. */
  timeoutMs?: number;
  /**
   * Upstream cancellation (BullMQ job deadline, worker shutdown). Aborting it
   * aborts the in-flight request immediately instead of waiting out `timeoutMs`.
   */
  signal?: AbortSignal | null;
  /** Safe identifier for errors/logs. Defaults to the query-stripped URL. */
  label?: string;
}

interface Deadline {
  signal: AbortSignal;
  /** Distinguishes "we timed out" from "the caller cancelled us". */
  timedOut: () => boolean;
  dispose: () => void;
}

/**
 * One AbortController fed by two independent sources: our timer and the
 * caller's signal.
 *
 * `AbortSignal.any` would express this natively but is only available from Node
 * 20.3, and this same module is bundled into the Next.js edge-adjacent build, so
 * the listener is wired manually. The listener MUST be removed in `dispose` —
 * a single long-lived job signal wraps many sequential fetches, and leaking one
 * listener per fetch trips Node's MaxListenersExceededWarning and retains every
 * dead controller for the life of the job.
 */
function createDeadline(timeoutMs: number, external?: AbortSignal | null): Deadline {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  // Never let a pending request timer by itself hold the process open while the
  // worker is draining on SIGTERM.
  timer.unref?.();

  const onExternalAbort = (): void => controller.abort();

  if (external) {
    // Already-aborted signals never emit "abort" again — check before subscribing.
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function classifyAbort(
  err: unknown,
  deadline: Deadline,
  external: AbortSignal | null | undefined,
  target: string,
  timeoutMs: number
): Error {
  // Order matters: our own timeout is checked first so a job deadline that
  // happens to expire in the same tick is not misreported as a slow peer.
  if (deadline.timedOut()) return new HttpTimeoutError(target, timeoutMs);
  if (external?.aborted) return new HttpAbortedError(target);
  return err instanceof Error ? err : new Error(String(err));
}

export interface HttpTextResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  /** Fully buffered response body. Always read — never left dangling. */
  body: string;
}

/**
 * The helper every caller in this repo should use.
 *
 * `fetch` resolves as soon as response *headers* arrive, so a timeout that only
 * wraps the fetch call leaves `await response.text()` unguarded — a peer can
 * send `200 OK` and then stall the body forever. Here a single deadline spans
 * both phases, and the body is always drained so undici can release the socket
 * back to the pool instead of leaking it.
 */
export async function fetchTextWithTimeout(
  url: string,
  options: FetchWithTimeoutOptions = {}
): Promise<HttpTextResponse> {
  const { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, signal: external, label, ...init } = options;
  const target = label ?? redactUrl(url);
  const deadline = createDeadline(timeoutMs, external);

  try {
    const response = await fetch(url, { ...init, signal: deadline.signal });
    const body = await response.text();
    return { ok: response.ok, status: response.status, headers: response.headers, body };
  } catch (err) {
    throw classifyAbort(err, deadline, external, target, timeoutMs);
  } finally {
    deadline.dispose();
  }
}

/** Thrown when a response body exceeded the caller's byte budget. Never retryable. */
export class HttpPayloadTooLargeError extends Error {
  readonly target: string;
  readonly maxBytes: number;

  constructor(target: string, maxBytes: number) {
    super(`Response from ${target} exceeded the ${maxBytes}-byte limit.`);
    this.name = "HttpPayloadTooLargeError";
    this.target = target;
    this.maxBytes = maxBytes;
  }
}

export function isHttpPayloadTooLargeError(err: unknown): err is HttpPayloadTooLargeError {
  return err instanceof HttpPayloadTooLargeError;
}

export interface HttpBinaryResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  /** Fully buffered response body, capped at `maxBytes`. */
  body: ArrayBuffer;
}

export interface FetchBinaryOptions extends FetchWithTimeoutOptions {
  /**
   * Hard ceiling on the buffered body. Enforced while streaming, not after, so
   * a hostile or misreported `content-length` cannot make the worker allocate
   * an unbounded buffer.
   */
  maxBytes?: number;
}

/**
 * Binary sibling of {@link fetchTextWithTimeout}: one deadline covering headers
 * **and** body, plus a streaming size cap.
 *
 * Needed because media downloads cannot go through the text helper — decoding a
 * PDF as UTF-8 corrupts it — and because a download is the one call in this
 * codebase where the body is large enough that "read it all, then check the
 * size" is itself the denial-of-service.
 */
export async function fetchBinaryWithTimeout(
  url: string,
  options: FetchBinaryOptions = {}
): Promise<HttpBinaryResponse> {
  const {
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    signal: external,
    label,
    maxBytes,
    ...init
  } = options;
  const target = label ?? redactUrl(url);
  const deadline = createDeadline(timeoutMs, external);

  try {
    const response = await fetch(url, { ...init, signal: deadline.signal });

    // Cheap pre-check. Advisory only — the streaming guard below is the one that
    // actually holds when the header lies or is absent.
    const declared = Number(response.headers.get("content-length"));
    if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpPayloadTooLargeError(target, maxBytes);
    }

    const body = await readBoundedBody(response, target, maxBytes);
    return { ok: response.ok, status: response.status, headers: response.headers, body };
  } catch (err) {
    if (isHttpPayloadTooLargeError(err)) throw err;
    throw classifyAbort(err, deadline, external, target, timeoutMs);
  } finally {
    deadline.dispose();
  }
}

async function readBoundedBody(
  response: Response,
  target: string,
  maxBytes: number | undefined
): Promise<ArrayBuffer> {
  if (!response.body) {
    return new ArrayBuffer(0);
  }

  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new HttpPayloadTooLargeError(target, maxBytes);
      }
      parts.push(value);
    }
  } catch (err) {
    // Tear the stream down instead of leaving the remainder of a large body to
    // trickle in: undici cannot return the socket to the pool until the body is
    // either fully read or explicitly cancelled.
    await reader.cancel().catch(() => undefined);
    throw err;
  }

  reader.releaseLock();

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged.buffer;
}

/**
 * Parses a JSON body that was already buffered by {@link fetchTextWithTimeout}.
 * Providers occasionally answer `200` with an HTML error page from an edge
 * proxy; surfacing that as a typed error beats a raw `SyntaxError` with no context.
 */
export function parseJsonBody<T>(body: string, target: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error(
      `${target} returned a non-JSON body (${body.length} bytes): ${body.slice(0, 200)}`
    );
  }
}

/**
 * `setTimeout` that resolves early when `signal` aborts, so retry backoffs do
 * not keep a cancelled job alive for the full delay.
 */
export function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// -------------------------------------------------------------------------
// Inbound request bodies
// -------------------------------------------------------------------------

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
