# LocalPhone FreeSWITCH image, built from the public source code. No account, token or paid service needed.
#   docker build -t localphone-freeswitch freeswitch/
FROM debian:bookworm-slim AS build
COPY build.sh /usr/local/bin/build.sh
RUN DESTDIR=/out sh /usr/local/bin/build.sh

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates openssl libuuid1 zlib1g libjpeg62-turbo libtiff6 libncurses6 libedit2 libsqlite3-0 libcurl4 libpcre2-8-0 \
      libspeex1 libspeexdsp1 libssl3 libsrtp2-1 libminiupnpc17 libnatpmp1 libopus0 libsndfile1 libflite1 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 freeswitch && useradd --uid 1000 --gid 1000 --no-create-home --home-dir /var/lib/freeswitch --shell /usr/sbin/nologin freeswitch
COPY --from=build /out/usr/ /usr/
COPY --from=build /out/etc/freeswitch/ /etc/freeswitch/
RUN ldconfig

# (user 1000 = the same as "node" in the server image: both work with the voicemail and hold-music folders)

# LocalPhone configuration
COPY autoload_configs/xml_curl.conf.xml /etc/freeswitch/autoload_configs/xml_curl.conf.xml
COPY dialplan/localphone.xml /etc/freeswitch/dialplan/localphone.xml
COPY sip_profiles/ /etc/freeswitch/sip_profiles/
COPY sounds/music/ /usr/share/freeswitch/sounds/music/localphone/
COPY docker-setup.sh docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-setup.sh /usr/local/bin/docker-entrypoint.sh && /usr/local/bin/docker-setup.sh

# 5060 SIP (desk phones/ATAs + Discord bot), 5066 WS (behind a TLS proxy), 7443 WSS, RTP range. ESL 8021 stays on 127.0.0.1.
EXPOSE 5060/udp 5060/tcp 5066/tcp 7443/tcp 16384-16484/udp
VOLUME ["/var/lib/freeswitch/storage", "/var/lib/freeswitch/recordings"]
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["freeswitch", "-u", "freeswitch", "-g", "freeswitch", "-nonat", "-nf", "-nc"]
