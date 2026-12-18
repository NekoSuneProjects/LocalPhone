#!/bin/sh
# Runs once at image build time: turns the stock "vanilla" config into LocalPhone's locked-down setup.
set -eu
cd /etc/freeswitch

# No route to the real phone network: drop the stock SIP profiles (and any gateways in them).
rm -f sip_profiles/internal.xml sip_profiles/internal-ipv6.xml sip_profiles/external.xml sip_profiles/external-ipv6.xml
rm -rf sip_profiles/external sip_profiles/external-ipv6 sip_profiles/internal

# Stock dialplans are not used (all calls land in the "localphone" context).
rm -f dialplan/default.xml dialplan/public.xml dialplan/features.xml dialplan/skinny-patterns.xml
rm -rf dialplan/default dialplan/public dialplan/skinny-patterns

# SECURITY: the stock config ships demo users 1000-1019 with password 1234. All logins come from LocalPhone.
rm -f directory/default/*.xml
RANDOM_PW="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
sed -i -E "s#data=\"default_password=[^\"]*\"#data=\"default_password=disabled-$RANDOM_PW\"#" vars.xml

# Never ask an outside server for our address (the stock config uses stun.freeswitch.org).
sed -i -E 's#cmd="stun-set" data="(external_(rtp|sip)_ip)=[^"]*"#cmd="set" data="\1=$${local_ip_v4}"#' vars.xml

# Load only the modules LocalPhone needs: nothing that talks to a cloud service.
{
  echo '<configuration name="modules.conf" description="LocalPhone modules"><modules>'
  for m in console logfile xml_curl event_socket sofia loopback commands conference db dptools expr hash voicemail \
           dialplan_xml spandsp opus sndfile native_file local_stream tone_stream flite say_en; do
    echo "  <load module=\"mod_$m\"/>"
  done
  echo '</modules></configuration>'
} > autoload_configs/modules.conf.xml

# Hold music: LocalPhone's own generated tracks as "moh".
cat > autoload_configs/local_stream.conf.xml <<'EOF'
<configuration name="local_stream.conf" description="LocalPhone hold music">
  <directory name="moh" path="$${sounds_dir}/music/localphone/8000">
    <param name="rate" value="8000"/>
    <param name="shuffle" value="true"/>
    <param name="channels" value="1"/>
    <param name="interval" value="20"/>
    <param name="timer-name" value="soft"/>
  </directory>
</configuration>
EOF

# Trusted Discord-bot ACL (localhost by default; more IPs via LOCALPHONE_BOT_IPS at start).
sed -i 's#</network-lists>#  <list name="lp-bot" default="deny"><node type="allow" cidr="127.0.0.1/32"/></list>\n  <list name="lp-esl" default="deny"><node type="allow" cidr="127.0.0.1/32"/></list>\n  <list name="lp-none" default="deny"></list>\n  </network-lists>#' autoload_configs/acl.conf.xml

DIRS="/var/lib/freeswitch /var/log/freeswitch /var/run/freeswitch /var/cache/freeswitch"
mkdir -p $DIRS /var/lib/freeswitch/storage /var/lib/freeswitch/recordings /var/lib/freeswitch/db /etc/freeswitch/tls
chown -R freeswitch:freeswitch /etc/freeswitch $DIRS /usr/share/freeswitch/sounds/music/localphone
echo "LocalPhone FreeSWITCH config prepared"
