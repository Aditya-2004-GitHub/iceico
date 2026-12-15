import nodemailer from 'nodemailer';
import type { AppLogger } from '../../common/logger/logger.js';
import type {
  EmailVerificationMessage,
  MailAdapter,
  PasswordResetMessage,
  TeamInvitationEmailMessage,
} from './mail.adapter.js';

export interface SmtpSendMailOptions {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface SmtpSendMailResult {
  messageId?: string;
  accepted?: string[];
  rejected?: string[];
}

export interface SmtpTransporter {
  verify(): Promise<unknown>;
  sendMail(options: SmtpSendMailOptions): Promise<SmtpSendMailResult>;
}

export interface SmtpMailAdapterConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName: string;
  fromAddress: string;
  webOrigin: string;
  connectionTimeoutMs?: number;
  greetingTimeoutMs?: number;
  socketTimeoutMs?: number;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractDomain(email: string): string {
  const atIdx = email.lastIndexOf('@');
  return atIdx >= 0 ? email.slice(atIdx + 1).toLowerCase() : 'unknown';
}

function sanitizeDisplayName(name: string): string {
  return name.replace(/["\r\n<>]/g, '').trim() || 'ICEICO';
}

export class SmtpMailAdapter implements MailAdapter {
  private readonly transporter: SmtpTransporter;
  private readonly fromHeader: string;
  private readonly webOrigin: string;

  constructor(
    private readonly config: SmtpMailAdapterConfig,
    private readonly logger: AppLogger,
    transporter?: SmtpTransporter,
  ) {
    const normalizedPass = config.pass.replace(/\s+/g, '');
    if (
      !config.host.trim() ||
      !config.user.trim() ||
      !normalizedPass ||
      !config.fromAddress.trim()
    ) {
      throw new Error('Invalid SMTP configuration: host, user, pass, and fromAddress are required');
    }

    this.webOrigin = config.webOrigin.replace(/\/+$/, '');
    this.fromHeader = `"${sanitizeDisplayName(config.fromName)}" <${config.fromAddress.trim()}>`;

    this.transporter =
      transporter ??
      (nodemailer.createTransport({
        host: config.host.trim(),
        port: config.port,
        secure: config.secure,
        requireTLS: !config.secure && config.port === 587,
        auth: {
          user: config.user.trim(),
          pass: normalizedPass,
        },
        connectionTimeout: config.connectionTimeoutMs ?? 10_000,
        greetingTimeout: config.greetingTimeoutMs ?? 10_000,
        socketTimeout: config.socketTimeoutMs ?? 15_000,
      }) as unknown as SmtpTransporter);
  }

  async verifyConnection(): Promise<void> {
    try {
      await this.transporter.verify();
      this.logger.info(
        {
          mailProvider: 'smtp',
          smtpHost: this.config.host,
          smtpPort: this.config.port,
          smtpSecure: this.config.secure,
          fromAddress: this.config.fromAddress,
        },
        'SMTP transport verified and ready',
      );
    } catch (err) {
      const errCode =
        typeof (err as { code?: unknown })?.code === 'string'
          ? (err as { code: string }).code
          : 'SMTP_VERIFY_FAILED';
      this.logger.error(
        {
          mailProvider: 'smtp',
          smtpHost: this.config.host,
          smtpPort: this.config.port,
          errName: err instanceof Error ? err.name : 'UnknownError',
          errCode,
        },
        'SMTP transport verification failed',
      );
      throw new Error(`SMTP transport verification failed (${errCode})`, { cause: err });
    }
  }

  private async submitMail(
    mailType: 'email_verification' | 'password_reset' | 'team_invitation',
    to: string,
    subject: string,
    text: string,
    html: string,
  ): Promise<void> {
    const toDomain = extractDomain(to);
    try {
      const info = await this.transporter.sendMail({
        from: this.fromHeader,
        to,
        subject,
        text,
        html,
      });
      this.logger.info(
        {
          mailProvider: 'smtp',
          mailType,
          toDomain,
          messageId: info.messageId ?? null,
          acceptedCount: Array.isArray(info.accepted) ? info.accepted.length : 0,
          rejectedCount: Array.isArray(info.rejected) ? info.rejected.length : 0,
        },
        'SMTP server accepted message for delivery',
      );
    } catch (err) {
      const errCode =
        typeof (err as { code?: unknown })?.code === 'string'
          ? (err as { code: string }).code
          : 'SMTP_SEND_FAILED';
      this.logger.error(
        {
          mailProvider: 'smtp',
          mailType,
          toDomain,
          errName: err instanceof Error ? err.name : 'UnknownError',
          errCode,
        },
        'SMTP message submission failed',
      );
      throw new Error(`SMTP email submission failed (${errCode})`, { cause: err });
    }
  }

  async sendVerificationEmail(message: EmailVerificationMessage): Promise<void> {
    const verifyUrl = `${this.webOrigin}/verify-email?token=${encodeURIComponent(message.token)}`;
    const safeName = escapeHtml(message.name);
    const subject = 'Verify your ICEICO account email';
    const text = [
      `Hello ${message.name},`,
      '',
      'Please verify your email address for your ICEICO WhatsApp SaaS account:',
      verifyUrl,
      '',
      `This link expires in ${message.expiresInMinutes} minutes.`,
      'If you did not create this account, you can safely ignore this email.',
    ].join('\n');
    const html = `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #15803d;">Verify your email address</h2>
        <p>Hello ${safeName},</p>
        <p>Please verify your email address for your ICEICO WhatsApp SaaS account by clicking the button below:</p>
        <p><a href="${verifyUrl}" style="display:inline-block;padding:10px 18px;background:#15803d;color:#ffffff;text-decoration:none;border-radius:6px;">Verify Email</a></p>
        <p style="font-size:12px;color:#6b7280;">This link expires in ${message.expiresInMinutes} minutes.</p>
      </div>
    `.trim();

    await this.submitMail('email_verification', message.to, subject, text, html);
  }

  async sendPasswordResetEmail(message: PasswordResetMessage): Promise<void> {
    const resetUrl = `${this.webOrigin}/reset-password?token=${encodeURIComponent(message.token)}`;
    const safeName = escapeHtml(message.name);
    const subject = 'Reset your ICEICO account password';
    const text = [
      `Hello ${message.name},`,
      '',
      'We received a request to reset your ICEICO account password:',
      resetUrl,
      '',
      `This link expires in ${message.expiresInMinutes} minutes.`,
      'If you did not request a password reset, you can safely ignore this email.',
    ].join('\n');
    const html = `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #15803d;">Reset your password</h2>
        <p>Hello ${safeName},</p>
        <p>Click the button below to reset your ICEICO account password:</p>
        <p><a href="${resetUrl}" style="display:inline-block;padding:10px 18px;background:#15803d;color:#ffffff;text-decoration:none;border-radius:6px;">Reset Password</a></p>
        <p style="font-size:12px;color:#6b7280;">This link expires in ${message.expiresInMinutes} minutes.</p>
      </div>
    `.trim();

    await this.submitMail('password_reset', message.to, subject, text, html);
  }

  async sendTeamInvitationEmail(message: TeamInvitationEmailMessage): Promise<void> {
    const inviteUrl = `${this.webOrigin}/accept-invitation?token=${encodeURIComponent(message.token)}`;
    const greetingName = message.recipientName?.trim() || 'there';
    const safeGreeting = escapeHtml(greetingName);
    const safeTenant = escapeHtml(message.tenantName);
    const safeRole = escapeHtml(message.roleName);
    const safeInviter = escapeHtml(message.inviterName);
    const subject = `You are invited to join ${message.tenantName} on ICEICO`;
    const text = [
      `Hello ${greetingName},`,
      '',
      `${message.inviterName} has invited you to join "${message.tenantName}" as ${message.roleName} on ICEICO WhatsApp SaaS.`,
      '',
      'Accept your invitation using the link below:',
      inviteUrl,
      '',
      `This invitation expires in ${message.expiresInHours} hours and can only be used once.`,
    ].join('\n');
    const html = `
      <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #1f2937;">
        <h2 style="color: #15803d;">Workspace Invitation</h2>
        <p>Hello ${safeGreeting},</p>
        <p><strong>${safeInviter}</strong> has invited you to join <strong>${safeTenant}</strong> as <strong>${safeRole}</strong> on ICEICO WhatsApp SaaS.</p>
        <p><a href="${inviteUrl}" style="display:inline-block;padding:10px 18px;background:#15803d;color:#ffffff;text-decoration:none;border-radius:6px;">Accept Invitation</a></p>
        <p style="font-size:12px;color:#6b7280;">This invitation expires in ${message.expiresInHours} hours and can only be used once.</p>
      </div>
    `.trim();

    await this.submitMail('team_invitation', message.to, subject, text, html);
  }
}
