# System Architecture

## 1. Architectural Style

The platform uses a **Modular Monolith** backend with **independently runnable worker processes** and a **standalone Angular SPA** frontend.

- **Why Modular Monolith**: Preserves strict domain boundaries and clean dependency rules without premature distributed-systems overhead (network hops, distributed transactions, multi-repo drift). High-load modules (e.g., outbound messaging or webhook ingestion) can be extracted later if measured bottlenecks justify it.
- **Why Separate Worker Processes**: Keeps HTTP request/response latency low, isolates Meta API retries and bulk campaign pacing from user-facing APIs, and allows independent horizontal scaling by queue depth.

---

## 2. High-Level System Architecture Diagram

```mermaid
flowchart TB
    Browser["Customer / Admin Browser<br/>(Angular SPA + Bootstrap 5 + Font Awesome)"]
    MetaAPI["Meta Graph API &<br/>WhatsApp Cloud API"]
    MetaHooks["Meta Webhooks"]
    CustomerHooks["Customer Webhook<br/>Endpoints"]

    subgraph Edge["Edge / Ingress"]
        LB["Load Balancer / Reverse Proxy<br/>(TLS, Edge Rate Limits)"]
    end

    subgraph AppTier["Stateless API & Real-Time Tier"]
        API["Node.js + Express + TypeScript API<br/>(REST + OpenAPI + Socket.IO)"]
    end

    subgraph WorkerTier["Background Worker Processes (BullMQ)"]
        WOut["Message Worker"]
        WHook["Webhook Worker"]
        WCamp["Campaign & Scheduler Workers"]
        WMisc["Media / Notification / Analytics Workers"]
    end

    subgraph DataTier["Data, State & Storage"]
        PG[("PostgreSQL + Prisma<br/>(System of Record + Outbox)")]
        Redis[("Redis<br/>(BullMQ, Cache, Rate Limits, Socket Adapter)")]
        S3[("Private S3-Compatible<br/>Object Storage")]
    end

    Browser -->|"HTTPS REST"| LB
    Browser <-->|"WSS Socket.IO"| LB
    LB --> API
    MetaHooks -->|"HTTPS POST (Raw Body + HMAC)"| LB

    API -->|"Prisma (Transactions & Outbox)"| PG
    API -->|"Rate Limits, Cache, Enqueue, Pub/Sub"| Redis
    API -->|"Signed URLs"| S3
    API -->|"Onboarding / Sync / Health"| MetaAPI

    Redis --> WOut & WHook & WCamp & WMisc
    WOut & WHook & WCamp & WMisc -->|"Prisma State Updates"| PG
    WOut -->|"Send Messages / Media"| MetaAPI
    WMisc -->|"Media / Exports"| S3
    WHook -->|"Signed Callbacks (SSRF-Guarded)"| CustomerHooks
    WHook -->|"Emit Tenant Events via Redis Adapter"| API
```

---

## 3. Deployment Units

| Unit                      | Responsibility                                                                                    | Scaling & Runtime                            |
| ------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `apps/web` (Angular SPA)  | Tenant dashboard, shared inbox, platform admin UI                                                 | Static hosting / CDN; independent release    |
| `apps/api` (Express API)  | Auth, REST APIs, Meta OAuth callbacks, webhook ingress, Socket.IO handshake                       | Stateless horizontal replicas behind LB      |
| `workers/message-worker`  | Outbound message dispatch, provider error mapping, retries                                        | Scale by queue depth & Meta throughput       |
| `workers/webhook-worker`  | Inbound Meta event processing (`meta-webhook-events` in `apps/worker`), customer webhook delivery | Scale independently for webhook bursts       |
| `workers/campaign-worker` | Audience batching, campaign pacing, pause/resume enforcement                                      | Scale by active campaign load                |
| `workers/scheduler`       | Scheduled campaigns, delayed jobs, retention/token health                                         | Single active instance or Redis lease lock   |
| `workers/media-worker`    | Media validation, fetch/store to S3, CSV imports/exports                                          | Scale by file/import volume                  |
| PostgreSQL                | Authoritative relational state & transactional outbox                                             | Managed PG, automated backups, PITR          |
| Redis                     | BullMQ broker, distributed rate limits, short-TTL cache, Socket.IO adapter                        | Managed Redis with persistence/HA            |
| S3-Compatible Storage     | Private media, CSV imports, exports                                                               | Private bucket, lifecycle rules, signed URLs |

---

## 4. Planned Monorepo Structure

```text
whatsapp-saas/
├── apps/
│   ├── web/                  # Angular standalone SPA (Bootstrap 5, Font Awesome, CSS)
│   └── api/                  # Express + TypeScript modular monolith API
├── workers/
│   ├── message-worker/
│   ├── webhook-worker/
│   ├── campaign-worker/
│   └── scheduler/
├── packages/
│   ├── contracts/            # Shared DTOs, Zod schemas, event contracts
│   ├── config/               # Shared tsconfig, eslint, prettier
│   └── logger/               # Structured JSON logger with PII/secret redaction
├── prisma/
│   ├── schema.prisma
│   ├── migrations/           # Committed SQL migrations
│   └── seed/
├── infrastructure/           # Dockerfiles, compose, CI/CD, monitoring
├── docs/                     # Architecture, security, API, phase reports
├── .github/workflows/
├── package.json
├── pnpm-workspace.yaml
└── docker-compose.yml
```

---

## 5. Module Breakdown (24 Logical Modules)

Each backend module under `apps/api/src/modules/<module>/` follows a strict layered structure:
`routes.ts` (middleware + Zod validation) → `controller.ts` (thin HTTP adapter) → `service.ts` (business rules + authorization) → `repository.ts` (tenant-scoped Prisma queries), supported by `schema.ts`, `types.ts`, `policy.ts`, `mapper.ts`, and `__tests__/`.

| #   | Module                 | Core Responsibilities                                                                                        |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1   | `auth`                 | Registration, email verification, Argon2id login, refresh rotation + reuse detection, logout, password reset |
| 2   | `users`                | Global user identity, profile, credentials, status                                                           |
| 3   | `tenants`              | Tenant workspace creation, switching, settings, timezone, status                                             |
| 4   | `memberships`          | Tenant invitations, user-to-tenant membership lifecycle                                                      |
| 5   | `roles-permissions`    | System & custom roles, permission catalogue, RBAC enforcement policies                                       |
| 6   | `platform-admin`       | Super admin tenant management, plan catalogue, system health, support audit                                  |
| 7   | `whatsapp-accounts`    | Connected WABAs, phone numbers, health/quality status, disconnect                                            |
| 8   | `meta-integration`     | Meta Cloud API client adapter, Embedded Signup state/callback exchange, asset discovery                      |
| 9   | `webhooks`             | Meta webhook verification (`GET`), raw-body HMAC validation (`POST`), deduplication                          |
| 10  | `contacts`             | Contact CRUD, E.164 normalization, custom attributes, groups/segmentation, CSV import/export                 |
| 11  | `consent`              | Opt-in/opt-out ledger, evidence capture, server-side suppression enforcement                                 |
| 12  | `templates`            | Meta template sync, creation/submission, status/category/component validation                                |
| 13  | `messaging`            | Send orchestration, 24h service-window checks, idempotency, outbox creation, status timeline                 |
| 14  | `conversations`        | Conversation threads, status (open/resolved), assignment, tags, internal notes                               |
| 15  | `shared-inbox`         | Inbox views, filtering, search, real-time Socket.IO room fan-out                                             |
| 16  | `campaigns`            | Audience preview, scheduling, batching, pacing, pause/resume/cancel, delivery reports                        |
| 17  | `automation`           | Rule triggers, conditions, actions, loop protection, execution history                                       |
| 18  | `developer-apis`       | Public developer REST API surface, API key generation/hashing/scopes/rotation/revocation                     |
| 19  | `customer-webhooks`    | Tenant outbound webhook endpoints, HMAC signing, SSRF checks, delivery/retry/replay                          |
| 20  | `notifications`        | Transactional emails (verification, reset, invites) and in-app alerts                                        |
| 21  | `analytics`            | Delivery/read/failure metrics, campaign & agent performance, aggregated rollups                              |
| 22  | `subscription-billing` | SaaS plans, subscription lifecycle, billing provider webhooks, invoices                                      |
| 23  | `usage-tracking`       | Metered usage records (messages, API calls, seats, storage) and plan limit enforcement                       |
| 24  | `audit-logs`           | Immutable security & admin event trail (auth, RBAC, keys, WABA, exports, billing)                            |
