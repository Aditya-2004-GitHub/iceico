# Project Structure

```text
whatsapp-saas/
├── apps/
│   ├── web/                  # Angular standalone SPA (Bootstrap 5, Font Awesome, CSS)
│   │   └── src/app/
│   │       ├── core/         # config, interceptors, guards, services
│   │       ├── shared/       # shared components, directives, pipes
│   │       ├── features/     # lazy-loaded feature routes (dashboard placeholder)
│   │       └── layout/       # main-layout, header, sidebar
│   ├── api/                  # Express + TypeScript modular monolith REST API
│   │   └── src/
│   │       ├── config/       # Zod environment validation
│   │       ├── common/       # errors, logger (Pino), middleware, response helpers
│   │       ├── infrastructure/ # PostgreSQL & Redis readiness adapters
│   │       ├── modules/      # Domain modules (Phase 3+)
│   │       ├── routes/       # /api/v1 routes
│   │       ├── app.ts        # Express app assembly
│   │       └── server.ts     # HTTP server + graceful shutdown
│   └── worker/               # Independent BullMQ background worker process
│       └── src/
│           ├── config/       # Zod worker env validation
│           ├── queues/       # BullMQ worker registrations
│           ├── logger.ts
│           └── worker.ts     # Bootstrap + graceful shutdown
├── packages/
│   ├── shared-config/        # Base tsconfig & shared app constants
│   ├── shared-types/         # Framework-agnostic TypeScript DTOs & envelopes
│   ├── shared-utils/         # Reusable pure utility functions
│   ├── api-contracts/        # Zod schemas & inferred contract types
│   └── database/             # Shared Prisma 7 Client (@prisma/adapter-pg) & DatabaseService
├── prisma/
│   ├── schema.prisma         # 28-table PostgreSQL schema
│   ├── migrations/           # Committed Prisma SQL migrations + custom constraints
│   └── seed.ts               # Idempotent development seed entrypoint
├── prisma.config.ts          # Prisma 7 CLI & datasource configuration
├── infrastructure/
│   ├── docker/
│   └── scripts/
├── docs/
│   ├── phase-reports/        # Phase checkpoint reports
│   └── ...                   # Phase 0 & Phase 1 architecture/ops docs
├── .github/workflows/ci.yml  # GitHub Actions CI pipeline
├── docker-compose.yml        # Local PostgreSQL 16 + Redis 7
├── eslint.config.mjs
├── .prettierrc
├── .editorconfig
├── .env.example
└── package.json              # npm workspaces root
```
