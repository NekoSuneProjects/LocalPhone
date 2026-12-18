// Numbering plans. Every range here is an officially reserved FICTIONAL range,
// so no LocalPhone number can ever belong to a real person.
//   US/Canada (+1): NXX-555-0100..0199 (reserved for fiction in every area code)
//   UK (+44): Ofcom drama ranges (07700 900xxx, 020 7946 0xxx, 0113 496 0xxx, ...)

export type ShortCodeAction = 'support' | 'echo' | 'voicemail';
/** Service numbers that work in every country (a country can add its own, e.g. 1571 in the UK). Conference: *3 + room. */
export const SHORT_CODES: Record<string, ShortCodeAction> = { '611': 'support', '0': 'support', '*86': 'voicemail', '*97': 'voicemail', '*43': 'echo' };
export const CONFERENCE = /^\*3(\d{3,6})$/;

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
  /** New accounts get a number from this range while it has free ones. */
  firstChoice?: string;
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

/** Real US area codes, added by themselves when the numbers run low. Only their made-up 555-01xx numbers are used. */
export const US_AREA_CODES = [
  '212 315 347 516 607 631 646 718 845 917 929 339 351 413 508 617 774 781 857 978 215 267 412 484 570 610 717 814 878 201 551 609 732 848 856 862 908 203 475 860 959',
  '217 309 312 331 618 630 708 773 815 872 231 248 269 313 517 586 616 734 810 906 216 234 330 419 440 513 567 614 740 937 219 260 317 463 574 765 812 930 262 414 534 608 715 920 314 417 573 636 660 816',
  '239 305 321 352 386 407 561 727 754 786 813 850 904 941 954 210 214 254 281 325 361 409 430 512 682 713 726 737 806 817 830 903 915 936 940 956 972 979 229 404 470 478 678 706 762 770 912',
  '252 336 704 743 828 910 919 984 276 434 540 571 703 757 804 423 615 629 731 865 901 931',
  '209 213 310 323 408 415 424 442 530 559 562 619 626 628 650 657 661 669 707 714 747 760 805 818 831 858 909 916 925 949 951 480 520 602 623 928 702 725 206 253 360 425 509 458 503 541 971 303 719 720 970 808 907',
  '218 320 507 612 651 763 952 316 620 785 913 308 402 531 405 539 580 918 319 515 563 641 712',
].join(' ').split(' ');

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
    shortCodes: {},
    emergency: ['911', '933', '988', '211', '311', '411', '511', '711', '811'], // all N11 except 611
    emergencyPrefixes: [],
  };
}

/** UK grouping without the leading 0: 20 7946 0123, 113 496 0123, 808 157 0123, 7700 900123. */
export function ukGroups(n: string): string {
  if (/^2/.test(n)) return `${n.slice(0, 2)} ${n.slice(2, 6)} ${n.slice(6)}`;
  if (/^(1\d1|11\d|[389])/.test(n)) return `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
  return `${n.slice(0, 4)} ${n.slice(4)}`;
}

/** Ranges we no longer use. Numbers in them are replaced when the server starts (see replaceRetired in app.ts). */
export const RETIRED_PREFIXES = ['+441632960']; // 01632 is not the area code of any real place

/** Only numbers that Ofcom keeps free for TV and radio drama: they never belong to a real person. */
export function buildGbPlan(): NumberingPlan {
  const r = (id: string, prefix: string): NumberRange => ({
    id, prefix, freeDigits: 3, reservedSuffixes: SYSTEM_SUFFIXES, format: (n) => `+44 ${ukGroups(n)}`,
  });
  return {
    country: 'GB',
    name: 'United Kingdom',
    countryCode: '44',
    trunkPrefix: '0',
    ranges: [
      r('GB-mobile', '7700900'),       // 07700 900xxx
      r('GB-london', '2079460'),       // 020 7946 0xxx
      r('GB-leeds', '1134960'),        // 0113 496 0xxx
      r('GB-sheffield', '1144960'),
      r('GB-nottingham', '1154960'),
      r('GB-leicester', '1164960'),
      r('GB-bristol', '1174960'),
      r('GB-reading', '1184960'),
      r('GB-birmingham', '1214960'),
      r('GB-edinburgh', '1314960'),
      r('GB-glasgow', '1414960'),
      r('GB-liverpool', '1514960'),
      r('GB-manchester', '1614960'),
      r('GB-tyneside', '1914980'),     // 0191 498 0xxx
      r('GB-belfast', '2896496'),      // 028 9649 6xxx
      r('GB-cardiff', '2920180'),      // 029 2018 0xxx
      r('GB-ukwide', '3069990'),       // 0306 999 0xxx
      r('GB-freephone', '8081570'),    // 0808 157 0xxx
    ],
    firstChoice: 'GB-mobile',
    supportNsn: '7700900000',
    echoNsn: '7700900001',
    shortCodes: { '150': 'support', '1571': 'voicemail' },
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
