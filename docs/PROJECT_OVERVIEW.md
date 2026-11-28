# Project Overview

## 1. Executive Summary

The **WhatsApp SaaS Platform** is a multi-tenant B2B SaaS product that enables independent businesses (**tenants**) to connect their own eligible WhatsApp Business Accounts (WABAs) and phone numbers via **Meta's official WhatsApp Cloud API** and **Embedded Signup**, and manage customer communications, campaigns, automations, and developer integrations from a unified dashboard.

- **Platform Operator**: Owns and operates the SaaS software, infrastructure, billing plans, and Meta Tech Provider integration.
- **Customer Business (Tenant)**: Registers an isolated workspace, connects its own Meta Business Portfolio / WABA / phone number(s), manages contacts and consent, runs inbox/campaigns/automations, and optionally integrates via REST API and outbound webhooks.

---

## 2. Confirmed Technology Stack

| Layer          | Selection                                      | Constraints & Notes                                                                                                     |
| -------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Frontend       | Angular (latest stable, standalone)            | TypeScript, **Bootstrap 5**, **Font Awesome**, **plain CSS (no SCSS)**, reactive forms, route guards, HTTP interceptors |
| Backend        | Node.js (Active LTS) + Express.js + TypeScript | Modular monolith with separate worker entry points; Zod validation; OpenAPI 3.1                                         |
| Database       | PostgreSQL + Prisma ORM (stable)               | Migrations committed to Git; strict foreign keys, constraints, and indexes                                              |
| Cache & Queues | Redis + BullMQ                                 | Separate queues and worker processes; PostgreSQL remains source of truth                                                |
| Real-Time      | Socket.IO                                      | Tenant-authorized rooms; Redis adapter for multi-instance API                                                           |
| Object Storage | Private S3-compatible storage                  | Media, CSV imports, exports; signed URLs only                                                                           |
| WhatsApp       | Official Meta WhatsApp Cloud API               | Embedded Signup + Meta Webhooks; **no unofficial libraries or scraping**                                                |
| DevOps & CI    | Docker, GitHub, GitHub Actions                 | Lint, typecheck, test, build, migration checks, vulnerability scanning                                                  |

---

## 3. Functional Requirements (28 Core Capabilities)

| ID    | Requirement                                                     | Target Module(s)                        | MVP Pilot?                               |
| ----- | --------------------------------------------------------------- | --------------------------------------- | ---------------------------------------- |
| FR-01 | Multiple businesses (tenants) on one SaaS platform              | `tenants`                               | Yes                                      |
| FR-02 | Isolated accounts and business data per tenant                  | `tenants`, all data modules             | Yes                                      |
| FR-03 | Tenant registration, email verification, and secure login       | `auth`, `users`, `tenants`              | Yes                                      |
| FR-04 | Multiple users belonging to each tenant                         | `users`, `memberships`                  | Yes                                      |
| FR-05 | Role-based access control (RBAC)                                | `roles-permissions`, `memberships`      | Yes                                      |
| FR-06 | Official Meta WhatsApp Cloud API integration                    | `meta-integration`                      | Yes                                      |
| FR-07 | Meta Embedded Signup for customer account connection            | `meta-integration`, `whatsapp-accounts` | Yes                                      |
| FR-08 | Multiple WABAs and phone numbers per tenant (where permitted)   | `whatsapp-accounts`                     | Single in pilot; multi-ready             |
| FR-09 | Sending and receiving WhatsApp messages                         | `messaging`, `webhooks`                 | Yes                                      |
| FR-10 | Text, image, video, document, and supported media messages      | `messaging`, `media-processing`         | Text/template in pilot; media in Phase 8 |
| FR-11 | Approved WhatsApp message template sync and submission          | `templates`                             | Yes (sync + send)                        |
| FR-12 | Contact management and contact segmentation (groups)            | `contacts`                              | Yes                                      |
| FR-13 | Customer consent ledger and opt-out suppression                 | `consent`                               | Yes                                      |
| FR-14 | Shared team inbox                                               | `shared-inbox`, `conversations`         | Yes (basic)                              |
| FR-15 | Real-time message and status updates                            | `shared-inbox`, Socket.IO               | Yes                                      |
| FR-16 | Agent assignment, tags, internal notes, and conversation status | `conversations`, `shared-inbox`         | Yes                                      |
| FR-17 | Bulk WhatsApp campaigns                                         | `campaigns`                             | Post-pilot (Phase 10)                    |
| FR-18 | Scheduled campaigns                                             | `campaigns`, `scheduler`                | Post-pilot (Phase 10)                    |
| FR-19 | Campaign pause, resume, and cancellation                        | `campaigns`                             | Post-pilot (Phase 10)                    |
| FR-20 | Message delivery, read, and failure tracking                    | `messaging`, `webhooks`                 | Yes                                      |
| FR-21 | Chatbot and workflow automation                                 | `automation`                            | Post-pilot (Phase 12)                    |
| FR-22 | Customer-facing developer REST APIs                             | `developer-apis`                        | Yes (basic)                              |
| FR-23 | API key generation, scoping, hashing, and rotation/revocation   | `developer-apis`                        | Yes                                      |
| FR-24 | Customer outbound webhook configuration and signed delivery     | `customer-webhooks`                     | Post-pilot (Phase 11)                    |
| FR-25 | Usage tracking and analytics                                    | `usage-tracking`, `analytics`           | Basic usage in pilot                     |
| FR-26 | SaaS subscription and billing management                        | `subscription-billing`                  | Post-pilot (Phase 12)                    |
| FR-27 | Platform-level super admin dashboard                            | `platform-admin`                        | Yes (diagnostics)                        |
| FR-28 | Audit logs and security monitoring                              | `audit-logs`                            | Yes                                      |

---

## 4. Non-Functional Requirements

- **Security & Isolation**: Zero cross-tenant data leakage; Argon2id password hashing; HttpOnly/SameSite cookies + CSRF; raw-body HMAC verification for Meta webhooks; SSRF protection on customer webhooks; encrypted secrets/token references; no plaintext secrets in code or logs.
- **Reliability & Durability**: PostgreSQL is the authoritative system of record. Transactional outbox + idempotency keys prevent silent job loss or duplicate sends across Redis/worker restarts.
- **Performance & Scalability**: Webhook ingress acknowledges valid Meta payloads quickly (HTTP 200) and offloads processing to BullMQ. API replicas are stateless; workers scale independently by queue depth.
- **Maintainability**: Strict modular monolith boundaries (`routes -> controller -> service -> repository`), Zod schemas, OpenAPI 3.1 contract, and committed Prisma migrations.
- **Observability**: Structured JSON logs with `request_id`, `trace_id`, `tenant_id`, and `job_id` (redacting PII/tokens/message bodies), `/health/live` and `/health/ready` endpoints, error tracking, and queue depth metrics.
- **Compliance**: Enforce opt-in/opt-out suppression server-side; respect Meta's customer-service window, template categories, quality ratings, and rate limits.

---

## 5. Explicit Non-Goals (First Release)

1. No unofficial WhatsApp libraries, WhatsApp Web scraping, or browser automation.
2. No shared single WhatsApp number used across unrelated tenants.
3. No promises of unlimited bulk messaging or bypassing Meta quality/opt-in/rate controls.
4. No automatic assumption that every existing WhatsApp number can migrate or coexist with Cloud API (must be evaluated per customer).
5. No custom payment wallet or reselling of Meta message charges in the MVP unless a separate approved commercial/legal model is chosen.
