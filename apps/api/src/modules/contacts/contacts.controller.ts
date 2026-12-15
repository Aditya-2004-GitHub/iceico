import type { Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { AppLogger } from '../../common/logger/logger.js';
import type { ContactsRepository } from './contacts.repository.js';
import {
  contactIdParamSchema,
  listContactsQuerySchema,
  type BulkRecordConsentDto,
  type CreateContactDto,
  type ImportContactsCsvDto,
  type RecordConsentDto,
  type UpdateContactDto,
} from './contacts.schema.js';

export class ContactsController {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly logger?: AppLogger,
  ) {}

  createContact = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const dto = req.body as CreateContactDto;
    const contact = await this.repository.createContact(
      req.tenant!.tenantId,
      req.auth!.userId,
      dto,
      req.ip,
    );
    this.logger?.info({ tenantId: req.tenant!.tenantId, contactId: contact.id }, 'Contact created');
    res.status(201).json(buildSuccessResponse(contact, requestId));
  };

  listContacts = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const query = listContactsQuerySchema.parse(req.query);
    const result = await this.repository.listContacts(
      req.tenant!.tenantId,
      req.auth!.userId,
      query,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  getContactDetails = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const details = await this.repository.getContactDetails(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      req.tenant!.permissions.has('contacts:browse'),
    );
    res.status(200).json(buildSuccessResponse(details, requestId));
  };

  updateContact = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const dto = req.body as UpdateContactDto;
    const updated = await this.repository.updateContact(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      dto,
      req.ip,
    );
    this.logger?.info({ tenantId: req.tenant!.tenantId, contactId }, 'Contact updated');
    res.status(200).json(buildSuccessResponse(updated, requestId));
  };

  archiveContact = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const updated = await this.repository.setArchiveState(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      true,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(updated, requestId));
  };

  restoreContact = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const updated = await this.repository.setArchiveState(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      false,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(updated, requestId));
  };

  recordConsent = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const dto = req.body as RecordConsentDto;
    const result = await this.repository.recordConsent(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      dto,
      req.ip,
    );
    this.logger?.info(
      {
        tenantId: req.tenant!.tenantId,
        contactId,
        consentStatus: dto.status,
        idempotent: result.idempotent,
      },
      'Contact consent recorded',
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  bulkRecordConsent = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const dto = req.body as BulkRecordConsentDto;
    const result = await this.repository.bulkRecordConsent(
      req.tenant!.tenantId,
      req.auth!.userId,
      dto,
      req.ip,
    );
    this.logger?.info(
      {
        tenantId: req.tenant!.tenantId,
        updatedCount: result.updatedCount,
        consentStatus: result.status,
      },
      'Bulk contact consent recorded',
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  listConsentHistory = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const records = await this.repository.listConsentHistory(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      req.tenant!.permissions.has('contacts:browse'),
    );
    res.status(200).json(buildSuccessResponse({ records }, requestId));
  };

  checkSuppression = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactIdParamSchema.parse(req.params);
    const result = await this.repository.checkSuppression(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      req.tenant!.permissions.has('contacts:browse'),
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  importCsv = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const dto = req.body as ImportContactsCsvDto;
    const result = await this.repository.importContactsCsv(
      req.tenant!.tenantId,
      req.auth!.userId,
      dto,
      req.ip,
    );
    this.logger?.info(
      {
        tenantId: req.tenant!.tenantId,
        dryRun: dto.dryRun,
        totalRows: result.totalRows,
        createdCount: result.createdCount,
        errorCount: result.errorCount,
      },
      'Contact CSV import processed',
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  exportCsv = async (req: Request, res: Response): Promise<void> => {
    const query = listContactsQuerySchema.parse(req.query);
    const csv = await this.repository.exportContactsCsv(
      req.tenant!.tenantId,
      req.auth!.userId,
      query,
      req.ip,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts-export.csv"');
    res.status(200).send(csv);
  };
}
