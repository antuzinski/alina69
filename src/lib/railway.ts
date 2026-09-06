import { createClient } from '@supabase/supabase-js';
type User = { id: string; email: string };
type Session = { user: User } | null;
type Listener = (event: string, session: Session) => void;
const listeners = new Set<Listener>();
const emit = (event: string, session: Session) => listeners.forEach(fn => fn(event, session));
async function request(url: string, init?: RequestInit) {
 const response = await fetch(url, { ...init, credentials: 'same-origin' });
 const body = await response.json();
 if (!response.ok) throw new Error(body.error || 'Ошибка запроса');
 return body;
}
const auth = {
 async getSession() { const { user } = await request('/api/auth/session'); return { data: { session: user ? { user } : null }, error: null }; },
 async getUser() { const { data } = await this.getSession(); return { data: { user: data.session?.user || null }, error: null }; },
 async signInWithPassword({ password }: { password: string; email?: string }) {
  try {
   const { user } = await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
   emit('SIGNED_IN', { user }); return { data: { session: { user }, user }, error: null };
  } catch (error) { return { data: { session: null, user: null }, error: error as Error }; }
 },
 async signOut() { await request('/api/auth/logout', { method: 'POST' }); emit('SIGNED_OUT', null); return { error: null }; },
 onAuthStateChange(callback: Listener) { listeners.add(callback); return { data: { subscription: { unsubscribe: () => listeners.delete(callback) } } }; },
};
// Keep the PostgREST query syntax, with traffic directed to this application's server.
const client = createClient(window.location.origin, 'same-origin-session', {
 auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
 global: { fetch: (input, init) => fetch(input, { ...init, credentials: 'same-origin' }) },
});
const fileUrl = (file: string) => '/api/files/' + file.split('/').map(encodeURIComponent).join('/');
const storage = {
 from(bucket: string) {
  if (bucket !== 'images') throw new Error('Unknown bucket');
  return {
   getPublicUrl(file: string) { return { data: { publicUrl: fileUrl(file) } }; },
   async upload(file: string, body: File, _options?: unknown) {
    try { const data = await request(fileUrl(file), { method: 'PUT', headers: { 'Content-Type': body.type || 'application/octet-stream' }, body }); return { data, error: null }; }
    catch (error) { return { data: null, error: error as Error }; }
   },
   async remove(files: string[]) {
    try { await Promise.all(files.map(file => request(fileUrl(file), { method: 'DELETE' }))); return { error: null }; }
    catch (error) { return { error: error as Error }; }
   },
  };
 },
};
class TaskChannel {
 private callback?: (payload: any) => void;
 private timer?: ReturnType<typeof setTimeout>;
 private previous?: Map<string, any>;
 private stopped = false;
 on(_event: string, _filter: unknown, callback: (payload: any) => void) { this.callback = callback; return this; }
 subscribe(status?: (value: string, error?: Error) => void) {
  const poll = async () => {
   try {
    const { data, error } = await client.from('tasks').select('*'); if (error) throw error;
    if (this.stopped) return;
    const next = new Map<string, any>((data || []).map(row => [row.id, row]));
    if (this.previous) {
     for (const [id, row] of next) {
      const old = this.previous.get(id);
      if (!old) this.callback?.({ eventType: 'INSERT', new: row, old: {} });
      else if (JSON.stringify(old) !== JSON.stringify(row)) this.callback?.({ eventType: 'UPDATE', new: row, old });
     }
     for (const [id, old] of this.previous) if (!next.has(id)) this.callback?.({ eventType: 'DELETE', new: {}, old });
    } else status?.('SUBSCRIBED');
    this.previous = next;
   } catch (error) { if (!this.stopped) status?.('CHANNEL_ERROR', error as Error); }
   finally { if (!this.stopped) this.timer = setTimeout(poll, 5000); }
  }; void poll(); return this;
 }
 unsubscribe() { this.stopped = true; if (this.timer) clearTimeout(this.timer); }
}
export const railwayClient = {
 from: client.from.bind(client), auth, storage,
 channel: (_name: string) => new TaskChannel(),
 removeChannel: (channel: TaskChannel) => channel.unsubscribe(),
};
