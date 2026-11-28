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
