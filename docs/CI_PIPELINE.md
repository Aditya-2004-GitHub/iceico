# CI Pipeline

The GitHub Actions workflow at [.github/workflows/ci.yml](../../.github/workflows/ci.yml) runs on every push and pull request targeting `main`.

## Pipeline Steps

1. **Checkout**: `actions/checkout@v4`
2. **Node.js Setup**: `actions/setup-node@v4` (Node 26 LTS with npm cache)
3. **Install**: `npm ci` (lockfile-deterministic)
4. **Format Check**: `npm run format:check`
5. **Lint**: `npm run lint`
6. **Build Shared Packages**: `npm run build:packages`
7. **Typecheck**: `npm run typecheck`
8. **Unit & Integration Tests**: `npm run test:api`, `npm run test:worker`, `npm run test:web`
9. **Production Builds**: `npm run build` (packages, API, worker, Angular web)

Deployment automation is intentionally excluded until later phases.

## Triggering & Verifying Remotely on GitHub

1. Initialize Git (`git init`) and add your GitHub remote (`git remote add origin <repo-url>`).
2. Commit and push to `main` or open a Pull Request targeting `main`.
3. In GitHub → **Actions** tab → **CI** workflow, confirm all steps in the `verify` job pass with exit code 0.
