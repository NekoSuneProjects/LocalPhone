// Connects one SIP call <-> one Discord voice channel.
// Phone -> Discord: PCMU 8k -> PCM 48k stereo -> AudioPlayer (raw stream, paced at 20ms).
// Discord -> phone: each speaker's Opus -> PCM 48k (prism/opusscript) -> PCMU -> RTP.
import { Readable } from 'node:stream';
import {
  joinVoiceChannel, createAudioPlayer, createAudioResource, StreamType, EndBehaviorType,
  NoSubscriberBehavior, VoiceConnectionStatus, entersState,
} from '@discordjs/voice';
import type { VoiceConnection, AudioPlayer } from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';
import type { SipCall } from './sip.ts';
import { DISCORD_FRAME_BYTES, discordToPcmu, pcmuToDiscord, linearToUlaw } from './audio.ts';

/** Raw PCM stream that always produces 20ms frames (silence when the phone side is quiet). */
class PacedPcm extends Readable {
  private queue: Buffer[] = [];
  private timer: ReturnType<typeof setInterval>;
  private silence = Buffer.alloc(DISCORD_FRAME_BYTES);
  private next = Date.now();

  constructor() {
    super();
    this.timer = setInterval(() => {
      const now = Date.now();
      while (this.next <= now) {
        this.next += 20;
        this.push(this.queue.shift() ?? this.generator?.() ?? this.silence);
      }
    }, 10);
  }

  /** Produces a 20ms frame when nothing is queued (local ringback tone etc.). */
  generator?: () => Buffer;

  add(frame: Buffer) {
    this.queue.push(frame);
    if (this.queue.length > 15) this.queue.splice(0, this.queue.length - 15); // cap latency ~300ms
  }

  override _read() {}

  override _destroy(err: Error | null, cb: (e?: Error | null) => void) {
    clearInterval(this.timer);
    cb(err);
  }
}

export class VoiceBridge {
  channel: VoiceBasedChannel;
  call?: SipCall;
  connection?: VoiceConnection;
  player?: AudioPlayer;
  private pcm = new PacedPcm();
  private decoders = new Map<string, prism.opus.Decoder>();
  private stopped = false;
  /** Only these Discord users are sent to the phone (empty = everyone in the channel). */
  listenTo: Set<string>;
  /** Discord -> phone audio off. */
  muted = false;
  /** On hold: nobody hears anything, the far end hears a beep every few seconds. */
  held = false;
  private holdTimer?: ReturnType<typeof setInterval>;

  constructor(channel: VoiceBasedChannel, listenTo: string[] = []) {
    this.channel = channel;
    this.listenTo = new Set(listenTo);
  }

  /** Join the voice channel (before the call connects, so ringback can be heard). */
  async join() {
    const c = joinVoiceChannel({
      channelId: this.channel.id,
      guildId: this.channel.guild.id,
      adapterCreator: this.channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    this.connection = c;
    await entersState(c, VoiceConnectionStatus.Ready, 15_000);
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    this.player.play(createAudioResource(this.pcm, { inputType: StreamType.Raw }));
    c.subscribe(this.player);
    c.receiver.speaking.on('start', (userId) => this.listen(userId));
    c.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([entersState(c, VoiceConnectionStatus.Signalling, 5000), entersState(c, VoiceConnectionStatus.Connecting, 5000)]);
      } catch {
        this.stop('bot disconnected from voice');
      }
    });
  }

  /** Attach the SIP call's audio. Safe to call while still ringing (early media). */
  attach(call: SipCall) {
    this.call = call;
    call.rtp.onAudio = (pcmu) => {
      this.pcm.generator = undefined; // real audio (ringback/early media or the call) replaces the local tone
      if (!this.held) this.pcm.add(pcmuToDiscord(pcmu));
    };
    call.once('answered', () => { this.pcm.generator = undefined; });
    call.once('ended', (reason: string) => this.stop(reason));
  }

  private listen(userId: string) {
    if (this.stopped || !this.connection || this.decoders.has(userId)) return;
    if (this.listenTo.size && !this.listenTo.has(userId)) return;
    const opus = this.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 500 } });
    const dec = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    this.decoders.set(userId, dec);
    opus.pipe(dec);
    dec.on('data', (pcm: Buffer) => {
      if (this.call?.state === 'active' && !this.muted && !this.held && pcm.length >= DISCORD_FRAME_BYTES) this.call.rtp.push(discordToPcmu(pcm));
    });
    const done = () => {
      this.decoders.delete(userId);
      dec.destroy();
    };
    opus.once('end', done);
    opus.once('error', done);
    dec.once('error', done);
  }

  /** Play a local ringback tone in Discord until real audio arrives (country style: US or GB). */
  ringback(country: 'US' | 'GB' = 'US') {
    let t = 0;
    const [f1, f2] = country === 'GB' ? [400, 450] : [440, 480];
    // cadence in ms: US 2s on / 4s off; UK 0.4 on, 0.2 off, 0.4 on, 2 off
    const on = (ms: number) => country === 'GB' ? (ms % 3000 < 400 || (ms % 3000 >= 600 && ms % 3000 < 1000)) : ms % 6000 < 2000;
    this.pcm.generator = () => {
      const buf = Buffer.alloc(DISCORD_FRAME_BYTES);
      const active = on(t);
      for (let i = 0; i < 960; i++) {
        const s = active ? Math.round(3000 * (Math.sin((2 * Math.PI * f1 * (t * 48 + i)) / 48000) + Math.sin((2 * Math.PI * f2 * (t * 48 + i)) / 48000))) : 0;
        buf.writeInt16LE(s, i * 4);
        buf.writeInt16LE(s, i * 4 + 2);
      }
      t += 20;
      return buf;
    };
  }

  setHold(on: boolean) {
    this.held = on;
    clearInterval(this.holdTimer);
    if (on && this.call) {
      const beep = Buffer.alloc(160 * 25);
      for (let i = 0; i < beep.length; i++) beep[i] = linearToUlaw(Math.round(4000 * Math.sin((2 * Math.PI * 1400 * i) / 8000)));
      this.holdTimer = setInterval(() => this.call?.rtp.push(beep.subarray(0, 1600)), 4000);
    }
  }

  onStop?: (reason: string) => void;

  stop(reason = 'ended') {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.holdTimer);
    this.call?.hangup(reason);
    for (const d of this.decoders.values()) d.destroy();
    this.pcm.destroy();
    this.player?.stop(true);
    try { this.connection?.destroy(); } catch { /* already gone */ }
    this.onStop?.(reason);
  }
}
