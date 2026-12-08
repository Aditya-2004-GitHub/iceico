# Phase 10.4.2: GitHub Actions CI Remediation Report

## 1. Confirmed Root Cause

In `.github/workflows/ci.yml`, the `verify` job (`runs-on: ubuntu-latest`) provisioned only a `postgres:16-alpine` service and did **not** provision a Redis service or set `REDIS_URL`. When `apps/worker/src/__tests__/phase10-4-2-worker.test.ts` executed its two real BullMQ integration tests, `redisUrl` defaulted to `redis://localhost:6379`, causing `ioredis` connections to `::1:6379` and `127.0.0.1:6379` to fail with `ECONNREFUSED` until Vitest timed out at `5000ms`.

---

## 2. Original CI Failure

- **Branch / Commit:** `main` @ `bc6525eafc481e08d3db6386d6fc288e00332801`
- **Command:** `npm run test:worker`
- **Failing tests in `apps/worker/src/__tests__/phase10-4-2-worker.test.ts`:**
  1. `executes real BullMQ initial + continuation jobs with removeOnComplete retention without jobId collisions` (`ECONNREFUSED`, 5000ms timeout)
  2. `F3-E: executes real registerCampaignDispatchWorker end-to-end with multi-batch continuation and zero Messages` (`ECONNREFUSED`, 5000ms timeout)

---

## 3. Workflow Changes (`.github/workflows/ci.yml`)

- Added a `redis` service under `jobs.verify.services`:
  - `image: redis:7-alpine`
  - `ports: [6379:6379]`
  - Health check: `--health-cmd="redis-cli ping" --health-interval=10s --health-timeout=5s --health-retries=5`
- Added `REDIS_URL: redis://127.0.0.1:6379` under `jobs.verify.env` (using `127.0.0.1` so `ioredis` connects directly to the IPv4-mapped Docker port without IPv6 `::1` fallback).

---

## 4. Test Reliability & Timeout Hardening (`apps/worker/src/__tests__/phase10-4-2-worker.test.ts`)

- Both real BullMQ integration tests remain enabled against real Redis and BullMQ (no mocks, skips, or production behavior changes).
- Added `await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()])` before enqueueing jobs so BullMQ connections are established prior to test assertions.
- Wrapped the first BullMQ test's `worker.close()`, `queue.obliterate({ force: true })`, `queue.close()`, and `redis.quit()` cleanup in `try / finally`.
- Set an explicit `15_000` ms timeout on only those two real BullMQ integration tests (instead of a global timeout increase) to accommodate CI runner latency during multi-batch DB + Redis execution.

---

## 5. Verification Commands & Results

Executed locally against live PostgreSQL and Redis:

- `npm run test:worker`: **4 files passed, 12/12 tests passed** (including all 5 tests in `phase10-4-2-worker.test.ts`).
- `npm run lint`: **passed** (exit 0).
- `npm run typecheck`: **passed** across all 8 workspaces (exit 0).
- `npm run format:check`: **passed** (`All matched files use Prettier code style!`).
- `npm run test:db`: **2 files passed, 16/16 tests passed**.
- `npm run test:api`: **12 files passed, 1 skipped (`meta.live.test.ts`); 52 passed, 1 skipped (53 total)**.
- `npm run test:web`: **9 files passed, 34/34 tests passed**.

---

## 6. Phase 10.4.2 Guarantees

- Real BullMQ integration tests remain enabled and verified against real Redis.
- Phase 10.4.2 remains strictly non-sending: zero `Message` rows are created, zero `outbound-messages` jobs are enqueued, and no Meta Graph API calls are made.
