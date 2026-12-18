// Credits: earned by watching ads in the Android app, later also bought. Nothing costs credits yet.
// They are never money: they can't be sent to others or paid out (an AdMob rule for ad rewards).
import { createPublicKey, verify } from 'node:crypto';
import type { Db } from './db.ts';

const DAY = 86400_000;
const GOOGLE_KEYS = 'https://www.gstatic.com/admob/reward/verifier-keys.json';

export interface AdConfig { unit: string; credits: number; perDay: number; keysUrl?: string }

export class Credits {
  private keys = new Map<string, string>();
  private keysAt = 0;
  private db: Db;
  private ads: AdConfig;
  constructor(db: Db, ads: AdConfig) {
    this.db = db;
    this.ads = ads;
    // Credits from practice ads must not count once real ads are on.
    if (ads.unit && ads.unit !== 'test') db.prepare("DELETE FROM credit_ledger WHERE reason = 'test_ad'").run();
  }

  get test() { return this.ads.unit === 'test'; }

  balance(userId: number) {
    return (this.db.prepare('SELECT COALESCE(SUM(amount), 0) n FROM credit_ledger WHERE user_id = ?').get(userId) as { n: number }).n;
  }

  /** Add (or take, with a negative amount) credits. The same `ref` only counts once. */
  add(userId: number, amount: number, reason: string, ref: string | null = null, note: string | null = null) {
    return this.db.prepare('INSERT INTO credit_ledger (user_id, amount, reason, ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(ref) DO NOTHING')
      .run(userId, amount, reason, ref, note, Date.now()).changes === 1;
  }

  private adsLeft(userId: number) {
    const seen = (this.db.prepare("SELECT COUNT(*) n FROM credit_ledger WHERE user_id = ? AND reason IN ('ad', 'test_ad') AND created_at > ?").get(userId, Date.now() - DAY) as { n: number }).n;
    return Math.max(0, this.ads.perDay - seen);
  }

  info(userId: number) {
    return {
      balance: this.balance(userId),
      history: this.db.prepare('SELECT amount, reason, note, created_at FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(userId),
      ads: this.ads.unit ? { unit: this.ads.unit, test: this.test, credits: this.ads.credits, perDay: this.ads.perDay, left: this.adsLeft(userId) } : null,
    };
  }

  rewardAd(userId: number, ref: string) {
    if (!this.adsLeft(userId) || !this.db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) return false;
    return this.add(userId, this.ads.credits, this.test ? 'test_ad' : 'ad', ref);
  }

  private async key(id: string) {
    const age = Date.now() - this.keysAt;
    if (age > DAY || (!this.keys.has(id) && age > 60_000)) {
      const r = await fetch(this.ads.keysUrl ?? GOOGLE_KEYS, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`Google keys: ${r.status}`);
      const list = ((await r.json()) as { keys: { keyId: number; pem: string }[] }).keys;
      this.keys = new Map(list.map((k) => [String(k.keyId), k.pem]));
      this.keysAt = Date.now();
    }
    return this.keys.get(id);
  }

  /**
   * Google tells us that somebody watched an ad to the end ("server-side verification"). `query` = everything after the "?".
   * Null = not signed by Google. Otherwise the user who got credits, if any.
   */
  async googleSays(query: string): Promise<{ userId: number | null } | null> {
    const at = query.indexOf('&signature=');
    if (at < 0) return null;
    const tail = new URLSearchParams(query.slice(at + 1));
    const pem = await this.key(tail.get('key_id') ?? '');
    if (!pem) return null;
    const signature = Buffer.from(tail.get('signature') ?? '', 'base64url');
    const raw = query.slice(0, at);
    let plain = raw;
    try { plain = decodeURIComponent(raw); } catch { /* only the raw form then */ }
    const key = createPublicKey(pem);
    // Google's own sample checks the decoded text, its manual describes the raw text.
    if (![raw, plain].some((s) => verify('sha256', Buffer.from(s), key, signature))) return null;

    // Nobody may smuggle in a second transaction or user through an escaped "&".
    const parts = plain.split('&').map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)] as const);
    const v = new Map(parts);
    const nothing = { userId: null };
    if (v.size !== parts.length || this.test || !this.ads.unit) return nothing;
    if (v.get('ad_unit') !== this.ads.unit.split('/').pop()) return nothing;
    if (!(Number(v.get('timestamp')) > Date.now() - DAY) || !v.get('transaction_id') || !/^\d{1,15}$/.test(v.get('user_id') ?? '')) return nothing;
    const userId = Number(v.get('user_id'));
    return { userId: this.rewardAd(userId, `admob:${v.get('transaction_id')}`) ? userId : null };
  }
}
