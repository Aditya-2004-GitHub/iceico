# Queue & Worker Design (Redis + BullMQ)

## 1. Queue Topology

| Queue Name              | Worker Process          | Purpose                                                                    |
| ----------------------- | ----------------------- | -------------------------------------------------------------------------- |
| `outbound-messages`     | `message-worker`        | Dispatch individual WhatsApp messages/media to Meta Cloud API              |
| `meta-webhook-events`   | `webhook-worker`        | Process inbound Meta messages, status updates, and account/template events |
| `campaign-dispatch`     | `campaign-worker`       | Expand campaign audience batches and enqueue paced recipient sends         |
| `scheduled-campaigns`   | `scheduler`             | Trigger campaigns at `scheduled_at` with distributed lock protection       |
| `media-processing`      | `media-worker`          | Validate, fetch, transform, and store media in private S3 storage          |
| `customer-webhooks`     | `webhook-worker`        | Deliver HMAC-signed callbacks to tenant endpoints with retries             |
| `notifications`         | `media-worker` / shared | Send verification, password reset, invite, and alert emails                |
| `analytics-aggregation` | `scheduler` / analytics | Compute periodic delivery, campaign, and agent rollups                     |
| `imports-exports`       | `media-worker`          | Process CSV contact imports and data exports                               |
| `maintenance`           | `scheduler`             | Retention cleanup, stale outbox reconciliation, token health checks        |

---

## 2. WhatsApp Outbound Message Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Dashboard / Developer API
    participant API as Express Messaging API
    participant DB as PostgreSQL (Prisma)
    participant Outbox as Outbox / BullMQ<br/>(outbound-messages)
    participant Worker as Message Worker
    participant Meta as Meta Cloud API

    Client->>API: POST /messages (with Idempotency-Key)
    API->>API: Auth, Tenant Resolve, RBAC, Zod Validation
    API->>DB: Check consent/opt-out, 24h window/template & idempotency_keys
    alt Opted-out / Window Closed / Invalid
        API-->>Client: 422 / 403 Rejected
    else Valid Request
        API->>DB: TX: Insert messages (queued) + outbox_events + idempotency_keys
        API->>Outbox: Publish job to outbound-messages
        API-->>Client: 202 Accepted (queued)
        Outbox->>Worker: Consume job (with tenantId & messageId)
        Worker->>DB: Re-verify tenant status, opt-out & rate/plan limits
        Worker->>Meta: POST /{phone_number_id}/messages
        alt Meta 200 Accepted
            Meta-->>Worker: meta_message_id
            Worker->>DB: Update message (accepted, meta_message_id)
        else Transient Error (429 / 5xx / Network)
            Worker-->>Outbox: Retry with exponential backoff + jitter
        else Permanent Error (4xx Policy / Invalid Number)
            Worker->>DB: Mark message failed + error_code
        end
    end
```

---

## 3. Background Job Processing & Reliability Flow

```mermaid
flowchart LR
    DBWrite["DB Transaction<br/>(State + outbox_events)"] -->|"Relay / Enqueue"| Queue["BullMQ Queue<br/>(Redis)"]
    Queue -->|"Consume"| Worker["Worker Process<br/>(Tenant-Scoped + Paced)"]
    Worker -->|"Success"| Done["Mark Completed +<br/>Update PostgreSQL"]
    Worker -->|"Transient Failure"| Retry{"Attempts < Max?"}
    Retry -->|"Yes"| Backoff["Exponential Backoff + Jitter"]
    Backoff --> Queue
    Retry -->|"No"| DLQ["Dead-Letter State<br/>(Alert + Admin Replay)"]
    Reconciler["Scheduler Reconciler"] -->|"Scan unpublished outbox_events"| DBWrite
```

---

## 4. Reliability, Pacing & Recovery Rules

- **Transactional Outbox**: Critical jobs (outbound sends, campaign starts) write an `outbox_events` row inside the same PostgreSQL transaction as the domain record. If Redis is temporarily unavailable or restarts, a reconciler republishes unpublished outbox rows so no business state is silently lost.
- **Idempotency**: BullMQ `jobId`s are derived from deterministic keys (e.g., `msg:{messageId}`) and workers check current PostgreSQL state before calling Meta to prevent duplicate sends.
- **Retries & DLQ**: Transient failures (network timeouts, 5xx, 429 rate limits) retry with bounded exponential backoff and jitter. Permanent failures (invalid recipient, policy rejection) fail fast without retry loops. Exhausted jobs move to a dead-letter state for inspection and authorized replay.
- **Per-Tenant & Per-Number Pacing**: Concurrency and rate limiters respect tenant plan quotas and Meta account throughput.
- **Graceful Shutdown**: Workers listen for `SIGTERM`/`SIGINT`, stop accepting new jobs, allow active jobs to finish within a timeout, and close DB/Redis connections cleanly.

---

## 5. Phase 6 `meta-webhook-events` Implementation

- **Producer (`apps/api/src/modules/meta/meta.webhook-ingestor.ts`)**: Enqueues lightweight `{ webhookEventId, tenantId, provider: 'meta', eventType }` jobs with deterministic `jobId = meta-wh-{webhookEventId}`, `attempts: 5`, exponential backoff (`2000ms`), `removeOnComplete: { count: 1000 }`, `removeOnFail: { count: 5000 }`, and `enableOfflineQueue: false` so Redis outages fail fast without blocking HTTP `200` after PostgreSQL persistence.
- **Recovery (`POST /api/v1/platform-admin/webhooks/recover`)**: Authorized, CSRF-protected, and audited Platform Admin endpoint recovers `PENDING` events with `dispatched_at IS NULL` and retryable `FAILED` events (`attempt_count < 5`).
- **Consumer (`apps/worker/src/queues/meta-webhook.queue.ts`)**: Claims events atomically inside `runWithWorkerTenantContext(db, tenantId, ...)` (`app_user`), distinguishes `message` / `status` / `other` events, marks `PROCESSED`, retries transient errors (`FAILED`), and moves permanently malformed or exhausted events to `DEAD_LETTER` (`UnrecoverableError`).

## Phase 8: Outbound Messages Queue & Status/Inbound Webhook Processing

- **Queue**: `outbound-messages` (`QUEUE_NAMES.OUTBOUND_MESSAGES`), deterministic `jobId: out-msg-{messageId}`, exponential backoff with jitter, max 5 attempts.
- **Worker (`apps/worker/src/queues/outbound-message.queue.ts`)**: Atomically claims `QUEUED` rows (`metaMessageId IS NULL`) -> `PROCESSING`, re-checks purpose-specific consent (`CANCELLED` if revoked), enforces per-tenant Redis rate control, sends via Meta Cloud API, stores `wamid` (`SENT`), and never blind-resends on `AMBIGUOUS_TIMEOUT`.
- **Webhook (`apps/worker/src/queues/meta-webhook.queue.ts`)**: Processes `sent`, `delivered`, `read`, `failed` status events monotonically (never regressing `READ`), deduplicating via `(tenant_id, provider_event_id)`, and persists inbound customer messages (`INBOUND`).

## Phase 9: OutboxEvent & Socket.IO Redis Pub/Sub Relay

- **Transactional Outbox (`outbox_events`)**: API (`conversations`, `messages`) and Worker (`outbound-messages`, `meta-webhook-events`) persist `OutboxEvent` records inside the same PostgreSQL transaction as the state change (`conversation.*`, `message.created`, `message.status.updated`).
- **Post-Commit Publish**: API publishes directly to `RealtimeGateway` (`Socket.IO`) after commit; Worker publishes `RealtimeEventEnvelope` payloads to Redis Pub/Sub (`REALTIME_PUBSUB_CHANNEL`) after commit, which API relays to authenticated tenant/conversation rooms. Both mark `published_at` after emission.
- **Socket.IO Redis Adapter**: Uses `@socket.io/redis-adapter` when `REDIS_URL` is configured (falling back to in-memory if Redis is unavailable). Redis must remain private on the backend network and never be exposed to browsers.

## Phase 4: Outbound Direct Media Upload & Dispatch

- **Streaming Meta Upload (`apps/worker/src/meta/meta-sender.ts`)**: When `outbound-messages` claims an `IMAGE`, `DOCUMENT`, or `VIDEO` message, it checks `MediaAssetMetaUpload` for a non-expired `metaMediaId` scoped to `(tenantId, mediaAssetId, phoneNumberId)` (5-minute expiry safety buffer). On cache miss, it streams from `MediaStorageService.getObjectStream()` directly into a streaming `multipart/form-data` `POST /{PHONE_NUMBER_ID}/media` request outside any open PostgreSQL transaction, then upserts `MediaAssetMetaUpload` with a 30-day TTL.
- **Safety & Retries**: Upload timeouts/network interrupts are classified as `TRANSIENT` (safe to retry without risking duplicate WhatsApp sends). Once `sendMediaMessage()` (`POST /{PHONE_NUMBER_ID}/messages`) is called, `AMBIGUOUS_TIMEOUT` / `AMBIGUOUS_NETWORK` still transitions the message to `UNKNOWN` without blind resends, and `SENT` / `DELIVERED` / `READ` / `FAILED` progress normally through Meta webhooks and `OutboxEvent` realtime updates.

## Phase 5: Inbound Media Processing & Outbox Dispatch

- **Inbound Webhook Extraction (`apps/worker/src/queues/meta-webhook.queue.ts`)**: `applyInboundMessageWebhook()` persists inbound `IMAGE`, `DOCUMENT`, and `VIDEO` messages immediately (preserving `caption` in `Message.caption`, updating `Conversation.lastMessagePreview`, and emitting `message.created`). For messages with a provider `mediaId`, it atomically creates a `media.inbound.requested` `OutboxEvent` in the same PostgreSQL transaction and enqueues `QUEUE_NAMES.MEDIA_PROCESSING` (`jobId: inbound-media-{messageId}`), with `recoverPendingInboundMediaRequests()` replaying any unpublished outbox entries after Redis outages.
- **Media Processing Worker (`apps/worker/src/queues/media-processing.queue.ts`)**: Loads trusted `Message`, `PhoneNumber`, and `WhatsappBusinessAccount` rows under PostgreSQL RLS, resolves the WABA credential, fetches fresh `GET /{MEDIA_ID}` metadata on every attempt (never persisting temporary download URLs), and streams `GET <url>` over HTTPS from validated Meta CDN hosts (`redirect: 'manual'` with per-hop host revalidation).
- **Streaming Validation & Concurrency**: Streams through `file-type` magic-byte verification (first ~4.1 KB only), incremental SHA-256 verification, and bounded byte-count enforcement into `MediaStorageService.putObject()` (`@aws-sdk/lib-storage` `Upload` for unknown-length streams). Acquires a `FOR UPDATE` row lock on `messages` in the final short transaction to create `MediaAsset` (`origin: META_INBOUND`, `scanStatus: PENDING` when `MEDIA_MALWARE_SCAN_ENABLED=true` else `SKIPPED`), attach `Message.mediaAssetId`, emit `message.status.updated`, and clean up orphaned objects on DB error or lost concurrency races.
