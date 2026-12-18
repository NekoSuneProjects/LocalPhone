# FreeSWITCH setup (Linux server)

FreeSWITCH handles the audio for calls. The LocalPhone server decides **where** every call goes: internal numbers, support, voicemail, or blocked. It does this through `mod_xml_curl`.

## Easiest: Docker
`freeswitch/Dockerfile` builds a ready-made, locked-down image: no outside lines, demo users removed, and LocalPhone config and hold music included. It compiles FreeSWITCH from its public source code, so you need no account or token. The root `docker-compose.yml` builds and runs it. The container settings come from env vars: `LOCALPHONE_SERVICE_KEY`, `LOCALPHONE_SERVER_URL`, `LOCALPHONE_SIP_DOMAIN`, `LOCALPHONE_ESL_PASSWORD`, `LOCALPHONE_BOT_IPS`, `LOCALPHONE_EXTERNAL_IP` (home server behind a router), `RTP_START` and `RTP_END`.

## Manual install (Debian 12)
> **Security:** the stock config ships demo users **1000-1019 with password `1234`**. Delete `/etc/freeswitch/directory/default/*.xml` and change `default_password` in `vars.xml`. LocalPhone provides every login itself.
1. Run `sudo sh build.sh`. It downloads the public source code, builds it and installs it. Then create the user: `sudo useradd --system --user-group freeswitch`.
2. Make sure these modules load (`autoload_configs/modules.conf.xml`): `mod_xml_curl`, `mod_sofia`, `mod_voicemail`, `mod_flite`, `mod_opus`, `mod_tone_stream`, `mod_local_stream`, `mod_spandsp`. Remove `mod_signalwire` and `mod_verto`: they are not built. After you copied the configs below, `sudo sh docker-setup.sh` does this step, removes the demo users and outside lines, and sets up the hold music.

## Copy the configs from this folder
| File | Goes to |
|---|---|
| `autoload_configs/xml_curl.conf.xml` | `/etc/freeswitch/autoload_configs/` (set `SERVICE_KEY`) |
| `dialplan/localphone.xml` | `/etc/freeswitch/dialplan/` (fallback when the server is down) |
| `sip_profiles/localphone.xml` (apps, desk phones) and `sip_profiles/lp-bot.xml` (Discord bot) | `/etc/freeswitch/sip_profiles/` |

Then:
- In `vars.xml`, set `domain=YOUR_SIP_DOMAIN`. It must equal the server's `LOCALPHONE_SIP_DOMAIN`.
- **Remove** `sip_profiles/external.xml` and any gateways, so there is no route to the real phone network.
- Put a TLS cert for WSS in `/etc/freeswitch/tls/wss.pem` (cert + key, e.g. from Let's Encrypt).
- Open the firewall: 5060 UDP/TCP (desk phones), 7443 TCP (apps), 16384-32768 UDP (audio).
- Run `fs_cli -x "reload mod_xml_curl"` and `fs_cli -x "sofia profile localphone restart"`.

## Test
1. In the app, get SIP credentials (`POST /api/sip/credentials`).
2. Log in with Linphone or MicroSIP: user = number digits (e.g. `12025550142`), domain = your SIP domain.
3. Dial `202-555-0101`, the echo test. You should hear yourself.
4. Dial `911`. You should hear the warning and the call must hang up.

## Hold music and voicemail greetings
- Copy `sounds/music/` to `/usr/share/freeswitch/sounds/music/localphone/` and use the `moh` block from `autoload_configs/local_stream.lp.xml`.
- To upload hold music in the app, set the server's `LOCALPHONE_MOH_DIR` to that `8000` folder.
- For custom voicemail greetings, set `LOCALPHONE_GREETING_DIR` to a folder the server can write and FreeSWITCH can read, under the same path.
- Docker does all of this for you.

## Discord voice calls
1. Add the `lp-bot` list from `autoload_configs/acl.conf.lp-bot.xml` to `acl.conf.xml`, then run `fs_cli -x reloadacl`.
2. Server `.env`: set `LOCALPHONE_BOT_SIP=<bot-ip>:5070` and `LOCALPHONE_BOT_IPS=<bot-ip>`.
3. Bridge `.env`: set `VOICE_FREESWITCH_HOST`, `VOICE_PUBLIC_HOST=<bot-ip>`, `VOICE_SIP_PORT=5070`.
4. The bot calls FreeSWITCH on port **5062**, its own entrance without a password. Never open 5062 to the internet. If the bot runs on another machine, change the two `127.0.0.1` in `sip_profiles/lp-bot.xml` to this server's address (Docker does this from `LOCALPHONE_BOT_IPS`).
5. Open UDP 5062, 5070 and the bot's RTP ports between the bot and FreeSWITCH. Keep them on the same LAN/VPN if possible.

Calls to a Discord-linked number ring the app **and** Discord at the same time. In Discord, `/call <number>` while in a voice channel calls out, and `/hangup` ends the call.

## Desk phones / old home phones (ATA)
Use the same SIP login: server = your FreeSWITCH IP, port 5060.

## NAT / internet calls
Run **coturn** (TURN/STUN server) on the same machine for app users behind strict NAT. The Docker stack includes it. LocalPhone uses no outside STUN server.
