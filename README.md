# WhatsApp SaaS Platform

Multi-tenant WhatsApp Business messaging and customer engagement SaaS built with **Angular**, **Node.js + Express + TypeScript**, **PostgreSQL (Prisma)**, **Redis + BullMQ**, **Socket.IO**, and the **official Meta WhatsApp Cloud API**.

> **Current Phase**: Phase 1 — Engineering Foundation and Project Setup.

---

## Quick Start (Local Development)

1. `npm install`
2. `npm run build:packages`
3. `Copy-Item .env.example .env` (or `cp .env.example .env`)
4. `npm run infra:up` (starts PostgreSQL & Redis via Docker Compose)
5. `npm run dev` (starts Angular web, Express API, and BullMQ worker)

See [Local Development Guide](docs/LOCAL_DEVELOPMENT.md) for full commands and troubleshooting.

---

## Documentation Index

| Document                                                                             | Purpose                                                                                                              |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| [Master Project Documentation](docs/WhatsApp_SaaS_Master_Project_Documentation.docx) | Authoritative baseline specification (source DOCX)                                                                   |
| [Project Overview](docs/PROJECT_OVERVIEW.md)                                         | Product vision, 28 functional requirements, non-functional requirements, non-goals, and pilot scope                  |
| [System Architecture](docs/SYSTEM_ARCHITECTURE.md)                                   | Modular monolith + worker topology, 24-module breakdown, deployment units, and Mermaid architecture diagram          |
| [Database Design](docs/DATABASE_DESIGN.md)                                           | PostgreSQL standards, 28+ core entities, relationships, composite constraints, indexes, and retention                |
| [Multi-Tenancy](docs/MULTI_TENANCY.md)                                               | Tenant isolation strategy, auth/tenant resolution flow (Mermaid), RLS considerations, and Socket/Redis/S3 scoping    |
| [Security Guidelines](docs/SECURITY_GUIDELINES.md)                                   | Auth & RBAC plan, Argon2id/cookie/CSRF/SSRF controls, and STRIDE-based threat assessment                             |
| [API Design](docs/API_DESIGN.md)                                                     | REST conventions, OpenAPI 3.1 strategy, pagination, idempotency, error envelopes, and endpoint groups                |
| [Meta WhatsApp Setup](docs/META_WHATSAPP_SETUP.md)                                   | Meta Tech Provider & Embedded Signup plan, external approval gates, number eligibility, and policy controls          |
| [Webhook Design](docs/WEBHOOK_DESIGN.md)                                             | Meta inbound webhook verification, raw-body HMAC validation, deduplication, and customer outbound webhooks (Mermaid) |
| [Queue & Worker Design](docs/QUEUE_AND_WORKER_DESIGN.md)                             | Redis + BullMQ 8-queue topology, transactional outbox, outbound/background job flows (Mermaid), and retry/DLQ policy |
| [Deployment Guide](docs/DEPLOYMENT_GUIDE.md)                                         | Environments, hostnames, release sequence, rollback strategy, and backup/restore expectations                        |
| [Testing Strategy](docs/TESTING_STRATEGY.md)                                         | Unit, integration, API, E2E, security, and load testing plan with mandatory acceptance gates                         |
| [Development Roadmap](docs/DEVELOPMENT_ROADMAP.md)                                   | Phased delivery plan (Phases 0–13) with deliverables, exit gates, and workflow rules                                 |
| [Decision Log](docs/DECISION_LOG.md)                                                 | Architecture Decision Records (ADRs) and open business/technical questions                                           |
| [Phase 0 Report](docs/phase-reports/PHASE-00.md)                                     | Phase 0 checkpoint verification and sign-off status                                                                  |

---

## Approved Technology Stack

- **Frontend**: Angular (latest stable, standalone components, TypeScript, reactive forms, route guards, HTTP interceptors), **Bootstrap 5**, **Font Awesome**, **plain CSS** (no SCSS).
- **Backend**: Node.js (latest suitable Active LTS), Express.js, TypeScript, modular monolith, Zod validation, OpenAPI 3.1.
- **Database**: PostgreSQL, Prisma ORM (stable release), committed SQL migrations.
- **Cache, Queues & Real-Time**: Redis, BullMQ, Socket.IO (with Redis adapter for horizontal scaling).
- **Storage & Infra**: Private S3-compatible object storage (signed URLs), Docker / Docker Compose, GitHub & GitHub Actions.
- **WhatsApp Provider**: Official Meta WhatsApp Cloud API, Embedded Signup, and Meta Webhooks only.
