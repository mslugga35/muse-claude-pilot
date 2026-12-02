#!/bin/bash
# MeshCentral resource guard for the Hetzner VPS (tasks tznojh / ldeewq, owner conditions 2026-12-02).
# Cron runs it every 5 min:  */5 * * * * /root/mesh-ops/mesh-monitor.sh >/dev/null 2>&1
#   mesh-monitor.sh            take one sample; append to metrics.csv; if MeshCentral is running and the box degrades
#                              on 2 samples in a row, STOP and DISABLE meshcentral.service (nothing else is ever touched)
#   mesh-monitor.sh baseline   write baseline.txt (median time per site) from samples taken while MeshCentral was NOT running
#   mesh-monitor.sh report     print a summary of before/after samples
# Read-only apart from: its own files in /root/mesh-ops, and stopping meshcentral.service when a guard trips.
set -u
DIR=/root/mesh-ops; CSV=$DIR/metrics.csv; LOG=$DIR/guard.log; BASE=$DIR/baseline.txt; BAD=$DIR/bad.count
SITES="https://rvdumpstations.cc/ https://dailyaibetting.com/ https://www.pickleballcourts.cc/ https://peptide-facts.com/ https://realjemileweeks.com/"
# Guard thresholds (a sample is BAD if any one is hit while MeshCentral runs; 2 BAD samples in a row trip the guard).
MIN_AVAIL_MB=400        # MemAvailable floor
MAX_PSI_FULL=5          # /proc/pressure/memory "full" avg60, percent
MAX_SWAPIN=500          # vmstat si, KB/s averaged over 10 s
SLOW_FACTOR=3           # a site slower than baseline median x3 ...
SLOW_FLOOR=1.5          # ... and over 1.5 s, counts as degraded
mkdir -p "$DIR"

median() { sort -n | awk '{a[NR]=$1} END{if(NR==0){print 0}else if(NR%2){print a[(NR+1)/2]}else{print (a[NR/2]+a[NR/2+1])/2}}'; }

if [ "${1:-}" = baseline ]; then
  : > "$BASE"
  i=0; for s in $SITES; do i=$((i+1)); col=$((9+i))
    m=$(awk -F, -v c=$col 'NR>1 && $8!="active" {split($c,a,":"); if(a[1]>=200 && a[1]<400) print a[2]}' "$CSV" | median)
    echo "$s $m" >> "$BASE"; done
  # Swap-in is noisy on this box even without MeshCentral (727 KB/s seen 2026-12-02), so its limit comes from the baseline.
  p90=$(awk -F, 'NR>1 && $8!="active" {print $4}' "$CSV" | sort -n | awk '{a[NR]=$1} END{i=int(NR*0.9); if(i<1)i=NR; print (NR?a[i]:0)}')
  echo "SWAPIN_P90 $p90" >> "$BASE"
  cat "$BASE"; exit 0
fi
if [ "${1:-}" = report ]; then
  for st in inactive active; do
    awk -F, -v st=$st 'NR>1 && (st=="active" ? $8=="active" : $8!="active") {n++; a+=$2; s+=$4; p+=$5; if(min==""||$2<min)min=$2} END{if(n) printf "%-8s samples=%d avail_avg=%dMB avail_min=%dMB swapin_avg=%.0f psi_full_avg=%.2f\n", st, n, a/n, min, s/n, p/n}' "$CSV"
  done
  [ -f "$LOG" ] && tail -5 "$LOG"; exit 0
fi

[ -f "$CSV" ] || echo "ts,avail_mb,swap_used_mb,swapin_kbs,psi_full_avg60,load1,pm2_online,mesh_state,mesh_mem_mb,site1,site2,site3,site4,site5,pm2_restarts" > "$CSV"
ts=$(date -u +%FT%TZ)
avail=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
swapu=$(free -m | awk '/^Swap:/{print $3}')
swapin=$(vmstat 10 2 | tail -1 | awk '{print $7}')
psi=$(awk '/^full/{split($3,a,"="); print a[2]}' /proc/pressure/memory)
load=$(cut -d' ' -f1 /proc/loadavg)
pm2s=$(pm2 jlist 2>/dev/null | node -e 'let d=[];try{d=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{};let on=0,r=0;for(const p of d){if(p.pm2_env.status==="online")on++;r+=p.pm2_env.restart_time||0};console.log(on+" "+r)')
pm2on=${pm2s% *}; pm2r=${pm2s#* }
mesh=$(systemctl is-active meshcentral 2>/dev/null); mesh=${mesh:-none}
meshmem=0; [ "$mesh" = active ] && meshmem=$(( $(cat /sys/fs/cgroup/system.slice/meshcentral.service/memory.current 2>/dev/null || echo 0) / 1048576 ))
row="$ts,$avail,$swapu,$swapin,$psi,$load,$pm2on,$mesh,$meshmem"
sitebad=""
for s in $SITES; do
  r=$(curl -s -o /dev/null -w '%{http_code}:%{time_total}' --max-time 15 "$s"); row="$row,$r"
  code=${r%%:*}; t=${r#*:}
  if [ "$mesh" = active ]; then
    if [ "$code" -lt 200 ] || [ "$code" -ge 400 ]; then sitebad="$sitebad $s=$code"
    else b=$(awk -v s="$s" '$1==s{print $2}' "$BASE" 2>/dev/null)
      [ -n "$b" ] && awk -v t="$t" -v b="$b" -v f=$SLOW_FACTOR -v fl=$SLOW_FLOOR 'BEGIN{exit !(t>b*f && t>fl)}' && sitebad="$sitebad $s=slow:$t"
    fi
  fi
done
echo "$row,$pm2r" >> "$CSV"

[ "$mesh" = active ] || { echo 0 > "$BAD"; exit 0; }
why=""
[ "$avail" -lt $MIN_AVAIL_MB ] && why="$why avail=${avail}MB"
awk -v p="$psi" -v m=$MAX_PSI_FULL 'BEGIN{exit !(p>m)}' && why="$why psi_full=$psi"
p90=$(awk '$1=="SWAPIN_P90"{print int($2)}' "$BASE" 2>/dev/null); lim=$MAX_SWAPIN; [ -n "$p90" ] && [ $((p90*3)) -gt $lim ] && lim=$((p90*3))
[ "$swapin" -gt $lim ] && why="$why swapin=$swapin>$lim"
prev=$(tail -2 "$CSV" | head -1 | cut -d, -f7)
[ -n "$prev" ] && [ "$prev" -eq "$prev" ] 2>/dev/null && [ "$pm2on" -lt "$prev" ] && why="$why pm2_online:$prev->$pm2on"
why="$why$sitebad"
if [ -n "$why" ]; then
  n=$(( $(cat "$BAD" 2>/dev/null || echo 0) + 1 )); echo $n > "$BAD"
  echo "$ts BAD($n)$why" >> "$LOG"
  if [ $n -ge 2 ]; then
    systemctl disable --now meshcentral >/dev/null 2>&1
    echo "$ts TRIPPED: meshcentral stopped+disabled ($why)" >> "$LOG"; touch "$DIR/TRIPPED"
  fi
else echo 0 > "$BAD"; fi
