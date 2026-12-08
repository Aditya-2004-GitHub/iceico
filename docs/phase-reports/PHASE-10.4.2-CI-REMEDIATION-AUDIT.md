# Independent Audit: Phase 10.4.2 GitHub Actions Redis/BullMQ CI Remediation

## 1. Overall Verdict

**APPROVED**

The root cause of the GitHub Actions `npm run test:worker` failure is confirmed and properly resolved without weakening tests, mocking Redis/BullMQ, or modifying production Phase 10.4.2 logic. All worker tests (12/12), lint, typecheck, format checks, database tests (16/16), web tests (34/34), and `git diff --check` passed locally against real PostgreSQL and Redis. _(Note: Local verification does not replace an actual hosted GitHub Actions run; hosted CI execution will be verified upon the next push.)_

---

## 2. Confirmed Root Cause

In `.github/workflows/ci.yml`, the `verify` job (`runs-on: ubuntu-latest`) previously provisioned only `postgres:16-alpine` under `services` and did not provision a Redis service or set `REDIS_URL`. Because CI has no `.env` file, `apps/worker/src/__tests__/phase10-4-2-worker.test.ts:29` fell back to `redis://localhost:6379`, causing `ioredis` connections to `::1:6379` and `127.0.0.1:6379` to fail with `ECONNREFUSED` until Vitest reached its `5000ms` default test timeout.

---

## 3. Workflow Configuration Findings

Inspected `.github/workflows/ci.yml` (lines 1–96, the only workflow file under `.github/workflows/`):

- **Redis service:** Correctly configured under `jobs.verify.services.redis` using `image: redis:7-alpine`, `ports: [6379:6379]`, and a valid Docker health check (`--health-cmd="redis-cli ping" --health-interval=10s --health-timeout=5s --health-retries=5`).
- **Port & host mapping:** `jobs.verify` runs directly on `ubuntu-latest` (not inside a job container), so mapping `6379:6379` and setting `REDIS_URL: redis://127.0.0.1:6379` in `jobs.verify.env` connects directly to the mapped IPv4 port without IPv6 `::1` fallback issues.
- **Coexistence & completeness:** PostgreSQL (`5432:5432`) and Redis (`6379:6379`) have no port or env var conflicts. No other workflow file exists in `.github/workflows/`. YAML structure and formatting pass `npm run format:check`.

---

## 4. Detailed Review of Both BullMQ Integration Tests

Inspected `apps/worker/src/__tests__/phase10-4-2-worker.test.ts`:

1. **`executes real BullMQ initial + continuation jobs with removeOnComplete retention without jobId collisions` (lines 228–290):**
   - Uses a real `Redis` client, real BullMQ `Queue` (`removeOnComplete: { count: 1000 }`), and real BullMQ `Worker` on an isolated queue name (`test-camp-disp-${suffix}`).
   - Not skipped, mocked, or bypassed in CI.
   - Calls `await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()])` before adding the initial job.
   - Verifies both initial (`...-start`) and continuation (`...-after-cursor-1`) jobs execute without `jobId` collision.
   - Cleanup (`worker.close()`, `queue.obliterate({ force: true })`, `queue.close()`, `redis.quit()`) is wrapped in `try / finally`.
2. **`F3-E: executes real registerCampaignDispatchWorker end-to-end with multi-batch continuation and zero Messages` (lines 524–621):**
   - Exercises the real `registerCampaignDispatchWorker` production registration path against `QUEUE_NAMES.CAMPAIGN_DISPATCH` and inspects `QUEUE_NAMES.OUTBOUND_MESSAGES`.
   - Calls `await Promise.all([queue.waitUntilReady(), reg.worker.waitUntilReady()])` before adding the initial job (`batchSize: 10` on 12 recipients).
   - Verifies multi-batch continuation completes (`Campaign.status === RUNNING`, `dispatchPreparedAt !== null`, 12 `QUEUED` recipients with `messageId = null`), `0` new `Message` rows, and `0` new `outbound-messages` jobs.
   - Cleanup (`reg.worker.close()`, `reg.closeQueue()`, `queue.close()`, `outboundQueue.close()`, `redis.quit()`) is wrapped in `try / finally`.

---

## 5. Cleanup and Reliability Findings

- **Scoped timeout:** The `15_000` ms timeout is scoped exclusively to the two real BullMQ integration tests (justified by real BullMQ worker startup, multi-batch PostgreSQL transactions, Redis roundtrips, and graceful shutdown under CI runner load); global Vitest timeouts were not increased.
- **Connection readiness & leaks:** Both tests await `waitUntilReady()` before enqueueing and close all workers, queues, and Redis clients inside `try / finally`.
- **Diagnostics:** If Redis is unreachable, `ioredis` / `waitUntilReady()` fails with explicit connection errors rather than silently passing.

---

## 6. Test Commands Actually Executed & Exact Results

Executed on 2026-12-08 against local PostgreSQL and Redis:

| Command                | Result            | Exact Details                                                                                                                                                                                                                              |
| ---------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run test:worker`  | Passed (exit 0)   | 4 files passed, 12/12 tests passed (`phase10-4-2-worker.test.ts`: 5/5 passed)                                                                                                                                                              |
| `npm run lint`         | Passed (exit 0)   | 0 ESLint errors                                                                                                                                                                                                                            |
| `npm run typecheck`    | Passed (exit 0)   | All 8 workspaces passed `tsc --noEmit`                                                                                                                                                                                                     |
| `npm run format:check` | Passed (exit 0)   | `All matched files use Prettier code style!`                                                                                                                                                                                               |
| `git diff --check`     | Passed (exit 0)   | 0 whitespace errors                                                                                                                                                                                                                        |
| `npm run test:db`      | Passed (exit 0)   | 2 files passed, 16/16 tests passed                                                                                                                                                                                                         |
| `npm run test:api`     | 1 failed (exit 1) | 11 files passed, 1 skipped (`meta.live.test.ts`), 1 failed (`phase10-2.integration.test.ts:1240` `AUD-1` pre-existing `Promise.all` lock-order race); 51 passed, 1 failed, 1 skipped (53 total). `phase10-4-2.integration.test.ts` passed. |
| `npm run test:web`     | Passed (exit 0)   | 9 files passed, 34/34 tests passed                                                                                                                                                                                                         |

---

## 7. Remaining Risks or Limitations

- **Hosted CI not yet run:** Because commits/pushes are prohibited during this task, `.github/workflows/ci.yml` has not yet been executed on GitHub-hosted `ubuntu-latest` runners; final confirmation requires observing the next GitHub Actions workflow run.
- **Unrelated pre-existing `phase10-2.integration.test.ts` `AUD-1` flakiness:** In `AUD-1` (line 1240), `Promise.all` assumes `res2A` always acquires the advisory lock before `res2B`; unrelated to Phase 10.4.2 CI remediation.

---

## 8. Exact Changed-File List (Remediation)

- `.github/workflows/ci.yml` _(modified)_
- `apps/worker/src/__tests__/phase10-4-2-worker.test.ts` _(modified)_
- `docs/phase-reports/PHASE-10.4.2-CI-REMEDIATION.md` _(created)_
- `docs/phase-reports/PHASE-10.4.2-CI-REMEDIATION-AUDIT.md` _(created by this audit)_

---

## 9. Confirmation of Unrelated Files

Confirmed via `git status --short` and `git diff --stat`: the five pre-existing unrelated files (`apps/api/src/config/env.ts`, `apps/web/src/app/features/meta-setup/meta-setup.component.ts`, `apps/web/src/app/features/meta-setup/meta-setup.spec.ts`, `apps/worker/src/config/env.ts`, `docs/phase-reports/PHASE-09-IMPLEMENTATION.md`) were **not** modified by this audit.

---

## 10. Confirmation of Git Restrictions

Confirmed: no `git add`, `git commit`, `git push`, `git reset`, `git checkout`, or `git restore` commands were executed.
