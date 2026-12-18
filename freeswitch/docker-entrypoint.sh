#!/bin/sh
# Fills the LocalPhone FreeSWITCH config from environment variables at container start.
#   LOCALPHONE_SERVICE_KEY   (required) same as the server's LOCALPHONE_SERVICE_KEY
#   LOCALPHONE_SERVER_URL    default http://127.0.0.1:8787
#   LOCALPHONE_SIP_DOMAIN    default localphone.local (must equal the server's LOCALPHONE_SIP_DOMAIN)
#   LOCALPHONE_ESL_PASSWORD  (set it!) ESL listens on 127.0.0.1 only
#   LOCALPHONE_BOT_IPS       extra IPs/CIDRs for the Discord bot (comma separated), e.g. 172.18.0.5
#   LOCALPHONE_MOH_DIR       hold-music folder shared with the server (optional)
#   LOCALPHONE_EXTERNAL_IP   the IP phones use to reach this machine: needed in a Docker network or behind a router
#   LOCALPHONE_ESL_ALLOW     IP of the LocalPhone server if it is not on this machine/in this container
#   LOCALPHONE_WS_LISTEN     "all" = app calls (port 5066) may come from a proxy in another container
#   RTP_START / RTP_END      RTP port range (default 16384-16484)
set -eu
C=/etc/freeswitch
: "${LOCALPHONE_SERVICE_KEY:?Set LOCALPHONE_SERVICE_KEY}"
# Keys/passwords go into XML attributes: only allow safe characters (generate with: openssl rand -hex 32).
for v in "$LOCALPHONE_SERVICE_KEY" "${LOCALPHONE_ESL_PASSWORD:-ClueCon}"; do
  case "$v" in *[!A-Za-z0-9._~-]*) echo "LOCALPHONE_SERVICE_KEY / LOCALPHONE_ESL_PASSWORD may only contain A-Z a-z 0-9 . _ ~ -" >&2; exit 1 ;; esac
done
# /run can be empty after a restart
mkdir -p /var/run/freeswitch && chown freeswitch:freeswitch /var/run/freeswitch
URL="${LOCALPHONE_SERVER_URL:-http://127.0.0.1:8787}"
DOMAIN="${LOCALPHONE_SIP_DOMAIN:-localphone.local}"
ESL="${LOCALPHONE_ESL_PASSWORD:-ClueCon}"
RS="${RTP_START:-16384}"
RE="${RTP_END:-16484}"

# escape for the right-hand side of sed s|..|..|
esc() { printf '%s' "$1" | sed 's/[&|\\]/\\&/g'; }

sed -i -E "s|value=\"[^\"]*/api/fs/xml\"|value=\"$(esc "$URL")/api/fs/xml\"|" "$C/autoload_configs/xml_curl.conf.xml"
sed -i -E "s|value=\"freeswitch:[^\"]*\"|value=\"freeswitch:$(esc "$LOCALPHONE_SERVICE_KEY")\"|" "$C/autoload_configs/xml_curl.conf.xml"
sed -i -E "s|data=\"domain=[^\"]*\"|data=\"domain=$(esc "$DOMAIN")\"|" "$C/vars.xml"
sed -i -E "s|(<param name=\"password\" value=\")[^\"]*\"|\1$(esc "$ESL")\"|" "$C/autoload_configs/event_socket.conf.xml"
sed -i -E "s|(<param name=\"listen-ip\" value=\")[^\"]*\"|\1127.0.0.1\"|" "$C/autoload_configs/event_socket.conf.xml"
# RTP range (stock lines are commented out: replace commented or not)
sed -i -E "s|(<!-- *)?<param name=\"rtp-start-port\" value=\"[^\"]*\"/>( *-->)?|<param name=\"rtp-start-port\" value=\"$RS\"/>|" "$C/autoload_configs/switch.conf.xml"
sed -i -E "s|(<!-- *)?<param name=\"rtp-end-port\" value=\"[^\"]*\"/>( *-->)?|<param name=\"rtp-end-port\" value=\"$RE\"/>|" "$C/autoload_configs/switch.conf.xml"

# The server controls FreeSWITCH through port 8021: only this machine, or the one address given here.
if [ -n "${LOCALPHONE_ESL_ALLOW:-}" ]; then
  case "$LOCALPHONE_ESL_ALLOW" in *[!0-9.]*) echo "LOCALPHONE_ESL_ALLOW must be an IP address" >&2; exit 1 ;; esac
  [ "$ESL" != "ClueCon" ] || { echo "Set LOCALPHONE_ESL_PASSWORD" >&2; exit 1; }
  sed -i -E "s|(<param name=\"listen-ip\" value=\")[^\"]*\"|\10.0.0.0\"|" "$C/autoload_configs/event_socket.conf.xml"
  sed -i -E 's|<!-- *(<param name="apply-inbound-acl" value=")[^"]*("/>) *-->|\1lp-esl\2|' "$C/autoload_configs/event_socket.conf.xml"
  grep -q "$LOCALPHONE_ESL_ALLOW/32" "$C/autoload_configs/acl.conf.xml" || \
    sed -i "s|<list name=\"lp-esl\" default=\"deny\">|&<node type=\"allow\" cidr=\"$LOCALPHONE_ESL_ALLOW/32\"/>|" "$C/autoload_configs/acl.conf.xml"
fi
if [ "${LOCALPHONE_WS_LISTEN:-}" = all ]; then
  sed -i 's|name="ws-binding" value="127.0.0.1:5066"|name="ws-binding" value=":5066"|' "$C/sip_profiles/localphone.xml"
fi

# Give phones the address they can reach, not the one inside Docker or behind the router. App calls arrive through the
# local web proxy and would look like "local network" to FreeSWITCH, so that exception is switched off (lp-none).
if [ -n "${LOCALPHONE_EXTERNAL_IP:-}" ]; then
  case "$LOCALPHONE_EXTERNAL_IP" in *[!0-9a-fA-F.:]*) echo "LOCALPHONE_EXTERNAL_IP must be an IP address" >&2; exit 1 ;; esac
  sed -i -E "s#(name=\"ext-(sip|rtp)-ip\" value=\")[^\"]*\"#\1$LOCALPHONE_EXTERNAL_IP\"#" "$C/sip_profiles/localphone.xml"
  sed -i 's#name="local-network-acl" value="localnet.auto"#name="local-network-acl" value="lp-none"#' "$C/sip_profiles/localphone.xml"
fi

# Your own certificate (optional). Without one FreeSWITCH makes its own, so this folder must stay writable.
mkdir -p "$C/tls"
cp /etc/localphone/tls/*.pem "$C/tls/" 2>/dev/null || true
chown -R freeswitch:freeswitch "$C/tls"
# Docker creates ./data/... folders as root.
for d in /var/lib/freeswitch/storage /var/lib/freeswitch/recordings ${LOCALPHONE_MOH_DIR:-}; do
  if [ -d "$d" ]; then chown -R freeswitch:freeswitch "$d"; fi
done

# Hold music on a volume shared with the server, so admins can upload tracks in the app.
if [ -n "${LOCALPHONE_MOH_DIR:-}" ] && [ -d "$LOCALPHONE_MOH_DIR" ]; then
  cp -n /usr/share/freeswitch/sounds/music/localphone/8000/*.wav "$LOCALPHONE_MOH_DIR/" 2>/dev/null || true
  chown -R freeswitch:freeswitch "$LOCALPHONE_MOH_DIR"
  sed -i -E "s|(<directory name=\"moh\" path=\")[^\"]*\"|\1$(esc "$LOCALPHONE_MOH_DIR")\"|" "$C/autoload_configs/local_stream.conf.xml"
fi

# Extra trusted bot IPs (only added once)
if [ -n "${LOCALPHONE_BOT_IPS:-}" ] && ! grep -q 'lp-bot-extra' "$C/autoload_configs/acl.conf.xml"; then
  NODES=""
  # The bot runs on another machine: its private entrance (port 5062) must listen on the network too.
  if [ "$LOCALPHONE_BOT_IPS" != "127.0.0.1" ]; then
    sed -i 's#value="127.0.0.1"#value="$${local_ip_v4}"#' "$C/sip_profiles/lp-bot.xml"
  fi
  for ip in $(echo "$LOCALPHONE_BOT_IPS" | tr ',' ' '); do
    case "$ip" in
      *[!0-9./]*) echo "Ignoring invalid LOCALPHONE_BOT_IPS entry: $ip" >&2; continue ;;
      */*) ;;
      *) ip="$ip/32" ;;
    esac
    NODES="$NODES<node type=\"allow\" cidr=\"$ip\"/><!-- lp-bot-extra -->"
  done
  sed -i "s|<list name=\"lp-bot\" default=\"deny\">|<list name=\"lp-bot\" default=\"deny\">$NODES|" "$C/autoload_configs/acl.conf.xml"
fi

[ "$ESL" = "ClueCon" ] && echo "WARNING: LOCALPHONE_ESL_PASSWORD is the default - set a real password" >&2
echo "LocalPhone FreeSWITCH: server=$URL domain=$DOMAIN (internal network only, no outside lines)"
exec "$@"
