# Environment Configuration

## 1. Rules

- Never commit `.env`, `.env.local`, or real secrets to Git (`.gitignore` excludes them).
- Never expose backend credentials (`DATABASE_URL`, `REDIS_URL`, API secrets) in Angular's `apps/web/src/environments/`.
- Both `apps/api` and `apps/worker` validate environment variables at startup using **Zod** and fail fast on invalid values.

---

## 2. Variable Reference (`.env.example`)

| Variable                     | Scope               | Default / Example                                   | Description                                                            |
| ---------------------------- | ------------------- | --------------------------------------------------- | ---------------------------------------------------------------------- |
| `NODE_ENV`                   | API, Worker         | `development`                                       | `development \| test \| staging \| production`                         |
| `LOG_LEVEL`                  | API, Worker         | `info`                                              | Pino log level (`fatal..trace \| silent`)                              |
| `API_PORT`                   | API                 | `4000`                                              | HTTP listen port                                                       |
| `API_BASE_URL`               | API                 | `http://localhost:4000`                             | Public API base URL                                                    |
| `WEB_ORIGIN`                 | API                 | `http://localhost:4200`                             | Primary frontend origin                                                |
| `CORS_ALLOWED_ORIGINS`       | API                 | `http://localhost:4200`                             | Comma-separated allowed CORS origins                                   |
| `RATE_LIMIT_WINDOW_MS`       | API                 | `60000`                                             | Rate-limit window in milliseconds                                      |
| `RATE_LIMIT_MAX_REQUESTS`    | API                 | `100`                                               | Max requests per IP per window                                         |
| `BODY_LIMIT`                 | API                 | `1mb`                                               | JSON/urlencoded max body size                                          |
| `POSTGRES_USER`              | Docker              | `whatsapp_saas`                                     | Local Postgres user                                                    |
| `POSTGRES_PASSWORD`          | Docker              | `change_me_local_dev_password`                      | Local Postgres password                                                |
| `POSTGRES_DB`                | Docker              | `whatsapp_saas_dev`                                 | Local Postgres database                                                |
| `POSTGRES_PORT`              | Docker              | `5433`                                              | Exposed Postgres port (`5433` avoids Windows native `5432` conflict)   |
| `DATABASE_URL`               | API, Worker, Prisma | `postgresql://...@localhost:5433/whatsapp_saas_dev` | PostgreSQL connection string (TLS/managed in production)               |
| `REDIS_PORT`                 | Docker              | `6379`                                              | Exposed Redis port                                                     |
| `REDIS_URL`                  | API, Worker         | `redis://localhost:6379`                            | Redis connection string (required by worker)                           |
| `WORKER_CONCURRENCY`         | Worker              | `5`                                                 | BullMQ worker concurrency                                              |
| `WORKER_SHUTDOWN_TIMEOUT_MS` | Worker              | `10000`                                             | Graceful shutdown timeout                                              |
| `MEDIA_STORAGE_PROVIDER`     | API, Worker         | `minio` (dev/test) / `s3` (prod)                    | S3-compatible object storage provider (`minio` or `s3`)                |
| `MEDIA_S3_ENDPOINT`          | API, Worker         | `http://localhost:9000` (dev)                       | MinIO / S3-compatible endpoint URL (required when provider is `minio`) |
| `MEDIA_S3_BUCKET`            | API, Worker         | `whatsapp-saas-media-dev`                           | Private object storage bucket name                                     |
| `MEDIA_S3_REGION`            | API, Worker         | `us-east-1`                                         | S3 region identifier                                                   |
| `MEDIA_S3_ACCESS_KEY_ID`     | API, Worker         | _(set locally for MinIO / IAM in prod)_             | S3/MinIO access key ID (required for MinIO; never commit secrets)      |
| `MEDIA_S3_SECRET_ACCESS_KEY` | API, Worker         | _(set locally for MinIO / IAM in prod)_             | S3/MinIO secret access key (required for MinIO; never commit secrets)  |
| `MEDIA_S3_FORCE_PATH_STYLE`  | API, Worker         | `true` (minio) / `false` (s3)                       | Use path-style S3 addressing (required for local MinIO)                |
| `MEDIA_MAX_IMAGE_BYTES`      | API, Worker         | `5242880`                                           | Maximum image upload size in bytes (5 MB)                              |
| `MEDIA_MAX_VIDEO_BYTES`      | API, Worker         | `16777216`                                          | Maximum video upload size in bytes (16 MB)                             |
| `MEDIA_MAX_DOCUMENT_BYTES`   | API, Worker         | `104857600`                                         | Maximum PDF document upload size in bytes (100 MB)                     |
| `MEDIA_RETENTION_DAYS`       | API, Worker         | `90`                                                | Media retention window in days                                         |
| `MEDIA_MALWARE_SCAN_ENABLED` | API, Worker         | `false`                                             | Enable malware scanning (`false` sets `scanStatus` to `SKIPPED`)       |
| `MEDIA_STORAGE_PROVIDER`     | API, Worker         | `minio` (dev/test) / `s3` (prod)                    | S3-compatible object storage provider (`minio` or `s3`)                |
| `MEDIA_S3_ENDPOINT`          | API, Worker         | `http://localhost:9000` (dev)                       | MinIO / S3-compatible endpoint URL (required when provider is `minio`) |
| `MEDIA_S3_BUCKET`            | API, Worker         | `whatsapp-saas-media-dev`                           | Private object storage bucket name                                     |
| `MEDIA_S3_REGION`            | API, Worker         | `us-east-1`                                         | S3 region identifier                                                   |
| `MEDIA_S3_ACCESS_KEY_ID`     | API, Worker         | _(set locally for MinIO / IAM in prod)_             | S3/MinIO access key ID (required for MinIO; never commit secrets)      |
| `MEDIA_S3_SECRET_ACCESS_KEY` | API, Worker         | _(set locally for MinIO / IAM in prod)_             | S3/MinIO secret access key (required for MinIO; never commit secrets)  |
| `MEDIA_S3_FORCE_PATH_STYLE`  | API, Worker         | `true` (minio) / `false` (s3)                       | Use path-style S3 addressing (required for local MinIO)                |
| `MEDIA_MAX_IMAGE_BYTES`      | API, Worker         | `5242880`                                           | Maximum image upload size in bytes (5 MB)                              |
| `MEDIA_MAX_VIDEO_BYTES`      | API, Worker         | `16777216`                                          | Maximum video upload size in bytes (16 MB)                             |
| `MEDIA_MAX_DOCUMENT_BYTES`   | API, Worker         | `104857600`                                         | Maximum PDF document upload size in bytes (100 MB)                     |
| `MEDIA_RETENTION_DAYS`       | API, Worker         | `90`                                                | Media retention window in days                                         |
| `MEDIA_MALWARE_SCAN_ENABLED` | API, Worker         | `false`                                             | Enable malware scanning (`false` sets `scanStatus` to `SKIPPED`)       |
