/**
 * Structured JSON logs. Every `meta` object and every string field is passed
 * through a recursive redactor before `JSON.stringify`, so a caller that
 * accidentally logs a query, a JWT, or a phone number does not persist it.
 */

type LogLevel = "error" | "warn" | "info";

interface LogPayload {
  level: LogLevel;
  event: string;
  message: string;
  timestamp: string;
  stack?: string;
  meta?: Record<string, unknown>;
}

const SENSITIVE_KEY_RE =
  /^(authorization|token|secret|password|cookie|query|content|body|phone|phonenumber|access_token|refresh_token|api_key|apikey|rawbody|jwt)$/i;

const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const BEARER_RE = /bearer\s+[A-Za-z0-9._\-+=/]+/gi;
const IL_MOBILE_RE = /\b0[5-7]\d{8}\b/g;
const E164_IL_RE = /\+?972[-.\s]?\d{1,2}[-.\s]?\d{7}\b/g;
const E164_RE = /\+\d{10,15}\b/g;

function redactString(value: string): string {
  return value
    .replace(JWT_RE, "[redacted-jwt]")
    .replace(BEARER_RE, "Bearer [redacted]")
    .replace(E164_IL_RE, "[redacted-phone]")
    .replace(IL_MOBILE_RE, "[redacted-phone]")
    .replace(E164_RE, "[redacted-phone]");
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? "[redacted]" : redactValue(entry, seen);
  }
  return out;
}

function serializeError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return { message: redactString(err.message), stack: err.stack ? redactString(err.stack) : undefined };
  }
  return { message: redactString(String(err)) };
}

function emit(payload: LogPayload): void {
  const seen = new WeakSet<object>();
  const safe: LogPayload = {
    ...payload,
    message: redactString(payload.message),
    stack: payload.stack ? redactString(payload.stack) : undefined,
    meta: payload.meta
      ? (redactValue(payload.meta, seen) as Record<string, unknown>)
      : undefined,
  };
  const line = JSON.stringify(safe);
  if (payload.level === "error") {
    console.error(line);
    return;
  }
  if (payload.level === "warn") {
    console.warn(line);
    return;
  }
  console.log(line);
}

export function logError(
  event: string,
  err: unknown,
  meta?: Record<string, unknown>
): void {
  const { message, stack } = serializeError(err);
  emit({
    level: "error",
    event,
    message,
    timestamp: new Date().toISOString(),
    stack,
    meta,
  });
}

export function logWarn(event: string, message: string, meta?: Record<string, unknown>): void {
  emit({
    level: "warn",
    event,
    message,
    timestamp: new Date().toISOString(),
    meta,
  });
}

export function logInfo(event: string, message: string, meta?: Record<string, unknown>): void {
  emit({
    level: "info",
    event,
    message,
    timestamp: new Date().toISOString(),
    meta,
  });
}
