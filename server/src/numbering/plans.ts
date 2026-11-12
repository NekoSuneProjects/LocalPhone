// Numbering plans. Every range here is an officially reserved FICTIONAL range,
// so no LocalPhone number can ever belong to a real person.
//   US/Canada (+1): NXX-555-0100..0199 (reserved for fiction in every area code)
//   UK (+44): Ofcom drama ranges (07700 900xxx, 020 7946 0xxx, 0113 496 0xxx, ...)

export type ShortCodeAction = 'support' | 'echo' | 'voicemail';

export interface NumberRange {
  id: string;
  /** National significant number (no trunk 0) prefix. */
  prefix: string;
  /** Digits that follow the prefix (we generate these). */
  freeDigits: number;
  /** Suffix values kept for the system (support, echo, future use). */
  reservedSuffixes: number[];
  /** Pretty international display for a full national number. */
  format: (nsn: string) => string;
}

export interface NumberingPlan {
  country: string;        // ISO code, e.g. 'US'
  name: string;
  countryCode: string;    // E.164 code without '+', e.g. '1'
  trunkPrefix: string;    // '' for +1, '0' for UK
  ranges: NumberRange[];
  supportNsn: string;     // hard-coded support line
  echoNsn: string;        // echo test line
  shortCodes: Record<string, ShortCodeAction>;
  /** Extra emergency/helpline codes for this country (merged with the global list). */
  emergency: string[];
  /** Any number starting with these and of the given length is blocked (e.g. UK 116xxx). */
  emergencyPrefixes: { prefix: string; length: number }[];
}

const SYSTEM_SUFFIXES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

export function isValidUsAreaCode(ac: string): boolean {
  // NXX where N=2-9, and not an N11 service code
  return /^[2-9]\d\d$/.test(ac) && ac.slice(1) !== '11';
}

const usFormat = (n: string) => `+1 (${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`;

/** One +1 area code's fictional block: (AC) 555-0100..0199. */
export function usRange(ac: string): NumberRange {
  if (!isValidUsAreaCode(ac)) throw new Error(`Invalid +1 area code: ${ac}`);
  return { id: `US-${ac}`, prefix: `${ac}55501`, freeDigits: 2, reservedSuffixes: SYSTEM_SUFFIXES, format: usFormat };
}

export const FLAGS: Record<string, string> = { US: '🇺🇸', GB: '🇬🇧' };

export function buildUsPlan(areaCodes: string[]): NumberingPlan {
  const codes = areaCodes.map((a) => a.trim()).filter(Boolean);
  if (codes.length === 0) throw new Error('US plan needs at least one area code');
  for (const ac of codes) {
    if (!isValidUsAreaCode(ac)) throw new Error(`Invalid +1 area code: ${ac}`);
  }
  return {
    country: 'US',
    name: 'United States / Canada',
    countryCode: '1',
    trunkPrefix: '',
    ranges: codes.map(usRange),
    supportNsn: `${codes[0]}5550100`,
    echoNsn: `${codes[0]}5550101`,
    shortCodes: { '611': 'support', '0': 'support', '*86': 'voicemail' },
    emergency: ['911', '933', '988', '211', '311', '411', '511', '711', '811'], // all N11 except 611
    emergencyPrefixes: [],
  };
}

export function buildGbPlan(): NumberingPlan {
  const spaced = (a: number, b?: number) => (n: string) =>
    b === undefined
      ? `+44 ${n.slice(0, a)} ${n.slice(a)}`
      : `+44 ${n.slice(0, a)} ${n.slice(a, b)} ${n.slice(b)}`;
  const r = (id: string, prefix: string, format: (n: string) => string): NumberRange => ({
    id, prefix, freeDigits: 3, reservedSuffixes: SYSTEM_SUFFIXES, format,
  });
  return {
    country: 'GB',
    name: 'United Kingdom',
    countryCode: '44',
    trunkPrefix: '0',
    ranges: [
      r('GB-mobile', '7700900', spaced(4)),          // +44 7700 900xxx
      r('GB-london', '2079460', spaced(2, 6)),       // +44 20 7946 0xxx
      r('GB-leeds', '1134960', spaced(3, 6)),        // +44 113 496 0xxx
      r('GB-manchester', '1614960', spaced(3, 6)),   // +44 161 496 0xxx
      r('GB-drama', '1632960', spaced(4)),           // +44 1632 960xxx
    ],
    supportNsn: '7700900000',
    echoNsn: '7700900001',
    shortCodes: { '150': 'support', '0': 'support', '1571': 'voicemail' },
    emergency: ['999', '112', '111', '101', '105'],
    emergencyPrefixes: [{ prefix: '116', length: 6 }], // 116xxx helplines
  };
}

export interface PlanConfig {
  countries: string[];
  usAreaCodes: string[];
}

export function buildPlans(cfg: PlanConfig): Map<string, NumberingPlan> {
  const plans = new Map<string, NumberingPlan>();
  for (const c of cfg.countries.map((x) => x.trim().toUpperCase()).filter(Boolean)) {
    if (c === 'US') plans.set(c, buildUsPlan(cfg.usAreaCodes));
    else if (c === 'GB') plans.set(c, buildGbPlan());
    else throw new Error(`No fictional numbering plan for ${c} yet (only enable countries with an official fiction range)`);
  }
  if (plans.size === 0) throw new Error('At least one country must be enabled');
  return plans;
}
