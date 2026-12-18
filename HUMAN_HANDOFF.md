# Human handoff

## Environment variable list

Set these in the appropriate API, migration, or web host dashboards. Never commit real values.

### API / auth

- `NODE_ENV`, `HOST`, `PORT`
- `PUBLIC_API_URL`, `WEB_URL`, `CORS_ORIGIN`
- `JWT_SECRET`, `JWT_PRIVATE_KEY_B64`
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- `ACCESS_TOKEN_TTL_SEC`, `REFRESH_TOKEN_TTL_SEC`
- `MAX_USERS`

### Database

- `USE_MEMORY_DB`
- `DATABASE_URL`, `MIGRATION_DATABASE_URL`
- `DB_ROLE_PASSWORD_API`, `DB_ROLE_PASSWORD_SYSTEM`

### LLM

- `LLM_PROVIDER_ORDER`
- `NVIDIA_API_KEY`, `NIM_BASE_URL`, `NIM_MODEL`, `NIM_MODEL_FALLBACK`
- `NIM_TEMPERATURE`, `NIM_MAX_OUTPUT_TOKENS`, `NIM_REASONING_EFFORT`
- `NIM_REQUESTS_PER_MINUTE`, `NIM_TIMEOUT_MS`, `LLM_ALLOW_NIM_FREE_TIER`
- `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`
- `OPENAI_API_KEY`, `OPENAI_MODEL`

### Billing / observability / web

- `BILLING_ENABLED`, `PAYMENT_PROVIDER`, `PAYMENT_WEBHOOK_SECRET` (payments remain disabled by default)
- `SENTRY_DSN`
- `VITE_API_URL`

## OAuth deployment checklist

- Configure these exact provider callbacks from `PUBLIC_API_URL`, with no Host-header derivation:
  - GitHub: `${PUBLIC_API_URL}/v1/auth/oauth/github/callback`
  - Google: `${PUBLIC_API_URL}/v1/auth/oauth/google/callback`
- `WEB_URL` must have the same origin as an entry in `CORS_ORIGIN`.
- OAuth state and one-time exchange codes are process-local, in-memory stores. **Run exactly one API instance.** The `DEPLOY.md` owner must include this single-instance limitation in the deployment guide.
- Dev-login is always disabled when `NODE_ENV=production`; there is no production override.
