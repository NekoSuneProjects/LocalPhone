# LocalPhone Bridge (bots)

The bridge has one core and one adapter per platform. Every platform gets the same commands, and the safety rules are enforced by the server.

```sh
npm install
cp .env.example .env   # set LOCALPHONE_SERVICE_KEY (same as server) + platform tokens
npm start
npm test               # end-to-end test against a real in-memory server
```

| Adapter | Status | Commands |
|---|---|---|
| Discord | ✅ texts, DMs with Reply button, support tickets with "Reply as Support" | `/register /link /unlink /mynumber /text /inbox /call /support /phonehelp` |
| Matrix | ✅ texts, DMs, support room (`!reply`) | `!help !register !link !text !inbox !call !support` |
| Stoat | ⚠️ written, **not tested on a live Stoat server** (check the API/WS URLs) | same `!` commands |

Voice in Discord (`/call` bridging audio into a voice channel) isn't built yet. For now `/call` checks the number and points users to the app.

**Adding a platform:** implement the `Adapter` interface in `src/core/bridge.ts` (`deliver`, optional `postSupport`), reuse `handleTextCommand` for `!` commands, then register the adapter in `src/main.ts`.
