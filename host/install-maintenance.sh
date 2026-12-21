#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${EUID}" -eq 0 ]] || exit 1
source_dir="$(dirname "$(readlink -f "$0")")"
# Run from a root-owned release extraction, never the runtime user's checkout.
apt-get -o DPkg::Lock::Timeout=300 install -y -qq python3 python3-apt unattended-upgrades
install -d -o root -g root -m 755 /usr/local/lib/halfcloud-maintenance
install -d -o root -g root -m 700 /var/lib/halfcloud-maintenance
install -o root -g root -m 644 "${source_dir}/maintenance.py" /usr/local/lib/halfcloud-maintenance/maintenance.py
install -o root -g root -m 644 "${source_dir}/security.conf" /usr/local/lib/halfcloud-maintenance/security.conf
cat > /etc/systemd/system/halfcloud-maintenance.socket <<'EOF'
[Unit]
Description=HalfCloud constrained host maintenance socket
[Socket]
ListenStream=/run/halfcloud-maintenance.sock
SocketUser=root
SocketGroup=halfcloudrunner
SocketMode=0660
RemoveOnStop=true
[Install]
WantedBy=sockets.target
EOF
cat > /etc/systemd/system/halfcloud-maintenance.service <<'EOF'
[Unit]
Description=HalfCloud maintenance policy and status
Requires=halfcloud-maintenance.socket
After=halfcloud-maintenance.socket
[Service]
ExecStart=/usr/bin/python3 -I /usr/local/lib/halfcloud-maintenance/maintenance.py
User=root
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/halfcloud-maintenance /var/cache/apt /var/log -/run/log/journal -/var/lib/systemd/coredump
RestrictAddressFamilies=AF_UNIX
Restart=on-failure
EOF
cat > /etc/systemd/system/halfcloud-maintenance-job.service <<'EOF'
[Unit]
Description=HalfCloud daily Ubuntu maintenance
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/lib/halfcloud-maintenance/maintenance.py --daily
User=root
TimeoutStartSec=5h
EOF
cat > /etc/systemd/system/halfcloud-maintenance-job.timer <<'EOF'
[Unit]
Description=Daily HalfCloud update checks and opt-in package updates
[Timer]
OnCalendar=*-*-* 04:00:00
RandomizedDelaySec=1h
AccuracySec=1s
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now halfcloud-maintenance.socket halfcloud-maintenance-job.timer
systemctl try-restart halfcloud-maintenance.service
if [[ ! -f /var/lib/halfcloud-maintenance/status.json ]]; then
  systemctl start --no-block halfcloud-maintenance-job.service
fi
