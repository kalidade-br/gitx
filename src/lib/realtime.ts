export type WsStatus = 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface PeerInfo {
  clientId: string;
  username: string;
  mode: 'arquivos' | 'github';
  connectedAt: number;
}

export interface WsEventPayload {
  type: string;
  room?: string;
  senderId?: string;
  senderName?: string;
  serverTs?: number;
  [key: string]: unknown;
}

type Listener = (event: WsEventPayload) => void;

class RealtimeClient {
  private ws: WebSocket | null = null;
  private status: WsStatus = 'connecting';
  private clientId: string | null = null;
  private latencyMs: number | null = null;
  private peers: PeerInfo[] = [];
  private currentRoom = 'global';
  private currentMode: 'arquivos' | 'github' = 'arquivos';
  private identity: { idToken?: string; username: string } = { username: 'Visitante' };
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private statusListeners = new Set<() => void>();
  private eventListeners = new Set<Listener>();

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    try {
      const sock = new WebSocket(url);
      this.ws = sock;

      sock.onopen = () => {
        this.reconnectAttempt = 0;
        this.setStatus('connected');
        this.send({ type: 'auth:identify', ...this.identity });
        this.send({ type: 'room:join', room: this.currentRoom });
        this.send({ type: 'mode:switch', mode: this.currentMode });
        this.startPing();
      };

      sock.onmessage = (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as WsEventPayload;
          if (data.type === 'ws:welcome') {
            this.clientId = String(data.clientId || '');
            if (Array.isArray(data.peers)) this.peers = data.peers as PeerInfo[];
            this.notifyStatus();
          } else if (data.type === 'presence:update') {
            if (Array.isArray(data.peers)) {
              this.peers = data.peers as PeerInfo[];
              this.notifyStatus();
            }
          } else if (data.type === 'pong') {
            const sent = Number(data.ts || 0);
            if (sent > 0) {
              this.latencyMs = Math.max(1, Date.now() - sent);
              this.notifyStatus();
            }
          }
          for (const fn of this.eventListeners) fn(data);
        } catch {
          // ignore malformed messages
        }
      };

      sock.onclose = () => {
        this.stopPing();
        this.ws = null;
        this.scheduleReconnect();
      };

      sock.onerror = () => {
        sock.close();
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private startPing() {
    this.stopPing();
    this.send({ type: 'ping', ts: Date.now() });
    this.pingTimer = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.send({ type: 'ping', ts: Date.now() });
      }
    }, 15000);
  }

  private stopPing() {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer !== null) return;
    this.setStatus('reconnecting');
    const delay = Math.min(10000, 800 * Math.pow(1.6, this.reconnectAttempt++));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private setStatus(s: WsStatus) {
    this.status = s;
    this.notifyStatus();
  }

  private notifyStatus() {
    for (const fn of this.statusListeners) fn();
  }

  send(payload: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  setIdentity(username: string, idToken?: string) {
    this.identity = { username, idToken };
    this.send({ type: 'auth:identify', username, idToken });
  }

  joinRoom(room: string) {
    this.currentRoom = room;
    this.send({ type: 'room:join', room });
  }

  setMode(mode: 'arquivos' | 'github') {
    this.currentMode = mode;
    this.send({ type: 'mode:switch', mode });
  }

  emitProgress(room: string, task: string, message: string, percent: number) {
    this.send({ type: 'task:progress', room, task, message, percent });
  }

  getSnapshot() {
    return {
      status: this.status,
      clientId: this.clientId,
      latencyMs: this.latencyMs,
      peers: this.peers,
      room: this.currentRoom,
    };
  }

  subscribeStatus(fn: () => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  subscribeEvents(fn: Listener): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }
}

export const realtime = new RealtimeClient();
