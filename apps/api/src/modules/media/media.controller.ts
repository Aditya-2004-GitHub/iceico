import type { Request, Response } from 'express';
import { MediaType } from '@whatsapp-saas/database';
import { sanitizeMediaFilename } from '@whatsapp-saas/shared-utils';
import { AppError, ValidationError } from '../../common/errors/app-error.js';
import { buildErrorResponse, buildSuccessResponse } from '../../common/utils/api-response.js';
import { uploadMediaFieldsSchema, type MediaIdParamDto } from './media.schema.js';
import type { MediaService } from './media.service.js';
import { cleanupTempFile } from './media.upload.middleware.js';

export class MediaController {
  constructor(private readonly service: MediaService) {}

  private requestId(res: Response): string {
    return String(res.locals.requestId ?? 'unknown');
  }

  upload = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.file) {
        throw new ValidationError('A single file field named "file" is required');
      }

      const parsedFields = uploadMediaFieldsSchema.safeParse(req.body);
      if (!parsedFields.success) {
        throw new ValidationError(
          'Invalid mediaType field; must be IMAGE, DOCUMENT, or VIDEO',
          parsedFields.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        );
      }

      const asset = await this.service.uploadMedia({
        tenantId: req.tenant!.tenantId,
        userId: req.auth!.userId,
        requestedMediaType: parsedFields.data.mediaType as MediaType,
        file: req.file,
        ip: req.ip,
      });

      res.status(201).json(buildSuccessResponse({ mediaAsset: asset }, this.requestId(res)));
    } finally {
      await cleanupTempFile(req.file?.path);
    }
  };

  getMetadata = async (req: Request, res: Response): Promise<void> => {
    const { mediaId } = req.validatedParams as MediaIdParamDto;
    const canReadAll =
      req.tenant!.permissions.has('inbox:read_all') ||
      req.tenant!.permissions.has('contacts:browse') ||
      req.tenant!.permissions.has('tenants:manage');
    const mediaAsset = await this.service.getMediaMetadata(
      req.tenant!.tenantId,
      req.auth!.userId,
      mediaId,
      canReadAll,
    );
    res.status(200).json(buildSuccessResponse({ mediaAsset }, this.requestId(res)));
  };

  getContent = async (req: Request, res: Response): Promise<void> => {
    const { mediaId } = req.validatedParams as MediaIdParamDto;
    const rangeHeader = req.header('range');
    const canReadAll =
      req.tenant!.permissions.has('inbox:read_all') ||
      req.tenant!.permissions.has('contacts:browse') ||
      req.tenant!.permissions.has('tenants:manage');
    const result = await this.service.getMediaContent(
      req.tenant!.tenantId,
      req.auth!.userId,
      mediaId,
      rangeHeader,
      canReadAll,
    );

    if (result.kind === 'range_not_satisfiable') {
      res.setHeader('Content-Range', `bytes */${result.totalSize}`);
      res.setHeader('Accept-Ranges', 'bytes');
      res
        .status(416)
        .json(
          buildErrorResponse(
            'RANGE_NOT_SATISFIABLE',
            'Requested byte range is not satisfiable',
            this.requestId(res),
          ),
        );
      return;
    }

    const fallbackExt =
      result.mediaType === MediaType.IMAGE
        ? 'jpg'
        : result.mediaType === MediaType.DOCUMENT
          ? 'pdf'
          : 'mp4';
    const safeName = sanitizeMediaFilename(
      result.originalFilename ?? undefined,
      fallbackExt,
    ).replace(/"/g, '_');
    const disposition =
      result.mediaType === MediaType.DOCUMENT
        ? `attachment; filename="${safeName}"`
        : `inline; filename="${safeName}"`;

    res.status(result.statusCode);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Content-Disposition', disposition);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', String(result.contentLength));
    if (result.contentRange) {
      res.setHeader('Content-Range', result.contentRange);
    }

    const stream = result.stream;
    const onClose = () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };
    req.on('close', onClose);
    res.on('close', onClose);

    stream.on('error', () => {
      req.off('close', onClose);
      res.off('close', onClose);
      if (!res.headersSent) {
        const err = new AppError(
          503,
          'MEDIA_STORAGE_UNAVAILABLE',
          'Unable to stream media content',
        );
        res
          .status(err.statusCode)
          .json(buildErrorResponse(err.code, err.message, this.requestId(res)));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });

    stream.on('end', () => {
      req.off('close', onClose);
      res.off('close', onClose);
    });

    stream.pipe(res);
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    const { mediaId } = req.validatedParams as MediaIdParamDto;
    const result = await this.service.deleteMedia(
      req.tenant!.tenantId,
      req.auth!.userId,
      mediaId,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };
}
