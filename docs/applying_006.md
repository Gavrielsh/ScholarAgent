# Applying migration 006, and the migrate password step

Migration 006 is frozen once merged; any later change goes into 007 or later, because there are no checksums yet. 007 (the outbox) is applied by the same `npm run migrate` runner. The switch that sends real replies from the outbox is application code (`dispatch.ts`, `sweep.ts`). It does not add a migration, and 006 and 007 stay as they were merged.

006 adds `whatsapp_inbox` and `whatsapp_inbox_limits`. It does not change
existing tables. Apply it as `scholaragent_migrator` (or as the bootstrap
superuser, which the file then `SET ROLE`s to the migrator). Do not apply it
as `scholaragent_runtime`.

This was checked against the local compose database. It was not run against a
production database.

## Why `npm run migrate` used to exit 1

`migrations/run.ts` prefers `DATABASE_MIGRATOR_URL` when that variable is set.
After the SQL files succeed it used to run `ALTER ROLE` for
`scholaragent_migrator` and `scholaragent_runtime` whenever
`PG_MIGRATOR_PASSWORD` / `PG_RUNTIME_PASSWORD` were set.

Reproduced on this branch, against the local database that already had 001–006
stamped:

```text
npm run migrate
```

The runner connected as `scholaragent_migrator` (`rolsuper = false`,
`rolcreaterole = false`). Every file was skipped. Changing the migrator's own
password succeeded, because a role may change its own password. The next
statement failed:

```text
code: 42501
message: permission denied to alter role
detail: To change another role's password, the current user must have the
        CREATEROLE attribute and the ADMIN option on the role.
where: ALTER ROLE scholaragent_runtime
```

`migrations/run.ts` on `main` has the same two `applyRolePassword` calls. The
only difference on this branch before the fix was a comment that lists 006.
A database that already has 001–005, with `DATABASE_MIGRATOR_URL` pointing at
the migrator and `PG_RUNTIME_PASSWORD` set, fails the same way on `main`.
006 being stamped is not the cause. The process exits 1 after the SQL has
already committed.

A production database set up the way the README and `CLAUDE.md` describe it
fails the same way on any later migrate. The bootstrap superuser creates the
extensions and the three roles. After that, `DATABASE_MIGRATOR_URL` is the
migrator, and the app's `DATABASE_URL` is `scholaragent_runtime`. Neither role
can `ALTER ROLE` the other. CI does not hit this: the migrate step overrides
both URLs to the bootstrap superuser `postgres`.

The runner now skips password changes unless `current_user` is a superuser,
prints the reason, and exits 0 after the SQL. Password rotation stays a
superuser step. A routine migrate must not rewrite role passwords.

## First boot

Use the bootstrap superuser for both URLs, the same way CI does. With the
compose defaults that user is `POSTGRES_USER` (`user`), not
`scholaragent_runtime`.

```sh
# Shell only. Do not put the superuser URL into the app's DATABASE_URL.
DATABASE_URL=postgresql://USER:PASSWORD@localhost:5432/scholaragent \
DATABASE_MIGRATOR_URL=postgresql://USER:PASSWORD@localhost:5432/scholaragent \
npm run migrate
```

Unset `DATABASE_MIGRATOR_URL` for that one command if you would rather not
repeat the superuser URL. The runner then uses `DATABASE_URL`.

## Applying 006 to a database that already has 001–005

1. Confirm the stamp and that you are not about to connect as the runtime role.

```sql
SELECT version FROM schema_migrations ORDER BY version;
SELECT current_user, rolsuper, rolcreaterole
  FROM pg_roles
 WHERE rolname = current_user;
```

`current_user` must be `scholaragent_migrator` or a superuser. The version list
must already contain `001_extensions_and_roles` through
`005_rls_chat_and_grants_hardening`, and must not contain `006_whatsapp_inbox`.

2. Apply from a checkout of this branch.

```sh
npm run migrate
```

With `DATABASE_MIGRATOR_URL` set to the migrator, the SQL runs and the password
step is skipped. The log line is `[role] skipped password changes`. The command
exits 0.

3. Read-only checks. Run these as the migrator. They do not write.

```sql
SELECT version FROM schema_migrations WHERE version = '006_whatsapp_inbox';

SELECT c.relrowsecurity, c.relforcerowsecurity
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relname = 'whatsapp_inbox';

SELECT has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'SELECT') AS app_select,
       has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'INSERT') AS app_insert,
       has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'UPDATE') AS app_update,
       has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'DELETE') AS app_delete,
       has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'SELECT') AS runtime_select,
       has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'INSERT') AS runtime_insert,
       has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'UPDATE') AS runtime_update,
       has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'DELETE') AS runtime_delete;

SELECT has_table_privilege('scholaragent_app', 'whatsapp_inbox_limits', 'UPDATE') AS app_can_raise_cap,
       has_table_privilege('scholaragent_runtime', 'whatsapp_inbox_limits', 'SELECT') AS runtime_can_read_caps;

SELECT has_function_privilege('scholaragent_runtime', 'reclaim_stale_inbox()', 'EXECUTE') AS runtime_reclaim,
       has_function_privilege('scholaragent_app', 'reclaim_stale_inbox()', 'EXECUTE') AS app_reclaim,
       has_function_privilege('scholaragent_runtime', 'purge_whatsapp_inbox()', 'EXECUTE') AS runtime_purge;

SELECT unknown_per_10m, registered_per_10m FROM whatsapp_inbox_limits;
```

Expected: one migration row; both RLS flags true; app select/insert/update
true and app delete false; every runtime table privilege false; both limits
privileges false; runtime reclaim and purge true; app reclaim false; caps
20 and 120.

`npm run test:rls` is the behavioral check. It needs the runtime and migrator
URLs, not the superuser.

## Changing the caps later

As `scholaragent_migrator` only:

```sql
UPDATE whatsapp_inbox_limits
   SET unknown_per_10m = 20,
       registered_per_10m = 120
 WHERE singleton;
```

There is no environment variable for this. The trigger must not trust a GUC
the connecting role can set.

## Rollback

006 is additive. Rolling it back drops every accepted message that has not yet
been processed, and the running app will answer the webhook with 503 until the
code that inserts into `whatsapp_inbox` is rolled back too. Prefer a forward
fix. If you do roll the schema back, do it as the migrator, in one transaction,
and only after the app and worker are stopped:

```sql
BEGIN;
DROP TABLE IF EXISTS whatsapp_inbox;
DROP TABLE IF EXISTS whatsapp_inbox_limits;
DROP FUNCTION IF EXISTS whatsapp_inbox_guard();
DROP FUNCTION IF EXISTS whatsapp_inbox_flood();
DROP FUNCTION IF EXISTS reclaim_stale_inbox();
DROP FUNCTION IF EXISTS release_inbox_lease(text);
DROP FUNCTION IF EXISTS purge_whatsapp_inbox();
DELETE FROM schema_migrations WHERE version = '006_whatsapp_inbox';
COMMIT;
```

Do not drop `scholaragent_migrator`, `scholaragent_runtime`, or
`scholaragent_app`. Do not run this against a database you have not snapshotted.
