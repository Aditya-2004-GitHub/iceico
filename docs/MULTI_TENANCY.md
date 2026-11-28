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
- **PostgreSQL Row-Level Security (RLS) Evaluation (Phase 2)**:
  - RLS is **not enabled** in Phase 2 because authentication/session middleware and transaction-scoped tenant context (`SET LOCAL app.current_tenant_id`) are introduced in Phase 3, and the local/CI database roles currently own the schema (superuser/table owners bypass RLS unless `FORCE ROW LEVEL SECURITY` and a non-owner app role are provisioned).
  - **Phase 3 Plan**: Create a dedicated non-owner `app_user` PostgreSQL role, enable `FORCE ROW LEVEL SECURITY` on tenant-owned tables, and wrap tenant-scoped repository operations in `prisma.$transaction` with `SET LOCAL app.current_tenant_id = <tenantId>` (and worker jobs setting the same transaction-local variable). Application-layer scoping and composite foreign keys remain mandatory regardless of RLS.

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
