import { Injectable, OnDestroy, signal } from '@angular/core';
import { io, type Socket } from 'socket.io-client';
import { Subject } from 'rxjs';
import type { RealtimeEventEnvelope, RealtimeEventName } from '@whatsapp-saas/shared-types';

const REALTIME_EVENTS: RealtimeEventName[] = [
  'conversation.created',
  'conversation.updated',
  'conversation.assigned',
  'conversation.closed',
  'conversation.reopened',
  'conversation.unread.updated',
  'message.created',
  'message.status.updated',
];

export type SocketConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

@Injectable({ providedIn: 'root' })
export class InboxRealtimeService implements OnDestroy {
  private socket: Socket | null = null;
  private hasConnectedOnce = false;

  readonly connectionState = signal<SocketConnectionState>('disconnected');
  readonly authError = signal<string | null>(null);
  readonly events$ = new Subject<RealtimeEventEnvelope>();
  readonly reconnected$ = new Subject<void>();

  connect(): void {
    if (this.socket) {
      if (!this.socket.connected && !this.authError()) {
        this.socket.connect();
      }
      return;
    }

    this.authError.set(null);
    this.connectionState.set('connecting');
    const socket = io('/', {
      path: '/socket.io',
      withCredentials: true,
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
    });

    socket.on('connect', () => {
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.authError.set(null);
      this.connectionState.set('connected');
      if (wasReconnect) {
        this.reconnected$.next();
      }
    });

    socket.on('disconnect', () => {
      this.connectionState.set(
        this.hasConnectedOnce && !this.authError() ? 'reconnecting' : 'disconnected',
      );
    });

    socket.on('connect_error', (err: Error) => {
      const code = err?.message ?? '';
      if (code === 'UNAUTHORIZED' || code === 'SESSION_INVALID' || code === 'FORBIDDEN') {
        this.authError.set('Please log in again to continue.');
        this.connectionState.set('disconnected');
        socket.disconnect();
        return;
      }
      this.connectionState.set(this.hasConnectedOnce ? 'reconnecting' : 'disconnected');
    });

    socket.on('session.revoked', () => {
      this.authError.set('Your session has ended. Please log in again.');
      this.connectionState.set('disconnected');
      socket.disconnect();
    });

    for (const eventName of REALTIME_EVENTS) {
      socket.on(eventName, (envelope: RealtimeEventEnvelope) => {
        if (envelope && envelope.eventId && envelope.eventType) {
          this.events$.next(envelope);
        }
      });
    }

    for (const convEventName of [
      'conversation:message.created',
      'conversation:message.status.updated',
    ]) {
      socket.on(convEventName, (envelope: RealtimeEventEnvelope) => {
        if (envelope && envelope.eventId && envelope.eventType) {
          this.events$.next(envelope);
        }
      });
    }

    this.socket = socket;
  }

  ensureConnected(): void {
    if (this.authError()) {
      return;
    }
    if (!this.socket) {
      this.connect();
      return;
    }
    if (!this.socket.connected) {
      this.connectionState.set('reconnecting');
      this.socket.connect();
    }
  }

  subscribeConversation(conversationId: string): void {
    this.socket?.emit('conversation:subscribe', { conversationId });
  }

  unsubscribeConversation(conversationId: string): void {
    this.socket?.emit('conversation:unsubscribe', { conversationId });
  }

  disconnect(): void {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
    this.hasConnectedOnce = false;
    this.connectionState.set('disconnected');
  }

  ngOnDestroy(): void {
    this.disconnect();
  }
}
