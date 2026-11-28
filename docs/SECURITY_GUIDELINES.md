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
  - **CSRF Protection**: Double-submit or synchronizer CSRF token required on state-changing cookie-authenticated requests.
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
