# SpecForge

**AI documentation generator for developers and SaaS builders.** Describe a project idea (or paste the URL of an existing product) and SpecForge produces a complete, internally consistent engineering specification set in minutes:

- **PRD** — executive thesis, personas, metrics, P0/P1/P2 stories with GIVEN/WHEN/THEN acceptance criteria, NFRs, edge-case matrix
- **TRD** — topology, stack justification, caching blueprint, API contract, security, observability, CI/CD
- **UI/UX** — information architecture, flows, component inventory, interaction states, design tokens, WCAG 2.2 AA checklist
- **SCHEMA** — Mermaid ERD + copy-pasteable PostgreSQL DDL, checked by a text-level DDL parser (the generated SQL is not executed against a database)

Built from the full SpecForge blueprint (`00`–`04` docs + `05_schema.sql`): multi-tenant with RLS, reserve-then-settle credit ledger, checkpointed stage-graph pipeline with leases and retries, transactional outbox, SSRF-hardened crawler, SSE streaming with resume, immutable document versions, DOCX/MD/ZIP exports, and share links.

---

## Quick start (zero setup)

Requires Node 22+. No Docker, no Postgres, no API keys needed — the LLM gateway falls back to a deterministic mock provider and the database to an in-memory store that mirrors the Postgres semantics.

```bash
npm install
npm run dev          # API on :8787, web on :5173
```

Open **http://localhost:5173** → *Continue as demo user* → create a project → **Generate** → watch sections stream live, then export DOCX/ZIP or create a share link.

Seeded demo data (org **specforge-demo**, user **demo@specforge.dev**, a completed project *Atlas Commerce Replatform* with all four documents) is created on first boot.

## Production-shaped run (Docker + PostgreSQL 16 + pgvector)

```bash
export JWT_PRIVATE_KEY_B64=$(node scripts/gen-keys.mjs | cut -d= -f2-)
docker compose up --build -d
# web  -> http://localhost:5173
# api  -> http://localhost:8787/v1/health/deep
```

The compose file is a **local-development** stack: the `server` service sets `NODE_ENV=development`, because the image defaults to `NODE_ENV=production` and production refuses a `DATABASE_URL` without TLS — which a local container cannot provide. The role passwords stay 16+ characters so the runtime guards behave exactly as in production. The command above generates a throwaway local `JWT_PRIVATE_KEY_B64`; generate a real one the same way and store it in your host's secret store for any shared environment.

The schema (`migrations/0001.sql` + `0002.sql`: 24 tables, hash/range partitioning, RLS, grants) is applied with `npm run db:migrate` (session-pooler URL), and the runtime role logins with `npm run db:roles` — never automatically at boot. The API connects only as the `app_api` / `app_system` roles and sets `SET LOCAL app.org_id` per transaction, so Postgres row-level security enforces tenant isolation independently of application code.

## Configuration

Copy `.env.example` → `.env`. Highlights:

| Variable | Default | Purpose |
| --- | --- | --- |
| `USE_MEMORY_DB` | `true` | `false` = PostgreSQL via `DATABASE_URL` |
| `LLM_PROVIDER_ORDER` | `mock,anthropic,openai,nim` | Gateway failover chain; `mock` works offline |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | empty | Real providers used when keys are set and listed |
| `NVIDIA_API_KEY` / `NIM_MODEL` | empty | NVIDIA NIM via `https://integrate.api.nvidia.com/v1` (staging only unless `LLM_ALLOW_NIM_FREE_TIER=1`) |
| `SPECFORGE_MOCK_SPEED` | `1` | Streaming pace multiplier (0 = instant) |
| `SPECFORGE_FAULTS` | empty | `provider_outage` demos the `paused_provider` circuit-breaker state |
| `JWT_PRIVATE_KEY_B64` | _(required in production)_ | Base64 of the RS256 PKCS8 PEM used to sign access/refresh tokens. Create with `node scripts/gen-keys.mjs`. In production the API refuses to boot without it; outside production an ephemeral in-memory key is generated. Never written to disk. |
| `BILLING_ENABLED` | `false` | Payments are deferred. While `false`: no payment secrets required, purchase UI hidden ("billing coming soon"), 3 free credits work. When `true` the server refuses to boot without `PAYMENT_PROVIDER` + `PAYMENT_WEBHOOK_SECRET` |
| `PAYMENT_PROVIDER` / `PAYMENT_WEBHOOK_SECRET` | empty | Provider adapter name + webhook HMAC secret. Only `mock`/`test` exist today (refused in production); credits are granted only from verified webhooks |
| `MAX_USERS` | unset (unlimited) | Stops new sign-ups once this many users exist (free-beta cap); existing users still log in. **`0` is the emergency switch**: it closes sign-ups to every new identity |
| `SPECFORGE_KILL_SWITCH` | unset | **Emergency stop for spend.** `1` refuses all new run creation with HTTP 503 `CAPACITY`. Cancelling and retrying existing runs keeps working |
| `MAX_DAILY_CREDITS_PER_ORG` | `10000` | Per-organization cap on credits settled per UTC day; further run creation gets HTTP 429 `DAILY_SPEND_CAP`. `0` disables the cap |
| `LOG_LEVEL` | `info` in production, `warn` elsewhere | Level for the structured JSON request logs (pino). Every line carries the request id |
| `PUBLIC_API_URL` / `WEB_URL` | `http://localhost:8787` / `http://localhost:5173` | Trusted OAuth `redirect_uri` base and post-login web URL; `WEB_URL` must match an allowed `CORS_ORIGIN` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | empty | Enable GitHub/Google OAuth; register the provider callbacks shown below |

Register `${PUBLIC_API_URL}/v1/auth/oauth/github/callback` and `${PUBLIC_API_URL}/v1/auth/oauth/google/callback` with the respective providers. OAuth state and one-time exchange codes are **in-memory, single-instance stores**: run exactly one API instance and do not load-balance OAuth callbacks across replicas.

## Architecture

```
web (React + Vite + TanStack Query)
        │  REST + SSE
        ▼
server (Fastify 5 + TypeScript)
 ├─ routes/        TRD §2.4 contract: projects, sources, runs, documents,
 │                 exports, share-links, billing, api-keys, health
 ├─ pipeline/      stage graph INTAKE → (CRAWL → EXTRACT) → PRD → (TRD ∥ UX)
 │                 → SCHEMA → SCHEMA_VALIDATE → REVIEW → FINALIZE
 │                 claims with leases + heartbeat, retries with backoff,
 │                 checkpointed per-stage credit settlement, cancellation
 ├─ llm/           provider-agnostic gateway: budgets, failover, circuit
 │                 breaker, structured-output validation + repair pass
 ├─ crawl/         SSRF-guarded fetcher: private-range blocklist, DNS pinning,
 │                 redirect revalidation, robots.txt, palette/fonts/nav extraction
 ├─ services/      credits ledger (reserve → settle/release), audit + outbox
 ├─ realtime/      SSE hub with ring buffer + Last-Event-ID resume
 ├─ exports/       AST-based DOCX, Markdown, ZIP bundle
 └─ db/            repository with two backends:
                   • memory  – zero-setup dev/CI store
                   • postgres– pg Pool per role, tenant RLS context
```

### Credits (PRD FR-9)

| Plan | Price | Included | Limits |
| --- | --- | --- | --- |
| Free | 0 | 3 credits once | Idea Mode, 1 concurrent run, watermark |
| Pro | $19/mo | 60 credits/mo | Reference Mode, 3 concurrent runs |
| Team | $59/mo | 250 credits pooled | 10 concurrent runs |

Idea Mode full set = **4 credits**, Reference Mode = **10 credits**, section regeneration = **0.25 credits**. Runs *reserve* up-front (atomic conditional update), settle per stage, and release unused credits on cancel/failure — every movement is an append-only ledger row.

## API

Base URL `http://localhost:8787/v1`. Mutating requests require an `Idempotency-Key` header (UUID). Errors use the TRD envelope:

```json
{ "error": { "code": "INSUFFICIENT_CREDITS", "message": "…", "details": { "required": 10, "available": 4, "shortfall": 6 }, "request_id": "…", "retryable": false } }
```

| Method + path | Purpose |
| --- | --- |
| `POST /auth/dev-login` | Create/login a demo user (auto-verified, grants 3 credits once); always disabled in production |
| `GET /auth/oauth/:provider/start`, `GET /auth/oauth/:provider/callback` | GitHub/Google authorization-code + PKCE flow; callback redirects to `WEB_URL/auth/callback#code=…` |
| `POST /auth/oauth/exchange` | Exchange a single-use, 60-second fragment code for a session (no tokens in URLs) |
| `POST /auth/refresh`, `POST /auth/switch-org` | Token rotation / org switching |
| `GET /.well-known/jwks.json` | RS256 public keys |
| `POST/GET/PATCH/DELETE /projects…` | Project CRUD (keyset pagination, ETag, soft delete) |
| `POST /projects/:id/sources` | Reference Mode URL submit → `202` (SSRF-guarded crawl) |
| `GET /sources/:id`, `POST /sources/:id/confirm` | Crawl preview (pages, palette, fonts, skips) + confirm |
| `POST /projects/:id/runs` | Start run → `202`, reserves credits |
| `GET /runs/:id/events` | **SSE** stream (`section.delta`, `stage.status`, `run.completed`, …) with `Last-Event-ID` resume |
| `POST /runs/:id/cancel`, `POST /runs/:id/stages/:stage/retry` | Cancel / retry a failed stage |
| `GET /documents/:id`, `…/versions/:n`, `POST …/versions` | Immutable versions with optimistic concurrency (`409 VERSION_CONFLICT`) |
| `POST /documents/:id/sections/:sid/regenerate` | Regenerate one section (0.25 credits) |
| `POST /runs/:id/bundle`, `POST /documents/:id/exports`, `GET /exports/:id` | ZIP bundle + DOCX/MD exports (download URL returned as `download`) |
| `POST /documents/:id/share-links`, `GET /s/:token` | Share links (256-bit token, hash-stored, optional password) |
| `GET /billing/credits`, `POST /billing/checkout`, `POST /billing/grant` | Ledger + plans/packs, hosted-checkout redirect (grants nothing), admin-only audited credit grant (`adjust`) |
| `POST /webhooks/:provider` | Verified payment webhook — the ONLY source of purchased credits; idempotent on the provider event id |

## Repository layout

```
specforge/
├─ scripts/            migrate.mjs, db-roles.mjs, dev.mjs (runs api+web)
├─ server/             Fastify API (node --test suites in server/test/)
├─ web/                React SPA (Vite, TanStack Query)
├─ docker-compose.yml  Postgres 16 + pgvector, server, web
└─ .env.example
```

## Push to GitHub

```bash
git init
git add .
git commit -m "SpecForge: full implementation per blueprint"
git branch -M main
git remote add origin https://github.com/<you>/specforge.git
git push -u origin main
```

## Project status

| Area | Status | Notes |
|------|--------|-------|
| Auth (GitHub/Google OAuth, dev-login, RS256 JWT, JWKS, API keys) | REAL, TESTED | 21 mocked-provider OAuth tests cover PKCE/state/code replay and expiry, verified-email identity/linking, outages, concurrency, credits, and production dev-login; smoke + DB-safety suites also pass |
| Credits ledger (reserve → settle/release) | REAL, TESTED | Exactly-once free grant and duplicate settlement-key tests pass on Postgres (`server/test/db-safety.test.ts`) |
| DOCX / MD / ZIP export | REAL, TESTED | `server/test/exports.test.ts`: DOCX is a valid OOXML zip with `word/document.xml`, ZIP bundle contains PRD/SCHEMA md+docx + `schema.sql` |
| Crawler SSRF guard | REAL, TESTED | `crawler.test.ts` + `crawl-security.test.ts`: private IPv4/IPv6, `169.254.169.254`, DNS rebinding (every resolved address checked), redirect-to-internal, robots.txt, prompt-injection scan |
| Crawler on a live public URL | NOT YET TESTED | Guard is unit-tested with injected DNS/fetch; no real crawl performed in tests |
| LLM (Anthropic / OpenAI / NVIDIA NIM / mock) | MOCK BY DEFAULT | `mock` provider is deterministic and offline; real adapters exist behind `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`NVIDIA_API_KEY` (`NIM_MODEL` pinned, startup `/v1/models` check, 429 backoff) |
| Database (PostgreSQL 16 + pgvector + RLS) | REAL, TESTED | CI runs the full suite with `USE_MEMORY_DB=false` against a `pgvector/pgvector:pg16` service after applying `migrations/` with the versioned runner (`.github/workflows/ci.yml`); also verified locally on PostgreSQL 16 + pgvector 0.8.7: RLS/FORCE RLS + append-only ledger + role grants verified |
| Billing (provider-neutral, OFF by default) | NOT ENABLED, TESTED | `BILLING_ENABLED=false` by default: purchase UI hidden, no payment secrets required, 3 free credits work. `server/test/billing.test.ts`: boot guard, valid/invalid/tampered/missing/expired signatures, duplicate replay, out-of-order events, amount-mismatch, refund (debit unspent, never below reserved), dispute (freeze runs + flag org), redirect-alone-grants-nothing, admin grant, `MAX_USERS` cap. Only `mock`/`test` adapters exist; a real provider is added when payments go live |
| UI flow tests | NOT YET TESTED | 56 server tests pass (API smoke incl.); no browser test runner yet |
| Email / magic-link login | NOT PLANNED | Replaced by GitHub + Google OAuth (change order 2026-12-03): authorization-code flow, state + PKCE, verified email required, accounts linked by verified email. Dev login (`POST /v1/auth/dev-login`) remains the non-production entry point and is disabled in production |

## Spec compliance map

| Blueprint doc | Implemented by |
| --- | --- |
| `00_Architecture_Reasoning_Loop.docx` findings T1–S9 | LLM gateway failover + caps, SSE off the request path (hub), idempotency + reserve/settle ledger, outbox, optimistic-concurrency versions, SSRF guard, mock/real provider validation |
| `01_PRD.docx` FR-1…FR-14 | Signup grant, guided intake, streaming docs, Reference Mode preview+confirm, credits/plans, exports, consistency review |
| `02_TRD_Scalability_Architecture.docx` §2.2–2.6 | Stage graph + DLQ-style failed_jobs, outbox, circuit breakers, rate limits, error envelope, RBAC + ABAC, API-key `sf_live_*` format |
| `03_UIUX_Frontend_Architecture.docx` §3 | Exact design tokens, run lifecycle UX (live rail, outline, reconnect, pause), state matrix, J/K navigation |
| `04/05_schema` | `migrations/0001.sql` applied verbatim; repository mirrors composite tenant FKs, ledger immutability, version immutability |

*Generated per the SpecForge blueprint — Mode A, all four sections, no placeholders.*
