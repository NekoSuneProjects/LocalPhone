// Firebase Cloud Messaging (HTTP v1) without the Firebase SDK: we sign the OAuth JWT ourselves.
// LOCALPHONE_FCM_SERVICE_ACCOUNT = path to the service-account JSON from the Firebase console.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Db } from './db.ts';

interface ServiceAccount { client_email: string; private_key: string; project_id: string; token_uri?: string }

export interface PushMessage {
  /** All values must be strings (FCM data messages). */
  data: Record<string, string>;
  /** Optional visible notification (texts, voicemail). Calls use data-only + high priority so the app can ring. */
  notification?: { title: string; body: string };
  /** Collapse key / Android tag so repeated alerts replace each other. */
  tag?: string;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signJwt(sa: ServiceAccount, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: sa.token_uri ?? 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const sig = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(sa.private_key);
  return `${header}.${claims}.${b64url(sig)}`;
}

export class Push {
  db: Db;
  sa: ServiceAccount | null = null;
  fcmBase: string;
  private token?: { value: string; exp: number };

  constructor(db: Db, serviceAccountPath: string, fcmBase = 'https://fcm.googleapis.com') {
    this.db = db;
    this.fcmBase = fcmBase;
    if (serviceAccountPath) {
      try {
        this.sa = JSON.parse(readFileSync(serviceAccountPath, 'utf8'));
      } catch (e: any) {
        console.warn('[push] could not read FCM service account:', e.message);
      }
    }
  }

  get enabled() {
    return !!this.sa;
  }

  register(userId: number, token: string, platform: string) {
    this.db.prepare(`INSERT INTO push_tokens (token, user_id, platform, created_at) VALUES (?, ?, ?, ?)
                     ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform`)
      .run(token, userId, platform, Date.now());
  }

  unregister(token: string) {
    this.db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp > Date.now() + 60_000) return this.token.value;
    const sa = this.sa!;
    const res = await fetch(sa.token_uri ?? 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signJwt(sa) }),
    });
    const j: any = await res.json();
    if (!res.ok || !j.access_token) throw new Error(`FCM auth failed: ${res.status} ${j.error ?? ''}`);
    this.token = { value: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }

  /** Send to every device of a user. Dead tokens are removed. Returns number delivered. */
  async toUser(userId: number, msg: PushMessage): Promise<number> {
    if (!this.sa) return 0;
    const tokens = (this.db.prepare('SELECT token FROM push_tokens WHERE user_id = ?').all(userId) as { token: string }[]).map((t) => t.token);
    if (!tokens.length) return 0;
    let ok = 0;
    try {
      const auth = await this.accessToken();
      await Promise.all(tokens.map(async (token) => {
        const res = await fetch(`${this.fcmBase}/v1/projects/${this.sa!.project_id}/messages:send`, {
          method: 'POST',
          headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            message: {
              token, data: msg.data, notification: msg.notification,
              android: { priority: 'high', ttl: msg.data.type === 'call.incoming' ? '30s' : '86400s', ...(msg.tag ? { collapse_key: msg.tag } : {}) },
            },
          }),
        });
        if (res.ok) ok++;
        else if (res.status === 404 || res.status === 400) {
          const j: any = await res.json().catch(() => ({}));
          if (res.status === 404 || JSON.stringify(j).includes('UNREGISTERED') || JSON.stringify(j).includes('INVALID_ARGUMENT')) this.unregister(token);
        }
      }));
    } catch (e: any) {
      console.warn('[push]', e.message);
    }
    return ok;
  }
}

/** Turn a LocalPhone event into a push message (null = don't push). */
export function eventToPush(ev: { type: string; data: Record<string, any> }): PushMessage | null {
  const d = ev.data;
  const data: Record<string, string> = { type: ev.type, from: String(d.from ?? ''), id: String(d.id ?? '') };
  switch (ev.type) {
    case 'message.new':
      if (d.muted) return null;
      return {
        data: { ...data, group: String(d.groupId ?? '') },
        notification: { title: d.groupId ? `${d.groupName}: ${d.fromName}` : `${d.fromName} (${d.fromDisplay})`, body: d.body || (d.media?.length ? '📎 Attachment' : '') },
        tag: `msg-${d.groupId ? 'g' + d.groupId : d.from}`,
      };
    case 'voicemail.new':
      return { data, notification: { title: `📼 Voicemail from ${d.fromDisplay}`, body: d.transcript || `${d.durationS}s message` }, tag: 'voicemail' };
    case 'call.answered':
      return { data }; // data-only: stop ringing on the other devices
    case 'call.missed':
      return { data, notification: { title: '📵 Missed call', body: d.fromDisplay }, tag: `missed-${d.from}` };
    case 'call.incoming':
      return { data: { ...data, fromDisplay: String(d.fromDisplay ?? ''), fromName: String(d.fromName ?? '') } }; // data-only, high priority: app shows the ringing screen
    default:
      return null;
  }
}
