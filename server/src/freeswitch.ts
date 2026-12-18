// FreeSWITCH integration via mod_xml_curl: FreeSWITCH asks us for the dialplan (where does this
// call go?) and the directory (SIP login for a number). All routing rules stay in Numbering.resolveDial.
import { CONFERENCE } from './numbering/plans.ts';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { WARNING_LABEL } from './fraud.ts';
import type { Numbering } from './numbering/numbers.ts';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const NOT_FOUND_XML = `<?xml version="1.0" encoding="UTF-8"?>
<document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>`;

/** SIP username for a number = E.164 digits without '+'. */
export const sipUser = (e164: string) => e164.replace(/^\+/, '');
export const e164FromSip = (u: string) => (/^\d{6,15}$/.test(u) ? '+' + u : null);

export function a1Hash(user: string, realm: string, password: string) {
  return createHash('md5').update(`${user}:${realm}:${password}`).digest('hex');
}

export const newSipSalt = () => randomBytes(12).toString('base64url');

/** Derived, not stored: every device of a number gets the same login, and a new salt logs them all out. */
export function sipPassword(secret: string, e164: string, salt: string) {
  return createHmac('sha256', secret).update(`sip:${e164}:${salt}`).digest('base64url').slice(0, 24);
}

/** Ringback tone per country (FreeSWITCH tone-stream syntax). */
const RINGBACK: Record<string, string> = {
  US: '%(2000,4000,440,480)',
  GB: '%(400,200,400,450);%(400,2000,400,450)',
};

type Action = [app: string, data?: string];

/** `pre` = a condition FreeSWITCH evaluates itself, with actions that run first when it matches. */
function extension(name: string, actions: Action[], vars: Record<string, string> = {}, pre?: { field: string; expression: string; actions: Action[] }) {
  const set = Object.entries(vars).map(([k, v]) => `<action application="set" data="${esc(`${k}=${v}`)}"/>`).join('');
  const xml = (list: Action[]) => list.map(([a, d]) => `<action application="${esc(a)}"${d !== undefined ? ` data="${esc(d)}"` : ''}/>`).join('');
  const acts = xml(actions);
  const first = pre ? `<condition field="${esc(pre.field)}" expression="${esc(pre.expression)}" break="never">${set}${xml(pre.actions)}</condition>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<document type="freeswitch/xml"><section name="dialplan"><context name="localphone">
<extension name="${esc(name)}">${first}<condition field="destination_number" expression="^.*$">${set}${acts}</condition></extension>
</context></section></document>`;
}

export interface CalleeSettings { dnd: boolean; allowFavorites: boolean; forwardTo: string | null; ringSeconds: number; record: boolean }

export interface DialplanDeps {
  numbering: Numbering;
  /** Is this number owned by someone (or a system line)? */
  inService: (e164: string) => boolean;
  /** IPs whose SIP From header is trusted (the Discord bot). */
  trustedIps: string[];
  /** host:port of the Discord bot's SIP phone if this number should also ring in Discord. */
  botTarget: (e164: string) => string | null;
  /** Has the callee blocked this caller? */
  isBlocked: (callee: string, caller: string) => boolean;
  logBlocked: (code: string) => void;
  /** Returns the call log id, so the outcome can be filled in when the call ends. */
  logCall: (from: string, to: string, result: string) => number;
  /** Custom voicemail greeting (file path FreeSWITCH can read), if the user set one. */
  greetingOf?: (e164: string) => string | null;
  /** Number behind a staff extension (support menu). */
  extensionTarget?: (ext: string) => string | null;
  /** Number of staff/devices to ring for support; empty = straight to support voicemail. */
  supportTargets: () => string[];
  /** Callee's DND / forwarding / ring time / recording settings (null = defaults). */
  settingsOf?: (e164: string) => CalleeSettings | null;
  isFavorite?: (callee: string, caller: string) => boolean;
  /** Staff flagged this number: scam | abuse. */
  warningOf?: (e164: string) => string | null;
  /** Is the owner of this number in a call with someone else right now? */
  inCall?: (callee: string, caller: string | null) => boolean;
  /** "server:<guildId>:<channelId>" if this number is a Discord server line. */
  serverLine?: (e164: string) => string | null;
  /** Called when a user's devices are about to ring (push wake-up). */
  onRing?: (callee: string, caller: string | null, uuid: string) => void;
  /** Does the owner have a phone we can wake with a push? */
  canWake?: (e164: string) => boolean;
  /** True when this call is being re-routed because the user tapped Answer on a woken phone. */
  pickedUp?: (uuid: string) => boolean;
}

const SIT = 'tone_stream://%(274,0,913.8);%(274,0,1370.6);%(380,0,1776.7)';
/** The Discord bot speaks G.711 audio only: don't offer it video. */
const botLeg = (e164: string, bot: string) => `[absolute_codec_string=PCMU]sofia/lp-bot/sip:${sipUser(e164)}@${bot}`;
const vm = (e164: string): Action => ['voicemail', `default \${domain_name} ${sipUser(e164)}`];

export function dialplanXml(params: URLSearchParams, deps: DialplanDeps): string {
  const dest = params.get('Caller-Destination-Number') ?? params.get('destination_number') ?? '';
  // Who is calling? Only trust: the authenticated SIP user, or the From user when the call comes from the trusted bot IP
  // through the bot's own SIP profile. (App calls come through the HTTPS proxy on this machine, so the IP alone proves nothing.)
  // (A logged-in device could put anything in From, so never trust From alone.)
  const authUser = params.get('variable_sip_auth_username') ?? '';
  const fromUser = params.get('variable_sip_from_user') ?? '';
  const netIp = params.get('variable_sofia_profile_name') === 'lp-bot' ? params.get('variable_sip_network_ip') ?? '' : '';
  const callerSip = authUser || (deps.trustedIps.includes(netIp) ? fromUser : '') || params.get('variable_lp_from')?.replace(/^\+/, '') || '';
  const caller = e164FromSip(callerSip);
  const home = caller ? deps.numbering.locate(caller)?.plan.country : undefined;
  const r = deps.numbering.resolveDial(dest, home);
  /** Custom greeting first (then skip the stock one), then record. */
  const toVoicemail = (e164: string): Action[] => {
    const g = deps.greetingOf?.(e164);
    return g ? [['set', 'skip_greeting=true'], ['sleep', '300'], ['playback', g], vm(e164)] : [vm(e164)];
  };
  const country = r.kind === 'internal' ? r.country : home ?? deps.numbering.defaultCountry;
  const ringback = RINGBACK[country] ?? RINGBACK.US!;
  const from = caller ?? callerSip;

  // Emergency numbers ALWAYS first.
  if (r.kind === 'emergency') {
    deps.logBlocked(r.code);
    deps.logCall(from, dest, 'blocked');
    return extension('lp-emergency-blocked', [
      ['answer'], ['sleep', '500'],
      ['speak', `flite|kal|${r.message} Hang up and dial from a real phone now.`],
      ['playback', 'tone_stream://%(500,500,480,620);loops=3'],
      ['hangup', 'CALL_REJECTED'],
    ]);
  }

  // Conference rooms: *3 + room number (e.g. *3100). Internal only, like everything else.
  const conf = CONFERENCE.exec(dest);
  if (conf) {
    deps.logCall(from, `conf:${conf[1]}`, 'conference');
    return extension('lp-conference', [['answer'], ['speak', `flite|kal|Joining LocalPhone conference room ${conf[1]!.split('').join(' ')}.`], ['conference', `lp-${conf[1]}@default`]]);
  }

  // Support phone menu choices (we transfer here after "press 1, 2 or 3").
  const ivr = /^lp-support-(\d{0,4})$/.exec(dest); // nothing chosen: connect to staff
  if (ivr) {
    const supportE164 = `+${deps.numbering.plan(country).countryCode}${deps.numbering.plan(country).supportNsn}`;
    const targets = deps.supportTargets().map((t) => `user/${sipUser(t)}@\${domain_name}`).join(',');
    if (ivr[1]!.length > 1) {
      const target = deps.extensionTarget?.(ivr[1]!);
      return target
        ? extension('lp-support-ext', [['transfer', `${sipUser(target)} XML localphone`]])
        : extension('lp-support-noext', [['speak', 'flite|kal|That extension does not exist.'], ['transfer', '0 XML localphone']]);
    }
    if (ivr[1] === '2') {
      return extension('lp-support-abuse', [['speak', 'flite|kal|To report abuse, leave a message with the number and what happened. You can also block the number in the app.'], vm(supportE164)]);
    }
    if (ivr[1] === '3' || !targets) return extension('lp-support-vm', [vm(supportE164)]);
    return extension('lp-support-staff', [['speak', 'flite|kal|Connecting you to support staff. Please hold.'], ['bridge', targets], vm(supportE164)],
      { ringback, transfer_ringback: 'local_stream://moh', call_timeout: '45', continue_on_fail: 'true', hangup_after_bridge: 'true' });
  }

  switch (r.kind) {
    case 'echo':
      return extension('lp-echo', [['answer'], ['speak', 'flite|kal|LocalPhone echo test. Speak and you will hear yourself.'], ['echo']]);
    case 'voicemail':
      if (!caller) return extension('lp-vm-anon', [['hangup', 'CALL_REJECTED']]);
      // The phone already logged in as this number: don't ask for the voicemail PIN as well.
      return extension('lp-vm-check', [['answer'], ['set', 'voicemail_authorized=true'], ['voicemail', `check default \${domain_name} ${sipUser(caller)}`]]);
    case 'support':
      deps.logCall(from, r.e164, 'support');
      return extension('lp-support', [
        ['answer'],
        // The menu is spoken by the step that listens for keys. (A separate "speak" throws away every key pressed while it talks.)
        ['play_and_get_digits', "1 4 3 6000 # 'say:You have reached LocalPhone Support. For account help, press 1. To report abuse, press 2. To leave a message, press 3. Or enter an extension.' "
          + "'say:Sorry, that is not one of the choices.' lp_choice ^([123]|[4-9][0-9]{1,3})$ 1500"],
        ['transfer', 'lp-support-${lp_choice} XML localphone'],
      ], { tts_engine: 'flite', tts_voice: 'kal' });
    case 'internal': {
      if (!deps.inService(r.e164)) {
        deps.logCall(from, r.e164, 'not_in_service');
        return extension('lp-not-in-service', [
          ['answer'], ['playback', SIT],
          ['speak', 'flite|kal|The number you dialed is not in service on LocalPhone.'],
          ['hangup', 'UNALLOCATED_NUMBER'],
        ]);
      }
      if (caller && deps.isBlocked(r.e164, caller)) {
        deps.logCall(from, r.e164, 'blocked_by_user');
        return extension('lp-blocked-by-user', [['respond', '603 Decline']]);
      }
      const vars: Record<string, string> = {
        ringback, transfer_ringback: ringback, continue_on_fail: 'true', hangup_after_bridge: 'true',
        effective_caller_id_number: caller ?? 'unknown', effective_caller_id_name: (caller && deps.warningOf?.(caller) ? `${WARNING_LABEL[deps.warningOf(caller)!]} ` : '') + (params.get('Caller-Caller-ID-Name') ?? ''),
        lp_to: r.e164, lp_from: caller ?? '', // read back on CHANNEL_HANGUP_COMPLETE for missed-call alerts
      };
      const st = deps.settingsOf?.(r.e164) ?? null;
      vars.call_timeout = String(st?.ringSeconds ?? 25);

      // Discord server line: ring only the bot (it auto-answers into the lobby voice channel).
      const line = deps.serverLine?.(r.e164);
      const bot = deps.botTarget(r.e164);
      if (line) {
        vars.lp_log_id = String(deps.logCall(from, r.e164, 'server_line'));
        return extension('lp-server-line', bot ? [['bridge', botLeg(r.e164, bot)], ...toVoicemail(r.e164)] : [['answer'], ...toVoicemail(r.e164)], vars);
      }

      // Do Not Disturb (favorites may still ring) -> straight to voicemail.
      const favorite = !!caller && !!deps.isFavorite?.(r.e164, caller);
      if (st?.dnd && !(st.allowFavorites && favorite)) {
        vars.lp_log_id = String(deps.logCall(from, r.e164, 'dnd'));
        return extension('lp-dnd', [['answer'], ...toVoicemail(r.e164)], vars);
      }

      // Call forwarding (only once, to avoid loops).
      const alreadyForwarded = params.get('variable_lp_forwarded') === '1';
      if (st?.forwardTo && !alreadyForwarded) {
        if (st.forwardTo === 'voicemail') {
          deps.logCall(from, r.e164, 'forward_voicemail');
          return extension('lp-fwd-vm', [['answer'], ...toVoicemail(r.e164)], vars);
        }
        if (st.forwardTo.startsWith('+') && deps.numbering.locate(st.forwardTo)) {
          deps.logCall(from, r.e164, `forward:${st.forwardTo}`);
          return extension('lp-fwd', [['transfer', `${sipUser(st.forwardTo)} XML localphone`]], { ...vars, lp_forwarded: '1' });
        }
      }

      const targets: string[] = [];
      if (st?.forwardTo !== 'discord' || !bot) targets.push(`user/${sipUser(r.e164)}@\${domain_name}`);
      if (bot) targets.push(botLeg(r.e164, bot));
      const actions: Action[] = [];
      const picked = !!params.get('Unique-ID') && !!deps.pickedUp?.(params.get('Unique-ID')!);
      // Already in a call: say so. Their phone still shows the second call; if they don't take it, voicemail follows.
      const inCall = !picked && !!deps.inCall?.(r.e164, caller);
      if (inCall) actions.push(['pre_answer'], ['speak', 'flite|kal|The person you are calling is already in another call. Please wait, or leave a message after the tone.']);
      // App calls always carry a video line, so the app says in a header whether the caller pressed "Video call".
      if (params.get('variable_sip_h_X-LP-Video') === '1') actions.push(['export', 'nolocal:sip_h_X-LP-Video=1']);
      if (st?.record) {
        // Both sides are told the call is recorded.
        vars.RECORD_STEREO = 'true';
        vars.execute_on_answer = 'speak flite|kal|This call is being recorded.';
        actions.push(['record_session', `\${recordings_dir}/localphone/\${strftime(%Y-%m-%d)}/\${uuid}.wav`]);
      }
      const uuid = params.get('Unique-ID') ?? '';
      const oldLog = params.get('variable_lp_log_id');
      vars.lp_log_id = picked && oldLog ? oldLog : String(deps.logCall(from, r.e164, 'dialed'));
      if (!picked) deps.onRing?.(r.e164, caller, uuid);
      // Ring all at once (comma): the user's SIP devices + the Discord bot if their number is linked to Discord.
      // The event tells phones to stop ringing: from here on the caller talks to the voicemail.
      actions.push(['bridge', targets.join(',')], ['event', `Event-Name=CUSTOM,Event-Subclass=lp::voicemail,lp-callee=${r.e164}`], ['answer'], ...toVoicemail(r.e164));
      // Phone app closed (no SIP registration) but reachable by push: keep the caller ringing while it wakes up,
      // instead of failing straight to voicemail. Answer re-routes the call (see /api/calls/pickup).
      const wait = !bot && !picked && !inCall && deps.canWake?.(r.e164)
        ? { field: `\${sofia_contact(*/${sipUser(r.e164)}@\${domain_name})}`, expression: '^error', actions: [['ring_ready'], ['sleep', String((st?.ringSeconds ?? 25) * 1000)]] as Action[] }
        : undefined;
      return extension('lp-internal', actions, vars, wait);
    }
    default:
      deps.logCall(from, dest, 'invalid');
      return extension('lp-invalid', [
        ['answer'], ['playback', SIT],
        ['speak', 'flite|kal|That number is not in the LocalPhone network. LocalPhone cannot call outside numbers.'],
        ['hangup', 'NO_ROUTE_DESTINATION'],
      ]);
  }
}

/** Directory entry so a device can REGISTER as a number (password stored only as an a1-hash). */
export function directoryXml(domain: string, user: string, a1: string, callerName: string, vmPassword: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${esc(domain)}">
<params><param name="dial-string" value="{presence_id=\${dialed_user}@\${dialed_domain}}\${sofia_contact(*/\${dialed_user}@\${dialed_domain})}"/></params>
<user id="${esc(user)}">
<params><param name="a1-hash" value="${esc(a1)}"/><param name="vm-password" value="${esc(vmPassword)}"/><param name="vm-enabled" value="true"/></params>
<variables>
<variable name="user_context" value="localphone"/>
<variable name="effective_caller_id_number" value="${esc(user)}"/>
<variable name="effective_caller_id_name" value="${esc(callerName)}"/>
</variables>
</user></domain></section></document>`;
}
