# CLAUDE.md

Guidance for Claude Code when working in this repository.

ScholarAgent is an M.Sc. research system: a secure, four-tier (L0–L3) RAG
knowledge assistant for Hebrew-language non-profit organizations, delivered over
WhatsApp. Orchestration is **deterministic** — lexical intent routing into
bounded handlers, one generation call per turn, no autonomous tool loop.
Its central claim is that **authorization must be enforced inside PostgreSQL,
not in application code or the system prompt**. Most conventions below exist to
protect that claim — changing them silently invalidates the thesis results in
`docs/experimental_results.md`.

---

## Commands

```sh
npm test                # jest — 691 tests across 45 suites, no DB or network needed
npx tsc --noEmit        # typecheck (CI runs this before lint and tests)
npm run lint            # next lint
npm run migrate         # apply migrations/*.sql in filename order
npm run test:migrations # advisory lock + checksums on a throwaway database
npm run test:embeddings # dense retrieval never mixes embedding identities
npm run test:iterative-scan # HNSW iterative scan fills LIMIT without crossing RLS
npm run test:hebrew     # Hebrew clitics, niqqud, and punctuation stay inside RLS
npm run test:rls        # multi-table RLS matrix against live Postgres (not part of npm test)
npm run test:redis      # AOF restart survival + ACL denial against compose Redis
npm run test:workers    # chat stays responsive while document consumption is blocked
npm run dev             # Next.js app (webhook + upload routes)
npm run worker:chat     # chat queue, memory queue, sweeper; alongside dev
npm run worker:doc      # document queue only
npm run ingest          # ingest local_data/documents (--base to point elsewhere)
npm run eval:seed       # plant canaries + run positive/negative RLS controls
npm run benchmark       # Experiment 1: retrieval arms R1-R4
npm run evaluate        # Experiment 2: 4 configs x 30 queries, end-to-end
                        # deterministic groundedness is always scored; --groundedness-judge is off unless passed
npm run qrels:pool      # pool candidates for relevance judging
npm run grade:qrels     # grade the pooled judgments
npm run reconcile       # repair documents whose chunks went missing
                        #   (parent/child chunks + contextual headers, like ingest)
```

CI (`.github/workflows/ci.yml`) runs typecheck → lint → test on Node 20, then
builds both Docker images. The three check steps use `if: ${{ !cancelled() }}`
so one failure does not mask the others. A separate `security-eval-gate` job runs
the migrations, `test:rls` (multi-table RLS matrix), `test:redis` (compose Redis
with AOF + ACL), `test:workers` (chat/document isolation), and `eval:seed`
against real Postgres and Redis.

**Node.js 20.18+** is required: every `node --import tsx` script in
`package.json` passes `--env-file-if-exists=.env.local`, which loads the file
*before* the module graph evaluates (several modules read `process.env` at
module scope). Real environment variables still win over the file.

`docker compose up -d` starts **only** Postgres (pgvector/pgvector:0.8.7-pg16) and
Redis. Redis requires `REDIS_ADMIN_PASSWORD`, `REDIS_WEB_PASSWORD`,
`REDIS_CHAT_WORKER_PASSWORD` and `REDIS_DOC_WORKER_PASSWORD` in `.env`
(fail-closed, no defaults; Compose does not read `.env.local`). The `app`,
`chat-worker` and `doc-worker` services sit behind the `full` profile. One
image, two commands: chat is 512m / 1 CPU / pool 5, document is 1536m /
1.5 CPU / pool 4, document concurrency 2. Each process holds
`sa:worker:lease:chat` or `sa:worker:lease:doc` and exits 1 if that key is
already held.

---

## Module layout

Domain-driven, with dependencies flowing strictly inward:
`domain` → `security` → `core`. `core` depends on nothing above it, and nothing
in `core` encodes a business rule. Keep it that way — a `core` module that
imports from `domain` is a review-blocking defect.

```
app/api/                     Next.js App Router endpoints
  whatsapp/webhook/route.ts  Verify → one inbox INSERT → enqueue → ACK. No LLM.
  upload/route.ts            Authenticated document upload
  webhooks/document-deleted/ Drive deletion fan-in

lib/core/                    Technology-facing infrastructure, no business rules
  db.ts                      Pools, RLS transactions, hybrid retrieval, RRF
  db/accessLevel.ts          AccessLevel 0..3 and isAccessLevel — dependency-free tier contract
  queue.ts                   BullMQ connection, deadline race, attempt accounting,
                             lazyQueue / standardWorkerOptions / attachWorkerLogging
  redis.ts                   Redis client and session values. Webhook idempotency is whatsapp_inbox.
  telemetry.ts               Langfuse tracing (metadata-only spans), RAGAS, DLS,
                             per-model price table → executionCostUsd
  irMetrics.ts               Recall@k, MRR, NDCG for the retrieval benchmark
  logger.ts                  Structured JSON + recursive redaction
  env.ts
  http.ts                    Outbound fetch deadlines + bounded inbound body reads

lib/security/                Cross-cutting, enforced independently of any domain
  auth.ts                    Four-tier RBAC, user registry, phone normalization
  crypto.ts                  Meta HMAC-SHA256 verification, timing-safe compare
  guardrails.ts              PII redaction, distress handoff, privacy screens
  extractUser.ts             JWT proves identity (`sub`) only; tier comes from `users`

lib/domain/
  agent/    approvals.ts (input hash, decideApproval, memory + Postgres stores; only an
              L0-classified ingest is held; single-use approved -> consumed; hash and users.id only),
            crisis.ts (one receipt per request_id, acknowledge/resolve, memory + Postgres stores;
              no overdue sweep),
            observability.ts (in-process spans capped at the last 100, not lib/core/telemetry.ts
              and not an exporter; operational snapshot; aggregate for the staff summary),
            tools.ts (policy engine, outranksManagedLevel, typed registry + invoke, six tools,
              production registry, live wiring incl. escalateDistress; RAG baseline stays in
              rag.ts). Dependency flow is one-way: guards <- observability <- approvals <- crisis <- tools,
            guards.ts (readActor, USER_ID_MAX, POLICY_ID_PATTERN; the 0..3 check is isAccessLevel)
  chat/     agent.ts (lexical intent routing + bounded admin handlers),
            rag.ts (baseline RAG + its audit_logs insert), llm.ts (all four providers, token usage),
            rerank.ts (benchmark arm R4 only — the LLM pointwise judge),
            knowledgeGaps.ts, session/ (context.ts holds the ChatMessage type)
  ingestion/pipeline.ts (ingestDocument), chunking.ts,
            whatsappDocument.ts (WhatsApp document processor, authorizeSender),
            httpUpload.ts, uploadJob.ts, parseIsolate.ts,
            embeddings.ts (incl. paced batch embedding), worker.ts
  retrieval/ retrieval.ts, retrievalArms.ts (R1–R5; R5 only when configured),
            rerankProvider.ts (Cohere or self-hosted Jina; chat default off)
  whatsapp/ webhook.ts (parsing/safety), worker.ts (the real work), inbox.ts,
            outbox.ts, dispatch.ts (the live send switch), sweep.ts, client.ts, types.ts

migrations/                  001 identities, 002 corpus, 003 users/chat/ops,
                             004 RLS policies/grants, 005 chat/memory hardening,
                             006 whatsapp_inbox, 007 whatsapp_outbox, 008 upload_jobs,
                             009 embedding identity, 010 Hebrew lexical, 011 agent operations,
                             012 crisis request dedupe, run.ts
scripts/                     Operational entry points, snake_case, via `node --import tsx`:
                             workers/ (chat, doc, worker_main), ops/ (ingest, Drive sync,
                             reconcile, recovery/), eval/ (runners, data/, output/),
                             smoke/ (live Postgres/Redis checks behind npm run test:*)
local_data/eval_corpus/      15-document L0/L1/L2 synthetic corpus for the thesis
docs/                        Research proposals, AI-contribution plan, empirical results
                             (Hebrew), demo runbook
```

Two placements are deliberate and have bitten before:

- **`ChatMessage` lives in `lib/domain/chat/session/context.ts`**, which imports
  neither `agent.ts` nor `rag.ts`. Folding it into `agent.ts` creates an
  `agent → rag → agent` import cycle.
- **`lib/domain/whatsapp/worker.ts`** owns the queue *and* the handler. Only
  generic plumbing lives in `lib/core/queue.ts`. The processes are
  `scripts/workers/chat_worker.ts` and `scripts/workers/doc_worker.ts` (`scripts/workers/worker_main.ts`).
  Chat also runs the memory worker and is the only sweeper. The duplicate-consumer
  lease is `lib/core/workerLease.ts`.
- **PDF and DOCX parsing** runs in `lib/domain/ingestion/parseChild.mjs`, spawned
  by `parseIsolate.ts` with an allow-listed environment, a 256 MB V8 heap, a 30s
  timeout, and a 20 MB / 2,000,000 character cap. Text formats stay in the parent.
  The child is killed on timeout and when the worker drain abort fires. A heap
  abort, a corrupt file, a zip-budget failure, and an output overrun are user
  errors and are not retried. Only a failure to start the child is retried.
  `PARSE_CHILD_SCRIPT` is ignored when `NODE_ENV` is `production`; otherwise the
  resolved path must stay inside `scripts/ops/recovery/`.
- **HTTP upload is asynchronous.** `POST /api/upload` checks auth, size, MIME,
  magic bytes, and the DOCX zip budget, inserts `upload_jobs` (bytes included),
  enqueues `{ source: "http", uploadJobId }` on `document-ingestion`, and
  returns 202. `GET /api/upload/[jobId]` is the uploader or L0. The document
  worker claims the row, parses in the child, and the terminal update sets
  `file_bytes` to null. A failed enqueue still returns 202; `doc-worker` sweeps
  the table. An eleventh in-flight job for that user is 429.

Imports use the `@/` alias (`tsconfig.json` paths, mirrored in
`jest.config.js` `moduleNameMapper`). Use it rather than deep relative paths.

---

## RLS role enforcement — the load-bearing invariant

`FORCE ROW LEVEL SECURITY` on `knowledge_base`, `ingested_documents`,
`chat_history` and `user_memories` is **not enough on its own**: in PostgreSQL
any role with `rolsuper` or `rolbypassrls` skips every policy regardless of
`FORCE`, and the Docker entrypoint always creates `POSTGRES_USER` as a
superuser. Identity is therefore split three ways (defense in depth):

| Identity | Login | Privileges | Used for |
|---|---|---|---|
| `scholaragent_migrator` | LOGIN | `NOSUPERUSER BYPASSRLS`, owns the schema | `npm run migrate`, `withServiceClient` (eval positive control) |
| `scholaragent_runtime` | LOGIN | `NOSUPERUSER NOBYPASSRLS NOINHERIT` | App/worker pool (`DATABASE_URL`). Raw `query()` stays here (users registry). |
| `scholaragent_app` | **NOLOGIN** | `NOSUPERUSER NOBYPASSRLS` | Entered with `SET LOCAL ROLE` inside every user-facing transaction. |

The bootstrap superuser exists only to create extensions and these roles. It
never serves a request. Roles live in `migrations/001_extensions_and_roles.sql`;
`ENABLE`/`FORCE`, policies and grants live in `004_rls_policies_and_grants.sql`
(chat/memory SELECT tightened in `005_rls_chat_and_grants_hardening.sql`).

```sql
CREATE ROLE scholaragent_app
  NOLOGIN NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE NOREPLICATION;
```

`NOLOGIN` is intentional — nothing connects as this role. It is entered
*inside* a transaction, in `lib/core/db.ts`:

```ts
await client.query("BEGIN");
// GUC first, while the connecting role is still in effect…
await client.query("SELECT set_config('app.user_permission_level', $1, true)", [...]);
await enterAppRole(client);   // …then SET LOCAL ROLE scholaragent_app
```

Rules that follow from this, all of which matter:

- **Order is fixed.** The GUC is set while still in the connecting role, then
  the role switch happens. Do not reorder.
- **`SET LOCAL` is transaction-scoped.** It reverts on `COMMIT` and `ROLLBACK`,
  so one user's tier can never leak onto the next user of a pooled connection.
- **`enterAppRole` fails closed** (`lib/core/db.ts`). If the role is missing
  — migration 001 was not applied — the transaction throws rather than running
  as a privileged role with every policy bypassed. Never "handle" this error by
  continuing; that silently disables the whole control.
- **`assertSqlIdentifier`** (`lib/core/db.ts`) is the injection boundary.
  `SET LOCAL ROLE` takes an identifier, so `PG_APP_ROLE` is interpolated, not
  bound. It is exported purely so it can be tested directly
  (`lib/core/db.identifier.test.ts`).
- **Migration 001 self-checks the three roles.** 004 self-checks `FORCE` on the
  four protected tables, app-role grants, and runtime membership in
  `scholaragent_app`. A database cannot be stamped "secured" while it is not.
- **The app role is least-privilege beyond RLS.** `scholaragent_app` cannot
  `UPDATE`/`DELETE` `audit_logs` (append-only), has `INSERT` but no `SELECT` on
  `knowledge_gaps`, and has no write access to `users` (the RBAC registry has
  no RLS, so its grants are the only control). Registry writes go through the
  helpers in `lib/security/auth.ts` on the **runtime** connection, and the
  management hierarchy is enforced *inside* the SQL
  (`DELETE … WHERE permission_level > requester`), not by a prior read.
- **Policies never cast the raw GUC.** Always
  `nullif(current_setting('app.user_permission_level', true), '')::integer`: a
  pooled connection reads the GUC back as `''` (not NULL) after the first
  transaction, and `''::integer` raises instead of denying. Write policies also
  require `classification_level >= tier`.
- **Every corpus-write transaction calls `enterAppRole`** right after
  `set_config` — `insertDocumentWithChunks` and `backfillDocumentChunks`
  included. A write path that skips it runs as runtime/migrator and bypasses RLS.
- **The GUC names are `app.user_permission_level` and `app.sender_id`.** There
  is no `app.current_tier`. Lower number = more privileged (0 = Admin,
  3 = Volunteer); a corpus row is visible when caller level ≤ row classification.
- **`chat_history` / `user_memories` are sender-scoped.** L2/L3 see only their
  own `sender_id`. L1 staff reports may read L2/L3 transcripts, not L0. L0 reads
  both tables. A permission GUC with no `app.sender_id` is not an open SELECT.
- **HTTP identity is not authorization.** `extractUser.ts` verifies the JWT
  `sub` only; permission level, role and organisation are loaded from `users`.
  Body limits (`WHATSAPP_WEBHOOK_MAX_BYTES` = 1 MiB, `UPLOAD_BODY_MAX_BYTES` =
  11 MiB) run on the stream before HMAC/`JSON.parse` or `formData()`.
- **Langfuse is metadata-only.** Traces carry a SHA-256 `userId`, counts,
  `chunkIds`, latencies, tokens and `executionCostUsd` — never the query,
  retrieved chunks, or answer.

### The one escape hatch

`withServiceClient` (`lib/core/db.ts`) uses the **migrator** pool and never
switches role, so it reads across every classification level (`BYPASSRLS`).
It exists for one reason: the evaluation harness's **positive control**.
Proving a canary is retrievable at all is what makes a later 0% leakage result
mean anything. It must never be reachable from a user-facing path.
`npm run eval:seed` exits non-zero if either its positive or negative control
fails. `npm run test:rls` is the table-level complement: it plants fixtures
via the service pool, then asserts as runtime→app.

### Adding a table that holds tier-sensitive rows

004's GRANTs and 001's `ALTER DEFAULT PRIVILEGES FOR ROLE scholaragent_migrator`
cover future tables only when applied by the migrator. A new migration adding a
sensitive table must itself `ENABLE` + `FORCE ROW LEVEL SECURITY`, write its own
policies, and re-run the GRANT block. `knowledge_gaps` deliberately has neither
RLS nor `SELECT` for `scholaragent_app`.

---

## Transient retry in `lib/domain/chat/llm.ts`

All four providers (mock, OpenAI, Gemini, Claude) speak raw HTTP through
`fetchTextWithTimeout` — this repo depends on no vendor SDK. API keys are read
inside `generateText()`, never at module scope, so importing the module reads no
credentials and opens no connection.

`fetchLlmWithRetry` wraps every provider call:

- **Retries** HTTP 429, any 5xx, and our own timeout.
- **Never retries a 4xx** other than 429 — those are deterministic.
- **Backoff `[500, 1500]` ms**, i.e. 2 retries and ≤2s total. Deliberately
  small: the chat job's deadline is 90s (`WHATSAPP_JOB_TIMEOUT_MS`), and a
  throttle blip must not consume it.
- **Honours the abort signal** — a caller that gave up is not retried into.
- **Returns the final response as-is**, including a non-2xx, once attempts are
  exhausted. Every call site keeps its own `!response.ok` handling and error
  message unchanged from before the retry existed. Preserve that contract.
- Each retry logs `llm_call_retry` with label, attempt and delay.

Before this, a single 429 failed the whole BullMQ attempt and paid its
exponential backoff — tens of seconds — for a blip a 500ms retry absorbs. The
same rule already governs Gemini embedding calls in
`lib/domain/ingestion/embeddings.ts`; keep the two consistent.

---

## The WhatsApp webhook ACKs without blocking

`app/api/whatsapp/webhook/route.ts` does the absolute minimum before returning
200, because Meta redelivers anything it does not see ACKed within a few
seconds. The order is fixed:

1. Cap the body (`WHATSAPP_WEBHOOK_MAX_BYTES`, default 1 MiB) on the stream,
   then verify `X-Hub-Signature-256` against the bounded UTF-8 bytes (413 / 403).
2. Drop status-only and unroutable payloads with a 200.
3. Insert one `whatsapp_inbox` row (`received`). That unique `message_id` is the
   accept record. Postgres down → 503. A duplicate or a flood cap → 200.
   The BullMQ job carries `{ messageId, senderId, kind }` only.
   Unknown senders are capped at 20 rows / 10 minutes (`SAF01`, silent 200).
   Registered senders (a row in `users`) are capped at 120 / 10 minutes
   (`whatsapp_inbox_limits`, migrator-owned). Past that cap the insert is
   rejected (`SAF04`) and the route sends one Hebrew acknowledgment per
   sender per 10 minutes, fired and not awaited, aborted at
   `WHATSAPP_WEBHOOK_RECEIPT_TIMEOUT_MS`. The global 300 / minute cap still
   applies only to senders absent from `users`.
4. Enqueue. Failure or a 2s timeout still ACKs: the row stays `received` and the
   sweeper in `scripts/workers/chat_worker.ts` re-enqueues it. Redis down is no
   longer a 503.
5. ACK.

The document "received, queued" receipt is not sent here. The ingestion worker
sends `{messageId}:doc-receipt` only after `authorizeSender` returns a user, so
an unknown number and a registered sender who may not upload never get it.
The registered flood acknowledgment stays on this route, outside the outbox:
it is fired and not awaited, and its try/catch swallows every error. Do not
await it. `sendWhatsAppTextMessage` retries up to 5 times, and awaiting it
would add up to `WHATSAPP_WEBHOOK_RECEIPT_TIMEOUT_MS` (default 2500ms) of
latency to the ACK.

**The only Postgres call in this file is that one inbox insert.** No LLM call
belongs here. The RBAC gate is a further database round trip, so it lives in
the ingestion worker (`authorizeSender` in `lib/domain/ingestion/whatsappDocument.ts`).
The worker's inbox lease, not a Redis `SET NX`, is what a retried job claims.
Terminal inbox rows scrub the payload. `reclaim_stale_inbox` and
`purge_whatsapp_inbox` are migrator-owned definer functions;
`scholaragent_app` cannot execute them.

Migration 007 adds `whatsapp_outbox` (one row per WhatsApp chunk) and teaches
`reclaim_stale_inbox` to mark a row dead once it has used its attempt budget.
The sweeper reads and writes outbox bodies only through `withSenderTransaction`
(as `scholaragent_app`, under RLS). Runtime has no table DML, and the outbox
definers do not return bodies. Chat, document, menu, and stuck-notice sends go
through `dispatchOutbound`. `WHATSAPP_OUTBOX_ENABLED` defaults to on (unset, or
any value other than `false` or `0`). When it is off, handlers send directly
and the sweeper skips outbox resume and stuck-notice sends. Purge still runs.
Removal rule: after the outbox path has been stable, delete the variable, the
direct branch, and the flag-off test in one commit. CI must fail if anything
still reads `WHATSAPP_OUTBOX_ENABLED`.

Postgres down on the inbox insert is the 503. Enqueue failure or a flood cap
ACKs 200: the row is either durable for the sweeper, or the insert was
rejected on purpose and a redelivery would not help. Do not turn those into
503s.

---

## Tests

`npm test` is the baseline: **691 tests, 45 suites, all passing**, in roughly
a few seconds (about 20 on a cold run). The suite needs no database, no Redis and no network — every
external dependency is faked. Keep it that way; a test that needs
`docker compose up` will not run as part of `npm test`.

```
lib/core/             db.identifier, db.lexical, db.embeddingIdentity, db.iterativeScan, hebrewLexical, db.parentChunks (incl. reconcile backfill),
                      irMetrics, queue, workerLease, telemetry (incl. cost pricing + metadata-only traces),
                      logger (redaction), http
lib/security/         auth, crypto, guardrails (incl. the tiered distress reply)
lib/domain/agent/     approvals (incl. Postgres store), crisis (incl. Postgres store), observability,
                      tools (incl. guards, distress alerts, and live wiring)
lib/domain/chat/      agent, answerChecks, knowledgeGaps, llm, prompt, rerank, session/memoryWorker
lib/domain/ingestion/ embeddings, pipeline (incl. reconciled parent/child plan),
                      httpUpload, parseIsolate, uploadJob, worker
lib/domain/retrieval/ rerankProvider
app/api/upload/       route (202 accept + job status)
lib/domain/whatsapp/  webhook, worker, inbox, outbox, dispatch, sweep
migrations/           checksum
scripts/eval/         grade_qrels, data/golden_dataset, data/orgEvalDataset, data/evalArgs
```

Live Postgres is a separate command: `npm run test:rls` (`scripts/smoke/rls_integration.ts`).
`npm run test:inbox`, `npm run test:outbox`, `npm run test:upload`,
`npm run test:recovery`, `npm run test:migrations`, `npm run test:embeddings`, and
`npm run test:iterative-scan`, and `npm run test:hebrew` are the same kind of check. Recovery spawns the real
workers, so it needs Postgres, Redis, and the role leases free.
CI `security-eval-gate` runs `test:redis` and `test:workers` before migrate, then
`test:migrations`, `test:embeddings`, `test:iterative-scan`, `test:hebrew`, then the Postgres checks,
then `eval:seed`.
Do not fold those checks into `npm test`.

Test files sit next to the code they cover (`*.test.ts`). When changing
anything in the RLS path, the webhook ACK path, or the retry path, add to the
existing suite rather than starting a new one — the file boundaries match the
module boundaries on purpose.

---

## Conventions and gotchas

- **Hebrew is the user-facing language.** Error strings, receipts and system
  prompts in `app/` and `lib/domain/` are Hebrew. Code, comments and docs
  (except `docs/experimental_results.md`) are English.
- **`.env.local`, not `.env`.** The Next.js app and every script call
  `dotenv.config({ path: ".env.local" })` explicitly. A plain `.env` is ignored.
- **Scripts are snake_case; library modules are camelCase.** Scripts run via
  `node --import tsx`, so they resolve `__dirname` and `import.meta`
  defensively — copy that pattern rather than picking one.
- **Every migration stamps `schema_migrations`.** New files **must** end with
  `INSERT INTO schema_migrations … ON CONFLICT DO NOTHING`, as 001–008 do.
  `migrations/run.ts` holds session advisory lock `(1095973203, 1296648807)`
  for the whole run and stores a SHA-256 of each file (CR/LF normalized to
  LF). A changed file whose version is already applied fails closed. `001`–`008`
  stay frozen; a NULL checksum is backfilled without re-executing the SQL.
  `009` adds `embedding_model` and `embedding_dimensions` on `knowledge_base`.
  Rows that already had a vector are stamped `legacy:unversioned:768` and stay
  out of the dense leg until `npm run reconcile -- --reembed-stale`.
  `010` rebuilds `content_tsv` through `hebrew_lexical_text`: niqqud and
  cantillation come off, Hebrew punctuation folds, and one clitic (a second
  only after ו) is stored at weight D beside the surface form at weight A.
  The chunk text that generation reads is not rewritten. Plurals are not stemmed.
  `011` adds `approval_records` and `crisis_escalations` (FORCE RLS, `app.user_id` +
  tier GUCs, no runtime DML). `012` drops the one-open-row-per-requester index, so a
  crisis receipt is unique per `request_id` only and `ack_deadline_at` may be NULL.
  011 is applied wherever it ran; change it only through a new migration.
- **Cost telemetry is metadata-only in Langfuse.** Adapters report provider token usage through
  `GenerateTextInput.onUsage`; `computeLlmCost` / `estimateLlmCostUsd` in
  `lib/core/telemetry.ts` price it from a per-model list-price table and return
  `undefined` — never `0` — for mock or unknown models. Traces hash `userId` and
  send counts/`chunkIds`/tokens/`executionCostUsd`, never query text, chunks, or
  answers. `executionCostUsd` also lands on the `baseline_rag.llm_cost` log line
  and `RagasScores`; it is deliberately not written to `audit_logs`.
- **Terminal job failures stay in BullMQ's `failed` set.** After the user has
  been told, the processor throws `UserNotifiedFailureError` (an
  `UnrecoverableError`); the `failed` handlers log and do **not** `job.remove()`.
  A retry first checks `chat_history` for the assistant turn
  (`outboundMessageId`) so a reply that already went out is not re-generated or
  re-sent.
- **Log phone numbers only through `redactPhone`** (`lib/security/auth.ts`).
  `lib/core/logger.ts` also recursively redacts E.164/Israeli numbers, JWTs,
  bearer tokens, and denylisted keys (`query`, `content`, `body`, `phone`, …)
  before `JSON.stringify`. Read numeric env vars only through
  `parsePositiveInt` / `parseNonNegativeInt` (`lib/core/env.ts`) —
  `Number(process.env.X ?? n)` turns a blank `X=` into `0`.
- **WhatsApp user management is strictly hierarchical.** `outranksManagedLevel`
  (`tools.ts`) is the one rule: a tier acts only on tiers below it, L1 cannot
  touch a peer L1, and L0 accounts are not provisioned or removed over WhatsApp.
  The chat handler, the `manage_user` policy, and the delete SQL all apply it.
  Add and delete run directly for L0 and L1 (no approval round-trip) and the
  manager gets an explicit result: added, removed, already registered, not
  found, outranked, invalid input, or a storage error. The directory (`list`)
  is L0 only in the chat handler, the policy, and the executor, and a failed
  list fails closed.
- **Distress handoff is one flow.** The webhook pipeline sends the user's
  emergency reply first (`buildDistressResponseHe` in `guardrails.ts`: Israeli
  hotlines, immediate safety steps, and coping guidance for verbal-only distress
  from L2/L3). Then `escalateDistress` (`tools.ts`) runs, and it never throws.
  L0 and L1 are the responders and are not escalated. For L2/L3 it records one
  `crisis_escalations` row per inbound message and alerts every L0/L1 once, in
  parallel, with the requester's name and phone, a fast-model summary of the
  **redacted** text, and the verbatim message. A store failure still alerts and
  logs `crisis_store_failed`. No responders logs `crisis_no_responders`, and
  every send failing logs `crisis_alert_failed`. There is no overdue sweep. The
  verbatim text is `commandText`: it goes only into that direct WhatsApp send,
  never into a log, a row, or the model.
- **Retrieval arms share one code path.** R1–R5 in
  `lib/domain/retrieval/retrievalArms.ts` go through the same `executeRetrieval`
  in `lib/core/db.ts`. R1–R3 differ by `strategy`; R4 and R5 share hybrid
  retrieval and differ only in the second stage. The query embedding is
  computed once and shared. That de-confounding is what makes the benchmark
  comparable — do not give an arm its own retrieval path or its own embedding.
  R5 (`rerankProvider.ts`) is off unless `RERANK_PROVIDER` is set. It reorders
  the 25 hybrid candidates and never widens the set RLS returned. Chat uses
  the same provider only when that flag is on, after the DLS strip, with a
  2s timeout and no retry.
- **Re-rank filtering never uses the `similarity` column.** It holds
  `1 − cosine` for dense rows and `ts_rank_cd` for lexical rows, which share no
  scale. Filter on re-rank scores or `rrfScore` only
  (`lib/domain/chat/rerank.ts`).
- **Reconcile mirrors live ingestion.** `scripts/ops/reconcile_documents.ts` builds
  its rows with `planParentChildChunks` and `buildParentChildRecords` from
  `chunking.ts` — the same helpers HTTP upload and WhatsApp ingestion use — so a
  repaired document gets 1400/400 (overlap 60) parent/child chunks and contextual
  headers. `backfillDocumentChunks` persists the hierarchy with deterministic
  ids (parents and children are keyed apart) and the shared `resolveParentIds`
  parent-before-child check. Do not give reconcile its own chunker.
- **Routing is lexical, not agentic.** `processBaselineQuery` in `agent.ts`
  routes on regex/heuristics; the model never picks a tool or retrieves twice.
  The only LLM calls besides the single RAG generation are in the L0/L1 admin
  handlers (analytics classification, history Q&A, daily summary), the
  background memory summariser, and the L2/L3 distress alert summary
  (`escalateDistress`, redacted text only). The daily summary is one
  `get_staff_summary` call: one RLS query from local midnight, user turns only,
  and the chat handler formats its data. `get_user_history` reports whether
  the user exists and how many messages they sent today. The LLM pointwise judge (`rerank.ts`) is
  benchmark arm R4. The cross-encoder (`rerankProvider.ts`) is arm R5 and is
  off on the chat path unless `RERANK_PROVIDER` is set.
- **Default models**: `claude-sonnet-4-6` (`DEFAULT_MODEL` in `llm.ts`) and
  `gemini-3.5-flash` (`GeminiAdapter`), overridable via `CLAUDE_MODEL` /
  `GEMINI_MODEL`; fast tiers `claude-haiku-4-5` and `gemini-3.5-flash`.
  `LLM_PROVIDER` defaults to `mock`.

---

## Changing anything security-relevant

Before touching `lib/core/db.ts`, `lib/security/`, `migrations/`, or the webhook
route, read `docs/experimental_results.md` §2 and §5. The 0.00% retrieval
leakage result across all 60 secured runs is the project's central finding, and
it rests on the exact mechanism described above. If a change alters that
mechanism, the results document and `docs/demo_runbook.md` need updating in the
same change — not later.
