import { describe, expect, it, vi } from 'vitest';
import type { AppLogger } from '../common/logger/logger.js';
import { parseApiEnv } from '../config/env.js';
import { createMailAdapter, DevMailAdapter } from '../infrastructure/mail/mail.adapter.js';
import { SmtpMailAdapter, type SmtpTransporter } from '../infrastructure/mail/smtp-mail.adapter.js';
import { TeamService } from '../modules/team/team.service.js';
import type { TeamRepository } from '../modules/team/team.repository.js';

function createSpyLogger(): {
  logger: AppLogger;
  logs: Array<{ level: string; obj: unknown; msg?: string }>;
} {
  const logs: Array<{ level: string; obj: unknown; msg?: string }> = [];
  const record = (level: string) => (obj: unknown, msg?: string) => {
    logs.push({ level, obj, msg });
  };
  const logger = {
    info: vi.fn(record('info')),
    warn: vi.fn(record('warn')),
    error: vi.fn(record('error')),
    debug: vi.fn(record('debug')),
    fatal: vi.fn(record('fatal')),
    trace: vi.fn(record('trace')),
    child: vi.fn(() => logger),
  } as unknown as AppLogger;
  return { logger, logs };
}

const baseEnv = {
  NODE_ENV: 'development',
  APP_DATABASE_URL: 'postgresql://app:app@localhost:5433/db',
  AUTH_DATABASE_URL: 'postgresql://auth:auth@localhost:5433/db',
  PLATFORM_ADMIN_DATABASE_URL: 'postgresql://pa:pa@localhost:5433/db',
  INGEST_DATABASE_URL: 'postgresql://in:in@localhost:5433/db',
};

describe('Gmail SMTP Mail Integration', () => {
  it('defaults to DevMailAdapter when MAIL_PROVIDER is omitted or dev', () => {
    const env = parseApiEnv(baseEnv);
    const { logger } = createSpyLogger();
    const adapter = createMailAdapter(env, logger);
    expect(adapter).toBeInstanceOf(DevMailAdapter);
  });

  it('rejects MAIL_PROVIDER=smtp when required SMTP credentials are missing without exposing secrets', () => {
    expect(() =>
      parseApiEnv({
        ...baseEnv,
        MAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_USER: 'alerts@gmail.com',
        SMTP_PASS: 'super_secret_app_pass',
      }),
    ).toThrow(/MAIL_FROM_ADDRESS/);

    try {
      parseApiEnv({
        ...baseEnv,
        MAIL_PROVIDER: 'smtp',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_PASS: 'super_secret_app_pass',
      });
    } catch (err) {
      expect(String(err)).not.toContain('super_secret_app_pass');
      expect(String(err)).toContain('SMTP_USER');
    }
  });

  it('validates SMTP config, strips spaces from Gmail App Password, and selects SmtpMailAdapter', () => {
    const env = parseApiEnv({
      ...baseEnv,
      MAIL_PROVIDER: 'smtp',
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
      SMTP_USER: 'business@gmail.com',
      SMTP_PASS: 'abcd efgh ijkl mnop',
      MAIL_FROM_NAME: 'ICEICO',
      MAIL_FROM_ADDRESS: 'business@gmail.com',
      WEB_ORIGIN: 'https://localhost:4200',
    });

    expect(env.smtpPasswordNormalized).toBe('abcdefghijklmnop');
    const { logger } = createSpyLogger();
    const adapter = createMailAdapter(env, logger);
    expect(adapter).toBeInstanceOf(SmtpMailAdapter);
  });

  it('verifies SMTP connection, formats sender identity, sends verification & invitation emails without logging tokens or passwords', async () => {
    const sentMails: Array<{
      from: string;
      to: string;
      subject: string;
      text: string;
      html: string;
    }> = [];
    const transporter: SmtpTransporter = {
      verify: vi.fn().mockResolvedValue(true),
      sendMail: vi.fn(async (opts) => {
        sentMails.push(opts);
        return { messageId: '<msg-1@gmail.com>', accepted: [opts.to], rejected: [] };
      }),
    };
    const { logger, logs } = createSpyLogger();
    const secretPass = 'abcdefghijklmnop';

    const adapter = new SmtpMailAdapter(
      {
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        user: 'business@gmail.com',
        pass: secretPass,
        fromName: 'ICEICO',
        fromAddress: 'business@gmail.com',
        webOrigin: 'https://localhost:4200',
      },
      logger,
      transporter,
    );

    await adapter.verifyConnection();
    expect(transporter.verify).toHaveBeenCalledTimes(1);

    const verifyToken = 'raw_verify_token_should_never_log';
    await adapter.sendVerificationEmail({
      to: 'newuser@example.com',
      name: 'Priya',
      token: verifyToken,
      expiresInMinutes: 60,
    });

    const inviteToken = 'raw_invite_token_should_never_log';
    await adapter.sendTeamInvitationEmail({
      to: 'employee@example.com',
      recipientName: 'Ramesh',
      tenantName: 'Acme Corp',
      roleName: 'Agent',
      inviterName: 'Acme Owner',
      token: inviteToken,
      expiresInHours: 72,
    });

    expect(sentMails).toHaveLength(2);
    expect(sentMails[0]!.from).toBe('"ICEICO" <business@gmail.com>');
    expect(sentMails[0]!.text).toContain(
      `https://localhost:4200/verify-email?token=${verifyToken}`,
    );
    expect(sentMails[1]!.text).toContain(
      `https://localhost:4200/accept-invitation?token=${inviteToken}`,
    );
    expect(sentMails[1]!.html).toContain('Acme Corp');
    expect(sentMails[1]!.html).toContain('Agent');

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(secretPass);
    expect(serializedLogs).not.toContain(verifyToken);
    expect(serializedLogs).not.toContain(inviteToken);
  });

  it('handles SMTP transport errors safely without retries or credential leaks', async () => {
    const transporter: SmtpTransporter = {
      verify: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('EAUTH failed'), { code: 'EAUTH' })),
      sendMail: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' })),
    };
    const { logger, logs } = createSpyLogger();
    const secretPass = 'super_secret_gmail_app_pw';

    const adapter = new SmtpMailAdapter(
      {
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        user: 'business@gmail.com',
        pass: secretPass,
        fromName: 'ICEICO',
        fromAddress: 'business@gmail.com',
        webOrigin: 'https://localhost:4200',
      },
      logger,
      transporter,
    );

    await expect(adapter.verifyConnection()).rejects.toThrow(
      'SMTP transport verification failed (EAUTH)',
    );
    await expect(
      adapter.sendTeamInvitationEmail({
        to: 'emp@example.com',
        tenantName: 'Acme',
        roleName: 'Agent',
        inviterName: 'Owner',
        token: 'raw_token_123',
        expiresInHours: 72,
      }),
    ).rejects.toThrow('SMTP email submission failed (ETIMEDOUT)');

    // No automatic retry that could duplicate invitations
    expect(transporter.sendMail).toHaveBeenCalledTimes(1);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(secretPass);
    expect(serializedLogs).not.toContain('raw_token_123');
  });

  it('delivers team invitation and resend emails through TeamService using SmtpMailAdapter', async () => {
    const sendMail = vi.fn(async (opts: { to: string }) => ({
      messageId: '<invite@gmail.com>',
      accepted: [opts.to],
      rejected: [],
    }));
    const { logger } = createSpyLogger();
    const smtpAdapter = new SmtpMailAdapter(
      {
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        user: 'business@gmail.com',
        pass: 'abcdefghijklmnop',
        fromName: 'ICEICO',
        fromAddress: 'business@gmail.com',
        webOrigin: 'https://localhost:4200',
      },
      logger,
      { verify: vi.fn().mockResolvedValue(true), sendMail },
    );

    const mockRepo = {
      createInvitation: vi.fn().mockResolvedValue({
        invitation: {
          id: 'inv-1',
          email: 'agent@example.com',
          name: 'Agent',
          roleId: 'role-1',
          roleName: 'Agent',
          status: 'PENDING',
          invitedByName: 'Owner',
          invitedByEmail: 'owner@example.com',
          expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
          acceptedAt: null,
          revokedAt: null,
          createdAt: new Date().toISOString(),
        },
        tenantName: 'Acme Corp',
        inviterName: 'Owner',
      }),
      resendInvitation: vi.fn().mockResolvedValue({
        invitation: {
          id: 'inv-1',
          email: 'agent@example.com',
          name: 'Agent',
          roleId: 'role-1',
          roleName: 'Agent',
          status: 'PENDING',
          invitedByName: 'Owner',
          invitedByEmail: 'owner@example.com',
          expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
          acceptedAt: null,
          revokedAt: null,
          createdAt: new Date().toISOString(),
        },
        tenantName: 'Acme Corp',
        inviterName: 'Owner',
      }),
    } as unknown as TeamRepository;

    const service = new TeamService(mockRepo, smtpAdapter);
    await service.inviteMember({
      tenantId: 't-1',
      actorUserId: 'u-1',
      actorPermissions: new Set(['team:manage']),
      dto: { email: 'agent@example.com', name: 'Agent', roleId: 'role-1' },
    });
    await service.resendInvitation({
      tenantId: 't-1',
      actorUserId: 'u-1',
      invitationId: 'inv-1',
    });

    expect(sendMail).toHaveBeenCalledTimes(2);
  });
});
