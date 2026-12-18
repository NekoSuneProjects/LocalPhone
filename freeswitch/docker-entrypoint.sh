#!/bin/sh
# Fills the LocalPhone FreeSWITCH config from environment variables at container start.
#   LOCALPHONE_SERVICE_KEY   (required) same as the server's LOCALPHONE_SERVICE_KEY
#   LOCALPHONE_SERVER_URL    default http://127.0.0.1:8787
#   LOCALPHONE_SIP_DOMAIN    default localphone.local (must equal the server's LOCALPHONE_SIP_DOMAIN)
#   LOCALPHONE_ESL_PASSWORD  (set it!) ESL listens on 127.0.0.1 only
#   LOCALPHONE_BOT_IPS       extra IPs/CIDRs for the Discord bot (comma separated), e.g. 172.18.0.5
#   LOCALPHONE_MOH_DIR       hold-music folder shared with the server (optional)
#   LOCALPHONE_EXTERNAL_IP   your public IP, only if this machine is behind a router (home server)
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

# Behind a router: give apps and desk phones outside the house the public address (people on the LAN still get the local one).
if [ -n "${LOCALPHONE_EXTERNAL_IP:-}" ]; then
  case "$LOCALPHONE_EXTERNAL_IP" in *[!0-9a-fA-F.:]*) echo "LOCALPHONE_EXTERNAL_IP must be an IP address" >&2; exit 1 ;; esac
  sed -i -E "s#(name=\"ext-(sip|rtp)-ip\" value=\")[^\"]*\"#\1$LOCALPHONE_EXTERNAL_IP\"#" "$C/sip_profiles/localphone.xml"
fi

# Your own certificate (optional). Without one FreeSWITCH makes its own, so this folder must stay writable.
mkdir -p "$C/tls"
cp /etc/localphone/tls/*.pem "$C/tls/" 2>/dev/null || true
chown -R freeswitch:freeswitch "$C/tls"

# Hold music on a volume shared with the server, so admins can upload tracks in the app.
if [ -n "${LOCALPHONE_MOH_DIR:-}" ] && [ -d "$LOCALPHONE_MOH_DIR" ]; then
  cp -n /usr/share/freeswitch/sounds/music/localphone/8000/*.wav "$LOCALPHONE_MOH_DIR/" 2>/dev/null || true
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
