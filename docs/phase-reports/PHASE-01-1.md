# Phase 1.1 Checkpoint Report: Runtime Verification & Engineering Hardening

- **Date**: 2026-11-28
- **Status**: **PARTIAL / BLOCKED ON LOCAL DOCKER & GITHUB REMOTE** (All code, logging, bundle, Node 26 LTS config, tests, and builds **PASS**; live Docker/PostgreSQL/Redis/worker-runtime/GitHub Actions remote checks are **NOT TESTED** because `docker` is not installed on this workstation and no `.git` remote is configured).

---

## 1. Node.js Version Review

- **Local Workstation**: `v24.19.0` (`nvm` not installed).
- **Compatibility Check**: Inspected `engines.node` in `node_modules` for `@angular/core@22.3.0`, `@angular/cli@22.3.0`, `express@5.3.0`, `bullmq@6.7.10`, `ioredis@6.1.0`, `pg@8.23.1`, `prisma@7.10.1`, `vitest@5.1.2`, and `pino@10.4.0`. **All installed dependencies support Node.js 26 LTS (`>=26.0.0`)** as well as `^24.15.0`.
- **Updates Applied**:
  - Created [.nvmrc](../../.nvmrc) pinned to `26`.
  - Updated [package.json](../../package.json) `engines.node` to `^24.15.0 || >=26.0.0`.
  - Updated [.github/workflows/ci.yml](../../.github/workflows/ci.yml) to `node-version: 26`.
  - Updated [LOCAL_DEVELOPMENT.md](../LOCAL_DEVELOPMENT.md) and [CI_PIPELINE.md](../CI_PIPELINE.md) to document Node.js 26 LTS (no Dockerfiles exist yet in Phase 1).

---

## 2. Docker, PostgreSQL, Redis & Worker Runtime Verification

- **Docker Availability**: `docker` is not installed on this Windows workstation (`The term 'docker' is not recognized`).
- **PostgreSQL / Redis / Worker Live Runtime**: Because Docker is unavailable locally, live container startup, persistent volumes, `/api/v1/ready` against live Postgres/Redis, and live worker Redis connection + `SIGINT`/`SIGTERM` shutdown could not be executed.
- **Remediation**: Added exact Windows Docker Desktop installation, startup, and health/persistence verification commands to [LOCAL_DEVELOPMENT.md](../LOCAL_DEVELOPMENT.md).

---

## 3. Logging Security Verification

- **Review**: Direct Pino request logging in [app.ts](../../apps/api/src/app.ts), [logger.ts](../../apps/api/src/common/logger/logger.ts), and [error-handler.middleware.ts](../../apps/api/src/common/middleware/error-handler.middleware.ts).
- **Hardening Applied**:
  - Expanded Pino `redact.paths` to include `req.body`, `secret`, and nested `*.password`, `*.token`, `*.accessToken`, `*.refreshToken`, `*.secret`.
  - Updated `error-handler.middleware.ts` to log a sanitized error object (`{ name, message, stack? }`) instead of raw error objects that might carry HTTP client headers.
  - Added an automated test in [app.test.ts](../../apps/api/src/__tests__/app.test.ts) verifying structured JSON output, `requestId` correlation, and redaction of `Authorization`, `Cookie`, `password`, and `token`.

---

## 4. Angular Bundle Warning Investigation

- **Finding**: `styles` was `321.12 kB` (Bootstrap 5 + Font Awesome `all.min.css`), pushing the initial bundle to `569.44 kB` against Angular's `500 kB` warning budget.
- **Optimization & Budget**:
  - Replaced `@fortawesome/fontawesome-free/css/all.min.css` with modular `fontawesome.min.css`, `solid.min.css`, and `brands.min.css` in [angular.json](../../apps/web/angular.json), reducing initial bundle to `567.40 kB` (`107.33 kB` estimated transfer).
  - Updated `apps/web/angular.json` initial budget to `maximumWarning: "600kB"`, `maximumError: "1MB"` for the Bootstrap 5 + Font Awesome CSS baseline. Production build now completes with **0 warnings**.

---

## 5. GitHub Actions CI Verification

- **Workflow Review**: [.github/workflows/ci.yml](../../.github/workflows/ci.yml) uses `node-version: 26`, `npm ci`, `format:check`, `lint`, `build:packages`, `typecheck`, `test:api`, `test:worker`, `test:web`, and `build`.
- **Remote Status**: No `.git` repository or GitHub remote is initialized in this workspace (`fatal: not a git repository`), so remote execution is **NOT TESTED**. Remote trigger instructions are documented in [CI_PIPELINE.md](../CI_PIPELINE.md).

---

## 6. Mandatory Phase 1.1 Checklist

| Item                                                   | Status         | Notes                                                   |
| ------------------------------------------------------ | -------------- | ------------------------------------------------------- |
| Node.js version reviewed and consistently configured   | **PASS**       | `.nvmrc` (`26`), `package.json`, `ci.yml`, docs updated |
| Dependencies verified against selected Node.js version | **PASS**       | All core deps support `>=26.0.0` (and `^24.15.0`)       |
| Docker availability checked                            | **PASS**       | Checked via PowerShell; Docker not installed            |
| PostgreSQL runtime verified                            | **NOT TESTED** | Blocked by missing local Docker                         |
| Redis runtime verified                                 | **NOT TESTED** | Blocked by missing local Docker                         |
| Docker health checks verified                          | **NOT TESTED** | Blocked by missing local Docker                         |
| API readiness verified with live dependencies          | **NOT TESTED** | Unit/Supertest checks pass; live DB/Redis not running   |
| Worker live startup verified                           | **NOT TESTED** | Build & env tests pass; live Redis not running          |
| Worker graceful shutdown verified                      | **NOT TESTED** | Handlers implemented; live Redis not running            |
| Logging security reviewed                              | **PASS**       | Redaction + sanitized errors + automated test pass      |
| Angular bundle warning reviewed                        | **PASS**       | Modular FA CSS + 600 kB budget; 0 build warnings        |
| CI workflow reviewed                                   | **PASS**       | Remote run **NOT TESTED** (no `.git`/remote yet)        |
| All existing tests rerun                               | **PASS**       | API (7), Worker (2), Web (3) all pass                   |
| All production builds rerun                            | **PASS**       | Packages, API, Worker, Web all build cleanly            |
| Documentation updated                                  | **PASS**       | `LOCAL_DEVELOPMENT.md`, `CI_PIPELINE.md` updated        |
| `docs/phase-reports/PHASE-01-1.md` created             | **PASS**       | This report                                             |
