#!/bin/bash
# MeshCentral install on the Hetzner VPS (tznojh/ldeewq, owner Option 1 + conditions, 2026-12-02). Run as root, one stage at a time:
#   install-meshcentral.sh stage-a   user + package (pinned) + config, schema-checked. Nothing listens yet.
#   install-meshcentral.sh stage-b   create the sole admin account (random password -> /root/mesh-ops/admin-initial.txt, 0600)
#   install-meshcentral.sh stage-c   systemd service + Caddy site block (Caddyfile backed up, validated before reload)
#   install-meshcentral.sh rollback  stop+disable service, remove the Caddy block, reload Caddy. /opt/meshcentral is kept
#                                    (delete it by hand only after the owner agrees; it holds the device/audit data)
set -euo pipefail
VER=1.3.1                                  # pinned: newest release older than 14 days on 2026-12-02 (1.3.2 was 7 days old)
HOST=mesh.87-99-132-176.sslip.io           # $0, no DNS change; resolves to this VPS. Swap for an owned subdomain later.
SRC=/root/mesh-ops; APP=/opt/meshcentral; CADDY=/etc/caddy/Caddyfile
MARK_BEGIN="# BEGIN meshcentral (tznojh)"; MARK_END="# END meshcentral (tznojh)"

case "${1:-}" in
stage-a)
  id meshcentral >/dev/null 2>&1 || useradd --system --home-dir "$APP" --shell /usr/sbin/nologin meshcentral
  install -d -o meshcentral -g meshcentral -m 750 "$APP"
  # npm install capped so it can't squeeze the production apps while it runs.
  systemd-run --quiet --wait --collect --uid=meshcentral --gid=meshcentral -p MemoryMax=600M -p CPUQuota=100% -p Nice=15 \
    -p WorkingDirectory="$APP" -E HOME="$APP" /usr/bin/npm install --omit=dev --no-audit --no-fund "meshcentral@$VER"
  sed "s/HOST/$HOST/g" "$SRC/config.template.json" > "$APP/meshcentral-data.config.json.tmp"
  install -d -o meshcentral -g meshcentral -m 700 "$APP/meshcentral-data" "$APP/meshcentral-backups"
  install -o meshcentral -g meshcentral -m 600 "$APP/meshcentral-data.config.json.tmp" "$APP/meshcentral-data/config.json"
  rm -f "$APP/meshcentral-data.config.json.tmp"
  # Every key we set must be read by MeshCentral's own source (it lowercases config keys); a typo would silently leave a
  # default on. The npm package ships no schema file, so check the source. ("lockout" failed this check on 2026-12-02.)
  node -e '
    const fs=require("fs"), c=require(process.argv[1]), dir=process.argv[2];
    const src=fs.readdirSync(dir).filter(f=>f.endsWith(".js")).map(f=>fs.readFileSync(dir+"/"+f,"utf8")).join("\n");
    const bad=[]; const walk=(o,p)=>{for(const [k,v] of Object.entries(o)){ if(k.startsWith("_")||k==="$schema"||k==="")continue;
      const lk=k.toLowerCase(); if(!new RegExp("\\."+lk+"\\b|\\[.."+lk+"..\\]").test(src)) bad.push(p+k);
      if(v&&typeof v==="object"&&!Array.isArray(v)) walk(v,p+k+".") } };
    walk(c.settings,"settings."); walk(c.domains[""],"domains[\"\"].");
    if(bad.length){console.error("UNKNOWN KEYS:",bad.join(", "));process.exit(3)} console.log("config key check OK");
  ' "$APP/meshcentral-data/config.json" "$APP/node_modules/meshcentral"
  echo "stage-a done: meshcentral@$(node -p "require('$APP/node_modules/meshcentral/package.json').version")" ;;
stage-b)
  [ -s "$SRC/admin-initial.txt" ] && { echo "admin already created"; exit 0; }
  umask 077; PW=$(openssl rand -base64 30 | tr -d '/+=' | cut -c1-28)Aa1!
  cd "$APP"
  runuser -u meshcentral -- node node_modules/meshcentral --createaccount owner --pass "$PW" >/dev/null
  runuser -u meshcentral -- node node_modules/meshcentral --adminaccount owner >/dev/null
  printf 'MeshCentral https://%s  user: owner  initial password: %s\n(2FA setup is forced at first login; change the password then delete this file)\n' "$HOST" "$PW" > "$SRC/admin-initial.txt"
  chmod 600 "$SRC/admin-initial.txt"; echo "stage-b done: admin 'owner' created; password in $SRC/admin-initial.txt (0600)" ;;
stage-c)
  install -m 644 "$SRC/meshcentral.service" /etc/systemd/system/meshcentral.service
  systemctl daemon-reload
  systemctl enable --now meshcentral
  cp -a "$CADDY" "$CADDY.bak-mesh-$(date +%Y%m%d%H%M%S)"
  if ! grep -qF "$MARK_BEGIN" "$CADDY"; then
    printf '\n%s\n%s {\n    reverse_proxy 127.0.0.1:4430\n    header -Server\n}\n%s\n' "$MARK_BEGIN" "$HOST" "$MARK_END" >> "$CADDY"
  fi
  caddy validate --config "$CADDY" --adapter caddyfile
  systemctl reload caddy
  echo "stage-c done" ;;
rollback)
  systemctl disable --now meshcentral 2>/dev/null || true
  if grep -qF "$MARK_BEGIN" "$CADDY"; then
    cp -a "$CADDY" "$CADDY.bak-mesh-rollback-$(date +%Y%m%d%H%M%S)"
    sed -i "/$MARK_BEGIN/,/$MARK_END/d" "$CADDY"
    caddy validate --config "$CADDY" --adapter caddyfile && systemctl reload caddy
  fi
  echo "rollback done (service off, Caddy block removed; $APP kept)" ;;
*) echo "usage: $0 stage-a|stage-b|stage-c|rollback" >&2; exit 2 ;;
esac
