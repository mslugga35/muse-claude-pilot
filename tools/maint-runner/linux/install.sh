#!/bin/bash
# Linux reference: ONE-TIME owner setup (root). The analogue of setup-maint.ps1 on Windows.
#   sudo bash tools/maint-runner/linux/install.sh <MACHINE>        install
#   sudo bash tools/maint-runner/linux/install.sh <MACHINE> --remove
# Creates the system user museops-maint (no login shell), installs the code root-owned under /opt/museops/maint, the data
# folders under /var/lib/museops/maint (state: broker-writable; secure: root only), the policy, the sudoers rule (validated
# with visudo before it is put in place), the read-only board key (one hidden prompt) for both the broker and maint-op,
# and enables the timer. Linux implements Restart-WorkerTask; the other operations answer "not implemented" (fail closed).
set -euo pipefail
M="${1:?machine name, e.g. PC3}"; [[ "$M" =~ ^[A-Za-z0-9-]{2,32}$ ]] || { echo "bad machine name"; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
SRC="$(cd "$(dirname "$0")/../.." && pwd)" # tools/
if [ "${2:-}" = "--remove" ]; then
  systemctl disable --now museops-maint.timer 2>/dev/null || true
  rm -f /etc/systemd/system/museops-maint.service /etc/systemd/system/museops-maint.timer /etc/sudoers.d/museops-maint
  systemctl daemon-reload
  [ -d /var/lib/museops/maint/state ] && mv /var/lib/museops/maint/state "/var/lib/museops/maint-removed-$(date +%Y%m%d%H%M%S)"
  rm -rf /opt/museops/maint /etc/museops/maint /var/lib/museops/maint
  userdel museops-maint 2>/dev/null || true
  echo "RESULT: REMOVED"; exit 0
fi
command -v node >/dev/null && command -v visudo >/dev/null && command -v systemctl >/dev/null || { echo "needs node, visudo, systemctl"; exit 2; }
id museops-maint >/dev/null 2>&1 || useradd --system --home /var/lib/museops/maint --shell /usr/sbin/nologin museops-maint
install -d -o root -g root -m 0755 /opt/museops/maint/app/tools /opt/museops/maint/bin /etc/museops/maint
for d in maint-runner pc2-worker wake-poller; do install -d -o root -g root -m 0755 "/opt/museops/maint/app/tools/$d"; done
install -o root -g root -m 0644 "$SRC"/maint-runner/*.js "$SRC"/maint-runner/policy.template.json /opt/museops/maint/app/tools/maint-runner/
install -o root -g root -m 0644 "$SRC"/pc2-worker/isolation.js /opt/museops/maint/app/tools/pc2-worker/
install -o root -g root -m 0644 "$SRC"/wake-poller/poller.js "$SRC"/wake-poller/lib.js /opt/museops/maint/app/tools/wake-poller/
echo '{ "type": "module", "private": true }' > /opt/museops/maint/app/package.json
install -o root -g root -m 0755 "$SRC"/maint-runner/linux/maint-op /opt/museops/maint/bin/maint-op
install -d -o root -g root -m 0755 /var/lib/museops/maint
install -d -o museops-maint -g museops-maint -m 0700 /var/lib/museops/maint/state /var/lib/museops/maint/state/inbox /var/lib/museops/maint/jobs /var/lib/museops/maint/verdicts
install -d -o root -g root -m 0700 /var/lib/museops/maint/secure /var/lib/museops/maint/secure/secrets
install -d -o root -g museops-maint -m 0750 /etc/museops/maint/secrets
sed -e "s#__MACHINE__#$M#g" -e 's#__DATA__\\\\jobs#/var/lib/museops/maint/jobs#' -e 's#__DATA__\\\\state#/var/lib/museops/maint/state#' \
    -e 's#__DATA__\\\\verdicts#/var/lib/museops/maint/verdicts#' -e 's#__DATA__\\\\store\\\\broker#/etc/museops/maint/secrets#' \
    -e 's#__DATA__\\\\secure\\\\store-system#/var/lib/museops/maint/secure/secrets#' -e 's#"dpapi"#"files"#' -e 's#"privileged_adapter": "jea"#"privileged_adapter": "sudo"#' -e 's#"script_executor": "endpoint"#"script_executor": "local"#' -e 's#__DATA__\\\\runs#/var/lib/museops/maint/state/runs#' -e 's#__DATA__\\\\secure\\\\store-jobs#/var/lib/museops/maint/secure/secrets#' \
    "$SRC"/maint-runner/policy.template.json > /etc/museops/maint/policy.json
chmod 0644 /etc/museops/maint/policy.json
read -rsp "Read-only board key (crosswalk.to/keys, room museclaudepilot, READ only; hidden): " KEY; echo
[ "${#KEY}" -ge 16 ] || { echo "no key given"; exit 1; }
( umask 077; printf '%s' "$KEY" > /etc/museops/maint/secrets/MAINT_BOARD_READ_KEY; printf '%s' "$KEY" > /var/lib/museops/maint/secure/secrets/MAINT_BOARD_READ_KEY ); unset KEY
chown museops-maint:museops-maint /etc/museops/maint/secrets/MAINT_BOARD_READ_KEY; chmod 0400 /etc/museops/maint/secrets/MAINT_BOARD_READ_KEY
SD="$(mktemp -d /root/.museops-sudoers.XXXXXXXX)"; chmod 0700 "$SD"   # root-private staging, never /tmp
install -o root -g root -m 0440 "$SRC"/maint-runner/linux/sudoers-museops-maint "$SD/museops-maint"
visudo -cf "$SD/museops-maint" || { rm -rf "$SD"; echo "sudoers rule failed visudo; nothing installed"; exit 1; }
mv -f "$SD/museops-maint" /etc/sudoers.d/museops-maint && rm -rf "$SD"
[ "$(stat -c '%U %a' /etc/sudoers.d/museops-maint)" = "root 440" ] || { rm -f /etc/sudoers.d/museops-maint; echo "sudoers file has wrong owner/mode; removed"; exit 1; }
install -o root -g root -m 0644 "$SRC"/maint-runner/linux/museops-maint.service "$SRC"/maint-runner/linux/museops-maint.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now museops-maint.timer
echo "RESULT: INSTALLED (timer: systemctl list-timers museops-maint.timer; log: /var/lib/museops/maint/state/logs/audit.jsonl)"
