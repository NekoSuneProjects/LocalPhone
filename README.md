# LocalPhone

LocalPhone is a private phone network with its own +1 / +44 numbers, for Windows, Linux and Android, and it connects to Discord, Matrix, Stoat, GameVox, Root and other platforms.

**Internal only:** it never connects to the real phone network and **cannot call emergency services**. The numbers come from ranges reserved for fiction, so none of them belong to real people.

| Folder | What |
|---|---|
| [server/](server/) | Core API: numbers, support line, emergency block, texts/MMS/groups, voicemail, settings, push, FreeSWITCH routing, web client at `/` (texts, contacts, voicemail, and calls with video and screen share) |
| [bridge/](bridge/) | Bots: Discord (texts + **voice calls**), GameVox, Spacebar, Matrix, Stoat, generic relay (Root, Fluxer…) |
| [app/](app/) | Flutter app (Windows / Linux / Android) |
| [freeswitch/](freeswitch/) | Call server config (SIP/WebRTC, voicemail, conference, hold music) |
| [integrations/](integrations/) | Home Assistant, Alexa, Root bot guide |
| [deploy/](deploy/) | Docker Compose, Caddy (HTTPS), coturn (TURN), systemd |
| [tools/](tools/) | Sound/icon generators, app build scripts, Windows installer |
| [TODO.md](TODO.md) | Feature checklist and status |

## Quick start (texting, no calls yet)
```sh
cd server && cp .env.example .env    # set LOCALPHONE_SECRET + LOCALPHONE_SERVICE_KEY
npm start                            # http://localhost:8787  (homepage at /, web client at /app)
cd ../bridge && cp .env.example .env # same service key + DISCORD_TOKEN
npm install && npm start
```
For calls, set up FreeSWITCH ([freeswitch/README.md](freeswitch/README.md)) and build the app ([app/README.md](app/README.md)).

## Self-hosted
Everything runs on your own server. No account, token or paid service is needed to make calls, send texts or share video.

| Part | What it is | Outside service? |
|---|---|---|
| Calls, voicemail, conferences | FreeSWITCH, built from its public source code ([freeswitch/build.sh](freeswitch/build.sh)) | No |
| Calls between different networks (STUN/TURN) | coturn, in the Docker stack | No |
| Ringing a closed Android app | App setting **Stay connected**: the app keeps a connection to your server | No |
| Voicemail to text | Whisper on your server (optional) | No |
| HTTPS | Caddy or your own proxy, with a free Let's Encrypt certificate. You need a domain name | Certificate only, no account |
| Google push (Firebase), Discord and other bots | Optional extras. Leave them empty and nothing contacts them | Only if you turn them on |

## Docker
On a Linux server with Docker:
```sh
cp .env.docker.example .env        # fill in: domain and secrets (openssl rand -hex 32)
docker compose up -d --build       # the first build compiles FreeSWITCH, so it takes a while
docker compose logs -f server
```
The stack is server + bridge + FreeSWITCH + coturn (TURN) + Caddy. All data is in `./data`.

| Port on this machine | For | Setting in `.env` |
|---|---|---|
| 8080 TCP | Website, API and app calls (plain http: put an HTTPS proxy in front) | `LOCALPHONE_HTTP_PORT` |
| 16384-16484 UDP | Call sound and video | `RTP_START`, `RTP_END` |
| 3478 UDP/TCP | TURN (calls behind strict networks) | `LOCALPHONE_TURN_PORT` |
| 49160-49200 UDP | TURN relay | fixed |
| 5060 UDP/TCP | Desk phones (leave it closed if you have none) | `LOCALPHONE_SIP_PORT` |

Set `LOCALPHONE_EXTERNAL_IP` to the IP address where the UDP ports reach this machine: the public IP of a VPS, or your home's public IP with those ports forwarded in the router. If you only use it at home, use the machine's LAN IP.

### Behind Nginx Proxy Manager (also on another server)
1. In `.env`: set `LOCALPHONE_DOMAIN` and `LOCALPHONE_SIP_WSS_URL=wss://<your domain>/sip`, and `LOCALPHONE_PROXY_IPS` to the address of the proxy server.
2. In Nginx Proxy Manager add a proxy host: your domain, scheme `http`, the address of the LocalPhone machine, port `8080`. Turn on **Websockets Support** (app calls need it).
3. On the SSL tab choose a certificate and turn on **Force SSL**.
4. On the Advanced tab add:
   ```nginx
   proxy_buffering off;
   proxy_read_timeout 3600s;
   proxy_send_timeout 3600s;
   client_max_body_size 50m;
   ```
5. Let only the proxy server reach port 8080. The link between the two servers is plain http, so use a VPN (WireGuard, Tailscale) if it crosses the internet.

Nginx Proxy Manager's proxy hosts only carry web traffic. The **UDP ports above must reach the LocalPhone machine directly**, otherwise calls connect without sound.

**Cloudflare in front of the domain** works for the website, texts and the call connection. Calls' sound and video do not pass through it: `LOCALPHONE_EXTERNAL_IP` must be the real IP address of this machine.

### Without another proxy
Caddy can do HTTPS itself: set `LOCALPHONE_SITE` to your domain and `LOCALPHONE_HTTP_PORT=80`, turn on the `443:443` line in `docker-compose.yml`, and open ports 80 and 443.

### Let GitHub build the images (optional)
GitHub Actions ([.github/workflows/docker.yml](.github/workflows/docker.yml)) runs the tests, then builds and pushes the images to GitHub Container Registry:

| Image | Built from | Platforms |
|---|---|---|
| `ghcr.io/<owner>/localphone-server` | `Dockerfile` (target `server`) | amd64, arm64 |
| `ghcr.io/<owner>/localphone-bridge` | `Dockerfile` (target `bridge`) | amd64, arm64 |
| `ghcr.io/<owner>/localphone-freeswitch` | `freeswitch/Dockerfile` | amd64 (built from public source code) |

Tags: `latest` (default branch), branch name, `v1.2.3` / `1.2` for git tags `v*`, and a short commit SHA. Pull requests are built but not pushed.

To use them, set the image prefix in `.env`, then:
```sh
docker login ghcr.io                # only if the packages are private (default for new GHCR packages)
docker compose pull && docker compose up -d
```

## Numbers
All numbers are made up: they come from ranges that are kept free for films and TV, so they never belong to a real person.

| Dial | For |
|---|---|
| `*86` (or hold 1; UK also `1571`) | Your voicemail. No PIN needed from your own phone |
| `611` or `0` (UK also `150`) | LocalPhone Support |
| `*43` | Echo test: hear yourself |
| `*3` + room number, for example `*3100` | Conference room |

UK users see UK numbers as `07700 900123`, `020 7946 0123` or `0121 496 0123`, and everybody else as `+44 7700 900123`. US users see `(202) 555-0123`, and everybody else `+1 (202) 555-0123`. Settings > Number format changes this.

## Tests
`npm test` in `server/` (44 tests) and `bridge/` (5 tests), `flutter test` in `app/` (7 tests + 1 that needs a running server).

## Releasing the apps
[.github/workflows/app.yml](.github/workflows/app.yml) tests every push. A git tag like `v1.0.0` also builds Windows (installer + zip), Linux (tar.gz) and Android (APK), and puts them in a **draft** release for you to check and publish. First set the Android signing secrets ([app/README.md](app/README.md)), and go through section 7 of [TODO.md](TODO.md).
