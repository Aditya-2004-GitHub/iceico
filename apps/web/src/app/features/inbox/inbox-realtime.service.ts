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
  readonly events$ = new Subject<RealtimeEventEnvelope>();
  readonly reconnected$ = new Subject<void>();

  connect(): void {
    if (this.socket) {
      if (!this.socket.connected) {
        this.socket.connect();
      }
      return;
    }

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
      this.connectionState.set('connected');
      if (wasReconnect) {
        this.reconnected$.next();
      }
    });

    socket.on('disconnect', () => {
      this.connectionState.set(this.hasConnectedOnce ? 'reconnecting' : 'disconnected');
    });

    socket.on('connect_error', () => {
      this.connectionState.set(this.hasConnectedOnce ? 'reconnecting' : 'disconnected');
    });

    for (const eventName of REALTIME_EVENTS) {
      socket.on(eventName, (envelope: RealtimeEventEnvelope) => {
        if (envelope && envelope.eventId && envelope.eventType) {
          this.events$.next(envelope);
        }
      });
    }

    this.socket = socket;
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
