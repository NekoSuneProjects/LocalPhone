# LocalPhone FreeSWITCH image (Debian 12 + official SignalWire packages + LocalPhone config).
# The packages need a free SignalWire token: it is passed as a BuildKit secret and never stored in the image.
#   echo "$SIGNALWIRE_TOKEN" > /tmp/sw_token
#   docker build --secret id=signalwire_token,src=/tmp/sw_token -t localphone-freeswitch freeswitch/
FROM debian:bookworm-slim

RUN --mount=type=secret,id=signalwire_token,required=true \
    set -eu; \
    TOKEN="$(cat /run/secrets/signalwire_token)"; \
    apt-get update; \
    apt-get install -y --no-install-recommends gnupg2 wget lsb-release ca-certificates; \
    wget -q --http-user=signalwire --http-password="$TOKEN" \
      -O /usr/share/keyrings/signalwire-freeswitch-repo.gpg \
      https://freeswitch.signalwire.com/repo/deb/debian-release/signalwire-freeswitch-repo.gpg; \
    echo "machine freeswitch.signalwire.com login signalwire password $TOKEN" > /etc/apt/auth.conf; \
    chmod 600 /etc/apt/auth.conf; \
    echo "deb [signed-by=/usr/share/keyrings/signalwire-freeswitch-repo.gpg] https://freeswitch.signalwire.com/repo/deb/debian-release/ $(lsb_release -sc) main" \
      > /etc/apt/sources.list.d/freeswitch.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      freeswitch freeswitch-conf-vanilla freeswitch-mod-commands freeswitch-mod-console freeswitch-mod-logfile \
      freeswitch-mod-sofia freeswitch-mod-dialplan-xml freeswitch-mod-xml-curl freeswitch-mod-event-socket \
      freeswitch-mod-voicemail freeswitch-mod-conference freeswitch-mod-dptools freeswitch-mod-expr \
      freeswitch-mod-flite freeswitch-mod-tone-stream freeswitch-mod-local-stream freeswitch-mod-sndfile \
      freeswitch-mod-native-file freeswitch-mod-opus freeswitch-mod-db freeswitch-mod-hash freeswitch-mod-say-en \
      freeswitch-sounds-en-us-callie; \
    rm -f /etc/apt/auth.conf /etc/apt/sources.list.d/freeswitch.list; \
    apt-get purge -y wget gnupg2; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*; \
    cp -a /usr/share/freeswitch/conf/vanilla/. /etc/freeswitch/

# LocalPhone configuration
COPY autoload_configs/xml_curl.conf.xml /etc/freeswitch/autoload_configs/xml_curl.conf.xml
COPY dialplan/localphone.xml /etc/freeswitch/dialplan/localphone.xml
COPY sip_profiles/localphone.xml /etc/freeswitch/sip_profiles/localphone.xml
COPY sounds/music/ /usr/share/freeswitch/sounds/music/localphone/
COPY docker-setup.sh /usr/local/bin/docker-setup.sh
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-setup.sh /usr/local/bin/docker-entrypoint.sh && /usr/local/bin/docker-setup.sh

# 5060 SIP (desk phones/ATAs + Discord bot), 5066 WS (behind a TLS proxy), 7443 WSS, RTP range. ESL 8021 stays on 127.0.0.1.
EXPOSE 5060/udp 5060/tcp 5066/tcp 7443/tcp 16384-16484/udp
VOLUME ["/var/lib/freeswitch/storage", "/var/lib/freeswitch/recordings"]
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["freeswitch", "-u", "freeswitch", "-g", "freeswitch", "-nonat", "-nf", "-nc"]
