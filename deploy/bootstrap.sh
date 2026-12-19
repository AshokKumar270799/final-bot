#!/bin/bash
set -euo pipefail
# Run as root on the dedicated Debian 12 observer.
export DEBIAN_FRONTEND=noninteractive
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
cd "$(mktemp -d)"
apt-get update -qq
apt-get install -y -qq curl xz-utils ca-certificates logrotate
base=https://nodejs.org/dist/latest-v24.x
curl -fsSLO "$base/SHASUMS256.txt"
archive=$(awk '/linux-x64.tar.xz$/ { print $2 }' SHASUMS256.txt)
curl -fsSLO "$base/$archive"
grep " $archive$" SHASUMS256.txt | sha256sum -c -
tar -xJf "$archive" --strip-components=1 -C /usr/local
id observer >/dev/null 2>&1 || useradd --system --home-dir /var/lib/observer --shell /usr/sbin/nologin observer
install -d -o observer -g observer -m 700 /var/lib/observer /var/lib/observer/data
install -d -m 750 /var/log/observer
touch /var/log/observer/app.log
cat >/etc/logrotate.d/observer <<'CONFIG'
/var/log/observer/app.log {
 daily
 rotate 4
 compress
 copytruncate
 missingok
 notifempty
}
CONFIG
curl -fsSLO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh
bash add-google-cloud-ops-agent-repo.sh --also-install
cat >/etc/google-cloud-ops-agent/config.yaml <<'CONFIG'
logging:
  receivers:
    observer:
      type: files
      include_paths: [/var/log/observer/app.log]
  processors:
    decode:
      type: parse_json
  service:
    pipelines:
      observer:
        receivers: [observer]
        processors: [decode]
CONFIG
systemctl restart google-cloud-ops-agent
cat >/etc/systemd/system/kite-observer.service <<'UNIT'
[Unit]
Description=Kite private observer
After=network-online.target
Wants=network-online.target
[Service]
User=observer
WorkingDirectory=/var/lib/observer
EnvironmentFile=-/etc/kite-observer.env
ExecStart=/usr/bin/env KITE_OBSERVE_ONLY=1 NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=127.0.0.1 PORT=3000 /usr/local/bin/node --max-old-space-size=384 server.js
Restart=always
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/observer
UMask=0077
StandardOutput=append:/var/log/observer/app.log
StandardError=inherit
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
