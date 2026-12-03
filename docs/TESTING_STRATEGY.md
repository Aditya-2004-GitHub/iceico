# Testing Strategy & Release Gates

## 1. Test Pyramid & Coverage Layers

| Layer                 | Scope & Tools                                                                                                                       | When Run                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **Unit Tests**        | Zod schemas, services, RBAC policies, consent rules, error classification, state transitions                                        | Every PR / local dev                       |
| **Integration Tests** | PostgreSQL repositories, Prisma 7 migrations (`npm run test:db`), composite cross-tenant FKs, seed idempotency, Redis/BullMQ queues | Every PR (with Postgres service container) |
| **API Tests**         | Auth flows, tenant scoping, RBAC, cursor pagination, rate limits, `Idempotency-Key`, error envelopes                                | Every PR                                   |
| **End-to-End (E2E)**  | Angular UI + API: registration, tenant setup, Meta test onboarding, contact import, template sync, send, inbox                      | Staging / pre-release                      |
| **Security Tests**    | Cross-tenant IDOR, invalid HMAC signatures, replay, revoked API keys, SSRF URLs, CSRF, brute force, upload abuse                    | Every release / Phase 3+                   |
| **Load Tests**        | Concurrent API traffic, burst webhook ingestion, campaign queue throughput, Socket.IO fan-out, DB pool limits                       | Pre-pilot (Phase 13)                       |
| **Recovery Tests**    | Redis restart reconciliation, worker crash/restart, duplicate webhooks, PostgreSQL backup restore drill                             | Pre-pilot (Phase 13)                       |

---

## 2. Mandatory Acceptance Gates

No release or pilot launch may proceed unless all of the following pass:

1. **Cross-Tenant Isolation**: Tenant A cannot read, update, delete, export, or infer Tenant B's records by tampering with IDs or `tenant_id` parameters.
2. **RBAC & Key Revocation**: Unauthorized roles are rejected server-side; revoked API keys stop authorizing requests immediately.
3. **Webhook Integrity**: Invalid `X-Hub-Signature-256` payloads are rejected; duplicate Meta webhook deliveries create zero duplicate messages or side effects.
4. **Consent Enforcement**: Opted-out contacts are blocked from individual marketing sends and campaign batches at the service and worker layers.
5. **Campaign Control**: Pausing a campaign halts further recipient dispatch.
6. **Resilience**: Temporary provider errors retry with backoff; permanent errors are recorded without infinite retries; Redis restarts recover pending work from PostgreSQL `outbox_events` and undispatched `webhook_events` (`dispatched_at IS NULL` via `POST /platform-admin/webhooks/recover`).
7. **CI Gate**: Lint, TypeScript typecheck, unit tests, integration tests, and production builds pass cleanly.

## Phase 7 Test Coverage

- **Database (`packages/database`)**: RLS isolation on `contacts`, `contact_groups`, `contact_group_members`, `consent_records`, `message_templates`, unique `(tenant_id, phone_e164)`, composite FK denial, and append-only `consent_records` (`UPDATE` denied).
- **API (`apps/api/src/__tests__/phase7.integration.test.ts`)**: Contacts CRUD, E.164 normalization, CSV dry-run/import/export, consent transitions/idempotency/suppression, groups membership & cross-tenant isolation, and Meta template sync pagination & WABA ownership.
- **Frontend (`apps/web/src/app/features/phase7.spec.ts`)**: Component tests for `ContactsListComponent`, `ContactDetailComponent`, `GroupsListComponent`, and `TemplatesListComponent`.

## Phase 8 Test Coverage

- **Database (`packages/database`)**: RLS isolation on `messages` & `message_events`, composite FKs, `(tenant_id, idempotency_key)` uniqueness, and append-only `message_events` (`UPDATE`/`DELETE` denied).
- **API (`apps/api/src/__tests__/phase8.integration.test.ts`)**: Text/template queueing, consent enforcement, unapproved template rejection, idempotency, cursor pagination, cross-tenant denial, and outbox recovery.
- **Worker (`apps/worker/src/__tests__/phase8-worker.test.ts`)**: Transient retry, permanent failure, ambiguous timeout non-retry, consent revocation before send, concurrent claim, monotonic webhook status updates, and inbound message persistence.
- **Frontend (`apps/web/src/app/features/phase8.spec.ts`)**: `MessagesListComponent`, `MessageComposeComponent`, and `MessageDetailComponent`.

## Phase 9 Test Coverage

- **API & Socket.IO (`apps/api/src/__tests__/phase9.integration.test.ts`)**: Conversation listing, search/status/unread filtering, cursor pagination, cross-tenant denial, assignee validation, status transitions, Socket.IO auth & revoked-session rejection, cross-tenant `conversation:subscribe` denial, isolated room delivery, and post-commit `OutboxEvent` publication.
- **Worker (`apps/worker/src/__tests__/phase9-worker.test.ts`)**: Inbound webhook `unreadCount` increment, `OutboxEvent` publication (`conversation.created`, `conversation.unread.updated`, `message.created`), duplicate inbound webhook idempotency, and `message.status.updated` emission.
- **Frontend (`apps/web/src/app/features/inbox/inbox.spec.ts`)**: Three-column `InboxComponent` rendering, mark-read, realtime `message.created` deduplication, `message.status.updated`, and reconnect REST resynchronization.
