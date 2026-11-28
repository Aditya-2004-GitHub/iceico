# Engineering Standards

1. **TypeScript Strict Mode**: Enabled across all apps and packages (`strict: true`, no implicit `any`, unused locals/parameters disallowed).
2. **Formatting & Linting**: Prettier (`.prettierrc`) and ESLint (`eslint.config.mjs`) must pass before merging. `@typescript-eslint/no-explicit-any` is set to `error`.
3. **Angular Standards**: Standalone components only (`app.config.ts` + `app.routes.ts`), lazy-loaded feature routes, plain CSS (no SCSS), Bootstrap 5 + Font Awesome.
4. **Backend Layering**: Separate `app.ts` from `server.ts`. Keep controllers thin; validate inputs with Zod; never leak internal stack traces in production responses.
5. **No Fake Checks**: Health/readiness checks and tests must verify real behavior and never hardcode fake `up` statuses for unavailable dependencies.
6. **Package Discipline**: Use stable releases only; avoid prerelease versions in production dependencies.
