import { LocalPhoneApi } from './core/api.ts';
import { Bridge } from './core/bridge.ts';

try { process.loadEnvFile(); } catch { /* no .env */ }
const env = process.env;

const need = (k: string) => {
  const v = env[k];
  if (!v) throw new Error(`Missing ${k} in .env`);
  return v;
};

const bridge = new Bridge(new LocalPhoneApi(env.LOCALPHONE_URL ?? 'http://localhost:8787', need('LOCALPHONE_SERVICE_KEY')));
const enabled = (env.BRIDGE_ADAPTERS ?? 'discord').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

for (const name of enabled) {
  if (name === 'discord') {
    const { DiscordAdapter } = await import('./adapters/discord.ts');
    bridge.add(new DiscordAdapter({
      token: need('DISCORD_TOKEN'),
      guildId: env.DISCORD_GUILD_ID || undefined,
      supportChannelId: env.DISCORD_SUPPORT_CHANNEL_ID || undefined,
      supportRoleId: env.DISCORD_SUPPORT_ROLE_ID || undefined,
      callRoleId: env.DISCORD_CALL_ROLE_ID || undefined,
      threadsFile: 'data/discord-threads.json',
      sip: env.VOICE_FREESWITCH_HOST ? {
        bindHost: env.VOICE_SIP_BIND || '0.0.0.0',
        port: Number(env.VOICE_SIP_PORT || 5070),
        publicHost: need('VOICE_PUBLIC_HOST'),
        proxyHost: env.VOICE_FREESWITCH_HOST,
        proxyPort: Number(env.VOICE_FREESWITCH_PORT || 5062),
      } : undefined,
    }));
  } else if (name === 'matrix') {
    const { MatrixAdapter } = await import('./adapters/matrix.ts');
    bridge.add(new MatrixAdapter({
      homeserver: need('MATRIX_HOMESERVER'),
      accessToken: need('MATRIX_ACCESS_TOKEN'),
      supportRoomId: env.MATRIX_SUPPORT_ROOM_ID || undefined,
    }));
  } else if (name === 'stoat') {
    const { StoatAdapter } = await import('./adapters/stoat.ts');
    bridge.add(new StoatAdapter({
      apiUrl: need('STOAT_API_URL'),
      wsUrl: env.STOAT_WS_URL || undefined,
      botToken: need('STOAT_BOT_TOKEN'),
      supportChannelId: env.STOAT_SUPPORT_CHANNEL_ID || undefined,
    }));
  } else if (name === 'gamevox') {
    // GameVox speaks the Discord bot API: same adapter, different URLs. Texts/tickets only (its voice is Lavalink-only).
    const { DiscordAdapter } = await import('./adapters/discord.ts');
    bridge.add(new DiscordAdapter({
      platform: 'gamevox',
      token: need('GAMEVOX_TOKEN'),
      restApi: env.GAMEVOX_API_URL || 'https://app-api.gamevox.com/api',
      guildId: env.GAMEVOX_GUILD_ID || undefined,
      supportChannelId: env.GAMEVOX_SUPPORT_CHANNEL_ID || undefined,
      supportRoleId: env.GAMEVOX_SUPPORT_ROLE_ID || undefined,
    }));
  } else if (name === 'spacebar') {
    // Spacebar (open-source Discord-compatible server): point at your instance.
    const { DiscordAdapter } = await import('./adapters/discord.ts');
    bridge.add(new DiscordAdapter({
      platform: 'spacebar',
      token: need('SPACEBAR_TOKEN'),
      restApi: need('SPACEBAR_API_URL'),
      supportChannelId: env.SPACEBAR_SUPPORT_CHANNEL_ID || undefined,
    }));
  } else {
    console.warn(`[bridge] unknown adapter "${name}" (available: discord, gamevox, spacebar, matrix, stoat, relay:<name>)`);
  }
}

// Generic relay for platforms with their own bot SDK (Root, Fluxer, ...): BRIDGE_RELAY_PLATFORMS=root,fluxer
const relayPlatforms = (env.BRIDGE_RELAY_PLATFORMS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
if (relayPlatforms.length) {
  const { RelayHub } = await import('./adapters/relay.ts');
  const hub = new RelayHub(need('RELAY_KEY'), Number(env.RELAY_PORT || 8790), env.RELAY_HOST || '0.0.0.0');
  for (const p of relayPlatforms) bridge.add(hub.adapter(p));
}

await bridge.start();
const shutdown = async () => {
  await bridge.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
