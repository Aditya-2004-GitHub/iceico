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
- **Media Handling**: Supported media types (image, video, document, audio) are validated, stored in private S3 storage, and uploaded/referenced via official Meta media APIs.
- **Rate Limits & Error Mapping**: Do not hardcode Meta throughput tiers; configure per-phone-number pacing dynamically from account capability and map Meta error codes into retryable vs. permanent failures.
