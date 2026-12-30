import { io, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, HandshakeAuth, ServerToClientEvents } from '../../shared/events';

export type GameSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/**
 * Server address: in production the same address (undefined).
 * In development: VITE_SERVER_URL from client/.env.local (e.g. Render), or empty → Vite proxy to localhost:3000.
 */
const SERVER_URL = (import.meta.env.VITE_SERVER_URL as string | undefined) || undefined;

export function connect(auth: HandshakeAuth | ((cb: (data: HandshakeAuth) => void) => void)): GameSocket {
  return io(SERVER_URL, { auth: auth as never });
}

/** Difference between the server clock and this device's clock (for stepEndsAt). */
export class ServerClock {
  private offset = 0;
  sync(serverNow: number): void {
    this.offset = serverNow - Date.now();
  }
  /** Local time (Date.now) that matches a given server time. */
  toLocal(serverTime: number): number {
    return serverTime - this.offset;
  }
}

/** localStorage can throw (private mode, sandboxed iframe), so it is used carefully. */
export const store = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string): void {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* not available */
    }
  },
  remove(k: string): void {
    try {
      localStorage.removeItem(k);
    } catch {
      /* not available */
    }
  },
};
