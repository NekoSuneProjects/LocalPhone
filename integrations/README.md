# LocalPhone integrations

## Home Assistant (`home-assistant/localphone.yaml`)
- **Sensors:** unread texts, missed calls in the last 24h, new voicemails, last text (polled every 30s from `/api/summary`).
- **Services:**
  - `rest_command.localphone_send_text` (`to`, `message`)
  - `rest_command.localphone_call` (`to`): your phone rings first, then it connects.
- **Instant events:** set `webhookUrl` in LocalPhone settings (`POST /api/settings {"webhookUrl": "http://ha:8123/api/webhook/localphone"}`). Every event is sent there: `message.new`, `call.incoming`, `call.missed`, `voicemail.new`.
- **Example automations:** flash the lights on an incoming call, and read new texts aloud on any speaker (including Google/Nest speakers, which is how you get LocalPhone onto Google Home).
- **Auth:** create a long-lived token with `POST /api/tokens {"name":"Home Assistant"}`. It starts with `lpat_`. Revoke it with `POST /api/tokens/<id>/revoke`.

## Alexa (`alexa/`)
What it can do: *"Alexa, ask local phone to read my texts / check my voicemail / text Sam I'm on my way / call back"*. "Call back" rings **your** LocalPhone devices, then connects, because skills can't make real calls.

Setup:
1. Create a Custom skill in the Alexa developer console and import `skill-package/interactionModels/custom/en-US.json`.
2. Create an AWS Lambda (Node 20+) with `lambda/index.mjs`. Set the env var `LOCALPHONE_URL=https://your-server` (HTTPS, reachable from the internet), and add the Alexa Skills Kit trigger.
3. Account linking:
   - Auth Code Grant: **off**. Use **Implicit Grant**.
   - Authorization URI: `https://your-server/oauth/authorize`
   - Client ID: `alexa`
4. Copy the skill's *Alexa Redirect URLs* into the server's `LOCALPHONE_OAUTH_REDIRECTS` (comma separated, e.g. `https://pitangui.amazon.com/,https://layla.amazon.com/,https://alexa.amazon.co.jp/`).
5. Enable the skill in the Alexa app, and link it by logging in with your LocalPhone username and password.

## Google Home / Nest
Google shut down third-party Conversational Actions in 2023, so there's no direct skill. Use Home Assistant: the text-announce automation plays on Google speakers, and HA's Google Assistant integration can expose scripts such as "call back".

## Desk phones, ATAs, Raspberry Pi
These are standard SIP devices: get a login from `POST /api/sip/credentials` and see [../freeswitch/README.md](../freeswitch/README.md).
