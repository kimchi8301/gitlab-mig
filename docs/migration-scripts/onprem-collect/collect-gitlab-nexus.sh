#!/usr/bin/env bash
# 온프렘 GitLab·Nexus 추가 정보 수집 (읽기 전용)
# - 실행: 온프렘 서버(KCWKOPWUNEXS1)에서 root로 `bash collect-gitlab-nexus.sh`
# - 읽기만 함: 설정 변경·패키지 설치·서비스 재기동 없음. 무거운 명령은 nice/ionice + timeout
# - 비밀값(비밀번호·토큰·키·secrets.json 내용)은 읽지 않음. gitlab.rb는 출력하지 않음
# - 결과: /tmp/onprem-collect-<시각>/ (*.txt) + 같은 이름 .tar.gz → 이 tar.gz를 전달
# - 소요: 보통 5~15분(Nexus blob 파일 27만 개 순회 포함)
set -uo pipefail
export LC_ALL=C

OUT="${OUT_DIR:-/tmp/onprem-collect-$(date +%Y%m%d-%H%M%S)}"
NEXUS_HOME="${NEXUS_HOME:-}"          # 비우면 자동 탐지
HTTPD_HOME="${HTTPD_HOME:-}"          # 비우면 /APP/httpd-* 자동 탐지
mkdir -p "$OUT"; chmod 700 "$OUT"
LOW="nice -n 19 ionice -c3"

# sec <파일명> <제한초> <명령...>: 명령 출력을 $OUT/<파일명>.txt에 남김. 실패해도 계속 진행
sec() {
  local name="$1" t="$2"; shift 2
  { echo "### $(date '+%F %T') \$ $*"; timeout "$t" bash -c "$*" 2>&1; echo "### rc=$?"; } >> "$OUT/$name.txt"
  echo "[$(date +%T)] $name: $*" | cut -c1-140
}
psql_q() { timeout 300 gitlab-psql -d gitlabhq_production -A -F $'\t' -c "$1" 2>&1; }

[ "$(id -u)" -eq 0 ] || { echo "root로 실행해야 함"; exit 1; }
echo "결과 폴더: $OUT"

# ---- 0. 공통: OS·도구·네트워크 ------------------------------------------
sec 00-os 30 'hostname; cat /etc/os-release | head -4; uname -r; nproc; free -g; df -hT; lsblk -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE'
sec 00-tools 30 'for p in rsync tar gzip pigz zstd openssh-server openssh-clients curl unzip python3 java-1.8.0-openjdk-headless; do rpm -q $p; done; tar --version | head -1; command -v aws && aws --version; ls -d /BACKUP/aws-cli 2>/dev/null'
sec 00-security 30 'getenforce; systemctl is-active firewalld; firewall-cmd --list-all 2>/dev/null; sshd -T 2>/dev/null | grep -Ei "^(port|permitrootlogin|passwordauthentication|pubkeyauthentication|allowusers|allowgroups|authorizedkeysfile|maxsessions|maxstartups) "'
sec 00-network 120 'ip -br addr; ip route; cat /etc/resolv.conf | grep -v "^#"; env | grep -i _proxy | sed -E "s#//[^@]*@#//***@#"; for u in https://s3.ap-northeast-2.amazonaws.com https://packages.gitlab.com https://download.sonatype.com https://awscli.amazonaws.com; do printf "%s " $u; curl -sS -o /dev/null -m 15 -w "%{http_code} %{time_total}s\n" $u || echo FAIL; done'
sec 00-ports 30 'ss -ltnp | sort -k4'
sec 00-cron 30 'crontab -l 2>/dev/null; ls -l /etc/cron.d; for u in $(cut -d: -f1 /etc/passwd); do c=$(crontab -l -u $u 2>/dev/null | grep -v "^#"); [ -n "$c" ] && echo "== $u" && echo "$c"; done'

# ---- 1. GitLab ------------------------------------------------------------
if command -v gitlab-ctl >/dev/null 2>&1; then
  sec 10-gl-version 60 'cat /opt/gitlab/version-manifest.txt | head -2; gitlab-ctl status'
  # 업그레이드 전 백그라운드 마이그레이션이 모두 끝났는지(미완료가 있으면 백업·업그레이드 전에 처리 필요)
  sec 11-gl-bbm 300 "gitlab-psql -d gitlabhq_production -c \"SELECT id, job_class_name, table_name, status, created_at FROM batched_background_migrations WHERE status NOT IN (3,6) ORDER BY id;\""
  sec 11-gl-bbm 300 "gitlab-psql -d gitlabhq_production -c \"SELECT status, count(*) FROM batched_background_migrations GROUP BY status ORDER BY 1;\""
  # 17.1.8 stop 필요 여부(150만 행 초과 시)
  sec 12-gl-counts 300 "gitlab-psql -d gitlabhq_production -c \"SELECT 'ci_pipeline_messages' t, count(*) FROM ci_pipeline_messages UNION ALL SELECT 'ci_builds', count(*) FROM ci_builds UNION ALL SELECT 'merge_request_diff_files', count(*) FROM merge_request_diff_files UNION ALL SELECT 'notes', count(*) FROM notes UNION ALL SELECT 'events', count(*) FROM events UNION ALL SELECT 'audit_events', count(*) FROM audit_events UNION ALL SELECT 'web_hook_logs', count(*) FROM web_hook_logs;\""
  # 업그레이드 시간 추정용: 큰 테이블 상위 25개
  sec 13-gl-tables 300 "gitlab-psql -d gitlabhq_production -c \"SELECT relname, n_live_tup, pg_size_pretty(pg_total_relation_size(relid)) AS total FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 25;\"; gitlab-psql -d gitlabhq_production -c \"SELECT pg_size_pretty(pg_database_size('gitlabhq_production'));\""
  # 백업 실패 원인(기존 cron 백업)
  sec 14-gl-backup 60 'ls -la /var/opt/gitlab/backups /DATA/backups /BACKUP /BACKUP/backups 2>&1; cat /LOG/backup_gitlab.sh 2>/dev/null | grep -viE "pass|token|secret"; tail -40 /LOG/BACK_LOGS/backup_error.log 2>/dev/null; tail -15 /LOG/BACK_LOGS/backup.log 2>/dev/null'
  # gitlab.rb 중 이관에 필요한 키 이름만(값은 비밀 아닌 항목만)
  sec 15-gl-config 60 'grep -nE "^\s*(external_url|git_data_dirs|gitaly\[|gitlab_rails\[.(time_zone|backup_path|backup_keep_time|gitlab_shell_ssh_port|ldap_enabled|smtp_enable|smtp_address|smtp_port|gitlab_email_from|lfs_storage_path|uploads_directory|initial_root)|nginx\[.(listen|real_ip|proxy|redirect)|gitlab_shell\[|registry|prometheus_monitoring|letsencrypt)" /etc/gitlab/gitlab.rb | grep -viE "password|secret|token|_key|bind_dn"'
  sec 16-gl-storage 900 "$LOW du -sh /DATA/gitlab/repositories /var/opt/gitlab/gitlab-rails/shared/* /var/opt/gitlab/gitlab-rails/uploads 2>/dev/null; $LOW find /DATA/gitlab/repositories -maxdepth 4 -name '*.git' -type d | wc -l"
  sec 17-gl-ssh 30 'grep -E "^(Port|ListenAddress)" /etc/ssh/sshd_config; ls -l /etc/gitlab/ssh_host_* 2>/dev/null; for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done'
  sec 18-gl-hooks 300 "gitlab-psql -d gitlabhq_production -c \"SELECT type, regexp_replace(url, '//[^@/]*@', '//***@') AS url FROM web_hooks ORDER BY 1;\""
else
  echo "gitlab-ctl 없음 → GitLab 수집 건너뜀" | tee "$OUT/10-gl-skip.txt"
fi

# ---- 2. Nexus -------------------------------------------------------------
if [ -z "$NEXUS_HOME" ]; then
  NEXUS_HOME=$(ps -eo args | grep -oE '/[^ =:]*/nexus-3[^ /:]*' | head -1)
  [ -d "$NEXUS_HOME" ] || NEXUS_HOME=$(ls -d /APP/UNEXS/nexus-3* 2>/dev/null | head -1)
fi
if [ -n "$NEXUS_HOME" ] && [ -d "$NEXUS_HOME" ]; then
  KD=$(grep -E '^-Dkaraf.data=' "$NEXUS_HOME/bin/nexus.vmoptions" | cut -d= -f2)
  case "$KD" in /*) ;; *) KD="$NEXUS_HOME/$KD" ;; esac
  DATA=$(readlink -f "$KD")
  echo "NEXUS_HOME=$NEXUS_HOME karaf.data=$KD → $DATA" | tee "$OUT/20-nx-layout.txt"
  # 실행 계정·기동 방식·Java
  sec 20-nx-layout 60 "ls -la $(dirname "$NEXUS_HOME"); namei -l $DATA; ps -eo user,pid,etime,args | grep -E '[n]exus|[o]rg.sonatype' | cut -c1-300; systemctl list-units --all 2>/dev/null | grep -i nexus; ls -l /etc/init.d 2>/dev/null | grep -i nexus; grep -E '^\s*run_as_user|INSTALL4J_JAVA_HOME' $NEXUS_HOME/bin/nexus.rc $NEXUS_HOME/bin/nexus 2>/dev/null; for p in \$(pgrep -f org.sonatype.nexus); do readlink -f /proc/\$p/exe; done; java -version"
  # 261G 정체: 데이터 폴더별 크기
  sec 21-nx-size 1800 "$LOW du -sh /DATA/UNEXS/* $DATA/* 2>/dev/null; df -h $DATA"
  # blob store별 파일 수·크기, soft-delete 비율(정리 작업 필요 여부)
  sec 22-nx-blobs 3600 "for b in $DATA/blobs/*/; do n=\$($LOW find \$b -name '*.bytes' | wc -l); d=\$($LOW grep -rl --include='*.properties' '^deleted=true' \$b 2>/dev/null | wc -l); s=\$($LOW du -sh \$b | cut -f1); echo \"\$b files=\$n deleted=\$d size=\$s\"; done"
  # Community Edition 하루 요청 한도(100,000건) 대비: 최근 14일 request.log 줄 수
  sec 23-nx-requests 1800 "ls -la $DATA/log | tail -30; for f in \$(ls -t $DATA/log/request*.log* 2>/dev/null | head -14); do case \$f in *.gz) n=\$(zcat \$f | wc -l);; *) n=\$(wc -l < \$f);; esac; echo \"\$f \$n\"; done"
  # 이관할 설정(포트·context path·힙·base URL 관련)
  sec 24-nx-config 60 "cat $DATA/etc/nexus.properties 2>/dev/null | grep -viE 'pass|secret|key'; grep -vE '^\s*#|^\s*$' $NEXUS_HOME/etc/nexus-default.properties; cat $NEXUS_HOME/bin/nexus.vmoptions; ls -la $DATA/etc $DATA/keystores 2>/dev/null"
  # 백업 태스크·정리 태스크 존재 여부(설정 파일 기준, DB는 읽지 않음)
  sec 25-nx-db 60 "ls -la $DATA/db; du -sh $DATA/db/* 2>/dev/null; ls -la $DATA/backup* 2>/dev/null"
else
  echo "Nexus 설치 경로를 못 찾음 → NEXUS_HOME=/APP/UNEXS/nexus-3.18.1-01 지정 후 재실행" | tee "$OUT/20-nx-skip.txt"
fi

# ---- 3. 앞단 Apache httpd(GitLab·Nexus 프록시) ---------------------------
[ -n "$HTTPD_HOME" ] || HTTPD_HOME=$(ls -d /APP/httpd-* 2>/dev/null | tail -1)
if [ -n "$HTTPD_HOME" ]; then
  sec 30-httpd 60 "$HTTPD_HOME/bin/httpd -v; $HTTPD_HOME/bin/httpd -S 2>&1 | head -40; grep -rnE '^\s*(<VirtualHost|ServerName|ServerAlias|ProxyPass|ProxyPassReverse|RequestHeader|SSLCertificateFile|Include|Listen|JkMount|RewriteRule)' $HTTPD_HOME/conf 2>/dev/null | grep -v '#' | head -200"
fi

# ---- 4. 디스크 읽기 속도(백업·전송 시간 추정용, 읽기만) -------------------
sec 40-disk-read 300 "f=\$(find /DATA/gitlab/repositories -type f -size +100M 2>/dev/null | head -1); [ -n \"\$f\" ] && $LOW dd if=\"\$f\" of=/dev/null bs=4M 2>&1 | tail -1"

tar -C "$(dirname "$OUT")" -czf "$OUT.tar.gz" "$(basename "$OUT")" && chmod 600 "$OUT.tar.gz"
echo "완료: $OUT.tar.gz (전달 전 내용 확인 권장: tar -tzf $OUT.tar.gz)"
