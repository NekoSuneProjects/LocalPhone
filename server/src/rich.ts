// RCS-style rich messages (inside LocalPhone only - real RCS needs a carrier/Google, which we never use):
//   rich cards (title, text, image, up to 4 action buttons), suggested-reply chips,
//   location sharing, and voice notes.
import { HttpError } from './errors.ts';

export type CardAction =
  | { type: 'reply'; label: string; value: string }      // sends `value` back as a text
  | { type: 'url'; label: string; value: string }        // opens an https link
  | { type: 'call'; label: string; value: string }       // dials a LocalPhone number
  | { type: 'location'; label: string; value: string };  // "lat,lng" opens a map

export interface RichCard { title: string; description?: string; mediaId?: string; actions?: CardAction[] }

export interface RichContent {
  card?: RichCard;
  /** Several cards side by side (2-10). Use either card or carousel. */
  carousel?: RichCard[];
  /** Quick-reply chips shown under the message (max 5). */
  suggestions?: string[];
  location?: { lat: number; lng: number; label?: string };
  /** The message's first audio attachment is a recorded voice note. */
  voiceNote?: { durationS: number };
}

const str = (v: unknown, max: number, name: string, required = false) => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${name}: text up to ${max} characters`);
  return v.trim();
};

/**
 * Validate untrusted rich content. `isLocalNumber` checks call actions stay inside LocalPhone,
 * `isEmergency` blocks card buttons that would dial emergency numbers.
 */
export function validateRich(raw: unknown, checks: { isLocalNumber: (n: string) => boolean; isEmergency: (n: string) => boolean; isImage?: (mediaId: string) => boolean }): RichContent | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'rich must be an object');
  const r = raw as Record<string, any>;
  const out: RichContent = {};

  const parseCard = (c: any): RichCard => {
    if (typeof c !== 'object' || c === null) throw new HttpError(400, 'card must be an object');
    const actions: CardAction[] = [];
    if (c.actions !== undefined) {
      if (!Array.isArray(c.actions) || c.actions.length > 4) throw new HttpError(400, 'card.actions: up to 4 buttons');
      for (const a of c.actions) {
        const label = str(a?.label, 25, 'action.label', true)!;
        const value = str(a?.value, 500, 'action.value', true)!;
        switch (a?.type) {
          case 'reply': break;
          case 'url':
            if (!/^https:\/\/[^\s<>"]+$/i.test(value)) throw new HttpError(400, 'url buttons must be https:// links');
            break;
          case 'call':
            if (checks.isEmergency(value)) throw new HttpError(403, "Buttons can't dial emergency numbers", { kind: 'emergency' });
            if (!checks.isLocalNumber(value)) throw new HttpError(400, 'call buttons must dial a LocalPhone number');
            break;
          case 'location':
            if (!/^-?\d{1,2}(\.\d+)?,-?\d{1,3}(\.\d+)?$/.test(value)) throw new HttpError(400, 'location buttons need "lat,lng"');
            break;
          default:
            throw new HttpError(400, 'action.type must be reply, url, call or location');
        }
        actions.push({ type: a.type, label, value });
      }
    }
    const mediaId = str(c.mediaId, 64, 'card.mediaId');
    if (mediaId && checks.isImage && !checks.isImage(mediaId)) throw new HttpError(400, 'card.mediaId must be an image you uploaded');
    return { title: str(c.title, 100, 'card.title', true)!, description: str(c.description, 1000, 'card.description'), mediaId, actions };
  };

  if (r.card !== undefined && r.carousel !== undefined) throw new HttpError(400, 'Use either card or carousel, not both');
  if (r.card !== undefined) out.card = parseCard(r.card);
  if (r.carousel !== undefined) {
    if (!Array.isArray(r.carousel) || r.carousel.length < 2 || r.carousel.length > 10) throw new HttpError(400, 'carousel: 2-10 cards');
    out.carousel = r.carousel.map(parseCard);
  }

  if (r.suggestions !== undefined) {
    if (!Array.isArray(r.suggestions) || r.suggestions.length > 5) throw new HttpError(400, 'suggestions: up to 5');
    out.suggestions = r.suggestions.map((s: unknown) => str(s, 25, 'suggestion', true)!);
  }

  if (r.location !== undefined) {
    const lat = Number(r.location?.lat);
    const lng = Number(r.location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new HttpError(400, 'location needs valid lat/lng');
    out.location = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, label: str(r.location.label, 100, 'location.label') };
  }

  if (r.voiceNote !== undefined) {
    const d = Number(r.voiceNote?.durationS);
    if (!Number.isFinite(d) || d <= 0 || d > 600) throw new HttpError(400, 'voiceNote.durationS: 1-600 seconds');
    out.voiceNote = { durationS: Math.round(d) };
  }

  return Object.keys(out).length ? out : null;
}

/** Plain-text fallback for platforms that can't show rich content (Matrix, Stoat, Root...). */
export function richFallback(r: RichContent | null | undefined): string {
  if (!r) return '';
  const lines: string[] = [];
  for (const c of r.card ? [r.card] : r.carousel ?? []) {
    lines.push(`🃏 ${c.title}${c.description ? ` - ${c.description}` : ''}`);
    for (const a of c.actions ?? []) lines.push(`  • ${a.label}${a.type === 'url' ? `: ${a.value}` : a.type === 'call' ? ` (call ${a.value})` : ''}`);
  }
  if (r.location) lines.push(`📍 ${r.location.label ?? 'Location'}: https://www.openstreetmap.org/?mlat=${r.location.lat}&mlon=${r.location.lng}#map=16/${r.location.lat}/${r.location.lng}`);
  if (r.voiceNote) lines.push(`🎤 Voice note (${r.voiceNote.durationS}s)`);
  if (r.suggestions?.length) lines.push(`Quick replies: ${r.suggestions.map((s) => `"${s}"`).join(' · ')}`);
  return lines.join('\n');
}
