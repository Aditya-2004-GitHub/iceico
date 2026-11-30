import type { AppLogger } from '../../common/logger/logger.js';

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

export interface MailAdapter {
  sendVerificationEmail(message: EmailVerificationMessage): Promise<void>;
  sendPasswordResetEmail(message: PasswordResetMessage): Promise<void>;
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
}
