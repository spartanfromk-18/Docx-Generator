# SpecForge deployment runbook

This runbook deploys the API as one Docker container and the web app as a static SPA. Payments remain disabled (`BILLING_ENABLED=false`).

## Architecture

- **API:** Fastify, in-process pipeline engine, and SSE. One instance only until the engine and event hub use an external queue/broker. The OAuth state and one-time exchange-code stores are also in-memory (see "OAuth sign-in and the single-instance rule").
- **Web:** Vite SPA on Vercel. It talks only to the API through `VITE_API_URL`.
- **Database:** Supabase Postgres. Runtime uses the **transaction pooler (port 6543)**. Migrations use the **session pooler (port 5432)**.
- **Long jobs:** Generation runs can take 150–240 seconds and stream SSE. The API host must stay awake for the full job.

## OAuth sign-in and the single-instance rule

GitHub and Google sign-in use the authorization-code flow with PKCE. The OAuth **state** store and the **one-time exchange code** store are held in process memory (`server/src/auth/oauth.ts`). Consequences you must design for:

- Run **exactly one API instance**. Do not scale out, and do not load-balance `/v1/auth/oauth/*` across replicas — a callback or exchange that lands on a different process will fail with an invalid-state/one-time-code error.
- **Any restart or redeploy invalidates logins currently in progress.** Users mid-login will see an error and can simply retry; already-issued sessions are unaffected (access/refresh tokens are self-contained).
- Session affinity is not a workaround: the stores are not shared, so even sticky sessions do not help correctness across restarts.
- Register these exact callback URLs with the providers (they are derived from `PUBLIC_API_URL`, with no Host-header derivation at runtime):
  - GitHub: `${PUBLIC_API_URL}/v1/auth/oauth/github/callback`
  - Google: `${PUBLIC_API_URL}/v1/auth/oauth/google/callback`
- `PUBLIC_API_URL` is the only source of the redirect URI. If you change the public origin, update `PUBLIC_API_URL` and re-register the callbacks with both providers.

## Deployment order

1. Provision or verify Postgres (the `app_api`/`app_system` roles are created by the migrations; only their logins and passwords are provisioned by the operator, in step 2).
2. Apply migrations once with the session pooler, then set the role logins:
   ```bash
   npm run db:migrate    # applies migrations/*.sql with MIGRATION_DATABASE_URL
   npm run db:roles      # LOGIN + passwords for app_api/app_system (never in SQL)
   ```
   Re-run both after every schema or password change; both are idempotent.
3. Deploy and start one API container. The API never connects as a privileged role: it only ever connects as `app_api` and `app_system`, and refuses to boot in production if a runtime connection is a superuser, has BYPASSRLS, or can create tables in `public`.
4. Verify `/v1/health/deep` returns HTTP 200.
5. Deploy the web app with `VITE_API_URL` set to the public API origin.

Never put a password, API key, JWT key, or database URL directly in this document or in source control.

## Database roles, passwords and TLS

- The server derives its runtime logins from `DATABASE_URL`: a Supabase user like `postgres.<project-ref>` becomes `app_api.<project-ref>` / `app_system.<project-ref>`; a plain local user keeps the bare role names. Passwords come only from `DB_ROLE_PASSWORD_API` / `DB_ROLE_PASSWORD_SYSTEM`. Nothing prints passwords or full connection strings.
- `npm run db:roles` sets the passwords and verifies each login works; rotation is just "change the env value and re-run it". Passwords shorter than 16 characters are rejected; CI/local may opt in explicitly with `ALLOW_SHORT_DB_ROLE_PASSWORDS=1` (ignored in production).
- TLS: `sslmode` is carried from `DATABASE_URL` into the pg pool config. Production refuses to boot without TLS (`sslmode=require` at minimum, `verify-full` for certificate + hostname verification). `DATABASE_SSL_CA` optionally supplies the CA bundle (file path or PEM). Certificate verification is never disabled as a shortcut.

## Migration policy

- Until the first production deployment, the existing migration files may still be edited (nothing outside this repository has applied them yet).
- **From the first real deployment, migrations are append-only**: never edit, reorder or delete an applied file; add the next numbered file instead. The runner refuses a changed file by checksum.

## Environment variables

### API

| Variable | Required | Purpose |
| --- | --- | --- |
| `NODE_ENV` | Yes | Use `staging` or `production`. |
| `HOST` | Yes | Use `0.0.0.0` in a container. |
| `PORT` | Yes | Container/internal API port; `8787` by default. |
| `CORS_ORIGIN` | Yes | Exact web origin, without a trailing slash. Multiple origins may be comma-separated. |
| `USE_MEMORY_DB` | Yes | Must be `false` on hosted staging/production. |
| `DATABASE_URL` | Yes | Runtime transaction pooler URL on port `6543`, using a `[role].[project-ref]` login. |
| `MIGRATION_DATABASE_URL` | Release step | Migration session pooler URL on port `5432`, using a `[role].[project-ref]` login with DDL permission. |
| `DB_ROLE_PASSWORD_API` | Yes | Password for the `app_api` login. |
| `DB_ROLE_PASSWORD_SYSTEM` | Yes | Password for the `app_system` login. |
| `JWT_SECRET` | Yes | Random application secret; use at least 32 random characters. |
| `JWT_PRIVATE_KEY_B64` | Yes | Base64 of an RS256 private-key PEM. Generate with `node scripts/gen-keys.mjs`; transfer it through the host secret store. |
| `LLM_PROVIDER_ORDER` | Yes | For staging use the intended provider, for example `nim`. Do not place `mock` after a real provider. |
| `NVIDIA_API_KEY` | For NIM | NVIDIA NIM credential. |
| `NIM_BASE_URL` | For NIM | OpenAI-compatible base URL, normally `https://integrate.api.nvidia.com/v1`. |
| `NIM_MODEL` | For NIM | Required active model id. There is no built-in model default. |
| `NIM_MODEL_FALLBACK` | No | Optional model id used when the active model is retired or unavailable. |
| `NIM_REASONING_EFFORT` | No | Explicit reasoning effort sent with every NIM request. |
| `NIM_MAX_OUTPUT_TOKENS` | No | Per-request output cap; the adapter also enforces a hard upper bound. |
| `LLM_ALLOW_NIM_FREE_TIER` | Production policy | Production refuses the NIM provider unless this is explicitly `1`. |
| `BILLING_ENABLED` | Yes | Keep `false` while payments are deferred. |
| `MAX_USERS` | No | Sign-up cap. Unset = unlimited. `0` is the emergency switch: it closes sign-ups to every new identity while existing users keep logging in. |
| `SPECFORGE_KILL_SWITCH` | No | Emergency stop for spend. `1` refuses all new run creation with HTTP 503 `CAPACITY`; cancelling and retrying existing runs keeps working. |
| `MAX_DAILY_CREDITS_PER_ORG` | No | Per-organization cap on credits settled per UTC day (default `10000`); further run creation gets HTTP 429 `DAILY_SPEND_CAP`. `0` disables the cap. |
| `LOG_LEVEL` | No | Level of the structured JSON request logs. Defaults to `info` in production and `warn` elsewhere. Every line carries the request id. |
| `SENTRY_DSN` | No | Error-tracking DSN; unset uses the no-op adapter. |
| `SPECFORGE_DATA_DIR` | No | Writable scratch path. Use a persistent volume if the deployed auth build still relies on on-disk key material; the environment-key loader is the production target. |

### Web (Vercel)

| Variable | Required | Purpose |
| --- | --- | --- |
| `VITE_API_URL` | Yes | Public API origin, for example `https://api.example.test`. Do not include a trailing slash. |

### Migration runner

`scripts/migrate.mjs` reads only `MIGRATION_DATABASE_URL` (and an optional `MIGRATION_DIR` for tests). It takes a Postgres advisory lock, tracks checksums in `public.schema_migrations`, and runs each migration in its own transaction. Never edit an applied migration; add a new numbered file instead.

```bash
MIGRATION_DATABASE_URL="$MIGRATION_DATABASE_URL" npm run db:migrate
MIGRATION_DATABASE_URL="$MIGRATION_DATABASE_URL" DB_ROLE_PASSWORD_API=... DB_ROLE_PASSWORD_SYSTEM=... npm run db:roles
```

The URL is read from the host secret store/environment. Do not paste it into shell history, logs, or CI output.

## Render staging

1. Create a **Web Service** from this repository.
2. Set **Docker** as the runtime and use the repository-root `Dockerfile`.
3. Add the API environment variables from the table above. Use a hosted Postgres transaction pooler URL for `DATABASE_URL` and its session pooler URL for `MIGRATION_DATABASE_URL`.
4. Set the health-check path to `/v1/health/deep` and allow startup time for migrations/schema bootstrap.
5. Run `npm run db:migrate` as a release/pre-deploy command with the migration URL.
6. Deploy one API instance and one or more Vercel preview/production web deployments as needed.

Render's free service tier is suitable only for short staging checks. It sleeps, restarts, and has an ephemeral filesystem, so it can interrupt 150–240 second generation jobs and SSE streams. Do not use the free tier as the production job host.

## Production API host

Use a paid, always-on Docker host (for example a paid Render service, Fly.io, Railway, or a small managed VM) with:

- at least two CPU cores and enough memory for concurrent generation jobs;
- a persistent Docker/host filesystem where required;
- HTTPS termination and secure secret management;
- a health check against `/v1/health/deep`;
- logs and alerting for restarts, provider failures, and failed jobs.

Run **one API instance**. The current engine, circuit-breaker state, rate limiter, SSE hub, and the OAuth state/one-time-code stores are in process. Multiple replicas would split jobs, streams, and in-flight logins. Horizontal scaling requires an external job queue, event broker, and shared auth-state store and is not part of this deployment. Expect any restart to invalidate OAuth logins currently in progress; users retry and succeed.

## Vercel web deployment

1. Import the repository into Vercel.
2. Use `npm run build --workspace web` as the build command and `web/dist` as the output directory.
3. Set `VITE_API_URL` to the API's public origin.
4. Deploy. `vercel.json` rewrites unknown SPA routes to `index.html`.

## Backup and restore

### Preferred managed backup

Enable Supabase point-in-time recovery and scheduled backups. Confirm retention, restore procedures, and alerts with the database owner. A backup is not complete until a restore has been tested into an isolated database.

### Logical backup

Run from a trusted operator machine with the session-pooler URL supplied through the environment:

```bash
pg_dump --format=custom --no-owner --file=specforge-$(date +%Y%m%dT%H%M%S).dump "$MIGRATION_DATABASE_URL"
```

Store the dump in encrypted, access-controlled object storage. The dump contains application data and must not be committed or attached to a public issue.

### Restore drill

> `pg_restore --clean` **drops every object in the target database** before restoring. Never point `RESTORE_DATABASE_URL` at the production database or at any database you are not prepared to wipe.

1. Create an empty isolated database (never the production database) and set `RESTORE_DATABASE_URL` to its session-pooler URL and `RESTORE_DATABASE_NAME` to that database's name through the secret store.
2. Preflight the target. Refuse to continue if the URL is unset, matches a live runtime/migration URL, or the connection is not the isolated restore database:

   ```bash
   : "${RESTORE_DATABASE_URL:?set RESTORE_DATABASE_URL to the isolated restore database}"
   : "${RESTORE_DATABASE_NAME:?set RESTORE_DATABASE_NAME to the isolated restore database name}"
   if [ "$RESTORE_DATABASE_URL" = "${DATABASE_URL:-}" ] || [ "$RESTORE_DATABASE_URL" = "${MIGRATION_DATABASE_URL:-}" ]; then
     echo "Refusing restore: RESTORE_DATABASE_URL matches a live database URL" >&2; exit 1
   fi
   actual_name="$(psql "$RESTORE_DATABASE_URL" --set=ON_ERROR_STOP=1 -Atc 'SELECT current_database()')"
   if [ "$actual_name" != "$RESTORE_DATABASE_NAME" ]; then
     echo "Refusing restore: connected database '$actual_name' is not RESTORE_DATABASE_NAME" >&2; exit 1
   fi
   ```

3. On a **fresh cluster**, create the runtime roles first by applying migrations to the isolated database (`MIGRATION_DATABASE_URL="$RESTORE_DATABASE_URL" npm run db:migrate`). The dump contains no cluster-level roles, so restoring it onto a cluster without `app_api`/`app_system` would fail. Skip this only when those roles already exist on the target cluster.
4. Restore the dump:

   ```bash
   pg_restore --clean --if-exists --no-owner --dbname="$RESTORE_DATABASE_URL" specforge-backup.dump
   ```

5. Set the runtime role logins/passwords from the secret store (required on a fresh cluster, and after any restore so the logins match the stored secrets):

   ```bash
   MIGRATION_DATABASE_URL="$RESTORE_DATABASE_URL" DB_ROLE_PASSWORD_API=... DB_ROLE_PASSWORD_SYSTEM=... npm run db:roles
   ```

   Role passwords are cluster-level and are not stored in the dump; `db:roles` enables LOGIN, sets both passwords, and verifies each role can connect.
6. Verify the schema (including `public.schema_migrations`), row counts, RLS policies, role logins, and application connectivity (`/v1/health/deep` or the test suite) in the restored database.
7. Record the restore duration and data loss window (RPO), then update the runbook with the verified result.

For a production restore, stop writes, restore to a **new** database (never over the live production database; `pg_restore --clean` would drop every table there), validate it, point both runtime and migration URLs at the restored database, and redeploy one API instance. See `ROLLBACK.md`.

### Verified restore drill

Local drill against a disposable test database (PostgreSQL 16, `pg_dump`/`pg_restore` 16.15): `pg_dump --format=custom --no-owner` produced a ~1.1 MB dump in under a second. `pg_restore --clean --if-exists` onto the same (in-place) disposable database finished in ~24 seconds and reported 265 non-fatal errors, every one of the form `cannot drop inherited constraint ... of relation ...` from the declarative partition children (the parent's PK/unique constraints); an empty isolated restore target is unaffected by this. After the restore, `npm run db:roles` re-enabled and verified both runtime logins. Post-restore verification matched the pre-restore state exactly: 25 base tables, 24 tenant tables with RLS enabled and forced, identical policy sets, identical row counts, `schema_migrations` unchanged. The full application test suite passes on the restored database. Measured restore duration ~24s; simulated RPO for the drill `0` (identical point in time).

## Release checklist

- Migration applied through the session pooler (`npm run db:migrate`).
- Role logins applied (`npm run db:roles`) with 16+ character passwords.
- `DATABASE_URL` includes `sslmode` (production must enforce TLS).
- API image starts as the non-root `node` user.
- `/v1/health/deep` returns HTTP 200 and reports `database.ok=true`.
- Web `VITE_API_URL` points to the deployed API.
- `BILLING_ENABLED=false` and no payment secrets are configured.
- No model id is assumed by default; `NIM_MODEL` is set when NIM is enabled.
- Exactly one API instance is serving generation jobs.
- Backup/PITR status is visible and the latest backup has a restore drill.
