# Development Roadmap

Each phase is executed as a dedicated, bounded engagement. A phase is **not complete** until its deliverables, tests, documentation updates, and `docs/phase-reports/PHASE-XX.md` checkpoint report are verified and approved.

---

## Phase Summary (Phases 0–13)

| Phase  | Title                                   | Core Scope                                                                                                                                                                           | Key Exit Gate                                                                                          |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| **0**  | Product Planning & Architecture         | Requirements, stack confirmation, architecture, module boundaries, DB plan, security/multi-tenancy, Meta/webhook/queue plans, Mermaid diagrams, ADR/decision log                     | All 15 checklist items documented; no app code generated; user approval                                |
| **1**  | Engineering Foundation                  | Monorepo (`apps/web`, `apps/api`, `workers/*`, `packages/*`), Angular (Bootstrap 5, Font Awesome, CSS), Express TS shell, Docker Compose (Postgres/Redis), logger, health checks, CI | One command starts Postgres/Redis; web/API/worker shells run; `/health/*` passes; CI green             |
| **2**  | PostgreSQL & Data Layer                 | Prisma schema, initial migrations, seed scripts, repository pattern, transaction/outbox helpers, indexes, connection pooling                                                         | Fresh DB migrates and seeds; integration tests pass; `DATABASE_DESIGN.md` updated                      |
| **3**  | Authentication & Multi-Tenancy          | Registration, email verification, Argon2id login, refresh rotation + reuse detection, CSRF/cookies, tenant switching, RBAC, audit logs                                               | Cross-tenant negative tests & RBAC tests pass; sessions revocable; `tenant_id` never trusted from body |
| **4**  | Platform Admin & Tenant Settings        | Super admin UI/API, tenant listing/status, plan catalogue skeleton, tenant settings, least-privileged support audit                                                                  | Platform routes blocked for tenant users; privileged actions audited                                   |
| **5**  | Meta Developer Setup & Onboarding Spike | Company Meta app, test assets, Embedded Signup / Tech Provider verification, minimal sandbox callback spike                                                                          | Test flow succeeds in Meta sandbox; required permissions & external blockers documented                |
| **6**  | WhatsApp Account & Webhook Foundation   | WABA/phone persistence, encrypted token refs, `GET/POST /webhooks/meta`, raw-body HMAC verification, `webhook_events` deduplication, worker                                          | Valid webhook acknowledged fast; invalid signature rejected; duplicate event has single effect         |
| **7**  | Contacts, Consent & Templates           | Contact CRUD, CSV import/export worker, E.164 normalization, groups, consent ledger, opt-out suppression, template sync/submit                                                       | Invalid CSV rows reported; opt-out enforced server-side; templates sync against test WABA              |
| **8**  | Core Messaging Engine                   | Text/template/media send API, idempotency keys, transactional outbox, outbound worker, Meta adapter, status updates                                                                  | Test send succeeds; queued vs delivered accurate; retries do not duplicate sends                       |
| **9**  | Shared Inbox & Real-Time                | Conversation list, thread, assignment, tags/notes, Socket.IO tenant-authorized rooms, Redis adapter                                                                                  | Cross-tenant room join blocked; inbound/status events update UI live                                   |
| **10** | Campaigns & Scheduling                  | Audience filters, preview, campaign lifecycle (schedule/pause/resume/cancel), batching, pacing, delivery reports                                                                     | Pause stops dispatch; opted-out contacts excluded; rate limits respected                               |
| **11** | Developer Portal & Customer Webhooks    | API key creation (shown once, hashed), scopes, rotation/revocation, OpenAPI docs, signed outbound webhooks, SSRF guard, retry/replay                                                 | Revoked key rejected; HMAC callback verified; SSRF tests pass                                          |
| **12** | Automations, Analytics & Billing        | Rule engine (bounded triggers/actions, loop protection), analytics aggregation, plan limits, payment provider integration                                                            | Loop protection passes; analytics reconcile; payment webhooks idempotent                               |
| **13** | Production Hardening & Pilot            | Threat model review, pentest/security suite, load tests, backup/restore drill, alerting, Meta production approval, pilot launch                                                      | Critical security & recovery drills pass; Meta production approval obtained                            |

---

## Standard Phase Execution Rules

1. Inspect the repository and read `docs/` + prior `docs/phase-reports/` before making changes.
2. Implement **only** the current phase; do not pull future-phase features forward.
3. Never weaken auth, tenant isolation, validation, signature checks, or rate limits for demos.
4. Commit Prisma migrations to Git; never use `prisma db push` in production.
5. Run lint, typecheck, unit/integration tests, and production builds; report exact results.
6. Write `docs/phase-reports/PHASE-XX.md` and wait for approval before starting the next phase.

---

## Phase 3 Security Hardening Notes

All future modules (Phases 4–12) that read or write RLS-protected tenant-owned tables **must** use `req.tenantDb.run((tx) => ...)` in API routes and `runWithWorkerTenantContext(db, tenantId, (tx) => ...)` in BullMQ workers, connected as the restricted `app_user` role (`APP_DATABASE_URL`).
