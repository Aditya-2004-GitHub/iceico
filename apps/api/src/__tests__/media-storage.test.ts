import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { MediaType } from '@whatsapp-saas/database';
import { parseApiEnv } from '../config/env.js';
import { MediaService, parseHttpByteRange } from '../modules/media/media.service.js';
import {
  createApiMediaStorageService,
  createMediaStorageService,
  generateMediaStorageKey,
  sanitizeMediaFilename,
  validateMediaStorageConfig,
} from '../modules/media/storage/media-storage.service.js';

const BASE_API_ENV = {
  NODE_ENV: 'test',
  APP_DATABASE_URL: 'postgresql://app_user:pw@localhost:5433/db',
  AUTH_DATABASE_URL: 'postgresql://auth_user:pw@localhost:5433/db',
  PLATFORM_ADMIN_DATABASE_URL: 'postgresql://admin_user:pw@localhost:5433/db',
  INGEST_DATABASE_URL: 'postgresql://ingest_user:pw@localhost:5433/db',
};

describe('Phase 2: API Media Storage Foundation', () => {
  it('validates default and explicit media storage environment configuration', () => {
    const defaults = parseApiEnv(BASE_API_ENV);
    expect(defaults.MEDIA_STORAGE_PROVIDER).toBe('minio');
    expect(defaults.mediaS3Endpoint).toBe('http://localhost:9000');
    expect(defaults.MEDIA_S3_BUCKET).toBe('whatsapp-saas-media-dev');
    expect(defaults.MEDIA_S3_REGION).toBe('us-east-1');
    expect(defaults.mediaS3ForcePathStyle).toBe(true);
    expect(defaults.MEDIA_MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    expect(defaults.MEDIA_MAX_VIDEO_BYTES).toBe(16 * 1024 * 1024);
    expect(defaults.MEDIA_MAX_DOCUMENT_BYTES).toBe(100 * 1024 * 1024);
    expect(defaults.MEDIA_RETENTION_DAYS).toBe(90);
    expect(defaults.MEDIA_MALWARE_SCAN_ENABLED).toBe(false);
    expect(defaults.BODY_LIMIT).toBe('1mb');

    const s3Env = parseApiEnv({
      ...BASE_API_ENV,
      NODE_ENV: 'production',
      ACCESS_TOKEN_SECRET: 'prod_secret_at_least_32_characters_long_1234',
      MEDIA_STORAGE_PROVIDER: 's3',
      MEDIA_S3_BUCKET: 'iceico-prod-media',
      MEDIA_S3_REGION: 'ap-south-1',
      MEDIA_MALWARE_SCAN_ENABLED: 'true',
    });
    expect(s3Env.MEDIA_STORAGE_PROVIDER).toBe('s3');
    expect(s3Env.mediaS3Endpoint).toBeUndefined();
    expect(s3Env.mediaS3ForcePathStyle).toBe(false);
    expect(s3Env.MEDIA_MALWARE_SCAN_ENABLED).toBe(true);
  });

  it('rejects missing or invalid media storage configuration', () => {
    expect(() =>
      validateMediaStorageConfig({
        provider: 'minio',
        bucket: 'whatsapp-saas-media-dev',
        region: 'us-east-1',
      }),
    ).toThrow(/MEDIA_S3_ENDPOINT/);

    expect(() =>
      validateMediaStorageConfig({
        provider: 's3',
        bucket: 'INVALID_BUCKET!',
        region: 'us-east-1',
      }),
    ).toThrow(/MEDIA_S3_BUCKET/);

    expect(() =>
      parseApiEnv({
        ...BASE_API_ENV,
        MEDIA_S3_ENDPOINT: 'ftp://invalid-endpoint',
      }),
    ).toThrow(/http or https/);

    expect(() =>
      parseApiEnv({
        ...BASE_API_ENV,
        MEDIA_S3_ACCESS_KEY_ID: 'only-key-id',
      }),
    ).toThrow(/MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY/);

    expect(() =>
      createApiMediaStorageService(
        parseApiEnv({
          ...BASE_API_ENV,
        }),
      ),
    ).toThrow(/required for this storage configuration/);
  });

  it('generates random UUID tenant-scoped storage keys and sanitizes filenames', () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const fixedDate = new Date('2026-12-10T06:00:00.000Z');
    const key1 = generateMediaStorageKey({
      tenantId,
      mediaType: 'DOCUMENT',
      extension: '.PDF',
      now: fixedDate,
    });
    const key2 = generateMediaStorageKey({
      tenantId,
      mediaType: 'DOCUMENT',
      extension: 'pdf',
      now: fixedDate,
    });

    expect(key1).toMatch(
      /^tenants\/11111111-1111-4111-8111-111111111111\/media\/2026\/12\/[0-9a-f-]{36}\.pdf$/,
    );
    expect(key1).not.toBe(key2);
    expect(() =>
      generateMediaStorageKey({ tenantId: 'not-a-uuid', mediaType: 'IMAGE', extension: 'png' }),
    ).toThrow(/UUID/);

    expect(sanitizeMediaFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeMediaFilename('C:\\fakepath\\My Invoice (2026).pdf')).toBe(
      'My_Invoice__2026_.pdf',
    );
    expect(sanitizeMediaFilename('..hidden..file.png')).toBe('hidden.file.png');
    expect(sanitizeMediaFilename(undefined, 'pdf')).toBe('media.pdf');
  });

  it('performs putObject, getObjectStream, headObject, and deleteObject via S3 adapter', async () => {
    const store = new Map<string, { body: Buffer; contentType?: string }>();
    const mockClient = {
      send: vi.fn(
        async (cmd: { input?: Record<string, unknown>; constructor?: { name?: string } }) => {
          const name = cmd?.constructor?.name;
          const key = String(cmd?.input?.['Key'] ?? '');
          if (name === 'PutObjectCommand') {
            const rawBody = cmd.input?.['Body'];
            const chunks: Buffer[] = [];
            if (rawBody instanceof Readable) {
              for await (const chunk of rawBody) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              }
            } else if (Buffer.isBuffer(rawBody)) {
              chunks.push(rawBody);
            }
            store.set(key, {
              body: Buffer.concat(chunks),
              contentType: cmd.input?.['ContentType'] as string | undefined,
            });
            return { ETag: '"etag-123"' };
          }
          if (name === 'HeadObjectCommand') {
            const entry = store.get(key);
            if (!entry) {
              const err = new Error('NotFound') as Error & {
                $metadata?: { httpStatusCode: number };
              };
              err.name = 'NotFound';
              err.$metadata = { httpStatusCode: 404 };
              throw err;
            }
            return {
              ContentType: entry.contentType,
              ContentLength: entry.body.length,
              ETag: '"etag-123"',
            };
          }
          if (name === 'GetObjectCommand') {
            const entry = store.get(key);
            if (!entry) {
              throw new Error('NoSuchKey');
            }
            return {
              Body: Readable.from([entry.body]),
              ContentType: entry.contentType,
              ContentLength: entry.body.length,
              ETag: '"etag-123"',
            };
          }
          if (name === 'DeleteObjectCommand') {
            store.delete(key);
            return {};
          }
          throw new Error(`Unexpected command: ${name}`);
        },
      ),
    };

    const storage = createMediaStorageService(
      {
        provider: 'minio',
        bucket: 'whatsapp-saas-media-dev',
        region: 'us-east-1',
        endpoint: 'http://localhost:9000',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'minioadmin_dev_only',
        forcePathStyle: true,
      },
      mockClient,
    );

    const key = generateMediaStorageKey({
      tenantId: '11111111-1111-4111-8111-111111111111',
      mediaType: 'IMAGE',
      extension: 'png',
    });

    const putRes = await storage.putObject({
      key,
      body: Readable.from([Buffer.from('png-bytes')]),
      contentType: 'image/png',
      contentLength: 9,
    });
    expect(putRes).toEqual({ key, eTag: '"etag-123"' });

    const headRes = await storage.headObject(key);
    expect(headRes).toEqual({
      contentType: 'image/png',
      contentLength: 9,
      eTag: '"etag-123"',
    });

    const getRes = await storage.getObjectStream(key);
    const downloaded: Buffer[] = [];
    for await (const chunk of getRes.stream) {
      downloaded.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(downloaded).toString('utf8')).toBe('png-bytes');

    await storage.deleteObject(key);
    expect(await storage.headObject(key)).toBeNull();
  });

  it('cleans up orphaned storage object and temp file when DB persistence fails and parses HTTP ranges', async () => {
    const tempPath = join(tmpdir(), `media-unit-${Date.now()}.jpg`);
    const jpegBytes = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
    ]);
    await writeFile(tempPath, jpegBytes);

    const putObject = vi.fn().mockResolvedValue({ key: 'k', eTag: '"e"' });
    const deleteObject = vi.fn().mockResolvedValue(undefined);
    const repo = {
      createMediaAsset: vi.fn().mockRejectedValue(new Error('DB write failed')),
    };
    const service = new MediaService(
      repo as never,
      {
        putObject,
        getObjectStream: vi.fn(),
        deleteObject,
        headObject: vi.fn(),
      },
      parseApiEnv(BASE_API_ENV),
    );

    await expect(
      service.uploadMedia({
        tenantId: '11111111-1111-4111-8111-111111111111',
        userId: '22222222-2222-4222-8222-222222222222',
        requestedMediaType: MediaType.IMAGE,
        file: {
          fieldname: 'file',
          originalname: 'test.jpg',
          encoding: '7bit',
          mimetype: 'image/jpeg',
          size: jpegBytes.length,
          destination: tmpdir(),
          filename: 'tmp.jpg',
          path: tempPath,
          stream: Readable.from([]),
          buffer: Buffer.alloc(0),
        },
      }),
    ).rejects.toThrow('DB write failed');

    expect(putObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledTimes(1);

    expect(parseHttpByteRange('bytes=0-9', 100)).toEqual({
      valid: true,
      start: 0,
      end: 9,
      normalizedRange: 'bytes=0-9',
      contentLength: 10,
      contentRange: 'bytes 0-9/100',
    });
    expect(parseHttpByteRange('bytes=-10', 100)).toEqual({
      valid: true,
      start: 90,
      end: 99,
      normalizedRange: 'bytes=90-99',
      contentLength: 10,
      contentRange: 'bytes 90-99/100',
    });
    expect(parseHttpByteRange('bytes=100-105', 100)).toEqual({ valid: false });
    expect(parseHttpByteRange('bytes=0-1,2-3', 100)).toEqual({ valid: false });
  });
});
