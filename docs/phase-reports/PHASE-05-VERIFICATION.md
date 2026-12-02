# Phase 5 Verification Report: Meta Developer Setup & Embedded Signup Spike (Testing Mode)

**Status:** Complete (Mock & Local Verification Passed; Real Meta Live Testing Not Executed Without Live Credentials — Awaiting User Approval)  
**Date:** 2026-12-01  
**Scope:** Phase 5 only — Meta Cloud API & Embedded Signup configuration, isolated Graph API client, OAuth state/callback & tenant asset mapping, raw-body webhook verification spike, Angular spike UI, tests, and documentation.

---

## 1. Verified Meta Contracts & Versions

- **Official Documentation Verified**: `developers.facebook.com/docs/whatsapp/`, `cloud-api`, `embedded-signup` (accessed 2026-12-01).
- **Graph API Version**: Configurable via `META_GRAPH_API_VERSION` (default `v26.0`; active supported Cloud API versions `v22.0`–`v27.0`).
- **Embedded Signup Version**: Configurable via `META_EMBEDDED_SIGNUP_VERSION` (default `v4`, using Facebook JS SDK `FB.login` with `config_id`, `response_type: 'code'`, `override_default_response_type: true`, `extras: { setup: {} }`, and `window.postMessage` origin validation against `https://www.facebook.com` and `https://web.facebook.com` for `WA_EMBEDDED_SIGNUP` `FINISH` / `CANCEL` / `ERROR`). Legacy v2/v3 `sessionInfoVersion: 3` and `feature` properties were removed.
- **Permissions**: `whatsapp_business_management`, `whatsapp_business_messaging`.

---

## 2. Database & Security Review

- **Schema & Migrations**: No new database migration was required; existing `whatsapp_business_accounts` (`meta_waba_id @unique`), `phone_numbers` (`meta_phone_number_id @unique`), and `audit_logs` tables (with `ENABLE + FORCE ROW LEVEL SECURITY` and `app_user` RLS policies) support Phase 5 cleanly.
- **Tenant Isolation & Conflict Prevention**: `MetaRepository` executes inside `db.withTenantAndUserContext(tenantId, userId, ...)` (`app_user`), derives `tenantId` solely from server-side `req.tenant.tenantId`, maps PostgreSQL `P2002` unique violations on `meta_waba_id` / `meta_phone_number_id` to `409 WHATSAPP_ASSET_CONFLICT`, and records `AuditLog` events (`meta.embedded_signup.*`, `meta.waba.connected`, `meta.waba.disconnected`).
- **Credential & Secret Boundary**: `META_APP_SECRET`, `META_TEST_ACCESS_TOKEN`, and `META_WEBHOOK_VERIFY_TOKEN` are never exposed to Angular or Pino logs. `WhatsappBusinessAccount.credentialRef` stores `'meta:oauth-pending-kms'` (zero plaintext tokens stored; KMS envelope encryption is scheduled for Phase 6).
- **Webhook Verification Spike**: `apps/api/src/app.ts` captures `req.rawBody` via `express.json({ verify })`; `GET /api/v1/webhooks/meta` validates `hub.mode` + `hub.verify_token` (`timingSafeEqual`); `POST /api/v1/webhooks/meta` validates `X-Hub-Signature-256` against `req.rawBody` with HMAC-SHA256 + `timingSafeEqual`.

---

## 3. Verification Results (Mock & Local vs Real Meta)

### 3.1 Mock & Local Automated Tests (Executed & Passed)

- `npm run test:db` — **PASS** (2 files, **11/11** tests)
- `npm run test:api` — **PASS** (6 files passed, 1 skipped [`meta.live.test.ts`], **28/28** non-skipped tests passed — includes `meta.test.ts` and `meta.integration.test.ts`)
- `npm run test:worker` — **PASS** (1 file, **2/2** tests)
- `npm run test:web` — **PASS** (4 files, **11/11** tests — includes `meta-setup.spec.ts`)
- `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build` — **PASS** (see full output below)

### 3.2 Real Meta API & Embedded Signup Testing Status

- **Read-Only Live Meta API Verification (`meta.live.test.ts`)**: Reported as **PASS** by project owner (token validation, test WABA metadata, test phone number metadata).
- **One-Time Backend Template Test Message (`npm --workspace=apps/api run meta:send-test`)**:
  - **Template**: `hello_world` (`en_US`)
  - **Single-Request & Zero-Retry Guarantee**: `MetaGraphClient.sendTemplateMessage()` executes exactly one `POST https://graph.facebook.com/v26.0/{phoneNumberId}/messages` request with a 10s `AbortSignal.timeout` and zero automatic retry loops.
  - **Observed Run Output**: Executed by project owner outside agent tool session (`wamid` and HTTP `200` status not directly printed in agent terminal output — record `<REDACTED_WAMID>` from local run log if archiving).
- **Interactive Embedded Signup Popup & HTTPS Tunnel**: Pending interactive browser/tunnel test.

---

## 4. Local Testing & Opt-In Real Meta Instructions

1. Copy `.env.example` Meta variables into `.env` (`META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID`, `META_WEBHOOK_VERIFY_TOKEN`, `META_OAUTH_REDIRECT_URI`).
2. Start an HTTPS tunnel to `http://localhost:4000` and register `https://<tunnel>/api/v1/webhooks/meta` in Meta App > Webhooks.
3. For opt-in live Cloud API diagnostics, set `META_RUN_REAL_TESTS=true`, `META_TEST_ACCESS_TOKEN`, `META_TEST_WABA_ID`, and `META_TEST_PHONE_NUMBER_ID`, then run `npm run test:api`.

---

## 5. Outstanding Limitations & Production Prerequisites

- **Limitations**: Plaintext Meta access tokens are intentionally not persisted (`meta:oauth-pending-kms`); full webhook deduplication/worker ingestion (`webhook_events` + `meta-webhook-events` queue) is deferred to Phase 6.
- **Production Prerequisites**: Meta Tech Provider verification, App Review (Advanced Access for `whatsapp_business_management` & `whatsapp_business_messaging`), Live Mode activation, KMS envelope encryption (`ENCRYPTION_KEY`), and Phase 6 durable webhook ingestion.
