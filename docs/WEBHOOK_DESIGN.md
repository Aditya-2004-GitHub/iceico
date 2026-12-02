# Webhook Design (Inbound Meta & Outbound Customer)

## 1. WhatsApp Inbound Message & Status Flow

```mermaid
sequenceDiagram
    autonumber
    participant Meta as Meta Cloud API
    participant API as Express Webhook Ingress<br/>(/webhooks/meta)
    participant DB as PostgreSQL
    participant Q as Redis / BullMQ<br/>(meta-webhook-events)
    participant Worker as Webhook Worker
    participant Socket as Socket.IO (Redis Adapter)
    participant Cust as Customer Webhook Endpoint

    Meta->>API: POST /webhooks/meta (Raw Bytes + X-Hub-Signature-256)
    API->>API: Compute HMAC-SHA256 over raw body using META_APP_SECRET
    alt Invalid Signature
        API-->>Meta: 401/403 Rejected (Log safely without secrets)
    else Valid Signature
        API->>DB: Insert webhook_events (deduplicate by provider + event_key)
        API->>Q: Enqueue job (meta-webhook-events)
        API-->>Meta: 200 OK (Fast acknowledgement)
        Q->>Worker: Consume job
        Worker->>DB: Resolve tenant via meta_phone_number_id / meta_waba_id
        Worker->>DB: Upsert contact, conversation, message / message_events
        Worker->>Socket: Emit tenant-scoped event to tenant:{tenantId}
        opt Customer Webhook Enabled for Event
            Worker->>DB: Create webhook_deliveries record
            Worker->>Cust: Enqueue/deliver signed POST (HMAC + SSRF check)
        end
    end
```

---

## 2. Meta Webhook Verification & Security

- **Verification (`GET /webhooks/meta`)**: Validates `hub.mode === 'subscribe'` and constant-time compares `hub.verify_token` against `META_WEBHOOK_VERIFY_TOKEN`, returning `hub.challenge`.
- **Raw-Body Signature Validation (`POST /webhooks/meta`)**: Express must preserve the **exact raw request buffer** (`req.rawBody`) prior to JSON parsing. Re-serializing parsed JSON breaks HMAC verification.
- **Deduplication & Idempotency**: Meta may deliver events more than once or out of order. `webhook_events` enforces uniqueness on `(provider, event_key)` (e.g., message ID + status/event fingerprint) so duplicate deliveries produce at most one business side effect.
- **Fast Ack**: Heavy DB updates, media fetches, Socket.IO broadcasts, and customer webhook deliveries never run synchronously on the HTTP ingress thread.

---

## 3. Customer Outbound Webhooks

Tenants can configure webhook endpoints in the Developer Portal to receive events (`message.received`, `message.sent`, `message.delivered`, `message.read`, `message.failed`, `campaign.completed`).

- **Signing**: Outbound payloads are signed with an endpoint-specific secret (`X-Webhook-Signature` HMAC-SHA256 over `timestamp + "." + payload`) with a timestamp header for replay protection.
- **SSRF Protection**: Target URLs are validated at registration and re-validated at delivery time (HTTPS required, DNS resolution checked against private/loopback/link-local/metadata IP ranges, redirects blocked).
- **Retries & Replay**: Failed deliveries (`webhook_deliveries`) retry on `customer-webhooks` queue with exponential backoff + jitter. Exhausted deliveries enter a failed state viewable in the Developer Portal with manual replay support.

---

## 4. Phase 6 Durable Webhook Ingestion Status

- `POST /api/v1/webhooks/meta` verifies `X-Hub-Signature-256` against `req.rawBody`, validates/classifies events via `extractMetaWebhookEvents`, resolves tenant ownership server-side via `webhook_ingest_user` (`INGEST_DATABASE_URL`, verified at startup) using `phone_numbers` -> `whatsapp_business_accounts`, quarantines unknown or mismatched mappings (`QUARANTINED`, `tenant_id = NULL`), persists durably to `webhook_events` (`(provider, event_key)` unique deduplication), and enqueues lightweight `{ webhookEventId, tenantId, provider, eventType }` references onto BullMQ `meta-webhook-events` (`dispatched_at` recorded).
- **Retention & Privacy**: Raw payloads are stored only in `webhook_events.payload_json` (RLS-protected, never logged in application logs). Processed and quarantined events should be purged or anonymized on a configurable retention schedule (Phase 12/13 maintenance job) to minimize PII retention.
