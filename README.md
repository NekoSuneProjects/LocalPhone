# LocalPhone

LocalPhone is a private phone network with its own +1 / +44 numbers, for Windows, Linux and Android, and it connects to Discord, Matrix, Stoat, GameVox, Root and other platforms.

**Internal only:** it never connects to the real phone network and **cannot call emergency services**. The numbers come from ranges reserved for fiction, so none of them belong to real people.

| Folder | What |
|---|---|
| [server/](server/) | Core API: numbers, support line, emergency block, texts/MMS/groups, voicemail, settings, push, FreeSWITCH routing, web client at `/` |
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
npm start                            # http://localhost:8787  (web client at /)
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
| HTTPS | Caddy with a free Let's Encrypt certificate. You need a domain name | Certificate only, no account |
| Google push (Firebase), Discord and other bots | Optional extras. Leave them empty and nothing contacts them | Only if you turn them on |

## Docker
On a Linux server with Docker:
```sh
cp .env.docker.example .env        # fill in: domain and secrets (openssl rand -hex 32)
docker compose up -d --build       # the first build compiles FreeSWITCH, so it takes a while
docker compose logs -f server
```
The stack is server + bridge + FreeSWITCH + coturn (TURN) + Caddy (HTTPS/WSS). It uses host networking because SIP/RTP calls need real ports. Open these ports: 80/443 TCP, 5060 UDP/TCP (desk phones), 3478 UDP/TCP and 49160-49200 UDP (TURN), and 16384-16484 UDP (call audio).

**Home server behind a router:** forward those ports to the server and set `LOCALPHONE_EXTERNAL_IP` to your public IP.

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

## Tests
`npm test` in `server/` (34 tests) and `bridge/` (5 tests), `flutter test` in `app/` (4 tests + 1 that needs a running server).

## Releasing the apps
[.github/workflows/app.yml](.github/workflows/app.yml) tests every push. A git tag like `v1.0.0` also builds Windows (installer + zip), Linux (tar.gz) and Android (APK), and puts them in a **draft** release for you to check and publish. First set the repository variable `LOCALPHONE_URL` and the Android signing secrets ([app/README.md](app/README.md)), and go through section 7 of [TODO.md](TODO.md).
