# Meta WhatsApp Integration Plan

## 1. Official Integration Policy

- **Official APIs Only**: All WhatsApp capabilities use the **official Meta WhatsApp Cloud API**, **Meta Embedded Signup**, and **Meta Webhooks**.
- **Per-Tenant Assets**: Each customer business connects its own eligible WhatsApp Business Account (WABA) and phone number. The platform **must not** share one WhatsApp number across unrelated tenants.
- **External Dependency Notice**: Meta Tech Provider onboarding, App Review, Advanced Access permissions, pricing, messaging tiers, and number coexistence/migration rules are **external Meta-controlled gates** that change over time. They **must be verified against current official Meta documentation** before production commitment and cannot be bypassed or simulated with mocks as proof of readiness.

---

## 2. Meta Prerequisites & External Approval Gates

1. **Company Business Portfolio & Meta App**: Create a company-owned Meta Business Portfolio and Developer App with the WhatsApp product enabled, plus privacy policy, terms, and data-deletion URLs.
2. **Tech Provider Onboarding (External Gate)**: Confirm current Meta Tech Provider / partner eligibility and onboarding requirements for multi-tenant SaaS.
3. **App Review & Permissions (External Gate)**: Identify and obtain Advanced Access for the required permissions (typically `whatsapp_business_management`, `whatsapp_business_messaging`, and `business_management` as dictated by the current Embedded Signup documentation).
4. **Webhook Configuration**: Register HTTPS callback URL (`POST /webhooks/meta`), verify token (`GET /webhooks/meta`), and subscribe to required WABA fields (`messages`, template status, account updates).

---

## 3. Customer Embedded Signup Flow

1. Tenant owner clicks **Connect WhatsApp** in the Angular onboarding screen.
2. Backend generates a short-lived, cryptographically signed, tenant-bound `state` token and records an audit event.
3. Angular launches Meta's Embedded Signup flow using the approved Meta App ID and Configuration ID.
4. Meta returns an authorization code / asset metadata via the documented callback.
5. Backend validates `state`, exchanges the code server-side for access credentials, discovers the shared WABA(s) and phone number(s), and completes registration steps.
6. Backend encrypts and stores credential references, `meta_waba_id`, `meta_phone_number_id`, display number, and token metadata.
7. Backend ensures webhook subscription, syncs existing templates, and displays connection health (`Connected`, `Pending Review`, `Action Required`, or `Failed`).

---

## 4. Existing Number Eligibility & Migration Caution

Before onboarding a customer number, classify its current state:

- Standard WhatsApp Messenger
- WhatsApp Business App
- Already on WhatsApp Cloud API
- Connected via another BSP/Tech Provider

Because migration and coexistence eligibility depend on country, account type, and active Meta programs, the platform must **never** instruct a customer to delete an existing WhatsApp account until the current official Meta-supported path is verified.

---

## 5. Policy & Messaging Controls

- **24-Hour Customer Service Window**: Free-form replies are permitted only when an active customer-initiated service window is open; outside the window, only approved WhatsApp templates may be sent.
- **Consent & Opt-Out**: CRM phone numbers are not proof of marketing opt-in. `consent_records` and suppression status are enforced server-side in both API services and BullMQ workers.
- **Media Handling**: Supported outbound media types (`IMAGE`: JPEG/PNG up to 5 MB, `DOCUMENT`: PDF up to 100 MB, `VIDEO`: MP4/3GPP up to 16 MB) are validated, stored in private S3/MinIO storage, streamed directly to `POST /{PHONE_NUMBER_ID}/media` (`v27.0`), cached per `(tenantId, mediaAssetId, phoneNumberId)` in `MediaAssetMetaUpload` for 30 days, and sent via `POST /{PHONE_NUMBER_ID}/messages` with `{ id, caption?, filename? }`. Inbound `IMAGE`, `DOCUMENT`, and `VIDEO` webhooks schedule `media-processing` via durable `OutboxEvent`, retrieve fresh `GET /{MEDIA_ID}` metadata, stream authenticated HTTPS downloads from Meta CDN hosts, validate magic bytes/size/SHA-256 into private storage, and attach `MediaAsset` (`origin: META_INBOUND`). When `MEDIA_MALWARE_SCAN_ENABLED=true`, inbound and uploaded assets remain gated (`409 MEDIA_SCAN_PENDING` / `403 MEDIA_SCAN_REQUIRED`) until marked `CLEAN` by a scanner.
- **Rate Limits & Error Mapping**: Do not hardcode Meta throughput tiers; configure per-phone-number pacing dynamically from account capability and map Meta error codes into retryable vs. permanent failures.

---

## 6. Phase 5 Development-Mode Setup & Testing Spike

- **Verified Official Contracts (2026-12-01)**:
  - **Graph API**: `v26.0` (default via `META_GRAPH_API_VERSION`; active versions `v22.0`–`v27.0`). Base URL: `https://graph.facebook.com/{version}`.
  - **Embedded Signup**: `v4` (`META_EMBEDDED_SIGNUP_VERSION=v4`), using Facebook JS SDK `FB.login` with `config_id`, `response_type: 'code'`, `override_default_response_type: true`, `extras: { setup: {} }`, and `window.addEventListener('message', ...)` validating `event.origin` (`https://www.facebook.com`, `https://web.facebook.com`) for `WA_EMBEDDED_SIGNUP` (`FINISH`, `CANCEL`, `ERROR`). Legacy v2/v3 `sessionInfoVersion` and `feature` properties are not used.
  - **Required Permissions**: `whatsapp_business_management`, `whatsapp_business_messaging`.
- **Meta Developer App Setup (Development Mode)**:
  1. Create a Meta App in `developers.facebook.com` and add **WhatsApp** and **Facebook Login for Business**.
  2. Keep the app in **Development Mode**; assign Developers/Testers under **App Roles**.
  3. Under **WhatsApp > API Setup**, obtain the temporary access token, Test Business Account (`META_TEST_WABA_ID`), and Test Phone Number (`META_TEST_PHONE_NUMBER_ID`), and add approved test recipient numbers.
  4. Under **Facebook Login for Business > Configurations**, create an Embedded Signup configuration (`META_CONFIG_ID`) and add `META_OAUTH_REDIRECT_URI` (`http://localhost:4200/meta-setup`) to **Valid OAuth Redirect URIs**.
  5. Start an HTTPS tunnel (e.g., `ngrok http 4000` or Cloudflare Tunnel) and configure Meta **Webhooks** callback `https://<tunnel-host>/api/v1/webhooks/meta` with `META_WEBHOOK_VERIFY_TOKEN`, subscribing to `messages`.
- **Environment Variables**: `META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID`, `META_GRAPH_API_VERSION`, `META_EMBEDDED_SIGNUP_VERSION`, `META_WEBHOOK_VERIFY_TOKEN`, `META_OAUTH_REDIRECT_URI`, plus optional `META_RUN_REAL_TESTS=true`, `META_TEST_ACCESS_TOKEN`, `META_TEST_WABA_ID`, `META_TEST_PHONE_NUMBER_ID`.
- **Running Opt-In Real Meta Tests**:
  - Set `META_RUN_REAL_TESTS=true` and `META_TEST_ACCESS_TOKEN` / `META_TEST_WABA_ID` / `META_TEST_PHONE_NUMBER_ID` in `.env`, then run `npm run test:api`. CI never requires live Meta credentials.
- **Production Prerequisites**: Tech Provider verification, Meta App Review (Advanced Access), Live Mode switch, KMS/envelope encryption for `WhatsappBusinessAccount.credentialRef` (Phase 6), and durable BullMQ webhook ingestion (Phase 6).
