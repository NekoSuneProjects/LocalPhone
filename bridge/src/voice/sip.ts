// Minimal SIP user agent over UDP, just enough for the bot to be a "phone" for FreeSWITCH:
// incoming INVITE (ring/accept/reject/cancel), outgoing INVITE, BYE, OPTIONS, re-INVITE.
// FreeSWITCH trusts the bot by IP (ACL), so no digest auth is needed. Audio: PCMU 8kHz.
import { createSocket } from 'node:dgram';
import type { Socket, RemoteInfo } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { RtpSession } from './rtp.ts';

const rand = (n = 8) => randomBytes(n).toString('hex');
const COMPACT: Record<string, string> = { v: 'via', f: 'from', t: 'to', i: 'call-id', m: 'contact', l: 'content-length', c: 'content-type' };

export interface SipMsg {
  method?: string;
  uri?: string;
  status?: number;
  reason?: string;
  headers: [string, string][];
  body: string;
}

export function parseSip(text: string): SipMsg | null {
  const sep = text.indexOf('\r\n\r\n');
  const head = sep >= 0 ? text.slice(0, sep) : text;
  const body = sep >= 0 ? text.slice(sep + 4) : '';
  const lines = head.split('\r\n');
  const start = lines.shift() ?? '';
  const msg: SipMsg = { headers: [], body };
  const resp = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(start);
  const req = /^([A-Z]+) (\S+) SIP\/2\.0$/.exec(start);
  if (resp) { msg.status = Number(resp[1]); msg.reason = resp[2]; }
  else if (req) { msg.method = req[1]; msg.uri = req[2]; }
  else return null;
  for (const line of lines) {
    if (/^\s/.test(line) && msg.headers.length) { msg.headers[msg.headers.length - 1]![1] += ' ' + line.trim(); continue; }
    const i = line.indexOf(':');
    if (i <= 0) continue;
    let name = line.slice(0, i).trim().toLowerCase();
    name = COMPACT[name] ?? name;
    msg.headers.push([name, line.slice(i + 1).trim()]);
  }
  return msg;
}

export const hdr = (m: SipMsg, name: string) => m.headers.find(([n]) => n === name)?.[1];
const hdrAll = (m: SipMsg, name: string) => m.headers.filter(([n]) => n === name).map(([, v]) => v);
const tagOf = (h = '') => /;\s*tag=([^;>\s]+)/i.exec(h)?.[1];
const uriOf = (h = '') => /<([^>]+)>/.exec(h)?.[1] ?? h.split(';')[0]!.trim();
export const userOf = (h = '') => /sips?:([^@;>]+)@/.exec(uriOf(h))?.[1] ?? '';
export const displayOf = (h = '') => /^\s*"([^"]*)"/.exec(h)?.[1] ?? /^\s*([^<"]+?)\s*</.exec(h)?.[1] ?? '';
const cseqNum = (m: SipMsg) => Number((hdr(m, 'cseq') ?? '0').split(/\s+/)[0]);

function serialize(start: string, headers: [string, string][], body = ''): Buffer {
  const lines = [start, ...headers.filter(([n]) => n.toLowerCase() !== 'content-length').map(([n, v]) => `${n}: ${v}`), `Content-Length: ${Buffer.byteLength(body)}`];
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n' + body);
}

export function buildSdp(ip: string, port: number): string {
  const id = Date.now();
  return [
    'v=0', `o=localphone ${id} ${id} IN IP4 ${ip}`, 's=LocalPhone', `c=IN IP4 ${ip}`, 't=0 0',
    `m=audio ${port} RTP/AVP 0 101`, 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-15', 'a=ptime:20', 'a=sendrecv', '',
  ].join('\r\n');
}

export function parseSdp(sdp: string): { host: string; port: number; pcmu: boolean } | null {
  const c = /^c=IN IP4 (\S+)/m.exec(sdp);
  const m = /^m=audio (\d+) RTP\/S?AVP ([\d ]+)/m.exec(sdp);
  if (!c || !m) return null;
  return { host: c[1]!, port: Number(m[1]), pcmu: m[2]!.split(' ').includes('0') };
}

export interface SipConfig {
  bindHost: string;
  port: number;
  /** IP that FreeSWITCH can reach the bot on (used in Via/Contact/SDP). */
  publicHost: string;
  /** FreeSWITCH address for outgoing calls. */
  proxyHost: string;
  proxyPort: number;
}

interface Dialog {
  callId: string;
  localTag: string;
  remoteTag?: string;
  localUri: string;   // our From/To header value (without tag)
  remoteUri: string;
  remoteTarget: string; // request-URI for in-dialog requests
  dest: { host: string; port: number };
  cseq: number;
}

/** A connected (or connecting) call. Emits 'ringing', 'answered', 'ended' (reason). */
export class SipCall extends EventEmitter {
  ua: SipUA;
  dialog: Dialog;
  rtp: RtpSession;
  direction: 'in' | 'out';
  remoteUser: string;
  remoteName: string;
  state: 'ringing' | 'active' | 'ended' = 'ringing';
  /** INVITE we sent (to CANCEL it), or INVITE we received (to answer it). */
  invite?: SipMsg;
  inviteFrom?: RemoteInfo;
  retransmit?: ReturnType<typeof setInterval>;
  lastResponse?: Buffer;

  constructor(ua: SipUA, dialog: Dialog, rtp: RtpSession, direction: 'in' | 'out', remoteUser: string, remoteName: string) {
    super();
    this.ua = ua;
    this.dialog = dialog;
    this.rtp = rtp;
    this.direction = direction;
    this.remoteUser = remoteUser;
    this.remoteName = remoteName;
  }

  /** Hang up (BYE if connected, CANCEL/decline if still ringing). */
  hangup(reason = 'local hangup') {
    if (this.state === 'ended') return;
    if (this.state === 'active') this.ua.sendInDialog(this, 'BYE');
    else if (this.direction === 'out') this.ua.sendCancel(this);
    else this.ua.respond(this.invite!, this.inviteFrom!, 603, 'Decline', this.dialog.localTag);
    this.end(reason);
  }

  end(reason: string) {
    if (this.state === 'ended') return;
    this.state = 'ended';
    clearInterval(this.retransmit);
    this.rtp.close();
    this.ua.calls.delete(this.dialog.callId);
    this.emit('ended', reason);
  }
}

/** Incoming call waiting for a decision. */
export interface IncomingCall {
  call: SipCall;
  toUser: string;
  fromUser: string;
  fromName: string;
  accept(): void;
  reject(code?: number, reason?: string): void;
}

export class SipUA extends EventEmitter {
  cfg: SipConfig;
  sock: Socket;
  calls = new Map<string, SipCall>();

  constructor(cfg: SipConfig) {
    super();
    this.cfg = cfg;
    this.sock = createSocket('udp4');
    this.sock.on('message', (buf, rinfo) => {
      try { this.onMessage(buf.toString('utf8'), rinfo); } catch (e) { console.error('[sip] error handling message', e); }
    });
  }

  async start() {
    await new Promise<void>((res, rej) => {
      this.sock.once('error', rej);
      this.sock.bind(this.cfg.port, this.cfg.bindHost, () => res());
    });
    this.cfg.port = this.sock.address().port;
    console.log(`[sip] listening on udp ${this.cfg.bindHost}:${this.cfg.port}`);
  }

  stop() {
    for (const c of this.calls.values()) c.hangup('shutdown');
    this.sock.close();
  }

  private send(buf: Buffer, host: string, port: number) {
    this.sock.send(buf, port, host);
  }

  private via(branch: string) {
    return `SIP/2.0/UDP ${this.cfg.publicHost}:${this.cfg.port};branch=${branch};rport`;
  }

  /** Respond to a request (copies Via/From/To/Call-ID/CSeq). */
  respond(req: SipMsg, to: RemoteInfo, status: number, reason: string, localTag?: string, body = '', extra: [string, string][] = []) {
    let toHdr = hdr(req, 'to') ?? '';
    if (localTag && !tagOf(toHdr) && status > 100) toHdr += `;tag=${localTag}`;
    const headers: [string, string][] = [
      ...hdrAll(req, 'via').map((v) => ['Via', v] as [string, string]),
      ['From', hdr(req, 'from') ?? ''], ['To', toHdr], ['Call-ID', hdr(req, 'call-id') ?? ''], ['CSeq', hdr(req, 'cseq') ?? ''],
      ['User-Agent', 'LocalPhone-Bridge/0.1'], ...extra,
    ];
    if (body) headers.push(['Content-Type', 'application/sdp']);
    const buf = serialize(`SIP/2.0 ${status} ${reason}`, headers, body);
    // rport: answer to the actual source address.
    this.send(buf, to.address, to.port);
    return buf;
  }

  private contact(user: string) {
    return `<sip:${user}@${this.cfg.publicHost}:${this.cfg.port}>`;
  }

  sendInDialog(call: SipCall, method: 'BYE' | 'ACK', cseqOverride?: number, sdp = '') {
    const d = call.dialog;
    const cseq = cseqOverride ?? ++d.cseq;
    const fromHdr = call.direction === 'out' ? `${d.localUri};tag=${d.localTag}` : `${d.localUri};tag=${d.localTag}`;
    const toHdr = d.remoteTag ? `${d.remoteUri};tag=${d.remoteTag}` : d.remoteUri;
    const headers: [string, string][] = [
      ['Via', this.via('z9hG4bK' + rand())], ['Max-Forwards', '70'], ['From', fromHdr], ['To', toHdr],
      ['Call-ID', d.callId], ['CSeq', `${cseq} ${method}`], ['User-Agent', 'LocalPhone-Bridge/0.1'],
    ];
    if (sdp) headers.push(['Content-Type', 'application/sdp']);
    this.send(serialize(`${method} ${d.remoteTarget} SIP/2.0`, headers, sdp), d.dest.host, d.dest.port);
  }

  sendCancel(call: SipCall) {
    const inv = call.invite;
    if (!inv) return;
    const headers: [string, string][] = [
      ['Via', hdrAll(inv, 'via')[0]!], ['Max-Forwards', '70'], ['From', hdr(inv, 'from')!], ['To', hdr(inv, 'to')!],
      ['Call-ID', hdr(inv, 'call-id')!], ['CSeq', `${cseqNum(inv)} CANCEL`],
    ];
    this.send(serialize(`CANCEL ${inv.uri} SIP/2.0`, headers), call.dialog.dest.host, call.dialog.dest.port);
  }

  /** Place a call to FreeSWITCH. Resolves when answered; rejects with the SIP status if it fails. */
  async call(fromUser: string, toUser: string, displayName: string, onCall?: (c: SipCall) => void): Promise<SipCall> {
    const rtp = new RtpSession();
    const rtpPort = await rtp.bind(this.cfg.bindHost);
    const callId = `${rand(12)}@${this.cfg.publicHost}`;
    const localTag = rand(6);
    const branch = 'z9hG4bK' + rand();
    const { proxyHost, proxyPort, publicHost } = this.cfg;
    const target = `sip:${toUser}@${proxyHost}:${proxyPort}`;
    const localUri = `"${displayName.replace(/"/g, '')}" <sip:${fromUser}@${publicHost}>`;
    const remoteUri = `<sip:${toUser}@${proxyHost}>`;
    const dialog: Dialog = { callId, localTag, localUri, remoteUri, remoteTarget: target, dest: { host: proxyHost, port: proxyPort }, cseq: 1 };
    const call = new SipCall(this, dialog, rtp, 'out', toUser, '');
    const sdp = buildSdp(publicHost, rtpPort);
    const headers: [string, string][] = [
      ['Via', this.via(branch)], ['Max-Forwards', '70'], ['From', `${localUri};tag=${localTag}`], ['To', remoteUri],
      ['Call-ID', callId], ['CSeq', '1 INVITE'], ['Contact', this.contact(fromUser)], ['User-Agent', 'LocalPhone-Bridge/0.1'],
      ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS'], ['Content-Type', 'application/sdp'],
    ];
    const buf = serialize(`INVITE ${target} SIP/2.0`, headers, sdp);
    call.invite = parseSip(buf.toString())!;
    this.calls.set(callId, call);
    onCall?.(call);

    let tries = 0;
    let gotResponse = false;
    this.send(buf, proxyHost, proxyPort);
    call.retransmit = setInterval(() => {
      if (gotResponse || ++tries > 6) {
        clearInterval(call.retransmit);
        if (!gotResponse) call.end('no response from server');
        return;
      }
      this.send(buf, proxyHost, proxyPort);
    }, 500);

    return new Promise((resolve, reject) => {
      call.once('response-any', () => { gotResponse = true; });
      call.once('answered', () => resolve(call));
      call.once('ended', (r) => reject(new Error(r)));
    });
  }

  private onMessage(text: string, rinfo: RemoteInfo) {
    if (text.trim() === '') return; // keep-alive
    const m = parseSip(text);
    if (!m) return;
    const callId = hdr(m, 'call-id') ?? '';
    const call = this.calls.get(callId);

    if (m.status !== undefined) return this.onResponse(m, call);

    switch (m.method) {
      case 'OPTIONS':
        this.respond(m, rinfo, 200, 'OK', rand(6), '', [['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS']]);
        return;
      case 'INVITE':
        if (call) {
          // Retransmission of the initial INVITE, or a re-INVITE (hold/unhold/codec change).
          if (!tagOf(hdr(m, 'to'))) { if (call.lastResponse) this.send(call.lastResponse, rinfo.address, rinfo.port); return; }
          const sdp = parseSdp(m.body);
          if (sdp) call.rtp.remote = { host: sdp.host, port: sdp.port };
          this.respond(m, rinfo, 200, 'OK', call.dialog.localTag, buildSdp(this.cfg.publicHost, call.rtp.port), [['Contact', this.contact(call.remoteUser)]]);
          return;
        }
        void this.onInvite(m, rinfo);
        return;
      case 'ACK':
        if (call) clearInterval(call.retransmit);
        return;
      case 'CANCEL':
        this.respond(m, rinfo, 200, 'OK');
        if (call && call.state === 'ringing' && call.invite) {
          this.respond(call.invite, call.inviteFrom!, 487, 'Request Terminated', call.dialog.localTag);
          call.end('caller cancelled');
        }
        return;
      case 'BYE':
        this.respond(m, rinfo, call ? 200 : 481, call ? 'OK' : 'Call Does Not Exist');
        call?.end('remote hangup');
        return;
      default:
        this.respond(m, rinfo, 200, 'OK');
    }
  }

  private async onInvite(m: SipMsg, rinfo: RemoteInfo) {
    const sdp = parseSdp(m.body);
    if (!sdp || !sdp.pcmu) {
      this.respond(m, rinfo, 488, 'Not Acceptable Here', rand(6));
      return;
    }
    const rtp = new RtpSession();
    const rtpPort = await rtp.bind(this.cfg.bindHost);
    rtp.remote = { host: sdp.host, port: sdp.port };
    const localTag = rand(6);
    const from = hdr(m, 'from') ?? '';
    const to = hdr(m, 'to') ?? '';
    const dialog: Dialog = {
      callId: hdr(m, 'call-id')!, localTag, remoteTag: tagOf(from),
      localUri: to.replace(/;\s*tag=[^;]*/i, ''), remoteUri: from.replace(/;\s*tag=[^;]*/i, ''),
      remoteTarget: uriOf(hdr(m, 'contact') ?? from), dest: { host: rinfo.address, port: rinfo.port }, cseq: 1,
    };
    const call = new SipCall(this, dialog, rtp, 'in', userOf(from), displayOf(from));
    call.invite = m;
    call.inviteFrom = rinfo;
    this.calls.set(dialog.callId, call);
    call.lastResponse = this.respond(m, rinfo, 100, 'Trying');

    const toUser = userOf(m.uri ?? '') || userOf(to);
    const incoming: IncomingCall = {
      call, toUser, fromUser: call.remoteUser, fromName: call.remoteName,
      accept: () => {
        if (call.state !== 'ringing') return;
        const ok = this.respond(m, rinfo, 200, 'OK', localTag, buildSdp(this.cfg.publicHost, rtpPort), [['Contact', this.contact(toUser)]]);
        call.lastResponse = ok;
        call.state = 'active';
        rtp.start();
        let n = 0;
        call.retransmit = setInterval(() => { if (++n > 10) clearInterval(call.retransmit); else this.send(ok, rinfo.address, rinfo.port); }, 500);
        call.emit('answered');
      },
      reject: (code = 486, reason = 'Busy Here') => {
        if (call.state !== 'ringing') return;
        call.lastResponse = this.respond(m, rinfo, code, reason, localTag);
        call.end(`rejected ${code}`);
      },
    };
    call.lastResponse = this.respond(m, rinfo, 180, 'Ringing', localTag);
    if (this.listenerCount('invite') === 0) incoming.reject(480, 'Temporarily Unavailable');
    else this.emit('invite', incoming);
  }

  private onResponse(m: SipMsg, call?: SipCall) {
    if (!call) return;
    const method = (hdr(m, 'cseq') ?? '').split(/\s+/)[1];
    if (method !== 'INVITE') return; // BYE/CANCEL responses: nothing to do
    call.emit('response-any');
    const status = m.status!;
    const sdp = parseSdp(m.body);
    if (status < 200) {
      if (sdp) { call.rtp.remote = { host: sdp.host, port: sdp.port }; call.rtp.start(); } // early media (ringback)
      if (status === 180 || status === 183) call.emit('ringing');
      return;
    }
    // ACK every final response (2xx: new transaction; others: same branch).
    call.dialog.remoteTag = tagOf(hdr(m, 'to'));
    if (status < 300) {
      const contact = hdr(m, 'contact');
      if (contact) call.dialog.remoteTarget = uriOf(contact);
      this.sendInDialog(call, 'ACK', 1);
      if (call.state === 'active') return; // retransmitted 200
      if (sdp) call.rtp.remote = { host: sdp.host, port: sdp.port };
      call.state = 'active';
      call.rtp.start();
      call.emit('answered');
      return;
    }
    const inv = call.invite!;
    this.send(serialize(`ACK ${inv.uri} SIP/2.0`, [
      ['Via', hdrAll(inv, 'via')[0]!], ['Max-Forwards', '70'], ['From', hdr(inv, 'from')!], ['To', hdr(m, 'to')!],
      ['Call-ID', call.dialog.callId], ['CSeq', `${cseqNum(inv)} ACK`],
    ]), call.dialog.dest.host, call.dialog.dest.port);
    call.end(`${status} ${m.reason ?? ''}`.trim());
  }
}
