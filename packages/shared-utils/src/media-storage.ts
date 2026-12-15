import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

export type MediaStorageProvider = 's3' | 'minio';

export interface MediaStorageConfig {
  provider: MediaStorageProvider;
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
}

export interface ValidateMediaStorageConfigOptions {
  requireCredentials?: boolean;
}

export interface PutMediaObjectInput {
  key: string;
  body: Readable | Buffer | Uint8Array;
  contentType: string;
  contentLength?: number;
  metadata?: Record<string, string>;
}

export interface PutMediaObjectResult {
  key: string;
  eTag?: string;
}

export interface GetMediaObjectResult {
  stream: Readable;
  contentType?: string;
  contentLength?: number;
  contentRange?: string;
  acceptRanges?: string;
  eTag?: string;
}

export interface HeadMediaObjectResult {
  contentType?: string;
  contentLength?: number;
  eTag?: string;
}

export interface MediaStorageService {
  putObject(input: PutMediaObjectInput): Promise<PutMediaObjectResult>;
  getObjectStream(key: string, range?: string): Promise<GetMediaObjectResult>;
  deleteObject(key: string): Promise<void>;
  headObject(key: string): Promise<HeadMediaObjectResult | null>;
}

export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUCKET_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_REGEX = /^[a-z0-9-]+$/i;
const EXT_REGEX = /^[a-z0-9]{1,10}$/i;

export function validateMediaStorageConfig(
  config: Partial<MediaStorageConfig>,
  options: ValidateMediaStorageConfigOptions = {},
): MediaStorageConfig {
  const provider = config.provider;
  if (provider !== 's3' && provider !== 'minio') {
    throw new Error('MEDIA_STORAGE_PROVIDER must be "s3" or "minio"');
  }

  const bucket = config.bucket?.trim() ?? '';
  if (!BUCKET_REGEX.test(bucket)) {
    throw new Error(
      'MEDIA_S3_BUCKET must be a valid lowercase S3 bucket name (3-63 chars, [a-z0-9.-])',
    );
  }

  const region = config.region?.trim() ?? '';
  if (!REGION_REGEX.test(region)) {
    throw new Error('MEDIA_S3_REGION must be a valid region identifier (e.g. us-east-1)');
  }

  const endpoint = config.endpoint?.trim() || undefined;
  if (provider === 'minio' && !endpoint) {
    throw new Error('MEDIA_S3_ENDPOINT is required when MEDIA_STORAGE_PROVIDER is "minio"');
  }
  if (endpoint) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error('MEDIA_S3_ENDPOINT must be a valid http or https URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('MEDIA_S3_ENDPOINT must use http or https protocol');
    }
  }

  const accessKeyId = config.accessKeyId?.trim() || undefined;
  const secretAccessKey = config.secretAccessKey?.trim() || undefined;
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new Error(
      'MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY must both be provided together',
    );
  }
  if (options.requireCredentials && (!accessKeyId || !secretAccessKey)) {
    throw new Error(
      'MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY are required for this storage configuration',
    );
  }

  return {
    provider,
    bucket,
    region,
    endpoint,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: config.forcePathStyle ?? provider === 'minio',
  };
}

export function sanitizeMediaFilename(
  filename: string | undefined,
  fallbackExtension = 'bin',
): string {
  const safeExt = EXT_REGEX.test(fallbackExtension.trim())
    ? fallbackExtension.trim().toLowerCase()
    : 'bin';
  const fallback = `media.${safeExt}`;
  if (!filename || typeof filename !== 'string') {
    return fallback;
  }

  const basename = filename.split(/[\\/]/).pop() ?? '';
  const cleaned = basename
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .slice(0, 120);

  if (!cleaned || cleaned === '.') {
    return fallback;
  }
  return cleaned;
}

export function generateMediaStorageKey(params: {
  tenantId: string;
  mediaType: 'IMAGE' | 'DOCUMENT' | 'VIDEO';
  extension: string;
  now?: Date;
}): string {
  if (!UUID_REGEX.test(params.tenantId)) {
    throw new Error('tenantId must be a valid UUID');
  }
  const ext = params.extension.trim().replace(/^\./, '').toLowerCase();
  if (!EXT_REGEX.test(ext)) {
    throw new Error('extension must be 1-10 alphanumeric characters');
  }

  const date = params.now ?? new Date();
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `tenants/${params.tenantId}/media/${year}/${month}/${randomUUID()}.${ext}`;
}

function assertValidStorageKey(key: string): void {
  if (!key || key.includes('..') || key.startsWith('/') || key.startsWith('\\')) {
    throw new Error('Invalid storage key');
  }
}

export class S3MediaStorageService implements MediaStorageService {
  constructor(
    private readonly bucket: string,
    private readonly client: S3ClientLike,
  ) {}

  async putObject(input: PutMediaObjectInput): Promise<PutMediaObjectResult> {
    assertValidStorageKey(input.key);
    if (
      input.body instanceof Readable &&
      input.contentLength === undefined &&
      this.client instanceof S3Client
    ) {
      const upload = new Upload({
        client: this.client,
        params: {
          Bucket: this.bucket,
          Key: input.key,
          Body: input.body,
          ContentType: input.contentType,
          Metadata: input.metadata,
        },
      });
      try {
        const result = (await upload.done()) as { ETag?: string };
        return {
          key: input.key,
          eTag: result?.ETag,
        };
      } catch (error) {
        await upload.abort().catch(() => {});
        throw error;
      }
    }

    const response = (await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        ContentLength: input.contentLength,
        Metadata: input.metadata,
      }),
    )) as { ETag?: string };

    return {
      key: input.key,
      eTag: response?.ETag,
    };
  }

  async getObjectStream(key: string, range?: string): Promise<GetMediaObjectResult> {
    assertValidStorageKey(key);
    const response = (await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }),
    )) as {
      Body?: unknown;
      ContentType?: string;
      ContentLength?: number;
      ContentRange?: string;
      AcceptRanges?: string;
      ETag?: string;
    };

    const body = response?.Body;
    if (!body) {
      throw new Error(`Storage object ${key} returned an empty body`);
    }

    let stream: Readable;
    if (body instanceof Readable) {
      stream = body;
    } else if (
      typeof (body as { transformToWebStream?: () => unknown }).transformToWebStream === 'function'
    ) {
      stream = Readable.fromWeb(
        (
          body as { transformToWebStream: () => Parameters<typeof Readable.fromWeb>[0] }
        ).transformToWebStream(),
      );
    } else {
      throw new Error(`Storage object ${key} returned an unsupported stream type`);
    }

    return {
      stream,
      contentType: response.ContentType,
      contentLength: response.ContentLength,
      contentRange: response.ContentRange,
      acceptRanges: response.AcceptRanges,
      eTag: response.ETag,
    };
  }

  async deleteObject(key: string): Promise<void> {
    assertValidStorageKey(key);
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  async headObject(key: string): Promise<HeadMediaObjectResult | null> {
    assertValidStorageKey(key);
    try {
      const response = (await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      )) as {
        ContentType?: string;
        ContentLength?: number;
        ETag?: string;
      };
      return {
        contentType: response?.ContentType,
        contentLength: response?.ContentLength,
        eTag: response?.ETag,
      };
    } catch (error) {
      const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (
        err?.name === 'NotFound' ||
        err?.name === 'NoSuchKey' ||
        err?.$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      throw error;
    }
  }
}

export function createMediaStorageService(
  config: Partial<MediaStorageConfig>,
  client?: S3ClientLike,
): MediaStorageService {
  const validated = validateMediaStorageConfig(config, {
    requireCredentials: config.provider === 'minio',
  });

  const s3Client: S3ClientLike =
    client ??
    new S3Client({
      region: validated.region,
      endpoint: validated.endpoint,
      forcePathStyle: validated.forcePathStyle,
      ...(validated.accessKeyId && validated.secretAccessKey
        ? {
            credentials: {
              accessKeyId: validated.accessKeyId,
              secretAccessKey: validated.secretAccessKey,
            },
          }
        : {}),
    });

  return new S3MediaStorageService(validated.bucket, s3Client);
}
