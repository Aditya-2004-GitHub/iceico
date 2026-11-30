# Local Development Guide

## 1. Prerequisites

- **Node.js**: **Node.js 26 LTS** (recommended; see `.nvmrc`). Node.js `^24.15.0` LTS is also supported by all workspace dependencies.
- **npm**: v10+ (workspaces enabled)
- **Docker Desktop (Windows / macOS) or Docker Engine + Compose (Linux)**: Required for local PostgreSQL 16 and Redis 7

### Installing & Verifying Docker Desktop on Windows

1. Download and install **Docker Desktop for Windows** from https://www.docker.com/products/docker-desktop/ (enable WSL 2 backend when prompted).
2. Start Docker Desktop and wait until the engine reports **Running**.
3. Verify in PowerShell:
   ```powershell
   docker --version
   docker compose version
   ```
4. Start PostgreSQL and Redis and verify health & persistence:
   ```powershell
   npm run infra:up
   docker compose ps
   docker compose exec postgres pg_isready -U whatsapp_saas -d whatsapp_saas_dev
   docker compose exec redis redis-cli ping
   docker compose restart
   docker compose ps
   ```

---

## 2. Initial Setup

1. Install all workspace dependencies from the repository root:
   ```bash
   npm install
   ```
2. Build shared workspace packages:
   ```bash
   npm run build:packages
   ```
3. Create your local environment file from `.env.example`:
   ```bash
   cp .env.example .env
   ```
   _(On Windows PowerShell: `Copy-Item .env.example .env`)_

---

## 3. Starting Infrastructure (PostgreSQL & Redis)

> **Windows Port Note**: Local `.env.example` maps Docker PostgreSQL to host port `5433` (`POSTGRES_PORT=5433`) because a native Windows PostgreSQL service commonly occupies `5432`.

```bash
npm run infra:up
```

Verify containers are healthy:

```bash
docker compose ps
```

Stop infrastructure:

```bash
npm run infra:down
```

---

## 3.1 Database Setup (Prisma 7)

```bash
npm run db:validate        # Validate prisma/schema.prisma
npm run db:generate        # Generate Prisma Client to packages/database/src/generated/prisma
npm run db:migrate:deploy  # Apply committed migrations to local PostgreSQL
npm run db:migrate:status  # Inspect migration status
npm run db:seed            # Run idempotent development seed
npm run test:db            # Run PostgreSQL + Prisma integration tests
```

To create a new migration during development:

```bash
npm run db:migrate -- --name <migration_name>
```

---

## 4. Running Applications

- **Angular Frontend** (`http://localhost:4200`):
  ```bash
  npm run dev:web
  ```
- **Express API** (`http://localhost:4000/api/v1`):
  ```bash
  npm run dev:api
  ```
- **BullMQ Worker** (requires `REDIS_URL` in `.env` and running Redis):
  ```bash
  npm run dev:worker
  ```
- **All Applications Together**:
  ```bash
  npm run dev
  ```

---

## 5. Testing, Quality & Builds

```bash
npm run format:check
npm run lint
npm run typecheck
npm run test
npm run build
```

---

## 6. Troubleshooting

- **`/api/v1/ready` returns `503 not_ready`**: Ensure Docker Compose is running (`npm run infra:up`) and `DATABASE_URL` / `REDIS_URL` are set in `.env`.
- **Worker exits on startup**: Worker requires a reachable Redis instance (`REDIS_URL`). Start Redis first.
- **Shared package import errors**: Run `npm run build:packages` so `dist/` and `.d.ts` files are generated.

### Restricted Role Provisioning (`app_user`)

Migrations create `app_user` with `NOLOGIN` (no hardcoded password in Git). After running `npm run db:migrate:deploy`, provision the local role password from `.env` (`APP_DATABASE_URL` or `APP_DATABASE_PASSWORD`):

```powershell
npm run db:provision-app-user
```

### Runtime Role Verification & Connection Separation

- `DATABASE_URL` is used only for `prisma migrate deploy`, `prisma db seed`, and `npm run db:provision-app-user`.
- `APP_DATABASE_URL` (`app_user`) is required by both `apps/api` and `apps/worker`.
- `AUTH_DATABASE_URL` (`auth_system_user`) is required by `apps/api` for global auth audits.
- `provision-app-user.mjs` rejects empty passwords, NUL bytes, and mismatched `<ROLE>_PASSWORD` vs `<ROLE>_URL` credentials.
