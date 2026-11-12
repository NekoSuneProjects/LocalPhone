# Root (rootapp.com) bot → LocalPhone

Root bots are built with the **Root SDK** (TypeScript) and run through Root's servers ([docs](https://docs.rootapp.com/docs/bot-docs/bot-home/)). The platform is still in beta and its API changes often, so LocalPhone doesn't call Root directly. Instead, your Root bot talks to the LocalPhone bridge's **generic relay**, using two HTTP calls that will keep working whatever Root's SDK looks like.

## 1. Turn on the relay in the bridge
```
BRIDGE_RELAY_PLATFORMS=root
RELAY_KEY=<long random string>
RELAY_PORT=8790
```
The relay must be reachable from wherever your Root bot runs (use HTTPS through a reverse proxy).

## 2. In your Root bot
Generate a bot with `rootsdk` (see Root's "generate build test bot" guide). In the handler that receives channel/DM messages, forward anything starting with `!` and post back the reply:

```ts
const RELAY = 'https://bridge.example.org/relay/root';
const KEY = process.env.RELAY_KEY!;

// call this from the Root SDK's "message created" handler
async function onRootMessage(userId: string, displayName: string, text: string, reply: (t: string) => Promise<void>) {
  if (!text.startsWith('!')) return;
  const r = await fetch(`${RELAY}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-key': KEY },
    body: JSON.stringify({ userId, displayName, text, supportRoom: false }),
  });
  const { reply: msg } = await r.json();
  if (msg) await reply(msg);
}
```

Then listen for incoming texts, voicemails and missed calls, and send them to the user (as a DM, or in a channel that mentions them):

```ts
async function listenForLocalPhone(sendToUser: (userId: string, text: string) => Promise<void>, sendToStaff: (text: string) => Promise<void>) {
  for (;;) {
    try {
      const res = await fetch(`${RELAY}/events`, { headers: { 'x-relay-key': KEY } });
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body as any) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
          buf = buf.slice(i + 2);
          if (!line) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.support) await sendToStaff(ev.text);
          else await sendToUser(ev.platformUserId, ev.text);
        }
      }
    } catch { /* reconnect */ }
    await new Promise((r) => setTimeout(r, 5000));
  }
}
```

Set `supportRoom: true` for messages from your staff channel. That enables `!reply <number> <msg>` and `!ticket ...`.

## Commands users get
`!register`, `!link <code>`, `!mynumber`, `!text <number> <msg>`, `!inbox`, `!groups`, `!group create <name> <numbers...>`, `!group <id> <msg>`, `!support <msg>`, `!help`. Voice calls aren't available on Root yet.

The same relay works for **Fluxer** and any other platform whose bot can make HTTP requests: add the name to `BRIDGE_RELAY_PLATFORMS` (e.g. `root,fluxer`) and use `/relay/<name>/...`.
