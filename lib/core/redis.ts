import Redis, { type RedisOptions } from "ioredis";

import { logError } from "@/lib/core/logger";

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const DEFAULT_REDIS_URL = "redis://127.0.0.1:6379";

/**
 * Thrown when REDIS_URL cannot be parsed, almost always because a password
 * containing `@ : / # ? %` was pasted in without encodeURIComponent.
 */
export class RedisUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisUrlError";
  }
}

/**
 * Rejects a REDIS_URL whose userinfo is not URL-encoded.
 *
 * WHATWG URL splits authority on the *last* `@`, so
 * `redis://sa_web:p@ss@127.0.0.1:6379` parses as user `sa_web:p`, host `ss` —
 * a silent misconfiguration. More than one `@` in the authority is that bug.
 * A URL constructor failure is the same class of error (`/` or `#` in the
 * password, a bare `%`). Callers must encode with encodeURIComponent.
 *
 * Compose interpolates raw `REDIS_*_PASSWORD` into `REDIS_PASSWORD` (not into
 * the URL) so special characters there are fine. This check is for REDIS_URL
 * and the role URLs (REDIS_CHAT_WORKER_URL / REDIS_DOC_WORKER_URL) only.
 */
export function assertRedisUrlPasswordEncoding(url: string): void {
  const stripped = url.replace(/^rediss?:\/\//i, "");
  const authority = stripped.split("/")[0]?.split("?")[0]?.split("#")[0] ?? "";
  const atCount = (authority.match(/@/g) ?? []).length;
  if (atCount > 1) {
    throw new RedisUrlError(
      "REDIS_URL password must be URL-encoded with encodeURIComponent. " +
        "Reserved characters include @ : / # ? %. " +
        `The authority contains ${atCount} '@' characters (expected 0 or 1).`
    );
  }

  try {
    // eslint-disable-next-line no-new
    new URL(url);
  } catch (err) {
    throw new RedisUrlError(
      "REDIS_URL is not a valid URL. If the password contains reserved " +
        "characters (@ : / # ? %), encode it with encodeURIComponent. " +
        (err instanceof Error ? err.message : String(err))
    );
  }
}

export interface RedisConnectionSettings {
  url: string;
  username?: string;
  password?: string;
}

/**
 * Shared Redis connection settings for the ioredis client and BullMQ.
 *
 * `REDIS_USERNAME` / `REDIS_PASSWORD` override userinfo in `REDIS_URL` when
 * set, which is how compose passes fail-closed passwords without embedding
 * them in the URL.
 */
export function resolveRedisConnection(): RedisConnectionSettings {
  const url = process.env.REDIS_URL?.trim() || DEFAULT_REDIS_URL;
  assertRedisUrlPasswordEncoding(url);
  const username = process.env.REDIS_USERNAME?.trim() || undefined;
  const password = process.env.REDIS_PASSWORD?.trim() || undefined;
  return { url, username, password };
}

function ioredisAuthOptions(settings: RedisConnectionSettings): Pick<RedisOptions, "username" | "password"> {
  const opts: Pick<RedisOptions, "username" | "password"> = {};
  if (settings.username) opts.username = settings.username;
  if (settings.password) opts.password = settings.password;
  return opts;
}

let redisClient: Redis | null = null;

function createRedisClient(): Redis {
  const settings = resolveRedisConnection();
  // Finite retries: this client is used by the webhook claim path and admin
  // session flags. `maxRetriesPerRequest: null` is reserved for BullMQ
  // (lib/core/queue.ts) so a hung SET NX cannot block Meta's ACK window.
  const client = new Redis(settings.url, {
    ...ioredisAuthOptions(settings),
    maxRetriesPerRequest: 3,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  client.on("error", (err) => {
    logError("redis_client_error", err);
  });

  return client;
}

/** Shared Redis connection for idempotency keys and admin session flags. */
export function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = createRedisClient();
  }
  return redisClient;
}

export async function closeRedisClient(): Promise<void> {
  if (!redisClient) return;
  const client = redisClient;
  redisClient = null;
  await client.quit();
}

// ---------------------------------------------------------------------------
// WhatsApp message idempotency
// ---------------------------------------------------------------------------

const KEY_PREFIX = "wa:idempotency:";
const TTL_SECONDS = 30 * 60;

function idempotencyKey(messageId: string): string {
  return `${KEY_PREFIX}${messageId}`;
}

/**
 * Atomically claims a WhatsApp message id for processing (SET NX + TTL).
 *
 * The webhook no longer calls this. whatsapp_inbox.message_id is the accept
 * record. The helpers stay because the Redis ACL still allows sa_web to write
 * wa:idempotency:*, and removing that pattern is a separate change.
 *
 * Returns true when this instance won the claim; false if already claimed or processed.
 */
export async function tryClaimWhatsAppMessage(messageId: string): Promise<boolean> {
  const result = await getRedisClient().set(
    idempotencyKey(messageId),
    "1",
    "EX",
    TTL_SECONDS,
    "NX"
  );
  return result === "OK";
}

/** Releases a claim so BullMQ retries or a failed enqueue can be retried by Meta. */
export async function releaseWhatsAppMessageClaim(messageId: string): Promise<void> {
  await getRedisClient().del(idempotencyKey(messageId));
}

// ---------------------------------------------------------------------------
// JSON session values
// ---------------------------------------------------------------------------

export async function getSessionValue(key: string): Promise<string | null> {
  return getRedisClient().get(key);
}

export async function setSessionValue(
  key: string,
  value: string,
  ttlSeconds: number
): Promise<void> {
  await getRedisClient().set(key, value, "EX", ttlSeconds);
}

export async function deleteSessionValue(key: string): Promise<void> {
  await getRedisClient().del(key);
}

export async function expireSessionValue(key: string, ttlSeconds: number): Promise<void> {
  await getRedisClient().expire(key, ttlSeconds);
}
