import { z } from 'zod';
import {
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
} from '@whatsapp-saas/database';

export const mediaIdParamSchema = z.object({
  mediaId: z.string().uuid('Invalid mediaId UUID'),
});

export const uploadMediaFieldsSchema = z.object({
  mediaType: z.enum(['IMAGE', 'DOCUMENT', 'VIDEO']),
});

export interface MediaAssetDto {
  id: string;
  mediaType: MediaType;
  origin: MediaOrigin;
  mimeType: string;
  originalFilename: string | null;
  fileSize: number;
  checksumSha256: string;
  processingStatus: MediaProcessingStatus;
  scanStatus: MediaScanStatus;
  createdAt: string;
}

export type MediaIdParamDto = z.infer<typeof mediaIdParamSchema>;
export type UploadMediaFieldsDto = z.infer<typeof uploadMediaFieldsSchema>;
