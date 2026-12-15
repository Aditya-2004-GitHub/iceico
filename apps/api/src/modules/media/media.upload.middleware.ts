import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import type { ApiEnv } from '../../config/env.js';
import { AppError } from '../../common/errors/app-error.js';

const UPLOAD_TMP_DIR = join(tmpdir(), 'iceico-media-uploads');

export async function cleanupTempFile(filePath: string | undefined): Promise<void> {
  if (!filePath) {
    return;
  }
  await unlink(filePath).catch(() => {});
}

export function createUploadSingleMediaMiddleware(env: ApiEnv) {
  mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
  const maxAllowedFileBytes = Math.max(
    env.MEDIA_MAX_IMAGE_BYTES,
    env.MEDIA_MAX_VIDEO_BYTES,
    env.MEDIA_MAX_DOCUMENT_BYTES,
  );

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
      cb(null, UPLOAD_TMP_DIR);
    },
    filename: (_req, _file, cb) => {
      cb(null, `${randomUUID()}.upload`);
    },
  });

  const upload = multer({
    storage,
    limits: {
      files: 1,
      fileSize: maxAllowedFileBytes,
      fields: 5,
      fieldSize: 16 * 1024,
    },
  }).single('file');

  return (req: Request, res: Response, next: NextFunction): void => {
    upload(req, res, (err: unknown) => {
      if (!err) {
        if (req.file?.path) {
          const tempPath = req.file.path;
          res.on('close', () => {
            if (!res.writableEnded) {
              void cleanupTempFile(tempPath);
            }
          });
        }
        next();
        return;
      }

      if (req.file?.path) {
        void cleanupTempFile(req.file.path);
      }

      if (err instanceof MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          next(
            new AppError(
              413,
              'MEDIA_FILE_TOO_LARGE',
              `Uploaded file exceeds maximum allowed size of ${maxAllowedFileBytes} bytes`,
            ),
          );
          return;
        }
        if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
          next(
            new AppError(
              400,
              'INVALID_MULTIPART_UPLOAD',
              'Exactly one file field named "file" is allowed per request',
            ),
          );
          return;
        }
        next(new AppError(400, 'INVALID_MULTIPART_UPLOAD', 'Invalid multipart upload payload'));
        return;
      }

      next(new AppError(400, 'INVALID_MULTIPART_UPLOAD', 'Malformed multipart upload request'));
    });
  };
}
