# SpecForge rollback runbook

Use this runbook when an API release, migration, database change, or provider configuration causes data loss, sustained errors, stuck generation jobs, or broken SSE streams.

## First response

1. Record the deployed API image tag/digest, current Git SHA, migration versions in `public.schema_migrations`, and the first failed health/log signal.
2. Stop creating new work if the fault can corrupt data. Keep one operator access path to the host and database.
3. Do **not** edit or delete an applied migration. Applied files are checksum-locked by `scripts/migrate.mjs`.
4. Decide whether the rollback is application-only, configuration-only, or database restore. Database restore has higher RPO and requires a write freeze.

## Application-only rollback

Prefer rolling back to the last known-good immutable image while keeping the database schema forward-compatible.

```bash
docker pull <registry>/<image>:<known-good-tag-or-digest>
docker stop specforge-api
docker rm specforge-api
docker run -d --name specforge-api --env-file <protected-runtime-env-file> <registry>/<image>:<known-good-tag-or-digest>
```

Then verify:

```bash
curl --fail --show-error https://<api-host>/v1/health/deep
```

Also confirm `/v1/health/deep` reports `database.ok=true`, the web app can reach the API, and new test generation jobs complete with SSE.

Do not use a floating `latest` tag for rollback. Record the exact image digest in the incident notes.

## Configuration rollback

Restore the previous non-secret configuration from the host's configuration history or secret-manager version. For LLM incidents:

- restore the previous valid `NIM_MODEL`;
- remove a fallback that is unavailable;
- keep `NIM_MODEL` explicit;
- run `npm run nim:models` from a trusted operator environment to confirm model availability;
- restart the single API instance and recheck `/v1/health/deep`.

Never print API keys while diagnosing the models endpoint.

## Migration rollback

There are no down migrations. The safe order is:

1. deploy a forward-fix migration if it is small and tested; or
2. restore the database to the pre-release backup/PITR point; or
3. roll back the application only if the previous application is compatible with the new schema.

A migration file that has been applied must never be changed. Add the next numbered migration and deploy it through `MIGRATION_DATABASE_URL`.

Before a database restore, confirm whether the previous application version is compatible with the restored schema. If not, restore first and deploy the matching application image second.

## Database restore

1. Put the API into maintenance/write-freeze mode (scale the single instance to zero or stop it).
2. Choose the recovery target: Supabase point-in-time recovery or the latest verified logical dump.
3. Restore into a **new** database. Do not overwrite the only copy.
4. Validate the isolated database:

   ```bash
   psql "$RESTORE_DATABASE_URL" --set=ON_ERROR_STOP=1 \
     --command="SELECT version, applied_at FROM public.schema_migrations ORDER BY version;"
   psql "$RESTORE_DATABASE_URL" --set=ON_ERROR_STOP=1 \
     --command="SELECT to_regclass('public.organizations'), to_regclass('public.generation_runs');"
   psql "$RESTORE_DATABASE_URL" --set=ON_ERROR_STOP=1 \
     --command="SELECT count(*) FROM public.organizations;"
   ```

5. Check RLS policies, role grants, and representative tenant-scoped reads/writes in the restored database.
6. Update `DATABASE_URL` and `MIGRATION_DATABASE_URL` to the restored database through the secret manager.
7. Start one API instance and require HTTP 200 from `/v1/health/deep` before reopening traffic.
8. Run a small end-to-end generation and verify the SSE stream.
9. Keep the failed database read-only until incident review completes.

Record the recovery point, RPO, RTO, restored row counts, and any data reconciliation performed.

## Single-instance constraint

The current API owns the pipeline engine, job leases, circuit-breaker state, rate limiter, and SSE hub in process. A rollback must leave exactly one active API instance. Starting multiple replicas during recovery can duplicate in-flight work or split event streams.

## Post-rollback checks

- `/v1/health/deep` returns HTTP 200.
- The database reports healthy and the expected schema migration versions.
- New generation runs finish and stream events.
- No repeated provider/model-not-found errors appear.
- The web app can create/read a test project through the public API.
- Backup/PITR protection is active before normal traffic resumes.
- The incident note links the bad and good image digests, migration versions, and validation output without including secrets.
