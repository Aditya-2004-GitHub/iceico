import type { AppLogger } from '../../common/logger/logger.js';
import type { ApiEnv } from '../../config/env.js';
import { SmtpMailAdapter } from './smtp-mail.adapter.js';

export interface EmailVerificationMessage {
  to: string;
  name: string;
  token: string;
  expiresInMinutes: number;
}

export interface PasswordResetMessage {
  to: string;
  name: string;
  token: string;
  expiresInMinutes: number;
}

export interface TeamInvitationEmailMessage {
  to: string;
  recipientName?: string | null;
  tenantName: string;
  roleName: string;
  inviterName: string;
  token: string;
  expiresInHours: number;
}

export interface MailAdapter {
  sendVerificationEmail(message: EmailVerificationMessage): Promise<void>;
  sendPasswordResetEmail(message: PasswordResetMessage): Promise<void>;
  sendTeamInvitationEmail?(message: TeamInvitationEmailMessage): Promise<void>;
  verifyConnection?(): Promise<void>;
}

/**
 * Provider-independent development mail adapter.
 * Does not send real emails or invent SMTP credentials.
 */
export class DevMailAdapter implements MailAdapter {
  constructor(private readonly logger: AppLogger) {}

  async sendVerificationEmail(message: EmailVerificationMessage): Promise<void> {
    this.logger.info(
      { to: message.to, expiresInMinutes: message.expiresInMinutes },
      'DevMailAdapter: verification email queued (no real email sent)',
    );
  }

  async sendPasswordResetEmail(message: PasswordResetMessage): Promise<void> {
    this.logger.info(
      { to: message.to, expiresInMinutes: message.expiresInMinutes },
      'DevMailAdapter: password reset email queued (no real email sent)',
    );
  }

  async sendTeamInvitationEmail(message: TeamInvitationEmailMessage): Promise<void> {
    this.logger.info(
      {
        to: message.to,
        tenantName: message.tenantName,
        roleName: message.roleName,
        expiresInHours: message.expiresInHours,
      },
      'DevMailAdapter: team invitation email queued (no real email sent)',
    );
  }
}

export function createMailAdapter(env: ApiEnv, logger: AppLogger): MailAdapter {
  if (env.MAIL_PROVIDER === 'smtp') {
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.smtpPasswordNormalized || !env.MAIL_FROM_ADDRESS) {
      throw new Error(
        'Invalid SMTP mail configuration: SMTP_HOST, SMTP_USER, SMTP_PASS, and MAIL_FROM_ADDRESS are required when MAIL_PROVIDER=smtp',
      );
    }
    return new SmtpMailAdapter(
      {
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        user: env.SMTP_USER,
        pass: env.smtpPasswordNormalized,
        fromName: env.MAIL_FROM_NAME,
        fromAddress: env.MAIL_FROM_ADDRESS,
        webOrigin: env.webOrigin,
      },
      logger,
    );
  }

  return new DevMailAdapter(logger);
}
