import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { parseWorkerEnv } from '../config/env.js';
import {
  createMediaStorageService,
  createWorkerMediaStorageService,
} from '../media/media-storage.service.js';

const BASE_WORKER_ENV = {
  NODE_ENV: 'test',
  REDIS_URL: 'redis://localhost:6379',
  APP_DATABASE_URL: 'postgresql://app_user:pw@localhost:5433/db',
};

describe('Phase 2: Worker Media Storage Foundation', () => {
  it('validates worker media environment configuration and rejects invalid settings', () => {
    const env = parseWorkerEnv(BASE_WORKER_ENV);
    expect(env.MEDIA_STORAGE_PROVIDER).toBe('minio');
    expect(env.mediaS3Endpoint).toBe('http://localhost:9000');
    expect(env.MEDIA_S3_BUCKET).toBe('whatsapp-saas-media-dev');
    expect(env.MEDIA_MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    expect(env.MEDIA_MAX_VIDEO_BYTES).toBe(16 * 1024 * 1024);
    expect(env.MEDIA_MAX_DOCUMENT_BYTES).toBe(100 * 1024 * 1024);
    expect(env.MEDIA_RETENTION_DAYS).toBe(90);
    expect(env.MEDIA_MALWARE_SCAN_ENABLED).toBe(false);

    expect(() =>
      parseWorkerEnv({
        ...BASE_WORKER_ENV,
        NODE_ENV: 'production',
        MEDIA_STORAGE_PROVIDER: 'minio',
      }),
    ).toThrow(/MEDIA_S3_ENDPOINT/);

    expect(() =>
      createWorkerMediaStorageService(
        parseWorkerEnv({
          ...BASE_WORKER_ENV,
        }),
      ),
    ).toThrow(/required for this storage configuration/);
  });

  it('constructs a worker storage adapter with explicit MinIO credentials', async () => {
    const send = vi.fn().mockResolvedValue({ ETag: '"worker-etag"' });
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
      { send },
    );

    const res = await storage.putObject({
      key: 'tenants/11111111-1111-4111-8111-111111111111/media/2026/12/test.pdf',
      body: Buffer.from('%PDF-1.4'),
      contentType: 'application/pdf',
    });
    expect(res.eTag).toBe('"worker-etag"');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('aborts real @aws-sdk/lib-storage multipart Upload when an unknown-length stream errors', async () => {
    const s3 = new S3Client({
      region: 'us-east-1',
      endpoint: 'http://localhost:9000',
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin_dev_only' },
    });

    const abortedUploads: string[] = [];
    vi.spyOn(s3, 'send').mockImplementation(async (command: unknown) => {
      if (command instanceof CreateMultipartUploadCommand) {
        return { UploadId: 'upload-abort-test-1' };
      }
      if (command instanceof UploadPartCommand) {
        return { ETag: '"part-1"' };
      }
      if (command instanceof AbortMultipartUploadCommand) {
        abortedUploads.push(command.input.UploadId ?? '');
        return {};
      }
      return {};
    });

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
      s3,
    );

    let reads = 0;
    const failingStream = new Readable({
      read() {
        reads += 1;
        if (reads === 1) {
          // Exceed default 5 MB single-part threshold so @aws-sdk/lib-storage starts multipart upload
          this.push(Buffer.alloc(5 * 1024 * 1024 + 1024, 0x41));
        } else {
          this.destroy(new Error('Simulated mid-stream read abort'));
        }
      },
    });

    await expect(
      storage.putObject({
        key: 'tenants/11111111-1111-4111-8111-111111111111/media/2026/12/abort.bin',
        body: failingStream,
        contentType: 'application/octet-stream',
      }),
    ).rejects.toThrow('Simulated mid-stream read abort');
    expect(abortedUploads).toEqual(['upload-abort-test-1']);
  });
});
