import { api } from './ui.js';

/** App-wide state with a tiny change-notification system. */
export const store = {
  config: { categories: [] },
  user: null,
  online: 0,
  socket: null,
  _subs: new Set(),
  set(patch) {
    Object.assign(this, patch);
    for (const fn of this._subs) fn(this);
  },
  subscribe(fn) {
    this._subs.add(fn);
    return () => this._subs.delete(fn);
  },
  async refreshUser() {
    const { user } = await api('/me');
    const changed = (user?.id || null) !== (this.user?.id || null);
    this.set({ user });
    if (changed) reconnectSocket();
    return user;
  },
};

function guestId() {
  let id = localStorage.getItem('rp_guest');
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('rp_guest', id);
  }
  return id;
}

export function connectSocket() {
  const socket = window.io({ auth: { guestId: guestId() } });
  socket.on('online', (n) => store.set({ online: n }));
  socket.on('hello', (info) => store.set({ online: info.online, me: info }));
  store.set({ socket });
  return socket;
}

/** Identity changes (log in / out) need a fresh socket handshake. */
export function reconnectSocket() {
  const s = store.socket;
  if (!s) return;
  s.disconnect();
  s.connect();
}
