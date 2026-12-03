# Security Guidelines & Threat Assessment

## 1. Non-Negotiable Security Rule

Security controls (authentication, RBAC, tenant isolation, Zod validation, webhook signature verification, SSRF checks, and rate limiting) **must never be weakened or bypassed** to make a demo or phase pass. If a capability cannot be implemented securely within a phase, it must be marked **BLOCKED**.

---

## 2. Authentication & Authorization Plan

### 2.1 Password & Session Security

- **Password Hashing**: `Argon2id` with safe memory/time/parallelism parameters. Plaintext passwords are never logged or stored.
- **Email Verification & Password Reset**: Time-limited, single-use cryptographically random tokens stored hashed in PostgreSQL.
- **Browser Sessions**:
  - Short-lived access token + rotating refresh token stored in `HttpOnly`, `Secure`, `SameSite=Lax` (or `Strict` where compatible) cookies—never in `localStorage`.
  - **Refresh-Token Reuse Detection**: Refresh tokens belong to a token family; presenting a previously rotated/revoked refresh token immediately revokes the entire session family and logs a security audit event.
  - **Local HTTP vs. Production HTTPS Cookies**: In local HTTP development (`NODE_ENV=development`), `COOKIE_SECURE` defaults to `false` (`COOKIE_SAME_SITE=lax`) so `http://localhost` browsers accept cookies. In `NODE_ENV=production`, `COOKIE_SECURE` defaults to `true` (HTTPS required) and `ACCESS_TOKEN_SECRET` must be explicitly configured (minimum 32 characters).
  - **Mail Delivery**: Email verification and password reset use a provider-independent `MailAdapter` (`DevMailAdapter` in development, which logs safely without sending real emails or requiring SMTP credentials).
- **CORS**: Explicit allowlist of trusted origins (`WEB_ORIGIN`); wildcard credentialed CORS is forbidden.

### 2.2 Role-Based Access Control (RBAC)

| Role                   | Scope                | Typical Permissions                                                               |
| ---------------------- | -------------------- | --------------------------------------------------------------------------------- |
| `Platform super admin` | Entire SaaS          | Manage tenants, plans, platform settings, system health, audit logs               |
| `Platform support`     | Limited platform ops | Tenant status/diagnostics only; no unrestricted message content access by default |
| `Tenant owner`         | Single tenant        | Full workspace config, billing, team, WABA connections, API keys                  |
| `Tenant admin`         | Single tenant        | Manage users, contacts, templates, campaigns, settings                            |
| `Manager`              | Single tenant        | Manage conversations, campaigns, assigned team members                            |
| `Agent`                | Assigned inbox scope | View/reply to permitted conversations, update assigned records                    |
| `Developer`            | Single tenant        | Manage API keys, outbound webhooks, view API docs & usage                         |
| `Read-only analyst`    | Single tenant        | Read permitted dashboards and reports                                             |

### 2.3 Developer API Keys

- Generated with CSPRNG, prefixed for identification (e.g., `wa_live_...`), **shown once** at creation, and stored only as a cryptographic hash (`api_keys.key_hash`).
- Scoped by permission (`messages:send`, `contacts:read`, etc.), revocable immediately, rotatable, and tracked via `last_used_at`.

---

## 3. Application & Infrastructure Controls

- **Input Validation & Injection**: Every request body, query, and param is validated via **Zod**. SQL injection is prevented via Prisma parameterized queries (no raw string-interpolated SQL). XSS is mitigated by Angular template sanitization, strict Content-Security-Policy (CSP), and output encoding.
- **Secrets Management**: All Meta app secrets, token encryption keys (`ENCRYPTION_KEY`), JWT/cookie secrets, and DB credentials live in environment/secrets manager—never in Git or client bundles. Meta access tokens are encrypted at rest (envelope encryption / KMS).
- **SSRF Protection (Customer Webhooks)**: Validate URLs (HTTPS only in production); resolve DNS and block loopback (`127.0.0.0/8`, `::1`), private RFC1918 (`10/8`, `172.16/12`, `192.168/16`), link-local (`169.254.0.0/16` cloud metadata), and disallow unvalidated HTTP redirects.
- **File Uploads**: Private S3-compatible bucket; validate MIME type via magic bytes (not just extension), enforce strict size limits, scan for malware where supported, and serve via short-lived signed URLs.
- **Logging & Audit**: Structured JSON logs redact `Authorization`, cookies, API keys, Meta tokens, OTPs, and message bodies. `audit_logs` records logins, role changes, API key lifecycle, WABA connections, exports, and admin actions.
- **Supply Chain**: Automated dependency and secret scanning in GitHub Actions.

---

## 4. Security Threat Assessment

| Threat                                            | Impact                                     | Mitigation                                                                                            |
| ------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| **Cross-Tenant IDOR** (manipulating resource IDs) | Critical data breach                       | `tenant_id` derived from auth context; every query scoped by `tenant_id`; negative cross-tenant tests |
| **Meta Webhook Spoofing / Replay**                | Fake inbound messages / state corruption   | Raw-body `X-Hub-Signature-256` HMAC check; deduplication via `webhook_events`                         |
| **Refresh Token / Session Theft**                 | Account takeover                           | `HttpOnly`/`Secure` cookies, short access TTL, refresh rotation + reuse detection                     |
| **SSRF via Customer Webhook URLs**                | Internal network / cloud metadata exposure | Scheme allowlist, DNS resolution IP blocklist, redirect blocking                                      |
| **Brute-Force / Credential Stuffing**             | Unauthorized login                         | Distributed Redis rate limits (`rl:login:{ip}:{identity}`), progressive backoff                       |
| **Opt-Out Bypass**                                | Legal/Meta policy violation & account ban  | Server-side & worker-side consent/suppression checks before enqueue and send                          |
| **Secret Leakage in Logs / Errors**               | Credential compromise                      | Centralized error handler strips stack/secrets; logger redaction rules                                |

---

## 5. Phase 3 Security Hardening Controls

- **Atomic Refresh Rotation & Concurrent Replay**: `AuthRepository.rotateSession()` creates the replacement session and conditionally updates the original (`revokedAt IS NULL AND replacedBySessionId IS NULL AND expiresAt > now`) inside a single Prisma transaction. If `count !== 1`, the transaction rolls back the candidate replacement and `AuthService.refresh()` revokes the entire `familyId` (`TOKEN_REUSE_DETECTED`).
- **Atomic Single-Use Tokens**: `consumeEmailVerificationToken()` and `consumePasswordResetToken()` use conditional `updateMany` (`usedAt IS NULL AND expiresAt > now`) inside transactions, preventing concurrent double-consumption.
- **Race-Safe Registration**: `AuthService.register()` handles PostgreSQL `P2002` unique violations and maps them to `409 EMAIL_EXISTS` without leaking database details.
- **Email Delivery Resilience**: `AuthService` catches `MailAdapter` errors safely, logs only non-sensitive metadata (`userId`, error name), and preserves user recovery via `/auth/resend-verification` and `/auth/forgot-password`.

- **Dedicated DB Roles & Audit-Log Hardening**: `app.current_scope` GUC was removed; privileged operations use dedicated roles (`auth_system_user`, `webhook_ingest_user`, `platform_admin_user`) enforced via `CURRENT_USER` in RLS policies. `app_user` can only insert `audit_logs` when `tenant_id = current_tenant_id` and `actor_user_id = current_user_id` (preventing cross-tenant, platform-level, or impersonated audit writes).

- **Mandatory Runtime Role Enforcement**: API and worker processes require `APP_DATABASE_URL` (`app_user`) and never fall back to `DATABASE_URL` (which is reserved for migrations, seeding, and role provisioning). API also requires `AUTH_DATABASE_URL` (`auth_system_user`) for global authentication audit writes and verifies both effective PostgreSQL roles (`SELECT current_user`) before listening.

---

## 6. Phase 4 Platform Admin Security Controls

- **Per-Tenant Serialization for Owner Protection**: `PlatformAdminRepository.updateMembershipStatus()` and `removeMembership()` acquire a PostgreSQL row-level exclusive lock on the target tenant (`SELECT id FROM "tenants" WHERE id = $1::uuid FOR UPDATE`) inside `$transaction` before checking active `Tenant Owner` counts and executing conditional `updateMany`/`deleteMany`. This prevents concurrent requests from suspending or deleting the final two active owners simultaneously.
- **Verified `platform_admin_user` Least-Privilege Boundary**:
  - Created with `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`; owns `0` tables in schema `public`.
  - Granted `SELECT, INSERT, UPDATE, DELETE` on `public` tables and `USAGE, SELECT` on `public` sequences, with `UPDATE, DELETE` explicitly revoked on `audit_logs` (append-only).
  - Cannot `SET ROLE` to `app_user`, `auth_system_user`, or `webhook_ingest_user`; neither `app_user` nor `auth_system_user` can `SET ROLE platform_admin_user`.
  - Reads `subscriptions` and `usage_records` exclusively inside `platformAdminDb.withTenantContext(tenantId, ...)` (`set_config('app.current_tenant_id', ..., true)`), preserving transaction-local RLS on all 19 tenant business tables.
- **Fail-Closed Startup & Availability Trade-off**: API startup requires `PLATFORM_ADMIN_DATABASE_URL` and verifies `platform_admin_user` before listening (`apps/api/src/server.ts`). Failure to connect to `platform_admin_user` prevents the entire API from starting (fail-closed). If future high-availability requirements demand isolating tenant traffic from admin DB outages, `/api/v1/platform-admin` should be deployed as a separate API process/service (`admin.example.com`).
- **CSRF, Cookie & CORS Verification**: `wa_access` and `wa_refresh` are `HttpOnly`; `wa_csrf` is intentionally readable by JavaScript for Angular's `credentialsCsrfInterceptor` to send `X-CSRF-Token`, validated via constant-time comparison in `requireCsrf`; `Cookie` `Secure` is enforced in production (`NODE_ENV=production`); `cors` rejects unauthorized origins.

---

## 7. Phase 5 Meta Integration Spike Controls

- **Secret Isolation**: `META_APP_SECRET`, `META_TEST_ACCESS_TOKEN`, and `META_WEBHOOK_VERIFY_TOKEN` remain strictly server-side, are redacted from Pino logs, and are never returned to Angular.
- **OAuth State & Origin Validation**: Embedded Signup sessions issue an HMAC-SHA256 signed `state` token bound to `tenantId` and `userId` (`meta.state.ts`). Angular validates `window.postMessage` origins (`https://www.facebook.com`, `https://web.facebook.com`).
- **Tenant Asset Isolation**: `WhatsappBusinessAccount.metaWabaId` and `PhoneNumber.metaPhoneNumberId` global uniqueness + `app_user` RLS (`withTenantAndUserContext`) map `P2002` conflicts to `409 WHATSAPP_ASSET_CONFLICT` without cross-tenant discovery.
- **No Plaintext Token Storage**: `credentialRef` stores only `'meta:oauth-pending-kms'` in Phase 5; encrypted token persistence via KMS (`ENCRYPTION_KEY`) is deferred to Phase 6.
- **Webhook Raw-Body HMAC**: `POST /api/v1/webhooks/meta` verifies `X-Hub-Signature-256` against `req.rawBody` using `META_APP_SECRET` and `crypto.timingSafeEqual`.

---

## 8. Phase 6 Durable Webhook Ingestion Controls

- **Mandatory `webhook_ingest_user` Verification**: API requires `INGEST_DATABASE_URL` and verifies `current_user = 'webhook_ingest_user'` at startup (fail-closed, no `DATABASE_URL` or `app_user` fallback).
- **Quarantine Policy**: Events with unknown `meta_phone_number_id`/`meta_waba_id` or conflicting WABA/phone mappings are persisted as `QUARANTINED` (`tenant_id = NULL`) and never dispatched to any tenant worker.
- **No Unauthenticated Replay**: Pending/failed dispatch recovery is restricted to `POST /api/v1/platform-admin/webhooks/recover` (`requireAuth + requirePlatformAdmin + requireCsrf`) with `AuditLog` tracking.

## Phase 7 Security Controls: Consent, CSV Hygiene & Meta Credentials

- **Explicit Consent & Append-Only History**: Creating or importing contacts and adding/removing group members never grants `OPTED_IN` consent. `consent_records` has `UPDATE` revoked for `app_user` to guarantee an immutable history.
- **CSV Export Neutralization**: Non-phone text cells starting with `=`, `+`, `-`, `@`, tab, or CR are neutralized on export to prevent spreadsheet formula injection.
- **Meta WABA Credentials**: Exchanged Embedded Signup access tokens are encrypted at rest with AES-256-GCM (`enc:v1:...`), never logged, and never returned in API responses.

## Phase 8 Security Controls: Messaging Consent, Ambiguous Timeouts & Zero-PII Logs

- **Two-Stage Consent Enforcement**: Purpose-specific consent (`whatsapp_marketing`, `whatsapp_transactional`, `whatsapp_utility`) is checked at API enqueue AND re-checked immediately before Meta dispatch in the worker (`CANCELLED` if revoked).
- **Ambiguous Timeout Safety**: Network timeouts after POST dispatch throw `UnrecoverableError` (`AMBIGUOUS_TIMEOUT`) rather than blindly resending and duplicating customer messages.
- **Zero-PII Logging**: Message bodies, recipient phone numbers, and Meta access tokens are never written to Pino logs or `audit_logs.metadata_json`.

## Phase 9 Security Controls: Socket.IO & Shared Inbox Isolation

- **Cookie-Authenticated Socket.IO Handshake**: Validates `wa_access` JWT, checks `Session` (`revokedAt IS NULL`, `expiresAt > now()`, `tid === activeTenantId`), and verifies active `TenantMembership` + `contacts:read` permission inside `withTenantAndUserContext`.
- **Server-Derived Rooms & Subscription Checks**: Clients never supply `tenantId` or raw room names; `tenant:{tenantId}` is joined automatically from the verified session, and `conversation:subscribe` verifies the `conversationId` belongs to `socket.data.tenantId` under RLS before joining `tenant:{tenantId}:conversation:{conversationId}`.
- **Assignment & Status Validation**: `PATCH /api/v1/conversations/:conversationId/assignment` verifies the target `assignedUserId` holds an `ACTIVE` `TenantMembership` in the same tenant, and writes immutable `AuditLog` entries.
