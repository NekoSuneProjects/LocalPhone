#!/bin/sh
# Builds FreeSWITCH from its public source code. No account, token or paid service is needed.
# Works on Debian 12 (Docker uses it, and it can be run as root on a normal server).
#   ./build.sh           build and install onto this machine
#   DESTDIR=/out ./build.sh   install into a folder instead (used by the Dockerfile)
set -eu
FREESWITCH_TAG="${FREESWITCH_TAG:-v1.11.5}"
SOFIA_TAG="${SOFIA_TAG:-v1.13.20}"
SPANDSP_TAG="${SPANDSP_TAG:-v3.1.2}"
SOUNDS="${SOUNDS:-1.0.53}"
SRC="${SRC:-/usr/src/localphone-freeswitch}"
OUT="${DESTDIR:-}"
unset DESTDIR   # make would read it from the environment
JOBS="${JOBS:-$(nproc)}"
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y --no-install-recommends \
  git ca-certificates curl build-essential automake autoconf libtool libtool-bin pkg-config yasm bison uuid-dev zlib1g-dev \
  libjpeg62-turbo-dev libtiff-dev libncurses-dev libedit-dev libsqlite3-dev libcurl4-openssl-dev libpcre2-dev \
  libspeex-dev libspeexdsp-dev libssl-dev libsrtp2-dev libminiupnpc-dev libnatpmp-dev libopus-dev libsndfile1-dev flite1-dev

mkdir -p "$SRC"
get() { [ -d "$SRC/$3" ] || git -c advice.detachedHead=false clone -q --depth 1 -b "$2" "https://github.com/$1.git" "$SRC/$3"; }
get freeswitch/sofia-sip "$SOFIA_TAG" sofia-sip
get freeswitch/spandsp "$SPANDSP_TAG" spandsp
get signalwire/freeswitch "$FREESWITCH_TAG" freeswitch

# Install for the next build step, and again into OUT for the finished image.
put() { make install; if [ -n "$OUT" ]; then make install DESTDIR="$OUT"; fi; }

cd "$SRC/sofia-sip"
sh autogen.sh
./configure --prefix=/usr --disable-static --without-doxygen --with-glib=no
make -j"$JOBS"; put

cd "$SRC/spandsp"
sh autogen.sh
./configure --prefix=/usr --disable-static
make -j"$JOBS"; put
ldconfig

cd "$SRC/freeswitch"
# Only what LocalPhone uses. mod_signalwire and the other cloud modules are not even compiled.
cat > modules.conf <<'EOF'
applications/mod_commands
applications/mod_conference
applications/mod_db
applications/mod_dptools
applications/mod_expr
applications/mod_hash
applications/mod_spandsp
applications/mod_voicemail
asr_tts/mod_flite
codecs/mod_opus
dialplans/mod_dialplan_xml
endpoints/mod_loopback
endpoints/mod_sofia
event_handlers/mod_event_socket
formats/mod_local_stream
formats/mod_native_file
formats/mod_sndfile
formats/mod_tone_stream
loggers/mod_console
loggers/mod_logfile
say/mod_say_en
xml_int/mod_xml_curl
EOF
[ -x configure ] || ./bootstrap.sh -j
./configure --enable-portable-binary --disable-dependency-tracking \
  --prefix=/usr --localstatedir=/var --sysconfdir=/etc --with-openssl \
  --disable-core-odbc-support --disable-core-pgsql-support
make -j"$JOBS"
make install DESTDIR="$OUT"

# Stock config, unless LocalPhone is already set up here (docker-setup.sh then locks it down) and the spoken voicemail prompts.
if [ -n "$OUT" ] || [ ! -f /etc/freeswitch/dialplan/localphone.xml ]; then
  mkdir -p "$OUT/etc/freeswitch"; cp -a conf/vanilla/. "$OUT/etc/freeswitch/"
fi
mkdir -p "$OUT/usr/share/freeswitch/sounds"
curl -fsSL --retry 3 "https://files.freeswitch.org/releases/sounds/freeswitch-sounds-en-us-callie-8000-$SOUNDS.tar.gz" \
  | tar -xz --no-same-owner -C "$OUT/usr/share/freeswitch/sounds"
echo "FreeSWITCH $FREESWITCH_TAG built"
