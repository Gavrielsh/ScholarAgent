/**
 * Next.js startup hook.
 *
 * This process is a PRODUCER ONLY. It verifies webhook signatures, claims the
 * message id in Redis, enqueues, and ACKs — it must never consume the queue.
 *
 * A `createWhatsAppIncomingWorker()` call used to live here. That was wrong in
 * three separate ways, and none of them are obvious from reading this file:
 *
 *  1. docker-compose runs `app` beside the workers, so an in-process consumer
 *     made a second consumer and real concurrency was 2x the configured value —
 *     silently doubling load on Postgres and the LLM provider.
 *  2. Only scripts/workers/worker_main.ts installs signal handlers, so the in-process
 *     worker was SIGKILLed mid-job on every deploy, leaving jobs to stall out.
 *  3. On Vercel this hook runs per lambda instance, spawning a consumer that is
 *     frozen the moment the HTTP response is returned — the job is picked up,
 *     the lock is held, and nothing progresses until it stalls.
 *
 * Chat and documents now run in their own processes. Start them with
 * `npm run worker:chat` and `npm run worker:doc`.
 */
export async function register(): Promise<void> {
  // Intentionally empty. Do not start queue consumers, cron loops, or any other
  // background work here — see the note above.
}
