# LocalPhone images (multi-stage). Build one with --target:
#   docker build --target server -t localphone-server .
#   docker build --target bridge -t localphone-bridge .
# Node 24 runs the TypeScript directly - no build step needed.

FROM node:24-slim AS base
ENV NODE_ENV=production
WORKDIR /opt/localphone

# ---------------- server: API, numbering, FreeSWITCH routing, web client ----------------
FROM base AS server
COPY server/package.json server/
COPY server/src server/src
COPY server/web server/web
WORKDIR /opt/localphone/server
# greetings + hold music are shared with the FreeSWITCH container (same paths there)
RUN mkdir -p /data/media /srv/localphone/greetings /srv/localphone/moh && chown -R node:node /data /srv/localphone
ENV LOCALPHONE_PORT=8787 \
    LOCALPHONE_DB=/data/localphone.db \
    LOCALPHONE_MEDIA_DIR=/data/media \
    LOCALPHONE_GREETING_DIR=/srv/localphone/greetings \
    LOCALPHONE_MOH_DIR=/srv/localphone/moh
VOLUME ["/data"]
EXPOSE 8787
COPY --chmod=755 deploy/run-as-node.sh /usr/local/bin/run-as-node
ENV DATA_DIRS="/data /srv/localphone/greetings /srv/localphone/moh"
ENTRYPOINT ["run-as-node"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LOCALPHONE_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]

# ---------------- bridge: Discord/GameVox/Spacebar/Matrix/Stoat bots + relay ----------------
FROM base AS bridge-deps
COPY bridge/package.json bridge/package-lock.json bridge/
RUN cd bridge && npm ci --omit=dev && npm cache clean --force

FROM base AS bridge
COPY --from=bridge-deps /opt/localphone/bridge/node_modules bridge/node_modules
COPY bridge/package.json bridge/
COPY bridge/src bridge/src
WORKDIR /opt/localphone/bridge
RUN mkdir -p data && chown node:node data
VOLUME ["/opt/localphone/bridge/data"]
# 5070/udp = SIP for Discord voice, 8790 = generic relay (Root, Fluxer...)
EXPOSE 5070/udp 8790
COPY --chmod=755 deploy/run-as-node.sh /usr/local/bin/run-as-node
ENV DATA_DIRS=/opt/localphone/bridge/data
ENTRYPOINT ["run-as-node"]
CMD ["node", "src/main.ts"]
