# API Design Strategy

## 1. General Conventions

- **Base Path**: `/api/v1`
- **Documentation**: **OpenAPI 3.1** specification (`docs/API_SPECIFICATION.yaml`) maintained alongside route/Zod schema definitions.
- **Validation**: All request params, query strings, headers, and JSON bodies are validated with **Zod** in route middleware before reaching controllers.
- **Idempotency**: Write endpoints that trigger external side effects (e.g., `POST /messages`, `POST /campaigns/:id/schedule`) support an `Idempotency-Key` header backed by `idempotency_keys(tenant_id, key)`.

---

## 2. Standard Response Envelopes

### Success Envelope

```json
{
  "success": true,
  "data": {},
  "meta": {
    "requestId": "req_01J..."
  }
}
```

### Error Envelope

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": []
  },
  "meta": {
    "requestId": "req_01J..."
  }
}
```

Standard error codes include `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`, `CONFLICT`, `RATE_LIMITED`, `CONSENT_REQUIRED`, `WINDOW_CLOSED`, and `INTERNAL_ERROR`. Internal stack traces and secrets are never exposed in responses.

---

## 3. Pagination & Filtering

- **Cursor Pagination**: Mandatory for high-volume, append-heavy resources (`messages`, `message_events`, `conversations`, `webhook_deliveries`, `audit_logs`).
- **Page-Based Pagination**: Permitted only for smaller administrative lists (`tenants`, `roles`, `plans`, `templates`, `api_keys`).

---

## 4. Planned Endpoint Groups

| Area                    | Example Endpoints                                                                                                                                                                                                                                                                                                                                                                                        | Auth Mechanism                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **Health**              | `GET /health/live`, `GET /health/ready`                                                                                                                                                                                                                                                                                                                                                                  | Public (no secrets exposed)                                       |
| **Auth**                | `POST /auth/register`, `/login`, `/refresh`, `/logout`, `/verify-email`, `/forgot-password`, `/reset-password`; `GET /auth/me`                                                                                                                                                                                                                                                                           | Public / Session Cookie                                           |
| **Tenants**             | `GET/POST /tenants`, `GET/PATCH /tenants/:tenantId`, `POST /tenants/switch`                                                                                                                                                                                                                                                                                                                              | Session Cookie + RBAC                                             |
| **Team & RBAC**         | `GET/POST /members`, `POST /members/:id/invite`, `PATCH /members/:id/role`, `GET /roles`                                                                                                                                                                                                                                                                                                                 | Session Cookie + RBAC                                             |
| **WhatsApp Onboarding** | `GET /meta/embedded-signup/config`, `POST /meta/embedded-signup/session`, `POST /meta/embedded-signup/callback`, `GET /meta/assets`, `DELETE /meta/assets/:wabaId`, `POST /meta/admin/diagnostics`                                                                                                                                                                                                       | Session Cookie + RBAC / Platform Admin + CSRF                     |
| **WhatsApp Accounts**   | `GET /whatsapp/accounts`, `POST /whatsapp/accounts/:id/sync`, `DELETE /whatsapp/accounts/:id`                                                                                                                                                                                                                                                                                                            | Session Cookie + RBAC                                             |
| **Contacts & Consent**  | `GET/POST /contacts`, `GET/PATCH/DELETE /contacts/:id`, `POST /contacts/import`, `POST /contacts/:id/consent`                                                                                                                                                                                                                                                                                            | Session / API Key                                                 |
| **Templates**           | `GET/POST /templates`, `POST /templates/:id/submit`, `POST /templates/sync`                                                                                                                                                                                                                                                                                                                              | Session / API Key                                                 |
| **Messaging**           | `POST /messages` (returns `202 Accepted`), `GET /messages`, `GET /messages/:id`, `POST /messages/:id/retry`                                                                                                                                                                                                                                                                                              | Session / API Key                                                 |
| **Shared Inbox**        | `GET /conversations`, `GET /conversations/:id`, `POST /conversations/:id/reply`, `PATCH /conversations/:id/assign`                                                                                                                                                                                                                                                                                       | Session Cookie + RBAC                                             |
| **Campaigns**           | `GET/POST /campaigns`, `POST /campaigns/:id/preview`, `/schedule`, `/pause`, `/resume`, `/cancel`                                                                                                                                                                                                                                                                                                        | Session Cookie + RBAC                                             |
| **Automations**         | `GET/POST/PATCH/DELETE /automations`, `GET /automations/:id/runs`                                                                                                                                                                                                                                                                                                                                        | Session Cookie + RBAC                                             |
| **Developer Portal**    | `GET/POST/DELETE /developer/api-keys`, `GET/POST/PATCH/DELETE /developer/webhooks`, `POST /developer/webhooks/:id/replay`                                                                                                                                                                                                                                                                                | Session Cookie + RBAC                                             |
| **Usage & Billing**     | `GET /usage`, `GET /billing/subscription`, `POST /billing/checkout`, `POST /webhooks/billing`                                                                                                                                                                                                                                                                                                            | Session / Provider Sig                                            |
| **Platform Admin**      | `GET /platform-admin/overview`, `GET /platform-admin/tenants`, `GET /platform-admin/tenants/:tenantId`, `PATCH /platform-admin/tenants/:tenantId/status`, `GET /platform-admin/tenants/:tenantId/memberships`, `PATCH /platform-admin/tenants/:tenantId/memberships/:membershipId/status`, `DELETE /platform-admin/tenants/:tenantId/memberships/:membershipId`, `POST /platform-admin/webhooks/recover` | Session Cookie + `isPlatformAdmin` + CSRF + `platform_admin_user` |
| **Meta Webhooks**       | `GET /webhooks/meta` (verify), `POST /webhooks/meta` (events)                                                                                                                                                                                                                                                                                                                                            | Meta Verify Token / HMAC                                          |
