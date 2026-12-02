# Deployment & Operations Guide

## 1. Target Environments

| Environment     | Purpose                  | Infrastructure & Data Rules                                                                                  |
| --------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| **Local**       | Developer workstations   | Docker Compose (PostgreSQL + Redis); Meta test app; fake/sandbox email; synthetic seed data                  |
| **Development** | Shared integration       | Isolated DB/Redis; frequent CI deploys; no real customer data                                                |
| **Staging**     | Release candidate        | Production-like topology; Meta test assets; migration & backup restore rehearsals                            |
| **Production**  | Live customer workspaces | Private networking, TLS, managed PostgreSQL (PITR), managed Redis (HA), secrets manager, controlled releases |

---

## 2. Planned Hostname Topology

- `app.example.com` — Angular customer dashboard & shared inbox
- `admin.example.com` — Platform super-admin console (or isolated route/app)
- `api.example.com` — Node.js + Express REST API & Socket.IO endpoint
- `hooks.example.com` — Optional dedicated Meta webhook ingress hostname
- `docs.example.com` — Public developer API documentation (OpenAPI 3.1)
- `status.example.com` — Service status & uptime page

---

## 3. Standard Release Sequence

1. **Build & Verify in CI**: GitHub Actions runs lint, TypeScript checks, unit/integration tests, security/dependency scans, and immutable container/static builds.
2. **Database Migrations & Runtime Roles**: Run backward-compatible Prisma migrations (`npm run db:migrate:deploy` / `prisma migrate deploy`) using the schema-owner `DATABASE_URL` **before** rolling out code. Runtime API and worker processes connect via `APP_DATABASE_URL` (`app_user`, `NOBYPASSRLS`) so PostgreSQL RLS is enforced. Rotate `app_user` password and `ACCESS_TOKEN_SECRET` via your secrets manager in production, and set `COOKIE_SECURE=true` over HTTPS. Inspect status with `prisma migrate status`. Use expand-and-contract for breaking schema changes. If a migration fails mid-apply, inspect `_prisma_migrations`, fix the underlying issue, and use `prisma migrate resolve --rolled-back <name>` or `--applied <name>` rather than resetting production data.
3. **API & Worker Rollout**: Deploy API replicas and BullMQ worker processes with compatible job payload schemas.
4. **Frontend Rollout**: Deploy Angular static bundle to CDN/static host.
5. **Smoke Verification**: Verify `/health/live`, `/health/ready`, Meta webhook verification, login, and queue processing.
6. **Rollback Policy**: Roll back application containers/static assets if needed; resolve schema issues via forward-fix or tested backup recovery rather than destructive migration rollbacks.

---

## 4. Environment Configuration Categories

Startup validation (Zod) must fail fast if required variables are missing. Never commit `.env` files to Git.

- **Runtime**: `NODE_ENV`, `PORT`, `WEB_ORIGIN`, `API_BASE_URL`, `LOG_LEVEL`
- **Data**: `DATABASE_URL`, `DIRECT_URL`, `REDIS_URL`
- **Auth & Crypto**: `ACCESS_TOKEN_SECRET`, `REFRESH_TOKEN_SECRET`, `COOKIE_SECRET`, `ENCRYPTION_KEY`, `CSRF_SECRET`
- **Meta**: `META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID`, `META_WEBHOOK_VERIFY_TOKEN`, `META_GRAPH_API_VERSION`, `META_REDIRECT_URI`
- **Storage, Email & Ops**: `STORAGE_*`, `EMAIL_*`, `SENTRY_DSN`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `BILLING_*`

---

## 5. Backups, RPO/RTO & Monitoring

- **PostgreSQL**: Automated daily encrypted backups + Point-in-Time Recovery (PITR). Quarterly restore drills are mandatory.
- **Object Storage**: Bucket versioning and lifecycle retention policies.
- **Observability**: Structured JSON logs, error tracking (Sentry), OpenTelemetry metrics, and alerts on Meta auth failures, webhook signature failures, queue backlog, failed job spikes, and DB saturation.

### Production Runtime Database Connections

- `DATABASE_URL`: Schema-owner/migration connection (CI/release migration job & `db:provision-app-user` only).
- `APP_DATABASE_URL`: Mandatory runtime connection for API and worker (`app_user`, `NOBYPASSRLS`).
- `AUTH_DATABASE_URL`: Mandatory API runtime connection for global auth audit writes (`auth_system_user`).
- `PLATFORM_ADMIN_DATABASE_URL`: Mandatory API runtime connection for `/api/v1/platform-admin` operations (`platform_admin_user`), verified at startup.
- `INGEST_DATABASE_URL`: Mandatory API runtime connection for `/api/v1/webhooks/meta` durable ingestion (`webhook_ingest_user`), verified at startup.
