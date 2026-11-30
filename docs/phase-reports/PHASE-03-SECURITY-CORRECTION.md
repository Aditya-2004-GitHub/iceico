# Phase 3 Security Correction & Hardening Report

- **Date**: 2026-11-30
- **Overall Status**: **PASS** (All identified security and architecture issues corrected and verified against live Docker PostgreSQL `app_user` and Redis; remote GitHub Actions CI run pending push).

---

## 1. Original Issues & Corrections Implemented

1. **Atomic Refresh-Token Rotation (`AuthRepository.rotateSession`, `AuthService.refresh`)**:
   - Replaced unconditional update with an interactive transaction that creates the replacement session and conditionally updates the original (`revokedAt: null, replacedBySessionId: null, expiresAt: { gt: now }`). If `count !== 1`, `RefreshRotationConflictError` rolls back the candidate session and `AuthService.refresh()` revokes the entire `familyId` (`TOKEN_REUSE_DETECTED`).
2. **Atomic Email Verification (`AuthRepository.consumeEmailVerificationToken`)**:
   - Uses conditional `updateMany` (`usedAt: null, expiresAt: { gt: now }`) + user activation inside one transaction; concurrent or reused verification attempts fail cleanly.
3. **Atomic Password Reset (`AuthRepository.consumePasswordResetToken`)**:
   - Conditionally consumes the reset token, updates the Argon2id password hash, and revokes all active sessions in one transaction; failed consumption leaves password and sessions untouched.
4. **Registration Race Condition (`AuthService.register`)**:
   - Catches Prisma `P2002` unique violations and returns `409 ConflictError('EMAIL_EXISTS')` without exposing raw database errors.
5. **PostgreSQL RLS & Restricted Role Integration**:
   - Removed hardcoded `app_user` password from [migration.sql](../../prisma/migrations/20261130072810_add_auth_sessions_and_rls/migration.sql) (role created `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`).
   - Added [provision-app-user.mjs](../../infrastructure/scripts/provision-app-user.mjs) (`npm run db:provision-app-user`) to set/rotate `app_user` login credentials from environment variables (`APP_DATABASE_PASSWORD` or `APP_DATABASE_URL`) without logging secrets.
   - Wired `req.tenantDb` (`db.withTenantContext(tenantId, fn)`) into `createRequireTenantMiddleware(prisma, db)` and `runWithWorkerTenantContext` into `apps/worker/src/queues/bootstrap.queue.ts`.
6. **Auth Middleware Hardening (`createRequireAuthMiddleware`)**:
   - Enforces `payload.tid === session.activeTenantId` so stale pre-switch JWTs are rejected (`401 SESSION_STALE`), and derives `activeTenantId` and `isPlatformAdmin` strictly from DB `Session` and `User` records.
7. **Mail Delivery Failure Handling (`AuthService`)**:
   - Wraps `MailAdapter` calls in `try/catch`, logs only safe metadata (`userId`, error name), and preserves recovery via `/auth/resend-verification` and `/auth/forgot-password`. (Real SMTP/API delivery remains a future provider integration.)
8. **CI & Security Test Enforcement**:
   - Removed silent `.skipIf(...)` skips from DB, RLS, and API integration tests; missing `DATABASE_URL` or `APP_DATABASE_URL` now fails fast.
   - Updated [.github/workflows/ci.yml](../../.github/workflows/ci.yml) to run `npm run db:provision-app-user` before `db:seed` and `test:db`.

---

## 2. Files Created & Modified

- **Created**: `infrastructure/scripts/provision-app-user.mjs`, `docs/phase-reports/PHASE-03-SECURITY-CORRECTION.md`
- **Modified**:
  - `prisma/migrations/20261130072810_add_auth_sessions_and_rls/migration.sql`
  - `.env.example`, `package.json`, `.github/workflows/ci.yml`
  - `apps/api/src/common/types/express.d.ts`, `apps/api/src/common/middleware/auth.middleware.ts`, `apps/api/src/common/middleware/tenant.middleware.ts`, `apps/api/src/app.ts`, `apps/api/src/routes/v1.routes.ts`
  - `apps/api/src/modules/auth/auth.repository.ts`, `apps/api/src/modules/auth/auth.service.ts`, `apps/api/src/modules/auth/auth.routes.ts`
  - `apps/worker/src/config/env.ts`, `apps/worker/src/worker.ts`, `apps/worker/src/queues/bootstrap.queue.ts`
  - `packages/database/src/__tests__/database.integration.test.ts`, `packages/database/src/__tests__/rls.integration.test.ts`, `apps/api/src/__tests__/auth-tenancy-rbac.integration.test.ts`
  - `docs/SECURITY_GUIDELINES.md`, `docs/MULTI_TENANCY.md`, `docs/LOCAL_DEVELOPMENT.md`, `docs/DEVELOPMENT_ROADMAP.md`

---

## 3. Verification Results

- `npm run format:check`: **PASS**
- `npm run lint`: **PASS**
- `npm run db:validate` & `npm run db:generate` & `npm run db:migrate:status`: **PASS**
- `npm run db:provision-app-user`: **PASS**
- `npm run typecheck`: **PASS** (all 8 workspaces)
- `npm run test:db`: **PASS** (`6/6` tests — `database.integration.test.ts` + `rls.integration.test.ts` covering `app_user`, multi-table RLS, rollback cleanup, 1-conn pool reuse, concurrent transactions, and worker context)
- `npm run test:api`: **PASS** (`11/11` tests — concurrent registration, concurrent email verification, concurrent password reset, concurrent refresh rotation + family revocation, stale JWT rejection, mail-failure resilience, CSRF, RBAC, `req.tenantDb` RLS)
- `npm run test:worker`: **PASS** (`2/2`)
- `npm run test:web`: **PASS** (`3/3`)
- `npm run build`: **PASS** (`packages/*`, `api`, `worker`, `web` — `0` warnings)
- **Live API & Docker**: `whatsapp-saas-postgres` (`5433`) and `whatsapp-saas-redis` (`6379`) `Up (healthy)`; `GET /api/v1/health` -> `200`, `GET /api/v1/ready` -> `200`.

---

## 4. Remaining Limitations

- `DevMailAdapter` is used for email verification and password reset (no real emails sent until an email provider is configured).
- Remote GitHub Actions CI run will execute after the user commits and pushes.
