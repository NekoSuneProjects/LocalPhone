// Client for the LocalPhone server's bridge API (service key auth).

export interface LinkedAccount { platform: string; platformUserId: string }
export interface LpEvent {
  type: 'message.new' | 'message.updated' | 'support.message' | 'voicemail.new' | 'call.missed' | 'call.incoming' | 'typing';
  recipientUserId: number | null;
  recipientLinked: LinkedAccount[];
  data: Record<string, any>;
}
export interface LpNumber { e164: string; display: string; primary: boolean }
export interface LpUser { id: number; displayName: string; country: string; numbers: LpNumber[] }

export class ApiError extends Error {
  status: number;
  data: any;
  constructor(status: number, data: any) {
    super(data?.error ?? `HTTP ${status}`);
    this.status = status;
    this.data = data;
  }
}

export class LocalPhoneApi {
  base: string;
  key: string;

  constructor(base: string, serviceKey: string) {
    this.base = base.replace(/\/$/, '');
    this.key = serviceKey;
  }

  async post<T = any>(path: string, body: unknown): Promise<T> {
    const res = await fetch(this.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-service-key': this.key },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data);
    return data as T;
  }

  /** Download a binary file (e.g. voicemail audio). Null if not available. */
  async getFile(path: string): Promise<{ data: Buffer; type: string } | null> {
    const res = await fetch(this.base + path, { headers: { 'x-service-key': this.key } }).catch(() => null);
    if (!res?.ok) return null;
    return { data: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') ?? 'application/octet-stream' };
  }

  /** Listen to server events forever (auto-reconnects). */
  async listen(onEvent: (ev: LpEvent) => void | Promise<void>, signal?: AbortSignal): Promise<void> {
    let delay = 1000;
    while (!signal?.aborted) {
      try {
        const res = await fetch(this.base + '/api/bridge/events', { headers: { 'x-service-key': this.key }, signal });
        if (!res.ok || !res.body) throw new Error(`events HTTP ${res.status}`);
        console.log('[bridge] connected to LocalPhone event stream');
        delay = 1000;
        const decoder = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk as Uint8Array, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
            if (!data) continue;
            try {
              await onEvent(JSON.parse(data));
            } catch (e) {
              console.error('[bridge] event handler error', e);
            }
          }
        }
      } catch (e: any) {
        if (signal?.aborted) return;
        console.warn(`[bridge] event stream lost (${e?.message}); retrying in ${delay / 1000}s`);
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }
}
