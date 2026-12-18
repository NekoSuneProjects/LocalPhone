# LocalPhone Server

Core server for LocalPhone: an internal-only phone network that never connects to the real phone network or emergency services.

Requires Node 24 or newer. There are no dependencies to install: Node runs the TypeScript directly and SQLite is built in.

```sh
cp .env.example .env   # set LOCALPHONE_SECRET
npm start              # http://localhost:8787
npm test
```

## API
| Method | Path | Auth | What |
|---|---|---|---|
| GET | `/api/plans` | - | Enabled countries, ranges, support lines, short codes |
| POST | `/api/register` | - | `{username, password, country?, area?}`: creates the account and auto-generates a number |
| POST | `/api/login` | - | `{username, password}` returns `{token}` |
| GET | `/api/me` | ✅ | Profile + numbers |
| GET | `/api/numbers/suggest?country=&area=` | ✅ | 5 random free numbers |
| POST | `/api/numbers/generate` | ✅ | `{country?, area?}`: random extra number |
| POST | `/api/numbers/claim` | ✅ | `{e164}`: pick a suggested number |
| POST | `/api/numbers/release` | ✅ | `{e164}`: give up an extra number for good |
| POST | `/api/numbers/burn` | ✅ | swap your number for a new one, once per 30 days; the old one is retired for good |
| POST | `/api/staff/flag` | staff | `{number, warning: scam\|abuse\|null}`: warn everyone about a number |
| POST | `/api/admin/verify` | admin | `{number, name}`: verified business name |
| POST | `/api/dial/check` | optional | `{input}`: **the** routing decision for the app, bots and FreeSWITCH (`internal` / `support` / `echo` / `voicemail` / `emergency` / `invalid`) |
| POST | `/api/messages` | ✅ | `{to, body, from?}`: send a text |
| GET | `/api/messages?with=` | ✅ | Inbox / thread |
| GET | `/api/events` | ✅ (or `?token=`) | Live events (Server-Sent Events): `message.new`, `voicemail.new`, `call.missed` |
| POST | `/api/messages/:id/read` | ✅ | Mark read |
| POST | `/api/link/code` · GET `/api/linked` | ✅ | 6-digit code for `/link` in Discord/Matrix/Stoat |
| POST | `/api/sip/credentials` | ✅ | SIP login for the app/desk phone, the same on every device; `{reset:true}` makes a new one and logs the others out |
| GET | `/api/voicemail` · `/api/voicemail/:id/audio` | ✅ | Voicemail list / audio; POST `/:id/heard`, `/:id/delete` |
| POST | `/api/account/password`, `/api/account/delete` | ✅ | `{password, newPassword}` / `{password}` |
| GET/POST | `/api/voicemail/greeting` | ✅ | Custom greeting (16-bit PCM WAV body); POST `/api/voicemail/greeting/delete` |
| GET/POST | `/api/blocks`, `/api/blocks/remove` | ✅ | Block numbers (texts + calls) |
| POST | `/api/admin/role`, `/api/admin/number/{reserve,assign,revoke}` | admin | Staff roles, vanity numbers |
| GET/POST | `/api/admin/users?q=`, `/api/admin/extension`, `/api/admin/hold-music` | admin | Find people, support extensions, hold-music upload |
| GET | `/api/admin/usage`, `/api/admin/blocked-attempts` | admin | Pool usage per area code, emergency attempt counts |
| POST | `/api/bridge/*` | service key | Used by the bot bridge (register, link, unlink, me, messages, inbox, dial/check, support/reply), plus GET `/api/bridge/events` |
| POST | `/api/fs/xml` | service key (Basic) | FreeSWITCH mod_xml_curl: dialplan + SIP directory |

Admins: put usernames in `LOCALPHONE_ADMIN_USERS`. Rate limits: 10 logins/min per IP, 30 texts/min, 60 dial checks/min.

Auth uses `Authorization: Bearer <token>`.

## Layout
- `src/numbering/plans.ts`: +1 / +44 fictional ranges, support lines and short codes
- `src/numbering/emergency.ts`: emergency blocklist and normalizer
- `src/numbering/numbers.ts`: dial resolution and number generator
- `src/db.ts`: SQLite schema and atomic number claiming
- `src/app.ts`: HTTP API
