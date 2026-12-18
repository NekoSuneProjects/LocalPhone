// Parsing, dial resolution and number generation.
import { randomInt } from 'node:crypto';
import { CONFERENCE, SHORT_CODES } from './plans.ts';
import type { NumberingPlan, NumberRange, ShortCodeAction } from './plans.ts';
import { buildEmergencyChecker, EMERGENCY_WARNING } from './emergency.ts';
import type { EmergencyChecker } from './emergency.ts';

export type DialResult =
  | { kind: 'emergency'; code: string; message: string }
  | { kind: 'support' | 'echo'; e164: string; display: string }
  | { kind: 'voicemail'; display: string } // everyone's own mailbox: there is no number behind it
  | { kind: 'conference'; e164: string; display: string } // e164 = what to dial, e.g. *3100
  | { kind: 'internal'; e164: string; display: string; country: string }
  | { kind: 'invalid'; reason: 'empty' | 'not_in_network' | 'extra_zero' };

export class Numbering {
  readonly plans: Map<string, NumberingPlan>;
  readonly defaultCountry: string;
  readonly emergency: EmergencyChecker;

  constructor(plans: Map<string, NumberingPlan>, defaultCountry: string) {
    if (!plans.has(defaultCountry)) throw new Error(`Default country ${defaultCountry} is not enabled`);
    this.plans = plans;
    this.defaultCountry = defaultCountry;
    this.emergency = buildEmergencyChecker(plans.values());
    for (const p of plans.values()) {
      for (const sc of [...Object.keys(SHORT_CODES), ...Object.keys(p.shortCodes)]) {
        if (this.emergency.check(sc).blocked) throw new Error(`Short code ${sc} collides with an emergency code`);
      }
    }
  }

  plan(country?: string): NumberingPlan {
    return this.plans.get((country ?? this.defaultCountry).toUpperCase()) ?? this.plans.get(this.defaultCountry)!;
  }

  /** Find which plan + range a full E.164 number (with '+') belongs to. Null = not ours. */
  locate(e164: string): { plan: NumberingPlan; range: NumberRange; nsn: string } | null {
    if (!/^\+\d{6,15}$/.test(e164)) return null;
    const d = e164.slice(1);
    for (const plan of this.plans.values()) {
      if (!d.startsWith(plan.countryCode)) continue;
      const nsn = d.slice(plan.countryCode.length);
      const range = plan.ranges.find((r) => nsn.length === r.prefix.length + r.freeDigits && nsn.startsWith(r.prefix));
      if (range) return { plan, range, nsn };
    }
    return null;
  }

  /** Add a range at runtime (e.g. a new +1 area code when the pool is nearly full). */
  addRange(country: string, range: NumberRange): boolean {
    const plan = this.plans.get(country);
    if (!plan || plan.ranges.some((r) => r.id === range.id)) return false;
    plan.ranges.push(range);
    return true;
  }

  /** Local (national) display, e.g. 07700 900123 or (202) 555-0142. */
  displayLocal(e164: string): string {
    const loc = this.locate(e164);
    if (!loc) return e164;
    const intl = loc.range.format(loc.nsn);
    return loc.plan.trunkPrefix
      ? loc.plan.trunkPrefix + intl.replace(`+${loc.plan.countryCode} `, '')
      : intl.replace(`+${loc.plan.countryCode} `, '');
  }

  display(e164: string): string {
    const loc = this.locate(e164);
    return loc ? loc.range.format(loc.nsn) : e164;
  }

  isSystem(e164: string): boolean {
    const loc = this.locate(e164);
    if (!loc) return false;
    const suffix = Number(loc.nsn.slice(loc.range.prefix.length));
    return loc.range.reservedSuffixes.includes(suffix) || loc.nsn === loc.plan.supportNsn || loc.nsn === loc.plan.echoNsn;
  }

  /** Turn what the user typed into a full E.164 number (may still be outside our network). */
  toE164(raw: string, homeCountry?: string): string | null {
    const home = this.plan(homeCountry);
    const t = raw.trim();
    const d = t.replace(/\D/g, '');
    if (!d) return null;
    if (t.startsWith('+')) return '+' + d;
    if (d.startsWith('00')) return '+' + d.slice(2);
    if (d.startsWith('011')) return '+' + d.slice(3);
    if (home.trunkPrefix && d.startsWith(home.trunkPrefix)) return '+' + home.countryCode + d.slice(home.trunkPrefix.length);
    if (home.countryCode === '1') {
      if (d.length === 10) return '+1' + d;
      if (d.length === 11 && d.startsWith('1')) return '+' + d;
    }
    return '+' + home.countryCode + d;
  }

  /** The single place that decides what a dialed number does. App, bots and FreeSWITCH all use this. */
  resolveDial(raw: string, homeCountry?: string): DialResult {
    const t = raw.trim().replace(/[\s\-().]/g, '');
    if (!t) return { kind: 'invalid', reason: 'empty' };

    // 1. Emergency ALWAYS first, in every format.
    const em = this.emergency.check(t);
    if (em.blocked) return { kind: 'emergency', code: em.code!, message: EMERGENCY_WARNING };

    // 2. Service numbers (support / voicemail / echo test) and conference rooms.
    const home = this.plan(homeCountry);
    const code = t.replace(/#$/, '');
    const room = CONFERENCE.exec(code)?.[1];
    if (room) return { kind: 'conference', e164: code, display: `Conference room ${room}` };
    const sc = home.shortCodes[code] ?? SHORT_CODES[code];
    if (sc === 'voicemail') return { kind: sc, display: 'Voicemail' };
    if (sc) {
      const e164 = '+' + home.countryCode + (sc === 'echo' ? home.echoNsn : home.supportNsn);
      return { kind: sc, e164, display: this.display(e164) };
    }

    // 3. Full numbers - must be inside one of our fictional ranges.
    let e164 = this.toE164(t, homeCountry);
    let loc = e164 ? this.locate(e164) : null;
    // Phones dial full numbers without the +, e.g. 447700900123. That is not a local number of the caller's country.
    if (!loc && /^\d+$/.test(t)) {
      const full = this.locate('+' + t);
      if (full) { e164 = '+' + t; loc = full; }
    }
    if (/^(\+|00|011)440/.test(t)) return { kind: 'invalid', reason: 'extra_zero' }; // +44 07700...: the 0 must go
    if (!e164 || !loc) return { kind: 'invalid', reason: 'not_in_network' };
    if (loc.nsn === loc.plan.supportNsn) return { kind: 'support', e164, display: this.display(e164) };
    if (loc.nsn === loc.plan.echoNsn) return { kind: 'echo', e164, display: this.display(e164) };
    return { kind: 'internal', e164, display: this.display(e164), country: loc.plan.country };
  }

  /** Every number users may ever get in a country (optionally one range / area code). */
  assignable(country?: string, rangeFilter?: string): string[] {
    const plan = this.plan(country);
    const out: string[] = [];
    for (const r of plan.ranges) {
      if (rangeFilter && r.id !== rangeFilter && !r.id.endsWith('-' + rangeFilter)) continue;
      const max = 10 ** r.freeDigits;
      for (let s = 0; s < max; s++) {
        if (r.reservedSuffixes.includes(s)) continue;
        const nsn = r.prefix + String(s).padStart(r.freeDigits, '0');
        if (nsn === plan.supportNsn || nsn === plan.echoNsn) continue;
        if (this.emergency.looksLikeEmergency(nsn)) continue;
        out.push('+' + plan.countryCode + nsn);
      }
    }
    return out;
  }

  /** Pick up to `count` random free numbers. */
  suggest(isTaken: (e164: string) => boolean, count: number, country?: string, rangeFilter?: string): string[] {
    const free = this.assignable(country, rangeFilter).filter((n) => !isTaken(n));
    for (let i = free.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [free[i], free[j]] = [free[j], free[i]];
    }
    return free.slice(0, count);
  }

  /** Pool usage per range, so admins know when to add a new area code. */
  usage(isTaken: (e164: string) => boolean, country?: string) {
    const plan = this.plan(country);
    return plan.ranges.map((r) => {
      const all = this.assignable(plan.country, r.id);
      const used = all.filter(isTaken).length;
      return { range: r.id, total: all.length, used, full: all.length ? used / all.length : 1 };
    });
  }
}
