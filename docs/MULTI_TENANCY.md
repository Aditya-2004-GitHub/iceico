# Multi-Tenancy & Isolation Strategy

## 1. Core Tenets

1. **A tenant is a customer workspace**, not a WhatsApp phone number. A single tenant may connect multiple WABAs/phone numbers (when permitted), and a single user may belong to multiple tenants via `tenant_memberships`.
2. **Never trust client-supplied `tenant_id`**: Tenant identity is resolved exclusively on the server from the authenticated session (active workspace claim + verified membership) or the hashed developer API key.
3. **Defense in depth**: Isolation is enforced across the API middleware, service/policy layer, repository queries, PostgreSQL constraints, Redis keys, BullMQ job payloads, Socket.IO rooms, and S3 object paths.

---

## 2. Tenant Isolation & Authentication Flow

```mermaid
sequenceDiagram
    autonumber
    actor User as Tenant User / API Client
    participant API as Express API Middleware
    participant Auth as Auth / API Key Service
    participant DB as PostgreSQL
    participant Repo as Tenant-Scoped Repository

    alt Browser Session (HttpOnly Cookie + CSRF)
        User->>API: Request + Access Cookie + CSRF Header
        API->>Auth: Verify JWT/Session & CSRF Token
        Auth->>DB: Check active session & user status
        API->>DB: Verify tenant_memberships(user_id, active_tenant_id) + Role Permissions
    else Developer API (Bearer API Key)
        User->>API: Request + Authorization: Bearer sk_live_...
        API->>Auth: Hash key -> Lookup api_keys.key_hash
        Auth->>DB: Verify not revoked, not expired, check scopes
        Auth-->>API: Bind immutable tenant_id from api_keys row
    end

    alt Invalid Auth / Missing Membership / Insufficient Scope
        API-->>User: 401 Unauthorized or 403 Forbidden
    else Valid Tenant Context
        API->>Repo: Execute operation with trusted ctx.tenantId
        Repo->>DB: WHERE tenant_id = ctx.tenantId AND id = :resourceId
        DB-->>Repo: Tenant-owned records only
        Repo-->>User: 200 OK (Normalized DTO)
    end
```

---

## 3. Isolation Across Every Layer

### 3.1 Database Layer (PostgreSQL + Prisma)

- Every tenant-owned table includes a non-null `tenant_id` (UUID) foreign key referencing `tenants(id)`.
- **Composite Unique Constraints**: Uniqueness is scoped to the tenant where appropriate—e.g. `contacts(tenant_id, phone_e164)`, `tenant_memberships(tenant_id, user_id)`, `idempotency_keys(tenant_id, key)`.
- **Cross-Tenant FK Prevention**: Child tables either carry `tenant_id` directly and/or reference composite unique keys `(tenant_id, id)` on parent tables so a database constraint physically blocks linking Tenant A's campaign to Tenant B's contact or template.
- **Repository Discipline**: Every repository method accepts `tenantId` as an explicit required parameter (derived from `RequestContext`, never from `req.body`).
- **PostgreSQL Row-Level Security (RLS) Implementation (Phase 3)**:
  - **Enabled & Forced**: `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` are active on all **20** strictly tenant-owned tables (`tenant_memberships`, `subscriptions`, `usage_records`, `whatsapp_business_accounts`, `phone_numbers`, `message_templates`, `contacts`, `contact_groups`, `contact_group_members`, `consent_records`, `conversations`, `messages`, `message_events`, `campaigns`, `campaign_recipients`, `webhook_endpoints`, `webhook_deliveries`, `api_keys`, `idempotency_keys`, `outbox_events`), plus 4 hybrid/ingestion tables (`roles`, `role_permissions`, `audit_logs`, `webhook_events`) = **24 RLS-protected tables**.
  - **Database Role Separation**: Ordinary API & worker runtime queries connect as `app_user` (`APP_DATABASE_URL`). Privileged operations use dedicated least-privilege roles (`auth_system_user` for global auth audits, `webhook_ingest_user` for `webhook_events`, `platform_admin_user` for platform administration) rather than a forgeable `app.current_scope` GUC.
  - **Threat Model & Trust Boundary**: `app.current_tenant_id` and `app.current_user_id` are transaction-local GUCs (`set_config(..., true)`). Because `app_user` can execute `set_config`, RLS is **defense-in-depth against accidental query omissions or missing `WHERE tenant_id` filters**—not an independent security boundary against arbitrary SQL execution under `app_user`. All tenant IDs must originate from verified sessions, memberships, or hashed API keys.

### 3.2 Background Jobs (BullMQ)

- Every tenant-scoped job payload **must** include `tenantId` validated at enqueue time.
- Workers re-verify tenant status (active/not suspended) and resource ownership (`WHERE tenant_id = job.data.tenantId`) before calling Meta or mutating state.
- Inbound Meta webhooks resolve `tenant_id` strictly from the verified `phone_number_id` / `waba_id` mapping stored in PostgreSQL—never from unverified payload fields.

### 3.3 Real-Time (Socket.IO)

- Socket.IO handshake authenticates the user session cookie (same trust boundary as REST).
- Server verifies `tenant_memberships` before joining the socket to `tenant:{tenantId}` or `tenant:{tenantId}:conversation:{convId}`.
- Clients **cannot** arbitrarily emit `join` events for another tenant's room; room membership is assigned server-side.

### 3.4 Redis Cache & Rate Limiting

- All tenant-scoped Redis keys are prefixed with `tenant:{tenantId}:...` (e.g., `cache:tenant:{tenantId}:settings`, `rl:api:{tenantId}:{route}:{window}`).
- Global/platform keys use distinct prefixes (`rl:login:{ip}:{identity}`).

### 3.5 Object Storage (S3-Compatible)

- Media, CSV imports, and exports are stored under tenant-prefixed keys: `tenants/{tenantId}/{category}/{uuid}`.
- Buckets are strictly private; downloads use short-lived, server-generated signed URLs issued only after tenant + RBAC authorization.

### 3.6 Tenant-Aware Repository & Worker Pattern (Phase 3 Hardening)

- **API Routes**: Routes accessing RLS-protected tenant-owned data must apply `createRequireAuthMiddleware` -> `createRequireTenantMiddleware(prisma, db)` -> `requirePermission(...)` and execute queries via `req.tenantDb.run((tx) => ...)` (which wraps `db.withTenantContext(tenantId, fn)`).
- **Worker Jobs**: Background jobs accessing tenant-owned data must use `runWithWorkerTenantContext(db, job.data.tenantId, (tx) => ...)` with `APP_DATABASE_URL` (`app_user`).
- **Global Auth/Selection Routes**: Registration, login, logout, membership listing, and tenant switching remain outside `requireTenant` and do not wrap entire HTTP requests in a single transaction.

---

## 4. Database Model Security Classification (30 Models)

| Classification                             | Models                                                                                                                                                                                                                                                                                                                                        | RLS / Access Policy                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Strictly Tenant-Owned (20)**          | `TenantMembership`, `Subscription`, `UsageRecord`, `WhatsappBusinessAccount`, `PhoneNumber`, `MessageTemplate`, `Contact`, `ContactGroup`, `ContactGroupMember`, `ConsentRecord`, `Conversation`, `Message`, `MessageEvent`, `Campaign`, `CampaignRecipient`, `WebhookEndpoint`, `WebhookDelivery`, `ApiKey`, `IdempotencyKey`, `OutboxEvent` | `ENABLE + FORCE ROW LEVEL SECURITY`. Strict `tenant_id = current_tenant_id`. `TenantMembership` additionally allows `SELECT` for `user_id = current_user_id` during self-membership resolution, and DB triggers enforce `Role.tenant_id = TenantMembership.tenant_id` or global `is_system = true`.                                                                              |
| **2. Hybrid Tenant / System (3)**          | `Role`, `RolePermission`, `AuditLog`                                                                                                                                                                                                                                                                                                          | `ENABLE + FORCE ROW LEVEL SECURITY`. `Role`/`RolePermission`: tenant roles isolated to `tenant_id`; global `is_system = true` roles readable in authenticated context, mutable only by `platform_admin`. `AuditLog`: append-only (`REVOKE UPDATE, DELETE`); tenants read only their own `tenant_id`; `tenant_id IS NULL` platform/auth audits readable only by `platform_admin`. |
| **3. Platform Ingestion (1)**              | `WebhookEvent`                                                                                                                                                                                                                                                                                                                                | `ENABLE + FORCE ROW LEVEL SECURITY`. `INSERT`/`UPDATE` restricted to `webhook_ingest_user`/`platform_admin_user`, plus tenant-scoped `app_user` `UPDATE` for worker state transitions; unassigned/quarantined (`tenant_id IS NULL`) events hidden from tenants; assigned events readable only by matching `tenant_id`.                                                           |
| **4. User-Owned / Auth Identity (3)**      | `User`, `Session`, `AuthToken`                                                                                                                                                                                                                                                                                                                | Global identity & auth tables accessed via `AuthRepository` with strict `userId` / hashed token lookups; never exposed via tenant-scoped endpoints.                                                                                                                                                                                                                              |
| **5. Shared System / Platform Config (3)** | `Tenant`, `Permission`, `Plan`                                                                                                                                                                                                                                                                                                                | `Permission` & `Plan` are read-only for `app_user` (`REVOKE INSERT, UPDATE, DELETE`). `Tenant` is resolved via verified `TenantMembership` or `platform_admin` operations without exposing `settings_json` in unrestricted queries.                                                                                                                                              |

- **Runtime Connection Separation**: Neither API nor worker falls back to `DATABASE_URL`. Both verify `current_user = 'app_user'` at startup, and API verifies `current_user = 'auth_system_user'` for global auth audit logging.

## Phase 7: Contacts, Consent, Groups & Templates Isolation

- All Phase 7 endpoints derive `tenantId` exclusively from `req.tenant.tenantId` (never from request body/params) and execute inside `withTenantAndUserContext(tenantId, userId)`.
- Composite foreign keys (`(tenant_id, group_id)`, `(tenant_id, contact_id)`, `(tenant_id, waba_id)`) plus PostgreSQL RLS prevent cross-tenant group memberships and template associations.
