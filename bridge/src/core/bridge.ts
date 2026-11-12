// Bridge core: one event stream from LocalPhone, fanned out to all enabled adapters.
import type { LocalPhoneApi, LpEvent } from './api.ts';
import { Commands } from './commands.ts';

export interface Adapter {
  /** Must match linked_accounts.platform (discord, matrix, stoat, ...). */
  platform: string;
  start(bridge: Bridge): Promise<void>;
  stop?(): Promise<void>;
  /** Deliver an event to one linked user on this platform (usually a DM). */
  deliver(platformUserId: string, ev: LpEvent): Promise<void>;
  /** Post a support ticket to the staff channel/room, if this adapter has one configured. */
  postSupport?(ev: LpEvent): Promise<void>;
}

export class Bridge {
  api: LocalPhoneApi;
  commands: Commands;
  adapters = new Map<string, Adapter>();
  private abort = new AbortController();

  constructor(api: LocalPhoneApi) {
    this.api = api;
    this.commands = new Commands(api);
  }

  add(adapter: Adapter) {
    this.adapters.set(adapter.platform, adapter);
  }

  async dispatch(ev: LpEvent) {
    // Typing, edits and app ring wake-ups are for the apps only.
    if (!['message.new', 'support.message', 'voicemail.new', 'call.missed'].includes(ev.type)) return;
    if (ev.type === 'support.message') {
      await Promise.allSettled([...this.adapters.values()].map((a) => a.postSupport?.(ev)));
      return;
    }
    // Ring/notify every linked platform at once.
    const jobs = ev.recipientLinked
      .filter((l) => this.adapters.has(l.platform))
      .map((l) => this.adapters.get(l.platform)!.deliver(l.platformUserId, ev));
    for (const r of await Promise.allSettled(jobs)) {
      if (r.status === 'rejected') console.warn('[bridge] delivery failed:', r.reason?.message ?? r.reason);
    }
  }

  async start() {
    for (const a of this.adapters.values()) {
      await a.start(this);
      console.log(`[bridge] adapter started: ${a.platform}`);
    }
    void this.api.listen((ev) => this.dispatch(ev), this.abort.signal);
  }

  async stop() {
    this.abort.abort();
    await Promise.allSettled([...this.adapters.values()].map((a) => a.stop?.()));
  }
}
