# LocalPhone — TODO

> [x] = done, [~] = partly done (the note says what is missing), [ ] = not started.
> Tested: server (34 tests), bridge (5 tests) and app (5 tests, analyzer clean) pass; the Windows app and Android APK build, and the app was checked against a real local server (accounts, texts, settings, admin).
> Also tested on one PC with the real server and FreeSWITCH (built by `freeswitch/build.sh`): app-to-app call, screen share both ways, hold, declined call to voicemail, echo test, calls without a password are refused.
> NOT tested yet: the Docker stack as a whole, calls between two networks, leaving a voicemail message, Discord, Firebase and real phones. Do the checklist in section 7 before a public release.


Private phone network (Talkatone-style) for Windows, Linux and Android, plus a Discord bot.
Calls and texts go both ways (App <-> App, App <-> Discord, Discord <-> App).
**Never connects to the real phone network (PSTN).**

---

## 0. Decisions
- [x] Bot language: JS (discord.js + @discordjs/voice) or Python (discord.py / py-cord). Match the existing bot.
- [x] Server: **FreeSWITCH** or **Asterisk** (SIP/WebRTC) vs custom Node.js WebRTC signaling. Recommended: FreeSWITCH (good WebRTC + ESL control API).
- [x] App framework: **Flutter** (one codebase for Windows, Linux, Android).
- [~] (configs in deploy/ (Docker Compose, Caddy, coturn, systemd); needs your VPS) Hosting: VPS with public IP (needed for calls over the internet) + coturn (TURN server).

## 1. Number system (+1, internal only)
- [x] Format: `+1 (AAA) 555-01XX` (the 555-0100 to 0199 range is reserved for fiction, so no real person owns these numbers).
- [x] Pick a custom area code (or several) for the network; 100 numbers per area code.
- [x] DB table `numbers`: number, owner_id, type (app | discord), created_at.
- [x] Server dialplan: **only route numbers that exist in the DB**. Everything else plays "Number not in network."
- [x] No PSTN trunk configured, ever (no SIP provider or carrier).
- [x] Never present numbers as real (no caller ID spoofing outside the network).

## 1b. Support line (hard-coded)
- [x] Reserved number: `+1 (AAA) 555-0100` (hard-coded in the server config + app constants, can never be claimed or generated)
- [x] Short code too: dialing `611` or `0` goes to the support line
- [x] Pinned in every user's contacts as "LocalPhone Support" (can't be deleted or blocked)
- [x] Phone menu: "Press 1 for account help, 2 for report abuse, 3 to leave a message"
- [x] Routes to: a staff ring group (app users with role = staff) **and/or** a Discord support voice channel (bot joins + pings @Support role)
- [x] No staff online: goes to the support voicemail, which creates a ticket
- [x] Texting support: messages open a ticket thread in a Discord `#support-tickets` channel; staff replies go back to the user's app
- [x] Staff commands: `/ticket close`, `/ticket assign`, `/ticket callback` (bot calls the user back from the support line)
- [x] Support line shows a verified badge in the app (users know it's real)
- [x] Other reserved numbers: `555-0101`–`555-0109` (system: test echo line, time/announcements, future)
- [x] Echo test line (`555-0101`): plays back what you say, for checking your mic/audio

## 1c. Generated phone numbers
- [x] On sign-up / link Discord: auto-generate a free number
- [x] Generator: pick an area code from the pool, then a random `555-01XX` (10–99, skipping reserved), and check the DB for uniqueness (unique index + retry)
- [x] Atomic claim (DB transaction / `INSERT ... ON CONFLICT`) so two users never get the same number
- [x] User can pick: "Generate new" (re-roll, up to N times) or pick from 5 available numbers
- [x] Choose area code from the list (pool of area codes, e.g. 10–20 codes = 900–1800 numbers)
- [x] (LOCALPHONE_US_AREA_CODE_POOL) Auto-add a new area code to the pool when one gets 90% full
- [x] (/serverline) Extra numbers: Discord servers can generate their own server line
- [x] Vanity/premium numbers (e.g. `555-0111`) reserved for admins / supporters
- [x] Release + cooldown: deleted account numbers return to the pool after 30 days
- [x] Admin panel / `/admin number assign|revoke|reserve`
- [x] Number format helper (shared lib): parse, validate (must be in our pool), display `+1 (AAA) 555-01XX`

## 1e. Country / number system (+1, +44, etc.)
Admins can switch the network's number format in the config; users may also pick their region.
- [x] Config: `numbering.default_country` (e.g. `US`, `GB`) + `numbering.enabled_countries: [US, GB, ...]`
- [~] (one TypeScript module per country, not JSON/YAML) Each country = a "numbering plan" file (JSON/YAML) with: country code, display format, **fictional/reserved ranges only**, support line number, short codes, and an emergency blocklist
- [x] Use **official drama/fiction ranges** so no number is ever real:
  | Country | Code | Fictional range (example) | Display |
  |---|---|---|---|
  | US/Canada | +1 | `(AAA) 555-0100`–`0199` | `+1 (AAA) 555-01XX` |
  | UK | +44 | London `020 7946 0000`–`0999`, mobile `07700 900000`–`900999`, also `0113 496 0xxx`, `0161 496 0xxx` and other cities, `0306 999 0xxx`, `0808 157 0xxx` (`01632` retired: not a real area) | `+44 7700 900XXX` |
  | More countries | | See **1f** | |
- [x] UK support line: `+44 7700 900000` (reserved) + short code `150`/`0`
- [x] Per-country emergency blocklists merged with the global list (UK: 999, 112, 111, 101, 105, 116xxx; AU: 000, 112, 106; EU: 112, 116xxx)
- [x] Number generator (1c) uses the selected plan's ranges + uniqueness check
- [~] (own parser, not libphonenumber) Parser/validator uses libphonenumber (format + display) **plus** our own "is in a fictional pool" check
- [x] Calls between countries are just internal (no real international charges); show a flag next to the number
- [x] User option: "Add a second number in another country" (e.g. a +1 and a +44 on one account)
- [x] (/api/admin/migrate-country) Migration: switching the default country doesn't change existing numbers; an admin tool can bulk-assign new-format numbers + keep the old ones as aliases
- [x] App setting: display format (international `+44 7700 900123` vs local `07700 900123`)
- [x] Dialing local format (`07700 900123`) auto-expands using the user's own country

## 1f. More countries and regions
Goal: people can pick a number from their own country, and **every call and text between all countries stays free**, because it never leaves LocalPhone.

**Rule:** only add a country if its numbers are officially set aside for films and TV. Otherwise somebody could get a number that belongs to a real person.

Countries to add (numbers without the leading 0, as used after the country code):
- [ ] 🇫🇷 **France +33** (60,000 numbers): `1 99 00 xx xx`, `2 61 91 xx xx`, `3 53 01 xx xx`, `4 65 71 xx xx`, `5 36 49 xx xx`, mobile `6 39 98 xx xx`. Confirmed: [Arcep decision 2018-0881](https://www.arcep.fr/uploads/tx_gsavis/18-0881.pdf)
- [ ] 🇩🇪 **Germany +49** (5,200 numbers): Berlin `30 23125 xxx`, Frankfurt `69 90009 xxx`, Hamburg `40 66969 xxx`, Cologne `221 4710 xxx`, Munich `89 99998 xxx`, mobile `171 39200 xx` and `176 040690 xx`. Confirmed: [Bundesnetzagentur](https://www.bundesnetzagentur.de/DE/Fachthemen/Telekommunikation/Nummerierung/DramaNumbers/artikel.html)
- [ ] 🇦🇺 **Australia +61** (80,000 numbers): `2`, `3`, `7` or `8`, then `5550 xxxx` or `7010 xxxx`. Mobiles are only about 30 single numbers (`491 570 006` and others): keep those for admins. Check first: [ACMA list](https://www.acma.gov.au/phone-numbers-use-tv-shows-films-and-creative-works)
- [ ] 🇮🇪 **Ireland +353** (101,000 numbers): `20 91x xxxx`, mobile `89 011 0xxx`. Check first with ComReg ("Numbers for Drama Use")
- [ ] 🇸🇪 **Sweden +46** (495 numbers, the smallest): mobile `70 174 06 05` to `06 99`, Gothenburg `31 390 06 xx`, Malmö `40 628 04 xx`, Stockholm `8 465 004 xx`, `980 319 2xx` (only `200` to `299`). Check first with PTS
- [ ] 🇨🇦 **Canada +1**: already works with the US plan (`555-01xx` is reserved in Canada too). Add Canadian area codes (416, 514, 604, ...), a Canadian flag, and "Canada" as its own choice at sign-up

"Check first" = the numbers come from [Wikipedia's list](https://en.wikipedia.org/wiki/Fictitious_telephone_number) and still have to be compared with the regulator's own list.

Not possible with real-looking numbers:
- [ ] South Korea: has film numbers, but only for cinema films. Don't use them
- [ ] All other countries (Spain, Italy, Netherlands, Poland, Japan, India, Brazil, New Zealand, ...): no reserved numbers found yet. Search again before adding one
- [ ] For those: a "LocalPhone World" number that can't be mistaken for a real one. People choose their country, flag, language and ringing sound, and get a number from this pool

For each new country:
- [ ] Number format, support line, echo line and short codes (`*86`, `*43`, `611` and `0` already work everywhere)
- [ ] Emergency and helpline codes **before** switching it on, checked against an official list. France: 15, 17, 18, 112, 114, 115, 119, 191, 196. Germany: 110, 112, 116117. Australia: 000, 106, 112. Ireland: 112, 999. Sweden: 112, 11414, 1177. All EU countries: 116xxx
- [ ] Keep enough numbers: France, Germany and Sweden have no area codes to add later, so warn admins when a country is 90% full
- [ ] Test calls and texts to and from every other country, dialed as `+33...`, `0033...`, `33...` and the local way

Features for regions:
- [ ] Choose country and city when signing up, with the flag and how many numbers are free
- [ ] Own ringing, busy and "not in service" sounds for each country
- [ ] App, website and voice prompts in French, German, Swedish and more
- [ ] Voicemail and support menu in the caller's language
- [ ] Admins choose which countries are on, in the app instead of in `.env`
- [ ] Show "Free LocalPhone call" when dialing another country, so nobody worries about the cost
- [ ] Show the other person's local time before calling ("It is 03:12 there")

Always free (keep it this way):
- [x] No prices, credit, top-ups or paid numbers anywhere; calls between countries are internal
- [ ] Say it in the app, on the website and in the README: calls, video calls, texts and voicemail between LocalPhone users are free. (Internet or mobile data from your own provider can still cost money)

## 1g. Extra numbers (paid)
Every account has **1 free number**. People who want 2 or more pay for each extra number. Calls and texts stay free for everyone.

Paying:
- [ ] Choose how often to pay: every month, every 3 months, or every year
- [ ] Set the prices per extra number (monthly / 3 months / yearly)
- [ ] Set the most numbers one account can have
- [ ] Choose how payments are taken (a payment company charges a fee per payment; check the rules on refunds and tax)
- [ ] Remind people before a payment, and let them cancel at any time
- [ ] When somebody stops paying: give them some days to pay, then the extra number stops. Decide if it is burned for good or kept for them for a while
- [ ] Admins can give an extra number for free
- [ ] Self-hosted servers can switch payments off and set their own limit (`LOCALPHONE_MAX_NUMBERS_PER_USER`)

Using more than one number:
- [ ] Choose which number to **call from** (dial pad, contacts, chats, call back), and set a default
- [ ] Choose which number to **text from**; replies use the number the text was sent to
- [ ] Show which of your numbers is being called, on the incoming call screen and in the call history
- [ ] All your numbers ring on all your devices
- [ ] Voicemail, greeting and Do Not Disturb for each number
- [ ] Burning works for each number, with its own 30 days
- [ ] The same on Windows, Linux, Android and the website

## 1h. Credits
Credits are earned with ads (slow) or bought (fast). Nothing costs credits yet: **all calls are still free.**

- [x] Credits for each account, with a history. Admins can give or take credits
- [x] Rewarded ads in the Android app (AdMob). Google confirms each ad to the server, so credits cannot be faked
- [x] Set the credits per ad and the ads per day (`LOCALPHONE_AD_CREDITS`, `LOCALPHONE_ADS_PER_DAY`)
- [ ] Create the AdMob account and switch on real ads (steps in `app/README.md`)
- [ ] Put the app in an app store: AdMob shows only a few ads in apps that are not in one
- [ ] Privacy policy that mentions the ads
- [ ] Buy credits (top up). Inside a Google Play app this has to use Google Play's payment system in most cases
- [ ] Calls inside your own area stay free: USA and Canada to USA and Canada, UK to UK
- [ ] Calls to other countries cost credits per minute: set the prices, show the price before the call, warn when credits run low, end the call at zero
- [ ] Voicemail, Support, the echo test and texts stay free
- [ ] Tell people before this starts

Rule from AdMob: credits must never be money. People cannot send them to each other or get them paid out.

## 1d. Block emergency numbers
LocalPhone **cannot** reach real emergency services, so these numbers must never connect to anything (not even internal lines).
- [x] Hard-coded blocklist (server dialplan **and** app dialer, both checked):
  - `911`, `112`, `999`, `000`, `111`, `110`, `119`, `998`, `997`
  - `100`, `101`, `102`, `103`, `108`, `117`, `118`, `120`, `122`, `123`, `190`, `193`
  - `15`, `17`, `18`, `08`, `060`, `066`, `1122`, `933`, `988` (US crisis line)
  - All US N11 codes (`211`–`911`) **except** our internal `611` support code
  - Any of these with prefixes/suffixes too (e.g. `+1911`, `1-911`, `9911`, `*911`, `911#`). Normalize the input (strip symbols/spaces) before checking.
- [x] Never generate or assign a number/extension that contains or looks like these
- [x] When dialed: **don't connect**, show a big warning:
  > "LocalPhone can't call emergency services. Use a real phone or mobile network to call [number]."
- [x] Android: show a button **"Open phone dialer"** that opens the system dialer with the number pre-filled (`ACTION_DIAL`, not auto-call)
- [x] Desktop: show the warning + "Use your mobile phone"
- [x] Discord bot: `/call 911` etc. is rejected with the same warning
- [x] Show a notice on first launch + in Settings: "Not a real phone service. No emergency calling."
- [x] Log blocked attempts (count only, no audio) to monitor misuse
- [x] Unit tests for the blocklist + normalizer (all formats above)

## 2. Backend server
- [x] Database (PostgreSQL or SQLite): users, numbers, contacts, messages, call_logs, voicemail.
- [x] Auth API (REST): register, login (JWT), claim/assign number.
- [x] Link Discord account to number (OAuth2 or a `/link <code>` bot command).
- [x] FreeSWITCH setup:
  - [x] SIP over WSS (WebRTC) for the apps
  - [x] Dialplan: internal numbers only
  - [x] Voicemail
  - [x] (dial *3 + room) Conference rooms (group calls)
- [x] Messaging service (WebSocket): SMS-style texts, delivery and read receipts, offline queue.
- [x] Android rings while the app is closed: "Stay connected" (own server, no Google), or Firebase push (optional).
- [x] (docker-compose.yml + short-lived TURN credentials) coturn TURN/STUN server for NAT traversal.
- [x] Event bus (Redis pub/sub or the ESL socket) so the bot knows about calls and texts in real time.

## 3. App (Flutter: Windows / Linux / Android)
- [x] Login / register / show my number
- [x] Dialer keypad
- [x] Incoming call screen (ringtone, accept / decline)
- [x] In-call: mute, speaker, hold, keypad (DTMF), hang up
- [x] Contacts (app users + linked Discord users)
- [x] Messages (threads, like SMS)
- [x] Call history
- [x] Voicemail inbox
- [x] Settings: Do Not Disturb, forward calls to Discord, ringtone
- [x] (flutter_callkit_incoming + FCM) Android: ConnectionService / CallKit-style integration, foreground service, FCM wakeup
- [x] Desktop: system tray, notifications
- [x] Libraries: `sip_ua` or `flutter_webrtc`, `firebase_messaging`

## 3b. Call sounds
- [x] **Ringback tone** (caller hears it while the other side rings): tone style follows the number's country plan
  - US/+1: 440+480 Hz, 2s on / 4s off
  - UK/+44: 400+450 Hz double ring (0.4s on, 0.2s off, 0.4s on, 2s off)
  - Fallback: the default from the country plan file
- [x] (3 built-in ringtones + your own audio file, per-contact choice) **Ringtone** (person being called): default ringtones + custom upload + per-contact ringtone
- [x] (pattern choice in call settings; the lock-screen call UI uses the system pattern) Vibration pattern on Android
- [x] **Busy tone** (other side on a call / DND)
- [x] **Call failed / not in network:** error tone + message ("The number you dialed is not in service")
- [x] **Call waiting beep** while on a call
- [x] **Connect / hang-up sounds** (short click/beep)
- [x] **DTMF keypad tones** when pressing digits
- [x] **Message / voicemail notification sounds** (different from the ringtone)
- [x] Server-side "early media" (FreeSWITCH plays ringback) so it also works for Discord calls; the app plays it locally as a fallback
- [x] Discord: bot plays the ringback in the voice channel while calling the app user; the support line plays hold music
- [x] (generated hold music; admins upload WAV tracks in Settings > Admin) **Hold music** (support line + when on hold); admin can upload custom tracks
- [x] Settings: volume, on/off for each sound, silent mode respects DND
- [x] (tools/gen-sounds.ts) Audio files: royalty-free / own-made only (Opus/OGG + WAV), stored in `assets/sounds/`

## 4. Discord bot (two-way)
### Text
- [x] `/text <number> <message>`: Discord to App
- [x] App texts to a Discord-linked number arrive in DMs (or a configured channel)
- [x] Reply to a DM: sends back to the app user (thread mapping)

### Voice: App calls Discord
- [x] Linked user's number is called: bot DMs "Incoming call from +1... [Answer] [Decline]" (buttons)
- [x] On Answer: bot joins the user's voice channel (or a private call channel it creates)
- [x] (own SIP/RTP stack, G.711; not tested against a live FreeSWITCH yet) Audio bridge: Discord Opus <-> FreeSWITCH (RTP or WebSocket audio stream via mod_audio_fork / mod_verto)

### Voice: Discord calls App (**call back out**)
- [x] `/call <number>` (or `/callback`): bot joins your voice channel and dials the app user through FreeSWITCH
- [x] App rings like a normal call; on answer the audio bridges into the Discord voice channel
- [x] `/hangup`, `/mute`, `/hold`
- [x] Missed call: the bot can call back with one button ("Call back")
- [x] Multiple people in a voice channel = conference call with the app user

### Server-wide features
- [x] A Discord server can get its own number (calls go to a "lobby" voice channel)
- [x] `/mynumber`, `/link`, `/unlink`, `/contacts`, `/history`
- [x] (DISCORD_CALL_ROLE_ID) Permissions: which roles can call out

### Known issues
- [x] (versions pinned in bridge/package.json) Bots receiving voice is unofficial in Discord and can break on updates. Pin library versions.
- [x] (one call per server enforced) One bot can only be in one voice channel per server at a time. Use a queue, or multiple bot accounts for scale.
- [x] Audio resampling: Discord uses 48 kHz Opus stereo; SIP often uses 8/16 kHz. Transcode in FreeSWITCH (use Opus end to end where possible).

## 4b. Voicemail (details)
- [x] Unanswered or declined after X seconds (configurable): go to voicemail
- [x] (record in the app, upload a WAV, or dial *86) Custom greeting: record in the app or upload; default TTS greeting ("You reached +1...")
- [x] Store as Opus/MP3 files + DB row (from, to, duration, heard/unheard)
- [x] (LOCALPHONE_WHISPER_CMD) Auto-transcription (Whisper, run locally) so voicemail text shows in the app and Discord
- [x] App: voicemail inbox, play, speed control, delete, call back, save
- [x] Discord: bot DMs "New voicemail from +1..." with audio file + transcript + [Call back] button
- [x] Discord-linked numbers: if the bot can't reach the user, send to voicemail
- [x] Dial own number or `*86` to check voicemail by phone (PIN)
- [x] Unread badge counts (app + Discord `/voicemail`)

## 4c. Texting (SMS-style, all internal)
- [x] 1-to-1 texts: App <-> App, App <-> Discord
- [x] **MMS-style:** photos, videos, voice notes, files (size limit, stored on the server)
- [x] Group texts (multiple numbers in one thread, mixing app and Discord users)
- [x] Sent / delivered / read receipts, typing indicator
- [x] Offline delivery (queue + push notification)
- [x] Reactions, reply-to, edit/delete (within a time limit)
- [~] (emoji reactions; GIFs as attachments (no GIF picker)) Emoji + GIFs
- [x] Search messages, pin/archive/mute threads
- [x] Auto-reply (when DND or away)
- [x] Scheduled texts
- [x] (`/group thread` makes a private Discord thread for a group) Discord: attachments from Discord go to app MMS and the other way; group threads map to a Discord thread/channel

## 4c2. RCS-style messaging (inside LocalPhone only)
Real RCS goes through phone carriers / Google Jibe, which LocalPhone never touches, so these are RCS features on our own network.
- [x] Sent / delivered / read status per message (live update to the sender; ✓ / ✓✓ / blue ✓✓)
- [x] Rich cards: title, text, image, up to 4 buttons (reply, https link, call a LocalPhone number, open a map)
- [x] Suggested replies (quick-reply chips, max 5), one tap to answer (app, web, and Discord buttons)
- [x] Location sharing (app GPS button; map link on every platform)
- [x] Voice notes (record in the app, play inline; attached audio in Discord)
- [x] Business-chat style support: first message to support gets a greeting card with quick replies
- [x] Safety: card buttons can't dial emergency or outside numbers; only https links; content validated on the server
- [x] Text fallback for platforms without buttons (Matrix, Stoat, Root/relay)
- [x] Already done before: typing indicator, reactions, replies, edit/delete, high-quality media, groups
- [x] Rich cards from the app composer (+ button in a chat > Card with buttons)
- [x] Carousels (2-10 cards side by side; embeds in Discord, text elsewhere)

## 4d. More phone features
- [x] Call waiting + switch between calls
- [x] (attended transfer not tested against a live FreeSWITCH) Call transfer (blind + attended) and 3-way merge
- [x] Call forwarding (to another number, to Discord, or always to voicemail)
- [x] Caller ID name (CNAM) from the user profile / Discord name
- [x] Block numbers, spam reporting
- [x] Do Not Disturb schedule + favorites that can bypass it
- [x] (camera or screen on/off at any time, also in a voice call; Windows, Linux (X11) and Android) Video calls (WebRTC) in the app; screen share (desktop)
- [x] Call recording (with an on-screen notice to both sides)
- [x] Speed dial, favorites, recent calls
- [x] Multiple numbers per account (e.g. personal + Discord-server line)
- [x] (support line menu) IVR menus for server numbers ("Press 1 for support channel...")
- [x] (staff extensions, set in Settings > Admin, dialed in the support menu) Extensions (e.g. +1 ... 555-0100 ext. 12)
- [x] Ringtones + per-contact ringtones
- [x] Number directory / lookup (opt-in)
- [x] (server serves it at /: texts, contacts, voicemail, voice and video calls, screen share) Web client (browser)

## 4e. Multi-platform bridges (not just Discord)
Build the bot as **one core + adapters**, so every platform gets the same features (calls, texts, voicemail, support tickets, `/call`, `/text`, `/link`).
- [x] Core "Bridge API" (internal): `sendText`, `onText`, `ringUser`, `joinVoice`, `audioIn/audioOut stream`, `sendVoicemail`, `buttons/commands`
- [x] Each platform = an adapter plugin that implements what it can; features it can't do turn off automatically (e.g. text-only)
- [x] Linked accounts table: `user_id, platform, platform_user_id, number`, so one number can ring on the app + Discord + Matrix at once (ring all, first to answer wins)
- [x] Per-user setting: which platforms ring / get texts

| Platform | Text | Voice calls | Notes |
|---|---|---|---|
| Discord | ✅ | ✅ (@discordjs/voice) | Done first; reference adapter |
| Root (rootapp) | ✅ (check their bot/app SDK) | ❓ check API | Research what the SDK allows |
| Stoat (formerly Revolt) | ✅ (bot API) | ❓ voice API (LiveKit-based, check) | Open source, self-hostable |
| Matrix | ✅ (matrix-bot-sdk / mautrix) | ✅ via MatrixRTC / Element Call (LiveKit) or legacy 1:1 WebRTC | Best open option; can also run as an **appservice** (a puppet user per phone number) |
| Spacebar | ✅ | ✅ maybe | Discord-API-compatible clone, so reuse the Discord adapter with a custom base URL |
| GameVox | ❓ check bot API | ❓ check (voice-focused app) | Research the bot/developer docs; if there's no API, track it until one exists |
| Forks of Stoat/Matrix/Spacebar | ✅ (reuse parent adapter) | same as parent | Reuse the parent adapter with a custom server URL |
| Fluxer / other Discord clones | ❓ | ❓ | If Discord-API compatible, reuse the Discord adapter |
| Telegram | ✅ | ❌ (bots can't call) | Text + voicemail audio only |
| Mumble / TeamSpeak | ⚠️ | ✅ | Voice-first; a good fit for call bridging |
| Rocket.Chat / Zulip / Slack | ✅ | ❌/limited | Text + support tickets |

- [~] (PCMU 8 kHz pipeline, not Opus end to end) Shared audio pipeline: every adapter converts to/from 48 kHz Opus for FreeSWITCH
- [x] Shared command parser so `/call`, `/text`, `/voicemail`, `/mynumber` work the same everywhere (or `!call` where there are no slash commands)
- [x] Emergency blocklist (1d) + "internal numbers only" enforced in the **core**, not per adapter
- [x] Support tickets can live on any platform (configure which one: Discord channel, Matrix room, Stoat channel...)
- [x] Config: enable/disable each adapter + tokens in `.env` (never commit tokens)
- [x] (GameVox texts only (its voice is Lavalink-only); Root via the generic relay) Order: Discord, then Matrix, then Stoat, then Root, then GameVox, then Spacebar/forks/clones, then the rest
- [x] Docs: "How to write a new adapter" so more platforms can be added later

## 4f. Other devices (smart speakers, desk phones, etc.)
| Device | What's possible | How |
|---|---|---|
| **Real desk phones** (Yealink, Grandstream, Polycom) | ✅ Full calls, voicemail, support line | They speak SIP, so register them directly to FreeSWITCH. Easiest win. |
| **Old home/landline phone** | ✅ Full calls with a real ring + dial tone | ATA adapter (e.g. Grandstream HT801) plugs into the phone and registers via SIP |
| **Home Assistant** | ✅ Notifications, TTS "New text from...", read voicemail, voice commands via Assist; SIP/VoIP integration | Webhook/REST integration + an HA add-on. Most open option. |
| **Alexa (Echo)** | ⚠️ Commands only: "Alexa, ask LocalPhone to read my messages / text Sam / check voicemail / call me back on Discord" | Custom Alexa Skill (ASK) + account linking. **Two-way live calls aren't possible** (skills can't do VoIP) |
| **Google Home / Nest** | ❌ Mostly not possible: Conversational Actions were shut down in 2023 | Use Home Assistant + Google speakers as a TTS/announce target instead |
| **Meta Quest / VR headsets** | ✅ Android build sideloaded (Quest runs Android) | Same Flutter Android app; test the mic/audio permissions |
| **Android TV / Fire TV** | ✅ Texts, notifications, calls with a USB/BT mic | Flutter Android TV build (D-pad UI) |
| **Wear OS watch** | ✅ Notifications, answer/decline, quick replies | Wear OS companion app |
| **Android Auto** | ✅ Calls + read/reply texts by voice | Use Android Telecom (ConnectionService) + MessagingStyle notifications |
| **Raspberry Pi / intercom / door buzzer** | ✅ Door bell calls your number | SIP client (baresip/linphone CLI) on the Pi + a button GPIO |
| **Web browser** | ✅ Full calls/texts | WebRTC web client (later milestone) |
| **iOS / macOS** | ✅ possible later | Flutter supports them; needs CallKit + Apple push (PushKit) |

- [x] Device accounts: a number can have multiple devices (app + desk phone + Echo); "ring all" applies (see 4e)
- [x] SIP device provisioning page: generate SIP username/password/QR per device
- [x] (integrations/alexa) Alexa skill: account linking (OAuth) with the LocalPhone API; intents: ReadMessages, SendText, CheckVoicemail, CallBack
- [x] (integrations/home-assistant) Home Assistant integration: sensors (unread texts, missed calls), services (`localphone.send_text`, `localphone.call`), events (incoming call, so lights can flash)
- [x] Emergency blocklist applies to **all** devices (desk phones/ATA too, enforced on the server)

## 5. Security
- [~] (TLS via Caddy, DTLS-SRTP for WebRTC; desk-phone SRTP optional) TLS/WSS everywhere, SRTP for audio
- [x] Rate limits on calls and texts (anti-spam)
- [x] Block / report users
- [x] Number recycling cooldown when an account is deleted

## 6. Build order (milestones)
1. [x] FreeSWITCH + 2 test numbers (tested on one PC, see the top of this file)
2. [x] DB + auth API + "only internal numbers" dialplan + number generator + hard-coded support line
3. [x] Bot text bridge (both ways): Discord, Matrix, Stoat (Stoat untested live)
4. [x] Flutter app: compiles, analyzer clean, tests pass
5. [x] Bot voice: App calls Discord (not tested with live Discord + FreeSWITCH)
6. [x] Bot voice: Discord calls App (`/call`, callback)
7. [x] Push notifications, voicemail (+ transcription), conference
7b. [x] MMS / group texts, call waiting / transfer / forwarding, video calls
8. [x] Package: Docker images (`.github/workflows/docker.yml`) and Windows/Linux/Android apps (`.github/workflows/app.yml`) built by GitHub Actions; a `v*` tag makes a draft release

## 7. Before the first public release
Things only the owner can do:
- [ ] Linux VPS with a public IP + domain; fill in `.env` and start `docker compose` (section "Docker" in README.md)
- [ ] Android signing key as repository secrets (app/README.md). Keep a backup: without it, installed apps can never be updated
- [ ] Optional: Firebase project (`GOOGLE_SERVICES_JSON` secret + server key). Without it, Android users turn on Settings > Stay connected
- [ ] Optional: Discord bot token
- [ ] Put the global server online at `https://localphone.nekosunevr.co.uk` (the app's default; people can switch to their own server on the login screen)
- [ ] Privacy policy page (app stores require one: the app uses microphone, camera, location and stores messages)

Live test with two phones/PCs, on different networks (Wi-Fi and mobile data):
- [ ] Call both ways, hear each other; hang up from either side; decline goes to voicemail
- [ ] Dial 911 and 999 **in the LocalPhone app only, never on a real phone**: warning, no call. (LocalPhone has no outside line, so this can't reach emergency services)
- [ ] Security: a SIP app without a password can't call, and a login can't register as another number
- [ ] Android with "Stay connected" on, the app swiped away and the screen locked for an hour: it rings, Answer connects the call. Again after restarting the phone
- [ ] Android: during a call, open another app and lock the screen: the other side still hears you (CallService.kt keeps microphone, camera and screen share going)
- [ ] Hold (music plays), blind + attended transfer, merge, call waiting, video, screen share
- [ ] Video through FreeSWITCH (VP8): camera on/off from a voice call, screen share from Android, Windows and Linux, video call between two networks
- [ ] Voicemail: custom greeting, message arrives, deleting it works
- [ ] Discord: text both ways, `/call`, `/voicemail`, `/group thread`
- [ ] Screen reader (TalkBack / Narrator) through login, a call and a text

Open on purpose:
- [ ] GIF picker (needs an API key from a GIF service; GIFs can be attached as files)
- [ ] More countries: France, Germany, Australia, Ireland, Sweden (see 1f)
- [ ] Opus end to end for Discord calls (G.711 today), forced SRTP for desk phones
- [ ] Screen share on Linux Wayland (the WebRTC library only captures X11 today), sharing the computer's sound
- [ ] iOS / macOS
