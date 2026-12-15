import type { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import {
  type DatabaseService,
  MembershipStatus,
  type PrismaClient,
  TenantStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import { REALTIME_PUBSUB_CHANNEL } from '@whatsapp-saas/shared-config';
import type { RealtimeEventEnvelope } from '@whatsapp-saas/shared-types';
import type { ApiEnv } from '../config/env.js';
import type { AppLogger } from '../common/logger/logger.js';
import { ACCESS_COOKIE_NAME } from '../common/middleware/auth.middleware.js';
import { verifyAccessToken } from '../modules/auth/auth.crypto.js';
import {
  conversationRoom,
  extractConversationIdFromEnvelope,
  type OutboxEventRecord,
  type RealtimeEventPublisher,
  tenantRoom,
  toRealtimeEnvelope,
  userTenantRoom,
} from './realtime.events.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REALTIME_OUTBOX_EVENT_TYPES = [
  'conversation.created',
  'conversation.updated',
  'conversation.assigned',
  'conversation.closed',
  'conversation.reopened',
  'conversation.unread.updated',
  'message.created',
  'message.status.updated',
];

export interface AuthenticatedSocketData {
  userId: string;
  sessionId: string;
  tenantId: string;
  permissions: Set<string>;
}

function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export interface RealtimeGateway {
  io: SocketIOServer;
  publisher: RealtimeEventPublisher;
  emitEnvelope(envelope: RealtimeEventEnvelope): void;
  revalidateActiveSockets(): Promise<number>;
  recoverPendingOutboxEvents(tenantId: string, limit?: number): Promise<number>;
  close(): Promise<void>;
}

export async function createRealtimeGateway(options: {
  httpServer: HttpServer;
  env: ApiEnv;
  prisma: PrismaClient;
  db: DatabaseService;
  logger: AppLogger;
}): Promise<RealtimeGateway> {
  const { httpServer, env, prisma, db, logger } = options;

  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: {
      origin: (origin, callback) => {
        if (!origin || env.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error('Origin not allowed by CORS policy'));
      },
      credentials: true,
    },
  });

  const redisClients: Redis[] = [];
  if (env.REDIS_URL && env.NODE_ENV !== 'test') {
    try {
      const pubClient = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
      const subClient = pubClient.duplicate();
      const eventSubClient = pubClient.duplicate();
      redisClients.push(pubClient, subClient, eventSubClient);

      io.adapter(createAdapter(pubClient, subClient));
      await eventSubClient.subscribe(REALTIME_PUBSUB_CHANNEL);
      eventSubClient.on('message', (_channel, rawMessage) => {
        try {
          const envelope = JSON.parse(rawMessage) as RealtimeEventEnvelope;
          if (
            envelope &&
            typeof envelope.tenantId === 'string' &&
            typeof envelope.eventType === 'string'
          ) {
            void emitEnvelopeWithResolvedAssignee(envelope);
          }
        } catch (err) {
          logger.warn(
            { errName: err instanceof Error ? err.name : 'UnknownError' },
            'Failed to parse realtime pubsub message',
          );
        }
      });
    } catch (err) {
      logger.warn(
        { errName: err instanceof Error ? err.name : 'UnknownError' },
        'Failed to initialize Socket.IO Redis adapter/pubsub; continuing with in-memory adapter',
      );
    }
  }

  async function validateSessionAndMembership(token: string): Promise<AuthenticatedSocketData> {
    const payload = verifyAccessToken(token, env.ACCESS_TOKEN_SECRET);
    if (!payload) {
      throw new Error('UNAUTHORIZED');
    }

    const session = await prisma.session.findUnique({
      where: { id: payload.sid },
      include: {
        user: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
          },
        },
      },
    });

    if (
      !session ||
      session.userId !== payload.sub ||
      session.revokedAt !== null ||
      session.expiresAt <= new Date() ||
      payload.tid !== session.activeTenantId ||
      session.user.deletedAt !== null ||
      session.user.status !== UserStatus.ACTIVE
    ) {
      throw new Error('SESSION_INVALID');
    }

    const activeTenantId = session.activeTenantId;
    if (!activeTenantId) {
      throw new Error('TENANT_CONTEXT_REQUIRED');
    }

    const membership = await db.withTenantAndUserContext(activeTenantId, session.user.id, (tx) =>
      tx.tenantMembership.findUnique({
        where: {
          tenantId_userId: {
            tenantId: activeTenantId,
            userId: session.user.id,
          },
        },
        include: {
          tenant: { select: { id: true, status: true, deletedAt: true } },
          role: {
            include: {
              permissions: {
                include: { permission: { select: { key: true } } },
              },
            },
          },
        },
      }),
    );

    if (
      !membership ||
      membership.status !== MembershipStatus.ACTIVE ||
      membership.tenant.deletedAt !== null ||
      membership.tenant.status !== TenantStatus.ACTIVE
    ) {
      throw new Error('TENANT_ACCESS_DENIED');
    }

    const permissions = new Set(membership.role.permissions.map((rp) => rp.permission.key));
    const canAccessInbox =
      permissions.has('inbox:read_all') ||
      permissions.has('inbox:read_assigned') ||
      permissions.has('contacts:read');
    if (!canAccessInbox) {
      throw new Error('FORBIDDEN');
    }

    return {
      userId: session.user.id,
      sessionId: session.id,
      tenantId: membership.tenantId,
      permissions,
    };
  }

  async function isSocketStillAuthorized(auth: AuthenticatedSocketData): Promise<boolean> {
    const session = await prisma.session.findUnique({
      where: { id: auth.sessionId },
      select: {
        userId: true,
        activeTenantId: true,
        revokedAt: true,
        expiresAt: true,
        user: { select: { status: true, deletedAt: true } },
      },
    });
    if (
      !session ||
      session.userId !== auth.userId ||
      session.activeTenantId !== auth.tenantId ||
      session.revokedAt !== null ||
      session.expiresAt <= new Date() ||
      session.user.deletedAt !== null ||
      session.user.status !== UserStatus.ACTIVE
    ) {
      return false;
    }

    const membership = await db.withTenantAndUserContext(auth.tenantId, auth.userId, (tx) =>
      tx.tenantMembership.findUnique({
        where: { tenantId_userId: { tenantId: auth.tenantId, userId: auth.userId } },
        include: {
          tenant: { select: { status: true, deletedAt: true } },
          role: {
            include: { permissions: { include: { permission: { select: { key: true } } } } },
          },
        },
      }),
    );
    if (
      !membership ||
      membership.status !== MembershipStatus.ACTIVE ||
      membership.tenant.deletedAt !== null ||
      membership.tenant.status !== TenantStatus.ACTIVE
    ) {
      return false;
    }
    return membership.role.permissions.some(
      (rp) =>
        rp.permission.key === 'inbox:read_all' ||
        rp.permission.key === 'inbox:read_assigned' ||
        rp.permission.key === 'contacts:read',
    );
  }

  io.use(async (socket, next) => {
    try {
      const cookies = parseCookieHeader(socket.handshake.headers.cookie);
      const token = cookies[ACCESS_COOKIE_NAME];
      if (!token) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const authData = await validateSessionAndMembership(token);
      (socket.data as AuthenticatedSocketData) = authData;
      next();
    } catch (err) {
      const code = err instanceof Error ? err.message : 'UNAUTHORIZED';
      logger.warn(
        { errName: err instanceof Error ? err.name : 'UnknownError' },
        'Socket authentication rejected',
      );
      next(new Error(code));
    }
  });

  io.on('connection', (socket: Socket) => {
    const auth = socket.data as AuthenticatedSocketData;
    void socket.join(userTenantRoom(auth.tenantId, auth.userId));
    if (auth.permissions.has('inbox:read_all')) {
      void socket.join(tenantRoom(auth.tenantId));
    }

    socket.on(
      'conversation:subscribe',
      async (
        payload: { conversationId?: unknown } | undefined,
        ack?: (res: { ok: boolean; error?: string }) => void,
      ) => {
        const conversationId =
          typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
        if (!UUID_REGEX.test(conversationId)) {
          ack?.({ ok: false, error: 'Invalid conversationId' });
          return;
        }

        try {
          if (!(await isSocketStillAuthorized(auth))) {
            ack?.({ ok: false, error: 'Session or membership revoked' });
            socket.emit('session.revoked', { reason: 'SESSION_OR_MEMBERSHIP_INVALID' });
            socket.disconnect(true);
            return;
          }
          const exists = await db.withTenantContext(auth.tenantId, (tx) =>
            tx.conversation.findFirst({
              where: { id: conversationId, tenantId: auth.tenantId },
              select: { id: true, assignedUserId: true },
            }),
          );
          if (!exists) {
            ack?.({ ok: false, error: 'Conversation not found' });
            return;
          }
          if (!auth.permissions.has('inbox:read_all') && exists.assignedUserId !== auth.userId) {
            ack?.({ ok: false, error: 'Forbidden' });
            return;
          }
          await socket.join(conversationRoom(auth.tenantId, conversationId));
          ack?.({ ok: true });
        } catch {
          ack?.({ ok: false, error: 'Subscription failed' });
        }
      },
    );

    socket.on(
      'conversation:unsubscribe',
      async (payload: { conversationId?: unknown } | undefined) => {
        const conversationId =
          typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
        if (!UUID_REGEX.test(conversationId)) {
          return;
        }
        await socket.leave(conversationRoom(auth.tenantId, conversationId));
      },
    );
  });

  function emitEnvelope(
    envelope: RealtimeEventEnvelope,
    resolvedAssignedUserId?: string | null,
  ): void {
    const tRoom = tenantRoom(envelope.tenantId);
    io.to(tRoom).emit(envelope.eventType, envelope);

    const payload = envelope.payload;
    const convPayload =
      typeof payload['conversation'] === 'object' &&
      payload['conversation'] !== null &&
      !Array.isArray(payload['conversation'])
        ? (payload['conversation'] as Record<string, unknown>)
        : null;
    const assignedUserId =
      typeof payload['assignedUserId'] === 'string'
        ? payload['assignedUserId']
        : typeof convPayload?.['assignedUserId'] === 'string'
          ? convPayload['assignedUserId']
          : (resolvedAssignedUserId ?? null);
    const previousAssignedUserId =
      typeof payload['previousAssignedUserId'] === 'string'
        ? payload['previousAssignedUserId']
        : null;

    if (assignedUserId) {
      io.to(userTenantRoom(envelope.tenantId, assignedUserId)).emit(envelope.eventType, envelope);
    }
    if (previousAssignedUserId && previousAssignedUserId !== assignedUserId) {
      io.to(userTenantRoom(envelope.tenantId, previousAssignedUserId)).emit(
        envelope.eventType,
        envelope,
      );
    }

    const convId = extractConversationIdFromEnvelope(envelope);
    if (
      convId &&
      (envelope.eventType === 'message.created' || envelope.eventType === 'message.status.updated')
    ) {
      io.to(conversationRoom(envelope.tenantId, convId)).emit(
        `conversation:${envelope.eventType}`,
        envelope,
      );
    }
  }

  async function emitEnvelopeWithResolvedAssignee(envelope: RealtimeEventEnvelope): Promise<void> {
    const payload = envelope.payload;
    const convPayload =
      typeof payload['conversation'] === 'object' &&
      payload['conversation'] !== null &&
      !Array.isArray(payload['conversation'])
        ? (payload['conversation'] as Record<string, unknown>)
        : null;
    const hasExplicitAssignee =
      typeof payload['assignedUserId'] === 'string' ||
      typeof convPayload?.['assignedUserId'] === 'string';

    let resolvedAssignedUserId: string | null = null;
    if (!hasExplicitAssignee) {
      const convId = extractConversationIdFromEnvelope(envelope);
      if (convId && UUID_REGEX.test(convId)) {
        const conv = await db
          .withTenantContext(envelope.tenantId, (tx) =>
            tx.conversation.findFirst({
              where: { id: convId, tenantId: envelope.tenantId },
              select: { assignedUserId: true },
            }),
          )
          .catch(() => null);
        resolvedAssignedUserId = conv?.assignedUserId ?? null;
      }
    }

    emitEnvelope(envelope, resolvedAssignedUserId);
  }

  const publisher: RealtimeEventPublisher = {
    async publishOutboxEvents(tenantId: string, events: OutboxEventRecord[]): Promise<void> {
      if (events.length === 0) {
        return;
      }
      for (const record of events) {
        await emitEnvelopeWithResolvedAssignee(toRealtimeEnvelope(record));
      }
      const ids = events.map((e) => e.id);
      await db.withTenantContext(tenantId, async (tx) => {
        await tx.outboxEvent.updateMany({
          where: { tenantId, id: { in: ids }, publishedAt: null },
          data: { publishedAt: new Date() },
        });
      });
    },
  };

  async function revalidateActiveSockets(): Promise<number> {
    let disconnected = 0;
    for (const [, socket] of io.sockets.sockets) {
      const auth = socket.data as AuthenticatedSocketData | undefined;
      if (!auth) {
        socket.disconnect(true);
        disconnected += 1;
        continue;
      }
      const valid = await isSocketStillAuthorized(auth).catch(() => false);
      if (!valid) {
        socket.emit('session.revoked', { reason: 'SESSION_OR_MEMBERSHIP_INVALID' });
        socket.disconnect(true);
        disconnected += 1;
      }
    }
    return disconnected;
  }

  async function recoverPendingOutboxEvents(tenantId: string, limit = 100): Promise<number> {
    const pending = await db.withTenantContext(tenantId, (tx) =>
      tx.outboxEvent.findMany({
        where: {
          tenantId,
          publishedAt: null,
          eventType: { in: REALTIME_OUTBOX_EVENT_TYPES },
        },
        orderBy: [{ createdAt: 'asc' }],
        take: limit,
      }),
    );
    if (pending.length === 0) {
      return 0;
    }
    await publisher.publishOutboxEvents(tenantId, pending);
    return pending.length;
  }

  const revalidateTimer =
    env.NODE_ENV !== 'test'
      ? setInterval(() => {
          void revalidateActiveSockets();
        }, 30_000)
      : null;
  revalidateTimer?.unref();

  return {
    io,
    publisher,
    emitEnvelope,
    revalidateActiveSockets,
    recoverPendingOutboxEvents,
    async close(): Promise<void> {
      if (revalidateTimer) {
        clearInterval(revalidateTimer);
      }
      await new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
      await Promise.all(
        redisClients.map((client) => client.quit().catch(() => client.disconnect())),
      );
    },
  };
}
