// Emergency / helpline blocking. LocalPhone can NOT reach real emergency services,
// so these must never connect to anything - and the user must be told to use a real phone.
import type { NumberingPlan } from './plans.ts';

export const GLOBAL_EMERGENCY = [
  '911', '112', '999', '000', '111', '110', '119', '998', '997',
  '100', '101', '102', '103', '106', '108', '117', '118', '120', '122', '123', '190', '193',
  '15', '17', '18', '08', '060', '066', '1122', '933', '988',
];

export const EMERGENCY_WARNING =
  "LocalPhone can't call emergency services. Use a real phone or your mobile network to call this number.";

/** Prefixes people add in front (country codes, outside-line 9, trunk 0, international 00/011). */
const STRIP_PREFIXES = ['011', '00', '44', '61', '1', '9', '0'];

export interface EmergencyCheck { blocked: boolean; code?: string }

export function buildEmergencyChecker(plans: Iterable<NumberingPlan>) {
  const codes = new Set(GLOBAL_EMERGENCY);
  const prefixes: { prefix: string; length: number }[] = [];
  for (const p of plans) {
    p.emergency.forEach((c) => codes.add(c));
    prefixes.push(...p.emergencyPrefixes);
  }
  // Internal short codes must never be emergency codes (e.g. 611 stays allowed).
  const sorted = [...codes].sort((a, b) => b.length - a.length);

  function candidates(digits: string): Set<string> {
    const out = new Set([digits]);
    for (let pass = 0; pass < 2; pass++) {
      for (const c of [...out]) {
        for (const p of STRIP_PREFIXES) if (c.startsWith(p) && c.length > p.length) out.add(c.slice(p.length));
      }
    }
    return out;
  }

  return {
    codes: sorted,
    /** Check what the user typed (any format: '+1 911', '1-911', '*911', '911#', '9911'). */
    check(raw: string): EmergencyCheck {
      const digits = raw.replace(/\D/g, '');
      if (!digits) return { blocked: false };
      for (const c of candidates(digits)) {
        if (codes.has(c)) return { blocked: true, code: c };
        for (const p of prefixes) if (c.length === p.length && c.startsWith(p.prefix)) return { blocked: true, code: c };
      }
      return { blocked: false };
    },
    /** True if a generated number "looks like" an emergency code in its last 4 digits. */
    looksLikeEmergency(nsn: string): boolean {
      const tail = nsn.slice(-4);
      return sorted.some((c) => c.length >= 3 && tail.includes(c));
    },
  };
}

export type EmergencyChecker = ReturnType<typeof buildEmergencyChecker>;
