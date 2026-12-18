import { US_AREA_CODES } from './numbering/plans.ts';
import { randomBytes } from 'node:crypto';

export interface Config {
  port: number;
  dbPath: string;
  secret: string;
  countries: string[];
  defaultCountry: string;
  usAreaCodes: string[];
  maxNumbersPerUser: number;
  /** AdMob rewarded ad unit (ca-app-pub-.../...), 'test' for practice ads, or empty = no ads. */
  admobRewardedUnit?: string;
  adCredits?: number;
  adsPerDay?: number;
  admobKeysUrl?: string;
  /** GitHub project whose newest release the website offers for download. */
  githubRepo?: string;
  /** GitHub API base (override for tests). */
  githubApi?: string;
  /** Shared key for trusted services (bot bridge, FreeSWITCH). Empty = bridge API disabled. */
  serviceKey: string;
  /** SIP domain/realm FreeSWITCH uses (its domain_name). */
  sipDomain: string;
  /** Where apps connect for WebRTC SIP (FreeSWITCH WSS), e.g. wss://phone.example.org:7443 */
  sipWssUrl: string;
  /** FreeSWITCH event socket (voicemail + missed calls). Empty password = disabled. */
  eslHost: string;
  eslPort: number;
  eslPassword: string;
  /** Usernames that become admin on login/register (bootstrap). */
  adminUsers: string[];
  /** Discord bot SIP phone (host:port) - numbers linked to Discord also ring there. Empty = off. */
  botSip: string;
  /** IPs allowed to set caller ID via SIP From (the bot). Must match the FreeSWITCH lp-bot ACL. */
  botIps: string[];
  /** Whisper command template for voicemail transcription ({file} = audio path). Empty = off. */
  whisperCmd: string;
  /** Where MMS uploads are stored. */
  mediaDir: string;
  /** Logins/registrations per minute per IP. */
  authPerMinute: number;
  /** Extra +1 area codes added automatically when the pool is 90% full. */
  usAreaCodePool: string[];
  /** Firebase service-account JSON path for push notifications. Empty = off. */
  fcmServiceAccount: string;
  /** FCM API base (override for tests). */
  fcmBase: string;
  /** Allowed OAuth redirect URI prefixes (Alexa account linking), comma separated. */
  oauthRedirects: string[];
  /** TURN servers for app calls behind NAT, e.g. turn:phone.example.org:3478 (comma separated). */
  turnUrls: string[];
  /** Reverse proxies whose X-Forwarded-For is trusted (Caddy on this machine by default). */
  trustedProxies?: string[];
  /** Allow user webhooks to private/LAN addresses (e.g. Home Assistant at home). Off = public addresses only. */
  webhookAllowPrivate?: boolean;
  /** Folder for custom voicemail greetings. FreeSWITCH must see the same path. Empty = off. */
  greetingDir?: string;
  /** FreeSWITCH hold-music folder (8 kHz "moh" stream). Empty = uploads off. */
  mohDir?: string;
  /** coturn static-auth-secret (REST API credentials). */
  turnSecret: string;
}

const list = (v: string | undefined, d: string) => (v ?? d).split(',').map((s) => s.trim()).filter(Boolean);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let secret = env.LOCALPHONE_SECRET ?? '';
  if (!secret || secret === 'change-me') {
    if (env.NODE_ENV === 'production') throw new Error('Set LOCALPHONE_SECRET in production');
    secret = randomBytes(32).toString('hex');
    console.warn('[config] LOCALPHONE_SECRET not set - using a random one (logins reset on restart)');
  }
  return {
    port: Number(env.LOCALPHONE_PORT ?? 8787),
    dbPath: env.LOCALPHONE_DB ?? 'data/localphone.db',
    secret,
    countries: list(env.LOCALPHONE_COUNTRIES, 'US,GB').map((c) => c.toUpperCase()),
    defaultCountry: (env.LOCALPHONE_DEFAULT_COUNTRY ?? 'US').toUpperCase(),
    usAreaCodes: list(env.LOCALPHONE_US_AREA_CODES, '202,312,415,512,702'),
    maxNumbersPerUser: Number(env.LOCALPHONE_MAX_NUMBERS_PER_USER ?? 1),
    admobRewardedUnit: (env.LOCALPHONE_ADMOB_REWARDED_UNIT ?? '').trim(),
    adCredits: Number(env.LOCALPHONE_AD_CREDITS || 2),
    adsPerDay: Number(env.LOCALPHONE_ADS_PER_DAY || 10),
    serviceKey: env.LOCALPHONE_SERVICE_KEY ?? '',
    sipDomain: env.LOCALPHONE_SIP_DOMAIN ?? 'localphone.local',
    sipWssUrl: env.LOCALPHONE_SIP_WSS_URL ?? 'wss://localhost:7443',
    eslHost: env.LOCALPHONE_ESL_HOST ?? '127.0.0.1',
    eslPort: Number(env.LOCALPHONE_ESL_PORT ?? 8021),
    eslPassword: env.LOCALPHONE_ESL_PASSWORD ?? '',
    adminUsers: list(env.LOCALPHONE_ADMIN_USERS, '').map((u) => u.toLowerCase()),
    botSip: env.LOCALPHONE_BOT_SIP ?? '',
    botIps: list(env.LOCALPHONE_BOT_IPS, ''),
    githubRepo: env.LOCALPHONE_GITHUB_REPO || 'NekoSuneProjects/LocalPhone',
    whisperCmd: env.LOCALPHONE_WHISPER_CMD ?? '',
    mediaDir: env.LOCALPHONE_MEDIA_DIR ?? 'data/media',
    authPerMinute: Number(env.LOCALPHONE_AUTH_PER_MINUTE ?? 10),
    usAreaCodePool: [...new Set([...list(env.LOCALPHONE_US_AREA_CODE_POOL, ''), ...US_AREA_CODES])],
    fcmServiceAccount: env.LOCALPHONE_FCM_SERVICE_ACCOUNT ?? '',
    fcmBase: env.LOCALPHONE_FCM_BASE ?? 'https://fcm.googleapis.com',
    oauthRedirects: list(env.LOCALPHONE_OAUTH_REDIRECTS, ''),
    turnUrls: list(env.LOCALPHONE_TURN_URLS, ''),
    trustedProxies: list(env.LOCALPHONE_TRUSTED_PROXIES, '127.0.0.1,::1'),
    webhookAllowPrivate: env.LOCALPHONE_WEBHOOK_ALLOW_PRIVATE === '1',
    greetingDir: env.LOCALPHONE_GREETING_DIR ?? '',
    mohDir: env.LOCALPHONE_MOH_DIR ?? '',
    turnSecret: env.LOCALPHONE_TURN_SECRET ?? '',
  };
}
